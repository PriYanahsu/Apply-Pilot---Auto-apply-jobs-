# ApplyPilot – UI / UX Overhaul Plan

Goal: make every feature easy to find, easy to understand, and easy to customise, while the run itself stays
fully automatic. This plan covers every screen and setting in the side panel (`src/entrypoints/sidepanel/`)
and every field in `Settings` (`src/db/types.ts`, defaults in `src/config.ts`).

Nothing in the automation engine (steps/, naukri/, linkedin/, company/, orchestrator/) needs to change
except where noted.

---

## 1. What the UI looks like today (audit)

| Area | File(s) | What's wrong for the user |
|---|---|---|
| Tabs | `App.tsx` | 4 main tabs + "More" (Answers, Data, Debug). Answers and Review are the same idea but split up. Debug mixes user settings (Test mode) with developer tools. |
| Run tab | `RunTab.tsx`, `run/*` | Too many choices on one card: Find & Apply, Run both, Find only, Apply queued, Start fresh, 4 number boxes, the AI/manual switch, and a long paragraph of text. A new user can't tell which button to press. |
| Setup tab | `SetupTab.tsx`, `setup/*` | One very long page with 5 numbered sections. |
| Saving | `SetupTab.tsx` | **Two different save behaviours.** API key, skills, target roles and answer mode save straight away; keywords, filters, details and company-site settings only save when you press "Save settings" at the bottom. Easy to lose changes. |
| Settings spread out | many | Test/Live is in both Run **and** Debug. Limits are on Run. The answer mode is on Run. "Answer willing-to questions with Yes" sits inside "Your details". The daily auto-run time sits inside "Jobs to look for". |
| Shared vs per-site | `platform.ts` | Job titles, cities and details are **shared** by Naukri and LinkedIn; Test/Live, score and limits are **per site**. Nothing on screen says which is which. |
| Hidden setting | `config.ts:172` | `linkedin.easyApplyOnly` has **no control in the UI**. |
| Wrong text | `run/RunCards.tsx:880` | The LinkedIn notice says "Easy Apply only", but the default is `easyApplyOnly: false`. |
| Naukri-only control shown on LinkedIn | `SearchSettingsSection.tsx` | "Skip when Naukri's match score shows ✗" also appears when LinkedIn is selected. |
| Naukri wording everywhere | `labels.ts:194`, `DataTab.tsx:34`, `ResumeProfileSection.tsx:637` | "Confirmed applied on Naukri", the `naukri-jobs-*.csv` file name, and "Naukri says…" in conflicts, even on LinkedIn. |
| `NextStep` | `SetupTab.tsx` | Two different steps are both called "Step 2". |
| Your details | `FactsSection.tsx` | 35 boxes in one long list. |
| Lists | `ListInput.tsx` | Comma-separated text boxes for titles, cities, skip words and companies. Easy to get wrong; you can't remove one item easily. |
| Numbers | `RunTab.tsx`, `ExternalApplySection.tsx` | Run limits save silently when you click away. Company-site numbers use `Number(value)`, so an empty box becomes `0`. |
| Pop-ups | 4× `confirm()` | Chrome's own pop-up dialogs. They look out of place, and the Chrome automation can't use them. |
| Jobs tab | `JobsTab.tsx`, `JobCard.tsx` | 9 filter chips that scroll sideways. "Good matches" really means "scored", including low scores. Skip and Mark applied happen at once, with no undo. |
| Answers tab | `AnswersTab.tsx` | You can't add an answer yourself or filter by source (You / AI / Rule). Delete has no undo. |
| AI models | `GeminiSection.tsx` | The model list is a raw text box with one model per line. |
| Readability | everywhere | Lots of 9–10px text. Help text is long paragraphs, not short hints. |
| Dead field | `types.ts:77` | `pagesPerSearch` isn't used any more. |

---

## 2. New structure

### 2.1 Header (always visible)
- ApplyPilot logo · **Naukri | LinkedIn** switch (as now)
- Today's progress bar `12 / 40`
- **Mode pill** (Test / Live), now clickable. Turning Live on asks first, inside the panel (not a Chrome pop-up).

### 2.2 Tabs: 4 tabs, no "More" menu

| Tab | Contains |
|---|---|
| **Home** | Status, one Start button, live progress, activity |
| **Jobs** | All jobs, simpler filters |
| **Inbox** | Jobs that need you (was Review) + **Saved answers** (was the Answers tab) as a second view |
| **Settings** | Everything you can change, split into clear sections (below) |

### 2.3 Home (was Run)
```
┌──────────────────────────────────────┐
│ ● Ready to apply on Naukri           │  ← or "Finish setup (2 of 4)" / "Running…" / "Paused: reason"
│                                      │
│ [ ▶ Find & Apply            ▾ ]      │  ← one big button; ▾ = Find only · Apply queued · Both sites
│                                      │
│ Up to 100 jobs · apply at ≥70% ·     │  ← one line summing up the limits
│ 10 per run · 40 per day   [Edit]     │     [Edit] → Settings › Applying
│ Screening answers: AI  [Change]      │
└──────────────────────────────────────┘
  Current run: steps ✓ · counters · Pause / Stop
  Activity (collapsed to 8 lines)
  "Start fresh" moves to the ⋯ menu on the run card
```
- The setup checklist stays at the top until setup is done, and each item links to the right Settings section.
- The "other site is running" card stays as it is.

### 2.4 Settings: sections, each saves on its own
Left: a short list of sections (they become accordions on a narrow panel). Every setting has a small tag:
**Both sites**, **Naukri**, or **LinkedIn**.

1. **Get started**: guided setup with 4 steps. Shown only until setup is complete.
2. **Profile**
   - Resume (upload / paste) · Read my <site> profile · progress
   - Target roles and skills (chip editor, source colours)
   - Your details, in folders: *Basics* (name, email, phone, location), *Job & pay* (experience, CTC, notice),
     *Application forms* (address, links, work rights), *Diversity* (closed by default).
     Shows "12 / 13 ready for company forms" with **Fill the missing ones** to jump to the first empty box.
3. **Job search** (both sites): job titles (chips with suggestions from your resume), cities (chips), experience,
   posted within, skip title words, skip companies.
   - *Naukri only:* skip when Naukri's match score shows ✗
   - *LinkedIn only:* **Easy Apply jobs only** (new control for `linkedin.easyApplyOnly`)
4. **Applying** (per site): Test / Live, minimum match score, jobs to find, applies per run, applies per day.
   - **Presets:** Careful / Balanced / Fast. Each one fills in the numbers above. Change any number and it
     shows "Custom".
   - Screening questions: AI answers / I'll answer
   - Answer "willing to…" questions with Yes
   - Auto-run every day at… (time picker + on/off)
5. **Company websites**: on/off, any website (with the permission button), per run, per website per day,
   diversity questions, privacy boxes, About me, Cover letter (Write with AI), Fill this page.
6. **AI (Gemini)**: API key with show/hide and a **Test** button that gives a ✓ or ✗ straight away. The model
   list becomes a list you can reorder (↑ ↓ ✕, + Add, Reset).
7. **Data & backup**: backup, restore, export CSV (file named after the site), clear data.
8. **Troubleshooting** (closed by default): copy debug report, copy company-site report, record AI calls,
   run one step, logs, snapshots, AI calls. Test mode is **removed** from here, because it now lives in one place.

### 2.5 Jobs
- Filters cut from 9 to 5: **To apply** (queued, plus scored at or above the threshold) · **Applied** ·
  **Needs you** · **Skipped** · **All**. A "More filters" control keeps the detailed statuses.
- Cards: same content, but the score breakdown moves to a small "i" button.
- **Skip** and **Mark applied** show a "Done · Undo" message at the bottom for 5 seconds.
- "Re-check on Naukri" moves into a ⋯ menu.

### 2.6 Inbox (Review + Answers)
- **Needs you**: as now, plus a **Skip this job** button and a counter ("3 waiting").
- **Saved answers**: search, filter by source (You / AI / Rule), **+ Add answer**, and Undo after delete.

---

## 3. One way of saving: automatic

- Every setting saves on its own about 600 ms after you stop typing, and lists save when you leave the box.
  Each section shows a small **"Saved ✓"** label.
- The big "Save settings" button and the draft logic in `SetupTab.tsx` (`formSettings`, `savedFormRef`,
  the profile-merge effect) are removed. That deletes a whole class of "my change was lost" bugs.
- After a save that affects the daily schedule, `UPDATE_DAILY_ALARM` is sent automatically.
- Number boxes are checked as you type, out-of-range values show an error under the box, and an empty box
  never turns into 0.

New hook: `useSetting(path)` → `[value, setValue, status]` reads and writes one field with `saveSettings`
(deep-merges `linkedin` / `externalApply` / `profileEdits`).

---

## 4. A settings list that drives the screens

New file `src/entrypoints/sidepanel/settings/schema.ts`. It describes every setting once:

```ts
{ path: 'maxJobAgeDays', section: 'search', scope: 'both', label: 'Posted within',
  hint: 'Newer posts have fewer applicants.', type: 'select', options: [1,2,3,5,7], format: d => `${d} days` }
{ path: 'linkedin.easyApplyOnly', section: 'search', scope: 'linkedin', type: 'toggle', label: 'Easy Apply jobs only' }
{ path: 'minScore | linkedin.minScore', section: 'applying', scope: 'per-site', type: 'number', min: 0, max: 100 }
```

A `<SettingField>` component draws any field from the list (label, site tag, hint, input, error, saved state).
Adding a new setting later is then **one line** in the list plus the default in `config.ts`.
Sections with special content (resume, skills, details, model list, company texts) still use their own
components, built from the same parts.

Optional later step (needs a data migration in `getSettings`): move Naukri's top-level `dryRun / minScore /
maxNewJobsPerRun / maxAppliesPerRun / dailyCap` into `settings.naukri` so both sites have the same shape,
then remove `platformLimits` special-casing. Also remove the unused `pagesPerSearch`.

---

## 5. Shared UI parts to add (`ui.tsx`)

| Part | Replaces |
|---|---|
| `ConfirmDialog` (in the panel, can't be skipped by mistake) | the 4 `confirm()` calls |
| `Toast` with Undo | silent Skip / Mark applied / Delete answer |
| `ChipInput` (type, Enter to add, × to remove, paste a comma list) | `ListInput` comma text boxes |
| `NumberField` (min/max, inline error, no 0-on-empty) | raw `type=number` inputs |
| `SegmentedControl` | the hand-made AI/manual switch and site switch styles |
| `ScopeTag` (Both / Naukri / LinkedIn) | — (new) |
| `SaveStatus` ("Saving…" / "Saved ✓" / "Couldn't save") | the sticky Save bar |
| `InfoHint` (ⓘ with a short pop-up) | long grey paragraphs |
| `Accordion` | ad-hoc `<details>` blocks |
| `Menu` (⋯) | the More dropdown, Start fresh, Re-check |

Look: smallest text 11px (most text 12–13px), one spacing scale, keep the per-site brand colours, and make
sure every icon button has a label for screen readers.

---

## 6. Wording fixes (done in phase 1)
- `labels.ts`: make the status hints site-neutral ("Confirmed applied on the job site").
- `RunCards.tsx` LinkedIn notice: use the real `easyApplyOnly` value and `LINKEDIN_HARD_MAX_DAILY_CAP`
  instead of the typed-in "50".
- `ResumeProfileSection.tsx` conflict text: name the right site.
- `DataTab.tsx`: file name `applypilot-<site>-jobs-<date>.csv`.
- `SetupTab.tsx` NextStep: number the steps 1-2-3-4 correctly (this goes into the Get started section).

---

## 7. Order of work

| Phase | What | Visible change | Risk |
|---|---|---|---|
| **0. Groundwork** | Section 5 parts, `useSetting` autosave hook, settings list skeleton, tests for both | none | low |
| **1. Quick fixes** | Section 6 wording, `easyApplyOnly` toggle, hide Naukri-only controls on LinkedIn, `NumberField` everywhere, replace `confirm()` | small | low |
| **2. Settings** | New Settings tab with 8 sections and autosave; remove the Save bar and draft logic; move Test/Live, limits, answer mode and auto-run here; remove Test mode from Debug | large | medium (all settings move, but stay in the same DB fields, so no data migration) |
| **3. Home** | One Start button with a mode menu, one-line limits summary, ⋯ menu, setup checklist links to sections | large | low |
| **4. Jobs + Inbox** | 5 filters, Undo messages, merge Answers into Inbox, Add answer, Skip job | medium | low |
| **5. Get started + presets** | 4-step guided setup, Careful/Balanced/Fast presets | medium | low |
| **6. Polish** | Text sizes, screen-reader labels, empty states, dark mode (optional), optional `settings.naukri` migration | small | medium (only the migration) |

Each phase ships on its own: `npm run lint && npm test && npm run build`, then load `.output/chrome-mv3`
and click through Naukri and LinkedIn in **Test mode**.

## 8. Tests
- Keep `tests/sidepanelRender.test.ts` passing; extend it to draw each Settings section for both sites.
- New: `useSetting` saves nested fields without overwriting the others (`linkedin`, `externalApply`).
- New: every list entry's `path` exists in `DEFAULT_SETTINGS` (catches settings the UI doesn't show, like
  `easyApplyOnly` was).
- New: `NumberField` limits values and never saves `0` from an empty box.
- New: Naukri-only fields are hidden when LinkedIn is selected, and LinkedIn-only fields when Naukri is.

## 9. Not in scope
- How jobs are searched, scored, applied or answered (engine code).
- New job sites.
- Anything that sends data off the machine: data stays in the browser's own database (IndexedDB), as now.
