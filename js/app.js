"use strict";

// Centre Self-Appraisal Vetting: state, password gate, upload, AI vetting run and exports.
(function () {
  const SA = window.SAApp;
  const $ = (sel) => document.querySelector(sel);

  // ===== config =====
  const API_URL = "https://hrbhwnscjeokaovoivmn.supabase.co/functions/v1/centre-vetting";
  const SESSION_KEY = "vetting_password";
  const DEFAULT_AUTHOR = "Programme Specialist";
  const MAX_FILE_BYTES = 25 * 1024 * 1024;
  const VERIFY_TIMEOUT_MS = 20000;
  const VET_TIMEOUT_MS = 145000; // the server itself gives up at 135 s
  const RETRY_DELAY_MS = 1500;
  const LIMITS = { requestChars: 60000, blockChars: 4000, blocksPerQuestion: 60 }; // server input limits
  const AI_CATEGORIES = ["relevance", "evidence", "clarity", "language"];
  const VERDICTS = ["meets", "partly", "not_yet"];
  const NOT_VETTED = "Not vetted: the AI's reply did not cover this answer. Vet this strand again, or vet this answer yourself.";
  const ERROR_SHOW_MS = 10000;
  const FINISHED = ["done", "skipped"];
  const SENT_KINDS = ["cell", "li"]; // the AI is told which paragraphs are table cells or bullets
  const DROP_TITLE = "Drop the self-appraisal report (.docx) here or click to browse";
  const DROP_TITLE_LOADED = "Drop another report (.docx) here or click to browse";

  // ===== state =====
  // comments: Comment[] (see CONTRACT section 3); results: sectionId -> {verdict, summary, answers: [{q, verdict, note}]};
  // vet: strandKey -> {status: "waiting"|"running"|"done"|"failed"|"skipped", error, trimmed, light}
  function freshState() {
    return {
      report: null, comments: [], results: {}, vet: {}, progress: null, running: false, dirty: false,
      strandKey: SA.STRANDS.length ? SA.STRANDS[0].key : "", filters: { category: "all", openOnly: false },
    };
  }
  const state = SA.state = { ...freshState(), author: DEFAULT_AUTHOR, seq: 0 };

  const newComment = (fields) => ({ id: `c${++state.seq}`, ...fields });
  SA.sectionsOf = (strandKey) => state.report.sections.filter((s) => SA.strandKey(s) === strandKey);
  SA.vetStatus = (strandKey) => (state.vet[strandKey] || {}).status || "idle";

  SA.actions = {
    add(fields) {
      const comment = newComment(fields);
      state.comments = [...state.comments, comment];
      state.dirty = true;
      return comment;
    },
    patch(id, changes) {
      state.comments = state.comments.map((c) => (c.id === id ? { ...c, ...changes } : c));
      state.dirty = true;
    },
    remove(id) {
      state.comments = state.comments.filter((c) => c.id !== id);
      state.dirty = true;
    },
    /** The specialist's correction of a band's AI verdict or summary. */
    setResult(sectionId, changes) {
      state.results = { ...state.results, [sectionId]: { ...state.results[sectionId], ...changes } };
      state.dirty = true;
    },
    /**
     * The specialist's own verdict on one answer, in place of the AI's (null = no verdict). The AI's note belonged
     * to the AI's verdict, so it is dropped; `edited` marks the entry as the specialist's from then on.
     */
    setAnswerVerdict(sectionId, q, verdict) {
      const result = state.results[sectionId];
      if (!result || !Array.isArray(result.answers)) return;
      const answers = result.answers.map((answer) => (answer.q === q ? { q, verdict, note: "", edited: true } : answer));
      this.setResult(sectionId, { answers });
    },
  };

  // ===== rendering =====
  // Scroll targets and focused controls stop below the sticky top bar, whatever height it wraps to.
  const topbar = $(".topbar");
  const TOPBAR_GAP_PX = 26; // the bar's own offset from the top of the window, plus a little air
  if (topbar && window.ResizeObserver) {
    new ResizeObserver(() => {
      document.documentElement.style.scrollPaddingTop = `${Math.ceil(topbar.getBoundingClientRect().height) + TOPBAR_GAP_PX}px`;
    }).observe(topbar);
  }

  const byFid = (fid) => (fid ? document.querySelector(`[data-fid="${CSS.escape(fid)}"]`) : null);
  const focusIsLost = () => !document.activeElement || document.activeElement === document.body;

  // "Add a comment" button of the question a control belongs to: where focus goes when the control itself is gone.
  function questionFid(node) {
    const qa = node && node.closest ? node.closest(".qa") : null;
    const band = qa ? qa.closest(".band") : null;
    return band ? `add-${band.dataset.section}-q${qa.dataset.q}` : "";
  }

  // Rebuilds the views; the focused control (matched by data-fid) keeps focus and caret. When that control is no
  // longer there (a deleted comment, a dismissed one under "Open only"), focus moves to its question's Add button
  // instead of dropping to the top of the page.
  SA.refresh = function refresh(opts = {}) {
    const active = document.activeElement;
    const fid = active && active.dataset ? active.dataset.fid : "";
    const caret = fid && "selectionStart" in active ? [active.selectionStart, active.selectionEnd] : null;
    const fallback = questionFid(active);
    SA.renderReport(opts);
    if (opts.tabsOnly) SA.renderReviewTabs();
    else SA.renderReview(opts);
    $("#export-card").classList.toggle("hidden", !state.report);
    if (opts.focusComment) return;
    const again = byFid(fid);
    if (again) {
      again.focus({ preventScroll: true });
      if (caret && again.setSelectionRange) again.setSelectionRange(caret[0], caret[1]);
    }
    const next = focusIsLost() ? byFid(fallback) : null;
    if (next) next.focus({ preventScroll: true });
  };

  function globalError(msg) {
    const div = SA.el("div", "error-banner", msg);
    $("#global-errors").appendChild(div);
    setTimeout(() => div.remove(), ERROR_SHOW_MS);
  }

  // Bursts in a layer fixed to the window, just under the top bar, so it is seen wherever the page is scrolled to.
  function confettiBurst() {
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const container = $("#confetti-layer");
    const top = Math.max(0, Math.ceil(topbar.getBoundingClientRect().bottom)) + 10;
    const colors = ["--confetti-1", "--confetti-2", "--confetti-3", "--confetti-4"];
    for (let i = 0; i < 18; i++) {
      const piece = SA.el("span", "confetti-burst");
      piece.style.background = `var(${colors[i % colors.length]})`;
      piece.style.left = `${8 + Math.random() * 84}%`;
      piece.style.top = `${top}px`;
      piece.style.animationDelay = `${Math.random() * 0.25}s`;
      container.appendChild(piece);
      setTimeout(() => piece.remove(), 1600);
    }
  }

  // ===== server =====
  async function postJson(body, timeoutMs) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(API_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      const data = await res.json().catch(() => ({}));
      return { status: res.status, data: data && typeof data === "object" ? data : {} };
    } catch (err) {
      throw new Error(err.name === "AbortError"
        ? "The server took too long to respond. Please try again."
        : "Could not reach the server. Check your connection and try again.");
    } finally {
      clearTimeout(timer);
    }
  }

  SA.api = (body) => postJson({ password: getPassword(), ...body }, VERIFY_TIMEOUT_MS);

  // ===== password gate (own session key; the master password also unlocks the other tools) =====
  const gate = $("#gate"), app = $("#app");
  const getPassword = () => sessionStorage.getItem(SESSION_KEY) || "";

  async function verifyPassword(pw) {
    const { status, data } = await postJson({ password: pw, action: "verify" }, VERIFY_TIMEOUT_MS);
    if (status === 401) return false;
    if (status !== 200) throw new Error("The vetting service is not available right now. Please try again later.");
    if (data.scope) sessionStorage.setItem("portal_scope", data.scope === "all" ? "all" : "single");
    applyNavScope();
    return true;
  }

  function applyNavScope() {
    const isAll = sessionStorage.getItem("portal_scope") === "all";
    document.querySelectorAll('[data-portal="restricted"]').forEach((link) => link.classList.toggle("hidden", !isAll));
  }

  function showGate(msg) {
    sessionStorage.removeItem(SESSION_KEY);
    gate.classList.remove("hidden");
    app.classList.add("hidden");
    const err = $("#gate-error");
    err.textContent = msg || "";
    err.classList.toggle("hidden", !msg);
    $("#gate-input").focus();
  }

  function showApp() {
    gate.classList.add("hidden");
    app.classList.remove("hidden");
    if (state.report) SA.refresh(); // text boxes are sized while visible
    SA.aiPanel.load();
  }

  $("#gate-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = $("#gate-btn"), input = $("#gate-input");
    btn.disabled = true;
    btn.textContent = "Checking…";
    try {
      if (await verifyPassword(input.value)) {
        sessionStorage.setItem(SESSION_KEY, input.value);
        input.value = "";
        showApp();
      } else {
        showGate("Incorrect password. Please try again.");
      }
    } catch (err) {
      showGate(err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = "Enter";
    }
  });

  // Lock closes the report as well: hiding it behind the gate would leave its text in the page.
  $("#lock-btn").addEventListener("click", () => {
    if (state.running) {
      globalError("Vetting is still running. Wait for it to finish before locking.");
      return;
    }
    if (state.dirty && !window.confirm("Locking closes this report and discards its comments. Download the vetted report first if you still need them.\n\nLock the app?")) return;
    Object.assign(state, freshState());
    $("#report-card").replaceChildren();
    $("#review-card").replaceChildren();
    $("#export-error").replaceChildren();
    SA.refresh();
    showDropzone();
    showGate();
  });

  // ===== upload =====
  const dropzone = $("#dropzone"), fileInput = $("#file-input");

  // Small once a report is loaded, full size with the privacy line when there is none.
  function showDropzone() {
    dropzone.classList.toggle("compact", Boolean(state.report));
    $("#drop-title").textContent = state.report ? DROP_TITLE_LOADED : DROP_TITLE;
  }
  dropzone.addEventListener("click", () => fileInput.click());
  dropzone.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); fileInput.click(); }
  });
  dropzone.addEventListener("dragover", (e) => { e.preventDefault(); dropzone.classList.add("dragover"); });
  dropzone.addEventListener("dragleave", () => dropzone.classList.remove("dragover"));
  dropzone.addEventListener("drop", (e) => {
    e.preventDefault();
    dropzone.classList.remove("dragover");
    addFiles(e.dataTransfer.files);
  });
  fileInput.addEventListener("change", () => { addFiles(fileInput.files); fileInput.value = ""; });

  function fileProblem(files) {
    if (files.length !== 1) return "Please upload one self-appraisal report at a time.";
    const file = files[0];
    if (/\.doc$/i.test(file.name)) return `"${file.name}" is an older .doc file. Open it in Word, save it as .docx and upload that.`;
    if (!/\.docx$/i.test(file.name)) return `"${file.name}" is not a Word document. Please upload the self-appraisal report as a .docx file.`;
    if (file.size > MAX_FILE_BYTES) return `"${file.name}" is larger than 25 MB. Compress the pictures in Word and try again.`;
    if (state.running) return "Vetting is still running. Wait for it to finish before loading another report.";
    if (!window.SAParser) return "The report reader did not load. Refresh the page and try again.";
    return "";
  }

  async function addFiles(fileList) {
    const files = [...fileList];
    if (!files.length) return;
    const problem = fileProblem(files);
    if (problem) return globalError(problem);
    if (state.dirty && !window.confirm("Loading another report discards the comments on this one. Download the vetted report first if you still need them.\n\nLoad the new report?")) return;
    dropzone.classList.add("busy");
    $("#drop-title").textContent = "Reading the report…";
    try {
      const report = await window.SAParser.parse(await files[0].arrayBuffer(), files[0].name);
      Object.assign(state, freshState(), { report });
      state.comments = SA.runChecks(report).map(newComment);
      showDropzone(); // before the scroll, so the target does not move when the dropzone shrinks
      SA.refresh({ enter: true });
      // The (empty) error area sits directly above the report card and, unlike the card, is not scaled by an
      // entrance animation, so the card's heading lands just under the top bar.
      $("#global-errors").scrollIntoView({ block: "start" });
    } catch (err) {
      globalError(err && err.message ? err.message : "This file could not be read. Please check that it is the self-appraisal report (.docx).");
    } finally {
      dropzone.classList.remove("busy");
      showDropzone();
    }
  }

  // ===== AI vetting =====
  function apiError(message, flags) { return Object.assign(new Error(message), flags); }

  const payloadBlock = (block, text) => ({ key: block.key, text, ...(SENT_KINDS.includes(block.kind) ? { kind: block.kind } : {}) });

  // Pictures are never sent; hasImage only tells the AI that the answer has one it cannot see.
  function payloadSection(section) {
    const questions = section.questions
      .filter((q) => q.answered && q.blocks.length)
      .map((q) => ({
        n: q.n,
        blocks: q.blocks.slice(0, LIMITS.blocksPerQuestion).map((b) => payloadBlock(b, b.text.slice(0, LIMITS.blockChars))),
        ...(q.hasImage ? { hasImage: true } : {}),
      }));
    return { id: section.id, questions };
  }

  const payloadChars = (sections) => sections.reduce((sum, s) =>
    sum + s.questions.reduce((n, q) => n + q.blocks.reduce((m, b) => m + b.text.length, 0), 0), 0);

  // The start of an answer, up to `budget` characters; the block that crosses the budget is cut.
  function takeChars(blocks, budget) {
    const kept = [];
    let left = budget;
    for (const block of blocks) {
      if (left <= 0) break;
      kept.push(payloadBlock(block, block.text.slice(0, left)));
      left -= block.text.length;
    }
    return kept;
  }

  // A band that is longer than one request allows gives each of its questions an equal share of the limit.
  function fitBand(section) {
    if (payloadChars([section]) <= LIMITS.requestChars) return section;
    const share = Math.floor(LIMITS.requestChars / section.questions.length);
    return { id: section.id, questions: section.questions.map((q) => ({ ...q, blocks: takeChars(q.blocks, share) })) };
  }

  // One request per strand; a very long strand is sent band by band to stay inside the server limit.
  // trimmed = part of an answer is over the limits and is not sent.
  function strandBatches(strandKey) {
    const source = SA.sectionsOf(strandKey).filter((s) => s.inScope && s.found);
    const sections = source.map(payloadSection).filter((s) => s.questions.length);
    const batches = payloadChars(sections) > LIMITS.requestChars ? sections.map((s) => [fitBand(s)]) : [sections];
    return { batches: batches.filter((batch) => batch.length), trimmed: payloadChars(batches.flat()) < payloadChars(source) };
  }

  async function fetchBatch(strandKey, sections) {
    const { status, data } = await postJson({ password: getPassword(), action: "vet", strand: strandKey, sections }, VET_TIMEOUT_MS);
    if (status === 401) throw apiError("The password was not accepted.", { auth: true });
    if (status !== 200) throw apiError(data.error || `The server returned an error (${status}). Please try again.`, { final: [400, 429, 503].includes(status) });
    if (!Array.isArray(data.sections)) throw apiError("The server sent back an unexpected answer. Please try again.");
    return { sections: data.sections, light: isLightModel(data.model) };
  }

  // The server falls back to lighter models when the main ones are out of daily quota or too slow.
  const isLightModel = (model) => /lite|gemma|mistral/i.test(String(model));

  async function fetchStrand(strandKey, batches) {
    const replies = [];
    for (const batch of batches) replies.push(await fetchBatch(strandKey, batch));
    return { results: replies.flatMap((r) => r.sections), light: replies.some((r) => r.light) };
  }

  async function withOneRetry(task) {
    try {
      return await task();
    } catch (err) {
      if (err.auth || err.final) throw err;
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
      return task();
    }
  }

  function aiComment(raw, section) {
    const question = section.questions.find((q) => q.n === raw.q);
    const text = typeof raw.comment === "string" ? raw.comment.trim() : "";
    if (!question || !question.blocks.length || !text) return null;
    const block = question.blocks.find((b) => b.key === raw.blockKey) || question.blocks[0];
    const quoted = typeof raw.quote === "string" && raw.quote && block.text.includes(raw.quote);
    return newComment({
      sectionId: section.id, q: question.n, blockKey: block.key, quote: quoted ? raw.quote : "",
      category: AI_CATEGORIES.includes(raw.category) ? raw.category : "clarity",
      comment: text, suggestion: typeof raw.suggestion === "string" ? raw.suggestion.trim() : "",
      source: "ai", status: "open",
    });
  }

  // One entry for every answered question of the band, whatever the server sent: an answer with no usable verdict
  // (a part cut off for length, an older server) is listed as not vetted, never left out.
  function answerResults(section, raw) {
    const given = Array.isArray(raw) ? raw.filter((a) => a && typeof a === "object") : [];
    return section.questions.filter((q) => q.answered && q.blocks.length).map((q) => {
      const answer = given.find((a) => a.q === q.n);
      const known = answer && [...VERDICTS, "not_vetted"].includes(answer.verdict);
      return known
        ? { q: q.n, verdict: answer.verdict, note: typeof answer.note === "string" ? answer.note.trim() : "" }
        : { q: q.n, verdict: "not_vetted", note: NOT_VETTED };
    });
  }

  // Replaces the AI comments of this strand only; specialist and check comments are untouched.
  function applyVetResult(strandKey, results) {
    const sections = new Map(SA.sectionsOf(strandKey).map((s) => [s.id, s]));
    const usable = results.filter((r) => r && sections.has(r.id));
    if (!usable.length) throw apiError("The server sent back an unexpected answer. Please try again.");
    const fresh = usable.flatMap((r) => (Array.isArray(r.comments) ? r.comments : [])
      .map((raw) => aiComment(raw || {}, sections.get(r.id))).filter(Boolean));
    const kept = state.comments.filter((c) => !(c.source === "ai" && sections.has(c.sectionId)));
    state.comments = [...kept, ...fresh];
    state.results = {
      ...state.results,
      ...Object.fromEntries(usable.map((r) => [r.id, {
        verdict: VERDICTS.includes(r.verdict) ? r.verdict : null,
        summary: typeof r.summary === "string" ? r.summary.trim() : "",
        answers: answerResults(sections.get(r.id), r.answers),
      }])),
    };
    state.dirty = true;
  }

  function setVet(strandKey, value) {
    state.vet = { ...state.vet, [strandKey]: value };
    SA.refresh({ tabsOnly: strandKey !== state.strandKey || value.status !== "done" });
  }

  async function vetStrand(strandKey) {
    const { batches, trimmed } = strandBatches(strandKey);
    if (!batches.length) return setVet(strandKey, { status: "skipped" });
    setVet(strandKey, { status: "running" });
    try {
      const { results, light } = await withOneRetry(() => fetchStrand(strandKey, batches));
      applyVetResult(strandKey, results);
      setVet(strandKey, { status: "done", trimmed, light });
    } catch (err) {
      setVet(strandKey, { status: "failed", error: err.message });
      if (err.auth) throw err;
    } finally {
      SA.aiPanel.load(); // the numbers move with every request
    }
  }

  function confirmReplace(strandKeys) {
    const ids = new Set(strandKeys.flatMap((key) => SA.sectionsOf(key).map((s) => s.id)));
    const count = state.comments.filter((c) => c.source === "ai" && ids.has(c.sectionId)).length;
    if (!count) return true;
    const what = strandKeys.length === 1 ? `strand ${strandKeys[0]}` : `${strandKeys.length} strands`;
    return window.confirm(`Vetting ${what} again replaces ${count} AI ${count === 1 ? "comment" : "comments"}, including any edits you made to them. Your own comments and the other strands stay as they are.\n\nVet again?`);
  }

  function celebrateIfComplete() {
    const statuses = SA.STRANDS.map((s) => SA.vetStatus(s.key));
    if (statuses.every((s) => FINISHED.includes(s)) && statuses.includes("done")) confettiBurst();
  }

  // For screen readers: the progress label disappears when the run ends, so the end is said here.
  function announceVetting() {
    const count = (status) => SA.STRANDS.filter((s) => SA.vetStatus(s.key) === status).length;
    const failed = count("failed");
    $("#vet-status").textContent = `Vetting finished: ${count("done")} of ${SA.STRANDS.length} strands vetted`
      + `${failed ? `, ${failed} could not be vetted` : ""}.`;
  }

  // The button that started a run is replaced while it runs; afterwards focus returns to it (Retry becomes
  // Vet again once the strand is vetted) or to the main vetting button.
  function refocusAfterVetting(fid) {
    if (!focusIsLost()) return;
    const next = byFid(fid) || byFid(fid.replace(/^retry-/, "revet-")) || byFid("vet-all");
    if (next) next.focus({ preventScroll: true });
  }

  /** Vets the given strands one after another. */
  SA.runVetting = async function runVetting(strandKeys) {
    if (state.running || !state.report || !confirmReplace(strandKeys)) return;
    let sessionExpired = false;
    const startedFrom = (document.activeElement && document.activeElement.dataset.fid) || "";
    $("#vet-status").textContent = "";
    state.running = true;
    state.vet = { ...state.vet, ...Object.fromEntries(strandKeys.map((key) => [key, { status: "waiting" }])) };
    for (const [index, key] of strandKeys.entries()) {
      state.progress = { index, total: strandKeys.length, strandKey: key };
      try {
        await vetStrand(key);
      } catch { // only a rejected password stops the run; other failures are shown on the strand
        sessionExpired = true;
        break;
      }
    }
    state.vet = Object.fromEntries(Object.entries(state.vet).filter(([, v]) => v.status !== "waiting"));
    state.running = false;
    state.progress = null;
    SA.refresh();
    if (sessionExpired) {
      showGate("Session expired. Please enter the password again.");
      return;
    }
    refocusAfterVetting(startedFrom);
    announceVetting();
    celebrateIfComplete();
  };

  // ===== exports =====
  /** Open comments with text, in document order. */
  function exportable() {
    const sectionOrder = new Map(state.report.sections.map((s, i) => [s.id, i]));
    return state.comments
      .filter((c) => c.status === "open" && c.comment.trim())
      .sort((a, b) => sectionOrder.get(a.sectionId) - sectionOrder.get(b.sectionId) || a.q - b.q);
  }

  const fileStem = () => state.report.fileName.replace(/\.docx$/i, "");
  const safeName = (name) => name.replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim();
  const initialsOf = (name) => (name.match(/\b[A-Za-z]/g) || ["P", "S"]).slice(0, 3).join("").toUpperCase();

  function saveBlob(blob, name) {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = name;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }

  async function downloadVetted() {
    if (!window.SAAnnotate) throw new Error("The Word comment writer did not load. Refresh the page and try again.");
    const author = state.author.trim() || DEFAULT_AUTHOR;
    const blob = await window.SAAnnotate.build(state.report, exportable(), { author, initials: initialsOf(author) });
    saveBlob(blob, `${safeName(fileStem())} - vetted.docx`);
  }

  async function downloadSummary() {
    if (!window.docx) throw new Error("The Word writer did not load. Refresh the page and try again.");
    const blob = await SA.buildSummary({ report: state.report, comments: exportable(), results: state.results, date: new Date() });
    saveBlob(blob, `${safeName(state.report.preschoolName || fileStem())} - vetting summary.docx`);
  }

  // A failed download is reported in the export card, beside the button, and stays until the next attempt.
  function wireDownload(selector, task, failure) {
    const btn = $(selector);
    btn.addEventListener("click", async () => {
      const label = btn.textContent;
      const errorBox = $("#export-error");
      errorBox.replaceChildren();
      btn.disabled = true;
      btn.textContent = "Preparing…";
      try {
        await task();
      } catch (err) {
        errorBox.replaceChildren(SA.el("p", "error-banner", `${failure} ${err.message}`));
        errorBox.scrollIntoView({ block: "nearest" });
      } finally {
        btn.disabled = false;
        btn.textContent = label;
      }
    });
  }
  wireDownload("#download-vetted", downloadVetted, "The vetted report could not be made.");
  wireDownload("#download-summary", downloadSummary, "The vetting summary could not be made.");

  $("#author-input").addEventListener("input", (e) => { state.author = e.target.value; });

  // Vetting results and the specialist's edits live only in this page.
  window.addEventListener("beforeunload", (e) => {
    if (!state.dirty) return;
    e.preventDefault();
    e.returnValue = "";
  });

  // ===== boot =====
  applyNavScope();
  if (getPassword()) showApp();
  else showGate();
})();
