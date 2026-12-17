// Reads a filled SPARK 2.0 self-appraisal report (.docx) into the Report shape of the build contract.
// Everything happens in the browser: the document is never sent anywhere by this file.
(function () {
  "use strict";

  const NOT_SA_MESSAGE = "This does not look like a SPARK 2.0 self-appraisal report (.docx).";
  const W_NAMESPACES = [
    "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
    "http://purl.oclc.org/ooxml/wordprocessingml/main" // "Strict Open XML" saves
  ];
  const BAND_HEADING = /^(\d\.\d) ?([A-C]) ?Band ?(\d)$/i; // tested on whitespace-squashed text
  const PLACEHOLDER = "provide your response here, if any.";
  const OPTIONAL_QUESTION = /^additional information/i;
  // A row that some versions of the template add under the rubric's questions. Where a band table has it, it is
  // read as one more (optional) question, numbered after the rubric's last one.
  const STRENGTH_ROW = /\bstrength or an? area for growth\b/i;
  const STRENGTH_QUESTION = "You may indicate if this strand is a Strength or an Area for Growth and the reason (s).";
  const PRESCHOOL_LABEL = /^name of (the )?preschool/i;
  const MAX_BAND_IN_SCOPE = 3;
  const MATCH_CHARS = 40;
  const HEADING_ROWS = 3; // the band heading is looked for in the first rows of a table
  const DEFAULT_DOCUMENT_PATH = "word/document.xml";
  const MAX_DOCUMENT_BYTES = 40 * 1024 * 1024; // unpacked size of the main part; a real report is a few MB

  // Wrappers that hold real content one level down (content controls, tracked insertions/moves).
  const TRANSPARENT = new Set(["sdt", "sdtContent", "customXml", "smartTag", "ins", "moveTo"]);
  // Inside a paragraph: tracked deletions, the old place of moved text, and drawings (pictures, text boxes).
  const NOT_TEXT = new Set(["pPr", "rPr", "del", "moveFrom", "drawing", "pict", "object", "AlternateContent"]);
  // Run children that are not <w:t> but show as one character.
  const ONE_CHAR = new Map([["tab", " "], ["ptab", " "], ["br", " "], ["cr", " "], ["noBreakHyphen", "-"]]);
  const PICTURE_TAGS = ["drawing", "pict", "object"];
  const SWITCHED_OFF = ["0", "false", "off"];
  // Between the two halves of a band table that was split: nothing a reader would see.
  const INVISIBLE_BETWEEN = ["bookmarkStart", "bookmarkEnd"];

  function isW(el, name) {
    return el.localName === name && W_NAMESPACES.includes(el.namespaceURI);
  }

  function wAttr(el, name) {
    return el.getAttributeNS(el.namespaceURI, name) || "";
  }

  function squash(text) {
    return text.replace(/\s+/g, " ").trim();
  }

  // Elements named in `names` that belong to `el` directly or through TRANSPARENT wrappers, in document order.
  function structural(el, names) {
    const found = [];
    for (const child of el.children) {
      if (!W_NAMESPACES.includes(child.namespaceURI)) continue;
      if (names.includes(child.localName)) found.push(child);
      else if (TRANSPARENT.has(child.localName)) found.push(...structural(child, names));
    }
    return found;
  }

  /* ---------- paragraph text: the one definition shared with the annotator ----------
   *
   * paragraphText(p) is the concatenation, in document order, of
   *   - the text of every <w:t> in the paragraph, with each whitespace character (non-breaking space, tab or
   *     newline inside the text, ...) replaced by ONE ordinary space, and
   *   - one character for every <w:tab>, <w:ptab>, <w:br>, <w:cr> (a space) and <w:noBreakHyphen> ("-") that is
   *     a child of a run.
   * Left out: tracked deletions (<w:del>, <w:moveFrom>), field codes, runs formatted as hidden (<w:vanish/> in the
   * run's own <w:rPr>), and anything inside a drawing, picture or text box. Tracked insertions (<w:ins>,
   * <w:moveTo>), hyperlinks, fields' results and content controls are in. Text hidden through a style, white text
   * and tiny text are not recognised and are read as ordinary text.
   *
   * Nothing is trimmed, collapsed, added or removed, so the mapping is strictly one character to one character:
   * for each entry r of textRuns(p), paragraphText(p).slice(r.start, r.end) has the same length as the text of
   * r.node (1 for a tab/break), and offset k of the paragraph text is character (k - r.start) of that node.
   * Block.text is exactly paragraphText of the block's <w:p>.
   */
  function isHiddenRun(el) {
    return isW(el, "r") && structural(el, ["rPr"]).some((rPr) =>
      structural(rPr, ["vanish"]).some((vanish) => !SWITCHED_OFF.includes(wAttr(vanish, "val"))));
  }

  function textRuns(pEl) {
    const runs = [];
    let offset = 0;
    const walk = (el) => {
      for (const child of el.children) {
        if (NOT_TEXT.has(child.localName) || isHiddenRun(child)) continue;
        const length = pieceLength(child, el);
        if (length < 0) walk(child);
        if (length > 0) {
          runs.push({ node: child, run: el, start: offset, end: offset + length });
          offset += length;
        }
      }
    };
    walk(pEl);
    return runs;
  }

  // Length a node adds to the paragraph text, or -1 when it is a container to look inside.
  function pieceLength(node, parent) {
    if (isW(node, "t")) return node.textContent.length;
    if (isW(parent, "r") && isW(node, node.localName) && ONE_CHAR.has(node.localName)) return 1;
    return -1;
  }

  function pieceText(node) {
    return isW(node, "t") ? node.textContent.replace(/\s/g, " ") : ONE_CHAR.get(node.localName);
  }

  function paragraphText(pEl) {
    return textRuns(pEl).map((r) => pieceText(r.node)).join("");
  }

  /* ---------- tables ---------- */

  function isDeletedRow(tr) {
    return structural(tr, ["trPr"]).some((trPr) => structural(trPr, ["del"]).length > 0);
  }

  function tableRows(tbl) {
    return structural(tbl, ["tr"]).filter((tr) => !isDeletedRow(tr));
  }

  function rowCells(tr) {
    return structural(tr, ["tc"]);
  }

  function cellText(tc) {
    return squash(structural(tc, ["p"]).map(paragraphText).join(" "));
  }

  function rowText(tr) {
    return squash(rowCells(tr).map(cellText).join(" "));
  }

  // The shading of a row: the fill colour of its first shaded cell, or "" when no cell is shaded.
  function rowFill(tr) {
    const fills = rowCells(tr).flatMap((tc) => structural(tc, ["tcPr"]))
      .flatMap((tcPr) => structural(tcPr, ["shd"])).map((shd) => wAttr(shd, "fill").toUpperCase());
    return fills.find((fill) => !["", "AUTO", "FFFFFF"].includes(fill)) || "";
  }

  // The template shades question rows grey; answer rows are unshaded.
  function isShadedRow(tr) {
    return rowFill(tr) !== "";
  }

  function wElements(root, name) {
    return Array.from(root.getElementsByTagNameNS("*", name)).filter((el) => isW(el, name));
  }

  // The heading is the first row with text: some versions of the template open each band table with an empty row.
  function bandIdOfTable(tbl) {
    const heading = tableRows(tbl).slice(0, HEADING_ROWS).map(rowText).find(Boolean);
    const match = heading ? BAND_HEADING.exec(heading) : null;
    return match ? `${match[1]}${match[2].toUpperCase()}-B${match[3]}` : null;
  }

  function isBlankBetween(el) {
    if (INVISIBLE_BETWEEN.includes(el.localName) && isW(el, el.localName)) return true;
    return isW(el, "p") && squash(paragraphText(el)) === "" && !hasPicture(el);
  }

  // Rows of a band table, carried on through the tables that directly follow it. A page break or "Split Table"
  // cuts a band table in two; the second part has no band heading and only empty paragraphs lie between them.
  function bandRows(tbl) {
    const parts = [tbl];
    for (let next = tbl.nextElementSibling; next; next = next.nextElementSibling) {
      if (isW(next, "tbl") && !bandIdOfTable(next)) parts.push(next);
      else if (!isBlankBetween(next)) break;
    }
    return parts.flatMap(tableRows);
  }

  // Band tables in any order, wherever they sit. → { tables: Map id → <w:tbl>, repeated: Set of ids seen twice }
  function findBandTables(doc) {
    const tables = new Map();
    const repeated = new Set();
    for (const tbl of wElements(doc, "tbl")) {
      const id = bandIdOfTable(tbl);
      if (!id) continue;
      if (tables.has(id)) repeated.add(id);
      else tables.set(id, tbl);
    }
    return { tables, repeated };
  }

  /* ---------- question rows ---------- */

  function normaliseQuestion(text) {
    return squash(text).toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/^\d+\s*[.)]\s*/, "");
  }

  function commonPrefixLength(a, b) {
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i += 1;
    return i;
  }

  // Index of the rubric question this row text opens with, or -1. Several questions of one band can share their
  // first 40 characters (e.g. 1.2A Band 1), so the longest shared opening wins.
  function bestQuestion(text, wanted) {
    const row = normaliseQuestion(text);
    let best = -1;
    let bestLength = 0;
    wanted.forEach((question, k) => {
      const shared = commonPrefixLength(row, question);
      if (shared >= Math.min(MATCH_CHARS, question.length) && shared > bestLength) {
        best = k;
        bestLength = shared;
      }
    });
    return best;
  }

  // The fills that mark a question row in this table: those of the question rows recognised by their wording (in
  // the template every question row has one grey). Where no row was recognised by wording, the commonest fill among
  // the shaded rows under the heading that are directly followed by an unshaded row (a question, then its answer).
  // A row shaded in any other colour is the centre's own shading of an answer, never a question row.
  function questionFills(rows, headingRow, textMatched) {
    const matched = new Set(textMatched.map((i) => rowFill(rows[i])).filter(Boolean));
    if (matched.size) return matched;
    const headingFill = rowFill(rows[headingRow]);
    const counts = new Map();
    rows.forEach((row, i) => {
      const fill = rowFill(row);
      const answerFollows = i + 1 < rows.length && !isShadedRow(rows[i + 1]);
      if (i > headingRow + 1 && fill && fill !== headingFill && answerFollows) counts.set(fill, (counts.get(fill) || 0) + 1);
    });
    const commonest = Array.from(counts).reduce((best, entry) => (best && best[1] >= entry[1] ? best : entry), null);
    return new Set(commonest ? [commonest[0]] : []);
  }

  // Fallback for a reworded question: a question-shaded row numbered "<n>." between its neighbours' rows.
  function numberedRow(rows, texts, headingRow, rowOf, questions, k, fills) {
    const before = questions.slice(0, k).map((q) => rowOf.get(q.n)).filter((i) => i !== undefined);
    const after = questions.slice(k + 1).map((q) => rowOf.get(q.n)).filter((i) => i !== undefined);
    const from = Math.max(headingRow, ...before) + 1;
    const to = Math.min(rows.length, ...after);
    const numbered = new RegExp(`^${questions[k].n}\\s*[.)]`);
    for (let i = from; i < to; i += 1) {
      if (numbered.test(texts[i]) && fills.has(rowFill(rows[i]))) return i;
    }
    return -1;
  }

  // Rows under the band's heading, standard and indicators that are shaded like a question row and that no question
  // has claimed. The heading rows are told apart by their own shading, which the question rows do not share. A row
  // shaded differently (an answer the centre highlighted) is not one of them: it stays part of the answer above it.
  function unclaimedQuestionRows(rows, headingRow, rowOf, fills) {
    const taken = new Set(rowOf.values());
    const headingFill = rowFill(rows[headingRow]);
    return rows.map((row, i) => i).filter((i) =>
      i > headingRow + 1 && !taken.has(i) && fills.has(rowFill(rows[i])) && rowFill(rows[i]) !== headingFill && rowText(rows[i]));
  }

  // Last resort, for a version of the template that words its questions differently and does not number them:
  // the questions still not found take, in order, the unclaimed question-shaded rows that lie between the rows of
  // their found neighbours. → the numbers of the questions placed this way.
  function matchByOrder(rows, headingRow, rowOf, questions, fills) {
    const free = unclaimedQuestionRows(rows, headingRow, rowOf, fills);
    const placed = [];
    let after = 0;
    questions.forEach((q, k) => {
      if (rowOf.has(q.n)) {
        after = rowOf.get(q.n);
        return;
      }
      const later = questions.slice(k + 1).map((next) => rowOf.get(next.n)).filter((i) => i !== undefined);
      const before = Math.min(rows.length, ...later);
      const i = free.find((row) => row > after && row < before);
      if (i === undefined) return;
      rowOf.set(q.n, i);
      placed.push(q.n);
      after = i;
    });
    return placed;
  }

  // → { rowOf: Map question n → index of its row in `rows` (questions that cannot be found are absent),
  //     byOrder: numbers of the questions whose row was recognised by its position only,
  //     unknownRows: indexes of the question rows left over, which belong to no question of the current template }
  function matchQuestionRows(rows, questions) {
    const texts = rows.map(rowText);
    const wanted = questions.map((q) => normaliseQuestion(q.text));
    const rowOf = new Map();
    const headingRow = Math.max(0, texts.findIndex(Boolean));
    texts.forEach((text, i) => {
      const k = i <= headingRow ? -1 : bestQuestion(text, wanted);
      if (k >= 0 && !rowOf.has(questions[k].n)) rowOf.set(questions[k].n, i);
    });
    if (!rows.length) return { rowOf, byOrder: [], unknownRows: [] };
    const fills = questionFills(rows, headingRow, Array.from(rowOf.values()));
    questions.forEach((q, k) => {
      if (rowOf.has(q.n)) return;
      const i = numberedRow(rows, texts, headingRow, rowOf, questions, k, fills);
      if (i >= 0) rowOf.set(q.n, i);
    });
    const byOrder = matchByOrder(rows, headingRow, rowOf, questions, fills);
    return { rowOf, byOrder, unknownRows: unclaimedQuestionRows(rows, headingRow, rowOf, fills) };
  }

  // The rubric's questions, plus the "Strength or Area for Growth" row when this band table has one.
  function questionsOf(entry, rows) {
    if (!rows.some((row) => isShadedRow(row) && STRENGTH_ROW.test(rowText(row)))) return entry.questions;
    const n = Math.max(0, ...entry.questions.map((q) => q.n)) + 1;
    return [...entry.questions, { n, text: STRENGTH_QUESTION, hint: "", optional: true }];
  }

  // Everything between a question row and the next question row is that question's answer. A question row the
  // current template does not have (`unknownRows`) is itself left out: its wording is not part of any answer.
  function answerCellsByQuestion(rows, rowOf, unknownRows) {
    const starts = Array.from(rowOf.entries()).sort((a, b) => a[1] - b[1]);
    const cells = new Map();
    starts.forEach(([n, rowIndex], k) => {
      const end = k + 1 < starts.length ? starts[k + 1][1] : rows.length;
      const answerRows = rows.slice(rowIndex + 1, end).filter((row, i) => !unknownRows.includes(rowIndex + 1 + i));
      cells.set(n, answerRows.flatMap(rowCells));
    });
    return cells;
  }

  /* ---------- answers ---------- */

  // Paragraphs a centre typed into the grey question cell, under the question itself: the written paragraphs of
  // the question row that come after the last one belonging to the rubric's wording (question or hint). A row
  // whose wording is not the rubric's (a reworded question) gives none, because its parts cannot be told apart.
  function typedUnderQuestion(row, rubricQuestion) {
    const wording = ` ${normaliseQuestion(`${rubricQuestion.text} ${rubricQuestion.hint || ""}`)} `;
    const written = rowCells(row).flatMap((tc) => cellParagraphs(tc, false))
      .filter((paragraph) => hasVisibleText(paragraphText(paragraph.el)));
    const isWording = (paragraph) => wording.includes(` ${normaliseQuestion(paragraphText(paragraph.el))} `);
    const last = written.reduce((found, paragraph, i) => (isWording(paragraph) ? i : found), -1);
    return last < 0 ? [] : written.slice(last + 1);
  }

  // Paragraphs of a cell in reading order, going into nested tables (but never into text boxes).
  function cellParagraphs(tc, inTable) {
    return structural(tc, ["p", "tbl"]).flatMap((el) =>
      isW(el, "p")
        ? [{ el, inTable }]
        : tableRows(el).flatMap(rowCells).flatMap((cell) => cellParagraphs(cell, true)));
  }

  function isListParagraph(pEl) {
    const pPr = structural(pEl, ["pPr"])[0];
    if (!pPr) return false;
    const numIds = structural(pPr, ["numPr"]).flatMap((numPr) => structural(numPr, ["numId"]));
    if (numIds.some((numId) => wAttr(numId, "val") !== "0")) return true;
    return structural(pPr, ["pStyle"]).some((style) => /^List ?(Bullet|Number)/i.test(wAttr(style, "val")));
  }

  function blockKind(paragraph) {
    if (paragraph.inTable) return "cell";
    return isListParagraph(paragraph.el) ? "li" : "p";
  }

  function hasVisibleText(text) {
    const plain = squash(text).toLowerCase();
    return plain !== "" && plain !== PLACEHOLDER;
  }

  function hasPicture(tc) {
    return PICTURE_TAGS.some((tag) => tc.getElementsByTagNameNS("*", tag).length > 0);
  }

  function countWords(text) {
    return text.split(/\s+/).filter(Boolean).length;
  }

  function hasHiddenText(pEl) {
    return wElements(pEl, "r").some(isHiddenRun);
  }

  // typed = paragraphs written in the question row itself; cells = the answer cells under it.
  // → { question, nodes: [[blockKey, <w:p>]], hidden: some of the answer is formatted as hidden text }
  function buildQuestion(sectionId, rubricQuestion, typed, cells) {
    const keyBase = `${sectionId}/q${rubricQuestion.n}`;
    const paragraphs = [...typed, ...cells.flatMap((tc) => cellParagraphs(tc, false))];
    const written = paragraphs
      .map((paragraph) => ({ paragraph, text: paragraphText(paragraph.el) }))
      .filter((entry) => hasVisibleText(entry.text));
    const blocks = written.map((entry, i) => ({ key: `${keyBase}/b${i}`, text: entry.text, kind: blockKind(entry.paragraph) }));
    const answerText = blocks.map((block) => block.text).join("\n");
    const question = {
      n: rubricQuestion.n,
      text: rubricQuestion.text,
      required: !rubricQuestion.optional && !OPTIONAL_QUESTION.test(rubricQuestion.text.trim()),
      blocks,
      answerText,
      wordCount: countWords(answerText),
      hasTable: cells.some((tc) => structural(tc, ["tbl"]).length > 0),
      hasImage: cells.some(hasPicture),
      answered: blocks.length > 0 // text to vet; a picture on its own cannot be read
    };
    return {
      question,
      nodes: blocks.map((block, i) => [block.key, written[i].paragraph.el]),
      hidden: paragraphs.some((paragraph) => hasHiddenText(paragraph.el))
    };
  }

  function sectionStatus(found, questions) {
    if (!found) return "missing";
    const required = questions.filter((q) => q.required);
    const answered = required.filter((q) => q.answered).length;
    if (required.length > 0 && answered === required.length) return "complete";
    return answered === 0 ? "empty" : "partial";
  }

  // hidden = Set of the question numbers whose answer holds hidden text
  function sectionWarnings(entry, tbl, repeated, matched, questions, hidden) {
    const label = `${entry.item}${entry.strand} Band ${entry.band}`;
    if (!tbl) return [`${label}: table not found in this document`];
    const { rowOf, byOrder, unknownRows } = matched;
    const warnings = repeated ? [`${label}: this table appears more than once; only the first one was read`] : [];
    if (byOrder.length) {
      const many = byOrder.length > 1;
      warnings.push(`${label}: ${many ? "questions" : "question"} ${byOrder.join(", ")} ${many ? "are" : "is"} worded differently from the current template; matched by position and vetted against the current wording`);
    }
    if (unknownRows.length) {
      warnings.push(`${label}: this table has a question row that the current template does not have; the text under it is read with the answer above it`);
    }
    questions.forEach((q) => {
      if (!rowOf.has(q.n) && q.required) warnings.push(`${label}: question ${q.n} was not found in the table`);
      else if (!q.answered && q.hasImage) {
        warnings.push(`${label}, question ${q.n}: the answer is a picture only, so there is no text to vet`);
      }
      if (hidden.has(q.n)) warnings.push(`${label}, question ${q.n}: hidden text was found and not read`);
    });
    return warnings;
  }

  // → { section, nodes: [[blockKey, <w:p>]], answerCells: [["<id>/q<n>", <w:tc>[]]], warnings }
  function buildSection(entry, tbl, repeated) {
    const rows = tbl ? bandRows(tbl) : [];
    const asked = questionsOf(entry, rows);
    const matched = matchQuestionRows(rows, asked);
    const rowOf = matched.rowOf;
    const cells = answerCellsByQuestion(rows, rowOf, matched.unknownRows);
    const built = asked.map((q) => {
      const typed = rowOf.has(q.n) ? typedUnderQuestion(rows[rowOf.get(q.n)], q) : [];
      return buildQuestion(entry.id, q, typed, cells.get(q.n) || []);
    });
    const questions = built.map((b) => b.question);
    const hidden = new Set(built.filter((b) => b.hidden).map((b) => b.question.n));
    const inScope = entry.band <= MAX_BAND_IN_SCOPE;
    return {
      section: {
        id: entry.id, item: entry.item, strand: entry.strand, band: entry.band,
        found: Boolean(tbl), inScope, questions, status: sectionStatus(Boolean(tbl), questions)
      },
      nodes: built.flatMap((b) => b.nodes),
      answerCells: asked.map((q) => [`${entry.id}/q${q.n}`, cells.get(q.n) || []]),
      warnings: inScope ? sectionWarnings(entry, tbl, repeated, matched, questions, hidden) : [] // Bands 4–5 are not vetted
    };
  }

  /* ---------- preschool profile ---------- */

  function trimColons(text) {
    return text.replace(/^[\s:]+|[\s:]+$/g, "");
  }

  // The row "1. | Name of preschool | : | <name>"; tolerant of the name typed into the label or colon cell.
  function readPreschoolName(doc) {
    for (const tr of wElements(doc, "tr")) {
      const texts = rowCells(tr).map(cellText);
      const at = texts.findIndex((text) => PRESCHOOL_LABEL.test(text));
      if (at < 0) continue;
      const parts = [texts[at].replace(PRESCHOOL_LABEL, ""), ...texts.slice(at + 1)];
      return parts.map(trimColons).filter(Boolean).join(" ");
    }
    return "";
  }

  /* ---------- entry point ---------- */

  // Where the main document part is. The package's officeDocument relationship names it (Word for the web writes
  // word/document2.xml); word/document.xml is used when that relationship cannot be read.
  async function mainPartPath(zip) {
    const rels = zip.file("_rels/.rels");
    const relsDoc = rels ? new DOMParser().parseFromString(await rels.async("string"), "application/xml") : null;
    const main = relsDoc && Array.from(relsDoc.getElementsByTagNameNS("*", "Relationship"))
      .find((rel) => /\/officeDocument$/.test(rel.getAttribute("Type") || ""));
    const target = main ? (main.getAttribute("Target") || "").replace(/^\//, "") : "";
    return target && zip.file(target) ? target : DEFAULT_DOCUMENT_PATH;
  }

  async function readDocumentXml(arrayBuffer) {
    const zip = await window.JSZip.loadAsync(arrayBuffer);
    const path = await mainPartPath(zip);
    const part = zip.file(path);
    if (!part) throw new Error(`${path} is missing`);
    // The size the zip declares, read before unpacking (a private JSZip field, so its absence is tolerated).
    if (part._data && part._data.uncompressedSize > MAX_DOCUMENT_BYTES) throw new Error(`${path} is too large`);
    const doc = new DOMParser().parseFromString(await part.async("string"), "application/xml");
    if (doc.getElementsByTagName("parsererror").length) throw new Error(`${path} is not valid XML`);
    return { zip, doc, path };
  }

  function buildReport(fileName, zip, doc, path, rubric) {
    const { tables, repeated } = findBandTables(doc);
    if (tables.size === 0) throw new Error("no band tables");
    const built = rubric.map((entry) => buildSection(entry, tables.get(entry.id), repeated.has(entry.id)));
    const report = {
      fileName: fileName || "",
      preschoolName: readPreschoolName(doc),
      sections: built.map((b) => b.section),
      warnings: built.flatMap((b) => b.warnings)
    };
    // What the annotator needs; non-enumerable so JSON.stringify(report) stays clean.
    return Object.defineProperties(report, {
      _zip: { value: zip },
      _doc: { value: doc },
      _docPath: { value: path },
      _nodes: { value: new Map(built.flatMap((b) => b.nodes)) },
      _answerCells: { value: new Map(built.flatMap((b) => b.answerCells)) }
    });
  }

  async function parse(arrayBuffer, fileName) {
    if (!Array.isArray(window.SA_RUBRIC) || !window.JSZip) {
      throw new Error("The page did not load completely. Please refresh and try again.");
    }
    try {
      const { zip, doc, path } = await readDocumentXml(arrayBuffer);
      return buildReport(fileName, zip, doc, path, window.SA_RUBRIC);
    } catch (cause) {
      throw new Error(NOT_SA_MESSAGE, { cause });
    }
  }

  window.SAParser = { parse, paragraphText, textRuns };
})();
