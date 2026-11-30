/**
 * FILE: steps/company/assistFill.ts
 * WHAT: "Fill this page": fills the application form in the tab YOU are looking at, with the same engine as the
 *       company step, then stops. It never clicks Next or Submit - you check the page and click it yourself.
 *       For sites the run left for you (sign-in, captcha, unusual forms) and any job you found yourself.
 * CALLED BY: entrypoints/background.ts (ASSIST_FILL_TAB from the side panel)
 */
import { COMPANY_PAGE_READY_TIMEOUT_MS } from '../../config';
import { db, getProfile, getSettings } from '../../db/database';
import { getActiveRun } from '../../orchestrator/runState';
import type { Job, QaItem } from '../../db/types';
import { hasSitePermission, tabCompanyClient } from '../../orchestrator/companyClient';
import { getWorkerTabId } from '../../orchestrator/workerTab';
import { makeError } from '../../shared/errors';
import { log } from '../../shared/log';
import { companyFormSchema } from '../../shared/messages';
import { hostOfUrl, isOffsiteUrl } from '../../company/hosts';
import { fillCompanyPage } from './fillCompanyPage';

const PAGE_HELP: Record<string, string> = {
  job_description: 'This is the job page. Click "Apply" on it first, then press "Fill this page" again.',
  apply_choice: 'Choose "Apply manually" on the page first, then press "Fill this page" again.',
  login: 'The site wants you to sign in or create an account first. Do that, then press "Fill this page" again.',
  otp: 'Enter the verification code the site sent you, then press "Fill this page" again.',
  captcha: 'Solve the captcha on the page first.',
  success: 'This page already says the application was sent.',
  closed: 'The site says this job is closed.',
  assessment: 'This page is an online test - ApplyPilot does not take tests for you.',
  unknown: 'No application form found on this page.',
};

// Job boards that name the company in the first path part: jobs.ashbyhq.com/linear, jobs.lever.co/cred, job-boards.greenhouse.io/gitlab
const BOARD_HOSTS = /(^|\.)(ashbyhq\.com|lever\.co|greenhouse\.io|smartrecruiters\.com|workable\.com|recruitee\.com)$/i;

/** The company a page belongs to: "Role @ Company" / "Role at Company" in the tab title, the board's company slug, else the site. */
export function companyOfPage(url: string, title: string): string {
  const fromTitle = /(?:\s@\s|\sat\s)([^|–—-]+?)\s*(?:[|–—-].*)?$/i.exec(title)?.[1]?.trim();
  if (fromTitle) return fromTitle;
  const parsed = new URL(url);
  const slug = parsed.pathname.split('/').filter(Boolean)[0];
  if (slug && BOARD_HOSTS.test(parsed.hostname)) return slug.replace(/[-_]+/g, ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());
  const host = hostOfUrl(url).replace(/^(www|careers?|jobs?)\./i, '');
  const name = host.split('.')[0] ?? host;
  return name.charAt(0).toUpperCase() + name.slice(1);
}

function pageJob(url: string, title: string, platform: Job['platform']): Job {
  const now = new Date().toISOString();
  return {
    jobId: `assist-${Date.now()}`, platform, url, title: title || 'Job application', company: companyOfPage(url, title), location: '',
    experienceText: '', skills: [], description: '', postedText: '', postedAt: now, keyword: '', fetchedAt: now, status: 'external',
    companySite: true, companyUrl: url,
  };
}

export async function assistFillTab(tabId: number, jobId?: string): Promise<string> {
  if (tabId === (await getWorkerTabId().catch(() => -1))) throw makeError('UNKNOWN', 'That is ApplyPilot\'s own worker tab. Open the application in a normal tab.');
  // One application at a time: while a run is applying, "Fill this page" waits (it would fill a second form at once).
  const active = await getActiveRun();
  if (active?.state === 'running') throw makeError('UNKNOWN', `Run #${active.id} is applying right now - ApplyPilot works on one job at a time. Press "Fill this page" when the run has finished, or Stop it first.`);
  const tab = await chrome.tabs.get(tabId);
  const url = tab.url ?? '';
  if (!isOffsiteUrl(url)) throw makeError('UNKNOWN', 'Open the company\'s application page in the current tab first (not Naukri or LinkedIn).');
  if (!(await hasSitePermission(url))) throw makeError('UNKNOWN', `ApplyPilot is not allowed on ${hostOfUrl(url)} yet. Setup > Company-site applications > "Allow company websites".`);
  const settings = await getSettings();
  const profile = await getProfile();
  if (!profile) throw makeError('SETUP_MISSING', 'Read your resume and profile in Setup first.');
  const saved = jobId ? await db.jobs.get(jobId) : undefined;
  const job = saved ?? pageJob(url, tab.title ?? '', settings.platform);

  const client = tabCompanyClient(tabId);
  const form = await client.send({ type: 'CO_WAIT_READY', timeoutMs: COMPANY_PAGE_READY_TIMEOUT_MS / 3 }, companyFormSchema, job.jobId);
  if (form.page !== 'form') return PAGE_HELP[form.page] ?? PAGE_HELP.unknown!;
  await log('assist-fill', `Filling ${form.fields.length} questions on ${hostOfUrl(url)}`, { jobId: saved?.jobId });
  // Keep the job's earlier answers (other pages / runs): this page's answers are added, not swapped in.
  const qa: QaItem[] = [...(saved?.qa ?? [])];
  const before = qa.length;
  const stopped = await fillCompanyPage(form, job, settings, profile, qa, client, 'assist-fill');
  const count = qa.length - before;
  const filled = `Filled ${count} question${count === 1 ? '' : 's'}.`;
  if (stopped) return `${filled} Please answer "${stopped.question}" yourself (${stopped.reason}). Then check the page and click Next / Submit.`;
  return `${filled} Check the page, then click Next / Submit yourself. On the next page, press "Fill this page" again.`;
}
