# Company-site apply

Implemented as the `COMPANY_APPLYING` step (`src/steps/company/applyCompanySites.ts`). The plan it came from is [EXTERNAL_APPLY_PLAN.md](EXTERNAL_APPLY_PLAN.md).

## Hard rule

Company-site apply is the last step of a run. It starts only after every in-platform apply queue for that run is empty.

| Run | In-platform work that must finish first | Then |
|---|---|---|
| Naukri only | `APPLYING` returns (queue empty, per-run limit, or daily cap) | company-site step |
| LinkedIn only | `LI_APPLYING` returns the same way | company-site step |
| Run both | Naukri run finishes, then the chained LinkedIn run finishes `LI_APPLYING` | company-site step, once, on the LinkedIn run |

`find` mode does not apply anywhere. `apply-now` / `apply-one` stays on the one in-platform job.

## Flow for one job

1. Safety: score ≥ minimum, match reason stored, fresh, passes filters (`safetyProblem`).
2. Duplicate: the same company + title applied in the last 60 days on any site → `already_applied` (`company/policy.ts`).
3. Company URL: saved on the job (`companyUrl`), else re-read from the job page, else the company-site button is clicked and the opened URL kept.
4. Site type (`company/hosts.ts → classifyHost`): a known system (`company/adapters.ts`), any other company website (`generic`), or not a form (`none`).
5. Limits: per site per day (`externalApply.perHostDaily`), per run (`externalApply.maxPerRun`), platform daily cap. One sign-in wall stops that site for the rest of the run.
6. Permission: known systems are fixed host permissions; other sites need the optional `https://*/*` permission granted from Setup.
7. Page loop (`walkSite`): read the page (`company/readApplyForm.ts` + `company/classifyPage.ts`):
   - `job_description` / `apply_choice` → click Apply / Apply manually (`CO_CLICK_APPLY`), follow same tab, new tab, or in-place form;
   - `form` → `fillCompanyPage` then Next / Review / Submit;
   - `success` → `applied` with a saved confirmation;
   - `login` / `otp` / `captcha` / `assessment` → `needs_review` with an action for you;
   - `closed` → `closed`; anything else → stays `external` with the reason.
8. Test mode fills everything and stops at Submit (`dry_run`). Submit is never clicked twice.

## Filling one page (`steps/company/fillCompanyPage.ts`)

1. Resume file first (many sites prefill from it), then read the page again.
2. "Add another" until work-history / education blocks match the resume (max 3 / 2).
3. Each empty question: your saved answer → profile rules (`company/fieldAnswers.ts`) → **one** Gemini call for the rest of the page (P4, `ai/prompts.ts`) → P3 per question for a required one P4 was unsure about → otherwise `needs_review`.
4. Diversity questions never go to the AI (Setup choice: "prefer not to say" by default). Consent boxes only when allowed in Setup. Optional questions need AI confidence ≥ 0.7 or stay empty.
5. An answer that is not one of a dropdown's real choices is chosen again from those choices; never a wrong pick.

## Content script

`entrypoints/company.content.ts` is registered at runtime (not in the manifest). `orchestrator/companyClient.ts` injects it into every frame before each command and sends commands to the frame holding the form (iCIMS, Taleo and embedded Greenhouse use iframes). The reader looks inside open shadow roots (Workday, SuccessFactors).

## Verified against real pages (Nov 2026)

- Greenhouse job-boards form: name, email, phone with its country picker, resume, custom question, Submit.
- Lever apply form: wrapped labels with ✱ required marks, links, multi-choice and yes/no custom questions, 3,000-option university list, how-did-you-hear.
- Workday (NVIDIA): job page → Apply → "Apply manually" chooser → sign-in step without a password box (handed to you).

## Out of scope

- Solving captchas, entering verification codes, taking online tests.
- Creating accounts or storing passwords (you sign in once per site yourself).
- Uploading files other than your resume.
