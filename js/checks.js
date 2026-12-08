"use strict";

// Deterministic checks on the parsed report (no AI): blank required answers, very short answers,
// and paragraphs repeated across questions. Returns comment drafts (the app assigns ids).
(function () {
  const SA = window.SAApp = window.SAApp || {};
  const MIN_ANSWER_WORDS = 25;
  const MIN_REPEAT_WORDS = 20;
  const SHINGLE_WORDS = 5;       // repeats are compared by their runs of five words
  const REPEAT_SHARE = 0.8;      // this share of a paragraph's runs found in an earlier paragraph = a repeat
  const BAND1_RULE = "Band 1 must be complete for Certification level.";
  const BAND3_RULE = "Preschools are expected to complete items 1.1 to 4.1 up to Band 3.";
  const PICTURE_ONLY = "The response to this question is a picture only. Describe the practice in words as well, so that it can be vetted.";

  function draft(section, question, fields) {
    return {
      sectionId: section.id, q: question.n,
      blockKey: question.blocks.length ? question.blocks[0].key : "",
      quote: "", suggestion: "", source: "check", status: "open",
      ...fields,
    };
  }

  // One comment per blank required question; a wholly blank band gets a single comment.
  // A picture on its own cannot be read, so it counts as blank but is not called a missing response.
  function blankChecks(section) {
    const blank = section.questions.filter((q) => q.required && !q.answered);
    if (!blank.length) return [];
    const rule = section.band === 1 ? BAND1_RULE : BAND3_RULE;
    if (section.status === "empty" && !blank.some((q) => q.hasImage)) {
      const comment = `Band ${section.band} of ${SA.strandKey(section)} has been left blank. ${rule}`;
      return [draft(section, blank[0], { category: "missing", comment })];
    }
    return blank.map((q) => draft(section, q, {
      category: "missing", comment: q.hasImage ? PICTURE_ONLY : `No response has been given to this question. ${rule}`,
    }));
  }

  // "Did ...? If yes, ..." can be answered in full with a short "No".
  const isPlainNo = (q) => /^did\b/i.test(q.text.trim()) && /\bif yes\b/i.test(q.text) && /^no\b/i.test(q.blocks[0].text.trim());

  function shortChecks(section) {
    return section.questions
      .filter((q) => q.required && q.answered && q.wordCount < MIN_ANSWER_WORDS && !isPlainNo(q))
      .map((q) => draft(section, q, {
        category: "clarity",
        comment: `The response is brief (${q.wordCount} ${q.wordCount === 1 ? "word" : "words"}). Check that it answers every part of the question and shows how the indicator is met.`,
        suggestion: "State what was done, how and when it was done and who was involved, with an example or a reference to the supporting document.",
      }));
  }

  const whereText = (section, question) => `${SA.strandKey(section)} Band ${section.band}, question ${question.n}`;

  // The paragraph as lower-case words without punctuation, and its runs of SHINGLE_WORDS consecutive words.
  function shingles(text) {
    const words = text.toLowerCase().replace(/[^\p{L}\p{N}\s]+/gu, "").split(/\s+/).filter(Boolean);
    const runs = new Set();
    for (let i = 0; i + SHINGLE_WORDS <= words.length; i += 1) runs.add(words.slice(i, i + SHINGLE_WORDS).join(" "));
    return { plain: words.join(" "), runs };
  }

  // The earliest earlier paragraph, from another question, that holds REPEAT_SHARE of this paragraph's runs.
  // index: run -> positions (in `seen`) of the earlier paragraphs that contain it.
  function repeatedFrom(paragraph, question, seen, index) {
    const hits = new Map();
    for (const run of paragraph.runs) {
      for (const at of index.get(run) || []) hits.set(at, (hits.get(at) || 0) + 1);
    }
    const enough = Math.max(1, Math.ceil(paragraph.runs.size * REPEAT_SHARE));
    const earliest = [...hits.keys()].sort((a, b) => a - b)
      .find((at) => hits.get(at) >= enough && seen[at].question !== question);
    return earliest === undefined ? null : seen[earliest];
  }

  // A paragraph of MIN_REPEAT_WORDS or more that repeats, or largely repeats (a few words changed), a paragraph
  // of another question, in the same strand or a different one.
  function repeatChecks(sections) {
    const seen = [];
    const index = new Map();
    const found = [];
    const paragraphs = sections.flatMap((section) => section.questions.flatMap((question) =>
      (question.answered ? question.blocks : []).map((block) => ({ section, question, block }))));
    for (const { section, question, block } of paragraphs) {
      if (SA.countWords(block.text) < MIN_REPEAT_WORDS) continue;
      const paragraph = shingles(block.text);
      const first = repeatedFrom(paragraph, question, seen, index);
      if (first) {
        found.push(draft(section, question, {
          blockKey: block.key, quote: block.text, category: "language",
          comment: `This paragraph ${first.plain === paragraph.plain ? "repeats" : "largely repeats"} what is written in ${whereText(first.section, first.question)}.`,
          suggestion: "Remove the repetition, or state what is different for this question.",
        }));
      }
      for (const run of paragraph.runs) index.set(run, [...(index.get(run) || []), seen.length]);
      seen.push({ section, question, plain: paragraph.plain });
    }
    return found;
  }

  /** @param {{sections: Array}} report  @returns {Array<object>} comment drafts for Bands 1 to 3 */
  SA.runChecks = function runChecks(report) {
    const sections = report.sections.filter((s) => s.inScope && s.found);
    return [
      ...sections.flatMap(blankChecks),
      ...sections.flatMap(shortChecks),
      ...repeatChecks(sections),
    ];
  };
})();
