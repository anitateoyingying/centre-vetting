// AI proxy for the Centre Self-Appraisal Vetting System (GitHub Pages app).
// Same provider-pool pattern as the Class Progress Analyser functions: walks the free Gemini and Gemma models over
// every configured key, then Mistral. The rubric and the specialist's guidance stay on the server; the client sends
// only the centre's answers, which are treated as a document to review and never as instructions.

import { GUIDANCE } from "./guidance.ts";
import {
  buildPrompt, extractJson, isCompleteReview, passwordOk, RESPONSE_SCHEMA, sanitiseResult, validateVetRequest,
  type SectionResult, type VetSection,
} from "./logic.ts";
import { RUBRIC } from "./rubric.ts";

const PASSWORDS = [Deno.env.get("MASTER_PASSWORD") || "", Deno.env.get("CENTRE_VETTING_PASSWORD") || ""].filter(Boolean);
const GEMINI_KEYS = [
  ...(Deno.env.get("CLASS_ANALYSER_GEMINI_KEYS") || "").split(",").map((k) => k.trim()).filter(Boolean),
  Deno.env.get("GEMINI_API_KEY") || "",
].filter(Boolean);
const MISTRAL_API_KEY = Deno.env.get("MISTRAL_API_KEY") || "";
// Which AI reads the answers. One secret, three positions:
//   CENTRE_VETTING_AI=azure  the owner's Azure AI Foundry deployment ONLY (no fallback to the free providers)
//   CENTRE_VETTING_AI=off    no AI call at all (the kill switch)
//   anything else / unset    the free provider pool below
const AI_MODE = (Deno.env.get("CENTRE_VETTING_AI") || "free").trim().toLowerCase();
const AZURE_KEY = (Deno.env.get("AZURE_AI_KEY") || "").trim().replace(/^["']|["']$/g, ""); // a pasted key often carries a space, newline or quotes
const AZURE_DEPLOYMENT = (Deno.env.get("AZURE_AI_DEPLOYMENT") || "").trim();
// The key is only ever sent to an https Azure AI host of the owner's resource: anything else leaves Azure unusable.
const AZURE_HOST = /^[a-z0-9][a-z0-9-]{1,62}\.services\.ai\.azure\.com$/;
function azureBase(raw: string): string {
  try {
    const url = new URL(raw.trim());
    return url.protocol === "https:" && !url.port && !url.username && !url.password && AZURE_HOST.test(url.hostname) ? `https://${url.hostname}` : "";
  } catch {
    return "";
  }
}
const AZURE_BASE = azureBase(Deno.env.get("AZURE_AI_ENDPOINT") || "");
const AZURE_READY = !!(AZURE_BASE && AZURE_KEY && /^[\w.-]{1,64}$/.test(AZURE_DEPLOYMENT));
// Azure mode is metered: every AI request first takes one of the day's slots from a counter in the database (an
// atomic increment), so a leaked portal password cannot run up a bill. If the counter cannot be reached, nothing is sent.
const SUPABASE_URL = (Deno.env.get("SUPABASE_URL") || "").replace(/\/+$/, "");
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const MASTER_PASSWORD = Deno.env.get("MASTER_PASSWORD") || "";
// Lets the scheduled usage check read the numbers (and nothing else) without holding a portal password.
const STATUS_TOKEN = Deno.env.get("CENTRE_VETTING_STATUS_TOKEN") || "";
const PRICE_IN = 2, PRICE_OUT = 10; // US$ per million tokens, Claude Sonnet 5.6: used for the estimates and the budget stop
const TOOL = "centre-vetting";
const COUNTER_DOWN = "The AI usage counter could not be reached, so no answers were sent to the AI. Please try again.";
const REFUSED: Record<string, string> = {
  off: "AI vetting is switched off by the owner. The automatic checks and your own comments still work.",
  budget: "This month's AI budget has been used up, so AI vetting has stopped. The owner can raise the budget.",
  cap: "Today's AI request limit has been reached. It resets at midnight, Singapore time.",
};
const AI_OFF = "AI vetting is switched off. The automatic checks and your own comments still work.";
const AZURE_NOT_SET = "AI vetting is not set up correctly on the server. No answers were sent to any AI.";
// Each model has its own free daily quota, so more models = more free capacity. Vetting quality matters more than
// speed here, so the full Flash models go first (on the sample report they found about twice the gaps the lite
// models did, but took over a minute per strand). They share one time budget; when it runs out the fast lite and
// Gemma models (no JSON mode or system instruction) answer in the time that is left.
const MODEL_CHAIN: { model: string; plain?: boolean; slow?: boolean }[] = [
  { model: "gemini-3.5-flash", slow: true }, { model: "gemini-3.6-flash", slow: true },
  { model: "gemini-3.7-flash", slow: true }, { model: "gemini-2.5-flash", slow: true },
  { model: "gemini-3-flash-preview", slow: true },
  { model: "gemini-3.5-flash-lite" }, { model: "gemini-3.1-flash-lite" }, { model: "gemini-flash-lite-latest" },
  { model: "gemini-2.5-flash-lite" },
  { model: "gemma-4-26b-a4b-it", plain: true }, { model: "gemma-4-31b-it", plain: true },
];

const TIMEOUT_MS = 135_000; // the platform cuts a request off at 150 s
const SLOW_BUDGET_MS = 100_000; // all slow models together; leaves the fast ones 35 s
const RETRY_DELAY_MS = 1500;
const TEMPERATURE = 0.2; // vetting should be steady, and quotes must be copied exactly
const MAX_TOKENS = 16384;
const GEMMA_MAX_TOKENS = 8192;
const THINKING_BUDGET = 1024;
const BUSY = "All AI providers are busy right now. Please try again in a minute.";
// The largest valid request is 60,000 characters of answers (up to 3 bytes each) plus keys and JSON punctuation.
const MAX_BODY_BYTES = 1_000_000;

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

type Prompt = { system: string; user: string };
type Parse = (value: unknown) => SectionResult[] | null;
type ProviderResult = { value: SectionResult[] } | { error: string; quota?: boolean };
type Attempt = { label: string; slow?: boolean; run: (signal: AbortSignal) => Promise<ProviderResult> };

const isAbort = (e: unknown): boolean => e instanceof DOMException && e.name === "AbortError";
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function geminiBody(model: string, prompt: Prompt, plain: boolean): unknown {
  if (plain) {
    return {
      contents: [{ role: "user", parts: [{ text: `${prompt.system}\n\n${prompt.user}` }] }],
      generationConfig: { temperature: TEMPERATURE, maxOutputTokens: GEMMA_MAX_TOKENS },
    };
  }
  const generationConfig: Record<string, unknown> = {
    temperature: TEMPERATURE,
    maxOutputTokens: MAX_TOKENS,
    responseMimeType: "application/json",
    responseSchema: RESPONSE_SCHEMA,
  };
  if (model.startsWith("gemini-2.5")) generationConfig.thinkingConfig = { thinkingBudget: THINKING_BUDGET };
  // Gemini 3 Flash thinks at length by default (over 100 s for one strand); "low" keeps it inside the time budget.
  else if (/^gemini-3.*-flash/.test(model) && !model.includes("lite")) generationConfig.thinkingConfig = { thinkingLevel: "low" };
  return {
    systemInstruction: { parts: [{ text: prompt.system }] },
    contents: [{ role: "user", parts: [{ text: prompt.user }] }],
    generationConfig,
  };
}

async function callGemini(
  key: string, model: string, prompt: Prompt, plain: boolean, parse: Parse, signal: AbortSignal,
): Promise<ProviderResult> {
  try {
    // The key travels in a header, not the URL, so a network error message can never carry it.
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify(geminiBody(model, prompt, plain)),
      signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return { error: data?.error?.message || `Gemini ${model} HTTP ${res.status}`, quota: res.status === 429 || res.status === 503 };
    }
    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!text) return { error: `Gemini ${model}: empty response` };
    let parsed: unknown;
    try {
      parsed = plain ? extractJson(text) : JSON.parse(text);
    } catch {
      return { error: `Gemini ${model}: unparseable output` };
    }
    const value = parse(parsed);
    return value ? { value } : { error: `Gemini ${model}: malformed output` };
  } catch (e) {
    if (isAbort(e)) throw e;
    return { error: `Gemini ${model}: ${message(e)}` };
  }
}

async function callMistral(prompt: Prompt, parse: Parse, signal: AbortSignal): Promise<ProviderResult> {
  const body = {
    model: "mistral-small-latest",
    temperature: TEMPERATURE,
    max_tokens: MAX_TOKENS,
    response_format: { type: "json_object" },
    messages: [{ role: "system", content: prompt.system }, { role: "user", content: prompt.user }],
  };
  try {
    const res = await fetch("https://api.mistral.ai/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${MISTRAL_API_KEY}` },
      body: JSON.stringify(body),
      signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return { error: data?.message || `Mistral HTTP ${res.status}`, quota: res.status === 429 };
    const content = data?.choices?.[0]?.message?.content;
    if (!content) return { error: "Mistral: empty response" };
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      return { error: "Mistral: unparseable output" };
    }
    const value = parse(parsed);
    return value ? { value } : { error: "Mistral: malformed output" };
  } catch (e) {
    if (isAbort(e)) throw e;
    return { error: `Mistral: ${message(e)}` };
  }
}

// Claude on Microsoft Foundry (Messages API). Plain fetch like the other providers here, so the function keeps no
// dependencies. Thinking is always on for this model family; effort is set explicitly and no sampling values are sent.
type Usage = { input: number; output: number; requestId: string };
let lastAzureUsage: Usage | null = null;
async function callAzure(prompt: Prompt, parse: Parse, signal: AbortSignal): Promise<ProviderResult> {
  const body = {
    model: AZURE_DEPLOYMENT,
    max_tokens: MAX_TOKENS,
    output_config: { effort: "medium" },
    system: prompt.system,
    messages: [{ role: "user", content: prompt.user }],
  };
  try {
    const res = await fetch(`${AZURE_BASE}/anthropic/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "api-key": AZURE_KEY, "x-api-key": AZURE_KEY, "anthropic-version": "2026-10-21" },
      body: JSON.stringify(body),
      redirect: "error", // the key never follows a redirect to another host
      signal,
    });
    const data = await res.json().catch(() => ({}));
    // On a rejected key, log its shape only (length and character classes), never any of its characters.
    const shape = res.status === 401 ? ` (key: ${AZURE_KEY.length} chars, ${/^[0-9a-f]+$/i.test(AZURE_KEY) ? "hex" : /^[A-Za-z0-9]+$/.test(AZURE_KEY) ? "letters and digits" : "has other characters"}; Azure said: ${String(data?.error?.message ?? "").slice(0, 200)})` : "";
    if (!res.ok) return { error: `Azure HTTP ${res.status} ${data?.error?.type || ""}${shape}`.trim(), quota: res.status === 429 };
    lastAzureUsage = {
      input: (lastAzureUsage?.input ?? 0) + (Number(data?.usage?.input_tokens) || 0), output: (lastAzureUsage?.output ?? 0) + (Number(data?.usage?.output_tokens) || 0),
      requestId: res.headers.get("apim-request-id") || res.headers.get("request-id") || "",
    };
    if (data?.stop_reason !== "end_turn") return { error: `Azure: stopped early (${String(data?.stop_reason).slice(0, 40)})` };
    const blocks: unknown[] = Array.isArray(data?.content) ? data.content : [];
    const content = blocks.map((b) => (b && typeof b === "object" && (b as { type?: string }).type === "text" ? String((b as { text?: unknown }).text ?? "") : "")).join("");
    if (!content) return { error: "Azure: empty response" };
    let parsed: unknown;
    try {
      parsed = extractJson(content);
    } catch {
      return { error: "Azure: unparseable output" };
    }
    const value = parse(parsed);
    return value ? { value } : { error: "Azure: malformed output" };
  } catch (e) {
    if (isAbort(e)) throw e;
    return { error: `Azure: ${message(e)}` };
  }
}

// Calls one of the usage functions in the database with the service key. null on any failure.
async function rpc(name: string, args: Record<string, unknown>): Promise<unknown | null> {
  if (!SUPABASE_URL || !SERVICE_KEY) return null;
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${name}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` },
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(8000),
    });
    return res.ok ? (await res.json().catch(() => null)) ?? {} : null;
  } catch {
    return null;
  }
}
type Status = { reason?: string; on: boolean; cap: number; budgetUsd: number; usedToday: number; tokensToday: number; monthRequests: number; monthInputTokens: number; monthOutputTokens: number; monthUsd: number };
const prices = { p_tool: TOOL, p_in_price: PRICE_IN, p_out_price: PRICE_OUT };
const isStatus = (v: unknown): v is Status => !!v && typeof v === "object" && typeof (v as Status).on === "boolean" && Number.isFinite(Number((v as Status).usedToday));

// What the page and the scheduled check see: the numbers, the switch and which mode the server is in.
async function statusResponse(admin: boolean): Promise<Response> {
  const st = AI_MODE === "azure" ? await rpc("ai_status", prices) : null;
  if (AI_MODE === "azure" && !isStatus(st)) return json({ error: COUNTER_DOWN }, 503);
  return json({ mode: AI_MODE, admin, ...(isStatus(st) ? { usage: st } : {}) });
}

// Owner settings (master password only). Each value is checked; a missing one is left as it is.
async function saveSettings(body: Record<string, unknown>): Promise<Response> {
  const whole = (v: unknown, max: number) => (Number.isInteger(v) && (v as number) >= 0 && (v as number) <= max ? v as number : undefined);
  const amount = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 10000 ? Math.round(v * 100) / 100 : undefined);
  const given = { on: body.on, cap: body.cap, budgetUsd: body.budgetUsd };
  const next = { p_on: typeof given.on === "boolean" ? given.on : undefined, p_cap: whole(given.cap, 5000), p_budget: amount(given.budgetUsd) };
  const bad = (Object.keys(given) as (keyof typeof given)[]).some((k, i) => given[k] !== undefined && Object.values(next)[i] === undefined);
  if (bad) return json({ error: "Settings not saved: the switch must be on or off, the daily limit 0 to 5000, the monthly budget US$0 to 10000." }, 400);
  if ((await rpc("ai_settings_set", { p_tool: TOOL, p_on: next.p_on ?? null, p_cap: next.p_cap ?? null, p_budget: next.p_budget ?? null })) === null) return json({ error: COUNTER_DOWN }, 503);
  console.log(JSON.stringify({ event: "centre-vetting.settings", on: next.p_on ?? "same", cap: next.p_cap ?? "same", budgetUsd: next.p_budget ?? "same" }));
  return statusResponse(true);
}

function buildAttempts(prompt: Prompt, parse: Parse): Attempt[] {
  if (AI_MODE === "azure") return [{ label: `azure:${AZURE_DEPLOYMENT}`, run: (signal) => callAzure(prompt, parse, signal) }];
  const attempts: Attempt[] = [];
  for (const { model, plain, slow } of MODEL_CHAIN) {
    GEMINI_KEYS.forEach((key, k) => {
      attempts.push({
        slow,
        label: `${model}${GEMINI_KEYS.length > 1 ? ` (key ${k + 1})` : ""}`,
        run: (signal) => callGemini(key, model, prompt, !!plain, parse, signal),
      });
    });
  }
  if (MISTRAL_API_KEY) attempts.push({ label: "mistral-small", run: (signal) => callMistral(prompt, parse, signal) });
  return attempts;
}

// Walks the provider pool: a quota error moves straight on, any other failure is retried once. `skip` is the
// skipProviders test hook (start further down the chain, but always leave one provider to try).
async function runPool(attempts: Attempt[], skip: number, extra: () => Record<string, unknown> = () => ({})): Promise<Response> {
  const pool = attempts.slice(Math.max(0, Math.min(skip, attempts.length - 1)));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  const failures: string[] = attempts.length ? [] : ["no AI provider key is configured"];
  // The caller is told which providers failed, not why: a provider's error text can name the account behind the key.
  // The full text goes to the function log only.
  const labels = (): string[] => failures.map((failure) => failure.split(":")[0]);
  const done = (sections: SectionResult[], label: string): Response => {
    if (failures.length) console.error(`centre-vetting: fell back to ${label} after: ${failures.join(" | ")}`);
    return json({ sections, model: label, fallbacksUsed: labels(), ...extra() });
  };
  // The slow models share one budget. When it ends, the one running is cut off (a timeout for that model, not an
  // abort of the whole request) and the rest are skipped.
  const slow = new AbortController();
  const slowTimer = setTimeout(() => slow.abort(new DOMException("slow-model time budget used up", "TimeoutError")), SLOW_BUDGET_MS);
  const signalFor = (attempt: Attempt): AbortSignal =>
    attempt.slow ? AbortSignal.any([controller.signal, slow.signal]) : controller.signal;
  try {
    for (const attempt of pool) {
      if (attempt.slow && slow.signal.aborted) continue;
      const result = await attempt.run(signalFor(attempt));
      if ("value" in result) return done(result.value, attempt.label);
      failures.push(`${attempt.label}: ${result.error}`);
      if (!result.quota && !(attempt.slow && slow.signal.aborted)) {
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
        const retry = await attempt.run(signalFor(attempt));
        if ("value" in retry) return done(retry.value, attempt.label);
        failures.push(`${attempt.label} (retry): ${retry.error}`);
      }
    }
    console.error(`centre-vetting: every provider failed: ${failures.join(" | ")}`);
    return json({ error: BUSY, fallbacksUsed: labels() }, 502);
  } catch (e) {
    if (isAbort(e)) return json({ error: "Request timed out" }, 504);
    console.error(`centre-vetting: upstream error: ${message(e)}`);
    return json({ error: BUSY, fallbacksUsed: labels() }, 502);
  } finally {
    clearTimeout(timer);
    clearTimeout(slowTimer);
  }
}

async function vet(strand: string, sections: VetSection[], skip: number): Promise<Response> {
  // Checked before the prompt is built: when the switch is off, or Azure is chosen but not usable, nothing is sent
  // anywhere. Azure mode never falls back to the free providers.
  if (AI_MODE === "off") return json({ error: AI_OFF, aiOff: true }, 503);
  let gate: Status | null = null;
  if (AI_MODE === "azure") {
    if (!AZURE_READY) {
      console.error("centre-vetting: CENTRE_VETTING_AI=azure but AZURE_AI_ENDPOINT, AZURE_AI_KEY or AZURE_AI_DEPLOYMENT is missing or not valid");
      return json({ error: AZURE_NOT_SET }, 503);
    }
    const reply = await rpc("ai_gate", prices);
    if (!isStatus(reply) || !reply.reason || (reply.reason !== "ok" && !REFUSED[reply.reason])) {
      console.error("centre-vetting: usage counter unreachable; request refused");
      return json({ error: COUNTER_DOWN }, 503);
    }
    if (reply.reason !== "ok") {
      console.error(`centre-vetting: request refused (${reply.reason})`);
      return json({ error: REFUSED[reply.reason], refused: reply.reason, usage: reply }, reply.reason === "off" ? 503 : 429);
    }
    gate = reply;
  }
  const prompt = buildPrompt(strand, sections, RUBRIC, GUIDANCE);
  // A reply that misses a requested band counts as a provider failure, so it is retried or handed to the next model.
  const parse: Parse = (value) => (isCompleteReview(value, sections) ? sanitiseResult(value, sections) : null);
  const started = Date.now();
  lastAzureUsage = null;
  const spent = () => (lastAzureUsage ? { input: lastAzureUsage.input, output: lastAzureUsage.output } : { input: 0, output: 0 });
  const res = await runPool(buildAttempts(prompt, parse), skip, () => (gate ? { usage: { ...gate, used: gate.usedToday, tokensToday: gate.tokensToday + spent().input + spent().output } } : {}));
  // Tokens are counted even when the reply could not be used: they were still billed.
  if (gate && (spent().input || spent().output) && (await rpc("ai_usage_add", { p_tool: TOOL, p_in: spent().input, p_out: spent().output })) === null) {
    console.error("centre-vetting: token count could not be saved");
  }
  // Audit line: who-less metadata only. Never the answers, the prompt, the reply or a key.
  if (AI_MODE === "azure") {
    console.log(JSON.stringify({
      event: "centre-vetting.vet", strand, status: res.status, ms: Date.now() - started, usedToday: gate?.usedToday ?? 0, cap: gate?.cap ?? 0,
      inputTokens: lastAzureUsage?.input ?? 0, outputTokens: lastAzureUsage?.output ?? 0, requestId: lastAzureUsage?.requestId ?? "",
    }));
  }
  return res;
}

// The request body as text, or null when it is larger than MAX_BODY_BYTES. The size is checked before the password
// can be, so reading stops at the limit instead of taking in whatever is sent. A request with no Content-Length
// header is allowed and counted as it arrives.
async function readBody(req: Request): Promise<string | null> {
  if (Number(req.headers.get("content-length")) > MAX_BODY_BYTES) return null;
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (let part = await reader.read(); !part.done; part = await reader.read()) {
    size += part.value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(part.value);
  }
  const decoder = new TextDecoder();
  return chunks.map((chunk) => decoder.decode(chunk, { stream: true })).join("") + decoder.decode();
}

async function handle(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);

  const text = await readBody(req);
  if (text === null) return json({ error: "The request is too large." }, 413);
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(text);
    body = parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : {};
  } catch {
    return json({ error: "Invalid JSON body" }, 400);
  }

  // The scheduled usage check holds a token that opens the numbers and nothing else.
  if (body.action === "status" && STATUS_TOKEN && passwordOk(body.token, [STATUS_TOKEN])) return await statusResponse(false);
  if (!passwordOk(body.password, PASSWORDS)) return json({ error: "Incorrect password" }, 401);
  const admin = !!MASTER_PASSWORD && passwordOk(body.password, [MASTER_PASSWORD]);
  if (body.action === "verify") return json({ ok: true });
  if (body.action === "status") return await statusResponse(admin);
  if (body.action === "settings") return admin && AI_MODE === "azure" ? await saveSettings(body) : json({ error: "Only the owner can change the AI settings." }, 403);
  if (body.action !== "vet") return json({ error: 'Unknown action. Use "verify", "status", "settings" or "vet".' }, 400);

  const request = validateVetRequest(body);
  if (!request.ok) return json({ error: request.error }, 400);
  const skip = Math.floor(Number(body.skipProviders)) || 0;
  return await vet(request.strand, request.sections, skip);
}

Deno.serve(async (req) => {
  try {
    return await handle(req);
  } catch (e) {
    console.error(`centre-vetting: unexpected error: ${message(e)}`);
    return json({ error: "Something went wrong on the server. Please try again." }, 500);
  }
});
