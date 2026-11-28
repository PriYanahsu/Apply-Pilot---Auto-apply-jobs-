/**
 * FILE: steps/3-searchJobs.ts
 * WHAT: Finds NEW, FRESH jobs (freshness gate #1) until it has "Jobs to find per run" of them (max 200):
 *   - BALANCED: the goal is split evenly over your job titles (150 over 3 titles = 50 each). Each title is searched
 *     (every city, page after page) until it has its share or Naukri has no more; then any room left goes to the
 *     titles that still have results (a title that ran dry early never wastes the others' share);
 *   - if your keywords run out, it also searches the job titles suggested from your resume;
 *   - every search used up today is remembered (db.searchLog): later runs today skip it, tomorrow starts fresh;
 *   - a search with no results, or one that fails to load, is skipped - it never stops the run.
 * CALLED BY: orchestrator/runPipeline.ts (step SEARCHING)
 * READS: settings.keywords / locations / maxJobAgeDays / maxNewJobsPerRun, db.profile (suggested titles)
 * WRITES: db.jobs, db.searchLog
 * IF IT BREAKS: 0 jobs found -> Debug > Snapshots (searchCard) and naukri/selectors.ts SEARCH_URL.
 */
import { DELAY_BETWEEN_PAGES_MS, MAX_NEW_JOBS_PER_RUN_LIMIT, MAX_PAGES_PER_SEARCH } from '../config';
import { db, getProfile, getSettings, jobPlatform, todayDateString } from '../db/database';
import type { CandidateProfile, Job, Platform, Settings } from '../db/types';
import { parseExperienceRange } from '../matching/experienceRange';
import { isJobTooOld, parsePostedText } from '../matching/postedDate';
import { buildSearchUrl } from '../naukri/searchUrl';
import { countSelectorFailure, isRunLevelError, resetSelectorStreak } from '../orchestrator/jobFailures';
import { bumpCounter, checkpoint, loadRun, WAIT_REASONS, waitWithCheckpoints } from '../orchestrator/runState';
import { navigateWorkerTab, sendToContent } from '../orchestrator/workerTab';
import { errorMessage, makeError } from '../shared/errors';
import { log } from '../shared/log';
import { searchPageSchema, type SearchCard } from '../shared/messages';
import { randomBetween } from '../shared/sleep';

/** One search = one keyword in one location (all its pages). `suggested` = from your resume, used only if needed. */
export interface SearchCombo {
  keyword: string;
  location: string;
  suggested: boolean;
}

export interface SearchTask {
  keyword: string;
  location: string;
  page: number;
}

/** Your keywords first, then resume-suggested titles you didn't already list (case-insensitive). */
export function buildSearchCombos(settings: Settings, profile?: Pick<CandidateProfile, 'searchKeywords' | 'targetTitles'>): SearchCombo[] {
  const locations = settings.locations.length > 0 ? settings.locations : [''];
  const seen = new Set(settings.keywords.map((keyword) => keyword.trim().toLowerCase()));
  const suggestions: string[] = [];
  for (const title of [...(profile?.searchKeywords ?? []), ...(profile?.targetTitles ?? [])]) {
    const key = title.trim().toLowerCase();
    if (key && !seen.has(key)) { seen.add(key); suggestions.push(title.trim()); }
  }
  const combos: SearchCombo[] = [];
  for (const keyword of settings.keywords) for (const location of locations) combos.push({ keyword, location, suggested: false });
  for (const keyword of suggestions) for (const location of locations) combos.push({ keyword, location, suggested: true });
  return combos;
}

export function searchLogKey(date: string, task: SearchTask): string {
  return `${date}|${task.keyword.toLowerCase()}|${task.location.toLowerCase()}|${task.page}`;
}

/** Page 0 is the marker for "this keyword + location has no more results today". */
function exhaustedKey(date: string, combo: SearchCombo): string {
  return searchLogKey(date, { keyword: combo.keyword, location: combo.location, page: 0 });
}

async function markSearched(task: SearchTask, newJobs: number, note: string): Promise<void> {
  const date = todayDateString();
  await db.searchLog.put({ key: searchLogKey(date, task), date, ...task, newJobs, note, searchedAt: new Date().toISOString() });
}

/** Today's search progress for the Run tab: how many of YOUR keyword x location searches are used up. */
export async function todaysSearchProgress(settings: Settings): Promise<{ done: number; total: number }> {
  const combos = buildSearchCombos(settings);
  const today = todayDateString();
  const doneKeys = new Set((await db.searchLog.where('date').equals(today).toArray()).map((entry) => entry.key));
  return { done: combos.filter((combo) => doneKeys.has(exhaustedKey(today, combo))).length, total: combos.length };
}

/** "Jobs to find" split evenly over your job titles: 150 over 3 titles = 50 each (rounded up). */
export function keywordQuota(limit: number, keywordCount: number): number {
  return Math.ceil(limit / Math.max(1, keywordCount));
}

/**
 * The two passes of a balanced search: first each of YOUR titles up to its share, then (top-up) every search,
 * your titles first and resume-suggested ones after, with whatever room is left in the run.
 */
export function searchPasses(combos: SearchCombo[], limit: number, keywordCount: number): { combos: SearchCombo[]; quota: number | null }[] {
  return [
    { combos: combos.filter((combo) => !combo.suggested), quota: keywordQuota(limit, keywordCount) },
    { combos, quota: null },
  ];
}

export interface SearchRoom {
  run: number;     // jobs still wanted in this run
  keyword: number; // jobs this title may still add (its share in the balanced pass; the run's room in the top-up)
}

/** How many more jobs a search may add. Counted from the database, so it survives a service-worker restart. */
export async function searchRoom(runId: number, platform: Platform, limit: number, keyword: string, quota: number | null): Promise<SearchRoom> {
  const run = await loadRun(runId);
  const runRoom = limit - run.counters.found;
  if (quota === null) return { run: runRoom, keyword: runRoom };
  const mine = await db.jobs.where('keyword').equals(keyword)
    .filter((job) => job.fetchedAt >= run.startedAt && job.status !== 'stale' && jobPlatform(job) === platform).count();
  return { run: runRoom, keyword: Math.min(runRoom, quota - mine) };
}

export async function searchJobs(runId: number): Promise<void> {
  const settings = await getSettings();
  if (settings.keywords.length === 0) throw makeError('SETUP_MISSING', 'Add at least one search keyword in the Setup tab.');
  const limit = Math.min(Math.max(1, settings.maxNewJobsPerRun), MAX_NEW_JOBS_PER_RUN_LIMIT);
  const combos = buildSearchCombos(settings, await getProfile());
  const passes = searchPasses(combos, limit, settings.keywords.length);
  let announcedSuggestions = false;
  if (settings.keywords.length > 1) {
    await log('3-search', `Finding ${limit} jobs: up to ${passes[0]!.quota} for each of your ${settings.keywords.length} job titles, then any room left goes to titles that still have results`);
  }

  for (const [passIndex, pass] of passes.entries()) {
    if (passIndex === 1 && settings.keywords.length > 1 && (await loadRun(runId)).counters.found < limit) {
      await log('3-search', 'Every job title has had its share - using the room left on titles that still have results');
    }
    for (const combo of pass.combos) {
      if (await db.searchLog.get(exhaustedKey(todayDateString(), combo))) continue; // used up earlier today
      if (combo.suggested && !announcedSuggestions) {
        announcedSuggestions = true;
        await log('3-search', 'Your keywords have no more new jobs today - also searching job titles suggested from your resume');
      }
      const result = await searchAllPages(runId, combo, settings, () => searchRoom(runId, 'naukri', limit, combo.keyword, pass.quota));
      if (result === 'run_full') {
        await log('3-search', `Found ${limit} new jobs - search done. The next run today continues where this one stopped.`);
        return;
      }
    }
  }
  const found = (await loadRun(runId)).counters.found;
  await log('3-search', `Searched everything available today: ${found} new jobs (goal ${limit}). Naukri has no more fresh results for these keywords - add keywords / cities, or allow older jobs, to find more.`);
}

export type SearchOutcome = 'run_full' | 'keyword_full' | 'exhausted';

/**
 * Opens page 1, 2, 3... of one search until the run's goal or this title's share is reached, or Naukri has no
 * more results. Only "no more results" marks the search used up for today; a title that reached its share
 * continues from the next page in the top-up pass.
 */
async function searchAllPages(runId: number, combo: SearchCombo, settings: Settings, room: () => Promise<SearchRoom>): Promise<SearchOutcome> {
  for (let page = 1; page <= MAX_PAGES_PER_SEARCH; page += 1) {
    await checkpoint(runId);
    const task = { keyword: combo.keyword, location: combo.location, page };
    if (await db.searchLog.get(searchLogKey(todayDateString(), task))) continue; // this page was read earlier today
    const left = await room();
    if (left.run <= 0) return 'run_full';
    if (left.keyword <= 0) return 'keyword_full';

    const result = await searchOnePageSafely(runId, task, settings, left.keyword);
    if (result === 'goal_reached') return (await room()).run <= 0 ? 'run_full' : 'keyword_full';
    if (result === 'no_more_results') break;
    // A page that failed to load is NOT "no more results": leave this search open so a later run retries it.
    if (result === 'page_failed') return 'keyword_full';
    await waitWithCheckpoints(runId, randomBetween(DELAY_BETWEEN_PAGES_MS.min, DELAY_BETWEEN_PAGES_MS.max), WAIT_REASONS.betweenSearchPages);
  }
  await markSearched({ keyword: combo.keyword, location: combo.location, page: 0 }, 0, 'no more results today');
  return 'exhausted';
}

type PageResult = 'goal_reached' | 'no_more_results' | 'continue' | 'page_failed';

/** One results page. Problems with this page are logged and skipped; only run-level errors stop the run. */
async function searchOnePageSafely(runId: number, task: SearchTask, settings: Settings, roomLeft: number): Promise<PageResult> {
  try {
    const { cardCount, freshCount, stoppedEarly } = await searchOnePage(runId, task, settings, roomLeft);
    // Stopped mid-page at the goal: leave this page unmarked so the next run finishes it (duplicates are skipped).
    if (stoppedEarly) return 'goal_reached';
    await markSearched(task, freshCount, 'searched');
    await resetSelectorStreak(runId);
    // Naukri shows an empty page after the last page of results.
    return cardCount === 0 ? 'no_more_results' : 'continue';
  } catch (error) {
    if (isRunLevelError(error)) throw error;
    await log('3-search', `Skipping "${task.keyword}" ${task.location || 'anywhere'} page ${task.page}: ${errorMessage(error)} - moving to the next search (retried next run)`, { level: 'warn' });
    await countSelectorFailure(runId, error, 'Naukri'); // a changed search layout must stop the run, not "find 0 jobs"
    return 'page_failed';
  }
}

async function searchOnePage(runId: number, task: SearchTask, settings: Settings, roomLeft: number) {
  const url = buildSearchUrl({ ...task, experienceYears: settings.experienceYears, maxJobAgeDays: settings.maxJobAgeDays });
  await log('3-search', `Searching "${task.keyword}" ${task.location || 'anywhere'} page ${task.page}`, { data: { url } });
  await navigateWorkerTab(url);
  const { cards } = await sendToContent({ type: 'SCRAPE_SEARCH_PAGE' }, searchPageSchema, { step: '3-search' });

  let freshCount = 0;
  for (const card of cards) {
    if (freshCount >= roomLeft) {
      await log('3-search', `Page had ${cards.length} cards; reached the goal after ${freshCount}`);
      return { cardCount: cards.length, freshCount, stoppedEarly: true };
    }
    if (await saveCardIfNew(runId, card, task.keyword, settings.maxJobAgeDays)) freshCount += 1;
  }
  await log('3-search', cards.length === 0 ? 'No more results for this search' : `Page had ${cards.length} cards, ${freshCount} new fresh jobs`);
  return { cardCount: cards.length, freshCount, stoppedEarly: false };
}

/** Returns true when the card was a NEW, FRESH job and was saved as 'found'. */
async function saveCardIfNew(runId: number, card: SearchCard, keyword: string, maxJobAgeDays: number): Promise<boolean> {
  if (await db.jobs.get(card.jobId)) return false; // de-duplicate across keywords, locations and runs
  const postedAt = parsePostedText(card.postedText);
  const range = parseExperienceRange(card.experienceText);
  const job: Job = {
    ...card, salaryText: card.salaryText || undefined, keyword,
    postedAt: postedAt ?? '', fetchedAt: new Date().toISOString(),
    expMin: range?.min, expMax: range?.max, status: 'found',
  };
  if (isJobTooOld(postedAt, maxJobAgeDays)) {
    // Freshness gate #1 (rule R2). Saved as 'stale' so we don't look at it again.
    await db.jobs.put({ ...job, status: 'stale', filterReason: `Posted "${card.postedText || 'unknown'}" - older than ${maxJobAgeDays} days` });
    return false;
  }
  await db.jobs.put(job);
  await bumpCounter(runId, 'found');
  await log('3-search', `Found: ${card.title} @ ${card.company} (${card.postedText})`, { jobId: card.jobId });
  return true;
}
