"use strict";

// Vetting summary (.docx) built with the docx library: preschool, date, requirement,
// completeness table, then per strand and band the verdict, summary, the verdict on each answer and open comments.
(function () {
  const SA = window.SAApp;
  const REQUIREMENT = "Requirement: Band 1 of items 1.1 to 4.1 (all ten strands) must be complete for Certification level, "
    + "and preschools are expected to complete items 1.1 to 4.1 up to Band 3.";
  const BANDS = [1, 2, 3];
  const MAX_QUOTE_CHARS = 220;
  // Not allowed in XML 1.0 (control characters, lone surrogates); Word refuses a file that contains them.
  const NOT_XML_TEXT = /[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu;

  const statusLabel = (section) => SA.STATUS[section.status].label;
  // No result = the band was not vetted; a result whose verdict the specialist cleared prints nothing.
  const verdictLabel = (result) => (!result ? "Not vetted" : result.verdict ? SA.VERDICT[result.verdict].label : "");
  const shorten = (text) => (text.length > MAX_QUOTE_CHARS ? `${text.slice(0, MAX_QUOTE_CHARS).trimEnd()}…` : text);
  const formatDate = (date) => date.toLocaleDateString("en-SG", { day: "numeric", month: "long", year: "numeric" });

  function plain(D, text, options) {
    return new D.Paragraph({ children: [new D.TextRun({ text: text.replace(NOT_XML_TEXT, ""), ...options })], spacing: { after: 100 } });
  }

  function cell(D, lines, bold) {
    return new D.TableCell({
      children: lines.map((text) => new D.Paragraph({ children: [new D.TextRun({ text, bold })] })),
    });
  }

  function completenessTable(D, report, results) {
    const header = new D.TableRow({
      tableHeader: true,
      children: ["Strand", "Band 1", "Band 2", "Band 3"].map((text) => cell(D, [text], true)),
    });
    const rows = SA.STRANDS.map((strand) => {
      const sections = report.sections.filter((s) => SA.strandKey(s) === strand.key);
      const bandCells = BANDS.map((band) => {
        const section = sections.find((s) => s.band === band);
        return cell(D, section ? [statusLabel(section), verdictLabel(results[section.id])].filter(Boolean) : ["No table"]);
      });
      return new D.TableRow({ children: [cell(D, [strand.key, strand.strandTitle]), ...bandCells] });
    });
    return new D.Table({ rows: [header, ...rows], width: { size: 100, type: D.WidthType.PERCENTAGE } });
  }

  function commentParagraphs(D, comment) {
    const paragraphs = [plain(D, `Question ${comment.q} · ${SA.CATEGORY[comment.category].label}`, { bold: true })];
    if (comment.quote) paragraphs.push(plain(D, `“${shorten(comment.quote)}”`, { italics: true }));
    paragraphs.push(...comment.comment.trim().split(/[\r\n]+/).map((line) => plain(D, line)));
    if (comment.suggestion.trim()) paragraphs.push(plain(D, `Suggested: ${comment.suggestion.trim()}`));
    return paragraphs;
  }

  const SAYS_ITSELF = ["meets", "not_vetted"]; // their AI notes open with "Meets the indicator" / "Not vetted"

  // The verdict on one answer → one line, named as the AI's unless the specialist set it herself. The note is left
  // out where an open comment on that question says the same thing (the comment is printed just below).
  function answerLine(answer, comments) {
    const label = SA.ANSWER_VERDICT[answer.verdict].label;
    if (answer.edited) return `Question ${answer.q}, verdict: ${label}.`;
    const repeated = comments.some((c) => c.q === answer.q && c.comment.trim() === answer.note.trim());
    const note = repeated ? "" : answer.note.trim();
    const parts = SAYS_ITSELF.includes(answer.verdict) && note ? [note] : [label, note];
    const text = parts.filter(Boolean).join(". ");
    return `Question ${answer.q}, AI verdict: ${text}${/[.!?…]$/.test(text) ? "" : "."}`;
  }

  // One line per answered question, so that an answer with no comment still shows as vetted ("Meets the
  // indicator") or as not vetted. Nothing is printed for an answer whose verdict the specialist cleared, nor for
  // a band whose verdict she cleared: what she removed from the screen does not go into the summary.
  function answerParagraphs(D, result, comments) {
    if (!result || !result.verdict) return [];
    return (result.answers || []).filter((answer) => answer.verdict)
      .map((answer) => plain(D, answerLine(answer, comments)));
  }

  function bandParagraphs(D, section, result, comments) {
    const paragraphs = [new D.Paragraph({
      text: `Band ${section.band}: ${[statusLabel(section), verdictLabel(result).toLowerCase()].filter(Boolean).join(", ")}`,
      heading: D.HeadingLevel.HEADING_3,
    })];
    if (result && result.summary.trim()) paragraphs.push(plain(D, result.summary.trim()));
    paragraphs.push(...answerParagraphs(D, result, comments));
    if (!comments.length) paragraphs.push(plain(D, "No open comments."));
    return paragraphs.concat(comments.flatMap((comment) => commentParagraphs(D, comment)));
  }

  function strandParagraphs(D, strand, report, results, comments) {
    const heading = new D.Paragraph({
      text: `${strand.key} ${strand.itemTitle}, ${strand.strandTitle}`,
      heading: D.HeadingLevel.HEADING_2,
    });
    const sections = report.sections.filter((s) => SA.strandKey(s) === strand.key && s.inScope);
    return [heading].concat(sections.flatMap((section) =>
      bandParagraphs(D, section, results[section.id], comments.filter((c) => c.sectionId === section.id))));
  }

  // "Complete" counts answers that are present; the verdict note says where vetting found Band 1 not met.
  function tallyLine(report, comments, results) {
    const complete = (bands) => report.sections.filter((s) => bands.includes(s.band) && s.status === "complete").length;
    const tally = `Band 1 complete: ${complete([1])} of 10 strands. Bands 2 and 3 complete: ${complete([2, 3])} of 20. Open comments: ${comments.length}.`;
    return [tally, SA.band1VerdictNote(report.sections, results)].filter(Boolean).join(" ");
  }

  /**
   * @param {{report: object, comments: object[], results: object, date: Date}} input comments = open ones, in document order
   * @returns {Promise<Blob>}
   */
  SA.buildSummary = function buildSummary({ report, comments, results, date }) {
    const D = window.docx;
    const children = [
      new D.Paragraph({
        text: `Self-Appraisal Vetting Summary: ${report.preschoolName || report.fileName}`,
        heading: D.HeadingLevel.HEADING_1,
      }),
      plain(D, `Date: ${formatDate(date)}`),
      plain(D, `Report: ${report.fileName}`),
      plain(D, REQUIREMENT),
      plain(D, tallyLine(report, comments, results)),
      new D.Paragraph({ text: "Completeness", heading: D.HeadingLevel.HEADING_2 }),
      completenessTable(D, report, results),
      ...SA.STRANDS.flatMap((strand) => strandParagraphs(D, strand, report, results, comments)),
    ];
    return D.Packer.toBlob(new D.Document({ sections: [{ children }] }));
  };
})();
