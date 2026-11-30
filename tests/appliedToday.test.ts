/**
 * FILE: tests/appliedToday.test.ts
 * WHAT: "Applied today" counts only real applications. When Naukri says the day's apply quota is used up, the day is
 *       marked as stopped, but that must NOT turn 0 applies into "40/40" - and must not stop company-site applies.
 */
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { countAppliedToday, db, getSettings, isPlatformBlockedToday, saveSettings, todayDateString } from '../src/db/database';
import type { Job } from '../src/db/types';

const job = (id: string, changes: Partial<Job> = {}): Job => ({
  jobId: id, url: '', title: id, company: 'Acme', location: '', experienceText: '', skills: [], description: '', postedText: '', postedAt: '',
  keyword: 'x', fetchedAt: new Date().toISOString(), status: 'found', ...changes,
});

describe('applied today vs. blocked today', () => {
  beforeEach(async () => {
    await db.jobs.clear();
    await db.settings.clear();
  });

  it('the old "refused twice" flag no longer blocks Naukri', async () => {
    await saveSettings({ naukriLimitHitDate: todayDateString() });
    expect(await isPlatformBlockedToday('naukri')).toBe(false);
  });

  it('Naukri\'s quota message does not inflate the applied count', async () => {
    await saveSettings({ naukriQuotaHitDate: todayDateString(), dailyCap: 40 });
    expect(await countAppliedToday('naukri')).toBe(0);
    expect(await isPlatformBlockedToday('naukri')).toBe(true);
  });

  it('counts only today\'s real applications on that platform', async () => {
    const now = new Date().toISOString();
    await db.jobs.bulkPut([
      job('a', { status: 'applied', appliedAt: now }),
      job('b', { status: 'applied', appliedAt: now, companySite: true }),
      job('c', { status: 'applied', appliedAt: '2020-01-01T10:00:00.000Z' }),
      job('d', { status: 'failed' }),
      job('e', { status: 'applied', appliedAt: now, platform: 'linkedin' }),
    ]);
    await saveSettings({ naukriQuotaHitDate: todayDateString() });
    expect(await countAppliedToday('naukri')).toBe(2);
    expect(await countAppliedToday('linkedin')).toBe(1);
  });

  it('a block from an earlier day has expired', async () => {
    await saveSettings({ naukriQuotaHitDate: '2020-01-01' });
    expect(await isPlatformBlockedToday('naukri')).toBe(false);
  });

  it('LinkedIn has its own block', async () => {
    const settings = await getSettings();
    await saveSettings({ linkedin: { ...settings.linkedin, limitHitDate: todayDateString() } });
    expect(await isPlatformBlockedToday('linkedin')).toBe(true);
    expect(await isPlatformBlockedToday('naukri')).toBe(false);
    expect(await countAppliedToday('linkedin')).toBe(0);
  });
});

describe('Naukri has no ApplyPilot limit of its own', () => {
  beforeEach(async () => {
    await db.settings.clear();
  });

  it('a saved old limit (40 a day / 20 a run) is raised once to 500; a number typed afterwards is kept', async () => {
    await db.settings.put({ ...(await getSettings()), dailyCap: 40, maxAppliesPerRun: 20, naukriUncapped: undefined });
    expect(await getSettings()).toMatchObject({ dailyCap: 500, maxAppliesPerRun: 500, naukriUncapped: true });
    await saveSettings({ dailyCap: 30 });
    expect((await getSettings()).dailyCap).toBe(30);
  });

  it('a fresh install starts with 500 a day for Naukri, LinkedIn keeps its own small limits', async () => {
    const settings = await getSettings();
    expect(settings.dailyCap).toBe(500);
    expect(settings.linkedin.dailyCap).toBe(25);
  });
});
