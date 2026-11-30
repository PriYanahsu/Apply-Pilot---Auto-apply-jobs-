/**
 * FILE: steps/company/fillCompanyPage.ts
 * WHAT: Fills ONE page of a company-website application form (any site). Prefilled answers stay.
 *         1. the resume file goes in first (many sites prefill name / email from it)
 *         2. "Add another" is clicked until the work-history / education blocks match your resume
 *         3. each empty question: your saved answer -> your profile (company/fieldAnswers.ts) ->
 *            ONE Gemini call for every remaining question on the page (P4) -> the per-question answerer (P3)
 *            for a required question P4 was unsure about
 *         4. a required question nobody can answer stops the application (Needs answer), never a guess
 *       Diversity questions never go to the AI. Optional questions need a confident AI answer or stay empty.
 * CALLED BY: steps/company/applyCompanySites.ts, steps/company/assistFill.ts
 */
import { askGemini } from '../../ai/gemini';
import { formFillPrompt, profileTextPrompt, type FormPromptField } from '../../ai/prompts';
import { COMPANY_AI_MAX_OPTIONS, COMPANY_DELAY_BETWEEN_FIELDS_MS, COMPANY_MAX_REPEATER_BLOCKS, MAX_EXPLAIN_ANSWER_CHARS, MAX_TEXT_ANSWER_CHARS, MIN_ANSWER_CONFIDENCE } from '../../config';
import { db, getEffectiveFacts, jobPlatform, saveSettings, updateJob } from '../../db/database';
import type { CandidateProfile, Job, QaItem, Settings } from '../../db/types';
import { findSavedAnswer } from '../../matching/answerRules';
import type { CompanyClient } from '../../orchestrator/companyClient';
import { isRunLevelError } from '../../orchestrator/jobFailures';
import { errorCode, errorMessage } from '../../shared/errors';
import { log } from '../../shared/log';
import {
  companyFillSchema, companyFormSchema, emptySchema, optionsSchema, clickedSchema,
  type ChatInputType, type ChatbotState, type CompanyField, type CompanyForm,
} from '../../shared/messages';
import { randomDelay } from '../../shared/sleep';
import {
  blockIndexes, CONTACT_IDENTITIES, fillTemplate, identifyField, splitPhone, isEeoField, isSensitiveIdField, ruleAnswerForField, type FieldContext, type FieldIdentity,
} from '../../company/fieldAnswers';
import { CONSENT_LABEL } from '../../company/readApplyForm';
import { textToPdfDataUrl } from '../../company/textPdf';
import { needsExplanation, resolveAnswer, shortenAnswer, validateAgainstOptions } from '../8-answerScreening';

const INPUT_TYPE_FOR_KIND: Record<CompanyField['kind'], ChatInputType> = {
  text: 'text', number: 'text', textarea: 'text', typeahead: 'text', select: 'dropdown', radio: 'radio', checkbox: 'checkbox', resume: 'text',
  email: 'text', tel: 'text', url: 'text', date: 'text', month: 'text', custom_select: 'dropdown', consent: 'checkbox', richtext: 'text',
};
const LONG_TEXT_CHARS = 1_200;
const OPTIONAL_MIN_CONFIDENCE = 0.7;
const RESUME_LABEL = /resume|\bcv\b|curriculum/i;
const COVER_LETTER_LABEL = /cover ?letter/i;
// File boxes that are clearly for something else never get the resume, even when they come first.
const OTHER_FILE_LABEL = /transcript|portfolio|certificat|photo|picture|passport|identity|\bid proof|work sample|writing sample|marksheet|offer letter|payslip|relieving/i;

export interface UnansweredQuestion {
  question: string;
  inputType: string;
  options: string[];
  reason: string;
}

interface PageContext {
  client: CompanyClient;
  job: Job;
  settings: Settings;
  profile: CandidateProfile;
  qa: QaItem[];
  step: string;
}

type Answer = { answer: string[]; source: QaItem['source'] };

/** A consent / agreement question in any shape: a single tick box, or Yes / No radios and dropdowns. */
function isConsentField(field: CompanyField): boolean {
  return field.kind === 'consent' || CONSENT_LABEL.test(field.label) || /\bconsent\b/i.test(field.label);
}

/** Questions the AI never answers: diversity (your Setup choice only), consent (only when allowed), IDs / bank / passwords. */
function aiMayAnswer(field: CompanyField, settings: Settings): boolean {
  if (isEeoField(field) || isSensitiveIdField(field)) return false;
  return !isConsentField(field) || (field.kind !== 'consent' && settings.externalApply.autoConsent);
}

function needsAnswer(field: CompanyField): boolean {
  return field.kind !== 'resume' && (field.error !== '' || field.value.length === 0);
}

function maxCharsFor(field: CompanyField, identity: FieldIdentity | null): number {
  const long = identity === 'coverLetter' || identity === 'aboutMe' || identity === 'exp.description' || field.kind === 'textarea' || field.kind === 'richtext';
  const wanted = long ? LONG_TEXT_CHARS : needsExplanation(field.label) ? MAX_EXPLAIN_ANSWER_CHARS : MAX_TEXT_ANSWER_CHARS;
  return field.maxLength ? Math.min(field.maxLength, wanted) : wanted;
}

function questionText(field: CompanyField): string {
  const where = field.section && !field.label.toLowerCase().includes(field.section.toLowerCase()) ? ` (section: ${field.section})` : '';
  const format = field.placeholder && /[dmy]{2}/i.test(field.placeholder) ? ` (format ${field.placeholder})` : '';
  const error = field.error && field.error !== 'invalid' ? ` (form says: ${field.error})` : '';
  return `${field.label}${where}${format}${error}`;
}

/** A file box that only takes Word / text files cannot get the PDF. */
function refusesPdf(field: CompanyField): boolean {
  const accept = /(?:^|\s)(\.[a-z0-9]+(?:,\s*\.?[a-z0-9/+*.-]+)*)/i.exec(field.hints)?.[1] ?? '';
  return accept !== '' && !/pdf|\*/i.test(accept);
}

/**
 * Your cover letter for this job: the Setup template with {company} / {title} filled in. With no template yet,
 * the AI writes one from your resume ONCE and it is saved in Setup (edit it there; it is reused for every job).
 */
async function coverLetterText(ctx: PageContext): Promise<string> {
  let template = ctx.settings.externalApply.coverLetter.trim();
  if (!template) {
    try {
      const platform = jobPlatform(ctx.job);
      template = (await askGemini(profileTextPrompt('coverLetter', getEffectiveFacts(ctx.settings, ctx.profile, platform), ctx.profile, ctx.settings.externalApply.aboutMe), ctx.job.jobId)).trim();
    } catch (error) {
      if (isRunLevelError(error)) throw error;
      await log(ctx.step, `The AI could not write a cover letter: ${errorMessage(error)}`, { jobId: ctx.job.jobId, level: 'warn' });
      return '';
    }
    ctx.settings.externalApply = { ...ctx.settings.externalApply, coverLetter: template };
    await saveSettings({ externalApply: ctx.settings.externalApply });
    await log(ctx.step, 'No cover letter in Setup yet - the AI wrote one from your resume and saved it in Setup > Company-site applications (edit it there)', { jobId: ctx.job.jobId });
  }
  return fillTemplate(template, ctx.job);
}

async function upload(field: CompanyField, fileName: string, dataUrl: string, what: string, ctx: PageContext): Promise<'uploaded'> {
  await ctx.client.send({ type: 'CO_UPLOAD_RESUME', key: field.key, fileName, dataUrl }, emptySchema, ctx.job.jobId);
  await log(ctx.step, `Uploaded ${what} (${fileName}) to "${field.label || field.section || 'file upload'}"`, { jobId: ctx.job.jobId });
  return 'uploaded';
}

/**
 * Resume and cover-letter FILE boxes. Which is which: the label, the section ("Resume/CV", "Cover Letter") or the
 * HTML names - and a file box named neither ("Attach", "Upload file") is the resume when it is the first one.
 */
async function fillFile(field: CompanyField, ctx: PageContext, firstPlainFile: boolean, resumeDone: boolean): Promise<UnansweredQuestion | 'uploaded' | null> {
  if (field.value.length > 0 && field.error === '') return null;
  const describe = `${field.label} ${field.section} ${field.hints}`;
  const isCoverLetter = COVER_LETTER_LABEL.test(describe);
  const isResume = !isCoverLetter && (RESUME_LABEL.test(describe) || firstPlainFile);
  // Some sites have two file boxes for the same resume (drop zone + button): one upload is enough.
  if (isResume && resumeDone) return null;
  if (isResume) {
    if (!ctx.settings.resumeFileData) {
      await log(ctx.step, 'No resume FILE saved - upload your resume PDF again in Setup so ApplyPilot can attach it to company forms', { jobId: ctx.job.jobId, level: 'warn' });
    } else if (refusesPdf(field)) {
      await log(ctx.step, `"${field.label || 'Resume'}" only takes other file types than PDF (${field.hints}) - not uploaded`, { jobId: ctx.job.jobId, level: 'warn' });
    } else {
      const fileName = ctx.settings.resumeFileName && ctx.settings.resumeFileName !== 'pasted text' ? ctx.settings.resumeFileName : 'resume.pdf';
      return upload(field, fileName, ctx.settings.resumeFileData, 'your resume', ctx);
    }
  }
  if (isCoverLetter && !refusesPdf(field)) {
    const text = await coverLetterText(ctx);
    if (text) return upload(field, 'Cover letter.pdf', textToPdfDataUrl(text), 'your cover letter', ctx);
  }
  if (!field.required) return null;
  const reason = isResume
    ? (ctx.settings.resumeFileData ? `This form needs the resume as ${field.hints.match(/\.[a-z]+/gi)?.join(' / ') ?? 'another file type'}, not PDF.` : 'This form requires a resume file. Upload your resume PDF again in Setup so ApplyPilot keeps a copy of the file.')
    : isCoverLetter
      ? 'This form requires a cover-letter file and none could be made (no template in Setup, and the AI could not write one).'
      : `This form requires a file ("${field.label}") that ApplyPilot does not have.`;
  return { question: field.label || 'Resume', inputType: 'file', options: [], reason };
}

async function readForm(ctx: PageContext): Promise<CompanyForm> {
  return ctx.client.send({ type: 'CO_READ_FORM' }, companyFormSchema, ctx.job.jobId);
}

/** Clicks "Add another" until the page has as many work-history / education blocks as your resume (capped). */
async function addRepeaterBlocks(form: CompanyForm, ctx: PageContext): Promise<CompanyForm> {
  let current = form;
  for (const kind of ['experience', 'education'] as const) {
    const have = kind === 'experience' ? ctx.profile.workHistory?.length ?? 0 : ctx.profile.education?.length ?? 0;
    const want = Math.min(have, COMPANY_MAX_REPEATER_BLOCKS[kind]);
    for (let click = 0; click < COMPANY_MAX_REPEATER_BLOCKS[kind]; click += 1) {
      const button = current.addButtons.find((item) => item.kind === kind);
      if (!button || button.blocks >= want) break;
      const clicked = await ctx.client.send({ type: 'CO_CLICK_ADD', key: button.key }, clickedSchema, ctx.job.jobId);
      if (!clicked.clicked) break;
      await log(ctx.step, `Added a ${kind} block (${button.blocks + 1}/${want})`, { jobId: ctx.job.jobId });
      const next = await readForm(ctx);
      const after = next.addButtons.find((item) => item.kind === kind)?.blocks ?? want;
      current = next;
      if (after <= button.blocks) break; // the click did not add a block: stop, never loop
    }
  }
  return current;
}

function fieldContext(fields: CompanyField[], ctx: PageContext): (index: number) => FieldContext {
  const facts = getEffectiveFacts(ctx.settings, ctx.profile, jobPlatform(ctx.job));
  const pageIdentities = new Set(fields.map((field) => identifyField(field)).filter((identity): identity is FieldIdentity => identity !== null));
  const blocks = blockIndexes(fields);
  return (index) => ({ facts, profile: ctx.profile, settings: ctx.settings, job: ctx.job, pageIdentities, blockIndex: blocks[index] ?? 0 });
}

// Contact details the page may already hold wrongly - the site's own resume parser, or a box filled from a label
// that belonged to the field next to it. When they differ from your profile they are typed again, and the whole
// page is checked once more after filling.
const VERIFIED_IDENTITIES = new Set<FieldIdentity>(['firstName', 'middleName', 'lastName', 'fullName', 'email', 'phone']);
const TYPED_KINDS = new Set<CompanyField['kind']>(['text', 'email', 'tel']);

function sameValue(identity: FieldIdentity, shown: string, wanted: string): boolean {
  if (identity === 'phone') {
    const [have, want] = [shown.replace(/\D/g, ''), wanted.replace(/\D/g, '')];
    return have.length > 0 && (have.endsWith(want.slice(-10)) || want.endsWith(have.slice(-10)));
  }
  const tidy = (text: string) => text.trim().toLowerCase().replace(/\s+/g, ' ');
  return tidy(shown) === tidy(wanted);
}

/** Filled contact boxes whose value is not what your profile says: key -> the right value. */
export function wrongContactValues(fields: CompanyField[], contextAt: (index: number) => FieldContext): Map<string, string[]> {
  const wrong = new Map<string, string[]>();
  for (const [index, field] of fields.entries()) {
    if (!TYPED_KINDS.has(field.kind) || field.value.length === 0) continue;
    const identity = identifyField(field);
    if (!identity || !VERIFIED_IDENTITIES.has(identity)) continue;
    const wanted = ruleAnswerForField(field, contextAt(index));
    if (wanted?.[0] && !sameValue(identity, field.value[0] ?? '', wanted[0])) wrong.set(field.key, wanted);
  }
  return wrong;
}

// "Required" / "please select" while the box already shows a value: the site never registered it (a custom dropdown
// that only LOOKS chosen, a React box that missed the typing). Entering the same answer again, properly, is the fix.
const NOT_REGISTERED_ERROR = /required|mandatory|please (select|choose|pick|fill|enter|answer|provide|complete)|select (an|one|a value)|(can ?not|can't|must not) be (blank|empty)|is (blank|empty|missing)|missing|^invalid$/i;

/** The site's message says the value was not taken at all (as opposed to "this value is wrong"). */
export function notRegistered(field: CompanyField): boolean {
  return field.value.length > 0 && NOT_REGISTERED_ERROR.test(field.error);
}

/**
 * Choices to offer when the site refused one: for "wrong value" messages on a dropdown / radio / checkbox, the refused
 * choice is left out, so the next pick is a different one. For "required" (not registered) every choice stays, and so
 * does every choice of a multi-choice checkbox group ("select at least 3" needs MORE ticks, not other ones).
 */
export function choicesAfterRefusal(field: CompanyField): string[] {
  if (!field.error || field.value.length === 0 || notRegistered(field) || field.kind === 'checkbox') return field.options;
  const refused = new Set(field.value.map((value) => value.toLowerCase()));
  return field.options.filter((option) => !refused.has(option.toLowerCase()));
}

/**
 * The site refused a box (Submit showed an error under it). What happens depends on what the site says:
 *   - "required" / "please select" while a value shows -> the same answer again (it was never registered)
 *   - a phone number in the wrong format -> another format (9876543210 / +919876543210 / +91 9876543210 / 09876543210)
 *   - anything else -> null: the AI answers with the site's message and without the refused choice
 * Text boxes, dropdowns, radio buttons and checkboxes all go through here.
 */
export function refusedRetry(field: CompanyField, answer: string[], identity: FieldIdentity | null, ctx: FieldContext): string[] | null {
  const shown = field.value.join(' | ');
  const same = (text: string) => text.replace(/\s+/g, '').toLowerCase() === shown.replace(/\s+/g, '').toLowerCase();
  if (!field.error || !shown || !answer[0] || !same(answer.join(' | '))) return answer;
  if (notRegistered(field)) return answer;
  if (identity !== 'phone') return null;
  const { code, national } = splitPhone(ctx.facts);
  const formats = [national, code && national ? `${code}${national}` : '', code && national ? `${code} ${national}` : '', national ? `0${national}` : ''];
  const next = formats.find((format) => format && !same(format));
  return next ? [next] : null;
}

async function savedAnswer(field: CompanyField): Promise<Answer | null> {
  const yours = (await db.answers.toArray()).filter((answer) => answer.source === 'user');
  const saved = findSavedAnswer(field.label, yours);
  if (!saved) return null;
  const valid = field.options.length > 0 ? validateAgainstOptions(saved.answer.split(' | '), field.options) : [saved.answer];
  return valid && valid.length > 0 ? { answer: valid, source: 'memory' } : null;
}

/**
 * A dropdown with hundreds of choices (universities, countries) is cut for the prompt; the choices that share a
 * word with your profile (your college, city, employer...) are always kept so the right one can be picked.
 */
export function promptOptions(options: string[], profileWords: Set<string>, limit: number = COMPANY_AI_MAX_OPTIONS): string[] {
  if (options.length <= limit) return options;
  const words = (option: string) => option.toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length > 3);
  const relevant = options.filter((option) => words(option).some((word) => profileWords.has(word)));
  return Array.from(new Set([...relevant.slice(0, limit), ...options])).slice(0, limit);
}

function profileWordsOf(ctx: PageContext): Set<string> {
  const facts = getEffectiveFacts(ctx.settings, ctx.profile, jobPlatform(ctx.job));
  const text = [
    ...Object.values(facts).flat().map(String), ctx.profile.currentTitle,
    ...(ctx.profile.education ?? []).flatMap((entry) => [entry.degree, entry.field ?? '', entry.institution ?? '']),
    ...(ctx.profile.workHistory ?? []).flatMap((entry) => [entry.company, entry.title, entry.location ?? '']),
  ].join(' ').toLowerCase();
  const common = new Set(['university', 'college', 'institute', 'technology', 'india', 'limited', 'private', 'school', 'engineering', 'science', 'sciences']);
  return new Set(text.split(/[^a-z0-9]+/).filter((word) => word.length > 3 && !common.has(word)));
}

/** A box collecting several skills / tags: it has no fixed list to read first. */
function isTagField(field: CompanyField): boolean {
  return field.kind === 'typeahead' && /skill|tag/i.test(`${field.label} ${field.placeholder}`);
}

/** One Gemini call for every open question on the page. Returns answers it is confident about. */
async function batchAnswers(fields: CompanyField[], ctx: PageContext): Promise<Map<string, Answer>> {
  const answers = new Map<string, Answer>();
  if (fields.length === 0) return answers;
  const platform = jobPlatform(ctx.job);
  const profileWords = profileWordsOf(ctx);
  const promptFields: FormPromptField[] = fields.map((field) => ({
    key: field.key, label: questionText(field), kind: field.kind, options: promptOptions(field.options, profileWords), section: field.section,
    required: field.required, placeholder: field.placeholder, maxChars: maxCharsFor(field, identifyField(field)),
  }));
  try {
    const reply = await askGemini(formFillPrompt({
      facts: getEffectiveFacts(ctx.settings, ctx.profile, platform), profile: ctx.profile, jobTitle: ctx.job.title, company: ctx.job.company,
      jobDescription: ctx.job.description, fields: promptFields, autoAnswerPreferences: ctx.settings.autoAnswerPreferences,
      aboutMe: ctx.settings.externalApply.aboutMe, profileText: platform === 'linkedin' ? ctx.profile.linkedin?.profileText ?? ctx.profile.naukriProfileText : ctx.profile.naukriProfileText,
    }), ctx.job.jobId);
    for (const item of reply.answers) {
      const field = fields.find((candidate) => candidate.key === item.key);
      if (!field || item.answer.length === 0) continue;
      const hasOptions = field.options.length > 0;
      const minimum = field.required ? MIN_ANSWER_CONFIDENCE : OPTIONAL_MIN_CONFIDENCE;
      if (item.confidence < minimum) continue;
      const valid = hasOptions ? validateAgainstOptions(item.answer, field.options) : item.answer.map((text) => shortenAnswer(text, maxCharsFor(field, identifyField(field))));
      if (!valid || valid.length === 0 || valid.every((text) => !text)) continue;
      const several = field.kind === 'checkbox' || isTagField(field);
      answers.set(field.key, { answer: several ? valid : [valid[0] as string], source: 'gemini' });
    }
  } catch (error) {
    if (isRunLevelError(error)) throw error;
    await log(ctx.step, `AI could not answer this page in one go (${errorMessage(error)}) - answering required questions one by one`, { jobId: ctx.job.jobId, level: 'warn' });
  }
  return answers;
}

/** The per-question answerer (saved answers, rules, Gemini with a full re-check) for one required question. */
async function singleAnswer(field: CompanyField, options: string[], ctx: PageContext): Promise<Answer | { problem: string }> {
  const state: ChatbotState = { state: 'question', question: questionText(field), inputType: INPUT_TYPE_FOR_KIND[field.kind], options };
  const resolved = await resolveAnswer(state, ctx.job, ctx.settings, ctx.profile);
  if ('problem' in resolved) return resolved;
  const answer = field.kind === 'checkbox' ? resolved.answer : [resolved.answer[0] ?? ''];
  return { answer: options.length > 0 ? answer : answer.map((text) => shortenAnswer(text, maxCharsFor(field, identifyField(field)))), source: resolved.source };
}

/**
 * Fills one question. Sites that redraw the form (Ashby after the resume autofill, React re-renders) drop the key we
 * put on a box: then the page is read again, the same question found by its label, and filled under its new key.
 */
async function sendFill(field: CompanyField, answer: string[], ctx: PageContext) {
  try {
    return await ctx.client.send({ type: 'CO_FILL_FIELD', key: field.key, kind: field.kind, answer }, companyFillSchema, ctx.job.jobId);
  } catch (error) {
    if (errorCode(error) !== 'SELECTOR_MISSING') throw error;
    const same = (await readForm(ctx)).fields.find((item) => item.label === field.label && item.kind === field.kind && item.section === field.section);
    if (!same) throw error;
    field.key = same.key;
    return ctx.client.send({ type: 'CO_FILL_FIELD', key: field.key, kind: field.kind, answer }, companyFillSchema, ctx.job.jobId);
  }
}

async function fillOne(field: CompanyField, answer: Answer, ctx: PageContext, contextFor: FieldContext): Promise<UnansweredQuestion | null> {
  if (field.kind === 'email' && !answer.answer[0]?.includes('@')) {
    await log(ctx.step, `Not typing "${answer.answer[0]}" into the email box "${field.label}"`, { jobId: ctx.job.jobId, level: 'warn' });
    return field.required ? { question: field.label, inputType: 'text', options: [], reason: 'An email box got an answer that is not an email address' } : null;
  }
  let result = await sendFill(field, answer.answer, ctx);
  let final = answer;
  if (!result.filled && result.options.length > 0) {
    // The answer was not one of the real choices (a dropdown we could not read before): choose again from them.
    const withOptions = { ...field, options: result.options };
    const ruled = ruleAnswerForField(withOptions, contextFor);
    // An optional question, or one the AI may not answer, is not worth a guess: it stays empty / goes to you.
    const mayAsk = field.required && aiMayAnswer(field, ctx.settings);
    const retry = ruled ? { answer: ruled, source: 'rules' as const } : mayAsk ? await singleAnswer(withOptions, result.options, ctx) : { problem: `"${answer.answer.join(', ')}" is not one of the choices, and this question is not sent to the AI` };
    if ('problem' in retry) {
      if (!field.required) return null;
      return { question: field.label, inputType: INPUT_TYPE_FOR_KIND[field.kind], options: result.options, reason: retry.problem };
    }
    final = retry;
    result = await sendFill(field, retry.answer, ctx);
  }
  if (!result.filled) {
    if (!field.required) return null;
    return { question: field.label, inputType: INPUT_TYPE_FOR_KIND[field.kind], options: result.options, reason: `"${final.answer.join(', ')}" could not be entered on the form` };
  }
  ctx.qa.push({ question: field.label, answer: final.answer.join(' | '), source: final.source });
  await updateJob(ctx.job.jobId, { qa: ctx.qa });
  await log(ctx.step, `Q (${field.kind}${field.section ? `, ${field.section}` : ''}): ${field.label} -> A: ${final.answer.join(' | ').slice(0, 160)} [${final.source}]`, { jobId: ctx.job.jobId });
  await randomDelay(COMPANY_DELAY_BETWEEN_FIELDS_MS);
  return null;
}

export async function fillCompanyPage(
  page: CompanyForm, job: Job, settings: Settings, profile: CandidateProfile, qa: QaItem[], client: CompanyClient, step = 'company-apply',
): Promise<UnansweredQuestion | null> {
  const ctx: PageContext = { client, job, settings, profile, qa, step };
  let form = page;
  let uploaded = false;
  const files = form.fields.filter((item) => item.kind === 'resume');
  const firstPlain = files.find((item) => !COVER_LETTER_LABEL.test(`${item.label} ${item.section} ${item.hints}`) && !OTHER_FILE_LABEL.test(`${item.label} ${item.section}`));
  let resumeDone = false;
  for (const field of files) {
    const result = await fillFile(field, ctx, field === firstPlain, resumeDone);
    if (result === 'uploaded') {
      uploaded = true;
      resumeDone ||= !COVER_LETTER_LABEL.test(`${field.label} ${field.section} ${field.hints}`);
    } else if (result) return result;
  }
  // Read again: the site may have filled name / email from the resume, and those answers stay.
  if (uploaded) form = await readForm(ctx);
  if (form.addButtons.length > 0) form = await addRepeaterBlocks(form, ctx);

  const fields = form.fields;
  const contextAt = fieldContext(fields, ctx);
  const manual = settings.answerMode === 'manual';
  const answers = new Map<string, Answer>();
  const wrong = wrongContactValues(fields, contextAt);
  for (const [key, answer] of wrong) {
    const field = fields.find((item) => item.key === key);
    await log(ctx.step, `"${field?.label}" already showed "${field?.value[0]}" - typing "${answer[0]}" from your profile instead`, { jobId: job.jobId, level: 'warn' });
    answers.set(key, { answer, source: 'rules' });
  }
  const mustFill = (field: CompanyField) => needsAnswer(field) || wrong.has(field.key);
  const forAi: CompanyField[] = [];
  for (const [index, field] of fields.entries()) {
    if (!needsAnswer(field)) continue;
    if (isSensitiveIdField(field)) continue; // never filled - a required one stops below
    const identity = identifyField(field);
    const saved = await savedAnswer(field);
    const savedRetry = saved ? refusedRetry(field, saved.answer, identity, contextAt(index)) : null;
    if (saved && savedRetry) { answers.set(field.key, { ...saved, answer: savedRetry }); continue; }
    const ruled = !manual || (identity && CONTACT_IDENTITIES.has(identity)) || isEeoField(field) ? ruleAnswerForField(field, contextAt(index)) : null;
    const ruledRetry = ruled ? refusedRetry(field, ruled, identity, contextAt(index)) : null;
    if (ruled && ruledRetry) {
      if (ruledRetry !== ruled) await log(ctx.step, `The site refused "${field.value[0]}" for "${field.label}" (${field.error}) - trying "${ruledRetry[0]}"`, { jobId: job.jobId, level: 'warn' });
      else if (field.error && notRegistered(field)) await log(ctx.step, `The ${field.kind} "${field.label}" shows "${field.value.join(', ')}" but the site says "${field.error}" - entering it again so the site registers it`, { jobId: job.jobId, level: 'warn' });
      answers.set(field.key, { answer: ruledRetry, source: 'rules' });
      continue;
    }
    if ((saved || ruled) && field.error) {
      await log(ctx.step, `The site refused "${field.value.join(', ')}" in the ${field.kind} "${field.label}" (${field.error}) - asking the AI with the site's message${field.options.length ? ', without that choice' : ''}`, { jobId: job.jobId, level: 'warn' });
    }
    if (!aiMayAnswer(field, settings) || manual) continue;
    // A dropdown / radio / checkbox the site refused: the AI chooses again from the choices minus the refused one.
    forAi.push(field.error ? { ...field, options: choicesAfterRefusal(field) } : field);
  }

  // Dropdowns that only show their choices when opened: read them so the AI picks from the real list.
  // React Select / Workday boxes show their choices only when opened: read them so the AI picks a real one.
  for (const field of forAi.filter((item) => (item.kind === 'custom_select' || item.kind === 'typeahead') && item.options.length === 0 && !isTagField(item))) {
    field.options = (await client.send({ type: 'CO_READ_OPTIONS', key: field.key }, optionsSchema, job.jobId)).options;
  }
  for (const [key, answer] of await batchAnswers(forAi, ctx)) answers.set(key, answer);

  // A question nobody can answer (or a box that refuses its answer) does not stop the page: every other question is
  // still filled, so you (or the next try) only have that one left. The first problem is reported at the end.
  let firstProblem: UnansweredQuestion | null = null;
  const problem = (field: CompanyField, reason: string, options: string[] = field.options) => {
    firstProblem ??= { question: field.label, inputType: INPUT_TYPE_FOR_KIND[field.kind], options, reason };
  };
  for (const [index, field] of fields.entries()) {
    if (!mustFill(field)) continue;
    let answer = answers.get(field.key);
    if (!answer) {
      if (!field.required) continue;
      if (isSensitiveIdField(field)) { problem(field, 'This form asks for an ID number, bank detail or password. ApplyPilot never stores or fills these - fill it yourself on the site.', []); continue; }
      if (isConsentField(field) && !aiMayAnswer(field, settings)) { problem(field, 'A required agreement question. Turn on "Tick privacy / consent boxes" in Setup, or answer it yourself.'); continue; }
      if (isEeoField(field)) { problem(field, 'A required diversity question with no "prefer not to say" choice. Diversity answers never come from the AI - answer it yourself.'); continue; }
      const single = manual ? { problem: 'Manual mode: waiting for your answer in the Review tab' } : await singleAnswer(field, choicesAfterRefusal(field), ctx);
      if ('problem' in single) { problem(field, single.problem); continue; }
      answer = single;
    }
    const stopped = await fillOne(field, answer, ctx, contextAt(index));
    if (stopped) firstProblem ??= stopped;
  }
  const contactProblem = await verifyContactFields(ctx);
  return firstProblem ?? contactProblem;
}

/** Reads the page back: every contact box must now show your value. One more try for any that does not. */
async function verifyContactFields(ctx: PageContext): Promise<UnansweredQuestion | null> {
  const form = await readForm(ctx);
  const contextAt = fieldContext(form.fields, ctx);
  for (const [key, answer] of wrongContactValues(form.fields, contextAt)) {
    const field = form.fields.find((item) => item.key === key);
    if (!field) continue;
    await log(ctx.step, `Check after filling: "${field.label}" shows "${field.value[0]}" - typing "${answer[0]}" again`, { jobId: ctx.job.jobId, level: 'warn' });
    await ctx.client.send({ type: 'CO_FILL_FIELD', key, kind: field.kind, answer }, companyFillSchema, ctx.job.jobId);
  }
  const still = wrongContactValues((await readForm(ctx)).fields, contextAt);
  const [firstKey] = still.keys();
  const stuck = form.fields.find((item) => item.key === firstKey);
  if (!stuck) return null;
  return { question: stuck.label, inputType: 'text', options: [], reason: `"${stuck.label}" keeps showing a different value than your profile (${still.get(stuck.key)?.[0]}) - check this form yourself` };
}
