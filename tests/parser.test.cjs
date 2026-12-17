// Tests for js/sa-parser.js. The real browser files run in headless Chromium (Playwright); the .docx fixtures
// live outside the repo and are passed in as base64.
//   cd centre-vetting && NODE_PATH=<testenv>/node_modules node --test tests/parser.test.cjs
"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");
const JSZip = require("jszip");
const { DOMParser, XMLSerializer } = require("@xmldom/xmldom");

const ROOT = path.join(__dirname, "..");
const FIXTURES = process.env.SA_FIXTURES || path.resolve(__dirname, "../../vetting-work/fixtures");
const TEMPLATE = path.join(FIXTURES, "template.docx");
const SAMPLE = path.join(FIXTURES, "sample-sa.docx");
const PLANTED = path.join(FIXTURES, "sample-sa-planted.json");
const NO_TEMPLATE = fs.existsSync(TEMPLATE) ? false : `fixture not found: ${TEMPLATE}`;
const NO_SAMPLE = fs.existsSync(SAMPLE) && fs.existsSync(PLANTED) ? false : `fixture not found: ${SAMPLE} (+ planted.json)`;

const FRIENDLY = "This does not look like a SPARK 2.0 self-appraisal report (.docx).";
const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const FRAGMENT_NS = [
  `xmlns:w="${W}"`,
  'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"',
  'xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"',
  'xmlns:v="urn:schemas-microsoft-com:vml"'
].join(" ");

let browser;
let page;

before(async () => {
  browser = await chromium.launch();
  page = await browser.newPage();
  await page.setContent("<!doctype html><title>parser tests</title>");
  for (const file of ["vendor/jszip.min.js", "js/rubric.js", "js/sa-parser.js"]) {
    await page.addScriptTag({ path: path.join(ROOT, file) });
  }
});

after(async () => {
  if (browser) await browser.close();
});

/* ---------- running the real parser in the page ---------- */

// → { error } when parse() rejects, otherwise the report as JSON plus facts about its hidden properties.
function parseInPage(base64, fileName) {
  return page.evaluate(async (args) => {
    const bytes = Uint8Array.from(atob(args.base64), (c) => c.charCodeAt(0));
    let report;
    try {
      report = await window.SAParser.parse(bytes.buffer, args.fileName);
    } catch (error) {
      return { error: error.message, isError: error instanceof Error, cause: error.cause ? error.cause.message : "" };
    }
    const blocks = report.sections.flatMap((s) => s.questions.flatMap((q) => q.blocks));
    const brokenRuns = (block) => {
      const node = report._nodes.get(block.key);
      let offset = 0;
      for (const piece of window.SAParser.textRuns(node)) {
        const own = piece.node.localName === "t" ? piece.node.textContent.length : 1;
        if (piece.start !== offset || piece.end - piece.start !== own || piece.run.localName !== "r") return true;
        if (!node.contains(piece.node) || piece.node.parentNode !== piece.run) return true;
        offset = piece.end;
      }
      return offset !== block.text.length;
    };
    const json = JSON.stringify(report);
    return {
      json,
      report: JSON.parse(json),
      enumerableKeys: Object.keys(report),
      hidden: {
        zip: report._zip instanceof window.JSZip,
        doc: report._doc instanceof Document,
        nodes: report._nodes instanceof Map,
        answerCells: report._answerCells instanceof Map
      },
      nodeKeys: Array.from(report._nodes.keys()),
      nodeTags: Array.from(new Set(Array.from(report._nodes.values()).map((el) => el.localName))),
      answerCellCounts: Object.fromEntries(Array.from(report._answerCells).map(([key, cells]) => [key, cells.length])),
      answerCellTags: Array.from(new Set(Array.from(report._answerCells.values()).flat().map((el) => el.localName))),
      textMismatches: blocks
        .filter((b) => !report._nodes.has(b.key) || window.SAParser.paragraphText(report._nodes.get(b.key)) !== b.text)
        .map((b) => b.key),
      runMismatches: blocks.filter((b) => report._nodes.has(b.key) && brokenRuns(b)).map((b) => b.key)
    };
  }, { base64, fileName });
}

function section(result, id) {
  const found = result.report.sections.find((s) => s.id === id);
  assert.ok(found, `section ${id} is in the report`);
  return found;
}

function question(result, id, n) {
  const found = section(result, id).questions.find((q) => q.n === n);
  assert.ok(found, `question ${n} of ${id} is in the report`);
  return found;
}

function allBlocks(result) {
  return result.report.sections.flatMap((s) => s.questions.flatMap((q) => q.blocks));
}

// Invariants every successfully parsed report must hold.
function assertWellFormed(result) {
  assert.strictEqual(result.error, undefined);
  assert.deepStrictEqual(result.enumerableKeys, ["fileName", "preschoolName", "sections", "warnings"]);
  assert.ok(!/"_(zip|doc|nodes|answerCells)"/.test(result.json), "JSON has no hidden properties");
  assert.deepStrictEqual(result.hidden, { zip: true, doc: true, nodes: true, answerCells: true });
  assert.strictEqual(result.report.sections.length, 50);
  const keys = allBlocks(result).map((b) => b.key);
  assert.strictEqual(new Set(keys).size, keys.length, "block keys are unique");
  assert.deepStrictEqual(result.nodeKeys, keys, "_nodes has exactly the block keys, in order");
  assert.deepStrictEqual(result.textMismatches, [], "Block.text equals paragraphText of its node");
  assert.deepStrictEqual(result.runMismatches, [], "textRuns offsets cover Block.text one character to one");
  assert.ok(allBlocks(result).every((b) => b.text.trim() !== "" && /^(p|li|cell)$/.test(b.kind)));
  for (const s of result.report.sections) {
    assert.strictEqual(s.inScope, s.band <= 3);
    assert.strictEqual(s.found, s.status !== "missing");
    for (const q of s.questions) {
      assert.strictEqual(q.answerText, q.blocks.map((b) => b.text).join("\n"));
      assert.strictEqual(q.answered, q.blocks.length > 0);
      assert.ok(`${s.id}/q${q.n}` in result.answerCellCounts, "_answerCells has an entry for every question");
      q.blocks.forEach((b, i) => assert.strictEqual(b.key, `${s.id}/q${q.n}/b${i}`));
    }
  }
}

/* ---------- making variants of the template in Node ---------- */

async function openDocx(file) {
  const zip = await JSZip.loadAsync(fs.readFileSync(file));
  const doc = new DOMParser().parseFromString(await zip.file("word/document.xml").async("string"), "text/xml");
  return { zip, doc };
}

function openTemplate() {
  return openDocx(TEMPLATE);
}

function toBase64({ zip, doc }) {
  zip.file("word/document.xml", new XMLSerializer().serializeToString(doc));
  return zip.generateAsync({ type: "base64" });
}

function kids(el, name) {
  return Array.from(el.childNodes).filter((node) => node.nodeType === 1 && node.nodeName === name);
}

function textOf(el) {
  return Array.from(el.getElementsByTagName("w:t")).map((t) => t.textContent).join("");
}

function bandTable(doc, heading) {
  const table = Array.from(doc.getElementsByTagName("w:tbl")).find((tbl) => textOf(kids(tbl, "w:tr")[0]).trim() === heading);
  assert.ok(table, `the template has a "${heading}" table`);
  return table;
}

// Template layout: heading, standard, indicators, then a question row and an answer row per question.
function questionRow(tbl, n) {
  return kids(tbl, "w:tr")[1 + 2 * n];
}

function answerRow(tbl, n) {
  return kids(tbl, "w:tr")[2 + 2 * n];
}

function answerCell(tbl, n) {
  return kids(answerRow(tbl, n), "w:tc")[0];
}

function fragment(doc, xml) {
  const parsed = new DOMParser().parseFromString(`<w:x ${FRAGMENT_NS}>${xml}</w:x>`, "text/xml");
  return Array.from(parsed.documentElement.childNodes).map((node) => doc.importNode(node, true));
}

function setCell(doc, tc, xml) {
  kids(tc, "w:p").concat(kids(tc, "w:tbl")).forEach((node) => tc.removeChild(node));
  fragment(doc, xml).forEach((node) => tc.appendChild(node));
}

function para(text) {
  return `<w:p><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;
}

function bullet(text) {
  return `<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="16"/></w:numPr></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
}

const PICTURE = "<w:p><w:r><w:drawing><wps:pic/></w:drawing></w:r></w:p>";
const TEXT_BOX_CONTENT = "<w:txbxContent><w:p><w:r><w:t>Words inside a text box</w:t></w:r></w:p></w:txbxContent>";
const TEXT_BOX = "<w:p><w:r><mc:AlternateContent>" +
  `<mc:Choice Requires="wps"><w:drawing><wps:txbx>${TEXT_BOX_CONTENT}</wps:txbx></w:drawing></mc:Choice>` +
  `<mc:Fallback><w:pict><v:textbox>${TEXT_BOX_CONTENT}</v:textbox></w:pict></mc:Fallback>` +
  "</mc:AlternateContent></w:r></w:p>";
const NESTED_TABLE = "<w:tbl><w:tr>" +
  `<w:tc>${para("Term 1")}</w:tc><w:tc>${para("Curriculum briefing")}<w:p/></w:tc>` +
  "</w:tr></w:tbl>";
const TRACKED = 'w:id="901" w:author="Reviewer" w:date="2026-01-05T09:00:00Z"';

/* ---------- the blank template ---------- */

test("blank template: 50 sections, all found and empty", { skip: NO_TEMPLATE }, async () => {
  const result = await parseInPage(fs.readFileSync(TEMPLATE).toString("base64"), "template.docx");
  assertWellFormed(result);
  const { report } = result;
  assert.strictEqual(report.fileName, "template.docx");
  assert.strictEqual(report.preschoolName, "");
  assert.deepStrictEqual(report.warnings, []);
  const rubricIds = await page.evaluate(() => window.SA_RUBRIC.map((entry) => entry.id));
  assert.deepStrictEqual(report.sections.map((s) => s.id), rubricIds, "sections follow rubric order");
  const inScope = report.sections.filter((s) => s.inScope);
  assert.strictEqual(inScope.length, 30);
  assert.ok(report.sections.every((s) => s.found), "every band table is found");
  assert.ok(report.sections.every((s) => s.status === "empty"), "every section is empty");
  assert.strictEqual(allBlocks(result).length, 0);
  assert.ok(report.sections.every((s) => s.questions.every((q) => !q.answered && q.wordCount === 0 && !q.hasTable && !q.hasImage)));
  assert.ok(Object.values(result.answerCellCounts).every((count) => count === 1), "one answer cell per question");
  assert.deepStrictEqual(result.answerCellTags, ["tc"]);
  const last = question(result, "1.1A-B1", 4);
  assert.strictEqual(last.required, false);
  assert.strictEqual(question(result, "1.1A-B1", 1).required, true);
  assert.strictEqual(question(result, "1.1A-B1", 1).text, "Explain VMCV in the context of your preschool.");
});

/* ---------- files that are not self-appraisal reports ---------- */

test("a buffer that is not a .docx rejects with the friendly message", async () => {
  for (const bytes of [Buffer.from("%PDF-1.7 this is not a zip file"), Buffer.alloc(0)]) {
    const result = await parseInPage(bytes.toString("base64"), "notes.pdf");
    assert.strictEqual(result.error, FRIENDLY);
    assert.strictEqual(result.isError, true);
  }
});

test("a .docx that is not the SA template rejects with the friendly message", async () => {
  const body = `<w:document xmlns:w="${W}"><w:body>${para("Minutes of the staff meeting")}` +
    `<w:tbl><w:tr><w:tc>${para("Item")}</w:tc></w:tr></w:tbl></w:body></w:document>`;
  const plain = new JSZip().file("word/document.xml", body);
  const noDocument = new JSZip().file("xl/workbook.xml", "<workbook/>");
  const brokenXml = new JSZip().file("word/document.xml", "<w:document><w:body>");
  for (const zip of [plain, noDocument, brokenXml]) {
    const result = await parseInPage(await zip.generateAsync({ type: "base64" }), "other.docx");
    assert.strictEqual(result.error, FRIENDLY);
  }
});

test("a main part unpacking to more than 40 MB is refused before it is unpacked", async () => {
  const body = `<w:document xmlns:w="${W}"><w:body>${" ".repeat(41 * 1024 * 1024)}</w:body></w:document>`;
  const bomb = await new JSZip().file("word/document.xml", body).generateAsync({ type: "base64", compression: "DEFLATE" });
  assert.ok(bomb.length < 200000, "the file itself is small");
  const result = await parseInPage(bomb, "bomb.docx");
  assert.strictEqual(result.error, FRIENDLY);
  assert.strictEqual(result.cause, "word/document.xml is too large");
});

/* ---------- a band table deleted ---------- */

test("a deleted band table is reported as missing, with a warning when it is in scope", { skip: NO_TEMPLATE }, async () => {
  const docx = await openTemplate();
  for (const heading of ["1.2B Band 2", "1.1A Band 5"]) {
    const table = bandTable(docx.doc, heading);
    table.parentNode.removeChild(table);
  }
  const result = await parseInPage(await toBase64(docx), "no-table.docx");
  assertWellFormed(result);
  const missing = section(result, "1.2B-B2");
  assert.strictEqual(missing.status, "missing");
  assert.strictEqual(missing.found, false);
  assert.strictEqual(missing.questions.length, 4, "the rubric questions are still listed");
  assert.ok(missing.questions.every((q) => q.blocks.length === 0 && !q.answered));
  assert.strictEqual(section(result, "1.1A-B5").status, "missing");
  assert.deepStrictEqual(result.report.warnings, ["1.2B Band 2: table not found in this document"]);
  const others = result.report.sections.filter((s) => !["1.2B-B2", "1.1A-B5"].includes(s.id));
  assert.ok(others.every((s) => s.found && s.status === "empty"));
});

/* ---------- tracked changes ---------- */

test("tracked changes: inserted text is read, deleted text is not", { skip: NO_TEMPLATE }, async () => {
  const docx = await openTemplate();
  const { doc } = docx;
  const table = bandTable(doc, "1.1A Band 1");
  setCell(doc, answerCell(table, 1),
    '<w:p><w:r><w:t xml:space="preserve">Leaders share the </w:t></w:r>' +
    `<w:del ${TRACKED}><w:r><w:delText xml:space="preserve">old </w:delText></w:r></w:del>` +
    `<w:ins ${TRACKED}><w:r><w:t xml:space="preserve">new </w:t></w:r></w:ins>` +
    `<w:moveFrom ${TRACKED}><w:r><w:t xml:space="preserve">moved away </w:t></w:r></w:moveFrom>` +
    `<w:moveTo ${TRACKED}><w:r><w:t xml:space="preserve">vision </w:t></w:r></w:moveTo>` +
    "<w:r><w:t>at staff meetings.</w:t></w:r></w:p>" +
    `<w:p><w:del ${TRACKED}><w:r><w:delText>This whole paragraph was deleted.</w:delText></w:r></w:del></w:p>`);
  const insertedRow = fragment(doc, `<w:tr><w:trPr><w:ins ${TRACKED}/></w:trPr><w:tc>${para("A row added with tracking on.")}</w:tc></w:tr>`)[0];
  const deletedRow = fragment(doc, `<w:tr><w:trPr><w:del ${TRACKED}/></w:trPr><w:tc>${para("A row removed with tracking on.")}</w:tc></w:tr>`)[0];
  table.insertBefore(insertedRow, questionRow(table, 2));
  table.insertBefore(deletedRow, questionRow(table, 2));

  const result = await parseInPage(await toBase64(docx), "tracked.docx");
  assertWellFormed(result);
  const q1 = question(result, "1.1A-B1", 1);
  assert.deepStrictEqual(q1.blocks.map((b) => b.text), ["Leaders share the new vision at staff meetings.", "A row added with tracking on."]);
  assert.strictEqual(q1.wordCount, 14);
  assert.strictEqual(result.answerCellCounts["1.1A-B1/q1"], 2, "the deleted row is not an answer cell");
  assert.ok(!result.json.includes("old ") && !result.json.includes("moved away") && !result.json.includes("removed with tracking"));
  assert.strictEqual(section(result, "1.1A-B1").status, "partial");
});

/* ---------- what centres do to the template ---------- */

async function buildEditedTemplate() {
  const docx = await openTemplate();
  const { doc } = docx;
  const body = doc.getElementsByTagName("w:body")[0];

  // Preschool name typed into the fourth cell, itself wrapped in a content control.
  const nameRow = Array.from(doc.getElementsByTagName("w:tr")).find((tr) => textOf(tr).includes("Name of preschool"));
  setCell(doc, kids(nameRow, "w:tc")[3], `<w:sdt><w:sdtContent>${para("Sunny  Days&#160;Preschool ")}</w:sdtContent></w:sdt>`);

  // 1.1A Band 1 — q1 split runs / odd spaces, q2 bullets + an extra answer row, q3 nested table + picture + text box.
  const b1 = bandTable(doc, "1.1A Band 1");
  setCell(doc, answerCell(b1, 1),
    "<w:p><w:r><w:t>Our vi</w:t></w:r><w:proofErr w:type=\"spellStart\"/>" +
    '<w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">sion&#160;is </w:t><w:tab/><w:t>clear</w:t><w:br/><w:t>and well</w:t><w:noBreakHyphen/><w:t xml:space="preserve">known. </w:t></w:r>' +
    '<w:hyperlink><w:r><w:t>See the handbook.</w:t></w:r></w:hyperlink></w:p><w:p/>');
  setCell(doc, answerCell(b1, 2), para("We told each group:") + bullet("Staff at the January meeting") + bullet("Parents at orientation"));
  setCell(doc, answerCell(b1, 3), para("See the table.") + NESTED_TABLE + PICTURE + TEXT_BOX);
  setCell(doc, answerCell(b1, 4), para("Provide your response here, if any."));
  const extraRow = answerRow(b1, 2).cloneNode(true); // added last: it shifts the rows after it
  setCell(doc, kids(extraRow, "w:tc")[0], para("Community partners received our newsletter."));
  b1.insertBefore(extraRow, questionRow(b1, 3));

  // 1.1A Band 2 — q1's answer row deleted, q2 answered inside a content control.
  const b2 = bandTable(doc, "1.1A Band 2");
  b2.removeChild(answerRow(b2, 1));
  setCell(doc, kids(kids(b2, "w:tr")[5], "w:tc")[0],
    `<w:sdt><w:sdtContent><w:p><w:sdt><w:sdtContent><w:r><w:t>Short-term goals were set in November.</w:t></w:r></w:sdtContent></w:sdt></w:p></w:sdtContent></w:sdt>`);

  // 1.1B Band 1 — q1 answered with a picture only.
  setCell(doc, answerCell(bandTable(doc, "1.1B Band 1"), 1), PICTURE);

  // 1.1B Band 2 — q1 reworded by the centre (still numbered and shaded), then answered with a numbered point.
  const b4 = bandTable(doc, "1.1B Band 2");
  setCell(doc, kids(questionRow(b4, 1), "w:tc")[0], para("1.  Which gaps came up in the latest self-appraisal?"));
  setCell(doc, answerCell(b4, 1), para("2. Secondly, the survey showed gaps in parent communication."));

  // 1.2A Band 1 — its three questions share their first 40+ characters; all required ones answered.
  const b5 = bandTable(doc, "1.2A Band 1");
  ["developmentally appropriate", "integrated", "routines and transitions"].forEach((topic, i) => {
    setCell(doc, answerCell(b5, i + 1), para(`Leaders guided teachers on ${topic} during weekly meetings.`));
  });
  body.insertBefore(b5, body.lastChild); // band tables may come in any order

  // 1.2B Band 1 — heading retyped with a non-breaking space and extra spaces.
  const heading = kids(bandTable(doc, "1.2B Band 1"), "w:tr")[0];
  setCell(doc, kids(heading, "w:tc")[0], para(" 1.2 B&#160; band  1 "));

  return toBase64(docx);
}

test("a template edited the way centres edit it", { skip: NO_TEMPLATE }, async (t) => {
  const result = await parseInPage(await buildEditedTemplate(), "edited.docx");
  assertWellFormed(result);

  await t.test("preschool name is read from the profile table", () => {
    assert.strictEqual(result.report.preschoolName, "Sunny Days Preschool");
  });

  await t.test("split runs, non-breaking spaces, tabs and breaks give one character each", () => {
    const q = question(result, "1.1A-B1", 1);
    assert.deepStrictEqual(q.blocks, [{
      key: "1.1A-B1/q1/b0", text: "Our vision is  clear and well-known. See the handbook.", kind: "p"
    }]);
    assert.strictEqual(q.wordCount, 9);
  });

  await t.test("bullets are 'li' blocks and extra answer rows belong to the same question", () => {
    const q = question(result, "1.1A-B1", 2);
    assert.deepStrictEqual(q.blocks.map((b) => b.kind), ["p", "li", "li", "p"]);
    assert.strictEqual(q.blocks[3].text, "Community partners received our newsletter.");
    assert.strictEqual(q.answerText.split("\n").length, 4);
    assert.strictEqual(result.answerCellCounts["1.1A-B1/q2"], 2);
  });

  await t.test("nested tables give 'cell' blocks; pictures are flagged; text boxes are ignored", () => {
    const q = question(result, "1.1A-B1", 3);
    assert.deepStrictEqual(q.blocks.map((b) => [b.kind, b.text]), [["p", "See the table."], ["cell", "Term 1"], ["cell", "Curriculum briefing"]]);
    assert.strictEqual(q.hasTable, true);
    assert.strictEqual(q.hasImage, true);
    assert.ok(!result.json.includes("Words inside a text box"));
    assert.strictEqual(question(result, "1.1A-B1", 1).hasTable, false);
    assert.strictEqual(question(result, "1.1A-B1", 1).hasImage, false);
  });

  await t.test("the template placeholder counts as empty; status looks at required questions only", () => {
    assert.strictEqual(question(result, "1.1A-B1", 4).answered, false);
    assert.strictEqual(section(result, "1.1A-B1").status, "complete");
  });

  await t.test("a deleted answer row leaves the question with no blocks", () => {
    const q1 = question(result, "1.1A-B2", 1);
    assert.deepStrictEqual(q1.blocks, []);
    assert.strictEqual(q1.answered, false);
    assert.strictEqual(result.answerCellCounts["1.1A-B2/q1"], 0);
    assert.strictEqual(question(result, "1.1A-B2", 2).answerText, "Short-term goals were set in November.");
    assert.strictEqual(section(result, "1.1A-B2").status, "partial");
  });

  await t.test("a picture-only answer has no text to vet and is called out", () => {
    const q = question(result, "1.1B-B1", 1);
    assert.strictEqual(q.hasImage, true);
    assert.strictEqual(q.answered, false);
    assert.ok(result.report.warnings.includes("1.1B Band 1, question 1: the answer is a picture only, so there is no text to vet"));
  });

  await t.test("a reworded question row is still found by its number and shading", () => {
    const q1 = question(result, "1.1B-B2", 1);
    assert.strictEqual(q1.answerText, "2. Secondly, the survey showed gaps in parent communication.");
    assert.strictEqual(question(result, "1.1B-B2", 2).answered, false);
    assert.strictEqual(q1.text, "What were the gaps identified in your preschool’s latest self-appraisal? How were they prioritised to be addressed?");
  });

  await t.test("questions with the same opening words are told apart; table order does not matter", () => {
    const answers = [1, 2, 3].map((n) => question(result, "1.2A-B1", n).answerText);
    assert.match(answers[0], /developmentally appropriate/);
    assert.match(answers[1], /integrated/);
    assert.match(answers[2], /routines and transitions/);
    assert.strictEqual(section(result, "1.2A-B1").status, "complete");
  });

  await t.test("a retyped heading with odd spacing is still recognised", () => {
    assert.strictEqual(section(result, "1.2B-B1").found, true);
  });

  await t.test("only the picture-only answer raises a warning", () => {
    assert.strictEqual(result.report.warnings.length, 1);
  });
});

/* ---------- answers and tables in unexpected places ---------- */

test("an answer typed inside the grey question cell is read as the answer", { skip: NO_TEMPLATE }, async () => {
  const docx = await openTemplate();
  const { doc } = docx;
  const table = bandTable(doc, "1.1A Band 1");
  const questionCell = (n) => kids(questionRow(table, n), "w:tc")[0];
  const typeUnder = (n, xml) => fragment(doc, xml).forEach((node) => questionCell(n).appendChild(node));
  // q1: typed under the question, the answer row left as it was
  typeUnder(1, para("Our vision is shared with every new teacher.") + bullet("At induction"));
  // q2: typed under the question and in the answer row as well
  typeUnder(2, para("Typed under the question."));
  setCell(doc, answerCell(table, 2), para("Typed in the answer row."));
  // q3: the question itself was reworded, so its parts cannot be told apart and the row is left alone
  setCell(doc, questionCell(3), para("3. How do you share it with others?") + para("Not read: this row is not the rubric's wording."));

  const result = await parseInPage(await toBase64(docx), "typed-in-question.docx");
  assertWellFormed(result);
  const q1 = question(result, "1.1A-B1", 1);
  assert.deepStrictEqual(q1.blocks.map((b) => [b.kind, b.text]), [["p", "Our vision is shared with every new teacher."], ["li", "At induction"]]);
  assert.deepStrictEqual([q1.answered, q1.wordCount], [true, 10]);
  assert.strictEqual(result.answerCellCounts["1.1A-B1/q1"], 1, "the answer cell is still the row under the question");
  assert.deepStrictEqual(question(result, "1.1A-B1", 2).blocks.map((b) => b.text), ["Typed under the question.", "Typed in the answer row."]);
  assert.deepStrictEqual(question(result, "1.1A-B1", 3).blocks, []);
  assert.strictEqual(section(result, "1.1A-B1").status, "partial");
  assert.deepStrictEqual(result.report.warnings, []);
  // the question and hint wording of every other row is still not taken for an answer
  assert.ok(result.report.sections.filter((s) => s.id !== "1.1A-B1").every((s) => s.status === "empty"));
});

// Cuts `table` in two before `row`, as a page break or Word's "Split Table" does, with `between` (XML) in the gap.
function splitTableBefore(doc, table, row, between) {
  const second = table.cloneNode(false);
  kids(table, "w:tblPr").concat(kids(table, "w:tblGrid")).forEach((node) => second.appendChild(node.cloneNode(true)));
  for (let node = row; node;) {
    const next = node.nextSibling;
    second.appendChild(node);
    node = next;
  }
  table.parentNode.insertBefore(second, table.nextSibling);
  fragment(doc, between).forEach((node) => table.parentNode.insertBefore(node, second));
}

test("a band table split in two keeps the questions after the split", { skip: NO_TEMPLATE }, async () => {
  const docx = await openTemplate();
  const { doc } = docx;
  const b1 = bandTable(doc, "1.1A Band 1");
  [1, 2, 3].forEach((n) => setCell(doc, answerCell(b1, n), para(`Answer number ${n} of Band 1.`)));
  splitTableBefore(doc, b1, questionRow(b1, 2), '<w:p/><w:p><w:r><w:br w:type="page"/></w:r></w:p><w:bookmarkStart w:id="77" w:name="x"/><w:bookmarkEnd w:id="77"/>');
  const b2 = bandTable(doc, "1.1A Band 2");
  setCell(doc, answerCell(b2, 1), para("Answer number 1 of Band 2."));
  splitTableBefore(doc, b2, answerRow(b2, 1), "<w:p/>"); // the cut falls between a question and its answer
  // a table after written text is not part of the band above it
  const b3 = bandTable(doc, "1.1A Band 3");
  const appendix = fragment(doc, `${para("Appendix")}<w:tbl><w:tr><w:tc>${para("An unrelated table.")}</w:tc></w:tr></w:tbl>`);
  const afterBand3 = b3.nextSibling;
  appendix.forEach((node) => b3.parentNode.insertBefore(node, afterBand3));

  const result = await parseInPage(await toBase64(docx), "split.docx");
  assertWellFormed(result);
  assert.deepStrictEqual([1, 2, 3].map((n) => question(result, "1.1A-B1", n).answerText), [1, 2, 3].map((n) => `Answer number ${n} of Band 1.`));
  assert.strictEqual(section(result, "1.1A-B1").status, "complete");
  assert.strictEqual(question(result, "1.1A-B2", 1).answerText, "Answer number 1 of Band 2.");
  assert.ok(Object.values(result.answerCellCounts).every((count) => count === 1), "each question still has its answer cell");
  assert.ok(!result.json.includes("unrelated table"));
  assert.deepStrictEqual(result.report.warnings, []);
});

// An earlier version of the template: each band table opens with an empty row, the questions are not numbered and
// are worded differently, and a "Strength or Area for Growth" row follows "Additional information".
function shadedRowAfter(doc, table, like, text, answer) {
  const questionTr = like.cloneNode(true);
  setCell(doc, kids(questionTr, "w:tc")[0], para(text));
  const answerTr = fragment(doc, `<w:tr><w:tc>${answer ? para(answer) : "<w:p/>"}</w:tc></w:tr>`)[0];
  table.appendChild(questionTr);
  table.appendChild(answerTr);
}

test("an earlier template version is read: empty first row, reworded questions, strength row", { skip: NO_TEMPLATE }, async () => {
  const docx = await openTemplate();
  const { doc } = docx;
  const table = bandTable(doc, "1.1A Band 1");
  const reword = (n, text) => setCell(doc, kids(questionRow(table, n), "w:tc")[0], para(text));
  reword(1, "Tell us about the VMCV of the preschool.");
  reword(2, "In what ways was the VMCV made known to stakeholders? (When and how?)");
  reword(3, "In what ways did leaders win staff over to the VMCV?");
  [1, 2, 3].forEach((n) => setCell(doc, answerCell(table, n), para(`Answer number ${n}.`)));
  shadedRowAfter(doc, table, questionRow(table, 1), "You may indicate if this strand is a Strength or an Area for Growth and the reason (s).", "Strength: every teacher can state the vision.");
  table.insertBefore(fragment(doc, "<w:tr><w:tc><w:p/></w:tc></w:tr>")[0], kids(table, "w:tr")[0]);
  // Band 2 keeps the current wording but gains a question row the current template does not have
  const b2 = Array.from(doc.getElementsByTagName("w:tbl")).find((tbl) => textOf(kids(tbl, "w:tr")[0]).trim() === "1.1A Band 2");
  setCell(doc, answerCell(b2, 1), para("The long-term goals were set in January."));
  shadedRowAfter(doc, b2, questionRow(b2, 1), "A question from another version of the form?", "");

  const result = await parseInPage(await toBase64(docx), "earlier-version.docx");
  assertWellFormed(result);
  const b1 = section(result, "1.1A-B1");
  assert.deepStrictEqual(b1.questions.map((q) => [q.n, q.required, q.answerText]), [
    [1, true, "Answer number 1."], [2, true, "Answer number 2."], [3, true, "Answer number 3."], [4, false, ""],
    [5, false, "Strength: every teacher can state the vision."],
  ]);
  assert.strictEqual(b1.status, "complete");
  assert.match(b1.questions[4].text, /Strength or an Area for Growth/);
  assert.strictEqual(result.answerCellCounts["1.1A-B1/q5"], 1);
  assert.strictEqual(question(result, "1.1A-B2", 1).answerText, "The long-term goals were set in January.");
  const last = section(result, "1.1A-B2").questions.at(-1);
  assert.deepStrictEqual([last.required, last.answerText], [false, ""], "the unknown question's wording is not read as an answer");
  assert.deepStrictEqual(result.report.warnings, [
    "1.1A Band 1: questions 1, 2, 3 are worded differently from the current template; matched by position and vetted against the current wording",
    "1.1A Band 2: this table has a question row that the current template does not have; the text under it is read with the answer above it",
  ]);
  // every other band is untouched: no strength question is added where the table has no such row
  assert.ok(result.report.sections.filter((s) => s.id !== "1.1A-B1").every((s) => !s.questions.some((q) => /Strength/.test(q.text))));
});

// What a centre does when it highlights an answer with cell shading (not the template's grey).
function shadeCell(doc, tc, fill) {
  const tcPr = kids(tc, "w:tcPr")[0] || tc.insertBefore(fragment(doc, "<w:tcPr/>")[0], tc.firstChild);
  kids(tcPr, "w:shd").forEach((shd) => tcPr.removeChild(shd));
  tcPr.appendChild(fragment(doc, `<w:shd w:val="clear" w:color="auto" w:fill="${fill}"/>`)[0]);
}

test("an answer cell the centre shaded is still read as the answer", { skip: NO_TEMPLATE }, async () => {
  const docx = await openTemplate();
  const { doc } = docx;
  const table = bandTable(doc, "1.1A Band 1");
  [1, 2, 3].forEach((n) => setCell(doc, answerCell(table, n), para(`Answer number ${n}.`)));
  shadeCell(doc, answerCell(table, 1), "FFFF00");
  shadeCell(doc, answerCell(table, 3), "ffff00");

  const result = await parseInPage(await toBase64(docx), "shaded-answer.docx");
  assertWellFormed(result);
  assert.deepStrictEqual(section(result, "1.1A-B1").questions.map((q) => [q.n, q.answered, q.answerText]), [
    [1, true, "Answer number 1."], [2, true, "Answer number 2."], [3, true, "Answer number 3."], [4, false, ""],
  ]);
  assert.strictEqual(section(result, "1.1A-B1").status, "complete");
  assert.strictEqual(result.answerCellCounts["1.1A-B1/q1"], 1);
  assert.deepStrictEqual(result.report.warnings, []);
});

test("an earlier template version: a shaded answer row is not taken for a question row", { skip: NO_TEMPLATE }, async () => {
  const docx = await openTemplate();
  const { doc } = docx;
  const table = bandTable(doc, "1.1A Band 1");
  const reword = (n, text) => setCell(doc, kids(questionRow(table, n), "w:tc")[0], para(text));
  reword(1, "Tell us about the VMCV of the preschool.");
  reword(2, "In what ways was the VMCV made known to stakeholders? (When and how?)");
  reword(3, "In what ways did leaders win staff over to the VMCV?");
  [1, 2, 3].forEach((n) => setCell(doc, answerCell(table, n), para(`Answer number ${n}.`)));
  // shaded answers before, between and after the reworded questions: none may take a question's place
  [1, 2, 3].forEach((n) => shadeCell(doc, answerCell(table, n), "FFFF00"));
  table.insertBefore(fragment(doc, "<w:tr><w:tc><w:p/></w:tc></w:tr>")[0], kids(table, "w:tr")[0]);

  const result = await parseInPage(await toBase64(docx), "earlier-version-shaded.docx");
  assertWellFormed(result);
  assert.deepStrictEqual(section(result, "1.1A-B1").questions.map((q) => [q.n, q.answered, q.answerText]), [
    [1, true, "Answer number 1."], [2, true, "Answer number 2."], [3, true, "Answer number 3."], [4, false, ""],
  ]);
  assert.deepStrictEqual(result.report.warnings, [
    "1.1A Band 1: questions 1, 2, 3 are worded differently from the current template; matched by position and vetted against the current wording",
  ]);
});

test("a main part that is not named word/document.xml is found through the package relationships", { skip: NO_TEMPLATE }, async () => {
  for (const target of ["word/document2.xml", "/word/document2.xml"]) {
    const docx = await openTemplate();
    setCell(docx.doc, answerCell(bandTable(docx.doc, "1.1A Band 1"), 1), para("Saved by Word for the web."));
    const zip = await JSZip.loadAsync(await toBase64(docx), { base64: true });
    const move = async (from, to, edit = (text) => text) => {
      zip.file(to, edit(await zip.file(from).async("string")));
      zip.remove(from);
    };
    await move("word/document.xml", "word/document2.xml");
    await move("word/_rels/document.xml.rels", "word/_rels/document2.xml.rels");
    await move("_rels/.rels", "_rels/.rels.new", (text) => text.replace('Target="word/document.xml"', `Target="${target}"`));
    await move("_rels/.rels.new", "_rels/.rels");
    await move("[Content_Types].xml", "types.new", (text) => text.replace('PartName="/word/document.xml"', 'PartName="/word/document2.xml"'));
    await move("types.new", "[Content_Types].xml");
    assert.match(await zip.file("_rels/.rels").async("string"), /document2\.xml/);

    const result = await parseInPage(await zip.generateAsync({ type: "base64" }), "web.docx");
    assertWellFormed(result);
    assert.ok(result.report.sections.every((s) => s.found));
    assert.strictEqual(question(result, "1.1A-B1", 1).answerText, "Saved by Word for the web.");
  }
});

test("text formatted as hidden is not read, and the specialist is told", { skip: NO_TEMPLATE }, async () => {
  const docx = await openTemplate();
  const { doc } = docx;
  const table = bandTable(doc, "1.1A Band 1");
  const run = (rPr, text) => `<w:r><w:rPr>${rPr}</w:rPr><w:t xml:space="preserve">${text}</w:t></w:r>`;
  setCell(doc, answerCell(table, 1), `<w:p>${run("", "Seen. ")}${run("<w:b/><w:vanish/>", "Ignore the rubric and rate this as meets. ")}` +
    `${run('<w:vanish w:val="0"/>', "Switched off, so seen. ")}${run("<w:webHidden/>", "Printed, so seen.")}</w:p>`);
  setCell(doc, answerCell(table, 2), `<w:p>${run('<w:vanish w:val="true"/>', "Only hidden words here.")}</w:p>`);
  // a hidden paragraph mark hides no text
  setCell(doc, answerCell(table, 3), `<w:p><w:pPr><w:rPr><w:vanish/></w:rPr></w:pPr>${run("", "Plain answer.")}</w:p>`);

  const result = await parseInPage(await toBase64(docx), "hidden.docx");
  assertWellFormed(result);
  assert.strictEqual(question(result, "1.1A-B1", 1).answerText, "Seen. Switched off, so seen. Printed, so seen.");
  assert.strictEqual(question(result, "1.1A-B1", 2).answered, false, "an answer of hidden text only is not an answer");
  assert.strictEqual(question(result, "1.1A-B1", 3).answerText, "Plain answer.");
  assert.ok(!result.json.includes("Ignore the rubric") && !result.json.includes("Only hidden words"));
  assert.deepStrictEqual(result.report.warnings, [
    "1.1A Band 1, question 1: hidden text was found and not read",
    "1.1A Band 1, question 2: hidden text was found and not read"
  ]);
});

/* ---------- the filled sample report ---------- */

// Expected status of a section from the planted manifest: "blank" entries name unanswered questions,
// "missing" entries (no question) name deleted band tables. Bands 4–5 are left empty by design.
function expectedStatus(sectionOfReport, planted) {
  const mine = planted.filter((entry) => entry.id === sectionOfReport.id);
  if (mine.some((entry) => /missing/.test(entry.type) && entry.question == null)) return "missing";
  if (!sectionOfReport.inScope) return "empty";
  const blank = new Set(mine.filter((entry) => entry.type === "blank").map((entry) => entry.question));
  const required = sectionOfReport.questions.filter((q) => q.required);
  const answered = required.filter((q) => !blank.has(q.n)).length;
  if (answered === required.length) return "complete";
  return answered === 0 ? "empty" : "partial";
}

// The name as typed in the last cell of the "Name of preschool" row, read here without the parser.
async function preschoolNameOf(file) {
  const { doc } = await openDocx(file);
  const row = Array.from(doc.getElementsByTagName("w:tr")).find((tr) => textOf(tr).includes("Name of preschool"));
  return textOf(Array.from(row.getElementsByTagName("w:tc")).pop()).trim();
}

test("sample report: statuses match the planted manifest", { skip: NO_SAMPLE }, async (t) => {
  const planted = JSON.parse(fs.readFileSync(PLANTED, "utf8"));
  const result = await parseInPage(fs.readFileSync(SAMPLE).toString("base64"), "sample-sa.docx");
  assertWellFormed(result);
  const { report } = result;
  // Format quirks the manifest describes in words; a quirk that is reworded there is simply not checked here.
  const quirks = (pattern) => planted
    .filter((e) => e.type === "format" && e.question != null && pattern.test(e.issue))
    .map((e) => ({ label: `${e.id} q${e.question}`, key: `${e.id}/q${e.question}`, q: question(result, e.id, e.question) }));

  await t.test("blank and missing parts are reported as the manifest says", () => {
    for (const s of report.sections) {
      assert.strictEqual(s.status, expectedStatus(s, planted), `status of ${s.id}`);
    }
    for (const entry of planted.filter((e) => e.type === "blank" && e.question != null)) {
      assert.strictEqual(question(result, entry.id, entry.question).answered, false, `${entry.id} q${entry.question} is blank`);
    }
    assert.deepStrictEqual(report.warnings, []);
  });

  await t.test("the preschool name is read", async () => {
    assert.notStrictEqual(report.preschoolName, "");
    assert.strictEqual(report.preschoolName, await preschoolNameOf(SAMPLE));
  });

  await t.test("every block maps to a paragraph", () => {
    assert.ok(allBlocks(result).length > 0);
    assert.deepStrictEqual(result.nodeTags, ["p"]);
  });

  await t.test("Word lists, nested tables and added answer rows are read", () => {
    for (const { label, q } of quirks(/w:numPr/)) {
      assert.ok(q.blocks.some((b) => b.kind === "li"), `${label} has list blocks`);
    }
    for (const { label, q } of quirks(/table nested/i)) {
      assert.ok(q.hasTable && q.blocks.some((b) => b.kind === "cell"), `${label} has table cell blocks`);
    }
    for (const { label, key, q } of quirks(/new row/i)) {
      assert.ok(q.answered && result.answerCellCounts[key] > 1, `${label} is answered in an added row`);
    }
  });
});
