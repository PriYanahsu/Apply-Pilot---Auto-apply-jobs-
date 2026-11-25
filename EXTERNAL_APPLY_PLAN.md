# External-website apply (AI form filling): plan

Status: **built** (2026-11-26). What shipped and how it works: [COMPANY_SITE_APPLY.md](COMPANY_SITE_APPLY.md).
Not built from this plan: automatic account creation (4.7 option 2, by choice) and cover-letter PDF files (Phase 4).
Cover letters are written into text boxes only.
This plan builds on [COMPANY_SITE_APPLY.md](COMPANY_SITE_APPLY.md) and replaces its "Out of scope: a generic HTML parser for arbitrary career pages" line.

---

## 1. Goal

When a Naukri or LinkedIn job applies on the company's website, ApplyPilot should:

1. Wait until every Naukri and LinkedIn Easy Apply job in the run is done (this rule already exists).
2. Open the company's application page.
3. Read the job description, then read **every question on the form**, page by page.
4. Answer each question from **your application profile** (resume, structured profile, saved answers, AI).
5. Upload the resume (and a cover letter if one is asked for), click Next or Submit, and repeat until the site confirms.
6. Mark the job **applied only when the site shows its own success page**. Otherwise mark it *Needs review* (with the exact question or blocker) or *Manual* (with the reason).

**No external job is silently ignored.** Every external job ends in one of four states, each with a reason you can see: `applied`, `needs_review`, `external` (manual, with a reason), or `failed`.

### Is it possible?

**Yes, for most sites, with limits.** A realistic target:

| Site type | Share of external jobs (estimate) | Expected result |
|---|---|---|
| Greenhouse / Lever / Ashby / Workable / SmartRecruiters / Recruitee / Zoho Recruit / Keka / Darwinbox (single or few pages, no login) | about 40–60% | Fully automatic |
| Workday / SuccessFactors / Oracle (Taleo, ORC) / iCIMS (account needed, many pages) | about 25–40% | Automatic **after you sign in once per company site**. Some pages will still need review. |
| Custom career pages (company's own HTML form) | about 10–20% | Generic AI filler. Works on simple forms, hands off hard ones. |
| Captcha, OTP, email verification, assessments, video interviews | small but real | Always handed to you. These are never bypassed. |

The real percentages depend on **your** jobs. Phase 0 below measures them before we build anything.

---

## 2. Where the code is today

Already built (`src/company/`, `src/steps/company/`, `src/entrypoints/company.content.ts`):

- `COMPANY_APPLYING` step runs **last**, after `APPLYING` / `LI_APPLYING` queues are empty (`company/hosts.ts → appendCompanyStep`).
- Company URL is saved on the job (`Job.companyUrl`). It is resolved by re-reading the job page or clicking through (`applyCompanySites.ts → resolveCompanyUrl / clickThrough`).
- Form reader (`readApplyForm.ts`): visible `input/select/textarea`, labels, radio/checkbox groups, file inputs, errors, the Next/Review/Submit button, success page, login wall, captcha.
- Filler (`applyActions.ts`): text, select, radio, checkbox, simple typeahead, resume upload with `DataTransfer`.
- Answers come from `resolveAnswer()` (saved answers → rules → Gemini P3). It never guesses facts.
- Test mode fills the form and stops before Submit.

**The gap:**

1. `detectAts()` knows only 3 hosts. Every other host is skipped (`continue` in `applyCompanySites`) and left as "Company site". **This is the "ignoring" you see.**
2. The content script runs only on `*.greenhouse.io`, `*.lever.co`, `*.ashbyhq.com` (static `matches`, plus `host_permissions` in `wxt.config.ts`).
3. The reader only sees the plain DOM. It misses **shadow DOM** (Workday, SuccessFactors UI5), **iframes** (iCIMS, Greenhouse embeds, Taleo), and **custom widgets** (react-select, div dropdowns, date pickers, "Add another" experience blocks).
4. A job description page with an "Apply" button is treated as "No application form".
5. The profile (`Facts`) has 13 fields. Real forms ask for 40–80 kinds of fields: address parts, education, each past job, links, work authorization, EEO, and more.
6. Each question costs one Gemini call. A 40-question Workday flow would use the free quota fast.

---

## 3. Architecture: three tiers, one engine

```
COMPANY_APPLYING
  └─ for each external job (after in-platform queues are empty)
       1. Resolve URL      (existing: job page → companyUrl / click-through)
       2. Classify host    → Tier A adapter | Tier B generic | Tier C manual
       3. Get permission   (optional host permission for that origin, asked once)
       4. Inject engine    (chrome.scripting, all frames)
       5. Page loop:
            classify page → [JD page → click Apply] [login → hand off] [form → fill] [success → done]
            read fields (DOM + shadow DOM + iframes) → map answers (one batched AI call per page)
            fill → verify by re-reading → click Next / Submit (Test mode stops here)
       6. Confirm success → applied | needs_review | external(manual) | failed
```

### Tier A: known ATS adapters (best reliability)

An adapter is a **small file of hints**, not a separate engine:

```ts
interface AtsAdapter {
  name: AtsName;
  matchHost(url: URL): boolean;
  formUrl?(url: URL): string;              // e.g. Lever /apply, Ashby /application
  applyButton?: string[];                  // selectors for "Apply" on the JD page
  fieldRoot?: string;                      // where the form lives
  fieldHints?: Record<string, ProfileKey>; // e.g. Workday data-automation-id="legalNameSection_firstName" → firstName
  primaryButtons?: string[];               // Next / Save and continue / Submit
  successSignals: (RegExp | string)[];     // URL or text that proves the application went through
  needsAccount: boolean;
  frames?: 'same' | 'iframe';              // iCIMS / Taleo put the form in an iframe
  shadowDom?: boolean;                     // Workday, SuccessFactors
}
```

Priority order is set by Phase 0 counts. Expected order:

| # | ATS | Host pattern | Why it is hard | Plan |
|---|---|---|---|---|
| 1 | Greenhouse | `boards.greenhouse.io`, `job-boards.greenhouse.io`, `?gh_jid=` on company domains | Embedded iframe on company sites | Exists. Add `gh_jid` detection and the new `job-boards` host. |
| 2 | Lever | `jobs.lever.co` | Simple | Exists |
| 3 | Ashby | `jobs.ashbyhq.com` | React widgets | Exists; add custom dropdowns |
| 4 | **Workday** | `*.myworkdayjobs.com`, `*.wd1..wd12.myworkdayjobs.com` | Account per company, 5–7 pages, "Add another" work/education blocks, custom dropdowns, `data-automation-id` | Biggest win for MNC jobs in India. Needs account hand-off + repeater filling. |
| 5 | SmartRecruiters | `jobs.smartrecruiters.com` | Mostly one page, typeaheads | Easy |
| 6 | Workable | `apply.workable.com` | One page | Easy |
| 7 | Zoho Recruit | `*.zohorecruit.com`, `*.zohorecruit.in` | Common in India; sometimes login | Medium |
| 8 | Darwinbox | `*.darwinbox.in`, `*.darwinbox.com` | Common in Indian enterprises; OTP sometimes | Medium |
| 9 | Keka | `*.keka.com/careers` | Common in Indian SMBs | Medium |
| 10 | iCIMS | `*.icims.com` | Form inside iframe, account | Hard |
| 11 | SAP SuccessFactors | `*.successfactors.com`, `*.sapsf.com`, `career*.sapsf.eu` | UI5 shadow DOM, account | Hard |
| 12 | Oracle Taleo / Recruiting Cloud | `*.taleo.net`, `*.oraclecloud.com/hcmUI/CandidateExperience` | Account, many pages, OTP email | Hard |
| 13 | SAP SmartRecruiters, Jobvite, BambooHR, Recruitee, Teamtailor, Personio, JazzHR, Freshteam, greytHR Recruit, Naukri RMS (`*.naukri.com/...rms`), HirePro, Eightfold (`*.eightfold.ai`), Phenom, Avature | various | Mostly simple to medium | Add when Phase 0 shows they matter |

### Tier B: generic AI filler (any other site)

For a host with no adapter, the same engine runs with **no hints**. It relies on:

- **Semantic field reading**: label, `name`, `id`, `autocomplete` attribute (`given-name`, `email`, `tel`, `address-level2`...), placeholder, `aria-*`, nearby text, and section heading.
- **Batched AI mapping**: one Gemini call per form page that returns, for each field, a profile key or an answer, plus confidence and source.
- **Strict stops**: a required field with confidence below the threshold goes to `needs_review`. Nothing is guessed.

When the generic filler succeeds on a host 3 times, log it as a candidate for a Tier A adapter.

### Tier C: manual hand-off ("Assist mode")

When automation stops (login, OTP, captcha, assessment, unknown widget):

- Leave the tab open with everything already filled kept in place.
- Show the job in **Review → Company sites** with the exact reason ("Workday asks you to sign in on careers.infosys.com").
- Add a **"Fill this page"** button in the side panel. You click Next/Submit yourself, then **"I submitted it"** marks it applied. This also covers sites you already apply to by hand today.

---

## 4. The engine in detail

### 4.1 Permissions (Chrome extension)

- Keep the current fixed `host_permissions` for Naukri, LinkedIn, Gemini, Greenhouse, Lever, Ashby.
- Add **`optional_host_permissions: ["https://*/*"]`**. Ask with `chrome.permissions.request({ origins: ['https://careers.example.com/*'] })` the first time a host is met. This needs a user click, so:
  - Before a run, the side panel shows "Allow ApplyPilot on these N company sites" with one button (one permission prompt for all hosts in the batch).
  - Hosts not allowed stay `external` with reason "Not allowed on this site yet".
- Inject the engine with `chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: [...] })` instead of static `matches`. In WXT, define it as an unlisted script (or `registration: 'runtime'`).
- `allFrames: true` covers cross-origin iframes (iCIMS, Taleo, Greenhouse embeds) as long as the iframe's origin is also permitted. Each frame reports its fields with a `frameId`.

### 4.2 Page classifier

Each loaded page is put into exactly one class. Rules come first; the AI is used only when the rules disagree:

| Class | Signals | Action |
|---|---|---|
| `job_description` | Long text, "Apply" / "Apply now" / "I'm interested" button, few inputs | Save JD text to the job (if better than the Naukri/LinkedIn copy), click Apply, follow new tab or redirect |
| `apply_choice` | "Apply with LinkedIn / Indeed / Autofill with resume / Apply manually" | Prefer "Apply manually" or "Autofill with resume". Never "Apply with LinkedIn" (opens OAuth). |
| `login` / `create_account` | Password field, "Sign in", "Create account" | Tier C hand-off (see 4.7) |
| `otp` / `email_verify` | "Enter the code", 4–6 one-digit inputs | Hand-off |
| `captcha` | reCAPTCHA / hCaptcha / Turnstile iframe | Hand-off (never solved automatically) |
| `form` | Inputs + Next/Submit | Fill loop |
| `review` | Read-only summary + Submit | Check, then Submit (or stop in Test mode) |
| `success` | "Thank you for applying", `/thanks`, adapter `successSignals` | Mark applied |
| `closed` | "This job is no longer available", 404 | Mark `closed` |
| `assessment` | "Start test", HackerRank/HireVue/Mettl links | Hand-off |

### 4.3 Field reader (extends `readApplyForm.ts`)

Walks the page **including open shadow roots and every frame**. For each field it returns:

```ts
interface FormField {
  key: string;            // stable id for this read (data-ap-key)
  frameId: number;
  label: string;          // best label
  section: string;        // nearest heading: "Work Experience 2", "Voluntary Disclosures"
  hints: { name?: string; id?: string; autocomplete?: string; placeholder?: string; automationId?: string };
  kind: 'text' | 'email' | 'tel' | 'number' | 'url' | 'date' | 'month' | 'textarea' | 'richtext'
      | 'select' | 'custom_select' | 'typeahead' | 'radio' | 'checkbox' | 'consent' | 'file' | 'signature';
  options: string[];      // for custom dropdowns: opened, read, closed
  value: string[];
  required: boolean;
  error: string;
  repeaterIndex?: number; // 0,1,2 for "Work experience 1/2/3"
  maxLength?: number;
}
```

Things the current reader misses and must handle:

- **Custom dropdowns** (`role="combobox"`, `role="listbox"`, `aria-haspopup`, react-select, Workday `button[aria-haspopup=listbox]`): open, read the options, close.
- **Date inputs**: native `date`, three separate selects (day / month / year), masked text (`MM/YYYY`), calendar pickers.
- **Phone**: country-code dropdown + number, or one field. Detect and split `+91 98xxxxxxx`.
- **Address**: line 1, city, state, postal code, country. Location typeaheads (Google Places): type the city and pick the first match.
- **Repeaters**: "Add another" for work history and education. Click Add until the count matches your profile (capped at 5 jobs / 3 degrees), then fill each block.
- **Rich text / contenteditable** for cover letters.
- **Consent / privacy checkboxes**: tick only if the text matches an allow-list ("I agree to the privacy policy", "I consent to processing my data"). Anything about background checks, non-compete, or legal attestations → needs review unless you allowed it in Setup.
- **Hidden-until-answered questions**: re-read after each answer that changes the form (e.g. "Are you authorized to work?" → "Do you need sponsorship?").

### 4.4 Answer mapping (AI, batched)

Order per field, first win:

1. **Adapter hint** (`automationId` → profile key). No AI.
2. **`autocomplete` / name / label rule** (`email`, `given-name`, `tel`, `linkedin`, `postal-code`...). No AI. Extends `matching/answerRules.ts`.
3. **Your saved answer** (existing `findSavedAnswer`, source `user`).
4. **One Gemini call per page** (new prompt **P4-form-map**) with: compact field list (label, kind, options, section, required), the application profile as JSON, the job title/company and a JD summary. It returns per field `{ key, answer, source: 'profile'|'resume'|'generated'|'unknown', confidence }`.
5. Fields still unknown and **required** → re-check with the full resume once (same as `resolveAnswer` does today) → else `needs_review`.

Rules for P4 (same spirit as P3):

- Facts (dates, CTC, degrees, employers, numbers, IDs) come **only** from the profile or resume. Otherwise `unknown`.
- Choice fields must return an option copied exactly; checked with `bestOptionMatch`.
- Free text ("Why do you want to join X?", cover letter) may be `generated`, using the JD and your resume, within `maxLength`. Generated answers are **never** saved as reusable facts.
- EEO / diversity questions use your Setup choice (default: "I prefer not to say" / "Decline to self-identify").

This turns about 40 calls into about 5–8 per Workday application, which matters on the free Gemini tier. Keep P3 as the per-question fallback.

### 4.5 Filler and verification

- Fill in DOM order with small human-like delays (existing `fillText`, `humanClick`), dispatching `input`, `change`, `blur` so React/Angular/UI5 notice.
- After filling a page, **re-read every field** and compare. A value the site cleared or rejected gets one retry, then `needs_review` naming that field.
- Upload the resume first and re-read (Lever, Greenhouse, Workday, SmartRecruiters prefill from it, and those values stay unless wrong).
- A cover-letter file field gets a PDF built from the generated letter (optional, Phase 4), or is skipped if not required.

### 4.6 Submit and confirmation

- Test mode: fill everything, stop at Submit (existing behaviour). Log "WOULD APPLY".
- Live: click Submit **once**. Never click it twice (existing rule). Wait up to 20 s for a success signal.
- Success → `applied` and save a confirmation snapshot (URL + heading) on the job.
- No success → `failed` with "Submitted but no confirmation – check by hand". Never `applied` without proof.

### 4.7 Logins and accounts (Workday, SuccessFactors, Taleo, iCIMS, Oracle)

Recommended approach, safest first:

1. **Default: you sign in once.** The job goes to Review as "Sign in to *careers.company.com*". You sign in (or create the account) in that tab and press **Resume**. The site keeps you signed in through its cookies, and later jobs on the same tenant run automatically.
2. **Optional, off by default: create accounts automatically** with your email and a per-site generated password, stored only in `chrome.storage.local`. Account creation usually needs **email verification**, so it still stops for you once. We do not recommend storing passwords. If you turn it on, the password is shown to you so you can keep it in your password manager.
3. Never read your Gmail to fetch codes, never solve captchas, never bypass OTP.

### 4.8 Safety rules (unchanged plus new)

- Company sites run only after in-platform queues are empty, only in `full`/`apply` runs.
- Same score, freshness and filter checks as today (`safetyProblem`).
- **Cross-site duplicate check**: before applying, look for an `applied` job with the same company + normalized title in the last 60 days (the same job is often on both Naukri and LinkedIn).
- Per-host pacing: at most 3 applications per company domain per day; 8–15 s between applications (existing `COMPANY_DELAY_BETWEEN_APPLIES_MS`).
- Max pages per application: raise `COMPANY_MAX_FORM_PAGES` to 12 for Workday/Oracle.
- Snapshot the page HTML (Debug → Snapshots) whenever a page stops the flow, so adapters can be fixed from real pages.

---

## 5. Your application profile: what to set up

Today ApplyPilot keeps 13 facts. External forms need much more. The new **Application profile** in Setup is filled **automatically from your resume + Naukri + LinkedIn first**, then you fill only the gaps. Setup shows a **completeness meter** and lists the gaps that blocked real applications ("3 jobs stopped at *Do you require visa sponsorship?*").

Proposed `ApplicationProfile` (extends `Facts`). ✅ = can be read from resume/profiles; ✍️ = you set it once.

### 5.1 Identity and contact
| Field | Source | Notes |
|---|---|---|
| First name, middle name, last name | ✅ | Many forms split the name. Today only `fullName` exists. |
| Preferred name | ✍️ | |
| Email | ✅ | |
| Phone country code, phone number | ✅ | Store `+91` and the 10 digits separately. |
| Alternate phone | ✍️ | optional |

### 5.2 Address
| Field | Source |
|---|---|
| Address line 1 / 2 | ✍️ |
| City, state, postal code (PIN), country | ✅ city; ✍️ rest |
| Current location (city) | ✅ (exists) |
| Preferred locations | ✅ (exists) |

### 5.3 Links
LinkedIn URL ✅, GitHub ✍️, portfolio / personal site ✍️, other (Behance, Kaggle, LeetCode) ✍️.

### 5.4 Work authorization and legal
| Field | Example |
|---|---|
| Countries you are authorized to work in | India |
| Need visa sponsorship now / in future (per country) | No (India), Yes (US) |
| Citizenship / nationality | Indian |
| Willing to undergo background check | Yes |
| Previously worked at this company? | handled per job: checked against your work history |
| Relatives working at the company / conflict of interest | ✍️ default "No" only if you confirm it |
| Criminal record, government employment questions | **Always Needs review** unless you set an answer |

### 5.5 Work history (structured, per job)
Title, company, location, start month/year, end month/year or current, **description bullets**, skills used, employment type (full-time/contract), reason for leaving (✍️, optional).
Read ✅ from the resume (`WorkEntry` already has title, company, dates, skills; **add** location, description, employment type).

### 5.6 Education (structured, per degree), new
Degree (B.Tech, MCA...), field of study, institution, university/board, start and end year, grade (CGPA or %, and scale), 10th and 12th board, year and % (very common on Indian forms). ✅ from resume where present.

### 5.7 Skills, certifications, languages
Skills with years ✅ (exists), certifications with issuer and year ✅, languages with proficiency (read/write/speak) ✍️.

### 5.8 Compensation and availability
| Field | Notes |
|---|---|
| Current CTC (fixed, variable, total) and currency | exists as one number; split it |
| Expected CTC (number and "negotiable" yes/no) | exists |
| Notice period (days), serving notice yes/no, last working day | exists as days; add the rest |
| Earliest start date | derived from notice period |
| Current employer, current title | ✅ |

### 5.9 Preferences
Relocate, remote / hybrid / onsite, shifts (night/rotational), travel %, work from office days, employment types accepted. Partly exists through `autoAnswerPreferences`.

### 5.10 Diversity / EEO (voluntary)
Gender, disability, veteran status, ethnicity (US forms), pronouns. **Default for each: "Prefer not to say"**, unless you choose otherwise. Gender already exists.

### 5.11 Documents
| Document | Notes |
|---|---|
| Resume PDF | exists (`resumeFileData`). Keep it under 5 MB, named `Firstname_Lastname_Resume.pdf`. |
| Cover letter | template ✍️ + AI tailored per job (Phase 4) |
| Photo | ✍️ optional, some Indian portals ask |
| Transcripts / certificates | not stored; required → Needs review |

### 5.12 Answer bank (free-text answers you approve once)
"Tell us about yourself", "Why are you looking for a change?", "Greatest strength", "How did you hear about us?" (default: "LinkedIn" / "Naukri" from the job's platform), "Salary expectations explanation". The AI may **tailor** these per job from your approved base text; it may not change facts.

### 5.13 Never stored, never filled
Passwords (unless you enable 4.7 option 2), Aadhaar, PAN, passport number, bank details, date-of-birth based ID checks. A required field asking for these → **Needs review**.

---

## 6. Data and code changes

| Area | Change |
|---|---|
| `db/types.ts` | `ApplicationProfile` (section 5); `Job.companyHost`, `Job.atsName`, `Job.externalReason`, `Job.confirmation`; new status reason values. `Settings.externalApply = { enabled, tiers: {adapters, generic}, allowedHosts, eeoDefault, consentAllowList, autoCreateAccounts:false }` |
| `db/database.ts` | Dexie version bump + migration: build `ApplicationProfile` from existing `Facts` and `WorkEntry`. |
| `ai/profilePrompts.ts` | P1 extended to read education, work descriptions, links, certifications, name parts. |
| `ai/prompts.ts` | New **P4-form-map** (batched field mapping), **P5-page-classify** (only when rules disagree), **P6-cover-letter** (Phase 4). |
| `company/hosts.ts` | `detectAts` → adapter registry; `gh_jid` and `myworkdayjobs` detection; `classifyHost(url) → 'adapter' \| 'generic' \| 'manual'`. |
| `company/adapters/*.ts` | One file per ATS (section 3). |
| `company/readApplyForm.ts` | Shadow DOM, frames, custom selects, dates, repeaters, sections, `autocomplete` hints. |
| `company/applyActions.ts` | Fillers for custom select, date variants, phone split, repeaters, contenteditable, consent. |
| `company/classifyPage.ts` | New (section 4.2). |
| `steps/company/applyCompanySites.ts` | Stop skipping non-ATS hosts; route by tier; permission check; JD → Apply click; per-host pacing; cross-site duplicate check. |
| `steps/company/fillCompanyPage.ts` | Use batched P4 instead of one `resolveAnswer` per field; keep `resolveAnswer` as fallback. |
| `entrypoints/company.content.ts` | Becomes a runtime-injected script (no static `matches`), with `frameId` in every reply. |
| `wxt.config.ts` | `optional_host_permissions: ['https://*/*']`. |
| Side panel | Setup → **Application profile** (with completeness meter); Jobs → **Company site** grouped by host with tier and reason; Review → "Sign in needed" list; **Fill this page** / **I submitted it** buttons. |
| Debug | **Company host report**: count of external jobs per host and outcome (Phase 0). |

---

## 7. Phased roadmap

### Phase 0: measure (½ day)
- Add the **Company host report** to Debug: every `external` job grouped by host → count, detected ATS, last reason.
- Run a few Find-only runs on Naukri and LinkedIn. Export the report.
- **Decide adapter order from real counts.** This is how we make sure no common site is missed.

### Phase 1: profile (2–3 days)
- `ApplicationProfile` type, migration, P1 extension, Setup UI with completeness meter.
- Rule mappings for the `autocomplete` / name / label fields in section 5.
- Tests: profile extraction on 2–3 real resumes (sanitized).

### Phase 2: engine upgrade (4–6 days)
- Runtime injection + optional permissions + all-frames.
- Page classifier, JD → Apply click, shadow DOM/iframe reader, custom selects, dates, phone, repeaters.
- Batched P4 mapping, verify-after-fill.
- Stop skipping unknown hosts: route to Tier B (generic) in **Test mode only** at first.
- Tests: jsdom fixtures of saved real pages for Greenhouse, Lever, Ashby (existing), plus 3 custom career pages.

### Phase 3: top adapters (1–2 days each)
In Phase 0 order. Expected: Workday → SmartRecruiters → Workable → Zoho Recruit → Darwinbox → Keka → iCIMS → SuccessFactors → Oracle/Taleo.
Each adapter ships with: a saved fixture of each form page, a parser test, success-signal test, and one live Test-mode run.

### Phase 4: assist mode and quality (2–3 days)
- "Fill this page" / "I submitted it" for manual sites.
- Tailored cover letter (P6) and answer-bank tailoring.
- Cross-site duplicate check, per-host pacing, confirmation snapshots.

### Phase 5: go live gradually
- Generic tier Live only after 10 Test-mode runs with no wrong answers in the logs.
- Start with **Max company applies per run = 2**.

---

## 8. Coverage checklist ("don't miss any external website")

- [x] Every external job has `companyUrl`, or a reason why it could not be found.
- [x] Every host is classified: adapter, generic, or manual. None are silently skipped.
- [ ] Debug host report reviewed after each week; any host with ≥3 jobs and no adapter becomes a candidate. (Report built: Debug → Company sites by website. Reviewing it is ongoing.)
- [x] Redirect chains followed: Naukri/LinkedIn `?url=`, short links, `gh_jid` on company domains, career pages that open the ATS in a new tab or iframe.
- [x] "Apply with LinkedIn/Indeed" choices avoided in favour of the manual form.
- [x] Every stop (login, OTP, captcha, assessment, unknown widget, low-confidence answer) lands in Review with the exact reason.
- [x] `applied` only with a success signal; a snapshot is saved as proof.

## 9. Risks and limits (be honest)

- **Site terms**: some ATS and employers forbid automated submissions. Keep the pace slow and the volume low, and Test mode first.
- **Wrong answers are worse than no answer**: a bad application can hurt you with that employer. The confidence threshold and "never invent facts" rule stay strict.
- **Sites change**: adapters break. Snapshots + fixtures + the Debug report make fixes fast, but they are ongoing work.
- **Gemini free quota**: batched mapping is required. Multi-page Workday flows still cost about 5–8 calls each.
- **Captchas, OTP, email verification and assessments** will always need you.

---

## Sources

- India ATS usage (vendor lists, not neutral): [Darwinbox – recruitment software in India](https://darwinbox.com/blog/best-recruitment-software-in-india), [factoHR – ATS in India 2026](https://factohr.com/best-applicant-tracking-software-india/), [Zappyhire – ATS in India 2026](https://www.zappyhire.com/blog/top-applicant-tracking-system-ats-in-india), [Capterra India – ATS](https://www.capterra.in/directory/30060/applicant-tracking/software)
- Global ATS share: [ResumeGeni – ATS market share 2026](https://resumegeni.com/research/ats-market-share-2026), [SHRM – Workday top choice of Fortune 500](https://shrm.org/topics-tools/news/talent-acquisition/workdays-ats-top-choice-fortune-500), [iCIMS – Apps Run The World 2025](https://www.icims.com/company/newsroom/appsruntheworld2025/), [Geekflare – ATS statistics 2026](https://geekflare.com/guides/ats-stats/)
