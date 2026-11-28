/**
 * FILE: company/policy.ts
 * WHAT: Pure decisions for company-site applications (no browser, no database):
 *       - the same job already applied on Naukri / LinkedIn / a company site (same company + title)?
 *       - how many applications went to one company website today (per-site daily limit)?
 *       - the "Company sites" report: every company-site job grouped by website, so no site is missed.
 * CALLED BY: steps/company/applyCompanySites.ts, db/exportImport.ts (debug report), sidepanel DebugTab
 */
import type { Job } from '../db/types';
import { adapterFor } from './adapters';
import { classifyHost, hostOfUrl } from './hosts';
import { normalizeCompany } from './fieldAnswers';

const DAY_MS = 24 * 60 * 60 * 1000;
const APPLIED = new Set(['applied', 'already_applied']);

export function normalizeTitle(title: string): string {
  return title.toLowerCase().replace(/\(.*?\)|\[.*?\]/g, ' ').replace(/[^a-z0-9+#]+/g, ' ').trim();
}

/** Another job with the same company and title that you applied to in the last `days` days. */
export function findDuplicateApplication(job: Job, jobs: Job[], days: number, now: Date = new Date()): Job | null {
  const company = normalizeCompany(job.company);
  const title = normalizeTitle(job.title);
  if (!company || !title) return null;
  return jobs.find((other) => other.jobId !== job.jobId && APPLIED.has(other.status)
    && normalizeCompany(other.company) === company && normalizeTitle(other.title) === title
    && (!other.appliedAt || now.getTime() - new Date(other.appliedAt).getTime() <= days * DAY_MS)) ?? null;
}

export function sameLocalDay(left: Date, right: Date): boolean {
  return left.getFullYear() === right.getFullYear() && left.getMonth() === right.getMonth() && left.getDate() === right.getDate();
}

export function appliedTodayOnHost(jobs: Job[], host: string, now: Date = new Date()): number {
  return jobs.filter((job) => job.status === 'applied' && job.companyHost === host && job.appliedAt && sameLocalDay(new Date(job.appliedAt), now)).length;
}

export interface HostReportRow {
  host: string;
  system: string;           // 'Workday', 'Greenhouse'... or 'Any website (AI)' / 'No link found'
  total: number;
  applied: number;
  needsAnswer: number;
  waiting: number;          // still "Company site"
  failed: number;
  lastReason: string;
}

/** Every company-site job grouped by website, busiest first. */
export function companyHostReport(jobs: Job[]): HostReportRow[] {
  const rows = new Map<string, HostReportRow>();
  for (const job of jobs.filter((item) => item.companySite || item.status === 'external')) {
    const url = job.companyUrl ?? '';
    const host = job.companyHost ?? (url ? hostOfUrl(url) : '') ?? '';
    const key = host || '(no link found)';
    const tier = url ? classifyHost(url).tier : 'none';
    const system = !url ? 'No link found' : adapterFor(url)?.label ?? (tier === 'generic' ? 'Any website (AI)' : 'Not a form');
    const row = rows.get(key) ?? { host: key, system, total: 0, applied: 0, needsAnswer: 0, waiting: 0, failed: 0, lastReason: '' };
    row.total += 1;
    if (APPLIED.has(job.status)) row.applied += 1;
    else if (job.status === 'needs_review') row.needsAnswer += 1;
    else if (job.status === 'failed') row.failed += 1;
    else if (job.status === 'external') row.waiting += 1;
    if (job.error) row.lastReason = job.error;
    rows.set(key, row);
  }
  return Array.from(rows.values()).sort((left, right) => right.total - left.total || left.host.localeCompare(right.host));
}
