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
  COMPANY_CAPTCHA_WAIT_MS, COMPANY_DELAY_BETWEEN_APPLIES_MS, COMPANY_FIX_TRIES, COMPANY_FORM_TIMEOUT_MS, COMPANY_MAX_APPLY_CLICKS, COMPANY_MAX_FORM_PAGES, COMPANY_PAGE_READY_TIMEOUT_MS,
  DUPLICATE_LOOKBACK_DAYS, JOB_DESCRIPTION_CHARS_FOR_SCORING,
} from '../../config';
import { countAppliedToday, db, getProfile, getSettings, jobPlatform, todayDateString, updateJob } from '../../db/database';
import type { CandidateProfile, Job, QaItem, Settings } from '../../db/types';
import { isJobTooOld } from '../../matching/postedDate';
import { allowJobSitePopups } from '../../orchestrator/allowJobSitePopups';
import { hasSitePermission, workerCompanyClient, type CompanyClient } from '../../orchestrator/companyClient';
import { isRunLevelError } from '../../orchestrator/jobFailures';
import { bumpCounter, checkpoint, loadRun, WAIT_REASONS, waitWithCheckpoints } from '../../orchestrator/runState';
import { getWorkerTabId, getWorkerTabUrl, navigateWorkerTab, sendToContent } from '../../orchestrator/workerTab';
import { errorCode, errorMessage } from '../../shared/errors';
import { log } from '../../shared/log';
import {
  acpLinkSchema, applyClickSchema, clickedSchema, companyFormSchema, jobDetailSchema, linkedInJobDetailSchema, openedAddressSchema, pageDescriptionSchema, primaryClickSchema,
  type CompanyForm,
} from '../../shared/messages';
import { randomBetween, sleep } from '../../shared/sleep';
import { adapterFor } from '../../company/adapters';
import { SUCCESS_TEXT } from '../../company/classifyPage';
import { ACP_PAGE_PATH, NAUKRI_COMPANY_REDIRECT_PATH } from '../../naukri/selectors';
import { applyFormUrl, classifyHost, hostOfUrl, isOffsiteUrl } from '../../company/hosts';
import { appliedTodayOnHost, findDuplicateApplication } from '../../company/policy';
import { filterJob } from '../4-filterJobs';
import { effectiveDailyCap, compareForQueue } from '../7-queueJobs';
import type { ApplyOutcome } from '../8-applyToJob';
import { linkedInDailyCap } from '../linkedin/li-7-queueJobs';
import { fillCompanyPage, type UnansweredQuestion } from './fillCompanyPage';

// Naukri may open its own redirect tab first, which then opens the company site.
const CLICK_REDIRECT_WAIT_MS = 15_000;
const APPLY_CLICK_WAIT_MS = 5_000;
const NEW_PAGE_SETTLE_MS = 3_000;
const SHORT_DESCRIPTION_CHARS = 300;

/** What this run learned about sites: one sign-in wall is enough to stop opening that site again today. */
interface RunMemory {
  signInHosts: Set<string>;
  notAllowedHosts: Set<string>; // company sites skipped because "Allow company websites" is not granted yet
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

/** What the Naukri / LinkedIn job page shows NOW, when it no longer leads to a company site. */
type PageChanged = { changed: 'already_applied' | 'in_platform' | 'closed' | 'no_button'; site: string };

/**
 * Re-read the Naukri or LinkedIn job page, and click the company-site button if the URL is not in the page.
 * The page may have changed since the job was found: "Applied" (you applied yourself), a normal Apply button,
 * closed / expired (no button at all) - that is reported instead of "no company link".
 */
async function resolveCompanyUrl(job: Job): Promise<string | PageChanged> {
  if (knownUrl(job)) return knownUrl(job);
  await navigateWorkerTab(job.url);
  const linkedIn = jobPlatform(job) === 'linkedin';
  const site = linkedIn ? 'LinkedIn' : 'Naukri';
  let detail: { applyType: string; companyUrl?: string };
  try {
    detail = linkedIn
      ? await sendToContent({ type: 'LI_SCRAPE_JOB' }, linkedInJobDetailSchema, context(job))
      : await sendToContent({ type: 'SCRAPE_JOB_DETAIL' }, jobDetailSchema, context(job));
  } catch (error) {
    if (errorCode(error) !== 'SELECTOR_MISSING') throw error;
    return { changed: 'no_button', site };
  }
  if (detail.applyType === 'already_applied') return { changed: 'already_applied', site };
  if (detail.applyType === 'closed') return { changed: 'closed', site };
  if (detail.applyType !== 'external') return { changed: 'in_platform', site };
  if (detail.companyUrl) await rememberUrl(job, detail.companyUrl);
  return knownUrl(job) || clickThrough(job, linkedIn ? 'LI_CLICK_EXTERNAL' : 'CLICK_COMPANY_SITE');
}

async function handlePageChanged(job: Job, page: PageChanged): Promise<ApplyOutcome> {
  if (page.changed === 'already_applied') {
    await updateJob(job.jobId, { status: 'already_applied', error: `${page.site} now shows this job as Applied` });
    await log('company-apply', `${page.site} shows Applied - nothing to do`, { jobId: job.jobId });
    return 'already_applied';
  }
  if (page.changed === 'closed') {
    await updateJob(job.jobId, { status: 'closed', error: `${page.site} says this job is closed` });
    return 'external';
  }
  if (page.changed === 'in_platform') {
    // Now a normal Apply button: back to the in-platform queue (all safety checks run again there).
    await updateJob(job.jobId, { status: 'scored', companySite: false, error: `${page.site} now applies on its own page - moved back to the normal queue` });
    await log('company-apply', `${page.site} now has a normal Apply button - back to the ${page.site} queue`, { jobId: job.jobId });
    return 'external';
  }
  return leaveForYou(job, `The ${page.site} job page shows no Apply or company-site button any more (the job may be closed or expired) - check it by hand`);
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
  else if (command === 'CLICK_COMPANY_SITE') await rememberUrl(job, await followNaukriRedirect(job, landed));
  return knownUrl(job);
}

/**
 * The click did not reach the company site. Naukri tried to open its redirect link (saveCompanyApply) in a new
 * tab, Chrome blocked it (no person clicked), and Naukri showed /myapply/showAcp instead - a page with no link.
 * The open-catcher wrote the redirect link down: opening it in the worker tab records the apply on Naukri and
 * forwards to the company's site, exactly as a person's click does. Last resort: read a link from showAcp.
 */
async function followNaukriRedirect(job: Job, landed: string): Promise<string> {
  let opened = '';
  try {
    opened = (await sendToContent({ type: 'READ_OPENED_ADDRESS' }, openedAddressSchema, context(job))).url;
  } catch (error) {
    if (isRunLevelError(error)) throw error;
    await log('company-apply', `Could not read the address Naukri tried to open: ${errorMessage(error)}`, { jobId: job.jobId, level: 'warn' });
  }
  if (opened && isOffsiteUrl(opened)) {
    await log('company-apply', `Chrome blocked Naukri's new tab - using the address it tried to open: ${opened}`, { jobId: job.jobId });
    return opened;
  }
  if (opened.includes(NAUKRI_COMPANY_REDIRECT_PATH)) {
    await log('company-apply', 'Chrome blocked Naukri\'s new tab - opening Naukri\'s company-site redirect link in this tab', { jobId: job.jobId });
    const reached = await openNaukriRedirect(opened);
    if (isOffsiteUrl(reached)) {
      await log('company-apply', `Naukri forwarded to ${reached}`, { jobId: job.jobId });
      return reached;
    }
    await log('company-apply', `Naukri's redirect link stayed on ${reached || 'Naukri'} - no company site`, { jobId: job.jobId, level: 'warn' });
    return '';
  }
  if (opened.includes(ACP_PAGE_PATH) && !landed.includes(ACP_PAGE_PATH)) {
    await navigateWorkerTab(opened);
    return readAcpLink(job);
  }
  if (!opened) await log('company-apply', 'Naukri did not try to open any page after the click', { jobId: job.jobId, level: 'warn' });
  return landed.includes(ACP_PAGE_PATH) ? readAcpLink(job) : '';
}

/** Opens Naukri's redirect link in the worker tab and waits until it has forwarded off Naukri (or time runs out). */
async function openNaukriRedirect(url: string): Promise<string> {
  try {
    await navigateWorkerTab(url);
  } catch (error) {
    // The forward to a slow company site can outlast the load wait; where the tab got to is checked below.
    if (isRunLevelError(error)) throw error;
    console.log('[company] Naukri redirect still loading', error);
  }
  const deadline = Date.now() + CLICK_REDIRECT_WAIT_MS;
  let here = await getWorkerTabUrl();
  while (!isOffsiteUrl(here) && Date.now() < deadline) {
    await sleep(500);
    here = await getWorkerTabUrl();
  }
  return here;
}

/**
 * Naukri's /myapply/showAcp page ("apply on company site") tries to open the company site in a new tab by
 * itself, which Chrome blocks without a real click - so the link is read from the page instead.
 */
async function readAcpLink(job: Job): Promise<string> {
  try {
    const link = await sendToContent({ type: 'READ_ACP_LINK' }, acpLinkSchema, context(job));
    await log('company-apply', `Company link found on Naukri's "apply on company site" page (${link.from}): ${link.url}`, { jobId: job.jobId });
    return link.url;
  } catch (error) {
    if (isRunLevelError(error)) throw error;
    await log('company-apply', `No company link on Naukri's "apply on company site" page: ${errorMessage(error)}`, { jobId: job.jobId, level: 'warn' });
    return '';
  }
}

/**
 * After a click: the URL of a page it opened - in this tab (navigation) or in a new tab (which is closed;
 * the caller opens that URL in the worker tab). Empty when nothing navigated (the page changed in place).
 */
export async function waitForNewPage(tabsBefore: Set<number | undefined>, workerId: number, beforeUrl: string, waitMs: number): Promise<string> {
  const deadline = Date.now() + waitMs;
  let lastSeen = '';
  // The worker tab and every tab opened from it after the click (Naukri's redirect tab can open the company site
  // in yet another tab). A tab with no opener counts too: Naukri opens company sites with "noopener", which hides
  // the opener. A tab you open from another page has that page as its opener and is left alone.
  const chain = new Set<number>([workerId]);
  const stray = new Set<number>();
  while (Date.now() < deadline) {
    const here = await getWorkerTabUrl();
    if (here && here !== beforeUrl && /^https?:/i.test(here)) {
      // Naukri / LinkedIn often pass through their own redirect page first: wait for the company's page.
      if (isOffsiteUrl(here)) return closeTabs(stray, here);
      lastSeen = here;
    }
    const opened = (await chrome.tabs.query({})).filter((tab) => tab.id !== undefined && tab.id !== workerId && !tabsBefore.has(tab.id)
      && (tab.openerTabId === undefined || chain.has(tab.openerTabId)));
    for (const tab of opened) {
      chain.add(tab.id as number);
      const openedUrl = tab.url || tab.pendingUrl || '';
      if (isOffsiteUrl(openedUrl)) {
        stray.add(tab.id as number); // the caller opens this address in the worker tab
        return closeTabs(stray, openedUrl);
      }
      if (/^https?:/i.test(openedUrl)) stray.add(tab.id as number);
    }
    await sleep(500);
  }
  await closeTabs(stray, '');
  if (lastSeen) await log('company-apply', `After the click the tab only reached ${lastSeen} (still the job site)`);
  return lastSeen;
}

/** Closes the extra tabs a click opened (the worker tab carries on), then returns `url`. */
async function closeTabs(tabIds: Set<number>, url: string): Promise<string> {
  for (const tabId of tabIds) await chrome.tabs.remove(tabId).catch((error) => console.log('[company] could not close an opened tab', error));
  return url;
}

/** Chrome only lets YOU grant "Allow company websites" (one click in Setup): say so once per run, not in the log only. */
async function askToAllowSites(hosts: Set<string>): Promise<void> {
  const names = [...hosts].slice(0, 3).join(', ');
  await log('company-apply', `${hosts.size} company site(s) skipped because "Allow company websites" is not granted: ${[...hosts].join(', ')}. Setup > Company-site applications > "Allow company websites" (one click).`, { level: 'warn' });
  try {
    await chrome.notifications.create({
      type: 'basic', iconUrl: chrome.runtime.getURL('/icon/128.png'), title: 'ApplyPilot: allow company websites',
      message: `${hosts.size} job(s) on ${names}${hosts.size > 3 ? '...' : ''} were skipped. Open ApplyPilot > Setup > "Allow company websites" once.`,
    });
  } catch (error) {
    console.log('[company] notification failed', error);
  }
}

/** What the company page shows when an application stops there - for Debug > "Copy company-site report". */
async function recordPage(client: CompanyClient, job: Job, why: string): Promise<void> {
  try {
    const { text } = await client.send({ type: 'CO_DESCRIBE_PAGE' }, pageDescriptionSchema, job.jobId);
    await db.debugSnapshots.add({
      ts: new Date().toISOString(), jobId: job.jobId, step: 'company-apply', url: await getWorkerTabUrl(), selectorKey: 'companyPage',
      title: `${job.title} @ ${job.company}`, html: '', evidence: `Why it stopped: ${why}\n\n${text}`,
    });
  } catch (error) {
    console.log('[company] could not record the page', error);
  }
}

/** After Submit the confirmation can take a few seconds (or come in place of the form): look again before deciding. */
async function confirmationAfterSubmit(client: CompanyClient, job: Job, form: CompanyForm): Promise<CompanyForm> {
  let current = form;
  for (let attempt = 0; attempt < 3 && current.page !== 'success'; attempt += 1) {
    await sleep(NEW_PAGE_SETTLE_MS);
    try {
      current = await client.send({ type: 'CO_READ_FORM' }, companyFormSchema, job.jobId);
    } catch (error) {
      if (isRunLevelError(error)) throw error;
    }
  }
  return current;
}

// Written at the start of the job's error, so a second temporary failure in a row fails the job for real.
const TEMPORARY_RETRY_NOTE = 'The page did not load or changed while ApplyPilot was reading it';

function isTemporaryPageError(error: unknown): boolean {
  return errorCode(error) === 'TIMEOUT' || errorCode(error) === 'PAGE_CHANGED';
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

async function walkSite(runId: number, job: Job, settings: Settings, profile: CandidateProfile, memory: RunMemory, startHost: string): Promise<ApplyOutcome> {
  const qa: QaItem[] = job.qa ?? [];
  const dryRun = dryRunFor(settings, job);
  const client = workerCompanyClient();
  let form = await waitReady(client, job);
  let applyClicks = 0;
  let formPages = 0;
  let fixTries = 0; // the site refused this page: boxes fixed and Next / Submit pressed again
  let submitted = false; // Submit was clicked and the site has not said "no" (errors) since
  let lastSite = '';

  for (let guard = 0; guard < COMPANY_MAX_FORM_PAGES + COMPANY_MAX_APPLY_CLICKS + 2; guard += 1) {
    await checkpoint(runId);
    const pageUrl = await getWorkerTabUrl();
    const site = hostOfUrl(pageUrl);
    if (form.page === 'success') {
      if (submitted) return markApplied(job, qa, form, site);
      // A "thank you / applied" page before WE submitted is no proof of anything (or you applied there before).
      return leaveForYou(job, `${site} shows a "thank you / applied" page before ApplyPilot submitted anything - check this job by hand`);
    }
    if (submitted) {
      form = await confirmationAfterSubmit(client, job, form);
      if (form.page === 'success') return markApplied(job, qa, form, site);
      // Some sites (Zoho Recruit) go back to the job page after Submit and say "applied successfully" in a banner there.
      const banner = form.page === 'job_description' ? SUCCESS_TEXT.exec(form.pageText.slice(0, 3_000)) : null;
      if (banner) return markApplied(job, qa, { ...form, successText: banner[0] }, site);
      const reason = `Clicked Submit on ${site} but the site showed no confirmation ApplyPilot recognises - the application MAY have been sent: check it on ${site} before applying again (Submit is never clicked twice)`;
      await recordPage(client, job, reason);
      return markFailed(job, qa, reason);
    }
    if (site !== lastSite) {
      // Apply / Next can move to another site (careers.acme.com -> acme.wd3.myworkdayjobs.com): its rules apply too.
      const problem = await hostProblem(pageUrl, settings, memory);
      if (problem) return problem.signIn ? markNeedsReview(job, qa, problem.signIn) : leaveForYou(job, problem.reason);
      lastSite = site;
    }
    if (form.page === 'closed') {
      await updateJob(job.jobId, { status: 'closed', error: `${site} says this job is closed or no longer available` });
      await log('company-apply', `Closed - ${site} says the job is no longer available`, { jobId: job.jobId });
      return 'external';
    }
    if (form.page === 'captcha') {
      // A whole-page "verify you are human" check: you click it, then the application carries on by itself.
      const after = await waitForYou(runId, job, client, site);
      if (after) {
        form = after;
        continue;
      }
    }
    const blocked = handOff(form, site);
    if (blocked) {
      // Remembered under both names, so later jobs reaching this site through either link stop too.
      if (form.page === 'login') [site, startHost].forEach((name) => memory.signInHosts.add(name));
      return markNeedsReview(job, qa, blocked);
    }
    // Inside the form flow, a page with no questions but a Submit / Review button is the final review page
    // (Workday). It is never treated as a job page: clicking "Apply" there could submit, even in Test mode.
    const reviewPage = formPages > 0 && form.page !== 'form';
    if (!reviewPage && (form.page === 'job_description' || form.page === 'apply_choice')) {
      if (applyClicks >= COMPANY_MAX_APPLY_CLICKS) {
        await recordPage(client, job, 'no application form after Apply');
        return leaveForYou(job, `Clicked "Apply" ${applyClicks} times on ${site} but no application form opened`);
      }
      await keepDescription(job, form);
      applyClicks += 1;
      form = await clickApplyAndFollow(client, job);
      continue;
    }
    if (form.page !== 'form' && !reviewPage) {
      await recordPage(client, job, 'no application form found');
      return leaveForYou(job, `No application form found on ${site}`);
    }

    formPages += 1;
    if (formPages > COMPANY_MAX_FORM_PAGES) break;
    await log('company-apply', `${site} ${reviewPage ? 'review page' : `page ${formPages}: ${form.fields.length} questions`}`, { jobId: job.jobId });
    if (!reviewPage) {
      const unanswered = await fillCompanyPage(form, job, settings, profile, qa, client);
      if (unanswered) return markNeedsReview(job, qa, unanswered);
      await checkpoint(runId); // Stop / Pause pressed while the page was filled: never click Next / Submit
    }
    if (form.captcha && !form.captchaSolved && !dryRun) {
      const after = await waitForYou(runId, job, client, site);
      if (!after) return markNeedsReview(job, qa, { question: `Captcha on ${site}`, inputType: 'captcha', options: [], reason: `${site} shows a captcha on the form and nobody solved it within ${COMPANY_CAPTCHA_WAIT_MS / 60_000} minutes. ApplyPilot never solves captchas - open the site, solve it and submit there, or press "Try again" when you are at the computer.` });
      form = after;
    }

    // Live mode: from here the click may be Submit. If Chrome restarts now, the job must not be submitted again.
    if (!dryRun) await updateJob(job.jobId, { companySubmitRunId: runId });
    const click = await clickPrimary(client, job, !dryRun, form);
    if (click.action === 'submit' && !click.clicked) {
      await updateJob(job.jobId, { lastDryRunId: runId, qa, error: undefined });
      await log('company-apply', `WOULD APPLY: ${job.title} @ ${job.company} on ${site} (score ${job.finalScore}) - form filled, not submitted (Test mode)`, { jobId: job.jobId });
      return 'dry_run';
    }
    if (click.action === 'none') {
      await recordPage(client, job, 'no Next / Submit button');
      return leaveForYou(job, reviewPage ? `No application form found on ${site}` : `Filled the form on ${site} but found no Next or Submit button under it`);
    }
    if (click.action === 'submit') submitted = true;
    const previous = form.signature;
    let next: CompanyForm | 'left_site';
    try {
      next = await readAfterClick(client, job, previous);
    } catch (error) {
      if (isRunLevelError(error) || click.action !== 'submit') throw error;
      // Often the confirmation page on another site / a page ApplyPilot may not read: never treat it as "not sent".
      return markFailed(job, qa, `Clicked Submit on ${site}, then the page changed to one ApplyPilot cannot read (${errorMessage(error).slice(0, 120)}) - the application MAY have been sent: check it on ${site} before applying again`);
    }
    if (next === 'left_site') return markFailed(job, qa, `After ${click.action} the site went back to Naukri / LinkedIn - check this application by hand`);
    form = next;
    if (form.page !== 'form') continue;
    const problems = pageProblems(form, form.signature === previous);
    if (problems.length > 0) {
      submitted = false; // the site refused the page, so nothing was sent: fixing it and pressing Submit again is safe
      if (fixTries >= COMPANY_FIX_TRIES) {
        await recordPage(client, job, `site still refused the form: ${problems.join('; ')}`);
        return markNeedsReview(job, qa, { question: form.fields.find((field) => field.error)?.label ?? 'Form error', inputType: 'text', options: [], reason: `${site} still did not accept the form after ${fixTries} fixes: ${problems.join('; ')}` });
      }
      fixTries += 1;
      formPages -= 1;
      await log('company-apply', `${site} did not accept ${click.action}: ${problems.join('; ')} - fixing those boxes and trying again (${fixTries}/${COMPANY_FIX_TRIES})`, { jobId: job.jobId, level: 'warn' });
      continue;
    }
    if (form.signature !== previous) fixTries = 0; // a new page gets its own tries
    else if (form.captcha && !form.captchaSolved) submitted = false; // the captcha only showed on Submit: nothing was sent yet
    else if (!submitted) {
      await recordPage(client, job, `${click.action} did not move the form on`);
      return markFailed(job, qa, `Clicked ${click.action} on ${site} but the form did not move on`);
    }
  }
  return markFailed(job, qa, `The application had more than ${COMPANY_MAX_FORM_PAGES} pages`);
}

/**
 * Why the site refused Next / Submit: the messages it shows (under boxes and above the form), and - when the page
 * did not move at all - every required box that is still empty (sites often just do nothing then).
 */
export function pageProblems(form: CompanyForm, stuck: boolean): string[] {
  const empty = stuck ? form.fields.filter((field) => field.required && field.kind !== 'resume' && field.value.length === 0).map((field) => `"${field.label}" is empty`) : [];
  return Array.from(new Set([...form.errors.filter((error) => error !== 'invalid'), ...form.fields.filter((field) => field.error === 'invalid').map((field) => `"${field.label}" is marked invalid`), ...empty]));
}

/**
 * A captcha or "verify you are human" check. ApplyPilot never solves those: it brings the tab to the front, tells you,
 * and waits while you solve it - then the application carries on by itself (and Submit is pressed for you).
 * Returns the page after you solved it, or null when nobody did within COMPANY_CAPTCHA_WAIT_MS.
 */
async function waitForYou(runId: number, job: Job, client: CompanyClient, site: string): Promise<CompanyForm | null> {
  const tabId = await getWorkerTabId();
  try {
    const tab = await chrome.tabs.update(tabId, { active: true });
    if (tab?.windowId !== undefined) await chrome.windows.update(tab.windowId, { focused: true });
    await chrome.notifications.create({
      type: 'basic', iconUrl: chrome.runtime.getURL('/icon/128.png'), title: 'ApplyPilot needs you for a moment',
      message: `${site} shows a captcha. Solve it in the ApplyPilot tab - the application then continues by itself.`,
    });
  } catch (error) {
    console.log('[company] could not show the tab / notification', error);
  }
  await log('company-apply', `Captcha on ${site} - waiting up to ${COMPANY_CAPTCHA_WAIT_MS / 60_000} min for you to solve it in the ApplyPilot tab`, { jobId: job.jobId, level: 'warn' });
  const deadline = Date.now() + COMPANY_CAPTCHA_WAIT_MS;
  while (Date.now() < deadline) {
    await waitWithCheckpoints(runId, 3_000, WAIT_REASONS.waitingForYou);
    let now: CompanyForm;
    try {
      now = await client.send({ type: 'CO_READ_FORM' }, companyFormSchema, job.jobId);
    } catch (error) {
      if (isRunLevelError(error)) throw error;
      continue; // the check page is reloading after you solved it
    }
    if (now.page !== 'captcha' && (!now.captcha || now.captchaSolved)) {
      await log('company-apply', `Captcha on ${site} solved - carrying on`, { jobId: job.jobId });
      return now;
    }
  }
  return null;
}

/** The per-site rules for a site we just reached: "Any company website", a sign-in wall seen earlier, the per-site daily limit. */
async function hostProblem(pageUrl: string, settings: Settings, memory: RunMemory): Promise<{ reason: string; signIn?: UnansweredQuestion } | null> {
  const site = hostOfUrl(pageUrl);
  if (!site) return null;
  if (memory.signInHosts.has(site)) {
    const reason = `${site} asked for a sign-in earlier in this run. Sign in there once, then press "I signed in - try again".`;
    return { reason, signIn: { question: `Sign in on ${site}`, inputType: 'signin', options: [], reason } };
  }
  const route = classifyHost(pageUrl);
  if (route.tier === 'generic' && !settings.externalApply.anySite) return { reason: `${site} is not a known application system, and "Any company website" is off in Setup` };
  if (appliedTodayOnHost(await db.jobs.toArray(), site) >= settings.externalApply.perHostDaily) {
    return { reason: `Already ${settings.externalApply.perHostDaily} applications on ${site} today (Setup > per site per day) - try again tomorrow` };
  }
  return null;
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
  if (job.companySubmitRunId !== undefined) {
    // Chrome stopped ApplyPilot right around a Submit click on this job: it may already be sent. Never submit twice.
    await updateJob(job.jobId, { companySubmitRunId: undefined });
    return markFailed(job, job.qa ?? [], `ApplyPilot may have pressed Submit on ${job.companyHost ?? 'the company site'} just before Chrome restarted it - check this application by hand`);
  }
  let resolved: Awaited<ReturnType<typeof resolveCompanyUrl>>;
  try {
    resolved = await resolveCompanyUrl(job);
  } catch (error) {
    if (!isTemporaryPageError(error) || job.error?.startsWith(TEMPORARY_RETRY_NOTE)) throw error;
    return leaveForYou(job, `${TEMPORARY_RETRY_NOTE} (${errorMessage(error).slice(0, 120)}) - tried again in the next run`);
  }
  if (typeof resolved !== 'string') return handlePageChanged(job, resolved);
  const url = resolved;
  if (!url) return leaveForYou(job, `Clicked the "Apply on company site" button on ${jobPlatform(job) === 'linkedin' ? 'LinkedIn' : 'Naukri'} but no company page opened within ${CLICK_REDIRECT_WAIT_MS / 1000} s - check it by hand`);
  const route = classifyHost(url);
  if (route.tier === 'none') return leaveForYou(job, `The apply link (${route.host || url}) is not an application page`);
  if (route.tier === 'generic' && !settings.externalApply.anySite) return leaveForYou(job, `${route.host} is not a known application system, and "Any company website" is off in Setup`);
  if (memory.signInHosts.has(route.host)) {
    return markNeedsReview(job, job.qa ?? [], { question: `Sign in on ${route.host}`, inputType: 'signin', options: [], reason: `${route.host} asked for a sign-in earlier in this run. Sign in there once, then press "I signed in - try again".` });
  }
  if (appliedTodayOnHost(allJobs, route.host) >= settings.externalApply.perHostDaily) {
    await updateJob(job.jobId, { error: `Not opened yet: already ${settings.externalApply.perHostDaily} applications on ${route.host} today - tried again tomorrow` });
    await log('company-apply', `Skipped for today - already ${settings.externalApply.perHostDaily} applications on ${route.host} (Setup > per site per day)`, { jobId: job.jobId });
    return 'external';
  }
  if (!(await hasSitePermission(url))) {
    memory.notAllowedHosts.add(route.host);
    return leaveForYou(job, `ApplyPilot is not allowed on ${route.host} yet. Setup > Company-site applications > "Allow company websites".`);
  }

  await updateJob(job.jobId, { applyStartedRunId: runId, companySite: true, companyHost: route.host, atsName: route.ats ?? 'generic', error: undefined });
  try {
    return await openAndWalk(runId, job, settings, profile, memory, url, route.host);
  } catch (error) {
    // A page that did not load or changed under us, before any Next / Submit was pressed: nothing was sent, so try
    // once more in the next run instead of failing the job for good. Once a button was pressed, never retry.
    const pressed = (await db.jobs.get(job.jobId))?.companySubmitRunId === runId;
    if (pressed || !isTemporaryPageError(error) || job.error?.startsWith(TEMPORARY_RETRY_NOTE)) throw error;
    return leaveForYou(job, `${TEMPORARY_RETRY_NOTE} on ${route.host} (${errorMessage(error).slice(0, 120)}) - tried again in the next run`);
  } finally {
    // The outcome is known (or the error is recorded): only a Chrome restart in the middle leaves the marker set.
    await updateJob(job.jobId, { companySubmitRunId: undefined });
  }
}

async function openAndWalk(runId: number, job: Job, settings: Settings, profile: CandidateProfile, memory: RunMemory, url: string, startHost: string): Promise<ApplyOutcome> {
  const landed = await navigateWorkerTab(applyFormUrl(url));
  if (!isOffsiteUrl(landed)) return leaveForYou(job, `The ${startHost} link sent us back to ${hostOfUrl(landed) || 'the job board'}`);
  const landedHost = hostOfUrl(landed);
  if (landedHost !== startHost) {
    // careers.acme.com -> acme.wd3.myworkdayjobs.com: the real form lives on another site.
    if (!(await hasSitePermission(landed))) return leaveForYou(job, `${startHost} redirects to ${landedHost}, which ApplyPilot is not allowed on yet. Setup > Company-site applications > "Allow company websites".`);
    await updateJob(job.jobId, { companyHost: landedHost, atsName: adapterFor(landed)?.name ?? 'generic' });
  }
  await log('company-apply', `Opened ${landedHost} (${adapterFor(landed)?.label ?? 'any website - AI form filler'}) for ${job.title} @ ${job.company}`, { jobId: job.jobId });
  return walkSite(runId, job, settings, profile, memory, startHost);
}

export async function applyCompanySites(runId: number): Promise<void> {
  const run = await loadRun(runId);
  if (run.targetJobId) {
    await log('company-apply', 'Single-job apply does not continue onto company sites');
    return;
  }
  // This step comes after APPLYING / LI_APPLYING in the run, so the in-platform apply is finished for this run:
  // its queue is empty, or it stopped at the per-run limit or the daily cap (COMPANY_SITE_APPLY.md table).
  // Jobs still queued after a limit wait for the next run; they must not keep company sites waiting forever.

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
  // A run resumed after Chrome restarted its background must not go through the same jobs again.
  const jobs = [...parked, ...review].filter((job) => job.lastDryRunId !== runId && job.companyTriedRunId !== runId).sort(compareForQueue);
  const budget = settings.externalApply.maxPerRun;
  const tiers = jobs.reduce<Record<string, number>>((counts, job) => {
    const tier = job.companyUrl ? classifyHost(job.companyUrl).tier : 'link not read yet';
    counts[tier] = (counts[tier] ?? 0) + 1;
    return counts;
  }, {});
  await log('company-apply', `In-platform queue is empty. ${jobs.length} company-site jobs (${Object.entries(tiers).map(([tier, count]) => `${count} ${tier}`).join(', ') || 'none'}). Applying to up to ${budget}.`);

  if (jobs.length > 0) await allowJobSitePopups();
  const memory: RunMemory = { signInHosts: new Set(), notAllowedHosts: new Set() };
  try {
    await applyEach(runId, jobs, settings, profile, memory, budget);
  } finally {
    if (memory.notAllowedHosts.size > 0) await askToAllowSites(memory.notAllowedHosts);
  }
}

async function applyEach(runId: number, jobs: Job[], settings: Settings, profile: CandidateProfile, memory: RunMemory, budget: number): Promise<void> {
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
      await updateJob(job.jobId, { error: `Not opened yet: the ${jobPlatform(job)} daily cap (${cap}) was reached - tried again in the next run` });
      await log('company-apply', `Daily cap reached for ${jobPlatform(job)} (${appliedToday}/${cap}) - leaving the rest`, { jobId: job.jobId });
      continue;
    }
    let outcome: ApplyOutcome = 'external';
    await updateJob(job.jobId, { companyTriedRunId: runId });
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
