// Writes the open vetting comments into a copy of the uploaded .docx as real Word comments, each anchored on
// its quoted passage (highlighted yellow). Works on copies: report._doc and report._zip are never changed.
(function () {
  "use strict";

  const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  const COMMENTS_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml";
  const COMMENTS_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments";
  const COMMENTS_REL_STRICT = "http://purl.oclc.org/ooxml/officeDocument/relationships/comments";
  const STRICT_HOST = "purl.oclc.org";
  const MC_NS = "http://schemas.openxmlformats.org/markup-compatibility/2006";
  const XML_NS = "http://www.w3.org/XML/1998/namespace";
  const XMLNS_NS = "http://www.w3.org/2000/xmlns/";
  const XML_DECLARATION = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
  const DOCUMENT_PATH = "word/document.xml"; // used when the report does not say where its main part is
  const TYPES_PATH = "[Content_Types].xml";
  const NEW_COMMENTS_TARGET = "comments.xml";
  const PLAIN_PART_NAME = /^[A-Za-z0-9_.-]+\.xml$/; // a part directly beside the document, no folders or ".."
  const HIGHLIGHT_COLOUR = "yellow";
  const DEFAULT_AUTHOR = "Programme Specialist";
  const SUGGESTION_LABEL = "Suggested: ";
  const NOT_LOADED = "The page did not load completely. Please refresh and try again.";
  const NO_DOCUMENT = "The uploaded report is no longer available. Please upload the .docx again.";
  const DAMAGED = "The uploaded .docx could not be annotated because part of it cannot be read";
  // <w:rPr> children that the schema puts before <w:highlight>; everything else comes after it.
  const BEFORE_HIGHLIGHT = new Set([
    "rStyle", "rFonts", "b", "bCs", "i", "iCs", "caps", "smallCaps", "strike", "dstrike", "outline", "shadow",
    "emboss", "imprint", "noProof", "snapToGrid", "vanish", "webHidden", "color", "spacing", "w", "kern",
    "position", "sz", "szCs"
  ]);
  // Not allowed in XML 1.0 (control characters, lone surrogates); Word refuses a file that contains them.
  const NOT_XML_TEXT = /[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu;

  /* ---------- small XML helpers ---------- */

  function parseXml(text, path) {
    const doc = new DOMParser().parseFromString(text, "application/xml");
    if (doc.getElementsByTagName("parsererror").length) throw new Error(`${DAMAGED} (${path}).`);
    return doc;
  }

  // The declaration is written by hand: XMLSerializer drops it for cloned and newly made documents.
  function serialise(doc) {
    return XML_DECLARATION + new XMLSerializer().serializeToString(doc.documentElement);
  }

  // A WordprocessingML element for `doc`, in the namespace and prefix its root element uses.
  function wEl(doc, name, attrs = {}) {
    const root = doc.documentElement;
    const node = doc.createElementNS(root.namespaceURI, `${root.prefix}:${name}`);
    Object.entries(attrs).forEach(([key, value]) => node.setAttributeNS(root.namespaceURI, `${root.prefix}:${key}`, value));
    return node;
  }

  function wChild(parent, name) {
    return Array.from(parent.children).find((c) => c.localName === name && c.namespaceURI === parent.namespaceURI) || null;
  }

  function wDescendants(doc, name) {
    return Array.from(doc.getElementsByTagNameNS(doc.documentElement.namespaceURI, name));
  }

  function wId(el) {
    return el.getAttributeNS(el.namespaceURI, "id");
  }

  function keepSpaces(textEl) {
    textEl.setAttributeNS(XML_NS, "xml:space", "preserve");
  }

  function cleanText(value) {
    return String(value == null ? "" : value).replace(NOT_XML_TEXT, "");
  }

  function oneLine(value) {
    return cleanText(value).replace(/\s+/g, " ").trim();
  }

  /* ---------- where a comment goes ---------- */

  // "1.2A-B1", 2 → "1.2A Band 1, question 2"
  function placeLabel(comment) {
    const match = /^(.+)-B(\d)$/.exec(comment.sectionId || "");
    const band = match ? `${match[1]} Band ${match[2]}` : String(comment.sectionId || "");
    return `${band}, question ${comment.q}`;
  }

  // → { p: the ORIGINAL <w:p> to anchor on, quote, offset, prefix }. A comment whose answer row is not in the
  // document goes on the first paragraph and names its question, so that it is never dropped silently.
  function placeOf(report, comment, firstParagraph) {
    const block = report._nodes.get(comment.blockKey);
    if (block) return { p: block, quote: String(comment.quote || ""), offset: comment.offset, prefix: "" };
    const cells = report._answerCells.get(`${comment.sectionId}/q${comment.q}`) || [];
    const blank = cells.length ? cells[0].getElementsByTagNameNS(cells[0].namespaceURI, "p")[0] : null;
    if (blank) return { p: blank, quote: "", prefix: "" };
    return { p: firstParagraph, quote: "", prefix: `${placeLabel(comment)}: ` };
  }

  // True when a cut at `offset` would fall between the two halves of one character (an emoji, a rare CJK character).
  function splitsCharacter(text, offset) {
    const before = text.charCodeAt(offset - 1);
    const after = text.charCodeAt(offset);
    return before >= 0xD800 && before <= 0xDBFF && after >= 0xDC00 && after <= 0xDFFF;
  }

  // First place the quote occurs, any run of whitespace matching any other → { index, length } or null.
  function firstMatch(text, quote) {
    const words = quote.trim().split(/\s+/).filter(Boolean);
    if (!words.length) return null;
    const pattern = words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+");
    const match = new RegExp(pattern).exec(text);
    return match ? { index: match.index, length: match[0].length } : null;
  }

  // The quote inside the paragraph text → { start, end } or null. `offset` (Comment.offset: where the specialist
  // selected the quote) is used when the text there is exactly the quote, so that a repeated phrase is marked at
  // the occurrence that was selected; otherwise, and for comments without one, the first occurrence is taken.
  function locate(text, quote, offset) {
    const selected = Number.isInteger(offset) && offset >= 0 && quote !== "" && text.startsWith(quote, offset);
    const match = selected ? { index: offset, length: quote.length } : firstMatch(text, quote);
    if (!match) return null;
    const start = match.index - (splitsCharacter(text, match.index) ? 1 : 0);
    const end = match.index + match.length;
    return { start, end: end + (splitsCharacter(text, end) ? 1 : 0) };
  }

  /* ---------- runs ---------- */

  function hasContentBefore(node) {
    for (let prev = node.previousElementSibling; prev; prev = prev.previousElementSibling) {
      if (prev.localName !== "rPr") return true;
    }
    return false;
  }

  // Divides a <w:t> at `charOffset` → the new <w:t> holding the second part (placed right after the first).
  function splitText(textEl, charOffset) {
    const text = textEl.textContent;
    const rest = textEl.cloneNode(false);
    textEl.textContent = text.slice(0, charOffset);
    rest.textContent = text.slice(charOffset);
    keepSpaces(textEl);
    keepSpaces(rest);
    textEl.parentNode.insertBefore(rest, textEl.nextSibling);
    return rest;
  }

  // Ends `run` just before `node` (or inside it, at charOffset) and moves the rest into a copy of the run that
  // has the same attributes and <w:rPr>.
  function splitRun(run, node, charOffset) {
    if (charOffset === 0 && !hasContentBefore(node)) return; // a run already starts here
    const tail = run.cloneNode(false);
    const rPr = wChild(run, "rPr");
    if (rPr) tail.appendChild(rPr.cloneNode(true));
    let moving = charOffset > 0 ? splitText(node, charOffset) : node;
    while (moving) {
      const next = moving.nextSibling;
      tail.appendChild(moving);
      moving = next;
    }
    run.parentNode.insertBefore(tail, run.nextSibling);
  }

  // Makes sure a run starts at `offset` of the paragraph text.
  function cutAt(p, offset) {
    const piece = window.SAParser.textRuns(p).find((r) => r.start <= offset && offset < r.end);
    if (piece) splitRun(piece.run, piece.node, offset - piece.start);
  }

  function highlight(run) {
    const doc = run.ownerDocument;
    const rPr = wChild(run, "rPr") || run.insertBefore(wEl(doc, "rPr"), run.firstChild);
    let mark = wChild(rPr, "highlight");
    if (!mark) {
      const later = Array.from(rPr.children)
        .find((c) => !(c.namespaceURI === rPr.namespaceURI && BEFORE_HIGHLIGHT.has(c.localName)));
      mark = rPr.insertBefore(wEl(doc, "highlight"), later || null);
    }
    mark.setAttributeNS(mark.namespaceURI, `${mark.prefix}:val`, HIGHLIGHT_COLOUR);
  }

  /* ---------- comment marks in the body ---------- */

  function referenceRun(doc, id) {
    const run = wEl(doc, "r");
    run.appendChild(wEl(doc, "commentReference", { id }));
    return run;
  }

  function markWholeParagraph(p, id) {
    const doc = p.ownerDocument;
    const pPr = wChild(p, "pPr");
    p.insertBefore(wEl(doc, "commentRangeStart", { id }), pPr ? pPr.nextSibling : p.firstChild);
    p.appendChild(wEl(doc, "commentRangeEnd", { id }));
    p.appendChild(referenceRun(doc, id));
  }

  // `pieces` = textRuns(p) after the paragraph was cut at both ends of the range.
  function markRange(p, pieces, id, range) {
    const runs = Array.from(new Set(pieces.filter((r) => r.start >= range.start && r.end <= range.end).map((r) => r.run)));
    if (!runs.length) {
      markWholeParagraph(p, id);
      return;
    }
    const doc = p.ownerDocument;
    const first = runs[0];
    const last = runs[runs.length - 1];
    first.parentNode.insertBefore(wEl(doc, "commentRangeStart", { id }), first);
    const end = last.parentNode.insertBefore(wEl(doc, "commentRangeEnd", { id }), last.nextSibling);
    end.parentNode.insertBefore(referenceRun(doc, id), end.nextSibling);
    runs.forEach(highlight);
  }

  // anchors: [{ id, quote, offset }] that all sit on paragraph `p`; their ranges may overlap.
  function annotateParagraph(p, anchors) {
    const text = window.SAParser.paragraphText(p);
    const placed = anchors.map((anchor) => ({ id: anchor.id, range: locate(text, anchor.quote, anchor.offset) }));
    placed.filter((a) => a.range).forEach((a) => {
      cutAt(p, a.range.start);
      cutAt(p, a.range.end);
    });
    const pieces = window.SAParser.textRuns(p);
    placed.forEach((a) => (a.range ? markRange(p, pieces, a.id, a.range) : markWholeParagraph(p, a.id)));
  }

  /* ---------- the comments part ---------- */

  // Word writes the comment's local time and still ends it with "Z".
  function wordDate(value) {
    const given = new Date(value == null ? Date.now() : value);
    const date = Number.isNaN(given.getTime()) ? new Date() : given;
    return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 19) + "Z";
  }

  function signature(options) {
    const author = oneLine(options.author) || DEFAULT_AUTHOR;
    // Array.from keeps a character outside the basic plane (an emoji, a rare CJK character) in one piece.
    const initials = oneLine(options.initials)
      || author.split(" ").slice(0, 3).map((word) => Array.from(word)[0]).join("").toUpperCase();
    return { author, initials, date: wordDate(options.date) };
  }

  function commentLines(comment, prefix) {
    const suggestion = cleanText(comment.suggestion).trim();
    const text = `${prefix}${cleanText(comment.comment).trim()}\n${suggestion ? SUGGESTION_LABEL + suggestion : ""}`;
    const lines = text.split(/[\r\n]+/).map((line) => line.replace(/\t/g, " ").trim()).filter(Boolean);
    return lines.length ? lines : [""];
  }

  function commentElement(doc, id, lines, sign) {
    const node = wEl(doc, "comment", { id, author: sign.author, date: sign.date, initials: sign.initials });
    lines.forEach((line, i) => {
      const p = node.appendChild(wEl(doc, "p"));
      if (i === 0) p.appendChild(wEl(doc, "r")).appendChild(wEl(doc, "annotationRef"));
      const t = p.appendChild(wEl(doc, "r")).appendChild(wEl(doc, "t"));
      t.textContent = line;
      keepSpaces(t);
    });
    return node;
  }

  // An empty <w:comments> with the namespace declarations of the document itself (as Word writes it).
  function newCommentsDoc(mainDoc) {
    const root = mainDoc.documentElement;
    const doc = document.implementation.createDocument(root.namespaceURI, `${root.prefix}:comments`, null);
    for (const attr of Array.from(root.attributes)) {
      const isIgnorable = attr.namespaceURI === MC_NS && attr.localName === "Ignorable";
      if (attr.namespaceURI === XMLNS_NS || isIgnorable) doc.documentElement.setAttributeNS(attr.namespaceURI, attr.name, attr.value);
    }
    return doc;
  }

  function commentsRelationship(relsDoc) {
    return Array.from(relsDoc.documentElement.children)
      .find((rel) => /\/relationships\/comments$/.test(rel.getAttribute("Type") || "")
        && rel.getAttribute("TargetMode") !== "External") || null;
  }

  function addRelationship(relsDoc, mainDoc) {
    const root = relsDoc.documentElement;
    const used = new Set(Array.from(root.children).map((rel) => rel.getAttribute("Id")));
    let n = used.size + 1;
    while (used.has(`rId${n}`)) n += 1;
    const rel = relsDoc.createElementNS(root.namespaceURI, "Relationship");
    rel.setAttribute("Id", `rId${n}`);
    rel.setAttribute("Type", mainDoc.documentElement.namespaceURI.includes(STRICT_HOST) ? COMMENTS_REL_STRICT : COMMENTS_REL);
    rel.setAttribute("Target", NEW_COMMENTS_TARGET);
    root.appendChild(rel);
  }

  function addContentType(typesDoc, path) {
    const root = typesDoc.documentElement;
    const partName = `/${path}`;
    if (Array.from(root.children).some((el) => el.getAttribute("PartName") === partName)) return;
    const override = typesDoc.createElementNS(root.namespaceURI, "Override");
    override.setAttribute("PartName", partName);
    override.setAttribute("ContentType", COMMENTS_CONTENT_TYPE);
    root.appendChild(override);
  }

  async function readPart(zip, path) {
    const part = zip.file(path);
    if (!part) throw new Error(`${DAMAGED} (${path} is missing).`);
    return parseXml(await part.async("string"), path);
  }

  function writePart(zip, path, doc) {
    zip.file(path, serialise(doc), { createFolders: false });
  }

  // Package paths that go with the main document part: "word/document.xml" → folder "word/" and
  // rels "word/_rels/document.xml.rels" (Word for the web names the part word/document2.xml).
  function partPaths(report) {
    const document = report._docPath || DOCUMENT_PATH;
    const cut = document.lastIndexOf("/") + 1;
    const folder = document.slice(0, cut);
    return { document, folder, rels: `${folder}_rels/${document.slice(cut)}.rels` };
  }

  // The uploaded file itself names its comments part, so the name is checked before anything is written there:
  // it must be a plain .xml part beside the document and, when it exists, really hold comments.
  async function existingComments(zip, path, paths) {
    const beside = path.startsWith(paths.folder) && PLAIN_PART_NAME.test(path.slice(paths.folder.length));
    if (!beside) throw new Error(`${DAMAGED} (${paths.rels}).`);
    if (!zip.file(path)) return null;
    const doc = await readPart(zip, path);
    if (doc.documentElement.localName !== "comments") throw new Error(`${DAMAGED} (${path}).`);
    return doc;
  }

  // → { path, doc } of the comments part: the document's own one, or a new one registered in the package.
  async function openComments(zip, mainDoc, paths) {
    const relsDoc = await readPart(zip, paths.rels);
    const rel = commentsRelationship(relsDoc);
    const target = rel ? rel.getAttribute("Target") || "" : NEW_COMMENTS_TARGET;
    const path = target.startsWith("/") ? target.slice(1) : `${paths.folder}${target}`;
    const existing = await existingComments(zip, path, paths);
    if (rel && existing) return { path, doc: existing };
    if (!rel) {
      addRelationship(relsDoc, mainDoc);
      writePart(zip, paths.rels, relsDoc);
    }
    const typesDoc = await readPart(zip, TYPES_PATH);
    addContentType(typesDoc, path);
    writePart(zip, TYPES_PATH, typesDoc);
    return { path, doc: newCommentsDoc(mainDoc) };
  }

  // Ids continue after every comment id already used in the comments part or the body.
  function nextCommentId(commentsDoc, mainDoc) {
    const marks = ["commentRangeStart", "commentRangeEnd", "commentReference"].flatMap((name) => wDescendants(mainDoc, name));
    const ids = [...wDescendants(commentsDoc, "comment"), ...marks].map((el) => Number(wId(el))).filter(Number.isInteger);
    return ids.reduce((max, id) => Math.max(max, id), -1) + 1;
  }

  /* ---------- entry point ---------- */

  function requireReady(report) {
    if (!window.JSZip || !window.SAParser) throw new Error(NOT_LOADED);
    if (!report || !report._zip || !report._doc || !report._nodes || !report._answerCells) throw new Error(NO_DOCUMENT);
  }

  // DEFLATE lets JSZip pass on entries that are already deflated (the pictures) without unpacking them.
  async function copyZip(zip) {
    return window.JSZip.loadAsync(await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" }));
  }

  function toBlob(zip) {
    return zip.generateAsync({ type: "blob", mimeType: DOCX_MIME, compression: "DEFLATE" });
  }

  // → [{ id, p, quote, offset, lines }] in comment order; p is the paragraph in the working copy `doc`.
  function planAnchors(report, comments, doc, firstId) {
    const originals = wDescendants(report._doc, "p");
    const copies = wDescendants(doc, "p");
    const copyOf = new Map(originals.map((p, i) => [p, copies[i]]));
    return comments.map((comment, i) => {
      const place = placeOf(report, comment, originals[0]);
      const p = copyOf.get(place.p);
      if (!p) throw new Error(NO_DOCUMENT);
      return { id: String(firstId + i), p, quote: place.quote, offset: place.offset, lines: commentLines(comment, place.prefix) };
    });
  }

  /**
   * @param {object} report    a Report from SAParser.parse (with its hidden _zip, _doc, _nodes, _answerCells)
   * @param {Array} comments   Comment objects; dismissed ones are left out. An optional numeric `offset` says where
   *                           in the block text the quote was selected (see locate)
   * @param {{author?: string, initials?: string, date?: Date|string}} [options]
   * @returns {Promise<Blob>}  the uploaded .docx plus one Word comment per open comment
   */
  async function build(report, comments, options = {}) {
    requireReady(report);
    const open = (comments || []).filter((c) => c && c.status !== "dismissed");
    const zip = await copyZip(report._zip);
    if (!open.length) return toBlob(zip);

    const doc = report._doc.cloneNode(true);
    const paths = partPaths(report);
    const store = await openComments(zip, doc, paths);
    const sign = signature(options || {});
    const anchors = planAnchors(report, open, doc, nextCommentId(store.doc, doc));
    new Set(anchors.map((a) => a.p)).forEach((p) => annotateParagraph(p, anchors.filter((a) => a.p === p)));
    anchors.forEach((a) => store.doc.documentElement.appendChild(commentElement(store.doc, a.id, a.lines, sign)));
    writePart(zip, paths.document, doc);
    writePart(zip, store.path, store.doc);
    return toBlob(zip);
  }

  window.SAAnnotate = { build };
})();
