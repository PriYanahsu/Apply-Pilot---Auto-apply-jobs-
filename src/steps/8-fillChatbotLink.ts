/**
 * FILE: steps/8-fillChatbotLink.ts
 * WHAT: A recruiter's screening question says "Kindly apply in the link: https://forms.gle/...". This opens that
 *       link in a tab of its own (next to the worker tab), fills the form page by page with the company-site engine
 *       (your saved answers -> profile -> AI, never a guess), clicks Submit and waits for the form's own
 *       "Your response has been recorded". Only then may the chatbot answer "Applied".
 *       Test mode fills the form but never submits it. Sign-in, captcha, a question nobody can answer, or a site
 *       ApplyPilot is not allowed on -> nothing is claimed, the reason goes to the Review tab.
 * CALLED BY: steps/8-answerScreening.ts (resolveAnswer)
 * RETURNS: { done: true } only when the form confirmed the submission (or says you already responded).
 */
import { COMPANY_FORM_TIMEOUT_MS, COMPANY_MAX_FORM_PAGES, COMPANY_PAGE_READY_TIMEOUT_MS, PAGE_LOAD_TIMEOUT_MS } from '../config';
import { hostOfUrl, isOffsiteUrl } from '../company/hosts';
import type { CandidateProfile, Job, QaItem, Settings } from '../db/types';
import { jobPlatform } from '../db/database';
import { hasSitePermission, tabCompanyClient, type CompanyClient } from '../orchestrator/companyClient';
import { isRunLevelError } from '../orchestrator/jobFailures';
import { getWorkerTabId } from '../orchestrator/workerTab';
import { errorCode, errorMessage } from '../shared/errors';
import { log } from '../shared/log';
import { companyFormSchema, primaryClickSchema, type CompanyForm } from '../shared/messages';
import { sleep } from '../shared/sleep';
import { fillCompanyPage } from './company/fillCompanyPage';

const LINK_IN_TEXT = /https?:\/\/[^\s<>"')\]]+/i;
const NEW_PAGE_SETTLE_MS = 2_000;
const STEP = '8-link-form';

export type LinkFormResult = { done: true; detail: string; qa: QaItem[] } | { done: false; reason: string; qa: QaItem[] };

/** The first web link in a question, without trailing punctuation ("...A2d." -> "...A2d"). */
export function linkInQuestion(question: string): string {
  return (question.match(LINK_IN_TEXT)?.[0] ?? '').replace(/[.,;:!?]+$/, '');
}

async function waitForTabLoaded(tabId: number): Promise<string> {
  const deadline = Date.now() + PAGE_LOAD_TIMEOUT_MS;
  let tab = await chrome.tabs.get(tabId);
  // forms.gle -> docs.google.com/forms/...: wait until the short link has turned into the real page.
  while (Date.now() < deadline && (tab.status !== 'complete' || /forms\.gle|bit\.ly/i.test(tab.url ?? ''))) {
    await sleep(500);
    tab = await chrome.tabs.get(tabId);
  }
  await sleep(NEW_PAGE_SETTLE_MS);
  return (await chrome.tabs.get(tabId)).url ?? '';
}

/** Submit usually loads a new page (Google: /formResponse), which ends the old content script: read the new one. */
async function readAfterClick(client: CompanyClient, tabId: number, previousSignature: string, jobId: string): Promise<CompanyForm> {
  try {
    return await client.send({ type: 'CO_WAIT_FORM_CHANGE', previousSignature, timeoutMs: COMPANY_FORM_TIMEOUT_MS }, companyFormSchema, jobId);
  } catch (error) {
    if (errorCode(error) !== 'PAGE_CHANGED' && errorCode(error) !== 'TIMEOUT') throw error;
  }
  await waitForTabLoaded(tabId);
  return client.send({ type: 'CO_WAIT_READY', timeoutMs: COMPANY_PAGE_READY_TIMEOUT_MS }, companyFormSchema, jobId);
}

/** Walks the form in `tabId`: fill -> Next ... -> Submit -> confirmation. */
async function walkForm(tabId: number, job: Job, settings: Settings, profile: CandidateProfile, qa: QaItem[], dryRun: boolean): Promise<LinkFormResult> {
  const client = tabCompanyClient(tabId);
  let form = await client.send({ type: 'CO_WAIT_READY', timeoutMs: COMPANY_PAGE_READY_TIMEOUT_MS }, companyFormSchema, job.jobId);
  let submitted = false;
  let retriedErrors = false;
  for (let page = 1; page <= COMPANY_MAX_FORM_PAGES; page += 1) {
    const site = hostOfUrl((await chrome.tabs.get(tabId)).url ?? '');
    if (form.page === 'success') return { done: true, detail: `${site} confirmed: "${form.successText.slice(0, 120)}"`, qa };
    if (submitted) return { done: false, reason: `Clicked Submit on the form at ${site} but it showed no confirmation - check it by hand`, qa };
    if (form.blocked) return { done: false, reason: `The form at ${site} needs you first (${form.blocked === 'login' ? 'sign in - e.g. to your Google account' : form.blocked}). Fill it yourself, then answer.`, qa };
    if (form.page !== 'form') return { done: false, reason: `No form found at ${site} (the page is "${form.page}")`, qa };

    await log(STEP, `Form at ${site}, page ${page}: ${form.fields.length} questions`, { jobId: job.jobId });
    const unanswered = await fillCompanyPage(form, job, settings, profile, qa, client, STEP);
    if (unanswered) return { done: false, reason: `The form at ${site} asks "${unanswered.question}": ${unanswered.reason}`, qa };
    if (form.captcha && !dryRun) return { done: false, reason: `The form at ${site} has a captcha - ApplyPilot never solves captchas. Fill it yourself, then answer.`, qa };

    const click = await client.send({ type: 'CO_CLICK_PRIMARY', allowSubmit: !dryRun }, primaryClickSchema, job.jobId);
    if (click.action === 'submit' && !click.clicked) return { done: false, reason: `Test mode: the form at ${site} was filled but not submitted`, qa };
    if (click.action === 'none') return { done: false, reason: `Filled the form at ${site} but found no Next / Submit button`, qa };
    if (click.action === 'submit') submitted = true;
    const previous = form.signature;
    form = await readAfterClick(client, tabId, previous, job.jobId);
    if (form.page === 'form' && form.errors.length > 0) {
      submitted = false; // the form refused the page, so nothing was sent yet
      if (retriedErrors) return { done: false, reason: `The form at ${site} did not accept: ${form.errors.join('; ')}`, qa };
      retriedErrors = true;
      page -= 1;
    } else if (form.page === 'form' && form.signature === previous && !submitted) {
      return { done: false, reason: `Clicked ${click.action} on the form at ${site} but it did not move on`, qa };
    }
  }
  return { done: false, reason: `The form had more than ${COMPANY_MAX_FORM_PAGES} pages`, qa };
}

/**
 * Opens the link from the question in a new tab, fills and submits the form, closes the tab again.
 * The Naukri / LinkedIn worker tab (with the chatbot waiting) is never touched.
 */
export async function fillChatbotLink(question: string, job: Job, settings: Settings, profile: CandidateProfile): Promise<LinkFormResult> {
  const qa: QaItem[] = [];
  const url = linkInQuestion(question);
  if (!url) return { done: false, reason: 'The question mentions a link / form but has no web address ApplyPilot can open', qa };
  if (!isOffsiteUrl(url)) return { done: false, reason: `The link (${url}) points back to the job site, not to a form`, qa };
  const dryRun = jobPlatform(job) === 'linkedin' ? settings.linkedin.dryRun : settings.dryRun;

  const worker = await chrome.tabs.get(await getWorkerTabId());
  const tab = await chrome.tabs.create({ url, active: false, ...(worker.windowId !== undefined ? { windowId: worker.windowId } : {}) });
  if (tab.id === undefined) return { done: false, reason: 'Chrome could not open the link', qa };
  try {
    const landed = await waitForTabLoaded(tab.id);
    await log(STEP, `Opened the recruiter's link: ${landed || url}`, { jobId: job.jobId });
    if (!(await hasSitePermission(landed || url))) {
      return { done: false, reason: `ApplyPilot is not allowed on ${hostOfUrl(landed || url)} yet: Setup > Company-site applications > "Allow company websites". Or fill the form yourself, then answer.`, qa };
    }
    const result = await walkForm(tab.id, job, settings, profile, qa, dryRun);
    await log(STEP, result.done ? `Form SUBMITTED - ${result.detail}` : `Form not done - ${result.reason}`, { jobId: job.jobId, level: result.done ? 'info' : 'warn' });
    return result;
  } catch (error) {
    if (isRunLevelError(error)) throw error; // Stop / Pause / Gemini quota reach the run as usual (the tab still closes)
    await log(STEP, `Could not fill the recruiter's form: ${errorMessage(error)}`, { jobId: job.jobId, level: 'warn' });
    return { done: false, reason: `Could not fill the form at ${url}: ${errorMessage(error)}`, qa };
  } finally {
    await chrome.tabs.remove(tab.id).catch((closeError) => console.log('[link-form] could not close the form tab', closeError));
  }
}
