# Fix plan: make every apply path work end to end

Started 2026-11-30. Order: **Naukri → LinkedIn Easy Apply → company websites**.
Each step is tested live in a test Chromium with the freshly built extension (`npm run build` → `.output/chrome-mv3`),
always in **Test mode** first. A step is done only when its checklist passes on real pages.

## 0. Test setup (once)

| # | Task | Who | Status |
|---|---|---|---|
| 0.1 | Test Chromium with the built extension loaded, driven over CDP (Playwright `connectOverCDP`) | Claude | done |
| 0.2 | Gemini API key + resume PDF in Setup (test window) | **you** (keys and personal files are never typed in by Claude) | waiting |
| 0.3 | Sign in to Naukri and LinkedIn in the test window | **you** (passwords / OTP) | waiting |
| 0.4 | Baseline: `npm test` (256/257 pass; 1 failing Naukri new-tab test) | Claude | done |

## 1. Naukri

| # | Case | What "working" means | How it is checked |
|---|---|---|---|
| 1.1 | Unit tests green | `tests/*` all pass, incl. `naukriAcpPage` new-tab test | `npm test` |
| 1.2 | Login check + profile build | Run starts, reads the Naukri profile, no error | Run tab log |
| 1.3 | Search → filter → enrich → score → queue | Jobs found, JDs read, scores + "Why?" shown | "Find only" run |
| 1.4 | Plain Apply (no questions) | Test mode logs WOULD APPLY; live = confirmation page code 200 | Run log |
| 1.5 | Apply with screening chatbot | Every question type answered (text, radio, checkbox, dropdown, chips, "Load more"), no stall | Log Q/A lines, timings |
| 1.6 | Chatbot link (`8-fillChatbotLink`) | Opens and answers | Log |
| 1.7 | "Apply on company site" | Job saved as `external` with its company URL, picked up by step 3 | Jobs tab |
| 1.8 | Daily limit / captcha / refused (403009, 406) | Run pauses or skips with a clear reason, never fakes "applied" | Log |
| 1.9 | Re-check (step 9) | Applied jobs confirmed on Naukri | Log |

## 2. LinkedIn Easy Apply

| # | Case | What "working" means |
|---|---|---|
| 2.1 | Login check + profile | Run starts on LinkedIn without error |
| 2.2 | Search + enrich + queue | Easy Apply jobs found and scored |
| 2.3 | Contact page (prefilled) | Prefilled values kept, nothing retyped |
| 2.4 | Resume page | Newest resume chosen |
| 2.5 | Questions: text / number / select / radio / checkbox / typeahead | All answered; number-format errors retried once with LinkedIn's message |
| 2.6 | **Speed**: one AI call per page instead of one per question (same P4 batching as company sites) | A 10-question page answers in one Gemini call |
| 2.7 | Review → Submit (Test mode discards) | WOULD APPLY, form discarded, nothing half-filled left |
| 2.8 | Not Easy Apply / closed / daily limit | Correct status + reason |
| 2.9 | External jobs saved with company URL | Picked up by step 3 |

## 3. Company websites (external apply)

| # | Site type | Test page | What "working" means |
|---|---|---|---|
| 3.1 | Greenhouse | job-boards.greenhouse.io (GitLab) | All required fields filled incl. phone country, location typeahead, resume, cover letter, dropdowns |
| 3.2 | Lever | jobs.lever.co | Same |
| 3.3 | Ashby | jobs.ashbyhq.com | React dropdowns + yes/no buttons |
| 3.4 | Workday | *.myworkdayjobs.com | Job page → Apply → Apply manually → sign-in hand-off; after sign-in each page fills |
| 3.5 | SmartRecruiters / Workable | public job | Fills one-page form |
| 3.6 | Generic company form | any careers page | Fills simple forms, hands off hard ones with a reason |
| 3.7 | **Speed** | — | Remove fixed waits that do not help (per-field 0.7–1.8 s pause, repeated full re-reads); target < 30 s for a one-page form |
| 3.8 | Reliability | — | A field that does not take a value is retried once then named in Review; no silent skip |

## 4. Profile completeness ("nothing is missed")

Goal: any question Naukri, LinkedIn or a company form can ask is answered from the profile, or asked **once** in Review and then remembered.

| # | Task |
|---|---|
| 4.1 | New profile details read from resume / Naukri / LinkedIn, editable in Setup: 10th % + year, 12th % + year, graduation % / CGPA + year, highest qualification, backlogs, career gap (months + reason), current designation, fixed / variable CTC, notice negotiable + earliest start date, marital status, alternate phone, permanent address, has passport (yes/no only), preferred shift, how did you hear (default "Job portal"), relatives / referral at company (default No), applied here before (from our own job history), bond / service agreement OK, laptop / internet for remote work |
| 4.2 | Per-skill years answered from work history ("How many years of React?") without the AI where possible |
| 4.3 | Setup "Ready for forms" counter covers the new details and lists what is missing |
| 4.4 | Every question that went to Review is shown with its saved answer; the same question (reworded) later reuses it |
| 4.5 | A log of every unanswered question across runs (Debug), so new question types are added to the profile instead of being missed again |
| 4.6 | Government ID numbers (PAN, Aadhaar, passport number) and bank details are **never** stored or auto-filled - those questions always go to Review |

## 5. Wrap up

- Full `npm test` + `npm run lint` green.
- Rebuild `ApplyPilot-chrome/` and the zip from `.output`.
- Short notes in `COMPANY_SITE_APPLY.md` on what changed.

## Progress log

(Updated after each step: what broke, what was changed, how it was verified.)

- **1.1** `npm test` 257/257 (the earlier failure was a timing flake; passed 3 runs in a row).
- **1.2** Profile build live: 53 s, 31 skills, 19 details, company-form readiness 0/13 → 10/13.
- **1.3** Find-only run #3 (20 jobs) live. Found three problems:
  - Search read the page before Naukri drew the cards → "No job cards found" on the first searches. **Fix:** `waitForSearchPage()` waits up to 15 s for cards or "no results" (`naukri/readSearchPage.ts`, `naukri.content.ts`).
  - 6 of 17 jobs dropped for Naukri's "Location ✗" while Setup cities were empty (= anywhere). **Fix:** Location ✗ only skips a job when you listed cities (`steps/5-enrichJobs.ts`).
  - One job page took 85 s to read (others ~7 s). Watching for it again in run #4.
- **1.3 verified** in run #4: every search read its cards on the first try, no Location ✗ drops, every job page read in 3–8 s (the 85 s page did not come back). 20 found → 13 scored; 5 Naukri jobs ≥ 60 (71, 77, 76, 69, 69), 7 company-site jobs.
  - Seen: one Gemini scoring batch hung 90 s before the next model took over (fallback works; timeout is long).
- Naukri **Test mode stops before clicking Apply**, so the screening chatbot (1.5) can only be tested with a real (live) application.
- **1.4–1.7 live run #5** (Live mode, user asked to apply to every valid job): 4 queued → **3 APPLIED** (Naukri code 200),
  1 screening chatbot answered (5 questions, radio + text) then **refused by Naukri, code 406** (no reason given).
  Company step: 3 Workday sign-in hand-offs, 2 sites need "Allow company websites", 1 Zoho captcha hand-off.
- **2.6 LinkedIn speed:** `li-8-fillForm.ts` now answers saved/rules first, then **one Gemini call (P4) for the rest of the
  page**, P3 only for a required question the batch was unsure about (`answerWithoutAi` split out of `resolveAnswer`).
- **3.7 Company speed:** per-field pause 0.7–1.8 s → 0.15–0.4 s (`COMPANY_DELAY_BETWEEN_FIELDS_MS`).
- **Zoho Recruit (3.6) fixed live on cloudlims.zohorecruit.com** — before: labels were field ids, 17 required screening
  questions + Zip/City/State/Industry/Skill Set left empty, a new experience block added on every pass. Fixes
  (`company/readApplyForm.ts`, `company/applyActions.ts`):
  - row label found by name / wrapper id (`crc-label-{name}`, up to 12 levels up) and `cx-prop-label`; generic `aria-label="value"` ignored
  - Yes/No groups take the row question, not the first option's label
  - a dropdown showing "None" / "Month" / "Year" counts as empty
  - a text box inside an autocomplete `role=combobox` wrapper is the question (was skipped twice)
  - "Occupation / Title" counts as an experience block (no more extra blocks)
  - "Search and add skills" tag box: read as a question, chips are its value, filled by typing + Enter per skill (AI returns 4–6 skills)
  - After: **0 form errors**; every field filled, only the captcha left for you. Tests added in `tests/companyFormFixes.test.ts`.
- **Greenhouse (3.1)** — before: stopped after 3 fields (phone Country "India" not picked), React Select questions never filled.
  Fixes: option matching ignores flags / dialling codes and prefers the option that starts with the answer
  ("India +91", not "British Indian Ocean Territory"); pick-only boxes are opened and the choice clicked (typing did not
  open them); the "did the pick show" check no longer matches the input itself; a picked React Select (transparent box)
  is still read, with its shown choice as value; options of pick-lists are read before the AI is asked; **one failing
  field no longer stops the page** (every other field is filled, the first problem reported at the end).
  After: fresh GitLab form **56 s, every required field filled, 0 errors**.
- **Lever (3.2)** CRED form: **16 s**, all 11 fields filled, no change needed.
- **Ashby (3.3)** Linear form — before: AI hung 90 s, then "Form question f1 disappeared" aborted the fill (Ashby redraws
  after the resume autofill). Fixes: a fill whose key vanished re-reads the page and finds the same question by label;
  long Gemini timeout 90 s → 60 s. After: **22 s, all required filled**, resume in the Resume field.
  Also: assist mode names the company from the tab title / board slug (was "jobs.ashbyhq.com" in the cover letter);
  P4 puts a link only into the box for the same site (LinkedIn URL went into "X").
- **Run #6 (accidental "Run both", Naukri Live)**: 3 more Naukri jobs APPLIED (code 200); one chatbot asked for a Google
  Form at a link → Review (needs "Allow company websites").
- **LinkedIn run #7 (Test mode)**: profile read (14 details); 50 found / 49 scored / 4 queued; Deloitte + NuvoRetail
  Easy Apply forms filled through all 4 pages and discarded (WOULD APPLY). Problems found and fixed:
  - every LinkedIn / company page waited the full 30 s page-load timeout (LinkedIn never reaches "complete"; the page
    is usable after ~1.4 s): non-Naukri sites now wait at most 8 s (`NON_NAUKRI_LOAD_WAIT_MS`, `workerTab.ts`)
  - "Easy Apply form did not open" on the first job: a second click after 6 s (`easyApplyActions.ts`)
  - mis-encoded titles ("Developer â Immediate Joiners", bytes E2 80 93 in LinkedIn's own data) repaired (`linkedin/dom.ts`)
  - **page freeze**: an iCIMS page sat at 73 % CPU for 28 min and the run hung. `waitForCondition` ran its check inside
    the MutationObserver; the company form reader re-tags fields → new mutations → endless loop, the timeout never
    fired. Checks now run on a 200 ms timer (`naukri/domHelpers.ts`, shared by Naukri / LinkedIn / company sites).
    Test: `tests/waitForCondition.test.ts`. Likely also behind 5 of 8 LinkedIn search pages timing out (45 s).
  - Greenhouse phone Country picked but reported as failed: the box shows only "+91" → the dialling code counts as proof.
- Flaky Naukri test (`naukriAcpPage`): 10 s limit for a path that waits a real 6 s → 20 s.
- **User's own Chrome, Naukri runs #13 / #14 (debug reports)**: 10 applied in ~2 min, then EVERY application refused
  with code 403009, and still refused 15 min later. Naukri limits bursts. Fixes:
  - ~~8–15 s between applications, 2–4 min break every 10~~ **reverted**: Naukri's own FAQ (naukri.com/faq/job-seeker-apply,
    read in the browser 30 Nov 2026) says "a maximum of 50 jobs in a day and apart from this, there is no limit" -
    a count limit, not a speed limit. Back to no pause (the user's choice).
  - Naukri hard daily ceiling 50 → 500 (`HARD_MAX_DAILY_CAP`): the user applies to more than 50 a day in practice, so
    ApplyPilot no longer caps Naukri itself - it stops only when Naukri says so (quota message / refusal streak).
    LinkedIn keeps its own separate limits (automation detection).
  - 2 refusals in a row → stop applying, refused jobs re-queued once, Naukri applying paused 3 h (`naukriPausedUntil`);
    verified live in run #14 (stopped after 2 instead of burning 14)
  - Naukri page-load timeout no longer fails the job; search depth 25 → 8 pages per keyword (page 15 was housekeeping jobs)
  - Advice: minScore 40 → 60 (low matches get refused more and use the daily quota)
- **LinkedIn run #8 (Test mode)**: 5 Easy Apply forms filled end to end (Scoutit 89, Data Eminence 87, Deloitte 72,
  Meraqui 69, NuvoRetail 65); company step filled Greenhouse forms for Schrödinger and Glean. Fixes:
  - **Hidden-tab throttling**: the worker tab is `visibilityState: hidden` most of the time; Chrome fires chained timers
    at most once a minute there → slow forms, PING timeouts, search timeouts. All waits now start from a fresh
    (MessageChannel) task (`shared/sleep.ts freshTimeout`, used by `sleep` and `waitForCondition`).
  - LinkedIn search reads its cards in one pass, and falls back to LinkedIn's server-rendered results
    (`/jobs-guest/jobs/api/seeMoreJobPostings/search`, same filters/offset) when the tab could not draw them.
  - PING attempts 10 → 20; Easy Apply page that does not advance twice with no message → stop and name the empty
    question (was: 10 loops to the 12-page limit); option clicking uses the reader's option names (aria-labelledby).
  - Open: Greenhouse "Other EADs" / a City typeahead not picked on two boards; LinkedIn "Apply on company site" that
    opens nothing within 15 s.
