/**
 * FILE: steps/company/applyCompanySites.ts
 * WHAT: The COMPANY_APPLYING step. Runs only after the Naukri / LinkedIn apply queues are empty.
 *       For every job that applies on the company's website it opens that site in the worker tab and walks it:
 *         job page -> "Apply" -> "Apply manually" -> form page 1..n (fill, Next) -> Submit -> success page.
 *       Known systems (Workday, Greenhouse, Lever, iCIMS... company/adapters.ts) and any other company website
 *       you allowed use the same engine. A job is applied ONLY when the site shows its own success page.
 *       Sign-in, verification codes, captchas and online tests are handed to you (Review tab), never bypassed.
 *       Every job ends with a reason: applied, needs your answer / sign-in, closed, failed, or left for you.
 * CALLED BY: orchestrator/runPipeline.ts (step COMPANY_APPLYING)
 */
import {
  COMPANY_DELAY_BETWEEN_APPLIES_MS, COMPANY_FORM_TIMEOUT_MS, COMPANY_MAX_APPLY_CLICKS, COMPANY_MAX_FORM_PAGES, COMPANY_PAGE_READY_TIMEOUT_MS,
  DUPLICATE_LOOKBACK_DAYS, JOB_DESCRIPTION_CHARS_FOR_SCORING,
} from '../../config';
import { countAppliedToday, db, getProfile, getSettings, jobPlatform, todayDateString, updateJob } from '../../db/database';
import type { CandidateProfile, Job, QaItem, Settings } from '../../db/types';
import { isJobTooOld } from '../../matching/postedDate';
import { hasSitePermission, workerCompanyClient, type CompanyClient } from '../../orchestrator/companyClient';
import { isRunLevelError } from '../../orchestrator/jobFailures';
import { bumpCounter, checkpoint, loadRun, WAIT_REASONS, waitWithCheckpoints } from '../../orchestrator/runState';
import { getWorkerTabId, getWorkerTabUrl, navigateWorkerTab, sendToContent } from '../../orchestrator/workerTab';
import { errorCode, errorMessage } from '../../shared/errors';
import { log } from '../../shared/log';
import {
  applyClickSchema, clickedSchema, companyFormSchema, jobDetailSchema, linkedInJobDetailSchema, primaryClickSchema, type CompanyForm,
} from '../../shared/messages';
import { randomBetween, sleep } from '../../shared/sleep';
import { adapterFor } from '../../company/adapters';
import { applyFormUrl, classifyHost, hostOfUrl, isOffsiteUrl } from '../../company/hosts';
import { appliedTodayOnHost, findDuplicateApplication } from '../../company/policy';
import { filterJob } from '../4-filterJobs';
import { effectiveDailyCap, compareForQueue } from '../7-queueJobs';
import type { ApplyOutcome } from '../8-applyToJob';
import { linkedInDailyCap } from '../linkedin/li-7-queueJobs';
import { fillCompanyPage, type UnansweredQuestion } from './fillCompanyPage';

const CLICK_REDIRECT_WAIT_MS = 8_000;
const APPLY_CLICK_WAIT_MS = 5_000;
const NEW_PAGE_SETTLE_MS = 3_000;
const SHORT_DESCRIPTION_CHARS = 300;

/** What this run learned about sites: one sign-in wall is enough to stop opening that site again today. */
interface RunMemory {
  signInHosts: Set<string>;
}

function context(job: Job) {
  return { step: 'company-apply', jobId: job.jobId };
}

function dryRunFor(settings: Settings, job: Job): boolean {
  return jobPlatform(job) === 'linkedin' ? settings.linkedin.dryRun : settings.dryRun;
}

function dailyCapFor(settings: Settings, job: Job): number {
  return jobPlatform(job) === 'linkedin' ? linkedInDailyCap(settings.linkedin.dailyCap) : effectiveDailyCap(settings.dailyCap);
}

function minScoreFor(settings: Settings, job: Job): number {
  return jobPlatform(job) === 'linkedin' ? settings.linkedin.minScore : settings.minScore;
}

function safetyProblem(job: Job, settings: Settings, profile: CandidateProfile): string | null {
  const minScore = minScoreFor(settings, job);
  if ((job.finalScore ?? -1) < minScore) return `Score ${job.finalScore ?? 'none'} is below ${minScore}`;
  if (!job.matchReason) return 'No match reason stored';
  if (isJobTooOld(job.postedAt, settings.maxJobAgeDays)) return `Posted more than ${settings.maxJobAgeDays} days ago`;
  const filterReason = filterJob(job, settings, profile);
  if (filterReason) return filterReason;
  return null;
}

async function rememberUrl(job: Job, url: string): Promise<void> {
  if (!url || url === job.companyUrl) return;
  await updateJob(job.jobId, { companyUrl: url, companySite: true });
  job.companyUrl = url;
}

function knownUrl(job: Job): string {
  return job.companyUrl && isOffsiteUrl(job.companyUrl) ? job.companyUrl : '';
}

/** Re-read the Naukri or LinkedIn job page, and click the company-site button if the URL is not in the page. */
async function resolveCompanyUrl(job: Job): Promise<string> {
  if (knownUrl(job)) return knownUrl(job);
  await navigateWorkerTab(job.url);
  if (jobPlatform(job) === 'linkedin') {
    const detail = await sendToContent({ type: 'LI_SCRAPE_JOB' }, linkedInJobDetailSchema, context(job));
    if (detail.companyUrl) await rememberUrl(job, detail.companyUrl);
    return knownUrl(job) || clickThrough(job, 'LI_CLICK_EXTERNAL');
  }
  const detail = await sendToContent({ type: 'SCRAPE_JOB_DETAIL' }, jobDetailSchema, context(job));
  if (detail.companyUrl) await rememberUrl(job, detail.companyUrl);
  return knownUrl(job) || clickThrough(job, 'CLICK_COMPANY_SITE');
}

async function clickThrough(job: Job, command: 'CLICK_COMPANY_SITE' | 'LI_CLICK_EXTERNAL'): Promise<string> {
  const before = new Set((await chrome.tabs.query({})).map((tab) => tab.id));
  const workerId = await getWorkerTabId();
  const beforeUrl = await getWorkerTabUrl();
  try {
    const click = await sendToContent({ type: command }, clickedSchema, context(job));
    if (!click.clicked) return knownUrl(job);
  } catch (error) {
    if (errorCode(error) !== 'PAGE_CHANGED') throw error;
    await log('company-apply', 'Company site opened in this tab after the click', { jobId: job.jobId });
  }
  const landed = await waitForNewPage(before, workerId, beforeUrl, CLICK_REDIRECT_WAIT_MS);
  if (landed && isOffsiteUrl(landed)) await rememberUrl(job, landed);
  return knownUrl(job);
}

/**
 * After a click: the URL of a page it opened - in this tab (navigation) or in a new tab (which is closed;
 * the caller opens that URL in the worker tab). Empty when nothing navigated (the page changed in place).
 */
async function waitForNewPage(tabsBefore: Set<number | undefined>, workerId: number, beforeUrl: string, waitMs: number): Promise<string> {
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    const here = await getWorkerTabUrl();
    if (here && here !== beforeUrl && /^https?:/i.test(here)) return here;
    const tabs = (await chrome.tabs.query({})).filter((tab) => tab.id !== undefined && tab.id !== workerId && !tabsBefore.has(tab.id));
    const opened = tabs.find((tab) => /^https?:/i.test(tab.url || tab.pendingUrl || ''));
    if (opened?.id !== undefined) {
      const url = opened.url || opened.pendingUrl || '';
      await chrome.tabs.remove(opened.id);
      return url;
    }
    await sleep(500);
  }
  return '';
}

async function leaveForYou(job: Job, reason: string): Promise<ApplyOutcome> {
  await updateJob(job.jobId, { status: 'external', companySite: true, error: reason, pendingQuestion: undefined });
  await log('company-apply', `Left for you - ${reason}`, { jobId: job.jobId });
  return 'external';
}

async function markNeedsReview(job: Job, qa: QaItem[], unanswered: UnansweredQuestion): Promise<ApplyOutcome> {
  await updateJob(job.jobId, {
    status: 'needs_review', companySite: true, qa, error: unanswered.reason, autoRetryDate: todayDateString(),
    pendingQuestion: { question: unanswered.question, inputType: unanswered.inputType, options: unanswered.options },
  });
  await log('company-apply', `Needs you: "${unanswered.question}" (${unanswered.reason})`, { jobId: job.jobId, level: 'warn' });
  return 'needs_review';
}

async function markFailed(job: Job, qa: QaItem[], error: string): Promise<ApplyOutcome> {
  await updateJob(job.jobId, { status: 'failed', qa, error });
  await log('company-apply', `FAILED: ${error}`, { jobId: job.jobId, level: 'error' });
  return 'failed';
}

async function markApplied(job: Job, qa: QaItem[], form: CompanyForm, host: string): Promise<ApplyOutcome> {
  const url = await getWorkerTabUrl();
  await updateJob(job.jobId, {
    status: 'applied', appliedAt: new Date().toISOString(), qa, error: undefined, pendingQuestion: undefined, companySite: true,
    confirmation: { url, text: form.successText.slice(0, 300), at: new Date().toISOString() },
  });
  await log('company-apply', `APPLIED on ${host} - the site confirmed: "${form.successText.slice(0, 120)}"`, { jobId: job.jobId });
  return 'applied';
}

/** Sign-in, verification code, captcha, online test: what to tell you in the Review tab. */
function handOff(form: CompanyForm, host: string): UnansweredQuestion | null {
  switch (form.page) {
    case 'login': return { question: `Sign in on ${host}`, inputType: 'signin', options: [], reason: `${host} needs you to sign in or create an account. Open the site, sign in once, then press "I signed in - try again". Later jobs on this site then run by themselves.` };
    case 'otp': return { question: `Verification code on ${host}`, inputType: 'otp', options: [], reason: `${host} sent a verification code to your email or phone. Open the site, enter it, then press "Try again".` };
    case 'captcha': return { question: `Captcha on ${host}`, inputType: 'captcha', options: [], reason: `${host} is showing a captcha. ApplyPilot never solves captchas - open the site and apply there, or try again later.` };
    case 'assessment': return { question: `Online test on ${host}`, inputType: 'assessment', options: [], reason: `${host} asks you to take an online test or assessment. Open the site to do it yourself.` };
    default: return null;
  }
}

async function waitReady(client: CompanyClient, job: Job): Promise<CompanyForm> {
  return client.send({ type: 'CO_WAIT_READY', timeoutMs: COMPANY_PAGE_READY_TIMEOUT_MS }, companyFormSchema, job.jobId);
}

/** Clicks "Apply" / "Apply manually" and follows wherever it goes: same tab, a new tab, or a form drawn in place. */
async function clickApplyAndFollow(client: CompanyClient, job: Job): Promise<CompanyForm> {
  const before = new Set((await chrome.tabs.query({})).map((tab) => tab.id));
  const workerId = await getWorkerTabId();
  const beforeUrl = await getWorkerTabUrl();
  let click = { clicked: true, href: '', opensNewTab: false, text: '' };
  try {
    click = await client.send({ type: 'CO_CLICK_APPLY' }, applyClickSchema, job.jobId);
  } catch (error) {
    if (errorCode(error) !== 'PAGE_CHANGED') throw error;
  }
  if (!click.clicked) return client.send({ type: 'CO_READ_FORM' }, companyFormSchema, job.jobId);
  await log('company-apply', `Clicked "${click.text || 'Apply'}"`, { jobId: job.jobId });
  if (click.opensNewTab && click.href) {
    await navigateWorkerTab(click.href);
  } else {
    const opened = await waitForNewPage(before, workerId, beforeUrl, APPLY_CLICK_WAIT_MS);
    if (opened && opened !== (await getWorkerTabUrl())) await navigateWorkerTab(opened);
    else if (opened) await sleep(NEW_PAGE_SETTLE_MS);
  }
  return waitReady(client, job);
}

/** Submit / Next often loads a new page, which ends the old content script. Read the new page instead. */
async function readAfterClick(client: CompanyClient, job: Job, previousSignature: string): Promise<CompanyForm | 'left_site'> {
  try {
    return await client.send({ type: 'CO_WAIT_FORM_CHANGE', previousSignature, timeoutMs: COMPANY_FORM_TIMEOUT_MS }, companyFormSchema, job.jobId);
  } catch (error) {
    if (errorCode(error) !== 'PAGE_CHANGED' && errorCode(error) !== 'TIMEOUT') throw error;
  }
  await sleep(NEW_PAGE_SETTLE_MS);
  if (!isOffsiteUrl(await getWorkerTabUrl())) return 'left_site';
  return waitReady(client, job);
}

async function clickPrimary(client: CompanyClient, job: Job, allowSubmit: boolean, form: CompanyForm): Promise<{ action: 'submit' | 'review' | 'next' | 'none'; clicked: boolean }> {
  try {
    return await client.send({ type: 'CO_CLICK_PRIMARY', allowSubmit }, primaryClickSchema, job.jobId);
  } catch (error) {
    // The click went through and the page navigated before the reply came back.
    if (errorCode(error) !== 'PAGE_CHANGED' || !form.primaryButton) throw error;
    return { action: form.primaryButton, clicked: true };
  }
}

/** A better job description from the company's own page, when Naukri / LinkedIn only gave a snippet. */
async function keepDescription(job: Job, form: CompanyForm): Promise<void> {
  if (job.description.length >= SHORT_DESCRIPTION_CHARS || form.pageText.length <= job.description.length) return;
  job.description = form.pageText.slice(0, JOB_DESCRIPTION_CHARS_FOR_SCORING * 2);
  await updateJob(job.jobId, { description: job.description });
}

async function walkSite(runId: number, job: Job, settings: Settings, profile: CandidateProfile, memory: RunMemory): Promise<ApplyOutcome> {
  const qa: QaItem[] = job.qa ?? [];
  const dryRun = dryRunFor(settings, job);
  const client = workerCompanyClient();
  let form = await waitReady(client, job);
  let applyClicks = 0;
  let formPages = 0;
  let retriedErrors = false;
  const host = () => getWorkerTabUrl().then(hostOfUrl);

  for (let guard = 0; guard < COMPANY_MAX_FORM_PAGES + COMPANY_MAX_APPLY_CLICKS + 2; guard += 1) {
    await checkpoint(runId);
    const site = await host();
    if (form.page === 'success') return markApplied(job, qa, form, site);
    if (form.page === 'closed') {
      await updateJob(job.jobId, { status: 'closed', error: `${site} says this job is closed or no longer available` });
      await log('company-apply', `Closed - ${site} says the job is no longer available`, { jobId: job.jobId });
      return 'external';
    }
    const blocked = handOff(form, site);
    if (blocked) {
      if (form.page === 'login') memory.signInHosts.add(site);
      return markNeedsReview(job, qa, blocked);
    }
    if (form.page === 'job_description' || form.page === 'apply_choice') {
      if (applyClicks >= COMPANY_MAX_APPLY_CLICKS) return leaveForYou(job, `Clicked "Apply" ${applyClicks} times on ${site} but no application form opened`);
      await keepDescription(job, form);
      applyClicks += 1;
      form = await clickApplyAndFollow(client, job);
      continue;
    }
    if (form.page !== 'form') return leaveForYou(job, `No application form found on ${site}`);

    formPages += 1;
    if (formPages > COMPANY_MAX_FORM_PAGES) break;
    await log('company-apply', `${site} page ${formPages}: ${form.fields.length} questions`, { jobId: job.jobId });
    const unanswered = await fillCompanyPage(form, job, settings, profile, qa, client);
    if (unanswered) return markNeedsReview(job, qa, unanswered);

    const click = await clickPrimary(client, job, !dryRun, form);
    if (click.action === 'submit' && !click.clicked) {
      await updateJob(job.jobId, { lastDryRunId: runId, qa, error: undefined });
      await log('company-apply', `WOULD APPLY: ${job.title} @ ${job.company} on ${site} (score ${job.finalScore}) - form filled, not submitted (Test mode)`, { jobId: job.jobId });
      return 'dry_run';
    }
    if (click.action === 'none') return leaveForYou(job, `Filled the form on ${site} but found no Next or Submit button under it`);
    const previous = form.signature;
    const next = await readAfterClick(client, job, previous);
    if (next === 'left_site') return markFailed(job, qa, `After ${click.action} the site went back to Naukri / LinkedIn - check this application by hand`);
    form = next;
    if (form.page !== 'form') continue;
    if (form.errors.length > 0) {
      if (retriedErrors) return markNeedsReview(job, qa, { question: form.fields.find((field) => field.error)?.label ?? 'Form error', inputType: 'text', options: [], reason: `The site did not accept: ${form.errors.join('; ')}` });
      retriedErrors = true;
      formPages -= 1;
      await log('company-apply', `Site rejected an answer (${form.errors.join('; ')}) - answering again`, { jobId: job.jobId, level: 'warn' });
      continue;
    }
    // Never click Submit a second time on a page that gave no answer: it could send the application twice.
    if (click.action === 'submit') return markFailed(job, qa, `Clicked Submit on ${site} but the site showed no confirmation - check it by hand`);
    if (form.signature === previous) return markFailed(job, qa, `Clicked ${click.action} on ${site} but the form did not move on`);
  }
  return markFailed(job, qa, `The application had more than ${COMPANY_MAX_FORM_PAGES} pages`);
}

async function applyOne(runId: number, job: Job, settings: Settings, profile: CandidateProfile, memory: RunMemory): Promise<ApplyOutcome> {
  const problem = safetyProblem(job, settings, profile);
  if (problem) {
    if (isJobTooOld(job.postedAt, settings.maxJobAgeDays)) await updateJob(job.jobId, { status: 'stale', error: problem });
    else await updateJob(job.jobId, { error: `Not applied on the company site: ${problem}` });
    await log('company-apply', `Not applying on the company site - ${problem}`, { jobId: job.jobId, level: 'warn' });
    return 'external';
  }
  const allJobs = await db.jobs.toArray();
  const duplicate = findDuplicateApplication(job, allJobs, DUPLICATE_LOOKBACK_DAYS);
  if (duplicate) {
    await updateJob(job.jobId, { status: 'already_applied', error: `Already applied to "${duplicate.title}" at ${duplicate.company} (${jobPlatform(duplicate)}, job ${duplicate.jobId})` });
    await log('company-apply', `Skipped - same job already applied via ${jobPlatform(duplicate)} (${duplicate.jobId})`, { jobId: job.jobId });
    return 'already_applied';
  }
  const url = await resolveCompanyUrl(job);
  if (!url) return leaveForYou(job, 'No company application link on the job page');
  const route = classifyHost(url);
  if (route.tier === 'none') return leaveForYou(job, `The apply link (${route.host || url}) is not an application page`);
  if (route.tier === 'generic' && !settings.externalApply.anySite) return leaveForYou(job, `${route.host} is not a known application system, and "Any company website" is off in Setup`);
  if (memory.signInHosts.has(route.host)) {
    return markNeedsReview(job, job.qa ?? [], { question: `Sign in on ${route.host}`, inputType: 'signin', options: [], reason: `${route.host} asked for a sign-in earlier in this run. Sign in there once, then press "I signed in - try again".` });
  }
  if (appliedTodayOnHost(allJobs, route.host) >= settings.externalApply.perHostDaily) {
    await log('company-apply', `Skipped for today - already ${settings.externalApply.perHostDaily} applications on ${route.host} (Setup > per site per day)`, { jobId: job.jobId });
    return 'external';
  }
  if (!(await hasSitePermission(url))) return leaveForYou(job, `ApplyPilot is not allowed on ${route.host} yet. Setup > Company-site applications > "Allow company websites".`);

  await updateJob(job.jobId, { applyStartedRunId: runId, companySite: true, companyHost: route.host, atsName: route.ats ?? 'generic', error: undefined });
  const landed = await navigateWorkerTab(applyFormUrl(url));
  if (!isOffsiteUrl(landed)) return leaveForYou(job, `The ${route.host} link sent us back to ${hostOfUrl(landed) || 'the job board'}`);
  const landedHost = hostOfUrl(landed);
  if (landedHost !== route.host) {
    // careers.acme.com -> acme.wd3.myworkdayjobs.com: the real form lives on another site.
    if (!(await hasSitePermission(landed))) return leaveForYou(job, `${route.host} redirects to ${landedHost}, which ApplyPilot is not allowed on yet. Setup > Company-site applications > "Allow company websites".`);
    await updateJob(job.jobId, { companyHost: landedHost, atsName: adapterFor(landed)?.name ?? 'generic' });
  }
  await log('company-apply', `Opened ${landedHost} (${adapterFor(landed)?.label ?? 'any website - AI form filler'}) for ${job.title} @ ${job.company}`, { jobId: job.jobId });
  return walkSite(runId, job, settings, profile, memory);
}

export async function applyCompanySites(runId: number): Promise<void> {
  const run = await loadRun(runId);
  if (run.targetJobId) {
    await log('company-apply', 'Single-job apply does not continue onto company sites');
    return;
  }
  // Only this run's in-platform queues count; a job left queued on the other site must not block this step.
  const platforms = [run.steps.includes('APPLYING') && 'naukri', run.steps.includes('LI_APPLYING') && 'linkedin'].filter(Boolean);
  const stillQueued = (await db.jobs.where('status').equals('queued').toArray()).filter((job) => platforms.includes(jobPlatform(job))).length;
  if (stillQueued > 0) {
    await log('company-apply', `Not opening company sites - ${stillQueued} jobs are still queued for Naukri or LinkedIn`);
    return;
  }

  const settings = await getSettings();
  if (!settings.externalApply.enabled) {
    await log('company-apply', 'Company-site applications are off in Setup - company-site jobs stay under "Company site" for you');
    return;
  }
  const profile = await getProfile();
  if (!profile) return log('company-apply', 'No profile yet - company sites left for you', { level: 'warn' });

  const today = todayDateString();
  const review = (await db.jobs.where('status').equals('needs_review').toArray()).filter((job) => job.companySite && job.autoRetryDate !== today);
  const parked = await db.jobs.where('status').equals('external').toArray();
  const jobs = [...parked, ...review].filter((job) => job.lastDryRunId !== runId).sort(compareForQueue);
  const budget = settings.externalApply.maxPerRun;
  const tiers = jobs.reduce<Record<string, number>>((counts, job) => {
    const tier = job.companyUrl ? classifyHost(job.companyUrl).tier : 'link not read yet';
    counts[tier] = (counts[tier] ?? 0) + 1;
    return counts;
  }, {});
  await log('company-apply', `In-platform queue is empty. ${jobs.length} company-site jobs (${Object.entries(tiers).map(([tier, count]) => `${count} ${tier}`).join(', ') || 'none'}). Applying to up to ${budget}.`);

  const memory: RunMemory = { signInHosts: new Set() };
  let started = 0;
  for (const job of jobs) {
    await checkpoint(runId);
    if (started >= budget) {
      await log('company-apply', `Reached this run's company-site limit of ${budget} (Setup > Company-site applications)`);
      return;
    }
    const appliedToday = await countAppliedToday(jobPlatform(job));
    const cap = dailyCapFor(settings, job);
    if (appliedToday >= cap) {
      await log('company-apply', `Daily cap reached for ${jobPlatform(job)} (${appliedToday}/${cap}) - leaving the rest`, { jobId: job.jobId });
      continue;
    }
    let outcome: ApplyOutcome = 'external';
    try {
      outcome = await applyOne(runId, job, settings, profile, memory);
    } catch (error) {
      if (isRunLevelError(error)) throw error;
      await updateJob(job.jobId, { status: 'failed', error: `${errorMessage(error)} (job ${job.jobId})` });
      outcome = 'failed';
      await log('company-apply', `FAILED: ${errorMessage(error)}`, { jobId: job.jobId, level: 'error' });
    }
    if (outcome === 'applied' || outcome === 'dry_run' || outcome === 'needs_review' || outcome === 'failed') started += 1;
    if (outcome === 'applied') await bumpCounter(runId, 'applied');
    if (outcome === 'needs_review') await bumpCounter(runId, 'needsReview');
    if (outcome === 'failed') await bumpCounter(runId, 'failed');
    if (outcome !== 'external' && outcome !== 'already_applied') {
      await waitWithCheckpoints(runId, randomBetween(COMPANY_DELAY_BETWEEN_APPLIES_MS.min, COMPANY_DELAY_BETWEEN_APPLIES_MS.max), WAIT_REASONS.afterCompanyApply);
    }
  }
}
