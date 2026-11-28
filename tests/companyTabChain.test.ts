/**
 * FILE: tests/companyTabChain.test.ts
 * WHAT: After clicking "Apply on company site", Naukri opens its redirect page in a new tab, and that tab opens
 *       the company site in yet another tab. ApplyPilot must follow that chain - but never a tab you opened.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/shared/sleep', () => ({ sleep: () => Promise.resolve(), randomDelay: () => Promise.resolve(0), randomBetween: (min: number) => min }));
vi.mock('../src/shared/log', () => ({ log: vi.fn(async () => undefined) }));
vi.mock('../src/orchestrator/workerTab', () => ({
  getWorkerTabUrl: vi.fn(async () => 'https://www.naukri.com/job-listings-x-261126503112'),
  getWorkerTabId: vi.fn(async () => 1), navigateWorkerTab: vi.fn(), sendToContent: vi.fn(),
}));

import { waitForNewPage } from '../src/steps/company/applyCompanySites';

const JOB_URL = 'https://www.naukri.com/job-listings-x-261126503112';
type FakeTab = { id: number; url: string; openerTabId?: number };
let tabs: FakeTab[] = [];
let polls = 0;
const removed: number[] = [];

beforeEach(() => {
  tabs = [{ id: 1, url: JOB_URL }, { id: 7, url: 'https://mail.example.com/' }];
  polls = 0;
  removed.length = 0;
  (globalThis as unknown as { chrome: unknown }).chrome = {
    tabs: {
      query: async () => { polls += 1; return tabs; },
      remove: async (id: number) => { removed.push(id); tabs = tabs.filter((tab) => tab.id !== id); },
    },
  };
});

describe('following the tabs a click opens', () => {
  it('Naukri redirect tab -> company site tab: returns the company site and closes both extra tabs', async () => {
    const before = new Set(tabs.map((tab) => tab.id));
    tabs.push({ id: 2, url: 'https://www.naukri.com/myapply/showAcp?file=261126503112', openerTabId: 1 });
    tabs.push({ id: 3, url: 'https://careers.knowledgesprint.com/apply/123', openerTabId: 2 });
    await expect(waitForNewPage(before, 1, JOB_URL, 5_000)).resolves.toBe('https://careers.knowledgesprint.com/apply/123');
    expect(removed.sort()).toEqual([2, 3]);
  });

  it('never takes a tab opened from one of your other tabs', async () => {
    const before = new Set(tabs.map((tab) => tab.id));
    tabs.push({ id: 4, url: 'https://shop.example.com/', openerTabId: 7 });
    await expect(waitForNewPage(before, 1, JOB_URL, 50)).resolves.toBe('');
    expect(removed).toEqual([]);
    expect(polls).toBeGreaterThan(0);
  });
});
