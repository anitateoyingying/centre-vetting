# Centre Self-Appraisal Vetting

A static web page for programme specialists. Upload a preschool's SPARK 2.0 self-appraisal report (the filled ECDA
template, `.docx`) and the page:

1. checks that items 1.1 to 4.1 are complete (Band 1 of all ten strands is needed for Certification level; centres
   are expected to complete up to Band 3),
2. vets the answers in Bands 1 to 3 with AI and shows each comment beside the highlighted words; every answered
   question gets a verdict of its own (meets, partly meets, not yet), with a comment or a "Meets the indicator"
   note, and an answer the AI's reply left out is marked "Not vetted" instead of being skipped,
3. lets the specialist edit, dismiss and add comments, and change or clear the AI's verdict on a band or an answer, and
4. gives back the same `.docx` with real Word comments on the highlighted words, plus a short vetting summary.

Bands 4 and 5 and items 4.2 onwards are shown as filled or not filled and are never vetted.

## How it works

No build step and no framework: plain browser JavaScript loaded by `index.html`.

| Part | Files |
|---|---|
| Rubric (standards, indicators, guiding questions) | `js/rubric.js`, and the same data for the function in `supabase/functions/centre-vetting/rubric.ts` |
| Reading the report | `js/sa-parser.js` (JSZip + the browser's XML parser) |
| Checks without AI (blank, very short and repeated answers) | `js/checks.js` |
| Page, review and vetting run | `js/app.js`, `js/report-view.js`, `js/review-view.js`, `js/ui-kit.js`, `styles.css` |
| Word comments in the uploaded file | `js/docx-annotate.js` |
| Vetting summary | `js/export-summary.js` (docx library) |
| AI proxy | `supabase/functions/centre-vetting/` (Supabase Edge Function: password check, input limits, prompt, clean-up of the model's reply) |

The page sends one request per strand to the function. The function adds the rubric and the specialist's vetting
guidance, asks the free Gemini models in turn (the full Flash models first, about a minute per strand; then the
faster Flash-Lite and Gemma models, then Mistral), and returns a verdict, a summary and comments whose quotes are
exact words from the answers. A whole report takes about ten minutes.

## Privacy

- The report is read in the browser. The file itself is not uploaded, and this tool stores nothing.
- Only the text of the answers for items 1.1 to 4.1, Bands 1 to 3, is sent to the function for AI vetting, and from
  there to the AI services (Google, then Mistral). The preschool profile, pictures, Bands 4 and 5 and all other
  items are not sent.
- **The AI services may keep that text.** The function is set up for free-tier keys. Google's terms for unpaid use
  of the Gemini API (as read in December 2026) say that what is sent may be used to improve Google's products and
  may be read by human reviewers, and ask that sensitive, confidential or personal information not be sent.
  Mistral's terms have not been checked. Answers can name children, families and staff. Before vetting real
  reports, either give the function a paid (billing-enabled) Gemini key, whose terms exclude that use, and check
  or drop Mistral, or accept the free-tier terms knowingly. The page says this under the upload box.
- Text formatted as hidden in Word is not read or sent, and the page says where it found some. Text hidden in other
  ways (through a style, white text, tiny text) is not recognised: it is read and shown like any other text.
- Comments and results live in the open page only. Closing or refreshing the page discards them, so download the
  vetted report first.
- Do not put reports (`*.docx`) or the guidance file in this repository. Both are in `.gitignore`.

## Run it locally

```
cd centre-vetting
python3 -m http.server 8000
```

Open <http://localhost:8000>. The password check and the vetting need the deployed function (the address is
`API_URL` in `js/app.js`).

## Tests

Needs Node 24 or later, and a folder with `playwright` (Chromium installed), `jszip` and `@xmldom/xmldom` on
`NODE_PATH`. The `.docx` fixtures are kept outside the repository; point `SA_FIXTURES` at the folder that holds
`template.docx`, `sample-sa.docx` and `sample-sa-planted.json` (without it, the tests look in
`../vetting-work/fixtures`, beside this folder). Tests that need a fixture skip when it is missing, so check the
skipped count: a run with skips has not tested the parser, the Word comments or the page.

```
export NODE_PATH=/path/to/testenv/node_modules
export SA_FIXTURES=/path/to/fixtures
node --test tests/parser.test.cjs      # reading the report
node --test tests/annotate.test.cjs    # Word comments
node --test tests/ui.test.cjs          # the page, with the function mocked
node --test tests/e2e.test.cjs         # the whole flow against the real function code
node --test tests/logic.test.mjs       # the function's validation, prompt and clean-up
node --test tests/index.test.mjs       # the function's request handling
```

`tests/e2e.test.cjs` runs the real function handler in Node with a stand-in AI provider, so no AI service is
called. It also converts the vetted report with LibreOffice (`soffice`) and opens the summary with python-docx;
those two steps skip when the tool is not installed. Its downloads are left in the system temp folder under
`e2e-out`. `tests/e2e.test.cjs` and `tests/index.test.mjs` skip until `guidance.ts` exists (see below).

## Deploy the function

The specialist's vetting guidance is private. `supabase/functions/centre-vetting/guidance.ts` is generated from a
private `guidance.json` and is not in the repository, so generate it before the first deploy and after every change
to the guidance:

```
node tools/make-guidance.mjs /path/to/guidance.json
npx supabase functions deploy centre-vetting --project-ref hrbhwnscjeokaovoivmn --no-verify-jwt
```

Secrets the function reads (set them in the Supabase project; never in code):

| Name | Purpose |
|---|---|
| `MASTER_PASSWORD` | unlocks this tool and the other tools |
| `CENTRE_VETTING_PASSWORD` | optional; unlocks this tool only |
| `GEMINI_API_KEY` | Google AI key |
| `CLASS_ANALYSER_GEMINI_KEYS` | optional; more Google AI keys, comma-separated |
| `MISTRAL_API_KEY` | optional; last fallback |

The page itself is static: publish the repository with GitHub Pages.

## Which AI reads the answers

One server secret, `CENTRE_VETTING_AI`, has three positions:

| Value | What happens |
|---|---|
| `azure` | Answers go only to your own Claude deployment on Microsoft Foundry. There is no fallback to the free providers: if Azure fails, the strand is "Not vetted". |
| `off` | The kill switch. No answer is sent to any AI; the automatic checks and manual comments still work. |
| unset or `free` | The free provider pool. |

Azure mode needs `AZURE_AI_ENDPOINT` (`https://<resource>.services.ai.azure.com`), `AZURE_AI_DEPLOYMENT` and
`AZURE_AI_KEY`, and the tables and functions in `supabase/migrations/`. Secrets reach the function at the next deploy.

Safeguards in Azure mode:

- The key is only sent to an https `*.services.ai.azure.com` host, never follows a redirect, and is never logged or
  returned. `tools/azure-key.sh` copies it from Azure into the Supabase secret without showing it, and rotates it.
- Every AI request first asks the database gate: the owner's switch, the monthly budget (an estimate from the token
  counts) and the day's request limit. Refused by any of them, or if the gate cannot be reached, nothing is sent.
- The "AI usage" card on the page shows requests and tokens for today and the month. With the master password it
  also has the on/off switch, the daily limit and the monthly budget; changes apply at once.
- `.github/workflows/ai-usage-alert.yml` checks the numbers every hour with a token that opens nothing else and
  opens an issue, assigned to the repository owner, at 50%, 80% and 100% of the month's budget and when a day's
  limit is reached.
- Each request writes one audit line to the function log: strand, status, time taken, token counts and Azure's
  request id. Never the answers, the prompt, the reply or a key.

To switch: `npx supabase secrets set CENTRE_VETTING_AI=off --project-ref <ref>` (or edit the secret in the Supabase
dashboard under Edge Functions, Secrets). To cut Azure off at the source, regenerate the keys of the Azure resource.
