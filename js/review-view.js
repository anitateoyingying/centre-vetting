"use strict";

// Review view: strand -> band -> question, the centre's answer with highlighted passages,
// and editable comment cards beside it.
(function () {
  const SA = window.SAApp;
  const { el } = SA;
  const FILTERS = ["all", "relevance", "evidence", "clarity", "language", "missing"];
  const SPECIALIST_CATEGORIES = ["relevance", "evidence", "clarity", "language"];
  const NEW_COMMENT_CATEGORY = "evidence";
  const rubricById = new Map((window.SA_RUBRIC || []).map((entry) => [entry.id, entry]));
  const card = document.getElementById("review-card");
  let pendingSelection = null; // {sectionId, q, blockKey, quote, offset} while text in one answer block is selected
  const openedSuggestions = new Set(); // ids of comments whose empty "Suggested" box the specialist opened

  // ===== filters and counts =====
  function matchesFilters(comment) {
    const { category, openOnly } = SA.state.filters;
    return (category === "all" || comment.category === category) && (!openOnly || comment.status === "open");
  }

  function openCount(strandKey) {
    const ids = new Set(SA.sectionsOf(strandKey).map((s) => s.id));
    const { category } = SA.state.filters;
    return SA.state.comments.filter((c) => c.status === "open" && ids.has(c.sectionId)
      && (category === "all" || c.category === category)).length;
  }

  function pressButton(cls, fid, pressed, onClick) {
    const btn = el("button", cls);
    btn.type = "button";
    btn.dataset.fid = fid;
    btn.setAttribute("aria-pressed", String(pressed));
    btn.addEventListener("click", onClick);
    return btn;
  }

  function strandTabs() {
    const box = el("div", "strand-tabs");
    box.setAttribute("role", "group");
    box.setAttribute("aria-label", "Strand to review");
    for (const strand of SA.STRANDS) {
      const count = openCount(strand.key);
      const btn = pressButton("tab-pill", `tab-${strand.key}`, strand.key === SA.state.strandKey, () => {
        SA.state.strandKey = strand.key;
        SA.renderReview({ enter: true });
        card.querySelector(`[data-fid="tab-${CSS.escape(strand.key)}"]`).focus();
      });
      btn.dataset.strand = strand.key;
      btn.title = `${strand.itemTitle}. ${strand.strandTitle}`;
      btn.append(strand.key, el("span", "tab-count", String(count)), el("span", "sr-only", " open comments"));
      box.append(btn);
    }
    return box;
  }

  function filterBar() {
    const { filters } = SA.state;
    const bar = el("div", "filter-bar");
    bar.setAttribute("role", "group");
    bar.setAttribute("aria-label", "Filter comments");
    bar.append(el("span", "filter-label", "Show"));
    for (const key of FILTERS) {
      const btn = pressButton(`filter-chip chip cat-${key}`, `filter-${key}`, filters.category === key, () => {
        SA.state.filters = { ...filters, category: key };
        SA.renderReview();
        card.querySelector(`[data-fid="filter-${key}"]`).focus();
      });
      btn.dataset.category = key;
      if (key === "all") btn.append("All");
      else btn.append(SA.icon(SA.CATEGORY[key].icon), SA.CATEGORY[key].label);
      bar.append(btn);
    }
    const openBtn = pressButton("filter-chip chip", "filter-open", filters.openOnly, () => {
      SA.state.filters = { ...filters, openOnly: !filters.openOnly };
      SA.renderReview();
      card.querySelector('[data-fid="filter-open"]').focus();
    });
    openBtn.append(el("span", "tick", "✓ "), "Open only");
    bar.append(el("span", "filter-gap"), openBtn);
    return bar;
  }

  // ===== highlights =====
  // Wraps the characters [start, end) of a block in <mark> elements, one per text node touched,
  // so several comments can overlap (marks nest) without changing the block's text.
  function wrapRange(blockEl, start, end, cls, cid) {
    const walker = document.createTreeWalker(blockEl, NodeFilter.SHOW_TEXT);
    const pieces = [];
    let pos = 0;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const from = Math.max(start, pos), to = Math.min(end, pos + node.data.length);
      if (from < to) pieces.push({ node, from: from - pos, to: to - pos });
      pos += node.data.length;
    }
    for (const piece of pieces) {
      const range = document.createRange();
      range.setStart(piece.node, piece.from);
      range.setEnd(piece.node, piece.to);
      const mark = el("mark", cls);
      mark.dataset.cid = cid;
      mark.tabIndex = 0;
      mark.title = "Show the comment";
      range.surroundContents(mark);
    }
  }

  // Where a comment's quote sits in its block text, or -1. A comment made on a selection carries the offset of
  // that selection, so a phrase that occurs twice is marked where it was selected; an offset that does not hold
  // the quote is ignored, and comments without one (AI, checks) take the first occurrence.
  function quoteStart(comment, text) {
    if (!comment.quote) return -1;
    const selected = Number.isInteger(comment.offset) && comment.offset >= 0 && text.startsWith(comment.quote, comment.offset);
    return selected ? comment.offset : text.indexOf(comment.quote);
  }

  function highlightSpan(comment, text) {
    const at = quoteStart(comment, text);
    return at >= 0
      ? { comment, start: at, end: at + comment.quote.length, whole: false }
      : { comment, start: 0, end: text.length, whole: true };
  }

  function applyHighlights(blockEls, question, comments) {
    for (const block of question.blocks) {
      const spans = comments.filter((c) => c.blockKey === block.key)
        .map((c) => highlightSpan(c, block.text))
        .sort((a, b) => (b.end - b.start) - (a.end - a.start)); // longest first, so shorter ones nest inside
      for (const span of spans) {
        const cls = `hl${span.whole ? " whole" : ""}${span.comment.status === "dismissed" ? " dismissed" : ""}`;
        wrapRange(blockEls.get(block.key), span.start, span.end, cls, span.comment.id);
      }
      blockEls.get(block.key).normalize(); // drop the empty text nodes that splitting leaves behind
    }
  }

  function setActive(cid) {
    for (const node of card.querySelectorAll(".is-active")) node.classList.remove("is-active");
    for (const node of card.querySelectorAll(`[data-cid="${CSS.escape(cid)}"]`)) node.classList.add("is-active");
  }

  function focusComment(cid, intoText) {
    const cmt = card.querySelector(`.cmt[data-cid="${CSS.escape(cid)}"]`);
    if (!cmt) return;
    setActive(cid);
    cmt.scrollIntoView({ block: "nearest" });
    (intoText ? cmt.querySelector("textarea") : cmt).focus({ preventScroll: true });
  }

  function focusHighlight(cid) {
    const mark = card.querySelector(`mark[data-cid="${CSS.escape(cid)}"]`);
    setActive(cid);
    if (!mark) return;
    mark.scrollIntoView({ block: "center" });
    mark.focus({ preventScroll: true });
  }

  // ===== comment cards =====
  function autoGrow(textarea) {
    if (!textarea.scrollHeight) return; // not laid out (app hidden): sized on the next render
    textarea.style.height = "auto";
    textarea.style.height = `${textarea.scrollHeight + 4}px`;
  }

  function textField(comment, field, label, placeholder) {
    const id = `${field}-${comment.id}`;
    const wrap = el("div", "cmt-field");
    const caption = el("label", null, label);
    caption.htmlFor = id;
    const input = el("textarea");
    input.id = id;
    input.dataset.fid = id;
    input.dataset.field = field;
    input.rows = 1;
    input.placeholder = placeholder;
    input.value = comment[field];
    input.addEventListener("input", () => {
      SA.actions.patch(comment.id, { [field]: input.value }); // autosave; no re-render, so typing is never interrupted
      autoGrow(input);
    });
    wrap.append(caption, input);
    return wrap;
  }

  // An empty suggestion is folded away behind a small button, so cards stay short.
  function suggestionField(comment) {
    const wrap = textField(comment, "suggestion", "Suggested", "What to add or change");
    if (comment.suggestion || openedSuggestions.has(comment.id)) return wrap; // an opened box stays open across re-renders
    const reveal = el("button", "link-btn", "Add a suggestion");
    reveal.type = "button";
    reveal.dataset.fid = `suggest-${comment.id}`;
    reveal.addEventListener("click", () => {
      openedSuggestions.add(comment.id);
      wrap.classList.remove("is-folded");
      reveal.remove();
      wrap.querySelector("textarea").focus();
    });
    wrap.classList.add("is-folded");
    wrap.append(reveal);
    return wrap;
  }

  function categoryControl(comment) {
    if (comment.source !== "specialist") return SA.categoryChip(comment.category);
    const select = el("select");
    select.dataset.fid = `category-${comment.id}`;
    select.setAttribute("aria-label", "Comment category");
    for (const key of SPECIALIST_CATEGORIES) {
      const option = el("option", null, SA.CATEGORY[key].label);
      option.value = key;
      select.append(option);
    }
    select.value = comment.category;
    select.addEventListener("change", () => { SA.actions.patch(comment.id, { category: select.value }); SA.refresh(); });
    return select;
  }

  function cardButton(label, fid, onClick) {
    const btn = el("button", "mini-btn ghost-btn", label);
    btn.type = "button";
    btn.dataset.fid = fid;
    btn.addEventListener("click", onClick);
    return btn;
  }

  function commentCard(comment, isNew) {
    const dismissed = comment.status === "dismissed";
    const box = el("article", `cmt${dismissed ? " dismissed" : ""}${isNew ? " enter" : ""}`);
    box.dataset.cid = comment.id;
    box.dataset.source = comment.source;
    box.dataset.category = comment.category;
    box.tabIndex = -1;
    box.setAttribute("aria-label", `${SA.CATEGORY[comment.category].label} comment on question ${comment.q}${dismissed ? ", dismissed" : ""}`);

    const head = el("div", "cmt-head");
    head.append(categoryControl(comment), el("span", "chip source", SA.SOURCE[comment.source]), el("span", "spacer"));
    head.append(cardButton(dismissed ? "Restore" : "Dismiss", `toggle-${comment.id}`, () => {
      SA.actions.patch(comment.id, { status: dismissed ? "open" : "dismissed" });
      SA.refresh();
    }));
    if (comment.source === "specialist") {
      head.append(cardButton("Delete", `delete-${comment.id}`, () => { SA.actions.remove(comment.id); SA.refresh(); }));
    }
    box.append(head);

    if (comment.quote) {
      const quote = el("button", "cmt-quote", `“${comment.quote}”`);
      quote.type = "button";
      quote.title = "Show the highlighted passage";
      quote.addEventListener("click", () => focusHighlight(comment.id));
      box.append(quote);
    }
    box.append(textField(comment, "comment", "Comment", "Write your comment for the centre"), suggestionField(comment));
    box.addEventListener("focusin", () => setActive(comment.id));
    return box;
  }

  function addComment(fields) {
    if (!["all", NEW_COMMENT_CATEGORY].includes(SA.state.filters.category)) {
      SA.state.filters = { ...SA.state.filters, category: "all" }; // keep the new comment in view
    }
    const comment = SA.actions.add({
      quote: "", category: NEW_COMMENT_CATEGORY, comment: "", suggestion: "", source: "specialist", status: "open", ...fields,
    });
    SA.refresh({ focusComment: comment.id });
  }

  // ===== questions and bands =====
  function answerBox(section, question, comments) {
    const box = el("div", "answer");
    if (!question.blocks.length) {
      box.classList.add("is-blank");
      box.textContent = question.required ? "No response." : "No additional information given.";
      return box;
    }
    const blockEls = new Map();
    for (const block of question.blocks) {
      const p = el("p", `blk kind-${block.kind}`, block.text);
      p.dataset.key = block.key;
      p.dataset.section = section.id;
      p.dataset.q = String(question.n);
      blockEls.set(block.key, p);
      box.append(p);
    }
    applyHighlights(blockEls, question, comments);
    return box;
  }

  function answerTags(question) {
    const notes = [question.hasTable && "Includes a table", question.hasImage && "Includes pictures (not shown here)"].filter(Boolean);
    if (!notes.length) return null;
    const row = el("div", "answer-tags");
    for (const note of notes) row.append(el("span", "chip source", note));
    return row;
  }

  // The verdict on one answer goes into the vetting summary like the band's, so the specialist can change or clear it.
  function answerVerdictControl(section, question, answer) {
    const select = el("select");
    select.dataset.fid = `answer-verdict-${section.id}-q${question.n}`;
    select.setAttribute("aria-label", `Verdict for question ${question.n}: change or clear it`);
    const choices = [...Object.keys(SA.ANSWER_VERDICT).map((key) => [key, SA.ANSWER_VERDICT[key].label]), ["", "No verdict"]];
    for (const [value, label] of choices) {
      const option = el("option", null, label);
      option.value = value;
      select.append(option);
    }
    select.value = answer.verdict || "";
    select.addEventListener("change", () => {
      SA.actions.setAnswerVerdict(section.id, question.n, select.value || null);
      SA.refresh();
    });
    return select;
  }

  // The AI's verdict on this one answer and its note ("Meets the indicator. ..." where no comment is needed), or
  // the verdict the specialist put in its place (no "AI:" on the chip, no AI note; none at all when she cleared it).
  function answerVerdict(section, question) {
    const answer = SA.answerResult(SA.state.results, section.id, question.n);
    if (!answer) return null;
    const row = el("div", `answer-verdict is-${answer.verdict || "cleared"}`);
    if (answer.verdict) row.append(SA.answerChip(answer.verdict, answer.edited));
    const note = answer.edited ? (answer.verdict ? "Your verdict." : "Verdict cleared: nothing is printed for this answer.") : answer.note;
    row.append(el("span", "answer-note", note), answerVerdictControl(section, question, answer));
    return row;
  }

  // Order of first appearance in the answer, so the cards read top to bottom like the text.
  function inAnswerOrder(question, comments) {
    const blockIndex = new Map(question.blocks.map((b, i) => [b.key, i]));
    const position = (c) => {
      const i = blockIndex.has(c.blockKey) ? blockIndex.get(c.blockKey) : -1;
      const at = i >= 0 ? quoteStart(c, question.blocks[i].text) : -1;
      return i * 100000 + Math.max(at, 0);
    };
    return [...comments].sort((a, b) => position(a) - position(b));
  }

  function questionBlock(section, question, opts) {
    const rubricQ = ((rubricById.get(section.id) || {}).questions || []).find((q) => q.n === question.n) || {};
    const comments = inAnswerOrder(question, SA.state.comments
      .filter((c) => c.sectionId === section.id && c.q === question.n && matchesFilters(c)));
    const wrap = el("div", "qa");
    wrap.dataset.q = String(question.n);

    const main = el("div", "qa-main");
    main.append(el("p", "q-text", `${question.n}. ${rubricQ.text || question.text}`));
    if (rubricQ.hint) main.append(el("p", "q-hint", rubricQ.hint));
    main.append(answerBox(section, question, comments));
    const tags = answerTags(question);
    if (tags) main.append(tags);
    const verdict = answerVerdict(section, question);
    if (verdict) main.append(verdict);

    const side = el("div", "qa-comments");
    for (const comment of comments) side.append(commentCard(comment, comment.id === opts.focusComment));
    const add = cardButton("Add a comment on this question", `add-${section.id}-q${question.n}`, () => addComment({
      sectionId: section.id, q: question.n, blockKey: question.blocks.length ? question.blocks[0].key : "",
    }));
    add.classList.add("add-cmt");
    side.append(add);
    wrap.append(main, side);
    return wrap;
  }

  function standardDetails(entry) {
    const details = el("details");
    details.append(el("summary", null, "Standard and indicators"), el("p", null, entry.standard));
    const list = el("ul");
    for (const indicator of entry.indicators) list.append(el("li", null, indicator));
    details.append(list);
    return details;
  }

  // The AI's verdict and summary go into the vetting summary, so the specialist can correct or clear them.
  function verdictControl(section, result) {
    const select = el("select");
    select.dataset.fid = `verdict-${section.id}`;
    select.setAttribute("aria-label", `AI verdict for Band ${section.band}: change or clear it`);
    const choices = [...Object.keys(SA.VERDICT).map((key) => [key, SA.VERDICT[key].label]), ["", "No verdict"]];
    for (const [value, label] of choices) {
      const option = el("option", null, label);
      option.value = value;
      select.append(option);
    }
    select.value = result.verdict || "";
    select.addEventListener("change", () => {
      SA.actions.setResult(section.id, { verdict: select.value || null });
      SA.refresh();
    });
    return select;
  }

  function summaryField(section, result) {
    const id = `summary-${section.id}`;
    const box = el("div", "band-summary");
    const caption = el("label", null, "AI summary ");
    caption.htmlFor = id;
    caption.append(el("small", null, "(edit or clear it; it goes into the vetting summary)"));
    const input = el("textarea", null, result.summary);
    input.id = id;
    input.dataset.fid = id;
    input.rows = 1;
    input.placeholder = "No summary";
    input.addEventListener("input", () => {
      SA.actions.setResult(section.id, { summary: input.value }); // no re-render, so typing is never interrupted
      autoGrow(input);
    });
    box.append(caption, input);
    return box;
  }

  function bandBlock(section, opts) {
    const box = el("section", `band${opts.enter ? " enter" : ""}`);
    box.id = `band-${section.id}`;
    box.dataset.section = section.id;
    const result = SA.state.results[section.id];
    const head = el("div", "band-head");
    const title = el("h3", null, `Band ${section.band}`);
    title.tabIndex = -1;
    head.append(title, SA.statusChip(section.status));
    if (result && result.verdict) head.append(SA.verdictChip(result.verdict));
    if (result && section.found) head.append(verdictControl(section, result));
    box.append(head);
    if (!section.found) {
      box.append(el("p", "note", "The table for this band was not found in the document, so it could not be checked."));
      return box;
    }
    if (result) box.append(summaryField(section, result));
    const entry = rubricById.get(section.id);
    if (entry) box.append(standardDetails(entry));
    for (const question of section.questions) box.append(questionBlock(section, question, opts));
    return box;
  }

  function laterBandsNote(strand) {
    const filled = SA.sectionsOf(strand.key).filter((s) => s.band > 3)
      .map((s) => `Band ${s.band} ${s.status === "complete" || s.status === "partial" ? "filled" : "not filled"}`);
    return el("p", "note band-later", `${filled.join(" · ")}. Bands 4 and 5 are not vetted.`);
  }

  function strandHeading(strand) {
    const heading = el("h3", "strand-title", `${strand.key} ${strand.strandTitle.replace(/^Strand [A-Z]:\s*/, "")}`);
    heading.append(el("small", null, strand.itemTitle));
    return heading;
  }

  // ===== public =====
  /** @param {{enter?: boolean, focusComment?: string}} opts */
  SA.renderReview = function renderReview(opts = {}) {
    const report = SA.state.report;
    card.classList.toggle("hidden", !report);
    hideSelectionButton();
    if (!report) return;
    const strand = SA.STRANDS.find((s) => s.key === SA.state.strandKey) || SA.STRANDS[0];
    const bands = SA.sectionsOf(strand.key).filter((s) => s.inScope).map((s) => bandBlock(s, opts));
    card.replaceChildren(
      el("h2", null, "Review"),
      el("p", "note", "Pick a strand. To comment on words in an answer, select them within one paragraph, then click Comment on selection or press Enter. Click a highlight to see its comment. Edits are kept as you type."),
      strandTabs(), filterBar(), strandHeading(strand), ...bands, laterBandsNote(strand),
    );
    card.querySelectorAll("textarea").forEach(autoGrow);
    if (opts.focusComment) focusComment(opts.focusComment, true);
  };

  SA.renderReviewTabs = function renderReviewTabs() {
    const old = card.querySelector(".strand-tabs");
    if (old) old.replaceWith(strandTabs());
  };

  /** Shows a strand in the review and moves to one of its bands. */
  SA.openInReview = function openInReview(strandKey, sectionId) {
    SA.state.strandKey = strandKey;
    SA.renderReview({ enter: true });
    const band = document.getElementById(`band-${sectionId}`);
    if (!band) return;
    band.scrollIntoView({ block: "start" });
    band.querySelector("h3").focus({ preventScroll: true });
  };

  // ===== highlight <-> comment linking =====
  function onMark(event) {
    const mark = event.target.closest ? event.target.closest("mark.hl") : null;
    if (!mark || (event.type === "click" && !window.getSelection().isCollapsed)) return;
    if (event.type === "keydown" && event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    focusComment(mark.dataset.cid, false);
  }
  card.addEventListener("click", onMark);
  card.addEventListener("keydown", onMark);

  // ===== comment on selection =====
  const selectionButton = el("button", "sel-btn hidden", "Comment on selection");
  selectionButton.type = "button";
  selectionButton.id = "comment-on-selection";
  document.body.append(selectionButton);

  const blockOf = (node) => {
    const element = node && node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
    return element && element.closest ? element.closest(".blk") : null;
  };

  // The selection must sit inside one answer block (a trailing paragraph break is ignored).
  function readSelection() {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || !selection.rangeCount) return null;
    const range = selection.getRangeAt(0).cloneRange();
    const block = blockOf(range.startContainer);
    if (!block || !card.contains(block)) return null;
    const selectedText = range.toString();
    if (blockOf(range.endContainer) !== block) range.setEnd(block, block.childNodes.length);
    if (range.toString().trim() !== selectedText.trim() || !selectedText.trim()) return null;
    const before = document.createRange();
    before.selectNodeContents(block);
    before.setEnd(range.startContainer, range.startOffset);
    const raw = range.toString();
    const start = before.toString().length + (raw.length - raw.trimStart().length);
    return {
      sectionId: block.dataset.section, q: Number(block.dataset.q), blockKey: block.dataset.key,
      quote: block.textContent.slice(start, start + raw.trim().length), offset: start, rect: range.getBoundingClientRect(),
    };
  }

  function hideSelectionButton() {
    pendingSelection = null;
    selectionButton.classList.add("hidden");
  }

  function onSelectionChange() {
    const target = readSelection();
    if (!target) return hideSelectionButton();
    pendingSelection = target;
    selectionButton.classList.remove("hidden");
    const maxLeft = document.documentElement.clientWidth - selectionButton.offsetWidth - 8;
    selectionButton.style.top = `${window.scrollY + target.rect.bottom + 8}px`;
    selectionButton.style.left = `${Math.max(8, Math.min(window.scrollX + target.rect.left, maxLeft))}px`;
  }
  document.addEventListener("selectionchange", onSelectionChange);

  selectionButton.addEventListener("mousedown", (e) => e.preventDefault()); // keep the selection until the click
  function commentOnSelection() {
    if (!pendingSelection) return;
    const { sectionId, q, blockKey, quote, offset } = pendingSelection;
    window.getSelection().removeAllRanges();
    addComment({ sectionId, q, blockKey, quote, offset });
  }
  selectionButton.addEventListener("click", commentOnSelection);

  // Keyboard path: the button floats at the end of the page, out of reach of Tab, so Enter makes the comment
  // while words are selected (unless a control that uses Enter itself has the focus).
  document.addEventListener("keydown", (event) => {
    if (!pendingSelection || event.key !== "Enter" || event.ctrlKey || event.altKey || event.metaKey) return;
    const target = event.target;
    if (target && target.closest && target.closest("input, textarea, select, button, a, mark, summary")) return;
    event.preventDefault();
    commentOnSelection();
  });

  // Comment boxes are sized to their text; a new width (window resized, tablet turned) needs a new height.
  window.addEventListener("resize", () => card.querySelectorAll("textarea").forEach(autoGrow));
})();
