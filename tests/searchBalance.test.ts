/**
 * FILE: tests/searchBalance.test.ts
 * WHAT: "Jobs to find" is split evenly over your job titles (150 over 3 = 50 each), the room left goes to titles
 *       that still have results, and each title's count comes from the database (survives a restart).
 */
import 'fake-indexeddb/auto';
import { beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '../src/config';
import { db } from '../src/db/database';
import type { Job } from '../src/db/types';
import { EMPTY_COUNTERS } from '../src/orchestrator/runState';
import { buildSearchCombos, keywordQuota, searchPasses, searchRoom } from '../src/steps/3-searchJobs';

describe('balanced search plan', () => {
  it('splits the goal evenly over your titles', () => {
    expect(keywordQuota(150, 3)).toBe(50);
    expect(keywordQuota(100, 3)).toBe(34);
    expect(keywordQuota(40, 1)).toBe(40);
    expect(keywordQuota(10, 0)).toBe(10);
  });

  it('searches your titles with a share first, then everything (yours first, suggested after) with the room left', () => {
    const settings = { ...DEFAULT_SETTINGS, keywords: ['Full Stack Engineer', 'AI Engineer', 'Frontend Engineer'], locations: ['Pune', 'Delhi'] };
    const combos = buildSearchCombos(settings, { searchKeywords: ['React Developer'], targetTitles: [] });
    const [balanced, topUp] = searchPasses(combos, 150, settings.keywords.length);
    expect(balanced!.quota).toBe(50);
    expect(balanced!.combos.map((combo) => combo.keyword)).toEqual(['Full Stack Engineer', 'Full Stack Engineer', 'AI Engineer', 'AI Engineer', 'Frontend Engineer', 'Frontend Engineer']);
    expect(topUp!.quota).toBeNull();
    expect(topUp!.combos.at(-1)).toMatchObject({ keyword: 'React Developer', suggested: true });
  });
});

describe('room left for a title (counted from the database)', () => {
  let runId = 0;
  const job = (id: string, keyword: string, changes: Partial<Job> = {}): Job => ({
    jobId: id, url: '', title: id, company: 'Acme', location: '', experienceText: '', skills: [], description: '', postedText: '', postedAt: '',
    keyword, fetchedAt: '2026-11-26T10:00:00.000Z', status: 'found', ...changes,
  });

  beforeAll(async () => {
    runId = await db.runs.add({ startedAt: '2026-11-26T09:00:00.000Z', mode: 'full', platform: 'naukri', steps: ['SEARCHING'], stepIndex: 0, state: 'running', searchCursor: 0, stopRequested: false, counters: { ...EMPTY_COUNTERS, found: 52 } });
    await db.jobs.bulkPut([
      ...Array.from({ length: 50 }, (_, index) => job(`fs-${index}`, 'Full Stack Engineer')),
      job('ai-1', 'AI Engineer'), job('ai-2', 'AI Engineer'),
      job('old', 'AI Engineer', { fetchedAt: '2026-11-25T10:00:00.000Z' }),       // an earlier run: not counted
      job('stale', 'AI Engineer', { status: 'stale' }),                              // too old to count
      job('li', 'AI Engineer', { platform: 'linkedin' }),                           // the other site
    ]);
  });

  it('a title that has its share gets no more; the others get theirs', async () => {
    expect(await searchRoom(runId, 'naukri', 150, 'Full Stack Engineer', 50)).toEqual({ run: 98, keyword: 0 });
    expect(await searchRoom(runId, 'naukri', 150, 'AI Engineer', 50)).toEqual({ run: 98, keyword: 48 });
    expect(await searchRoom(runId, 'naukri', 150, 'Frontend Engineer', 50)).toEqual({ run: 98, keyword: 50 });
  });

  it('in the top-up pass any title may use all the room left', async () => {
    expect(await searchRoom(runId, 'naukri', 150, 'Full Stack Engineer', null)).toEqual({ run: 98, keyword: 98 });
  });

  it('never more than the run still needs', async () => {
    expect(await searchRoom(runId, 'naukri', 60, 'Frontend Engineer', 50)).toEqual({ run: 8, keyword: 8 });
  });
});
