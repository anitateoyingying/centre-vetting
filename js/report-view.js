"use strict";

// Report card: preschool, stat tiles, Band 1 call-out, vetting controls and the completeness grid.
(function () {
  const SA = window.SAApp;
  const { el } = SA;
  const COLUMNS = ["Strand", "Band 1", "Band 2", "Band 3", "Bands 4–5", "AI vetting"];
  const LIGHT_NOTE = "A lighter AI model answered because the main one was busy or out of today's free quota. Comments may be weaker: vet again later or tomorrow.";
  const TRIMMED_NOTE = "Part of a very long answer was not sent to the AI, so it has no AI comments.";

  const isComplete = (section) => section.status === "complete";
  const bandOf = (strandKey, band) => SA.sectionsOf(strandKey).find((s) => s.band === band);

  function counts() {
    const sections = SA.state.report.sections;
    return {
      band1: sections.filter((s) => s.band === 1 && isComplete(s)).length,
      band23: sections.filter((s) => (s.band === 2 || s.band === 3) && isComplete(s)).length,
      open: SA.state.comments.filter((c) => c.status === "open").length,
    };
  }

  function countUp(node, finalText) {
    const match = /^(\d+)(.*)$/.exec(finalText);
    if (!match || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const target = Number(match[1]), start = performance.now(), duration = 700;
    const tick = (now) => {
      const t = Math.min(1, (now - start) / duration);
      node.textContent = `${Math.round(target * (1 - Math.pow(1 - t, 3)))}${match[2]}`;
      if (t < 1) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  function statTile(key, label, value, sub, animate) {
    const tile = el("div", "stat-tile");
    tile.dataset.stat = key;
    const valueEl = el("div", "value", value);
    valueEl.dataset.final = value;
    tile.append(el("div", "label", label), valueEl, el("div", "sub", sub));
    if (animate) countUp(valueEl, value);
    return tile;
  }

  function head(report) {
    const box = el("div", "card-head");
    box.append(el("h2", null, report.preschoolName || report.fileName));
    if (report.preschoolName) box.append(el("span", "file-size", report.fileName));
    return box;
  }

  function kpiRow(animate) {
    const n = counts();
    const vetted = SA.STRANDS.some((s) => SA.vetStatus(s.key) === "done");
    const row = el("div", "kpi-row");
    row.append(
      statTile("band1", "Band 1 complete", `${n.band1}/10`, "strands, needed for Certification level", animate),
      statTile("band23", "Bands 2–3 complete", `${n.band23}/20`, "expected up to Band 3", animate),
      statTile("open", "Comments open", String(n.open), vetted ? "from checks and AI vetting" : "from automatic checks so far", animate),
    );
    return row;
  }

  function band1Callout() {
    const gaps = SA.STRANDS
      .map((strand) => ({ strand, section: bandOf(strand.key, 1) }))
      .filter(({ section }) => !section || !isComplete(section));
    // Completeness and the AI's verdict are two statements: "complete" only says that answers are present.
    const verdictNote = SA.band1VerdictNote(SA.state.report.sections, SA.state.results);
    const box = el("div", `callout${gaps.length ? " blocking" : verdictNote ? "" : " good"}`);
    const text = el("div");
    if (!gaps.length) {
      box.append(SA.icon(verdictNote ? "alert" : "check"), text);
      text.append(el("strong", null, "Band 1 is complete for all 10 strands"),
        ": every required question has a response, as required for Certification level."
        + " This checks that answers are present, not that they meet the indicators.");
      if (verdictNote) text.append(" ", el("strong", null, verdictNote));
      return box;
    }
    const list = gaps.map(({ strand, section }) =>
      `${strand.key} (${SA.STATUS[section ? section.status : "missing"].label.toLowerCase()})`).join(", ");
    box.append(SA.icon("alert"), text);
    text.append(
      el("strong", null, `Band 1 is not complete for ${gaps.length} of 10 strands: ${list}.`),
      " This blocks Certification level. Band 1 must be complete for every strand of items 1.1 to 4.1.",
    );
    if (verdictNote) text.append(" ", verdictNote);
    return box;
  }

  function warningsNote(report) {
    if (!report.warnings || !report.warnings.length) return null;
    const box = el("div", "callout");
    const text = el("div");
    const list = el("ul", "warning-list");
    for (const warning of report.warnings) list.append(el("li", null, warning));
    text.append(el("strong", null, "Notes from reading the file"), list);
    box.append(SA.icon("alert"), text);
    return box;
  }

  // ===== vetting controls =====
  function vetSummary() {
    const tally = { done: 0, failed: 0, skipped: 0 };
    for (const strand of SA.STRANDS) {
      const status = SA.vetStatus(strand.key);
      if (status in tally) tally[status] += 1;
    }
    if (!tally.done && !tally.failed && !tally.skipped) return "Sends the answers for Bands 1 to 3, one strand at a time.";
    const parts = [`${tally.done} of 10 strands vetted`];
    if (tally.failed) parts.push(`${tally.failed} could not be vetted (use Retry)`);
    if (tally.skipped) parts.push(`${tally.skipped} had nothing to vet`);
    // every answer sent has a verdict; the ones the AI's reply did not cover are counted here, never dropped
    const unvetted = Object.values(SA.state.results).flatMap((r) => r.answers || []).filter((a) => a.verdict === "not_vetted").length;
    const usage = SA.state.usage;
    if (usage) parts.push(`AI requests today: ${usage.used} of ${usage.cap}`);
    if (unvetted) parts.push(`${unvetted} ${unvetted === 1 ? "answer was" : "answers were"} not vetted (marked in the review below)`);
    return `${parts.join(", ")}.`;
  }

  function vetActions() {
    const state = SA.state;
    const row = el("div", "card-actions");
    if (state.running) {
      const busy = el("span");
      busy.append(el("span", "spinner"), "Vetting with AI. Keep this page open.");
      row.append(busy);
      return row;
    }
    const pending = SA.STRANDS.map((s) => s.key).filter((key) => !["done", "skipped"].includes(SA.vetStatus(key)));
    const started = pending.length < SA.STRANDS.length;
    if (!pending.length && !SA.STRANDS.some((s) => SA.vetStatus(s.key) === "done")) {
      row.append(el("span", "note", "There are no answers in Bands 1 to 3 to vet."));
      return row;
    }
    const btn = el("button", pending.length ? null : "ghost-btn",
      !pending.length ? "Vet whole report again" : started ? "Vet remaining strands" : "Vet report");
    btn.type = "button";
    btn.dataset.fid = "vet-all";
    btn.addEventListener("click", () => SA.runVetting(pending.length ? pending : SA.STRANDS.map((s) => s.key)));
    row.append(btn, el("span", "note", vetSummary()));
    return row;
  }

  function progressBar() {
    const progress = SA.state.progress;
    if (!SA.state.running || !progress) return null;
    const strand = SA.STRANDS.find((s) => s.key === progress.strandKey);
    const box = el("div", "vet-progress");
    const label = el("div", "vet-progress-label",
      `Vetting strand ${progress.index + 1} of ${progress.total}: ${strand.key} ${strand.strandTitle.replace(/^Strand [A-Z]:\s*/, "")}`);
    label.setAttribute("role", "status");
    const track = el("div", "vet-track");
    track.setAttribute("role", "progressbar");
    track.setAttribute("aria-valuemin", "0");
    track.setAttribute("aria-valuemax", String(progress.total));
    track.setAttribute("aria-valuenow", String(progress.index));
    const fill = el("div", "vet-fill");
    fill.style.width = `${Math.max(4, (progress.index / progress.total) * 100)}%`;
    track.append(fill);
    box.append(label, track);
    return box;
  }

  // ===== completeness grid =====
  function roleEl(tag, cls, role, text) {
    const node = el(tag, cls, text);
    node.setAttribute("role", role);
    return node;
  }

  function statusDetail(section) {
    if (!section.found) return "The table for this band was not found in the document.";
    const required = section.questions.filter((q) => q.required);
    return `${required.filter((q) => q.answered).length} of ${required.length} required questions answered.`;
  }

  function bandCell(strand, band) {
    const section = bandOf(strand.key, band);
    const cell = roleEl("div", "band-cell", "cell");
    cell.dataset.label = `Band ${band}`;
    if (!section) return cell;
    const result = SA.state.results[section.id];
    const blocking = band === 1 && !isComplete(section);
    const btn = el("button", "band-chip");
    btn.type = "button";
    btn.dataset.fid = `chip-${section.id}`;
    btn.dataset.section = section.id;
    btn.title = `${statusDetail(section)} Open in the review below.`;
    btn.append(el("span", "sr-only", `${strand.key} Band ${band}: `), SA.statusChip(section.status));
    if (result && result.verdict) btn.append(el("span", "sr-only", ", "), SA.verdictChip(result.verdict, true));
    if (blocking) btn.append(el("span", "flag", "Blocks Certification"));
    btn.addEventListener("click", () => SA.openInReview(strand.key, section.id));
    cell.append(btn);
    return cell;
  }

  function laterCell(strand) {
    const cell = roleEl("div", "later-cell", "cell");
    const filled = (band) => {
      const section = bandOf(strand.key, band);
      return section && (section.status === "complete" || section.status === "partial") ? "filled" : "not filled";
    };
    cell.append(el("span", null, `Band 4 ${filled(4)}`), el("span", null, `Band 5 ${filled(5)}`), el("em", null, "Not vetted"));
    return cell;
  }

  function miniButton(label, fid, onClick, ghost) {
    const btn = el("button", `mini-btn${ghost ? " ghost-btn" : ""}`, label);
    btn.type = "button";
    btn.dataset.fid = fid;
    btn.disabled = SA.state.running;
    btn.addEventListener("click", onClick);
    return btn;
  }

  function vetCell(strand) {
    const info = SA.state.vet[strand.key] || { status: "idle" };
    const cell = roleEl("div", `vet-cell vs-${info.status}`, "cell");
    const rerun = () => SA.runVetting([strand.key]);
    if (info.status === "running") cell.append(el("span", "spinner"), "Vetting…");
    else if (info.status === "waiting") cell.append("Waiting");
    else if (info.status === "skipped") cell.append("Nothing to vet");
    else if (info.status === "done") {
      cell.append(SA.icon("check"), "Vetted", miniButton("Vet again", `revet-${strand.key}`, rerun, true));
      if (info.trimmed) cell.append(el("span", "vet-note", TRIMMED_NOTE));
      if (info.light) cell.append(el("span", "vet-note", LIGHT_NOTE));
    } else if (info.status === "failed") {
      cell.append(SA.icon("alert"), "Not vetted", miniButton("Retry", `retry-${strand.key}`, rerun, false),
        el("span", "vet-error", info.error || ""));
    } else cell.append("Not vetted yet");
    return cell;
  }

  function gridRow(strand, index, animate) {
    const row = roleEl("div", "cgrid-row", "row");
    row.dataset.strand = strand.key;
    row.classList.toggle("is-running", SA.vetStatus(strand.key) === "running");
    if (animate) {
      row.classList.add("enter");
      row.style.animationDelay = `${index * 40}ms`;
    }
    const name = roleEl("div", "strand-cell", "rowheader");
    const title = el("span", "strand-name", strand.strandTitle.replace(/^Strand [A-Z]:\s*/, ""));
    title.append(el("small", null, strand.itemTitle));
    name.append(el("span", "strand-code", strand.key), title);
    row.append(name, bandCell(strand, 1), bandCell(strand, 2), bandCell(strand, 3), laterCell(strand), vetCell(strand));
    return row;
  }

  function completenessGrid(animate) {
    const grid = roleEl("div", "cgrid", "table");
    grid.setAttribute("aria-label", "Completeness by strand and band");
    const headGroup = roleEl("div", null, "rowgroup");
    const headRow = roleEl("div", "cgrid-row cgrid-head", "row");
    for (const column of COLUMNS) headRow.append(roleEl("div", null, "columnheader", column));
    headGroup.append(headRow);
    const body = roleEl("div", "cgrid-body", "rowgroup");
    SA.STRANDS.forEach((strand, i) => body.append(gridRow(strand, i, animate)));
    grid.append(headGroup, body);
    return grid;
  }

  /** @param {{enter?: boolean}} opts enter = first render of a newly loaded report (plays entrances) */
  SA.renderReport = function renderReport(opts = {}) {
    const card = document.getElementById("report-card");
    const report = SA.state.report;
    card.classList.toggle("hidden", !report);
    if (!report) return;
    const parts = [head(report), kpiRow(opts.enter), band1Callout(), warningsNote(report), vetActions(), progressBar(),
      el("h3", "grid-title", "Completeness, items 1.1 to 4.1"), completenessGrid(opts.enter)];
    card.replaceChildren(...parts.filter(Boolean));
  };
})();
