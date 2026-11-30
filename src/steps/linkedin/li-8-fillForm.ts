/**
 * FILE: steps/linkedin/li-8-fillForm.ts
 * WHAT: Fills ONE page of the Easy Apply form. Prefilled answers (name, email, phone...) are kept;
 *       the resume page picks your NEWEST resume; every empty or rejected question is answered like Naukri's
 *       chatbot: your saved answers -> simple rules -> ONE Gemini call for the rest of the page (P4) -> the per-question
 *       answerer (P3) for a required question the batch was unsure about.
 * CALLED BY: steps/linkedin/li-8-applyToJob.ts
 * RETURNS: null when the page is filled, or the question we could not answer (-> Needs review).
 */
import { askGemini } from '../../ai/gemini';
import { formFillPrompt } from '../../ai/prompts';
import { LINKEDIN_DELAY_BETWEEN_FIELDS_MS, MAX_EXPLAIN_ANSWER_CHARS, MAX_TEXT_ANSWER_CHARS, MIN_ANSWER_CONFIDENCE } from '../../config';
import { isRunLevelError } from '../../orchestrator/jobFailures';
import { errorMessage } from '../../shared/errors';
import { getEffectiveFacts, updateJob } from '../../db/database';
import type { CandidateProfile, Job, QaItem, Settings } from '../../db/types';
import { sendToContent } from '../../orchestrator/workerTab';
import { log } from '../../shared/log';
import { emptySchema, resumeChoiceSchema, type ChatInputType, type ChatbotState, type EasyApplyField, type EasyApplyForm } from '../../shared/messages';
import { randomDelay } from '../../shared/sleep';
import { answerWithoutAi, needsExplanation, resolveAnswer, shortenAnswer, validateAgainstOptions, type ResolvedAnswer } from '../8-answerScreening';

const INPUT_TYPE_FOR_KIND: Record<EasyApplyField['kind'], ChatInputType> = {
  text: 'text', number: 'text', textarea: 'text', typeahead: 'text', select: 'dropdown', radio: 'radio', checkbox: 'checkbox', resume: 'radio',
};

export interface UnansweredQuestion {
  question: string;
  inputType: string;
  options: string[];
  reason: string;
}

const OPTIONAL_MIN_CONFIDENCE = 0.7; // an optional question is left empty unless the AI is this sure

function needsAnswer(field: EasyApplyField): boolean {
  return field.kind !== 'resume' && (field.error !== '' || field.value.length === 0);
}

export async function fillFormPage(form: EasyApplyForm, job: Job, settings: Settings, profile: CandidateProfile, qa: QaItem[]): Promise<UnansweredQuestion | null> {
  // 1. saved answers / profile rules for every open question (no AI); the rest go to the AI together
  const planned = new Map<string, { answer: string[]; source: QaItem['source'] }>();
  const forAi: EasyApplyField[] = [];
  for (const field of form.fields) {
    if (field.kind === 'resume' || !needsAnswer(field)) continue;
    const resolved = await answerWithoutAi(stateFor(field), job, settings, profile, true);
    if (!resolved) forAi.push(field);
    else if ('problem' in resolved) {
      if (field.required) return { question: field.label, inputType: INPUT_TYPE_FOR_KIND[field.kind], options: field.options, reason: resolved.problem };
    } else planned.set(field.key, resolved);
  }
  // 2. ONE AI call for every remaining question on the page (a 10-question page no longer waits for 10 calls)
  if (forAi.length > 1) for (const [key, answer] of await batchAnswers(forAi, job, settings, profile)) planned.set(key, answer);

  // 3. fill in page order; a required question the batch was unsure about gets the per-question answerer (full re-check)
  for (const field of form.fields) {
    if (field.kind === 'resume') {
      const { chosen } = await sendToContent({ type: 'LI_SELECT_NEWEST_RESUME' }, resumeChoiceSchema, { step: 'li-8-form', jobId: job.jobId });
      await log('li-8-form', `Resume: newest selected (${chosen.slice(0, 60)})`, { jobId: job.jobId });
      continue;
    }
    if (!needsAnswer(field)) continue;
    let resolved: ResolvedAnswer | undefined = planned.get(field.key);
    if (!resolved) {
      if (!forAi.includes(field)) continue; // optional question with no answer: leave it empty
      if (forAi.length > 1 && !field.required) continue; // optional and the AI was not sure: leave it empty
      resolved = await resolveAnswer(stateFor(field), job, settings, profile, true);
    }
    const inputType = INPUT_TYPE_FOR_KIND[field.kind];
    if ('problem' in resolved) {
      if (!field.required) continue; // optional question: leave it empty
      return { question: field.label, inputType, options: field.options, reason: resolved.problem };
    }
    const answer = field.kind === 'checkbox' ? resolved.answer : [resolved.answer[0] ?? ''];
    await sendToContent({ type: 'LI_FILL_FIELD', key: field.key, kind: field.kind, answer }, emptySchema, { step: 'li-8-form', jobId: job.jobId });
    qa.push({ question: field.label, answer: answer.join(' | '), source: resolved.source });
    await log('li-8-form', `Q (${field.kind}${field.options.length ? `: ${field.options.slice(0, 6).join(' / ')}` : ''}): ${field.label} -> A: ${answer.join(' | ')} [${resolved.source}]`, { jobId: job.jobId });
    await randomDelay(LINKEDIN_DELAY_BETWEEN_FIELDS_MS);
  }
  await updateJob(job.jobId, { qa });
  return null;
}

/** When LinkedIn rejected the previous answer, its message ("Enter a whole number between 0 and 99") guides the AI. */
function stateFor(field: EasyApplyField): ChatbotState {
  const question = field.error && field.error !== 'invalid' ? `${field.label} (form says: ${field.error})` : field.label;
  return { state: 'question', question, inputType: INPUT_TYPE_FOR_KIND[field.kind], options: field.options };
}

/** P4: one Gemini call for several questions. Only confident answers that fit the choices are kept. */
async function batchAnswers(fields: EasyApplyField[], job: Job, settings: Settings, profile: CandidateProfile): Promise<Map<string, { answer: string[]; source: QaItem['source'] }>> {
  const answers = new Map<string, { answer: string[]; source: QaItem['source'] }>();
  try {
    const reply = await askGemini(formFillPrompt({
      facts: getEffectiveFacts(settings, profile, 'linkedin'), profile, jobTitle: job.title, company: job.company, jobDescription: job.description,
      fields: fields.map((field) => ({
        key: field.key, label: stateFor(field).question, kind: field.kind, options: field.options, section: '', required: field.required, placeholder: '',
        maxChars: needsExplanation(field.label) ? MAX_EXPLAIN_ANSWER_CHARS : MAX_TEXT_ANSWER_CHARS,
      })),
      autoAnswerPreferences: settings.autoAnswerPreferences, aboutMe: settings.externalApply.aboutMe,
      profileText: profile.linkedin?.profileText ?? profile.naukriProfileText,
    }), job.jobId);
    for (const item of reply.answers) {
      const field = fields.find((candidate) => candidate.key === item.key);
      if (!field || item.answer.length === 0 || item.confidence < (field.required ? MIN_ANSWER_CONFIDENCE : OPTIONAL_MIN_CONFIDENCE)) continue;
      const maxChars = needsExplanation(field.label) ? MAX_EXPLAIN_ANSWER_CHARS : MAX_TEXT_ANSWER_CHARS;
      const valid = field.options.length > 0 ? validateAgainstOptions(item.answer, field.options) : item.answer.map((text) => shortenAnswer(text, maxChars));
      if (valid && valid.some(Boolean)) answers.set(field.key, { answer: valid, source: 'gemini' });
    }
  } catch (error) {
    if (isRunLevelError(error)) throw error;
    await log('li-8-form', `AI could not answer this page in one go (${errorMessage(error)}) - answering one by one`, { jobId: job.jobId, level: 'warn' });
  }
  return answers;
}
