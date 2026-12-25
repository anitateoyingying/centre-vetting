"use strict";

// End-to-end UI tests in headless Chromium against a local static server of this repo.
// The vetting API is not called: it is intercepted and answered with contract-shaped responses
// built from the blocks the page actually sent.
//   cd centre-vetting && NODE_PATH=<testenv>/node_modules node --test tests/ui.test.cjs
// SA_FIXTURES = folder with sample-sa.docx (+ sample-sa-planted.json) or template.docx (never kept in the repo).
// SA_SHOTS    = folder to save screenshots into (optional).

const { test, before, after } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { chromium } = require("playwright");
const JSZip = require("jszip");

const ROOT = path.join(__dirname, "..");
const FIXTURES = process.env.SA_FIXTURES || path.resolve(__dirname, "../../vetting-work/fixtures");
const SHOTS = process.env.SA_SHOTS || "";
const SAMPLE = ["sample-sa.docx", "template.docx"].map((name) => path.join(FIXTURES, name)).find((p) => fs.existsSync(p));
const PLANTED = path.join(FIXTURES, "sample-sa-planted.json");
const API_GLOB = "**/functions/v1/centre-vetting";
const PASSWORD = "open-sesame";
const FAILING_STRAND = "1.2B"; // 502 on the first two calls (first try + automatic retry)
const SLOW_STRAND = "1.1B";
const MIME = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".png": "image/png" };
const skip = SAMPLE ? false : `no fixture .docx in ${FIXTURES}`;

let server, browser, baseUrl;

before(async () => {
  server = http.createServer((req, res) => {
    const file = path.join(ROOT, decodeURIComponent(new URL(req.url, "http://x").pathname).replace(/\/$/, "/index.html"));
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream" });
    res.end(fs.readFileSync(file));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}/index.html`;
  browser = await chromium.launch();
});

after(async () => {
  if (browser) await browser.close();
  if (server) await new Promise((resolve) => server.close(resolve));
});

// ===== mocked vetting API =====
const json = (status, body) => ({
  status, contentType: "application/json", body: JSON.stringify(body),
  headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "*" },
});

function mockComments(question) {
  const text = question.blocks[0].text;
  if (question.n !== 1) {
    // a quote the server could not place: empty quote on the first block
    return [{ q: question.n, blockKey: question.blocks[0].key, quote: "", category: "relevance", comment: `Mock relevance comment for question ${question.n}.`, suggestion: "" }];
  }
  return [ // two overlapping passages in the same block
    { q: 1, blockKey: question.blocks[0].key, quote: text.slice(0, 40).trim(), category: "evidence", comment: "Mock evidence comment.", suggestion: "Add when this was done." },
    { q: 1, blockKey: question.blocks[0].key, quote: text.slice(20, 70).trim(), category: "language", comment: "Mock language comment.", suggestion: "" },
  ];
}

// The server gives a verdict for every answer sent. This mock leaves out every question after the second, as a
// server from before that rule would: the app itself must then list those answers as not vetted.
function mockAnswers(section) {
  const known = { 1: { verdict: "partly", note: "Mock note: add who did this." }, 2: { verdict: "meets", note: "Meets the indicator. Mock reason." } };
  return section.questions.filter((q) => known[q.n]).map((q) => ({ q: q.n, ...known[q.n] }));
}

function vetResponse(body, opts) {
  const verdicts = opts.verdicts || { 1: "meets", 2: "partly", 3: "not_yet" };
  return {
    model: opts.model || "mock", fallbacksUsed: [],
    sections: body.sections.map((section) => ({
      id: section.id, verdict: verdicts[section.id.slice(-1)], summary: `Mock summary for ${section.id}.`,
      answers: mockAnswers(section),
      comments: section.questions.flatMap(mockComments),
    })),
  };
}

/** Routes the API; returns the list of request bodies seen. opts.vetStatus forces a status for every vet call. */
async function mockApi(page, opts = {}) {
  const calls = [];
  await page.route(API_GLOB, async (route) => {
    if (route.request().method() === "OPTIONS") return route.fulfill(json(204, {}));
    const body = JSON.parse(route.request().postData());
    // the AI usage card: opts.ai is the server's status (kept out of `calls`, which tests count)
    if (body.action === "status" || body.action === "settings") {
      if (body.password !== PASSWORD || !opts.ai) return route.fulfill(json(opts.ai ? 401 : 503, { error: "not available" }));
      if (body.action === "settings") {
        opts.aiSaved = [...(opts.aiSaved || []), body];
        opts.ai = { ...opts.ai, usage: { ...opts.ai.usage, ...("on" in body ? { on: body.on } : {}), ...("cap" in body ? { cap: body.cap } : {}), ...("budgetUsd" in body ? { budgetUsd: body.budgetUsd } : {}) } };
      }
      return route.fulfill(json(200, opts.ai));
    }
    calls.push(body);
    if (body.password !== PASSWORD || (opts.vetStatus === 401 && body.action === "vet")) return route.fulfill(json(401, { error: "Incorrect password" }));
    if (body.action === "verify") return route.fulfill(json(200, { ok: true }));
    const attempt = calls.filter((c) => c.action === "vet" && c.strand === body.strand).length;
    if (body.strand === FAILING_STRAND && attempt <= 2) {
      return route.fulfill(json(502, { error: "All AI providers are busy right now. Please try again in a minute." }));
    }
    if (body.strand === SLOW_STRAND) await new Promise((resolve) => setTimeout(resolve, 1200));
    return route.fulfill(json(200, vetResponse(body, opts)));
  });
  return calls;
}

async function newPage(opts = {}) {
  const context = await browser.newContext({
    viewport: { width: opts.width || 1280, height: 900 }, colorScheme: opts.colorScheme || "light", acceptDownloads: true,
    reducedMotion: opts.reducedMotion || "no-preference",
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (err) => errors.push(err.message));
  const dialogs = [];
  page.on("dialog", (dialog) => { dialogs.push(dialog.message()); return dialog.accept(); });
  const calls = await mockApi(page, opts);
  await page.goto(baseUrl);
  return { page, context, calls, errors, dialogs };
}

async function unlock(page) {
  await page.fill("#gate-input", PASSWORD);
  await page.click("#gate-btn");
  await page.waitForSelector("#app:not(.hidden)");
}

async function loadSample(page) {
  await page.setInputFiles("#file-input", SAMPLE);
  await page.waitForSelector("#report-card:not(.hidden) .cgrid-row[data-strand]");
}

async function vetAll(page) {
  await page.click('[data-fid="vet-all"]');
  await page.waitForSelector('[data-fid="vet-all"]', { timeout: 30000 }); // back when the run has ended
}

// Resolves when smooth scrolling and the entrance animations have ended.
const settled = (page) => page.evaluate(() => new Promise((resolve) => {
  let last = -1;
  const tick = () => {
    const moving = window.scrollY !== last || document.getAnimations().some((a) => a.playState === "running" && a.effect.getTiming().iterations !== Infinity);
    last = window.scrollY;
    if (moving) setTimeout(tick, 200);
    else resolve();
  };
  tick();
}));
const topbarBottom = (page) => page.evaluate(() => document.querySelector(".topbar").getBoundingClientRect().bottom);
const activeFid = (page) => page.evaluate(() => (document.activeElement && document.activeElement.dataset.fid) || document.activeElement.tagName);
// Paragraph texts of a .docx part, tags removed.
const paragraphsOf = (xml) => xml.split("</w:p>").map((p) => p.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&"));

const state = (page, pick) => page.evaluate(`(${pick})(window.SAApp.state)`);
const noSideScroll = (page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
const tile = (page, key) => page.locator(`.stat-tile[data-stat="${key}"] .value`).getAttribute("data-final");
// Viewport screenshot; with a selector, that element is first brought to the top of the viewport.
const shot = async (page, name, selector) => {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  if (selector) {
    await page.locator(selector).evaluate((el) => window.scrollTo({ top: el.getBoundingClientRect().top + window.scrollY - 84, behavior: "instant" }));
  }
  await page.waitForTimeout(900); // entrance animations and count-up
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
};

function expectedCompleteness() {
  if (!SAMPLE.endsWith("sample-sa.docx") || !fs.existsSync(PLANTED)) return null;
  const blank = new Set(JSON.parse(fs.readFileSync(PLANTED, "utf8")).filter((p) => p.type === "blank").map((p) => p.id));
  const count = (bands) => [...blank].filter((id) => bands.includes(id.slice(-1))).length;
  return { band1: `${10 - count(["1"])}/10`, band23: `${20 - count(["2", "3"])}/20` };
}

// ===== tests =====
test("gate: wrong password shows a message, the right one opens the app", async () => {
  const { page, context, errors } = await newPage();
  assert.ok(await page.isVisible("#gate"));
  assert.ok(await page.isHidden("#app"));
  await page.fill("#gate-input", "nope");
  await page.click("#gate-btn");
  await page.waitForSelector("#gate-error:not(.hidden)");
  assert.match(await page.textContent("#gate-error"), /Incorrect password/);
  assert.ok(await page.isHidden("#app"));
  await unlock(page);
  assert.ok(await page.isHidden("#gate"));
  assert.equal(await page.evaluate(() => sessionStorage.getItem("vetting_password")), PASSWORD);
  assert.match(await page.textContent(".dropzone .privacy"), /read in your browser.*Bands 1 to 3.*Nothing is stored/);
  assert.match(await page.textContent(".dropzone .privacy"), /Nothing is stored by this tool, but those services may keep the text/,
    "the privacy line says what the AI services may do with the answers");
  assert.equal(await page.title(), "Centre Self-Appraisal Vetting");
  assert.deepEqual(errors, []);
  await context.close();
});

test("upload: a file that is not a report gets a friendly message", async () => {
  const { page, context, errors } = await newPage();
  await unlock(page);
  await page.setInputFiles("#file-input", { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("hello") });
  await page.waitForSelector(".error-banner");
  assert.match(await page.textContent(".error-banner"), /"notes\.txt" is not a Word document.*\.docx/);
  await page.setInputFiles("#file-input", { name: "fake.docx", mimeType: "application/octet-stream", buffer: Buffer.from("not a zip") });
  await page.waitForFunction(() => document.querySelectorAll(".error-banner").length === 2);
  assert.match(await page.locator(".error-banner").nth(1).textContent(), /does not look like a SPARK 2\.0 self-appraisal report/);
  assert.ok(await page.isHidden("#report-card"));
  assert.deepEqual(errors, []);
  await context.close();
});

test("automatic checks: blank, brief and repeated answers become comments without AI", async () => {
  const { page, context, errors } = await newPage();
  const drafts = await page.evaluate(() => {
    const words = (n, word) => Array.from({ length: n }, () => word).join(" ");
    const question = (id, n, texts, required = true) => ({
      n, text: `Question ${n}`, required, answered: texts.length > 0,
      blocks: texts.map((text, i) => ({ key: `${id}/q${n}/b${i}`, text, kind: "p" })),
      wordCount: texts.join(" ").split(/\s+/).filter(Boolean).length,
    });
    const section = (id, band, status, questions, found = true) =>
      ({ id, item: "1.1", strand: "A", band, found, inScope: band <= 3, status, questions });
    const repeated = words(22, "same");
    return window.SAApp.runChecks({ sections: [
      section("1.1A-B1", 1, "partial", [question("1.1A-B1", 1, [words(30, "full"), repeated]), question("1.1A-B1", 2, []), question("1.1A-B1", 3, [], false)]),
      section("1.1A-B2", 2, "complete", [question("1.1A-B2", 1, ["Too short."]), question("1.1A-B2", 2, [words(26, "long"), `  ${repeated.toUpperCase()} `])]),
      section("1.1A-B3", 3, "empty", [question("1.1A-B3", 1, []), question("1.1A-B3", 2, [])]),
      section("1.1A-B4", 4, "empty", [question("1.1A-B4", 1, [])]),
      section("1.1B-B1", 1, "missing", [], false),
    ] });
  });
  const brief = drafts.map((d) => `${d.sectionId} q${d.q} ${d.category}`);
  assert.deepEqual(brief, ["1.1A-B1 q2 missing", "1.1A-B3 q1 missing", "1.1A-B2 q1 clarity", "1.1A-B2 q2 language"]);
  assert.ok(drafts.every((d) => d.source === "check" && d.status === "open"));
  assert.match(drafts[0].comment, /No response.*Band 1 must be complete for Certification level/);
  assert.deepEqual([drafts[0].quote, drafts[0].blockKey], ["", ""]);
  assert.match(drafts[1].comment, /Band 3 of 1\.1A has been left blank.*up to Band 3/);
  assert.match(drafts[2].comment, /brief \(2 words\)/);
  assert.equal(drafts[2].blockKey, "1.1A-B2/q1/b0");
  assert.match(drafts[3].comment, /repeats what is written in 1\.1A Band 1, question 1/);
  assert.deepEqual([drafts[3].blockKey, drafts[3].quote.trim()], ["1.1A-B2/q2/b1", Array.from({ length: 22 }, () => "SAME").join(" ")]);
  assert.deepEqual(errors, []);
  await context.close();
});

test("automatic checks: a picture-only answer is not called a missing response", async () => {
  const { page, context, errors } = await newPage();
  const drafts = await page.evaluate(() => {
    const blank = (n, hasImage) => ({ n, text: `Question ${n}`, required: true, answered: false, blocks: [], wordCount: 0, hasImage });
    const section = { id: "1.1A-B1", item: "1.1", strand: "A", band: 1, found: true, inScope: true, status: "empty", questions: [blank(1, true), blank(2, false)] };
    return window.SAApp.runChecks({ sections: [section] });
  });
  assert.deepEqual(drafts.map((d) => [d.q, d.category, d.blockKey]), [[1, "missing", ""], [2, "missing", ""]]);
  assert.match(drafts[0].comment, /picture only.*in words/);
  assert.match(drafts[1].comment, /No response has been given.*Band 1 must be complete/);
  assert.deepEqual(errors, []);
  await context.close();
});

test("completeness: tiles, grid chips and Band 1 call-out match the report", { skip }, async () => {
  const { page, context, errors, calls } = await newPage();
  await unlock(page);
  await loadSample(page);
  const sections = await state(page, (s) => s.report.sections.map(({ id, band, status, inScope }) => ({ id, band, status, inScope })));
  const complete = (bands) => sections.filter((s) => bands.includes(s.band) && s.status === "complete").length;
  const expected = expectedCompleteness() || { band1: `${complete([1])}/10`, band23: `${complete([2, 3])}/20` };
  assert.equal(await tile(page, "band1"), expected.band1);
  assert.equal(await tile(page, "band23"), expected.band23);
  await page.waitForFunction((want) => document.querySelector('.stat-tile[data-stat="band1"] .value').textContent === want, expected.band1);
  const openCount = await state(page, (s) => s.comments.filter((c) => c.status === "open").length);
  assert.equal(await tile(page, "open"), String(openCount));

  assert.equal(await page.locator(".cgrid-body .cgrid-row").count(), 10);
  assert.equal(await page.locator(".band-chip").count(), 30);
  for (const section of sections.filter((s) => s.inScope)) {
    const chip = page.locator(`.band-chip[data-section="${section.id}"] .chip`).first();
    assert.match(await chip.getAttribute("class"), new RegExp(`st-${section.status}\\b`), section.id);
    assert.ok((await chip.textContent()).trim().length > 0, "status chips carry a text label");
    assert.equal(await chip.locator("svg").count(), 1, "status chips carry an icon");
  }
  const band1Gaps = sections.filter((s) => s.band === 1 && s.status !== "complete");
  assert.equal(await page.locator(".band-chip .flag").count(), band1Gaps.length);
  const callout = await page.textContent(".callout");
  if (band1Gaps.length) assert.match(callout, new RegExp(`not complete for ${band1Gaps.length} of 10 strands.*blocks Certification level`));
  else assert.match(callout, /complete for all 10 strands/);
  assert.match(await page.locator(".later-cell").first().textContent(), /Band 4 (not )?filledBand 5 (not )?filledNot vetted/);

  // deterministic checks need no AI: every blank required question in Bands 1 to 3 is covered
  const checks = await state(page, (s) => s.comments.map(({ sectionId, category, source, quote }) => ({ sectionId, category, source, quote })));
  assert.ok(checks.every((c) => c.source === "check"));
  for (const section of sections.filter((s) => s.inScope && ["partial", "empty"].includes(s.status))) {
    assert.ok(checks.some((c) => c.sectionId === section.id && c.category === "missing" && c.quote === ""), `missing-answer comment for ${section.id}`);
  }
  assert.equal(calls.filter((c) => c.action === "vet").length, 0, "nothing is sent before Vet report is clicked");
  assert.deepEqual(errors, []);
  await context.close();
});

const AI_STATUS = { mode: "azure", admin: true, usage: { on: true, cap: 150, budgetUsd: 30, usedToday: 14, tokensToday: 61200, monthRequests: 43, monthInputTokens: 400000, monthOutputTokens: 112000, monthUsd: 1.92 } };

test("AI usage card: shows the numbers, and the owner can switch the AI off and change the limits", { skip }, async () => {
  const opts = { ai: AI_STATUS };
  const { page, context, errors } = await newPage(opts);
  await unlock(page);
  await page.waitForSelector("#ai-card:not(.hidden)");
  assert.match(await page.textContent(".ai-summary"), /AI vetting is on\. Today: 14 of 150 requests, 61,200 tokens\. This month: 43 requests, 512,000 tokens, about US\$1\.92 of the US\$30\.00 budget\./);
  await page.click('[data-fid="ai-toggle"]');
  await page.waitForSelector('[data-fid="ai-toggle"]:has-text("Switch AI on")');
  assert.match(await page.textContent(".ai-summary"), /AI vetting is switched off/);
  await page.fill('[data-fid="ai-cap"]', "40");
  await page.fill('[data-fid="ai-budget"]', "12.5");
  await page.click('[data-fid="ai-save"]');
  await page.waitForSelector('.ai-summary:has-text("of 40 requests")');
  assert.deepEqual(opts.aiSaved.map(({ on, cap, budgetUsd }) => ({ on, cap, budgetUsd })), [{ on: false, cap: undefined, budgetUsd: undefined }, { on: undefined, cap: 40, budgetUsd: 12.5 }]);
  assert.match(await page.textContent(".ai-summary"), /of 40 requests.*US\$12\.50 budget/);
  assert.deepEqual(errors, []);
  await context.close();
});

test("AI usage card: other users see the numbers without the controls; on the free models it says so", { skip }, async () => {
  const user = await newPage({ ai: { ...AI_STATUS, admin: false } });
  await unlock(user.page);
  await user.page.waitForSelector("#ai-card:not(.hidden)");
  assert.equal(await user.page.locator('[data-fid="ai-toggle"]').count(), 0);
  assert.match(await user.page.textContent("#ai-card"), /Only the owner password/);
  await user.context.close();
  const free = await newPage({ ai: { mode: "free", admin: true } });
  await unlock(free.page);
  await free.page.waitForSelector("#ai-card:not(.hidden)");
  assert.match(await free.page.textContent(".ai-summary"), /free models/);
  assert.equal(await free.page.locator('[data-fid="ai-toggle"]').count(), 0);
  await free.context.close();
});

test("vetting: a strand answered by a lighter fallback model says so", { skip }, async () => {
  const { page, context } = await newPage({ model: "gemini-3.5-flash-lite" });
  await unlock(page);
  await loadSample(page);
  await page.evaluate(() => window.SAApp.runVetting(["1.2A"]));
  assert.match(await page.textContent('.cgrid-row[data-strand="1.2A"] .vet-cell'), /Vetted.*lighter AI model/);
  await context.close();
});

test("vetting: progress, a failed strand with Retry, verdicts and confetti", { skip }, async () => {
  const { page, context, errors, calls } = await newPage();
  await unlock(page);
  await loadSample(page);
  // one answer that also holds a picture (the sample has none in Bands 1 to 3)
  await page.evaluate(() => { window.SAApp.state.report.sections.find((s) => s.id === "1.1A-B1").questions.find((q) => q.answered).hasImage = true; });
  await page.click('[data-fid="vet-all"]');
  await page.waitForSelector(`.cgrid-row[data-strand="${SLOW_STRAND}"].is-running .spinner`);
  assert.match(await page.textContent(".vet-progress-label"), new RegExp(`Vetting strand 2 of 10: ${SLOW_STRAND.replace(".", "\\.")}`));
  assert.equal(await page.locator('[role="progressbar"]').getAttribute("aria-valuenow"), "1");
  assert.match(await page.textContent(`.cgrid-row[data-strand="4.1B"] .vet-cell`), /Waiting/);
  await page.waitForSelector('[data-fid="vet-all"]', { timeout: 30000 });

  // the failing strand was tried twice (one automatic retry), then offers Retry with the server's message
  const failing = page.locator(`.cgrid-row[data-strand="${FAILING_STRAND}"] .vet-cell`);
  assert.equal(calls.filter((c) => c.strand === FAILING_STRAND).length, 2);
  assert.match(await failing.textContent(), /Not vetted.*Retry.*All AI providers are busy right now/);
  assert.equal(await page.locator(".vet-cell.vs-done").count(), 9);
  assert.equal(await page.locator(".confetti-burst").count(), 0, "no confetti while a strand is still failed");
  assert.equal(await page.textContent("#vet-status"), "Vetting finished: 9 of 10 strands vetted, 1 could not be vetted.");
  assert.equal(await page.getAttribute("#vet-status", "role"), "status");
  assert.match(await page.textContent('[data-fid="vet-all"]'), /Vet remaining strands/);

  // requests follow the contract: one strand each, Bands 1 to 3 only, answered questions only
  const answered = await state(page, (s) => Object.fromEntries(s.report.sections.map((sec) => [sec.id, sec.questions.filter((q) => q.answered).map((q) => q.n)])));
  for (const call of calls.filter((c) => c.action === "vet")) {
    assert.equal(call.password, PASSWORD);
    assert.ok(call.sections.length >= 1 && call.sections.length <= 3);
    for (const section of call.sections) {
      assert.ok(section.id.startsWith(`${call.strand}-B`) && Number(section.id.slice(-1)) <= 3, section.id);
      assert.deepEqual(section.questions.map((q) => q.n), answered[section.id]);
      assert.ok(section.questions.every((q) => q.blocks.length && q.blocks.every((b) => b.key && b.text)));
    }
  }
  // the AI is told which paragraphs are table cells or bullets, and which answers hold a picture it cannot see
  const shape = await state(page, (s) => Object.fromEntries(s.report.sections.flatMap((sec) => sec.questions).flatMap((q) =>
    [...q.blocks.map((b) => [b.key, ["cell", "li"].includes(b.kind) ? b.kind : undefined]), [`image ${q.blocks.length ? q.blocks[0].key : ""}`, q.hasImage ? true : undefined]])));
  const sentQuestions = calls.filter((c) => c.action === "vet").flatMap((c) => c.sections).flatMap((sec) => sec.questions);
  for (const q of sentQuestions) {
    assert.equal(q.hasImage, shape[`image ${q.blocks[0].key}`]);
    for (const b of q.blocks) assert.equal(b.kind, shape[b.key], b.key);
  }
  assert.ok(sentQuestions.flatMap((q) => q.blocks).some((b) => b.kind === "cell") || !Object.values(shape).includes("cell"), "table cells are marked");
  assert.equal(sentQuestions.filter((q) => q.hasImage === true).length, 1, "the answer with a picture says so");

  await page.evaluate(() => window.scrollTo({ top: document.querySelector("#review-card").offsetTop + 400, behavior: "instant" }));
  await page.click(`[data-fid="retry-${FAILING_STRAND}"]`);
  await page.waitForSelector(".confetti-burst");
  // the burst is fixed to the window under the top bar, so it shows wherever the specialist has scrolled to
  const burst = await page.locator(".confetti-burst").first().evaluate((piece) => ({
    top: piece.getBoundingClientRect().top, layer: piece.parentElement.id, bar: document.querySelector(".topbar").getBoundingClientRect().bottom,
  }));
  assert.equal(burst.layer, "confetti-layer");
  assert.ok(burst.top >= burst.bar - 12 && burst.top < 900, `confetti at ${burst.top}px, top bar ends at ${burst.bar}px`);
  await page.waitForSelector(`.cgrid-row[data-strand="${FAILING_STRAND}"] .vet-cell.vs-done`);
  assert.equal(await page.textContent("#vet-status"), "Vetting finished: 10 of 10 strands vetted.");
  assert.match(await page.textContent('[data-fid="vet-all"]'), /Vet whole report again/);
  assert.equal(await page.locator('.band-chip[data-section="1.1A-B1"] .chip.verdict.v-meets').count(), 1);
  assert.match(await page.textContent('.band-chip[data-section="1.1A-B2"]'), /Partly/);
  assert.match(await page.textContent("#band-1\\.1A-B2 .band-head"), /Partly meets/);
  assert.match(await page.textContent('.band-chip[data-section="1.1A-B3"]'), /Not yet/);
  assert.equal((await page.textContent('.band-chip[data-section="1.1A-B3"]')).replace(/\s+/g, " "), "1.1A Band 3: Complete, AI: Not yet",
    "the second chip is named as the AI's verdict, also for screen readers");
  assert.ok(await state(page, (s) => s.comments.some((c) => c.source === "ai")));
  assert.match(await page.textContent("#band-1\\.1A-B1 .band-summary"), /Mock summary for 1\.1A-B1/);
  // every answered question shows the AI's verdict on it; an answer the reply did not cover is marked, not skipped
  const verdictRows = await page.locator("#band-1\\.1A-B1 .qa").evaluateAll((rows) => rows.map((row) => {
    const verdict = row.querySelector(".answer-verdict");
    return [row.dataset.q, verdict ? `${verdict.querySelector(".chip").textContent.trim()} | ${verdict.querySelector(".answer-note").textContent}` : null];
  }));
  assert.deepEqual(verdictRows.slice(0, 3), [
    ["1", "AI: Partly meets | Mock note: add who did this."],
    ["2", "AI: Meets | Meets the indicator. Mock reason."],
    ["3", "AI: Not vetted | Not vetted: the AI's reply did not cover this answer. Vet this strand again, or vet this answer yourself."],
  ]);
  const blankQuestions = await state(page, (s) => s.report.sections.find((sec) => sec.id === "1.1A-B1").questions.filter((q) => !q.answered).map((q) => String(q.n)));
  assert.ok(verdictRows.every(([q, verdict]) => (verdict === null) === blankQuestions.includes(q)), "a blank question has no verdict, an answered one always has");
  const answeredCount = await state(page, (s) => s.report.sections.filter((sec) => sec.inScope).flatMap((sec) => sec.questions).filter((q) => q.answered).length);
  const verdictCount = await state(page, (s) => Object.values(s.results).flatMap((r) => r.answers).length);
  assert.equal(verdictCount, answeredCount, "one verdict per answered Band 1 to 3 question");
  assert.match(await page.textContent("#report-card"), /answers were not vetted \(marked in the review below\)/);
  assert.ok(await page.evaluate(() => { const e = new Event("beforeunload", { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; }),
    "leaving the page asks first once there are vetting comments");
  assert.deepEqual(errors, []);
  await context.close();
});

test("review: linking, edit, dismiss, comment on selection, filters, re-vet keeps the specialist's work", { skip }, async () => {
  const { page, context, errors, dialogs } = await newPage();
  await unlock(page);
  await loadSample(page);
  await vetAll(page);
  await page.click(`[data-fid="retry-${FAILING_STRAND}"]`);
  await page.waitForSelector('[data-fid="vet-all"]');

  // highlights sit on the quoted words, overlap by nesting, and leave the answer text untouched
  const band = page.locator("#band-1\\.1A-B1");
  const firstBlock = await state(page, (s) => s.report.sections.find((x) => x.id === "1.1A-B1").questions[0].blocks[0]);
  const blockEl = band.locator(`.blk[data-key="${firstBlock.key}"]`);
  assert.equal(await blockEl.textContent(), firstBlock.text);
  const [evidence, language] = await state(page, (s) => s.comments.filter((c) => c.source === "ai" && c.sectionId === "1.1A-B1" && c.q === 1));
  const marked = (id) => blockEl.locator(`mark[data-cid="${id}"]`).allTextContents().then((parts) => parts.join(""));
  assert.equal((await marked(evidence.id)).replace(/\s+/g, " "), evidence.quote.replace(/\s+/g, " "));
  assert.equal((await marked(language.id)).replace(/\s+/g, " "), language.quote.replace(/\s+/g, " "));
  assert.ok(await blockEl.locator("mark.hl mark.hl").count() > 0, "overlapping comments nest their highlights");

  // highlight -> comment
  // (click the tail of the passage: its head lies under the other comment's nested highlight, which would win)
  const tail = await blockEl.locator(`mark[data-cid="${language.id}"]`).last().evaluate((mark) => {
    mark.scrollIntoView({ block: "center", behavior: "instant" }); // the page scrolls smoothly by default
    const rect = [...mark.getClientRects()].pop();
    return { x: rect.right - 4, y: rect.top + rect.height / 2 };
  });
  await page.mouse.click(tail.x, tail.y);
  const languageCard = band.locator(`.cmt[data-cid="${language.id}"]`);
  assert.match(await languageCard.getAttribute("class"), /is-active/);
  assert.equal(await page.evaluate(() => document.activeElement.dataset.cid), language.id);
  // comment -> highlight
  await band.locator(`.cmt[data-cid="${evidence.id}"] .cmt-quote`).click();
  assert.match(await blockEl.locator(`mark[data-cid="${evidence.id}"]`).first().getAttribute("class"), /is-active/);
  assert.doesNotMatch(await languageCard.getAttribute("class"), /is-active/);
  // a comment without a quote marks its whole paragraph
  const unplaced = await state(page, (s) => s.comments.find((c) => c.source === "ai" && c.sectionId === "1.1A-B1" && c.q === 2));
  assert.equal(await band.locator(`mark.hl.whole[data-cid="${unplaced.id}"]`).count() > 0, true);

  // edit in place: saved to state as typed
  await languageCard.locator('textarea[data-field="comment"]').fill("Edited by the specialist.");
  assert.equal(await state(page, `(s) => s.comments.find((c) => c.id === "${language.id}").comment`), "Edited by the specialist.");

  // dismiss: greyed, out of the counts; restore brings it back
  const openBefore = Number(await tile(page, "open"));
  await page.click(`[data-fid="toggle-${evidence.id}"]`);
  assert.match(await band.locator(`.cmt[data-cid="${evidence.id}"]`).getAttribute("class"), /dismissed/);
  assert.equal(await band.locator(`.cmt[data-cid="${evidence.id}"]`).evaluate((card) => getComputedStyle(card).opacity), "1", "a dismissed card is not faded: its text stays readable");
  assert.equal(Number(await tile(page, "open")), openBefore - 1);
  assert.match(await blockEl.locator(`mark[data-cid="${evidence.id}"]`).first().getAttribute("class"), /dismissed/);
  assert.equal(await page.evaluate(() => document.activeElement.textContent), "Restore", "focus stays on the control after re-render");

  // filters
  await page.click('[data-fid="filter-open"]');
  assert.equal(await band.locator(`.cmt[data-cid="${evidence.id}"]`).count(), 0);
  await page.click('[data-fid="filter-open"]');
  await page.click('[data-fid="filter-language"]');
  assert.deepEqual([...new Set(await page.locator("#review-card .cmt").evaluateAll((cards) => cards.map((c) => c.dataset.category)))], ["language"]);
  assert.equal(await blockEl.locator("mark.hl").evaluateAll((marks, id) => marks.every((m) => m.dataset.cid === id), language.id), true);
  await page.click('[data-fid="filter-all"]');
  await page.click(`[data-fid="toggle-${evidence.id}"]`);
  assert.equal(Number(await tile(page, "open")), openBefore);

  // comment on selection: exact quote from one answer block
  const lastBlock = band.locator('.qa[data-q="1"] .blk').last();
  const picked = await lastBlock.evaluate((el) => {
    const node = document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode();
    const range = document.createRange();
    range.setStart(node, 2);
    range.setEnd(node, Math.min(18, node.data.length));
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    return { quote: range.toString().trim(), key: el.dataset.key };
  });
  await page.waitForSelector("#comment-on-selection:not(.hidden)");
  await page.click("#comment-on-selection");
  const mine = await state(page, (s) => s.comments.find((c) => c.source === "specialist"));
  assert.deepEqual([mine.quote, mine.blockKey, mine.sectionId, mine.q, mine.status], [picked.quote, picked.key, "1.1A-B1", 1, "open"]);
  assert.equal(await lastBlock.evaluate((el, c) => Number.isInteger(c.offset) && el.textContent.slice(c.offset, c.offset + c.quote.length), mine), mine.quote,
    "the comment records where in the paragraph the words were selected");
  assert.equal(await page.evaluate(() => document.activeElement.id), `comment-${mine.id}`, "the new comment is ready to type in");
  await page.keyboard.type("Name the meeting where this was shared.");
  assert.equal(await state(page, `(s) => s.comments.find((c) => c.id === "${mine.id}").comment`), "Name the meeting where this was shared.");
  assert.ok(await band.locator(`mark[data-cid="${mine.id}"]`).count() > 0);
  assert.ok(await page.isHidden("#comment-on-selection"));

  // a question-level comment
  await page.click('[data-fid="add-1.1A-B1-q2"]');
  const general = await state(page, (s) => s.comments.filter((c) => c.source === "specialist")[1]);
  assert.deepEqual([general.q, general.quote], [2, ""]);

  // re-vetting one strand replaces only that strand's AI comments (after a confirm)
  const otherStrandEdit = await state(page, (s) => s.comments.find((c) => c.source === "ai" && c.sectionId === "1.2A-B1").id);
  await page.evaluate((id) => window.SAApp.actions.patch(id, { comment: "Edited in another strand." }), otherStrandEdit);
  await page.click('[data-fid="revet-1.1A"]');
  await page.waitForSelector('[data-fid="revet-1.1A"]:not([disabled])');
  assert.match(dialogs.pop(), /Vetting strand 1\.1A again replaces \d+ AI comments.*Your own comments and the other strands stay/s);
  const after = await state(page, (s) => s.comments.map(({ id, source, comment, sectionId }) => ({ id, source, comment, sectionId })));
  assert.equal(after.filter((c) => c.source === "specialist").length, 2);
  assert.equal(after.find((c) => c.id === mine.id).comment, "Name the meeting where this was shared.");
  assert.equal(after.find((c) => c.id === otherStrandEdit).comment, "Edited in another strand.");
  assert.equal(after.some((c) => c.id === language.id), false, "the re-vetted strand's AI comments are replaced");
  assert.ok(after.some((c) => c.source === "ai" && c.sectionId === "1.1A-B1"));

  // strand tabs and jumping from the grid
  await page.click('.band-chip[data-section="2.1B-B1"]');
  assert.equal(await page.getAttribute('[data-fid="tab-2.1B"]', "aria-pressed"), "true");
  assert.match(await page.textContent("#review-card .strand-title"), /^2\.1B /);
  assert.deepEqual(errors, []);
  await context.close();
});

test("exports: both downloads are real .docx files with the right names", { skip }, async () => {
  const { page, context, errors, dialogs } = await newPage();
  await unlock(page);
  await loadSample(page);
  await vetAll(page);
  const dismissed = await state(page, (s) => s.comments.find((c) => c.source === "ai").id);
  await page.click(`[data-fid="toggle-${dismissed}"]`);
  const report = await state(page, (s) => ({ fileName: s.report.fileName, preschoolName: s.report.preschoolName }));
  const exportable = await state(page, (s) => s.comments.filter((c) => c.status === "open" && c.comment.trim()).length);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vetting-ui-"));

  async function download(selector) {
    const [file] = await Promise.all([page.waitForEvent("download"), page.click(selector)]);
    const target = path.join(dir, file.suggestedFilename());
    await file.saveAs(target);
    const bytes = fs.readFileSync(target);
    assert.ok(bytes.length > 2000, "file is not empty");
    return { name: file.suggestedFilename(), zip: await JSZip.loadAsync(bytes) };
  }

  await page.fill("#author-input", "Anita Teo");
  const vetted = await download("#download-vetted");
  assert.equal(vetted.name, `${report.fileName.replace(/\.docx$/, "")} - vetted.docx`);
  assert.ok(vetted.zip.file("word/document.xml"));
  const commentsXml = await vetted.zip.file("word/comments.xml").async("string");
  assert.equal((commentsXml.match(/<w:comment /g) || []).length, exportable, "one Word comment per open comment");
  assert.match(commentsXml, /w:author="Anita Teo"/);
  assert.match(commentsXml, /w:initials="AT"/);

  const summary = await download("#download-summary");
  assert.equal(summary.name, `${report.preschoolName || report.fileName.replace(/\.docx$/, "")} - vetting summary.docx`);
  const text = (await summary.zip.file("word/document.xml").async("string")).replace(/<[^>]+>/g, " ");
  assert.match(text, /Self-Appraisal Vetting Summary/);
  assert.match(text, /Band 1 of items 1\.1 to 4\.1 \(all ten strands\) must be complete for Certification level/);
  assert.match(text, /Mock summary for 1\.1A-B1\./);
  assert.match(text, /Question 1 · (Evidence|Language)/);
  assert.match(text, /Question 1, AI verdict: Partly meets\. Mock note: add who did this\./);
  assert.match(text, /Question 2, AI verdict: Meets the indicator\. Mock reason\./);
  assert.match(text, /Question 3, AI verdict: Not vetted: the AI(&apos;|')s reply did not cover this answer\./);
  assert.match(text, /4\.1B/);
  fs.rmSync(dir, { recursive: true, force: true });

  // loading another report asks first, because the comments would be lost
  assert.deepEqual(dialogs, []);
  await page.setInputFiles("#file-input", SAMPLE);
  await page.waitForFunction(() => window.SAApp.state.comments.every((c) => c.source === "check"));
  assert.equal(dialogs.length, 1);
  assert.match(dialogs[0], /discards the comments on this one/);
  assert.equal(await page.locator(".vet-cell.vs-done").count(), 0);
  assert.deepEqual(errors, []);
  await context.close();
});

test("a 401 while vetting returns to the gate and keeps the report", { skip }, async () => {
  const { page, context, errors } = await newPage({ vetStatus: 401 });
  await unlock(page);
  await loadSample(page);
  await page.click('[data-fid="vet-all"]');
  await page.waitForSelector("#gate:not(.hidden)");
  assert.match(await page.textContent("#gate-error"), /Session expired/);
  assert.equal(await page.evaluate(() => sessionStorage.getItem("vetting_password")), null);
  assert.ok(await state(page, (s) => Boolean(s.report) && !s.running));
  assert.deepEqual(errors, []);
  await context.close();
});

test("automatic checks: an edited repeat is caught, and a plain No to a yes/no question is not called brief", async () => {
  const { page, context, errors } = await newPage();
  const drafts = await page.evaluate(() => {
    const original = "Leaders meet all teachers on the first Monday of each term to review the curriculum plan and agree on the learning goals for every level, from Nursery 1 to Kindergarten 2, and the minutes of each meeting are filed in the shared curriculum folder for teachers to read.";
    const edited = original.replace("all teachers", "all teachers,").replace("Monday", "monday").replace("agree on", "agree upon"); // a comma, a capital, one word
    const other = "Teachers observe the children during learning centre time and record what each child chooses to do, so that the next plan builds on the interests the children have shown that week.";
    const question = (id, n, text, texts) => ({
      n, text, required: true, answered: true, blocks: texts.map((t, i) => ({ key: `${id}/q${n}/b${i}`, text: t, kind: "p" })),
      wordCount: texts.join(" ").split(/\s+/).filter(Boolean).length,
    });
    const section = (id, item, questions) => ({ id, item, strand: "A", band: 1, found: true, inScope: true, status: "complete", questions });
    const yesNo = "Did your preschool serve children with developmental needs? If yes, how were they supported?";
    return window.SAApp.runChecks({ sections: [
      section("1.1A-B1", "1.1", [question("1.1A-B1", 1, "Question 1", [original, other])]),
      section("4.1A-B1", "4.1", [
        question("4.1A-B1", 1, "Question 1", [edited]),
        question("4.1A-B1", 2, yesNo, ["No. Our preschool did not serve any child with developmental needs this year."]),
        question("4.1A-B1", 3, yesNo, ["Yes, two children."]),
        question("4.1A-B1", 4, "What did leaders do?", ["No."]),
      ]),
    ] });
  });
  assert.deepEqual(drafts.map((d) => `${d.sectionId} q${d.q} ${d.category}`), ["4.1A-B1 q3 clarity", "4.1A-B1 q4 clarity", "4.1A-B1 q1 language"]);
  assert.match(drafts[2].comment, /^This paragraph largely repeats what is written in 1\.1A Band 1, question 1\.$/);
  assert.equal(drafts[2].blockKey, "4.1A-B1/q1/b0");
  assert.match(drafts[0].comment, /brief \(3 words\)/);
  assert.deepEqual(errors, []);
  await context.close();
});

test("upload: the top of the report card ends up in view, under the top bar", { skip }, async () => {
  for (const reducedMotion of ["no-preference", "reduce"]) {
    const { page, context, errors } = await newPage({ reducedMotion });
    await unlock(page);
    for (const round of ["first", "second"]) { // the dropzone is already small on the second upload
      await loadSample(page);
      await settled(page);
      const view = await page.evaluate(() => {
        const top = (selector) => document.querySelector(selector).getBoundingClientRect();
        return { head: top("#report-card .card-head").top, callout: top("#report-card .callout").bottom, bar: top(".topbar").bottom, height: window.innerHeight };
      });
      assert.ok(view.head >= view.bar, `${round} upload, motion ${reducedMotion}: the preschool name (${view.head}px) is below the top bar (${view.bar}px)`);
      assert.ok(view.callout < view.height, `${round} upload: the Band 1 call-out is in view`);
    }
    assert.deepEqual(errors, []);
    await context.close();
  }
});

test("the sticky top bar never covers what was scrolled to: band heading at 380 px, grid at 900 px", { skip }, async () => {
  const narrow = await newPage({ width: 380 });
  await unlock(narrow.page);
  await loadSample(narrow.page);
  await narrow.page.click('.band-chip[data-section="2.1B-B1"]');
  await settled(narrow.page);
  const heading = await narrow.page.evaluate(() => document.querySelector("#band-2\\.1B-B1 h3").getBoundingClientRect().top);
  assert.ok(heading >= await topbarBottom(narrow.page), `the band heading (${heading}px) is below the top bar (${await topbarBottom(narrow.page)}px)`);
  assert.equal(await narrow.page.evaluate(() => document.activeElement.textContent), "Band 1");
  assert.deepEqual(narrow.errors, []);
  await narrow.context.close();

  // between 861 and 939 px the six grid columns used to run out of the card
  const medium = await newPage({ width: 900 });
  await unlock(medium.page);
  await loadSample(medium.page);
  await vetAll(medium.page);
  const overhang = await medium.page.evaluate(() => [...document.querySelectorAll(".cgrid-body .cgrid-row")].map((row) => {
    const style = getComputedStyle(row);
    const edge = row.getBoundingClientRect().right - parseFloat(style.paddingRight) - parseFloat(style.borderRightWidth);
    return Math.max(...[...row.children].map((cell) => cell.getBoundingClientRect().right)) - edge;
  }));
  assert.ok(overhang.every((px) => px <= 0.5), `cells stay inside their rows: ${overhang}`);
  assert.deepEqual(medium.errors, []);
  await medium.context.close();
});

test("a failed download says so beside the button and keeps saying so", { skip }, async () => {
  const { page, context, errors } = await newPage();
  await unlock(page);
  await loadSample(page);
  await page.evaluate(() => {
    window.realBuild = window.SAAnnotate.build;
    window.SAAnnotate.build = () => Promise.reject(new Error("boom"));
    // the button at the bottom edge of the window: the place for the message is below the fold
    document.querySelector("#download-vetted").scrollIntoView({ block: "end", behavior: "instant" });
  });
  await page.click("#download-vetted");
  await page.waitForSelector("#export-error .error-banner");
  assert.equal(await page.textContent("#export-error"), "The vetted report could not be made. boom");
  assert.equal(await page.getAttribute("#export-error", "role"), "alert");
  assert.equal(await page.locator("#global-errors .error-banner").count(), 0, "not at the top of the page, far from the button");
  await settled(page);
  const where = await page.evaluate(() => {
    const rect = document.querySelector("#export-error .error-banner").getBoundingClientRect();
    return { top: rect.top, bottom: rect.bottom, height: window.innerHeight };
  });
  assert.ok(where.top >= 0 && where.bottom <= where.height + 1, `the message is in view (${where.top} to ${where.bottom})`);
  // the next attempt clears it
  await page.evaluate(() => { window.SAAnnotate.build = window.realBuild; });
  await Promise.all([page.waitForEvent("download"), page.click("#download-vetted")]);
  assert.equal(await page.locator("#export-error .error-banner").count(), 0);
  assert.deepEqual(errors, []);
  await context.close();
});

test("comment boxes show all their text after the window is resized", { skip }, async () => {
  const { page, context, errors } = await newPage({ width: 820 });
  await unlock(page);
  await loadSample(page);
  await page.evaluate(() => window.SAApp.runVetting(["1.1A"]));
  await page.evaluate(() => {
    const long = "State what leaders did, how and when they did it and who was involved, and name the document that shows it. ".repeat(5);
    window.SAApp.state.comments.forEach((c) => window.SAApp.actions.patch(c.id, { comment: long }));
    window.SAApp.actions.setResult("1.1A-B1", { summary: long });
    window.SAApp.refresh();
  });
  const clipped = () => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => {
    const boxes = [...document.querySelectorAll("#review-card textarea")].filter((box) => box.offsetParent);
    resolve({ boxes: boxes.length, clipped: boxes.filter((box) => box.scrollHeight > box.clientHeight + 1).length });
  }))));
  const start = await clipped();
  assert.ok(start.boxes >= 9 && start.clipped === 0, JSON.stringify(start));
  for (const width of [1100, 380, 820]) {
    await page.setViewportSize({ width, height: 900 });
    assert.equal((await clipped()).clipped, 0, `no box is cut off at ${width} px`);
  }
  assert.deepEqual(errors, []);
  await context.close();
});

test("a comment on the second occurrence of a word stays there, on the page and in the Word file; Enter makes it", { skip }, async () => {
  const { page, context, errors } = await newPage();
  await unlock(page);
  await loadSample(page);
  assert.match(await page.textContent("#review-card > .note"), /within one paragraph.*press Enter/);
  // a word that occurs twice in one paragraph of the first band
  const target = await state(page, (s) => {
    for (const q of s.report.sections[0].questions) {
      for (const block of q.blocks) {
        for (const word of block.text.match(/[A-Za-z]{7,}/g) || []) {
          const [first, second] = [block.text.indexOf(word), block.text.lastIndexOf(word)];
          const whole = (at) => !/[A-Za-z]/.test(block.text[at - 1] || " ") && !/[A-Za-z]/.test(block.text[at + word.length] || " ");
          if (first !== second && whole(first) && whole(second)) return { key: block.key, text: block.text, word, first, second, q: q.n };
        }
      }
    }
    return null;
  });
  assert.ok(target, "the sample has a paragraph with a repeated word");
  const blockEl = page.locator(`.blk[data-key="${target.key}"]`);
  await blockEl.evaluate((el, t) => {
    const range = document.createRange();
    range.setStart(el.firstChild, t.second);
    range.setEnd(el.firstChild, t.second + t.word.length);
    window.getSelection().removeAllRanges();
    window.getSelection().addRange(range);
  }, target);
  await page.waitForSelector("#comment-on-selection:not(.hidden)");
  await page.keyboard.press("Enter"); // the keyboard path: the button itself cannot be reached with Tab
  const mine = await state(page, (s) => s.comments.find((c) => c.source === "specialist"));
  assert.deepEqual([mine.quote, mine.offset, mine.blockKey, mine.q], [target.word, target.second, target.key, target.q]);
  assert.equal(await page.evaluate(() => document.activeElement.id), `comment-${mine.id}`, "the new comment is ready to type in");
  await page.keyboard.type("Second occurrence.");
  // Enter while typing in a box is not taken for the shortcut
  await page.keyboard.press("Enter");
  assert.equal(await state(page, (s) => s.comments.filter((c) => c.source === "specialist").length), 1);

  const markedAt = await blockEl.evaluate((el, id) => {
    const before = document.createRange();
    before.selectNodeContents(el);
    before.setEndBefore(el.querySelector(`mark[data-cid="${id}"]`));
    return before.toString().length;
  }, mine.id);
  assert.equal(markedAt, target.second, "the highlight is on the occurrence that was selected");

  const [file] = await Promise.all([page.waitForEvent("download"), page.click("#download-vetted")]);
  const zip = await JSZip.loadAsync(fs.readFileSync(await file.path()));
  const xml = await zip.file("word/document.xml").async("string");
  const comments = paragraphsOf(await zip.file("word/comments.xml").async("string"));
  const id = /w:id="(\d+)"/.exec((await zip.file("word/comments.xml").async("string")).split("<w:comment ").find((c) => c.includes("Second occurrence.")))[1];
  assert.ok(comments.some((text) => text.includes("Second occurrence.")));
  const paragraph = xml.split("</w:p>").find((p) => p.includes(`<w:commentRangeStart w:id="${id}"/>`));
  const [before, after] = paragraph.slice(paragraph.lastIndexOf("<w:p>") + 1 || paragraph.lastIndexOf("<w:p ")).split(`<w:commentRangeStart w:id="${id}"/>`).map((part) => paragraphsOf(part)[0]);
  assert.equal(before.length, target.second, "the Word comment starts at the second occurrence");
  assert.ok(after.startsWith(target.word) && target.text.endsWith(after));
  assert.deepEqual(errors, []);
  await context.close();
});

test("keyboard focus stays in place after Vet, Retry, Dismiss, Delete and Add a suggestion", { skip }, async () => {
  const { page, context, errors } = await newPage();
  await unlock(page);
  await loadSample(page);
  const pressOn = async (fid) => {
    await page.focus(`[data-fid="${fid}"]`);
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => !window.SAApp.state.running);
  };
  await pressOn("vet-all");
  assert.equal(await activeFid(page), "vet-all", "after the run, focus is back on the vetting button");
  await pressOn(`retry-${FAILING_STRAND}`);
  assert.equal(await activeFid(page), `revet-${FAILING_STRAND}`, "Retry became Vet again; focus followed it");
  await pressOn("revet-1.1A");
  assert.equal(await activeFid(page), "revet-1.1A");

  // Dismiss under "Open only" and Delete remove the card that had the focus: focus goes to the question's Add button
  const [first] = await state(page, (s) => s.comments.filter((c) => c.source === "ai" && c.sectionId === "1.1A-B1" && c.q === 1));
  await page.click('[data-fid="filter-open"]');
  await page.focus(`[data-fid="toggle-${first.id}"]`);
  const scrollBefore = await page.evaluate(() => window.scrollY);
  await page.keyboard.press("Enter");
  assert.equal(await page.locator(`.cmt[data-cid="${first.id}"]`).count(), 0);
  assert.equal(await activeFid(page), "add-1.1A-B1-q1");
  assert.equal(await page.evaluate(() => window.scrollY), scrollBefore, "the page does not jump");
  await page.click('[data-fid="filter-open"]');
  await page.click('[data-fid="add-1.1A-B1-q2"]');
  const own = await state(page, (s) => s.comments.find((c) => c.source === "specialist"));
  await page.focus(`[data-fid="delete-${own.id}"]`);
  await page.keyboard.press("Enter");
  assert.equal(await activeFid(page), "add-1.1A-B1-q2");

  // an opened, still empty suggestion box survives a re-render (one happens whenever a strand finishes vetting)
  const plain = await state(page, (s) => s.comments.find((c) => c.source === "ai" && c.sectionId === "1.1A-B1" && !c.suggestion && c.status === "open"));
  await page.click(`[data-fid="suggest-${plain.id}"]`);
  await page.evaluate(() => window.SAApp.refresh());
  assert.equal(await activeFid(page), `suggestion-${plain.id}`);
  await page.keyboard.type("Add the month.");
  assert.equal(await state(page, `(s) => s.comments.find((c) => c.id === "${plain.id}").suggestion`), "Add the month.");
  assert.deepEqual(errors, []);
  await context.close();
});

test("Band 1 call-out: complete means answered; the AI's verdict is stated beside it and can be corrected before export", { skip }, async () => {
  const { page, context, errors } = await newPage({ verdicts: { 1: "not_yet", 2: "partly", 3: "not_yet" } });
  await unlock(page);
  await loadSample(page);
  // make every Band 1 complete, as in a report with something typed in every box
  await page.evaluate(() => {
    window.SAApp.state.report.sections.filter((s) => s.band === 1).forEach((s) => { s.status = "complete"; });
    window.SAApp.refresh();
  });
  const callout = page.locator("#report-card .callout").first();
  assert.match(await callout.getAttribute("class"), /\bgood\b/);
  assert.match(await callout.textContent(), /complete for all 10 strands: every required question has a response.*not that they meet the indicators/);

  await page.evaluate(() => window.SAApp.runVetting(["1.1A"]));
  assert.doesNotMatch(await callout.getAttribute("class"), /\bgood\b|\bblocking\b/);
  assert.match(await callout.textContent(), /complete for all 10 strands.*AI vetting found gaps in Band 1 for 1 strand: 1\.1A \(not yet\)\./);
  assert.equal(await tile(page, "band1"), "10/10", "completeness itself is unchanged");
  assert.equal(await page.locator(".band-chip .flag").count(), 0, "an AI verdict does not raise the Blocks Certification flag");

  async function summaryParagraphs() {
    const [file] = await Promise.all([page.waitForEvent("download"), page.click("#download-summary")]);
    const zip = await JSZip.loadAsync(fs.readFileSync(await file.path()));
    return paragraphsOf(await zip.file("word/document.xml").async("string"));
  }
  let lines = await summaryParagraphs();
  assert.ok(lines.some((line) => /Band 1 complete: 10 of 10 strands\..*AI vetting found gaps in Band 1 for 1 strand: 1\.1A \(not yet\)\./.test(line)));
  assert.ok(lines.includes("Band 1: Complete, not yet") && lines.includes("Mock summary for 1.1A-B1."));

  // the specialist disagrees: she changes one verdict, rewrites one summary, and clears a verdict and its summary
  const head = page.locator("#band-1\\.1A-B1 .band-head");
  assert.match(await head.textContent(), /Not yet/);
  await page.focus('[data-fid="verdict-1.1A-B1"]');
  await page.selectOption('[data-fid="verdict-1.1A-B1"]', "meets");
  assert.equal(await activeFid(page), "verdict-1.1A-B1");
  assert.equal(await head.locator(".chip.verdict.v-meets").count(), 1);
  assert.match(await callout.getAttribute("class"), /\bgood\b/);
  assert.doesNotMatch(await callout.textContent(), /AI vetting rates/);
  assert.equal(await page.locator('.band-chip[data-section="1.1A-B1"] .chip.v-meets').count(), 1);
  await page.fill('[data-fid="summary-1.1A-B2"]', "Rewritten by the specialist.");
  await page.selectOption('[data-fid="verdict-1.1A-B3"]', "");
  await page.fill('[data-fid="summary-1.1A-B3"]', "");
  assert.equal(await page.locator("#band-1\\.1A-B3 .band-head .chip.verdict").count(), 0);
  assert.equal(await page.locator('.band-chip[data-section="1.1A-B3"] .chip.verdict').count(), 0);
  const shown = ({ verdict, summary }) => ({ verdict, summary });
  assert.deepEqual(await state(page, (s) => [s.results["1.1A-B1"], s.results["1.1A-B2"], s.results["1.1A-B3"], s.dirty])
    .then(([a, b, c, dirty]) => [shown(a), shown(b), shown(c), dirty]), [
    { verdict: "meets", summary: "Mock summary for 1.1A-B1." }, { verdict: "partly", summary: "Rewritten by the specialist." }, { verdict: null, summary: "" }, true,
  ]);

  lines = await summaryParagraphs();
  assert.ok(lines.includes("Band 1: Complete, meets") && lines.includes("Rewritten by the specialist."));
  assert.ok(lines.includes("Band 3: Complete"), "a cleared verdict prints nothing");
  assert.ok(lines.includes("Band 3: Complete, not vetted"), "a band that was not vetted still says so");
  assert.ok(!lines.some((line) => /Mock summary for 1\.1A-B[23]|AI vetting rates/.test(line)));
  assert.deepEqual(errors, []);
  await context.close();
});

test("the AI's verdict on an answer can be changed or cleared, and the summary prints only what remains", { skip }, async () => {
  const { page, context, errors } = await newPage();
  await unlock(page);
  await loadSample(page);
  await page.evaluate(() => window.SAApp.runVetting(["1.1A"]));
  const AI_Q1 = "Question 1, AI verdict: Partly meets. Mock note: add who did this.";
  const AI_Q2 = "Question 2, AI verdict: Meets the indicator. Mock reason.";
  const count = (lines, wanted) => lines.filter((line) => line === wanted).length;
  async function summaryParagraphs() {
    const [file] = await Promise.all([page.waitForEvent("download"), page.click("#download-summary")]);
    const zip = await JSZip.loadAsync(fs.readFileSync(await file.path()));
    return paragraphsOf(await zip.file("word/document.xml").async("string"));
  }
  const has = (id, q) => page.evaluate((args) => window.SAApp.state.results[args.id].answers.some((a) => a.q === args.q), { id, q });
  const [q1, q2] = [[], []];
  for (const id of ["1.1A-B1", "1.1A-B2", "1.1A-B3"]) {
    q1.push(await has(id, 1));
    q2.push(await has(id, 2));
  }
  assert.ok(q1.every(Boolean) && q2[0], "the sample answers question 1 of every 1.1A band and question 2 of Band 1");
  let lines = await summaryParagraphs();
  assert.equal(count(lines, AI_Q1), 3);
  assert.equal(count(lines, AI_Q2), q2.filter(Boolean).length);

  // Band 1: she changes the verdict on question 1 and clears the one on question 2
  await page.evaluate(() => { window.before = window.SAApp.state.results["1.1A-B1"].answers; });
  const row = (n) => page.locator(`#band-1\\.1A-B1 .qa[data-q="${n}"] .answer-verdict`);
  await page.focus('[data-fid="answer-verdict-1.1A-B1-q1"]');
  await page.selectOption('[data-fid="answer-verdict-1.1A-B1-q1"]', "meets");
  assert.equal(await activeFid(page), "answer-verdict-1.1A-B1-q1", "focus stays on the control after the change");
  assert.equal((await row(1).locator(".chip").textContent()).trim(), "Meets", "her own verdict is not labelled as the AI's");
  assert.doesNotMatch(await row(1).textContent(), /Mock note/);
  await page.selectOption('[data-fid="answer-verdict-1.1A-B1-q2"]', "");
  assert.equal(await row(2).locator(".chip").count(), 0);
  assert.deepEqual(await page.evaluate(() => {
    const now = window.SAApp.state.results["1.1A-B1"].answers;
    return [now !== window.before, window.before.slice(0, 2).map((a) => a.verdict), now.slice(0, 2).map((a) => [a.verdict, a.note, a.edited])];
  }), [true, ["partly", "meets"], [["meets", "", true], [null, "", true]]], "the earlier answers are replaced, not changed in place");
  // Band 2: an open comment on question 1 says the same as the AI's note, so the note is not printed twice
  await page.evaluate(() => {
    const SA = window.SAApp;
    const comment = SA.state.comments.find((c) => c.sectionId === "1.1A-B2" && c.q === 1 && c.source === "ai");
    SA.actions.patch(comment.id, { comment: "Mock note: add who did this." });
  });
  // Band 3: she clears the band's verdict, so the AI's lines on its answers go too
  await page.selectOption('[data-fid="verdict-1.1A-B3"]', "");

  lines = await summaryParagraphs();
  assert.equal(count(lines, "Question 1, verdict: Meets."), 1);
  assert.equal(count(lines, "Question 1, AI verdict: Partly meets."), 1);
  assert.equal(count(lines, AI_Q1), 0);
  assert.equal(count(lines, AI_Q2), q2[1] ? 1 : 0, "only Band 2 still prints the AI's verdict on question 2");
  assert.equal(count(lines, "Mock note: add who did this."), 1, "the comment itself is still printed");
  assert.ok(!lines.some((line) => /^Question \d+: /.test(line)), "no verdict line is left unlabelled");
  assert.deepEqual(errors, []);
  await context.close();
});

test("Lock closes the report: nothing of it is left in the page behind the gate", { skip }, async () => {
  const { page, context, errors, dialogs } = await newPage();
  await unlock(page);
  await loadSample(page);
  await page.click('[data-fid="add-1.1A-B1-q1"]');
  await page.keyboard.type("Work that would be lost.");
  assert.ok((await page.evaluate(() => document.querySelector("#review-card").textContent.length)) > 1000);
  await page.click("#lock-btn");
  assert.ok(await page.isVisible("#gate"));
  assert.match(dialogs.pop(), /Locking closes this report and discards its comments/);
  assert.equal(await page.evaluate(() => sessionStorage.getItem("vetting_password")), null);
  assert.deepEqual(await page.evaluate(() => ["#report-card", "#review-card"].map((id) => document.querySelector(id).textContent.length)), [0, 0]);
  assert.deepEqual(await state(page, (s) => [s.report, s.comments.length, s.dirty]), [null, 0, false]);
  await unlock(page);
  assert.ok(await page.isHidden("#report-card") && await page.isHidden("#review-card") && await page.isHidden("#export-card"));
  assert.match(await page.textContent("#drop-title"), /^Drop the self-appraisal report/);
  assert.doesNotMatch(await page.getAttribute("#dropzone", "class"), /compact/);
  assert.deepEqual(errors, []);
  await context.close();
});

test("380 px wide: every screen fits without sideways scrolling", { skip }, async () => {
  for (const colorScheme of ["light", "dark"]) {
    const { page, context, errors } = await newPage({ width: 380, colorScheme });
    assert.ok(await noSideScroll(page), "gate");
    await shot(page, `gate-${colorScheme}-380`);
    await unlock(page);
    assert.ok(await noSideScroll(page), "upload");
    await shot(page, `upload-${colorScheme}-380`);
    await loadSample(page);
    assert.ok(await noSideScroll(page), "completeness");
    await vetAll(page);
    await page.click(`[data-fid="retry-${FAILING_STRAND}"]`);
    await page.waitForSelector('[data-fid="vet-all"]');
    assert.ok(await noSideScroll(page), "after vetting");
    await shot(page, `completeness-${colorScheme}-380`, "#report-card");
    await page.click('.band-chip[data-section="1.1A-B1"]');
    assert.ok(await noSideScroll(page), "review");
    await shot(page, `review-${colorScheme}-380`, "#review-card");
    await shot(page, `review-answer-${colorScheme}-380`, '#band-1\\.1A-B1 .qa[data-q="1"]');
    assert.deepEqual(errors, []);
    await context.close();
  }
});

test("screenshots at 1280 px (only when SA_SHOTS is set)", { skip: skip || (SHOTS ? false : "SA_SHOTS not set") }, async () => {
  for (const colorScheme of ["light", "dark"]) {
    const { page, context } = await newPage({ colorScheme });
    await shot(page, `gate-${colorScheme}-1280`);
    await unlock(page);
    await shot(page, `upload-${colorScheme}-1280`);
    await loadSample(page);
    await vetAll(page);
    await shot(page, `completeness-retry-${colorScheme}-1280`, "#report-card");
    await page.click(`[data-fid="retry-${FAILING_STRAND}"]`);
    await page.waitForSelector('[data-fid="vet-all"]');
    await shot(page, `completeness-${colorScheme}-1280`, "#report-card");
    await shot(page, `review-${colorScheme}-1280`, "#review-card");
    await shot(page, `export-${colorScheme}-1280`, "#export-card");
    await context.close();
  }
});
