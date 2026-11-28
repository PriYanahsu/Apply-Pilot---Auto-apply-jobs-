/**
 * FILE: shared/messages.ts
 * WHAT: Every message sent between side panel <-> background <-> content script, with Zod schemas
 *       for the data the content script sends back (it reads a website, so we never trust it blindly).
 * CALLED BY: entrypoints/*, orchestrator/contentClient.ts, sidepanel tabs.
 * IF IT BREAKS: a "Bad reply" error means the content script returned a shape that doesn't match below.
 */
import { z } from 'zod';
import type { Platform, Run, StepName } from '../db/types';
import type { AppErrorCode } from './errors';

// ---------- Errors ----------
export type ErrorCode = AppErrorCode;

export interface PageSnapshot {
  url: string;
  title: string;
  html: string;
  evidence?: string;
}

export interface CommandError {
  code: ErrorCode;
  message: string;
  selectorKey?: string;
  snapshot?: PageSnapshot;
}

export type CommandResult<T> = { ok: true; data: T } | { ok: false; error: CommandError };

// ---------- Background -> content script ----------
export type ContentCommand =
  | { type: 'PING' }
  | { type: 'SCRAPE_SEARCH_PAGE' }
  | { type: 'SCRAPE_JOB_DETAIL' }
  | { type: 'SCRAPE_PROFILE' }
  | { type: 'CLICK_APPLY' }
  | { type: 'CLICK_COMPANY_SITE' }
  | { type: 'READ_ACP_LINK' }
  | { type: 'READ_OPENED_ADDRESS' }
  | { type: 'READ_JOB_API_LINK'; jobId: string }
  | { type: 'DETECT_APPLY_RESULT'; timeoutMs: number }
  | { type: 'READ_CHATBOT' }
  | { type: 'ANSWER_CHATBOT'; answer: string | string[]; inputType: ChatInputType; send: boolean }
  | { type: 'WAIT_CHATBOT_CHANGE'; previousQuestion: string; timeoutMs: number };

export const searchCardSchema = z.object({
  jobId: z.string().min(1),
  url: z.string(),
  title: z.string(),
  company: z.string(),
  location: z.string(),
  experienceText: z.string(),
  salaryText: z.string(),
  skills: z.array(z.string()),
  description: z.string(),
  postedText: z.string(),
  easyApply: z.boolean().optional(), // LinkedIn only: the card says "Easy Apply"
});
export type SearchCard = z.infer<typeof searchCardSchema>;

export const searchPageSchema = z.object({ cards: z.array(searchCardSchema) });

export const applyTypeSchema = z.enum(['naukri', 'external', 'already_applied']);

export const jobDetailSchema = z.object({
  title: z.string(),
  company: z.string(),
  description: z.string(),
  skills: z.array(z.string()),
  postedText: z.string(),
  experienceText: z.string(),
  role: z.string(),
  industry: z.string(),
  education: z.string(),
  location: z.string(),
  preferredSkills: z.array(z.string()),
  // Naukri's own "Job match score" (logged in only), e.g. { 'keyskills': false, 'location': true, 'work experience': true }
  naukriMatch: z.record(z.string(), z.boolean()),
  applyType: applyTypeSchema,
  companyUrl: z.string().optional(),
});
export type JobDetail = z.infer<typeof jobDetailSchema>;

export const naukriProfileSchema = z.object({
  name: z.string(),
  headline: z.string(),
  keySkills: z.array(z.string()),
  itSkills: z.array(z.object({ name: z.string(), years: z.number().optional() })),
  employmentText: z.string(),
  totalExperienceYears: z.number().optional(),
  currentLocation: z.string(),
  preferredLocations: z.array(z.string()),
  currentCtcLpa: z.number().optional(),
  expectedCtcLpa: z.number().optional(),
  noticePeriodDays: z.number().optional(),
  phone: z.string(),
  fullText: z.string(),
});
export type NaukriProfile = z.infer<typeof naukriProfileSchema>;

export const applyResultSchema = z.object({
  result: z.enum(['applied', 'chatbot', 'external', 'daily_limit', 'unknown']),
  detail: z.string(),
});
export type ApplyResult = z.infer<typeof applyResultSchema>;

export const chatInputTypeSchema = z.enum(['text', 'radio', 'checkbox', 'chips', 'dropdown']);
export type ChatInputType = z.infer<typeof chatInputTypeSchema>;

export const chatbotStateSchema = z.object({
  state: z.enum(['question', 'success', 'closed']),
  question: z.string(),
  inputType: chatInputTypeSchema,
  options: z.array(z.string()),
  drawerHtml: z.string().optional(), // only from READ_CHATBOT: saved to Debug > Snapshots if answering fails
});
export type ChatbotState = z.infer<typeof chatbotStateSchema>;

export const emptySchema = z.object({}).passthrough();

// ---------- Background -> LinkedIn content script ----------
export type LinkedInCommand =
  | { type: 'LI_PING' }
  | { type: 'LI_SCRAPE_SEARCH_PAGE' }
  | { type: 'LI_SCRAPE_JOB' }
  | { type: 'LI_SCRAPE_PROFILE' }
  | { type: 'LI_OPEN_EASY_APPLY' }
  | { type: 'LI_READ_FORM' }
  | { type: 'LI_FILL_FIELD'; key: string; kind: EasyApplyField['kind']; answer: string[] }
  | { type: 'LI_SELECT_NEWEST_RESUME' }
  | { type: 'LI_CLICK_PRIMARY'; allowSubmit: boolean }
  | { type: 'LI_WAIT_FORM_CHANGE'; previousSignature: string; timeoutMs: number }
  | { type: 'LI_DISCARD' }
  | { type: 'LI_CLOSE_DONE' }
  | { type: 'LI_CLICK_EXTERNAL' };

export type CompanyCommand =
  | { type: 'PING' }
  | { type: 'CO_READ_FORM' }
  | { type: 'CO_DESCRIBE_PAGE' }
  | { type: 'CO_WAIT_READY'; timeoutMs: number }
  | { type: 'CO_FILL_FIELD'; key: string; kind: CompanyField['kind']; answer: string[] }
  | { type: 'CO_READ_OPTIONS'; key: string }
  | { type: 'CO_UPLOAD_RESUME'; key: string; fileName: string; dataUrl: string }
  | { type: 'CO_CLICK_PRIMARY'; allowSubmit: boolean }
  | { type: 'CO_CLICK_APPLY' }
  | { type: 'CO_CLICK_ADD'; key: string }
  | { type: 'CO_WAIT_FORM_CHANGE'; previousSignature: string; timeoutMs: number };

export type AnyContentCommand = ContentCommand | LinkedInCommand | CompanyCommand;

export const linkedInJobDetailSchema = z.object({
  title: z.string(),
  company: z.string(),
  location: z.string(),
  postedText: z.string(),
  description: z.string(),
  applyType: z.enum(['easy_apply', 'external', 'already_applied', 'closed']),
  companyUrl: z.string().optional(),
});
export type LinkedInJobDetail = z.infer<typeof linkedInJobDetailSchema>;

export const easyApplyFieldSchema = z.object({
  key: z.string(),
  label: z.string(),
  kind: z.enum(['text', 'number', 'textarea', 'select', 'radio', 'checkbox', 'typeahead', 'resume']),
  options: z.array(z.string()),
  value: z.array(z.string()),
  required: z.boolean(),
  error: z.string(),
});
export type EasyApplyField = z.infer<typeof easyApplyFieldSchema>;

export const easyApplyFormSchema = z.object({
  open: z.boolean(),
  done: z.boolean(),           // LinkedIn says "Application sent"
  limitReached: z.boolean(),   // LinkedIn says the daily Easy Apply limit is reached
  progress: z.string(),        // "2/7 pages"
  fields: z.array(easyApplyFieldSchema),
  primaryButton: z.enum(['submit', 'review', 'next']).nullable(),
  errors: z.array(z.string()),
  signature: z.string(),       // changes when the form moves to another page
});
export type EasyApplyForm = z.infer<typeof easyApplyFormSchema>;

/** A question on a company-website form. More kinds than Easy Apply, plus where it sits and the HTML hints. */
export const companyFieldSchema = z.object({
  key: z.string(),
  label: z.string(),
  kind: z.enum([
    'text', 'number', 'textarea', 'select', 'radio', 'checkbox', 'typeahead', 'resume',
    'email', 'tel', 'url', 'date', 'month', 'custom_select', 'consent', 'richtext',
  ]),
  options: z.array(z.string()),
  value: z.array(z.string()),
  required: z.boolean(),
  error: z.string(),
  section: z.string(),          // nearest heading: "Work Experience 2", "Voluntary Disclosures"
  hints: z.string(),            // autocomplete / name / id / data-automation-id / placeholder, lowercase
  placeholder: z.string(),
  maxLength: z.number().optional(),
});
export type CompanyField = z.infer<typeof companyFieldSchema>;

export const companyPageKindSchema = z.enum([
  'form', 'job_description', 'apply_choice', 'login', 'otp', 'captcha', 'success', 'closed', 'assessment', 'unknown',
]);
export type CompanyPageKind = z.infer<typeof companyPageKindSchema>;

export const companyFormSchema = z.object({
  page: companyPageKindSchema,
  open: z.boolean(),
  done: z.boolean(),
  blocked: z.enum(['', 'captcha', 'login', 'otp', 'assessment']),
  progress: z.string(),
  fields: z.array(companyFieldSchema),
  primaryButton: z.enum(['submit', 'review', 'next']).nullable(),
  addButtons: z.array(z.object({ key: z.string(), kind: z.enum(['experience', 'education']), blocks: z.number() })),
  errors: z.array(z.string()),
  captcha: z.boolean(),         // a captcha you must solve is visible (a form page can still be filled)
  captchaSolved: z.boolean(),   // its answer token is filled in (you ticked / solved it)
  successText: z.string(),      // the heading that proved success (saved on the job)
  pageText: z.string(),         // job description text on a job page (to keep a better description)
  signature: z.string(),
});
export type CompanyForm = z.infer<typeof companyFormSchema>;

export const companyFillSchema = z.object({ filled: z.boolean(), options: z.array(z.string()) });
export const optionsSchema = z.object({ options: z.array(z.string()) });
export const acpLinkSchema = z.object({ url: z.string(), from: z.string() });
export const jobApiLinkSchema = z.object({ url: z.string(), answer: z.string() });
export const openedAddressSchema = z.object({ url: z.string() });
export const pageDescriptionSchema = z.object({ text: z.string() });
export const applyClickSchema = z.object({ clicked: z.boolean(), href: z.string(), opensNewTab: z.boolean(), text: z.string() });

export const primaryClickSchema = z.object({ action: z.enum(['submit', 'review', 'next', 'none']), clicked: z.boolean() });
export const clickedSchema = z.object({ clicked: z.boolean() });
export const resumeChoiceSchema = z.object({ chosen: z.string() });
export const linkedInProfilePageSchema = z.object({ name: z.string(), headline: z.string(), fullText: z.string() });

// ---------- Side panel -> background ----------
export type RunMode = 'full' | 'find' | 'apply';

export type PanelCommand =
  | { type: 'START_RUN'; mode: RunMode }
  | { type: 'START_BOTH' }
  | { type: 'RUN_STEP'; step: StepName }
  | { type: 'APPLY_ONE_JOB'; jobId?: string }
  | { type: 'STOP_RUN' }
  | { type: 'PAUSE_RUN' }
  | { type: 'RESUME_RUN' }
  | { type: 'REFRESH_PROFILE'; platform?: Platform }
  | { type: 'TEST_GEMINI'; apiKey: string; models: string[] }
  | { type: 'UPDATE_DAILY_ALARM' }
  | { type: 'START_FRESH'; platform: Platform }
  | { type: 'ASSIST_FILL_TAB'; tabId: number; jobId?: string }
  | { type: 'WRITE_PROFILE_TEXT'; kind: 'aboutMe' | 'coverLetter'; aboutMe: string };

// ---------- Other extensions (Sarthi voice assistant) -> background ----------
// A small, safe subset of PanelCommand. Only allowlisted extension IDs are accepted (config.ts).
export type ExternalCommand =
  | { type: 'STATUS' }
  | { type: 'START_RUN'; mode: RunMode; platform?: Platform }
  | { type: 'STOP_RUN' }
  | { type: 'PAUSE_RUN' }
  | { type: 'RESUME_RUN' };

export interface ExternalRunStatus {
  active: boolean;
  runId?: number;
  state?: string;
  platform?: Platform;
  mode?: string;
  step?: string;
  stepNumber?: string;
  counters?: Run['counters'];
  pauseReason?: string;
  waitingReason?: string;
  error?: string;
  startedAt?: string;
  finishedAt?: string;
}

/** Side panel helper: send a command to the background and unwrap the result. */
export async function sendToBackground<T = unknown>(command: PanelCommand): Promise<T> {
  const reply = (await chrome.runtime.sendMessage(command)) as CommandResult<T> | undefined;
  if (!reply) throw new Error(`Background did not reply to ${command.type}`);
  if (!reply.ok) throw new Error(reply.error.message);
  return reply.data;
}
