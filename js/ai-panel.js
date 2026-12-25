// The "AI usage" card: what the paid AI has used today and this month, and, for the owner (master password),
// the on/off switch, the daily request limit and the monthly budget. All numbers and rules live on the server.
(function () {
  "use strict";
  const SA = window.SAApp = window.SAApp || {};
  const el = (tag, cls, text) => SA.el(tag, cls, text);
  const n = (value) => Number(value || 0).toLocaleString("en-SG");
  const usd = (value) => `US$${Number(value || 0).toFixed(2)}`;
  let last = null; // the latest status from the server

  function summary(status) {
    if (status.mode === "off") return "AI vetting is switched off on the server. No answers are sent to any AI.";
    if (status.mode !== "azure" || !status.usage) return "AI vetting is using the free models. Their use is not counted here.";
    const u = status.usage;
    const tokens = Number(u.monthInputTokens) + Number(u.monthOutputTokens);
    return `AI vetting is ${u.on ? "on" : "switched off"}. Today: ${n(u.usedToday)} of ${n(u.cap)} requests, ${n(u.tokensToday)} tokens. ` +
      `This month: ${n(u.monthRequests)} requests, ${n(tokens)} tokens, about ${usd(u.monthUsd)} of the ${usd(u.budgetUsd)} budget.`;
  }

  function field(label, fid, value, step) {
    const wrap = el("label", "field ai-field");
    const input = el("input");
    Object.assign(input, { type: "number", min: "0", step, value: String(value), inputMode: "decimal" });
    input.dataset.fid = fid;
    wrap.append(el("span", null, label), input);
    return wrap;
  }

  function controls(card, u) {
    const row = el("div", "card-actions");
    const toggle = el("button", u.on ? "ghost-btn" : null, u.on ? "Switch AI off" : "Switch AI on");
    toggle.type = "button";
    toggle.dataset.fid = "ai-toggle";
    toggle.addEventListener("click", () => save({ on: !u.on }));
    const cap = field("Requests a day", "ai-cap", u.cap, "1"), budget = field("Monthly budget (US$)", "ai-budget", u.budgetUsd, "0.01");
    const saveBtn = el("button", "ghost-btn", "Save limits");
    saveBtn.type = "button";
    saveBtn.dataset.fid = "ai-save";
    saveBtn.addEventListener("click", () => save({ cap: Number(cap.querySelector("input").value), budgetUsd: Number(budget.querySelector("input").value) }));
    row.append(toggle, cap, budget, saveBtn);
    card.append(row, el("p", "note", "AI vetting stops by itself at the daily limit and when the month's estimate reaches the budget. Changes apply at once."));
  }

  function render(message) {
    const card = document.getElementById("ai-card");
    if (!card || !last) return;
    card.classList.remove("hidden");
    const head = el("div", "card-head");
    head.append(el("h2", null, "AI usage"));
    card.replaceChildren(head, el("p", "ai-summary", summary(last)));
    const u = last.usage;
    if (last.mode === "azure" && u) {
      const bar = el("progress", "ai-bar");
      Object.assign(bar, { max: Math.max(Number(u.budgetUsd), 0.01), value: Math.min(Number(u.monthUsd), Number(u.budgetUsd)) });
      bar.setAttribute("aria-label", "Share of this month's AI budget used");
      card.append(bar);
      if (last.admin) controls(card, u);
      else card.append(el("p", "note", "Only the owner password can switch the AI off or change the limits."));
    }
    if (message) {
      const note = el("p", "vet-error", message);
      note.setAttribute("role", "status");
      card.append(note);
    }
  }

  async function load() {
    try {
      const { status, data } = await SA.api({ action: "status" });
      if (status !== 200) return;
      last = data;
      render();
    } catch (err) { /* the card is extra: the page works without it */ }
  }

  async function save(changes) {
    try {
      const { status, data } = await SA.api({ action: "settings", ...changes });
      if (status === 200) last = data;
      render(status === 200 ? "Saved." : data.error || "The settings could not be saved.");
    } catch (err) {
      render(err.message);
    }
  }

  SA.aiPanel = { load, summary };
})();
