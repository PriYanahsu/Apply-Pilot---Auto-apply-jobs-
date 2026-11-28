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
import { formFillPrompt, type FormPromptField } from '../../ai/prompts';
import { COMPANY_AI_MAX_OPTIONS, COMPANY_MAX_REPEATER_BLOCKS, LINKEDIN_DELAY_BETWEEN_FIELDS_MS, MAX_EXPLAIN_ANSWER_CHARS, MAX_TEXT_ANSWER_CHARS, MIN_ANSWER_CONFIDENCE } from '../../config';
import { db, getEffectiveFacts, jobPlatform, updateJob } from '../../db/database';
import type { CandidateProfile, Job, QaItem, Settings } from '../../db/types';
import { findSavedAnswer } from '../../matching/answerRules';
import type { CompanyClient } from '../../orchestrator/companyClient';
import { isRunLevelError } from '../../orchestrator/jobFailures';
import { errorMessage } from '../../shared/errors';
import { log } from '../../shared/log';
import {
  companyFillSchema, companyFormSchema, emptySchema, optionsSchema, clickedSchema,
  type ChatInputType, type ChatbotState, type CompanyField, type CompanyForm,
} from '../../shared/messages';
import { randomDelay } from '../../shared/sleep';
import {
  blockIndexes, CONTACT_IDENTITIES, identifyField, isEeoField, isSensitiveIdField, ruleAnswerForField, type FieldContext, type FieldIdentity,
} from '../../company/fieldAnswers';
import { CONSENT_LABEL } from '../../company/readApplyForm';
import { needsExplanation, resolveAnswer, shortenAnswer, validateAgainstOptions } from '../8-answerScreening';

const INPUT_TYPE_FOR_KIND: Record<CompanyField['kind'], ChatInputType> = {
  text: 'text', number: 'text', textarea: 'text', typeahead: 'text', select: 'dropdown', radio: 'radio', checkbox: 'checkbox', resume: 'text',
  email: 'text', tel: 'text', url: 'text', date: 'text', month: 'text', custom_select: 'dropdown', consent: 'checkbox', richtext: 'text',
};
const LONG_TEXT_CHARS = 1_200;
const OPTIONAL_MIN_CONFIDENCE = 0.7;
const RESUME_LABEL = /resume|\bcv\b|curriculum/i;
const COVER_LETTER_LABEL = /cover ?letter/i;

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

async function fillFile(field: CompanyField, ctx: PageContext): Promise<UnansweredQuestion | 'uploaded' | null> {
  if (field.value.length > 0 && field.error === '') return null;
  // Greenhouse labels both upload buttons "Attach": the section ("Resume/CV", "Cover Letter") says which is which.
  const isCoverLetter = COVER_LETTER_LABEL.test(field.label) || COVER_LETTER_LABEL.test(field.section) || COVER_LETTER_LABEL.test(field.hints);
  const isResume = !isCoverLetter && (RESUME_LABEL.test(field.label) || RESUME_LABEL.test(field.hints) || RESUME_LABEL.test(field.section) || field.label === '');
  if (isResume && ctx.settings.resumeFileData) {
    const fileName = ctx.settings.resumeFileName && ctx.settings.resumeFileName !== 'pasted text' ? ctx.settings.resumeFileName : 'resume.pdf';
    await ctx.client.send({ type: 'CO_UPLOAD_RESUME', key: field.key, fileName, dataUrl: ctx.settings.resumeFileData }, emptySchema, ctx.job.jobId);
    await log(ctx.step, `Uploaded ${fileName} to "${field.label || 'Resume'}"`, { jobId: ctx.job.jobId });
    return 'uploaded';
  }
  if (!field.required) return null;
  const reason = isResume
    ? 'This form requires a resume file. Upload your resume PDF again in Setup so ApplyPilot keeps a copy of the file.'
    : isCoverLetter
      ? 'This form requires a cover-letter FILE. ApplyPilot only writes cover letters into text boxes.'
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
      answers.set(field.key, { answer: field.kind === 'checkbox' ? valid : [valid[0] as string], source: 'gemini' });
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

async function fillOne(field: CompanyField, answer: Answer, ctx: PageContext, contextFor: FieldContext): Promise<UnansweredQuestion | null> {
  let result = await ctx.client.send({ type: 'CO_FILL_FIELD', key: field.key, kind: field.kind, answer: answer.answer }, companyFillSchema, ctx.job.jobId);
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
    result = await ctx.client.send({ type: 'CO_FILL_FIELD', key: field.key, kind: field.kind, answer: retry.answer }, companyFillSchema, ctx.job.jobId);
  }
  if (!result.filled) {
    if (!field.required) return null;
    return { question: field.label, inputType: INPUT_TYPE_FOR_KIND[field.kind], options: result.options, reason: `"${final.answer.join(', ')}" could not be entered on the form` };
  }
  ctx.qa.push({ question: field.label, answer: final.answer.join(' | '), source: final.source });
  await updateJob(ctx.job.jobId, { qa: ctx.qa });
  await log(ctx.step, `Q (${field.kind}${field.section ? `, ${field.section}` : ''}): ${field.label} -> A: ${final.answer.join(' | ').slice(0, 160)} [${final.source}]`, { jobId: ctx.job.jobId });
  await randomDelay(LINKEDIN_DELAY_BETWEEN_FIELDS_MS);
  return null;
}

export async function fillCompanyPage(
  page: CompanyForm, job: Job, settings: Settings, profile: CandidateProfile, qa: QaItem[], client: CompanyClient, step = 'company-apply',
): Promise<UnansweredQuestion | null> {
  const ctx: PageContext = { client, job, settings, profile, qa, step };
  let form = page;
  let uploaded = false;
  for (const field of form.fields.filter((item) => item.kind === 'resume')) {
    const result = await fillFile(field, ctx);
    if (result === 'uploaded') uploaded = true;
    else if (result) return result;
  }
  // Read again: the site may have filled name / email from the resume, and those answers stay.
  if (uploaded) form = await readForm(ctx);
  if (form.addButtons.length > 0) form = await addRepeaterBlocks(form, ctx);

  const fields = form.fields;
  const contextAt = fieldContext(fields, ctx);
  const manual = settings.answerMode === 'manual';
  const answers = new Map<string, Answer>();
  const forAi: CompanyField[] = [];
  for (const [index, field] of fields.entries()) {
    if (!needsAnswer(field)) continue;
    if (isSensitiveIdField(field)) continue; // never filled - a required one stops below
    const identity = identifyField(field);
    const saved = await savedAnswer(field);
    if (saved) { answers.set(field.key, saved); continue; }
    const ruled = !manual || (identity && CONTACT_IDENTITIES.has(identity)) || isEeoField(field) ? ruleAnswerForField(field, contextAt(index)) : null;
    if (ruled) { answers.set(field.key, { answer: ruled, source: 'rules' }); continue; }
    if (!aiMayAnswer(field, settings) || manual) continue;
    forAi.push(field);
  }

  // Dropdowns that only show their choices when opened: read them so the AI picks from the real list.
  for (const field of forAi.filter((item) => item.kind === 'custom_select' && item.options.length === 0)) {
    field.options = (await client.send({ type: 'CO_READ_OPTIONS', key: field.key }, optionsSchema, job.jobId)).options;
  }
  for (const [key, answer] of await batchAnswers(forAi, ctx)) answers.set(key, answer);

  for (const [index, field] of fields.entries()) {
    if (!needsAnswer(field)) continue;
    let answer = answers.get(field.key);
    if (!answer) {
      if (!field.required) continue;
      if (isSensitiveIdField(field)) return { question: field.label, inputType: INPUT_TYPE_FOR_KIND[field.kind], options: [], reason: 'This form asks for an ID number, bank detail or password. ApplyPilot never stores or fills these - fill it yourself on the site.' };
      if (isConsentField(field) && !aiMayAnswer(field, settings)) return { question: field.label, inputType: INPUT_TYPE_FOR_KIND[field.kind], options: field.options, reason: 'A required agreement question. Turn on "Tick privacy / consent boxes" in Setup, or answer it yourself.' };
      if (isEeoField(field)) return { question: field.label, inputType: INPUT_TYPE_FOR_KIND[field.kind], options: field.options, reason: 'A required diversity question with no "prefer not to say" choice. Diversity answers never come from the AI - answer it yourself.' };
      const single = manual ? { problem: 'Manual mode: waiting for your answer in the Review tab' } : await singleAnswer(field, field.options, ctx);
      if ('problem' in single) return { question: field.label, inputType: INPUT_TYPE_FOR_KIND[field.kind], options: field.options, reason: single.problem };
      answer = single;
    }
    const stopped = await fillOne(field, answer, ctx, contextAt(index));
    if (stopped) return stopped;
  }
  return null;
}
