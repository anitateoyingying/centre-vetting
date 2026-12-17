"use strict";

// Shared DOM helpers, icons and chips for the vetting app (namespace: window.SAApp).
(function () {
  const SA = window.SAApp = window.SAApp || {};
  const SVG_NS = "http://www.w3.org/2000/svg";
  const FILL = { fill: "currentColor", stroke: "none" };

  // 16x16 stroke icons; every status is told apart by shape as well as colour.
  const ICONS = {
    check: [["path", { d: "M3 8.6l3.3 3.2L13 4.8" }]],
    half: [["circle", { cx: 8, cy: 8, r: 5.5 }], ["path", { d: "M8 2.5a5.5 5.5 0 0 0 0 11z", ...FILL }]],
    ring: [["circle", { cx: 8, cy: 8, r: 5.5 }]],
    alert: [["path", { d: "M8 2.4l6.2 11H1.8z" }], ["path", { d: "M8 6.8v2.8M8 11.6v.1" }]],
    bars3: bars(3),
    bars2: bars(2),
    bars1: bars(1),
    target: [["circle", { cx: 8, cy: 8, r: 5.8 }], ["circle", { cx: 8, cy: 8, r: 2, ...FILL }]],
    search: [["circle", { cx: 7, cy: 7, r: 4.2 }], ["path", { d: "M10.3 10.3L14 14" }]],
    eye: [["path", { d: "M1.5 8s2.4-4.4 6.5-4.4S14.5 8 14.5 8s-2.4 4.4-6.5 4.4S1.5 8 1.5 8z" }], ["circle", { cx: 8, cy: 8, r: 1.8, ...FILL }]],
    text: [["path", { d: "M2.5 13L6.5 3l4 10M4 9.6h5M12 7.5v5.5M14.2 7.5v5.5" }]],
    dashed: [["circle", { cx: 8, cy: 8, r: 5.5, "stroke-dasharray": "2.6 2.6" }]],
  };

  function bars(filled) {
    return [0, 1, 2].map((i) => ["rect", {
      x: 2 + i * 4.5, y: 11 - i * 4, width: 3, height: 3 + i * 4, rx: 1,
      ...FILL, opacity: i < filled ? 1 : 0.28,
    }]);
  }

  SA.el = function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  };

  SA.icon = function icon(name) {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", "ic");
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("aria-hidden", "true");
    for (const [tag, attrs] of ICONS[name] || []) {
      const shape = document.createElementNS(SVG_NS, tag);
      for (const [k, v] of Object.entries(attrs)) shape.setAttribute(k, String(v));
      svg.appendChild(shape);
    }
    return svg;
  };

  SA.STATUS = {
    complete: { label: "Complete", icon: "check" },
    partial: { label: "Partial", icon: "half" },
    empty: { label: "Blank", icon: "ring" },
    missing: { label: "No table", icon: "alert" },
  };
  SA.VERDICT = {
    meets: { label: "Meets", icon: "bars3" },
    partly: { label: "Partly meets", short: "Partly", icon: "bars2" },
    not_yet: { label: "Not yet", icon: "bars1" },
  };
  // Per answer: the three verdicts, plus "not vetted" for an answer the AI's reply did not cover.
  SA.ANSWER_VERDICT = { ...SA.VERDICT, not_vetted: { label: "Not vetted", icon: "alert" } };
  SA.CATEGORY = {
    relevance: { label: "Relevance", icon: "target" },
    evidence: { label: "Evidence", icon: "search" },
    clarity: { label: "Clarity", icon: "eye" },
    language: { label: "Language", icon: "text" },
    missing: { label: "Missing", icon: "dashed" },
  };
  SA.SOURCE = { ai: "AI", check: "Check", specialist: "Yours" };

  function chip(cls, def) {
    const node = SA.el("span", `chip ${cls}`);
    node.append(SA.icon(def.icon), SA.el("span", null, def.label));
    return node;
  }
  SA.statusChip = (status) => chip(`st-${status}`, SA.STATUS[status] || SA.STATUS.missing);
  /** @param {boolean} [compact] completeness grid: the short label, marked as the AI's ("AI: Partly") */
  SA.verdictChip = (verdict, compact) => {
    const def = SA.VERDICT[verdict];
    return chip(`verdict v-${verdict}`, compact ? { ...def, label: `AI: ${def.short || def.label}` } : def);
  };
  /** @param {boolean} [edited] the specialist set this verdict herself, so it is not labelled as the AI's */
  SA.answerChip = (verdict, edited) => {
    const def = SA.ANSWER_VERDICT[verdict];
    return chip(`verdict v-${verdict}`, { ...def, label: edited ? def.label : `AI: ${def.label}` });
  };
  SA.categoryChip = (category) => chip(`cat-${category}`, SA.CATEGORY[category] || SA.CATEGORY.clarity);

  /** Short code for a section's strand, e.g. "1.2A". */
  SA.strandKey = (section) => `${section.item}${section.strand}`;

  /** The ten strands in rubric order: [{key, itemTitle, strandTitle}]. */
  SA.STRANDS = (function buildStrands(rubric) {
    const byKey = new Map();
    for (const entry of rubric) {
      const key = SA.strandKey(entry);
      if (!byKey.has(key)) byKey.set(key, { key, itemTitle: entry.itemTitle, strandTitle: entry.strandTitle });
    }
    return [...byKey.values()];
  })(window.SA_RUBRIC || []);

  /**
   * One sentence naming the strands whose Band 1 answers the vetting did not rate as "meets", or "".
   * @param {Array} sections report sections  @param {object} results sectionId -> {verdict, summary}
   */
  SA.band1VerdictNote = (sections, results) => {
    const rated = sections
      .filter((s) => s.band === 1 && results[s.id] && results[s.id].verdict && results[s.id].verdict !== "meets")
      .map((s) => `${SA.strandKey(s)} (${SA.VERDICT[results[s.id].verdict].label.toLowerCase()})`);
    if (!rated.length) return "";
    return `AI vetting found gaps in Band 1 for ${rated.length} ${rated.length === 1 ? "strand" : "strands"}: ${rated.join(", ")}.`;
  };

  /**
   * The AI's verdict and note for one answer, or null when the band has not been vetted or the question was blank.
   * @returns {{q: number, verdict: string, note: string} | null}
   */
  SA.answerResult = (results, sectionId, q) =>
    ((results[sectionId] || {}).answers || []).find((answer) => answer.q === q) || null;

  SA.countWords = (text) => (String(text).trim().match(/\S+/g) || []).length;
})();
