"use strict";

// The whole app end to end in headless Chromium: real parser, annotator and UI from a local static server, and the
// REAL edge-function handler (supabase/functions/centre-vetting/index.ts) answering the page's API calls in Node.
// Only the AI provider behind the function is a stand-in: it reads the answers out of the prompt the function
// built and replies as a model would. Nothing leaves the machine (Google Fonts is answered with an empty sheet).
//   cd centre-vetting && NODE_PATH=<testenv>/node_modules node --test tests/e2e.test.cjs
// SA_FIXTURES = folder with sample-sa.docx and sample-sa-planted.json (never kept in the repo).
// The downloads and the LibreOffice PDF are left in <tmp>/e2e-out so they can be opened in Word afterwards.

const { test, before, after } = require("node:test");
const assert = require("node:assert");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { chromium } = require("playwright");
const JSZip = require("jszip");
const { DOMParser, onErrorStopParsing } = require("@xmldom/xmldom");

const ROOT = path.join(__dirname, "..");
const FIXTURES = process.env.SA_FIXTURES || path.resolve(__dirname, "../../vetting-work/fixtures");
const SAMPLE = path.join(FIXTURES, "sample-sa.docx");
const PLANTED = path.join(FIXTURES, "sample-sa-planted.json");
const FUNCTION = path.join(ROOT, "supabase/functions/centre-vetting/index.ts");
const OUT = path.join(os.tmpdir(), "e2e-out");
const LO_PROFILE = path.join(os.tmpdir(), "lo-e2e");
const API_URL = "https://hrbhwnscjeokaovoivmn.supabase.co/functions/v1/centre-vetting";
const FONTS = /^https:\/\/fonts\.(googleapis|gstatic)\.com\//;
const PASSWORD = "e2e-vetting-password";
const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const MIME = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".png": "image/png" };
const VERDICT_BY_BAND = { 1: "meets", 2: "partly", 3: "not_yet" };
const EDITED = 'Edited by the specialist: say who led this & when, e.g. "<Term 1>".';
const TYPED = EDITED.replace("say", "\u000bsay"); // a line break pasted from Word arrives as a vertical tab, which XML forbids
const OWN = "Specialist's own comment on the selected words.";
const skip = !fs.existsSync(SAMPLE) || !fs.existsSync(PLANTED) ? `fixtures not found in ${FIXTURES}`
  : !fs.existsSync(path.join(path.dirname(FUNCTION), "guidance.ts")) ? "guidance.ts has not been generated (tools/make-guidance.mjs)"
    : false;

const provider = { busy: false }; // the stand-in AI provider behind the function
const realFetch = globalThis.fetch;
let server, browser, origin, handler, lockedHandler;

// ===== the stand-in AI model =====
// Reads "## <band id> Question <n>" headings and "[<block key>] <text>" lines from the function's user prompt.
function answersIn(prompt) {
  const sections = new Map();
  let blocks = null;
  for (const line of prompt.split("\n")) {
    const heading = /^## (\S+) Question (\d+)$/.exec(line);
    const block = /^\[([^\]]+)\] (.*)$/.exec(line);
    if (heading) {
      blocks = [];
      sections.set(heading[1], [...(sections.get(heading[1]) || []), { n: Number(heading[2]), blocks }]);
    } else if (block && blocks) blocks.push({ key: block[1], text: block[2] });
  }
  return sections;
}

// Per band: a quote from the first block, a quote from the last block under a wrong key (the function must find
// it), and a comment with no quote and no block key at all.
function fakeReview(prompt) {
  const sections = [...answersIn(prompt)].map(([id, questions]) => {
    const first = questions[0], last = questions[questions.length - 1];
    const lastBlock = last.blocks[last.blocks.length - 1];
    return {
      id, verdict: VERDICT_BY_BAND[id.slice(-1)], summary: `Fake summary for ${id}.`,
      // the model's working: a verdict for every answer except the last one of the band, which it "forgets"
      checks: questions.slice(0, -1).map((q) => ({ q: q.n, asked: "a", given: "b", gaps: "", verdict: "meets", note: "" })),
      comments: [
        { q: first.n, blockKey: first.blocks[0].key, quote: /\S+(?: \S+){0,6}/.exec(first.blocks[0].text)[0], category: "evidence", comment: `Fake evidence comment on ${id}.`, suggestion: "State who did this and when." },
        { q: last.n, blockKey: "not-a-key", quote: /\S+(?: \S+){0,4}$/.exec(lastBlock.text.trimEnd())[0], category: "language", comment: `Fake language comment on ${id}.`, suggestion: "" },
        { q: first.n, quote: "", category: "relevance", comment: `Fake unplaced comment on ${id}.`, suggestion: "" },
      ],
    };
  });
  return { sections };
}

function fakeProvider(url, init) {
  if (provider.busy) return Promise.resolve(Response.json({ error: { message: "quota exceeded" } }, { status: 429 }));
  const prompt = JSON.parse(init.body).contents[0].parts[0].text;
  return Promise.resolve(Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(fakeReview(prompt)) }] } }] }));
}

// Imports a fresh copy of the function with this environment → the handler it gave to Deno.serve.
async function loadFunction(env, tag) {
  let served;
  globalThis.Deno = { env: { get: (name) => env[name] }, serve: (fn) => { served = fn; } };
  await import(`${pathToFileURL(FUNCTION).href}?e2e=${tag}`);
  return served;
}

before(async () => {
  if (skip) return;
  globalThis.fetch = fakeProvider;
  handler = await loadFunction({ CENTRE_VETTING_PASSWORD: PASSWORD, GEMINI_API_KEY: "not-a-real-key" }, "open");
  lockedHandler = await loadFunction({ CENTRE_VETTING_PASSWORD: "changed", GEMINI_API_KEY: "not-a-real-key" }, "locked");
  server = http.createServer((req, res) => {
    const file = path.join(ROOT, decodeURIComponent(new URL(req.url, "http://x").pathname));
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream" });
    res.end(fs.readFileSync(file));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch();
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });
});

after(async () => {
  globalThis.fetch = realFetch;
  if (browser) await browser.close();
  if (server) await new Promise((resolve) => server.close(resolve));
});

// ===== the page and its network =====
// net.mode: "ok" | "locked" (password changed) | "bad" (request spoilt on the way) | "offline" | "hang" | 504
async function answerApi(route, net) {
  const request = route.request();
  const body = JSON.parse(request.postData());
  const call = { body, status: 0, cors: "" };
  if (body.action !== "status") net.api.push(call); // the AI usage card's own request is not part of the flows counted here
  if (net.mode === "offline") return route.abort("internetdisconnected");
  if (net.mode === "hang") return undefined; // never answered: the page's own timeout has to end it
  const sent = net.mode === "bad" ? { ...body, strand: "9.9Z" } : body;
  const response = net.mode === 504
    ? Response.json({ error: "Request timed out" }, { status: 504, headers: { "Access-Control-Allow-Origin": "*" } })
    : await (net.mode === "locked" ? lockedHandler : handler)(new Request(API_URL, { method: "POST", body: JSON.stringify(sent) }));
  call.status = response.status;
  call.cors = response.headers.get("Access-Control-Allow-Origin");
  return route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() });
}

async function openApp() {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
  const page = await context.newPage();
  const net = { mode: "ok", api: [], fonts: 0, elsewhere: [] };
  const seen = { console: [], errors: [], dialogs: [] };
  page.on("console", (msg) => { if (["error", "warning"].includes(msg.type())) seen.console.push(`${msg.type()}: ${msg.text()}`); });
  page.on("pageerror", (err) => seen.errors.push(err.message));
  page.on("dialog", (dialog) => { seen.dialogs.push(dialog.message()); return dialog.accept(); });
  await context.route("**/*", (route) => {
    const url = route.request().url();
    if (url.startsWith(`${origin}/`)) return route.continue();
    if (url === API_URL) return answerApi(route, net);
    if (!FONTS.test(url)) { net.elsewhere.push(url); return route.abort(); }
    net.fonts += 1;
    return route.fulfill({ status: 200, contentType: "text/css", body: "" });
  });
  await page.goto(`${origin}/index.html`);
  return { page, context, net, seen };
}

async function unlock(page) {
  await page.fill("#gate-input", PASSWORD);
  await page.click("#gate-btn");
  await page.waitForSelector("#app:not(.hidden)");
}

async function upload(page, file) {
  await page.setInputFiles("#file-input", file);
  await page.waitForFunction((name) => window.SAApp.state.report && window.SAApp.state.report.fileName === name, path.basename(file));
}

async function vetAll(page) {
  await page.click('[data-fid="vet-all"]');
  await page.waitForSelector('[data-fid="vet-all"]', { timeout: 60000 }); // the button returns when the run ends
}

async function download(page, selector) {
  const [file] = await Promise.all([page.waitForEvent("download"), page.click(selector)]);
  const target = path.join(OUT, file.suggestedFilename());
  await file.saveAs(target);
  return target;
}

const appState = (page) => page.evaluate(() => JSON.parse(JSON.stringify(window.SAApp.state)));
const exportable = (state) => state.comments.filter((c) => c.status === "open" && c.comment.trim());
const wordText = (c) => [c.comment.trim(), c.suggestion.trim() && `Suggested: ${c.suggestion.trim()}`].filter(Boolean).join("\n").replace(/\u000b/g, "");
const vetCalls = (net) => net.api.filter((call) => call.body.action === "vet");
const vetCell = (page, strand) => page.locator(`.cgrid-row[data-strand="${strand}"] .vet-cell`);
const cardOf = (id) => `.cmt[data-cid="${id}"]`;

// ===== reading a .docx in Node =====
const kids = (el, name) => Array.from(el.childNodes).filter((n) => n.nodeType === 1 && n.localName === name);
const textOf = (el) => Array.from(el.getElementsByTagNameNS(W, "t")).map((t) => t.textContent).join("");
const squeezed = (text) => text.replace(/\s+/g, "");

function walk(node, visit) {
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.nodeType !== 1) continue;
    visit(child);
    walk(child, visit);
  }
}

// Every .xml and .rels part must be well-formed. → { document, comments } as DOM documents.
async function openDocx(file) {
  const zip = await JSZip.loadAsync(fs.readFileSync(file));
  const parts = {};
  for (const name of Object.keys(zip.files).filter((n) => /\.(xml|rels)$/.test(n))) {
    try {
      parts[name] = new DOMParser({ onError: onErrorStopParsing }).parseFromString(await zip.file(name).async("string"), "text/xml");
    } catch (error) {
      assert.fail(`${path.basename(file)}: ${name} is not well-formed XML: ${error.message}`);
    }
  }
  return { document: parts["word/document.xml"], comments: parts["word/comments.xml"] };
}

const wordComments = (docx) => Array.from(docx.comments.getElementsByTagNameNS(W, "comment")).map((c) => ({
  id: c.getAttributeNS(W, "id"), author: c.getAttributeNS(W, "author"), initials: c.getAttributeNS(W, "initials"),
  text: kids(c, "p").map(textOf).join("\n"),
}));

const isYellow = (run) => kids(run, "rPr").flatMap((rPr) => kids(rPr, "highlight")).some((h) => h.getAttributeNS(W, "val") === "yellow");

// comment id → { marks: the comment marks in document order, text: the text inside the range, runs, yellow }
function wordAnchors(docx) {
  const anchors = new Map();
  const open = new Set();
  const entry = (id) => anchors.get(id) || anchors.set(id, { marks: [], text: "", runs: 0, yellow: 0 }).get(id);
  walk(docx.document.documentElement, (el) => {
    if (el.namespaceURI !== W) return;
    if (/^comment(RangeStart|RangeEnd|Reference)$/.test(el.localName)) {
      const id = el.getAttributeNS(W, "id");
      entry(id).marks.push(el.localName);
      if (el.localName === "commentRangeStart") open.add(id);
      if (el.localName === "commentRangeEnd") open.delete(id);
    } else if (el.localName === "t") {
      for (const id of open) {
        const anchor = entry(id);
        anchor.text += el.textContent;
        anchor.runs += 1;
        anchor.yellow += isYellow(el.parentNode) ? 1 : 0;
      }
    }
  });
  return anchors;
}

// ===== the flow =====
test("upload, completeness, vetting, review, both exports and a second upload of the vetted report", { skip }, async (t) => {
  const { page, context, net, seen } = await openApp();
  const planted = JSON.parse(fs.readFileSync(PLANTED, "utf8")).filter((p) => p.type === "blank");
  const blankBands = [...new Set(planted.map((p) => p.id))].sort();
  let first, state, picked, vettedFile, summaryFile;
  const ai = (kind, sectionId) => state.comments.find((c) => c.comment === `Fake ${kind} comment on ${sectionId}.`);

  await t.test("the password is checked by the function, then the sample report is read", async () => {
    await unlock(page);
    assert.deepEqual(net.api.map((call) => [call.body.action, call.status]), [["verify", 200]]);
    await upload(page, SAMPLE);
    first = await appState(page);
    assert.equal(first.report.sections.length, 50);
    const { RUBRIC } = await import(pathToFileURL(path.join(path.dirname(FUNCTION), "rubric.ts")).href);
    assert.deepEqual(await page.evaluate(() => window.SA_RUBRIC), RUBRIC, "the page and the function use the same rubric");
    assert.ok(first.report.preschoolName.length > 3, "the preschool name is read");
    assert.equal(await page.textContent("#report-card h2"), first.report.preschoolName);
  });

  await t.test("completeness matches the planted manifest", async () => {
    const inScope = first.report.sections.filter((s) => s.inScope);
    assert.deepEqual(inScope.filter((s) => s.status !== "complete").map((s) => s.id).sort(), blankBands);
    assert.deepEqual(blankBands, ["2.1B-B1", "3.1B-B3", "4.1B-B3"]);
    const count = (bands) => blankBands.filter((id) => bands.includes(id.slice(-1))).length;
    assert.equal(await page.getAttribute('.stat-tile[data-stat="band1"] .value', "data-final"), `${10 - count(["1"])}/10`);
    assert.equal(await page.getAttribute('.stat-tile[data-stat="band23"] .value', "data-final"), `${20 - count(["2", "3"])}/20`);
    for (const section of inScope) {
      const chip = await page.getAttribute(`.band-chip[data-section="${section.id}"] .chip`, "class");
      const want = section.id === "2.1B-B1" ? "partial" : blankBands.includes(section.id) ? "empty" : "complete";
      assert.match(chip, new RegExp(`st-${want}\\b`), section.id);
    }
    // the Band 1 gap is called out as blocking Certification level, and only that one
    assert.match(await page.textContent('.band-chip[data-section="2.1B-B1"]'), /Partial.*Blocks Certification/);
    assert.equal(await page.locator(".band-chip .flag").count(), 1);
    assert.match(await page.textContent(".callout.blocking"), /Band 1 is not complete for 1 of 10 strands: 2\.1B \(partial\)\. This blocks Certification level/);
    assert.match(await page.textContent('.band-chip[data-section="3.1B-B3"]'), /Blank/);
    assert.match(await page.textContent('.band-chip[data-section="4.1B-B3"]'), /Blank/);
    // each planted blank is covered by a check comment made without AI
    const missing = first.comments.filter((c) => c.category === "missing").map((c) => `${c.sectionId} q${c.q}: ${c.comment}`).sort();
    assert.equal(missing.length, 3);
    assert.match(missing[0], /^2\.1B-B1 q2: No response has been given to this question\. Band 1 must be complete for Certification level\./);
    assert.match(missing[1], /^3\.1B-B3 q1: Band 3 of 3\.1B has been left blank\./);
    assert.match(missing[2], /^4\.1B-B3 q1: Band 3 of 4\.1B has been left blank\./);
    assert.equal(vetCalls(net).length, 0, "nothing is sent for vetting before the specialist asks");
  });

  await t.test("vetting: one accepted request per strand, verdicts and comments come back in the contract's shape", async () => {
    await vetAll(page);
    state = await appState(page);
    const strands = [...new Set(first.report.sections.map((s) => s.item + s.strand))];
    assert.deepEqual(vetCalls(net).map((call) => [call.body.strand, call.status]), strands.map((strand) => [strand, 200]));
    for (const { body } of vetCalls(net)) {
      assert.deepEqual(Object.keys(body).sort(), ["action", "password", "sections", "strand"]);
      assert.ok(body.sections.every((s) => s.id.startsWith(`${body.strand}-B`) && Number(s.id.slice(-1)) <= 3), "Bands 1 to 3 of that strand only");
    }
    assert.equal(await page.locator(".vet-cell.vs-done").count(), 10);
    await page.waitForSelector(".confetti-burst", { state: "attached" });

    const vetted = first.report.sections.filter((s) => s.inScope && s.questions.some((q) => q.answered));
    assert.equal(vetted.length, 28);
    assert.equal(state.comments.filter((c) => c.source === "ai").length, vetted.length * 3);
    for (const section of vetted) {
      // every answer sent comes back with a verdict: the first has a relevance comment, so its "meets" is corrected;
      // the last was left out of the model's working and is judged by its comment; the ones between meet.
      const sent = section.questions.filter((q) => q.answered).map((q) => q.n);
      const answers = sent.map((q, i) => (i === sent.length - 1 ? { q, verdict: "partly", note: "See the comments on this answer." }
        : i === 0 ? { q, verdict: "partly", note: "See the comments on this answer." } : { q, verdict: "meets", note: "Meets the indicator." }));
      assert.deepEqual(state.results[section.id], { verdict: VERDICT_BY_BAND[section.band], summary: `Fake summary for ${section.id}.`, answers });
      assert.equal(await page.locator(`.band-chip[data-section="${section.id}"] .chip.v-${VERDICT_BY_BAND[section.band]}`).count(), 1, section.id);
      const blockText = (key) => section.questions.flatMap((q) => q.blocks).find((b) => b.key === key).text;
      const [evidence, language, unplaced] = ["evidence", "language", "unplaced"].map((kind) => ai(kind, section.id));
      assert.ok(evidence.quote && blockText(evidence.blockKey).includes(evidence.quote), `${section.id}: the quote is in its block`);
      assert.ok(language.quote && blockText(language.blockKey).includes(language.quote), `${section.id}: the function found the block of a mis-keyed quote`);
      assert.equal(unplaced.quote, "");
      assert.equal(unplaced.blockKey, section.questions.find((q) => q.n === unplaced.q).blocks[0].key);
    }
    assert.equal(state.results["3.1B-B3"], undefined, "a blank band is not sent");
    const mark = page.locator(`#band-1\\.1A-B1 mark[data-cid="${ai("evidence", "1.1A-B1").id}"]`);
    assert.equal((await mark.allTextContents()).join(""), ai("evidence", "1.1A-B1").quote, "the quoted words are highlighted in the review");
  });

  await t.test("the specialist edits one comment, dismisses one and adds one on selected words", async () => {
    await page.fill(`${cardOf(ai("evidence", "1.1A-B1").id)} textarea[data-field="comment"]`, TYPED);
    await page.click(`[data-fid="toggle-${ai("language", "1.1A-B1").id}"]`);
    picked = await page.locator('#band-1\\.1A-B1 .qa[data-q="2"] .blk').first().evaluate((el) => {
      const node = document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode();
      const range = document.createRange();
      range.setStart(node, 3);
      range.setEnd(node, Math.min(34, node.data.length));
      window.getSelection().removeAllRanges();
      window.getSelection().addRange(range);
      return { quote: range.toString().trim(), blockKey: el.dataset.key };
    });
    await page.click("#comment-on-selection");
    await page.keyboard.type(OWN);
    state = await appState(page);
    const own = state.comments.find((c) => c.source === "specialist");
    assert.deepEqual([own.comment, own.quote, own.blockKey, own.sectionId, own.q], [OWN, picked.quote, picked.blockKey, "1.1A-B1", 2]);
    assert.equal(state.comments.find((c) => c.comment === TYPED).source, "ai");
    assert.equal(ai("language", "1.1A-B1").status, "dismissed");
  });

  await t.test("the vetted report has one Word comment per open comment, on the quoted words", async () => {
    await page.fill("#author-input", "Anita Teo");
    vettedFile = await download(page, "#download-vetted");
    assert.equal(path.basename(vettedFile), "sample-sa - vetted.docx");
    const docx = await openDocx(vettedFile);
    const comments = wordComments(docx);
    const expected = exportable(state);
    assert.equal(comments.length, expected.length);
    assert.equal(expected.length, state.comments.length - 1, "everything except the dismissed comment");
    assert.deepEqual(comments.map((c) => c.text).sort(), expected.map(wordText).sort());
    assert.ok(comments.every((c) => c.author === "Anita Teo" && c.initials === "AT"));
    const texts = comments.map((c) => c.text);
    assert.ok(texts.includes(`${EDITED}\nSuggested: State who did this and when.`), "the edited text is exported");
    assert.ok(texts.includes(OWN));
    assert.ok(!texts.some((text) => text.includes("Fake language comment on 1.1A-B1.")), "the dismissed comment is left out");
    assert.ok(texts.some((text) => /^No response has been given to this question\. Band 1 must be complete/.test(text)), "the blank-answer check is exported");

    const anchors = wordAnchors(docx);
    assert.equal(anchors.size, comments.length);
    assert.equal(new Set(comments.map((c) => c.id)).size, comments.length, "comment ids are unique");
    for (const comment of comments) {
      assert.deepEqual(anchors.get(comment.id).marks, ["commentRangeStart", "commentRangeEnd", "commentReference"], `marks of comment ${comment.id}`);
    }
    const blockText = new Map(first.report.sections.flatMap((s) => s.questions).flatMap((q) => q.blocks).map((b) => [b.key, b.text]));
    let quoted = 0;
    for (const source of expected) {
      const matches = comments.filter((c) => c.text === wordText(source));
      if (matches.length !== 1) continue; // check comments can share their wording; all the others are unique
      const anchor = anchors.get(matches[0].id);
      if (!source.quote) { // no quote: the range is the whole paragraph (a blank answer has no paragraph text)
        if (source.blockKey) assert.equal(squeezed(anchor.text), squeezed(blockText.get(source.blockKey)), `the range of "${matches[0].text}" is its paragraph`);
        continue;
      }
      assert.equal(squeezed(anchor.text), squeezed(source.quote), `the range of "${matches[0].text}" covers its quote`);
      assert.equal(anchor.yellow, anchor.runs, `every run of "${matches[0].text}" is highlighted`);
      quoted += 1;
    }
    assert.ok(quoted >= 28 * 2, `quotes checked: ${quoted}`);
    const blank = anchors.get(comments.find((c) => c.text.startsWith("No response has been given")).id);
    assert.match(blank.text, /^(Provide your response here, if any\.)?$/, "the blank-answer comment sits on the empty answer");
  });

  await t.test("LibreOffice converts the vetted report to PDF", { skip: spawnSync("soffice", ["--version"]).error ? "soffice is not installed" : false }, () => {
    execFileSync("soffice", ["--headless", `-env:UserInstallation=file://${LO_PROFILE}`, "--convert-to", "pdf", "--outdir", OUT, vettedFile], { timeout: 240000, stdio: "pipe" });
    const pdf = fs.readFileSync(vettedFile.replace(/\.docx$/, ".pdf"));
    assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
    assert.ok(pdf.length > 50000, `PDF size ${pdf.length}`);
  });

  await t.test("the vetting summary opens with python-docx and names the preschool", async (st) => {
    summaryFile = await download(page, "#download-summary");
    assert.equal(path.basename(summaryFile), `${first.report.preschoolName} - vetting summary.docx`);
    await openDocx(summaryFile);
    const script = "import sys, docx\nd = docx.Document(sys.argv[1])\nprint('\\n'.join(p.text for p in d.paragraphs))\n"
      + "print('\\n'.join(c.text for t in d.tables for r in t.rows for c in r.cells))";
    const python = spawnSync("python3", ["-c", script, summaryFile], { cwd: fs.mkdtempSync(path.join(os.tmpdir(), "e2e-py-")), encoding: "utf8" });
    if (python.error || /No module named 'docx'/.test(python.stderr)) return st.skip("python-docx is not installed");
    assert.equal(python.status, 0, python.stderr);
    assert.ok(python.stdout.includes(`Self-Appraisal Vetting Summary: ${first.report.preschoolName}`));
    assert.ok(python.stdout.includes("Band 1 complete: 9 of 10 strands. Bands 2 and 3 complete: 18 of 20."));
    assert.ok(python.stdout.includes(EDITED) && python.stdout.includes(OWN) && python.stdout.includes(`“${picked.quote}”`));
    assert.ok(python.stdout.includes("Fake summary for 4.1B-B2.") && python.stdout.includes("Band 3: Blank, not vetted"));
    assert.ok(!python.stdout.includes("Fake language comment on 1.1A-B1."), "the dismissed comment is left out");
    return undefined;
  });

  await t.test("the vetted report can be uploaded again: same text, and its comments are kept", async () => {
    await upload(page, vettedFile);
    assert.match(seen.dialogs.join("\n"), /discards the comments on this one/);
    const again = await appState(page);
    assert.deepEqual({ ...again.report, fileName: "" }, { ...first.report, fileName: "" }, "Word comments and highlights do not change what is read");
    assert.deepEqual(again.comments.map(wordText), first.comments.map(wordText), "the same automatic checks");
    const before = wordComments(await openDocx(vettedFile));
    const docx = await openDocx(await download(page, "#download-vetted"));
    const comments = wordComments(docx);
    assert.equal(comments.length, before.length + again.comments.length);
    assert.deepEqual(comments.slice(0, before.length), before, "earlier comments are kept as they were");
    assert.equal(new Set(comments.map((c) => c.id)).size, comments.length, "new ids continue after the old ones");
    assert.equal(wordAnchors(docx).size, comments.length);
  });

  await t.test("nothing unexpected: no console errors or warnings, no request to anywhere else", async () => {
    assert.deepEqual(seen.console, []);
    assert.deepEqual(seen.errors, []);
    assert.deepEqual(net.elsewhere, [], "only this site, Google Fonts and the vetting function are contacted");
    assert.ok(net.fonts > 0);
    assert.equal(net.api.length, 11, "one password check and ten vetting requests");
    // a fulfilled route is not held to CORS by the browser, so the function's headers are checked here
    assert.ok(net.api.every((call) => call.cors === "*"));
    const preflight = await handler(new Request(API_URL, { method: "OPTIONS" }));
    assert.equal(preflight.headers.get("Access-Control-Allow-Origin"), "*");
    assert.match(preflight.headers.get("Access-Control-Allow-Headers"), /content-type/i);
  });

  await context.close();
});

test("server errors, a dead connection and a silent server end as a message with Retry", { skip }, async () => {
  const { page, context, net, seen } = await openApp();
  await page.clock.install();
  await page.fill("#gate-input", "wrong");
  await page.click("#gate-btn");
  await page.waitForSelector("#gate-error:not(.hidden)");
  assert.match(await page.textContent("#gate-error"), /Incorrect password/);
  await unlock(page);
  await upload(page, SAMPLE);
  const vetOnce = async (mode) => {
    net.mode = mode;
    net.api.length = 0;
    await page.evaluate(() => window.SAApp.runVetting(["1.1A"]));
    return (await vetCell(page, "1.1A").textContent());
  };

  provider.busy = true; // every model answers 429, so the function itself gives up with its 502
  assert.match(await vetOnce("ok"), /Not vetted.*Retry.*All AI providers are busy right now\. Please try again in a minute\./);
  assert.deepEqual(net.api.map((call) => call.status), [502, 502], "tried again once");
  provider.busy = false;
  assert.match(await vetOnce(504), /Not vetted.*Retry.*Request timed out/);
  assert.equal(net.api.length, 2);
  assert.match(await vetOnce("offline"), /Not vetted.*Retry.*Could not reach the server/);
  assert.equal(net.api.length, 2);
  assert.match(await vetOnce("bad"), /Not vetted.*Retry.*Unknown strand "9\.9Z"/);
  assert.deepEqual(net.api.map((call) => call.status), [400], "a request the function refuses is not sent again");

  // a server that never answers: the page gives up a little after the function's own 135 s limit
  net.mode = "hang";
  net.api.length = 0;
  const run = page.evaluate(() => window.SAApp.runVetting(["1.1A"]));
  for (const attempt of [1, 2]) {
    await page.waitForFunction(() => window.SAApp.state.running);
    while (net.api.length < attempt) await new Promise((resolve) => setTimeout(resolve, 50));
    await page.clock.fastForward(109000);
    assert.equal(await page.evaluate(() => window.SAApp.vetStatus("1.1A")), "running", "still waiting at 109 s");
    await page.clock.fastForward(30000);
  }
  await run;
  assert.match(await vetCell(page, "1.1A").textContent(), /Not vetted.*Retry.*The server took too long to respond/);

  // Retry works once the function answers again
  net.mode = "ok";
  await page.click('[data-fid="retry-1.1A"]');
  await page.waitForSelector('.cgrid-row[data-strand="1.1A"] .vet-cell.vs-done');
  assert.equal(await page.locator("#band-1\\.1A-B1 .cmt[data-source='ai']").count(), 3);

  // the password is changed on the server while the specialist is working: back to the gate, work kept
  net.mode = "locked";
  await page.evaluate(() => window.SAApp.runVetting(["1.1B"]));
  assert.ok(await page.isVisible("#gate"));
  assert.match(await page.textContent("#gate-error"), /Session expired/);
  assert.equal(await page.evaluate(() => window.SAApp.state.comments.filter((c) => c.source === "ai").length), 9, "the vetted strand is kept");
  assert.deepEqual(seen.errors, []);
  assert.deepEqual(net.elsewhere, []);
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await context.close();
});

test("answers longer than the function accepts are split by band and shortened, never refused", { skip }, async () => {
  const { page, context, net, seen } = await openApp();
  await unlock(page);
  await upload(page, SAMPLE);
  // 1.1A Band 1, question 1 becomes 70 paragraphs of 5,000 characters; Bands 2 and 3 stay as they are
  await page.evaluate(() => {
    const question = window.SAApp.state.report.sections.find((s) => s.id === "1.1A-B1").questions[0];
    question.blocks = Array.from({ length: 70 }, (_, i) => ({ key: `1.1A-B1/q1/b${i}`, text: `Paragraph ${i} ${"word ".repeat(1000)}`, kind: "p" }));
  });
  await page.evaluate(() => window.SAApp.runVetting(["1.1A", "1.1B"]));
  const calls = vetCalls(net);
  assert.deepEqual(calls.map((call) => [call.body.strand, call.body.sections.map((s) => s.id).join(), call.status]),
    [["1.1A", "1.1A-B1", 200], ["1.1A", "1.1A-B2", 200], ["1.1A", "1.1A-B3", 200], ["1.1B", "1.1B-B1,1.1B-B2,1.1B-B3", 200]]);
  const band1 = calls[0].body.sections[0];
  const chars = (question) => question.blocks.reduce((sum, b) => sum + b.text.length, 0);
  assert.deepEqual(band1.questions.map((q) => q.n), [1, 2, 3, 4], "the other questions of the band are still sent");
  assert.equal(chars(band1.questions[0]), 15000, "the long answer keeps its start: a quarter of the request limit");
  assert.ok(band1.questions[0].blocks.every((b) => b.text.length <= 4000));
  const whole = await page.evaluate(() => window.SAApp.state.report.sections.find((s) => s.id === "1.1A-B1").questions.slice(1).map((q) => q.answerText.replace(/\n/g, "").length));
  assert.deepEqual(band1.questions.slice(1).map(chars), whole, "the short answers are sent whole");
  assert.match(await vetCell(page, "1.1A").textContent(), /Vetted.*Part of a very long answer was not sent to the AI/);
  assert.doesNotMatch(await vetCell(page, "1.1B").textContent(), /not sent/);
  assert.deepEqual(seen.errors, []);
  await context.close();
});
