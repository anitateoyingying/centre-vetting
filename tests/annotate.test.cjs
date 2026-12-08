// Tests for js/docx-annotate.js. The real browser files run in headless Chromium (Playwright); the result is then
// opened in Node with jszip + xmldom. The .docx fixtures live outside the repo and are passed in as base64.
//   cd centre-vetting && NODE_PATH=<testenv>/node_modules node --test tests/annotate.test.cjs
// Set SA_ANNOTATE_OUT=<dir outside the repo> to keep the annotated files (to open them in Word or LibreOffice).
"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");
const JSZip = require("jszip");
const { DOMParser, onErrorStopParsing } = require("@xmldom/xmldom");

const ROOT = path.join(__dirname, "..");
const FIXTURES = process.env.SA_FIXTURES || path.resolve(__dirname, "../../vetting-work/fixtures");
const KEEP_DIR = process.env.SA_ANNOTATE_OUT || "";
const TEMPLATE = path.join(FIXTURES, "template.docx");
const SAMPLE = path.join(FIXTURES, "sample-sa.docx");
const NO_TEMPLATE = fs.existsSync(TEMPLATE) ? false : `fixture not found: ${TEMPLATE}`;
const NO_SAMPLE = fs.existsSync(SAMPLE) ? false : `fixture not found: ${SAMPLE}`;

const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const COMMENTS_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml";
const COMMENTS_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments";
const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const DOCUMENT = "word/document.xml";
const COMMENTS = "word/comments.xml";
const RELS = "word/_rels/document.xml.rels";
const TYPES = "[Content_Types].xml";
const PLACEHOLDER = "Provide your response here, if any.";
const WHO = { author: 'Tan "Mei" & Co', initials: "TM", date: "2026-03-04T05:06:07Z" };

let browser;
let page;

// The formatting of a run without its highlight, e.g. "w:b() w:sz(w:val=24)". Runs in the page and in xmldom.
function describeRPr(run) {
  const kids = (el) => Array.from(el.childNodes).filter((n) => n.nodeType === 1);
  const rPr = kids(run).find((el) => el.localName === "rPr");
  return (rPr ? kids(rPr) : []).filter((el) => el.localName !== "highlight")
    .map((el) => `${el.nodeName}(${Array.from(el.attributes).map((a) => `${a.name}=${a.value}`).sort().join(",")})`)
    .join(" ");
}

before(async () => {
  browser = await chromium.launch();
  page = await browser.newPage();
  await page.setContent("<!doctype html><title>annotator tests</title>");
  for (const file of ["vendor/jszip.min.js", "js/rubric.js", "js/sa-parser.js", "js/docx-annotate.js"]) {
    await page.addScriptTag({ path: path.join(ROOT, file) });
  }
  await page.addScriptTag({ content: `window.describeRPr = ${describeRPr.toString()}; window.reports = {};` });
});

after(async () => {
  if (browser) await browser.close();
});

/* ---------- running the real parser and annotator in the page ---------- */

// Parses a .docx in the page and keeps the Report there under `name`. → what Node needs to choose targets.
function load(name, base64) {
  return page.evaluate(async (args) => {
    const bytes = Uint8Array.from(atob(args.base64), (c) => c.charCodeAt(0));
    const report = await window.SAParser.parse(bytes.buffer, `${args.name}.docx`);
    window.reports[args.name] = report;
    const paragraphs = Array.from(report._doc.getElementsByTagNameNS(report._doc.documentElement.namespaceURI, "p"));
    const indexOf = new Map(paragraphs.map((p, i) => [p, i]));
    const runIds = new Map();
    const runId = (run) => runIds.get(run) || runIds.set(run, runIds.size + 1).get(run);
    const pieces = {};
    const pIndex = {};
    report._nodes.forEach((p, key) => {
      pIndex[key] = indexOf.get(p);
      pieces[key] = window.SAParser.textRuns(p)
        .map((r) => ({ start: r.start, end: r.end, run: runId(r.run), format: window.describeRPr(r.run) }));
    });
    const blankPIndex = {};
    report._answerCells.forEach((cells, key) => {
      if (cells.length) blankPIndex[key] = indexOf.get(cells[0].getElementsByTagNameNS("*", "p")[0]);
    });
    return { report: JSON.parse(JSON.stringify(report)), pieces, pIndex, blankPIndex, paragraphCount: paragraphs.length };
  }, { name, base64 });
}

// Runs SAAnnotate.build on the Report kept under `name`. → { base64, type } or { error }.
function build(name, comments, options) {
  return page.evaluate(async (args) => {
    let blob;
    try {
      blob = await window.SAAnnotate.build(window.reports[args.name], JSON.parse(args.comments), args.options);
    } catch (error) {
      return { error: error.message };
    }
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return { base64: btoa(binary), type: blob.type, isBlob: blob instanceof Blob };
  }, { name, comments: JSON.stringify(comments), options }); // as JSON text, so a lone surrogate arrives intact
}

// Everything build() must leave alone in the Report kept under `name`.
function fingerprint(name) {
  return page.evaluate((key) => {
    const report = window.reports[key];
    return {
      json: JSON.stringify(report),
      xml: new XMLSerializer().serializeToString(report._doc),
      files: Object.keys(report._zip.files),
      nodes: report._nodes.size
    };
  }, name);
}

/* ---------- reading a .docx in Node ---------- */

function readXml(text, name) {
  try {
    return new DOMParser({ onError: onErrorStopParsing }).parseFromString(text, "text/xml");
  } catch (error) {
    throw new Error(`${name} is not well-formed XML: ${error.message}`);
  }
}

const kids = (el) => Array.from(el.childNodes).filter((n) => n.nodeType === 1);
const named = (root, name) => Array.from(root.getElementsByTagName(name));
const squash = (text) => text.replace(/\s+/g, " ").trim();
const wAttr = (el, name) => el.getAttributeNS(W, name);

async function openDocx(base64) {
  const zip = await JSZip.loadAsync(Buffer.from(base64, "base64"));
  const names = Object.keys(zip.files);
  const text = {};
  for (const name of names.filter((n) => /\.(xml|rels)$/.test(n))) text[name] = await zip.file(name).async("string");
  const doc = readXml(text[DOCUMENT], DOCUMENT);
  const elements = named(doc, "*");
  return {
    zip, names, text, doc, elements,
    order: new Map(elements.map((el, i) => [el, i])),
    paragraphs: elements.filter((el) => el.nodeName === "w:p"),
    comments: text[COMMENTS] ? named(readXml(text[COMMENTS], COMMENTS), "w:comment") : []
  };
}

// The same definition of visible text as the parser's paragraphText, for a list of elements in document order.
function visibleText(elements) {
  const oneChar = { "w:tab": " ", "w:ptab": " ", "w:br": " ", "w:cr": " ", "w:noBreakHyphen": "-" };
  return elements.map((el) => {
    if (el.nodeName === "w:t") return el.textContent.replace(/\s/g, " ");
    return el.parentNode.nodeName === "w:r" ? oneChar[el.nodeName] || "" : "";
  }).join("");
}

const paragraphText = (p) => visibleText(named(p, "*"));
const paragraphOf = (el) => (el.nodeName === "w:p" ? el : paragraphOf(el.parentNode));
const isYellow = (run) => kids(run).some((rPr) => rPr.nodeName === "w:rPr" &&
  kids(rPr).some((el) => el.nodeName === "w:highlight" && wAttr(el, "val") === "yellow"));
const yellowText = (p) => named(p, "w:r").filter(isYellow).map((run) => visibleText(named(run, "*"))).join("");

function marksOf(docx, id) {
  const pick = (name) => docx.elements.filter((el) => el.nodeName === name && wAttr(el, "id") === String(id));
  return { starts: pick("w:commentRangeStart"), ends: pick("w:commentRangeEnd"), refs: pick("w:commentReference") };
}

// Checks the three marks of one comment and → { p, text, runs } of what lies between its range marks.
function anchorOf(docx, id) {
  const { starts, ends, refs } = marksOf(docx, id);
  assert.deepStrictEqual([starts.length, ends.length, refs.length], [1, 1, 1], `comment ${id}: one start, end and reference`);
  const [from, to, ref] = [starts[0], ends[0], refs[0]].map((el) => docx.order.get(el));
  assert.ok(from < to && to < ref, `comment ${id}: start, end, reference come in that order`);
  assert.strictEqual(refs[0].parentNode.nodeName, "w:r", `comment ${id}: the reference is inside a run`);
  assert.strictEqual(docx.elements[to + 1], refs[0].parentNode, `comment ${id}: the reference run follows the range end`);
  const p = paragraphOf(starts[0]);
  assert.ok(p === paragraphOf(ends[0]) && p === paragraphOf(refs[0]), `comment ${id}: all marks are in one paragraph`);
  const between = docx.elements.slice(from + 1, to);
  return { p, text: visibleText(between), runs: between.filter((el) => el.nodeName === "w:r" && visibleText(named(el, "*"))) };
}

// Number of characters of the paragraph's text that come before the range of comment `id`.
function startOffset(docx, id) {
  const start = marksOf(docx, id).starts[0];
  return visibleText(docx.elements.slice(docx.order.get(paragraphOf(start)) + 1, docx.order.get(start))).length;
}

function commentParagraphs(comment) {
  return named(comment, "w:p").map((p) => named(p, "w:t").map((t) => t.textContent).join(""));
}

function assertCommentsPart(docx, expectedIds) {
  assert.match(docx.text[COMMENTS], /^<\?xml version="1\.0" encoding="UTF-8" standalone="yes"\?>\s*<w:comments /);
  assert.deepStrictEqual(docx.comments.map((c) => wAttr(c, "id")), expectedIds.map(String), "comment ids");
  for (const comment of docx.comments) {
    assert.ok(wAttr(comment, "author") && wAttr(comment, "initials"), "author and initials are set");
    assert.match(wAttr(comment, "date"), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    assert.ok(named(comment, "w:p").length >= 1, "a comment has at least one paragraph");
  }
}

// The package lists the comments part exactly once, every part is well-formed, and nothing else was touched.
async function assertPackage(docx, source) {
  Object.keys(docx.text).forEach((name) => readXml(docx.text[name], name));
  for (const name of [DOCUMENT, RELS, TYPES]) assert.match(docx.text[name], /^<\?xml version=["']1\.0["']/, `${name} keeps its XML declaration`);
  assert.ok(!docx.names.some((name) => name.endsWith("/")) || source.names.some((name) => name.endsWith("/")), "no folder entries are added");
  assert.deepStrictEqual(docx.names.filter((n) => n !== COMMENTS).sort(), source.names.filter((n) => n !== COMMENTS).sort());

  const overrides = named(readXml(docx.text[TYPES], TYPES), "Override").filter((el) => el.getAttribute("PartName") === `/${COMMENTS}`);
  assert.deepStrictEqual(overrides.map((el) => el.getAttribute("ContentType")), [COMMENTS_TYPE]);
  const rels = named(readXml(docx.text[RELS], RELS), "Relationship");
  assert.deepStrictEqual(rels.filter((el) => el.getAttribute("Type") === COMMENTS_REL).map((el) => el.getAttribute("Target")), ["comments.xml"]);
  assert.strictEqual(new Set(rels.map((el) => el.getAttribute("Id"))).size, rels.length, "relationship ids are unique");

  const rootAttrs = (d) => Array.from(d.doc.documentElement.attributes).map((a) => `${a.name}=${a.value}`).sort();
  assert.deepStrictEqual(rootAttrs(docx), rootAttrs(source), "the document root keeps every namespace declaration");
  assert.strictEqual(docx.paragraphs.length, source.paragraphs.length, "no paragraph is added or removed");
  for (const name of source.names.filter((n) => ![DOCUMENT, COMMENTS, RELS, TYPES].includes(n) && !n.endsWith("/"))) {
    const [a, b] = await Promise.all([source.zip.file(name).async("nodebuffer"), docx.zip.file(name).async("nodebuffer")]);
    assert.ok(a.equals(b), `${name} is unchanged`);
  }
}

function keep(name, base64) {
  if (!KEEP_DIR) return;
  assert.ok(!path.resolve(KEEP_DIR).startsWith(ROOT + path.sep), "SA_ANNOTATE_OUT must be outside the repo");
  fs.mkdirSync(KEEP_DIR, { recursive: true });
  fs.writeFileSync(path.join(KEEP_DIR, name), Buffer.from(base64, "base64"));
}

/* ---------- choosing passages in the sample report ---------- */

// text.slice(from, to) without spaces at its ends → { quote, at }, or null when it is not the first such passage.
function cut(text, from, to) {
  let [a, b] = [from, to];
  while (a < b && text[a] === " ") a += 1;
  while (b > a && text[b - 1] === " ") b -= 1;
  const quote = text.slice(a, b);
  return quote && text.indexOf(quote) === a ? { quote, at: a } : null;
}

function answerBlocks(loaded) {
  return loaded.report.sections.filter((s) => s.inScope).flatMap((s) => s.questions.flatMap((q) =>
    q.blocks.map((b) => ({ ...b, sectionId: s.id, q: q.n, pieces: loaded.pieces[b.key], pIndex: loaded.pIndex[b.key] }))));
}

// → the first unused block for which make(block) gives something, with what it gave.
function chooser(blocks) {
  const used = new Set();
  return (label, make) => {
    for (const block of blocks) {
      const made = used.has(block.key) ? null : make(block);
      if (!made) continue;
      used.add(block.key);
      return { block, ...made };
    }
    return assert.fail(`the report has ${label}`);
  };
}

function chooseTargets(loaded) {
  const choose = chooser(answerBlocks(loaded));
  const long = (b) => b.pieces.find((r) => r.end - r.start >= 40);
  const mixed = (b) => b.pieces.length >= 3 && b.pieces[0].format !== b.pieces[1].format && b.pieces[0].run !== b.pieces[2].run;
  const middle = (r) => r.start + Math.floor((r.end - r.start) / 2);
  return {
    oneRun: choose("a paragraph with a long run", (b) => b.kind === "p" && long(b) && cut(b.text, long(b).start + 5, long(b).start + 30)),
    multiRun: choose("a paragraph of differently formatted runs", (b) => b.kind === "p" && mixed(b) && cut(b.text, middle(b.pieces[0]), middle(b.pieces[2]))),
    bullet: choose("a bulleted paragraph", (b) => b.kind === "li" && b.text.length >= 60 && cut(b.text, 8, 48)),
    cell: choose("a paragraph in a nested table", (b) => b.kind === "cell" && b.text.trim().length >= 6 && cut(b.text, 0, b.text.length)),
    emptyQuote: choose("a paragraph", (b) => b.kind === "p" && { quote: "" }),
    notFound: choose("another paragraph", (b) => b.kind === "p" && !b.text.includes("zebra") && { quote: "no zebra is mentioned here" }),
    overlap: choose("a long paragraph", (b) => b.kind === "p" && b.text.length >= 120 && cut(b.text, 10, 60) && cut(b.text, 40, 90) &&
      { first: cut(b.text, 10, 60), second: cut(b.text, 40, 90) })
  };
}

function blankQuestion(loaded) {
  for (const s of loaded.report.sections.filter((x) => x.inScope && x.found)) {
    const q = s.questions.find((x) => x.required && !x.answered && !x.hasImage && `${s.id}/q${x.n}` in loaded.blankPIndex);
    if (q) return { sectionId: s.id, q: q.n, pIndex: loaded.blankPIndex[`${s.id}/q${q.n}`] };
  }
  return assert.fail("the report has a blank required question");
}

function comment(target, quote, fields) {
  const at = target.block || target;
  return {
    id: `c${Math.random()}`, sectionId: at.sectionId, q: at.q, blockKey: at.key || "", quote, category: "evidence",
    comment: "State who carried this out and when.", suggestion: "", source: "ai", status: "open", ...fields
  };
}

/* ---------- the sample report: every kind of comment ---------- */

test("sample report: a comment of each kind is anchored, highlighted and listed", { skip: NO_SAMPLE }, async (t) => {
  const sampleBase64 = fs.readFileSync(SAMPLE).toString("base64");
  const loaded = await load("sample", sampleBase64);
  const source = await openDocx(sampleBase64);
  const pick = chooseTargets(loaded);
  const blank = blankQuestion(loaded);
  const union = pick.overlap.block.text.slice(pick.overlap.first.at, pick.overlap.second.at + pick.overlap.second.quote.length);

  // id of each Word comment = its position among the open comments
  const cases = [
    { name: "inside one run", target: pick.oneRun, quote: pick.oneRun.quote, yellow: pick.oneRun.quote,
      fields: { comment: 'Leaders\u0001 & teachers: say "who" <did> it.\u000B\nGive the month — 😀\uDE00', suggestion: "Name the document, for example the staff handbook." } },
    { name: "across differently formatted runs", target: pick.multiRun, quote: pick.multiRun.quote, yellow: pick.multiRun.quote },
    { name: "bulleted paragraph, quote with different whitespace", target: pick.bullet, quote: pick.bullet.quote,
      sent: ` ${pick.bullet.quote.replace(/ /g, "  \n")} `, yellow: pick.bullet.quote },
    { name: "nested-table paragraph", target: pick.cell, quote: pick.cell.quote, yellow: pick.cell.quote },
    { name: "empty quote", target: pick.emptyQuote, quote: null, sent: "", yellow: "" },
    { name: "quote not found", target: pick.notFound, quote: null, sent: pick.notFound.quote, yellow: "" },
    { name: "blank answer", target: blank, quote: null, sent: "", yellow: "", pIndex: blank.pIndex, fields: { category: "missing", source: "check" } },
    { name: "overlap, first", target: pick.overlap, quote: pick.overlap.first.quote, yellow: union },
    { name: "overlap, second", target: pick.overlap, quote: pick.overlap.second.quote, yellow: union },
    { name: "overlap, same passage again", target: pick.overlap, quote: pick.overlap.first.quote, yellow: union }
  ];
  const comments = cases.map((c) => comment(c.target, c.sent === undefined ? c.quote : c.sent, c.fields));
  const dismissed = comment(pick.oneRun, pick.oneRun.quote, { status: "dismissed", comment: "Dismissed, must not be exported." });

  const before = await fingerprint("sample");
  const built = await build("sample", [dismissed, ...comments], WHO);
  assert.strictEqual(built.error, undefined);
  assert.ok(built.isBlob);
  assert.strictEqual(built.type, DOCX_MIME);
  keep("sample-annotated.docx", built.base64);
  const docx = await openDocx(built.base64);

  await t.test("the package is sound and only the expected parts changed", async () => {
    await assertPackage(docx, source);
    assertCommentsPart(docx, cases.map((c, i) => i));
    assert.ok(!docx.text[COMMENTS].includes("Dismissed"), "dismissed comments are left out");
  });

  for (const [id, c] of cases.entries()) {
    await t.test(`${c.name}: range, highlight and unchanged text`, () => {
      const pIndex = c.pIndex === undefined ? c.target.block.pIndex : c.pIndex;
      const anchor = anchorOf(docx, id);
      const original = source.paragraphs[pIndex];
      assert.strictEqual(anchor.p, docx.paragraphs[pIndex], "the comment is on the paragraph of its block");
      assert.strictEqual(paragraphText(anchor.p), paragraphText(original), "the paragraph reads the same");
      assert.strictEqual(yellowText(original), "", "the fixture paragraph had no yellow highlight");
      assert.strictEqual(anchor.text, c.quote === null ? paragraphText(original) : c.quote, "the range covers the quote (or the whole paragraph)");
      assert.strictEqual(yellowText(anchor.p), c.yellow, "exactly the quoted text is highlighted");
      if (c.quote !== null) assert.ok(anchor.runs.length > 0 && anchor.runs.every(isYellow), "every run in the range is highlighted");
    });
  }

  await t.test("splitting keeps each run's own formatting", () => {
    const dedupe = (list) => list.filter((value, i) => i === 0 || value !== list[i - 1]);
    const anchored = anchorOf(docx, 0);
    assert.strictEqual(anchored.runs.length, 1, "a quote inside one run is one run after splitting");
    assert.strictEqual(describeRPr(anchored.runs[0]), pick.oneRun.block.pieces.find((r) => r.end - r.start >= 40).format);
    const formats = dedupe(anchorOf(docx, 1).runs.map(describeRPr));
    assert.deepStrictEqual(formats, dedupe(pick.multiRun.block.pieces.slice(0, 3).map((r) => r.format)));
    assert.ok(formats.length >= 2, "the quote spans runs with different formatting");
  });

  await t.test("blank answer: the range sits on the empty answer paragraph", () => {
    assert.ok(["", PLACEHOLDER].includes(squash(anchorOf(docx, 6).text)));
  });

  await t.test("comment text: escaped, cleaned, with the suggestion as a second paragraph", () => {
    assert.deepStrictEqual(commentParagraphs(docx.comments[0]),
      ['Leaders & teachers: say "who" <did> it.', "Give the month — 😀", "Suggested: Name the document, for example the staff handbook."]);
    assert.deepStrictEqual(commentParagraphs(docx.comments[1]), ["State who carried this out and when."]);
    assert.strictEqual(wAttr(docx.comments[0], "author"), WHO.author);
    assert.strictEqual(wAttr(docx.comments[0], "initials"), "TM");
    assert.strictEqual(named(docx.comments[0], "w:annotationRef").length, 1);
  });

  await t.test("the annotated file parses to the same report", async () => {
    const again = await load("sample-out", built.base64);
    assert.deepStrictEqual({ ...again.report, fileName: "" }, { ...loaded.report, fileName: "" });
  });

  await t.test("build can be called again: same result, the report is untouched", async () => {
    const second = await openDocx((await build("sample", [dismissed, ...comments], WHO)).base64);
    assert.deepStrictEqual(second.comments.map((c) => wAttr(c, "id")), docx.comments.map((c) => wAttr(c, "id")));
    assert.strictEqual(second.text[DOCUMENT], docx.text[DOCUMENT]);
    assert.strictEqual(second.text[COMMENTS], docx.text[COMMENTS]);
    const afterwards = await fingerprint("sample");
    assert.deepStrictEqual(afterwards, before, "report._doc, report._zip and the report itself are unchanged");
    assert.ok(!afterwards.files.includes(COMMENTS) && !afterwards.xml.includes("commentRangeStart"));
  });
});

/* ---------- a paragraph built to be awkward ---------- */

const CRAFTED_TEXT = "Leaders share the vision and mission wiht all new staff during induction and at termly  meetings. Records are kept 😀 always.";
const CRAFTED_PARAGRAPH = [
  '<w:p><w:pPr><w:spacing w:after="0"/></w:pPr>',
  '<w:r><w:rPr><w:b/><w:color w:val="FF0000"/><w:sz w:val="24"/><w:u w:val="single"/><w:lang w:val="en-SG"/></w:rPr><w:t xml:space="preserve">Leaders share the </w:t></w:r>',
  '<w:hyperlink w:anchor="top" w:history="1"><w:r><w:rPr><w:color w:val="0000FF"/></w:rPr><w:t>vision and mission</w:t></w:r></w:hyperlink>',
  '<w:proofErr w:type="spellStart"/><w:r><w:t xml:space="preserve"> wiht</w:t></w:r><w:proofErr w:type="spellEnd"/>',
  '<w:ins w:id="900" w:author="Centre" w:date="2026-01-05T09:00:00Z"><w:r><w:t xml:space="preserve"> all new staff</w:t></w:r></w:ins>',
  '<w:del w:id="901" w:author="Centre" w:date="2026-01-05T09:00:00Z"><w:r><w:delText xml:space="preserve"> and old staff</w:delText></w:r></w:del>',
  '<w:r><w:rPr><w:highlight w:val="green"/><w:vertAlign w:val="superscript"/></w:rPr><w:t xml:space="preserve"> during</w:t><w:tab/><w:t>induction</w:t><w:br/><w:t>and at termly  meetings.</w:t></w:r>',
  '<w:commentRangeStart w:id="7"/><w:r><w:rPr><w:i/><w14:ligatures w14:val="none"/></w:rPr><w:t xml:space="preserve"> Records are kept 😀 always.</w:t></w:r>',
  '<w:commentRangeEnd w:id="7"/><w:r><w:commentReference w:id="7"/></w:r></w:p>'
].join("");
const CRAFTED = { sectionId: "1.1A-B1", q: 1, key: "1.1A-B1/q1/b0" };

const OLD_COMMENTS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:comments xmlns:w="${W}">` +
  '<w:comment w:id="3" w:author="Centre Leader" w:date="2026-01-05T09:00:00Z" w:initials="CL"><w:p><w:r><w:t>Old comment three</w:t></w:r></w:p></w:comment>' +
  '<w:comment w:id="7" w:author="Centre Leader" w:date="2026-01-05T09:05:00Z" w:initials="CL"><w:p><w:r><w:t>Old comment seven</w:t></w:r></w:p></w:comment></w:comments>';
const OLD_PARTS = {
  "word/commentsExtended.xml": ["http://schemas.microsoft.com/office/2011/relationships/commentsExtended",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.commentsExtended+xml",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w15:commentsEx xmlns:w15="http://schemas.microsoft.com/office/word/2012/wordml"/>'],
  "word/people.xml": ["http://schemas.microsoft.com/office/2011/relationships/people",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.people+xml",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w15:people xmlns:w15="http://schemas.microsoft.com/office/word/2012/wordml"/>']
};

// document.xml of the blank template with the first answer paragraph of 1.1A Band 1 replaced by `paragraph`.
// The real parser finds the answer cell (in the page; that throwaway report is not used again).
function templateWithParagraph(templateBase64, paragraph) {
  return page.evaluate(async (args) => {
    const bytes = Uint8Array.from(atob(args.templateBase64), (c) => c.charCodeAt(0));
    const report = await window.SAParser.parse(bytes.buffer, "template.docx");
    const old = report._answerCells.get(args.cellKey)[0].getElementsByTagNameNS("*", "p")[0];
    const root = report._doc.documentElement;
    const declarations = Array.from(root.attributes).filter((a) => a.name.startsWith("xmlns:")).map((a) => `${a.name}="${a.value}"`);
    const made = new DOMParser().parseFromString(`<w:x ${declarations.join(" ")}>${args.paragraph}</w:x>`, "application/xml");
    old.parentNode.replaceChild(report._doc.importNode(made.documentElement.firstChild, true), old);
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n${new XMLSerializer().serializeToString(root)}`;
  }, { templateBase64, paragraph, cellKey: `${CRAFTED.sectionId}/q${CRAFTED.q}` });
}

// The blank template with CRAFTED_PARAGRAPH as the first answer of 1.1A Band 1; optionally with the comments
// part (ids 3 and 7), commentsExtended and people parts that a reviewed document carries.
async function craftedDocx(withOldComments, crafted = CRAFTED_PARAGRAPH) {
  const template = fs.readFileSync(TEMPLATE);
  const zip = await JSZip.loadAsync(template);
  const paragraph = withOldComments ? crafted : crafted.replace(/<w:commentRange(Start|End) w:id="7"\/>|<w:r><w:commentReference w:id="7"\/><\/w:r>/g, "");
  zip.file(DOCUMENT, await templateWithParagraph(template.toString("base64"), paragraph));
  if (withOldComments) {
    const parts = { "word/comments.xml": [COMMENTS_REL, COMMENTS_TYPE, OLD_COMMENTS], ...OLD_PARTS };
    let [rels, types] = await Promise.all([zip.file(RELS).async("string"), zip.file(TYPES).async("string")]);
    Object.entries(parts).forEach(([name, [relType, contentType, content]], i) => {
      zip.file(name, content);
      rels = rels.replace("</Relationships>", `<Relationship Id="rId90${i}" Type="${relType}" Target="${path.basename(name)}"/></Relationships>`);
      types = types.replace("</Types>", `<Override PartName="/${name}" ContentType="${contentType}"/></Types>`);
    });
    zip.file(RELS, rels);
    zip.file(TYPES, types);
  }
  return zip.generateAsync({ type: "base64" });
}

test("quotes across a hyperlink, tracked insertion, proofing marks, tab and line break", { skip: NO_TEMPLATE }, async () => {
  const input = await craftedDocx(false);
  const loaded = await load("crafted", input);
  const source = await openDocx(input);
  assert.strictEqual(loaded.report.sections[0].questions[0].blocks[0].text, CRAFTED_TEXT);
  // the last two: single space where the text has two; a quote cut in the middle of the emoji (a lone surrogate)
  const quotes = ["share the vision and mission wiht all new", "staff during induction and at", "Records are", "mission wiht", "termly meetings", "kept \uD83D"];
  const anchored = [...quotes.slice(0, 4), "termly  meetings", "kept 😀"];
  const built = await build("crafted", quotes.map((quote) => comment(CRAFTED, quote)), WHO);
  assert.strictEqual(built.error, undefined);
  keep("crafted-annotated.docx", built.base64);
  const docx = await openDocx(built.base64);
  await assertPackage(docx, source);
  assertCommentsPart(docx, [0, 1, 2, 3, 4, 5]);

  const anchors = quotes.map((quote, id) => anchorOf(docx, id));
  const p = anchors[0].p;
  anchors.forEach((anchor, id) => {
    assert.strictEqual(anchor.text, anchored[id]);
    assert.strictEqual(anchor.p, p);
    assert.ok(anchor.runs.every(isYellow));
  });
  assert.strictEqual(paragraphText(p), CRAFTED_TEXT, "the paragraph reads the same");
  assert.strictEqual(yellowText(p), "share the vision and mission wiht all newstaff during induction and attermly  meetingsRecords arekept 😀");
  assert.deepStrictEqual(named(p, "w:delText").map((el) => el.textContent), [" and old staff"], "the tracked deletion is kept");
  assert.strictEqual((await load("crafted-out", built.base64)).report.sections[0].questions[0].blocks[0].text, CRAFTED_TEXT);

  const parentOf = (id, kind) => marksOf(docx, id)[kind][0].parentNode.nodeName;
  assert.deepStrictEqual([parentOf(0, "starts"), parentOf(0, "ends")], ["w:p", "w:ins"], "marks stay beside the runs they bound");
  assert.deepStrictEqual([parentOf(3, "starts"), parentOf(3, "ends")], ["w:hyperlink", "w:p"]);

  // <w:rPr> is the first child of its run, holds one highlight, and keeps the schema's child order
  const rPrOf = (text) => {
    const run = named(p, "w:r").find((r) => visibleText(named(r, "*")) === text);
    assert.ok(run, `a run holds exactly "${text}"`);
    assert.strictEqual(kids(run)[0].nodeName, "w:rPr");
    return kids(kids(run)[0]).map((el) => el.nodeName + (el.nodeName === "w:highlight" ? `=${wAttr(el, "val")}` : ""));
  };
  assert.deepStrictEqual(rPrOf("Leaders "), ["w:b", "w:color", "w:sz", "w:u", "w:lang"]);
  assert.deepStrictEqual(rPrOf("share the "), ["w:b", "w:color", "w:sz", "w:highlight=yellow", "w:u", "w:lang"]);
  assert.deepStrictEqual(rPrOf(" wiht"), ["w:highlight=yellow"]);
  assert.deepStrictEqual(rPrOf(" during induction and at"), ["w:highlight=yellow", "w:vertAlign"]);
  assert.deepStrictEqual(rPrOf("termly  meetings"), ["w:highlight=yellow", "w:vertAlign"]);
  assert.deepStrictEqual(rPrOf("."), ["w:highlight=green", "w:vertAlign"]);
  assert.deepStrictEqual(rPrOf("Records are"), ["w:i", "w:highlight=yellow", "w14:ligatures"]);
  assert.deepStrictEqual(rPrOf(" always."), ["w:i", "w14:ligatures"]);
  const unkept = named(p, "w:t").filter((el) => /^\s|\s$/.test(el.textContent) && el.getAttribute("xml:space") !== "preserve");
  assert.deepStrictEqual(unkept.map((el) => el.textContent), [], 'text with a space at its edge has xml:space="preserve"');
});

/* ---------- a phrase that occurs twice ---------- */

const TWICE_TEXT = "We review the plan yearly. Later, we review the plan yearly with parents.";
const TWICE_PARAGRAPH = `<w:p><w:r><w:t xml:space="preserve">We review the plan </w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>${TWICE_TEXT.slice(19)}</w:t></w:r></w:p>`;

test("a comment made on the second occurrence of a phrase is anchored there (Comment.offset)", { skip: NO_TEMPLATE }, async () => {
  const input = await craftedDocx(false, TWICE_PARAGRAPH);
  const loaded = await load("twice", input);
  assert.strictEqual(loaded.report.sections[0].questions[0].blocks[0].text, TWICE_TEXT);
  const quote = "review the plan yearly";
  const [first, second] = [TWICE_TEXT.indexOf(quote), TWICE_TEXT.lastIndexOf(quote)];
  assert.deepStrictEqual([first, second], [3, 37]);
  const cases = [
    { fields: { offset: second, source: "specialist" }, at: second }, // the specialist selected the second occurrence
    { fields: {}, at: first },                                       // AI and check comments carry no offset
    { fields: { offset: first, source: "specialist" }, at: first },
    { fields: { offset: 5 }, at: first },                            // the text at the offset is not the quote: ignored
    { fields: { offset: -1 }, at: first },
    { fields: { offset: "37" }, at: first },                         // not a number: ignored
    { fields: { offset: second }, quote: "review  the plan yearly", at: first }, // not exactly the text there: ignored
    { fields: { offset: second, source: "specialist" }, quote: "plan yearly with", at: 48 } // a second range overlapping the first
  ];
  const built = await build("twice", cases.map((c) => comment(CRAFTED, c.quote || quote, c.fields)), WHO);
  assert.strictEqual(built.error, undefined);
  keep("twice-annotated.docx", built.base64);
  const docx = await openDocx(built.base64);
  await assertPackage(docx, await openDocx(input));
  cases.forEach((c, id) => {
    assert.strictEqual(startOffset(docx, id), c.at, `comment ${id} starts at ${c.at}`);
    assert.strictEqual(anchorOf(docx, id).text.replace(/\s+/g, " "), (c.quote || quote).replace(/\s+/g, " "));
  });
  assert.strictEqual(paragraphText(anchorOf(docx, 0).p), TWICE_TEXT, "the paragraph reads the same");
  assert.strictEqual(yellowText(anchorOf(docx, 0).p), "review the plan yearlyreview the plan yearly with");
});

/* ---------- packages that are not laid out as Word on the desktop writes them ---------- */

// A copy of the .docx at `base64` with some of its parts rewritten or moved: edits = [[from, to, (text) => text]].
async function repackaged(base64, edits) {
  const zip = await JSZip.loadAsync(Buffer.from(base64, "base64"));
  for (const [from, to, edit = (text) => text] of edits) {
    const text = edit(await zip.file(from).async("string"));
    zip.remove(from);
    zip.file(to, text);
  }
  return zip.generateAsync({ type: "base64" });
}

test("a report whose main part is word/document2.xml is annotated in that part", { skip: NO_TEMPLATE }, async () => {
  const input = await repackaged(await craftedDocx(false), [
    ["word/document.xml", "word/document2.xml"],
    ["word/_rels/document.xml.rels", "word/_rels/document2.xml.rels"],
    ["_rels/.rels", "_rels/.rels", (text) => text.replace('Target="word/document.xml"', 'Target="word/document2.xml"')],
    [TYPES, TYPES, (text) => text.replace('PartName="/word/document.xml"', 'PartName="/word/document2.xml"')]
  ]);
  await load("web", input);
  const built = await build("web", [comment(CRAFTED, "Records are")], WHO);
  assert.strictEqual(built.error, undefined);
  keep("web-annotated.docx", built.base64);
  const zip = await JSZip.loadAsync(Buffer.from(built.base64, "base64"));
  const names = Object.keys(zip.files);
  assert.ok(!names.includes(DOCUMENT) && !names.includes(RELS), "no second main part or relationships part is made");
  const text = (name) => zip.file(name).async("string");
  assert.match(await text("word/document2.xml"), /<w:commentRangeStart w:id="0"\/>.*Records are.*<w:commentRangeEnd w:id="0"\/>/s);
  assert.match(await text("word/_rels/document2.xml.rels"), new RegExp(`Type="${COMMENTS_REL}" Target="comments.xml"`));
  assert.match(await text(COMMENTS), /State who carried this out and when\./);
  assert.match(await text(TYPES), new RegExp(`PartName="/${COMMENTS}" ContentType="${COMMENTS_TYPE.replace("+", "\\+")}"`));
  assert.strictEqual((await load("web-out", built.base64)).report.sections[0].questions[0].blocks[0].text, CRAFTED_TEXT);
});

test("a comments relationship that points outside the document's folder, or at a part that is not comments, is refused", { skip: NO_TEMPLATE }, async () => {
  const withComments = (attributes) => repackaged(fs.readFileSync(TEMPLATE).toString("base64"), [[RELS, RELS, (text) =>
    text.replace("</Relationships>", `<Relationship Id="rId900" Type="${COMMENTS_REL}" ${attributes}/></Relationships>`)]]);
  const one = [comment({ sectionId: "1.1A-B1", q: 1 }, "", { category: "missing" })];
  for (const target of ["../../outside/evil.xml", "../customXml/item1.xml", "/docProps/app.xml", "media/x.xml", "styles.xml", "document.xml", "comments.bin"]) {
    await load("hostile", await withComments(`Target="${target}"`));
    const built = await build("hostile", one, WHO);
    assert.match(built.error || "", /could not be annotated because part of it cannot be read/, target);
  }
  // an external link is not a part of the package: it is passed over and the comments get a part of their own
  const input = await withComments('Target="https://example.test/comments.xml" TargetMode="External"');
  await load("external", input);
  const built = await build("external", one, WHO);
  assert.strictEqual(built.error, undefined);
  const docx = await openDocx(built.base64);
  assertCommentsPart(docx, [0]);
  assert.match(docx.text[RELS], new RegExp(`Type="${COMMENTS_REL}" Target="comments.xml"`));
});

test("a document that already has comments keeps them and the ids continue", { skip: NO_TEMPLATE }, async () => {
  const input = await craftedDocx(true);
  await load("reviewed", input);
  const source = await openDocx(input);
  const blank = { sectionId: "1.1A-B1", q: 2 };
  const built = await build("reviewed", [comment(CRAFTED, "Records are kept"), comment(blank, "", { category: "missing" })], WHO);
  assert.strictEqual(built.error, undefined);
  keep("reviewed-annotated.docx", built.base64);
  const docx = await openDocx(built.base64);

  await assertPackage(docx, source);
  assertCommentsPart(docx, [3, 7, 8, 9]);
  assert.deepStrictEqual(docx.comments.slice(0, 2).map(commentParagraphs), [["Old comment three"], ["Old comment seven"]]);
  assert.strictEqual(wAttr(docx.comments[1], "author"), "Centre Leader");
  assert.strictEqual(docx.text[RELS], source.text[RELS], "the relationships part is not rewritten");
  assert.strictEqual(docx.text[TYPES], source.text[TYPES], "the content types part is not rewritten");
  assert.strictEqual(anchorOf(docx, 7).text, " Records are kept 😀 always.", "the old comment keeps its range");
  assert.strictEqual(anchorOf(docx, 8).text, "Records are kept");
  assert.ok(["", PLACEHOLDER].includes(squash(anchorOf(docx, 9).text)), "the blank answer gets its own range");
  assert.ok(docx.order.get(anchorOf(docx, 9).p) > docx.order.get(anchorOf(docx, 8).p), "question 2 is commented below question 1");

  // the file we wrote ourselves is a document with comments too
  await load("reviewed-out", built.base64);
  const again = await openDocx((await build("reviewed-out", [comment(CRAFTED, "vision"), comment(CRAFTED, "")], WHO)).base64);
  await assertPackage(again, docx);
  assertCommentsPart(again, [3, 7, 8, 9, 10, 11]);
  [7, 8, 9, 10, 11].forEach((id) => anchorOf(again, id));
  assert.strictEqual(anchorOf(again, 10).text, "vision");
  assert.strictEqual(anchorOf(again, 11).text, CRAFTED_TEXT);
});

test("edge cases: nothing to export, a comment with no place, missing options, an unusable report", { skip: NO_TEMPLATE }, async (t) => {
  const input = fs.readFileSync(TEMPLATE).toString("base64");
  await load("blank", input);
  const source = await openDocx(input);

  await t.test("no open comments: the same package, no comments part", async () => {
    const built = await build("blank", [comment({ sectionId: "1.1A-B1", q: 1 }, "", { status: "dismissed" })], WHO);
    const docx = await openDocx(built.base64);
    assert.strictEqual(built.type, DOCX_MIME);
    assert.deepStrictEqual(docx.names, source.names);
    assert.strictEqual(docx.text[DOCUMENT], source.text[DOCUMENT]);
  });

  await t.test("a comment whose answer row does not exist goes on the first paragraph and names its question", async () => {
    const built = await build("blank", [comment({ sectionId: "9.9Z-B2", q: 4 }, "", { comment: "No response has been given." })]);
    const docx = await openDocx(built.base64);
    await assertPackage(docx, source);
    assert.strictEqual(anchorOf(docx, 0).p, docx.paragraphs[0]);
    assert.deepStrictEqual(commentParagraphs(docx.comments[0]), ["9.9Z Band 2, question 4: No response has been given."]);
    assert.strictEqual(wAttr(docx.comments[0], "author"), "Programme Specialist", "author falls back when none is given");
    assert.strictEqual(wAttr(docx.comments[0], "initials"), "PS");
    assertCommentsPart(docx, [0]);
  });

  await t.test("initials made from the author's name never cut a character in half", async () => {
    const one = [comment({ sectionId: "1.1A-B1", q: 1 }, "", { category: "missing" })];
    for (const [author, initials] of [["😀 Tan", "😀T"], ["𠮷田 花子 anita b", "𠮷花A"], ["anita teo", "AT"]]) {
      const zip = await JSZip.loadAsync(Buffer.from((await build("blank", one, { author })).base64, "base64"));
      const part = new TextDecoder("utf-8", { fatal: true }).decode(await zip.file(COMMENTS).async("uint8array")); // throws on broken UTF-8
      assert.ok(part.includes(`w:initials="${initials}"`), `${author}: ${/w:initials="[^"]*"/.exec(part)}`);
    }
  });

  await t.test("entries that are not changed are passed on as they are, not unpacked and packed again", async () => {
    // one entry packed at the fastest level: packing it again at the usual level would give another size
    const words = Array.from({ length: 60000 }, (_, i) => `w${(i * 7919) % 1000} ${(i * 31) % 97}`).join(" ");
    const packed = await JSZip.loadAsync(Buffer.from(input, "base64"));
    packed.file("word/media/extra.bin", words, { compression: "DEFLATE", compressionOptions: { level: 1 } });
    const withPicture = await packed.generateAsync({ type: "base64" });
    await load("picture", withPicture);
    const built = await build("picture", [comment({ sectionId: "1.1A-B1", q: 1 }, "", { category: "missing" })], WHO);
    const sizeOf = async (base64) => (await JSZip.loadAsync(Buffer.from(base64, "base64"))).file("word/media/extra.bin")._data.compressedSize;
    const [before, after] = [await sizeOf(withPicture), await sizeOf(built.base64)];
    assert.ok(before > 1000 && before < words.length / 2, `the entry is deflated (${before} bytes)`);
    assert.strictEqual(after, before);
  });

  await t.test("a report without its document is refused with a plain message", async () => {
    const result = await page.evaluate(() => window.SAAnnotate.build({ sections: [] }, []).then(() => "resolved", (e) => e.message));
    assert.strictEqual(result, "The uploaded report is no longer available. Please upload the .docx again.");
  });
});
