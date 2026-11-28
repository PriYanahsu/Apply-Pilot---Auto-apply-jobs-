// @vitest-environment jsdom
/**
 * FILE: tests/sidepanelRender.test.ts
 * WHAT: Renders the real side panel (App + every tab) on a real Dexie database (in memory) and records every
 *       screen it shows. Catches flicker: a wrong screen or colour theme flashing before the data loads, or a
 *       tab that keeps redrawing after it has loaded. Also fails on any React error.
 */
import 'fake-indexeddb/auto';
import { createElement } from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '../src/config';
import { db } from '../src/db/database';
import type { Job } from '../src/db/types';
import { EMPTY_COUNTERS } from '../src/orchestrator/runState';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as unknown as { chrome: unknown }).chrome = {
  runtime: {
    id: 'test', getURL: (path: string) => path, onMessage: { addListener: () => undefined },
    sendMessage: async (command: { type: string; kind?: string }) => ({
      ok: true, data: command.type === 'WRITE_PROFILE_TEXT' ? (command.kind === 'coverLetter' ? 'Dear Hiring Team at {company},\nI am applying for {title}.' : 'React developer, 4 years.') : [],
    }),
  },
  permissions: { contains: async () => false, request: async () => true },
  tabs: { query: async () => [{ id: 7 }], create: async () => ({}) },
};
window.scrollTo = () => undefined;
HTMLElement.prototype.scrollIntoView = () => undefined;

function job(id: string, changes: Partial<Job>): Job {
  return {
    jobId: id, platform: 'linkedin', url: `https://www.linkedin.com/jobs/view/${id}`, title: `Job ${id}`, company: 'Acme', location: 'Pune',
    experienceText: '2-4 Yrs', skills: [], description: '', postedText: '1 day ago', postedAt: '2026-11-25T00:00:00Z', keyword: 'react',
    fetchedAt: '2026-11-25T00:00:00Z', status: 'scored', finalScore: 80, matchReason: 'Good fit', ...changes,
  };
}

let root: Root;
let container: HTMLElement;
const screens: string[] = [];
const errors: string[] = [];
let mutations = 0;
let observer: MutationObserver;

async function settle(ms = 400): Promise<void> {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });
}

async function click(text: string): Promise<void> {
  const button = Array.from(container.querySelectorAll('button')).find((element) => element.textContent?.trim().startsWith(text));
  if (!button) throw new Error(`No button "${text}"`);
  screens.length = 0;
  await act(async () => { button.click(); });
  await untilLoaded();
}

/**
 * The in-memory test database is much slower than Chrome's, and loading steps (blank -> list) take a varying time.
 * Wait until nothing has changed for half a second (max 5 s): after that, ANY change is a flicker.
 */
async function untilLoaded(): Promise<void> {
  for (let waited = 0; waited < 5_000; waited += 500) {
    mutations = 0;
    await settle(500);
    if (mutations === 0) return;
  }
}

beforeAll(async () => {
  await db.settings.put({ ...DEFAULT_SETTINGS, platform: 'linkedin', geminiApiKey: 'k', keywords: ['react'] });
  await db.jobs.bulkPut([
    job('li-1', {}),
    job('li-2', { status: 'needs_review', pendingQuestion: { question: 'Notice period?', inputType: 'text', options: [] } }),
    job('li-3', { status: 'external', companySite: true, companyUrl: 'https://acme.wd5.myworkdayjobs.com/job/1', error: 'Sign in needed' }),
    job('n-1', { platform: 'naukri', status: 'applied', appliedAt: '2026-11-25T10:00:00Z' }),
  ]);
  await db.runs.add({
    startedAt: '2026-11-25T09:00:00Z', finishedAt: '2026-11-25T09:30:00Z', mode: 'full', platform: 'linkedin', steps: ['LI_SEARCHING'],
    stepIndex: 1, state: 'done', searchCursor: 0, stopRequested: false, counters: { ...EMPTY_COUNTERS },
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(' ').slice(0, 300)); });
  const { default: App } = await import('../src/entrypoints/sidepanel/App');
  const { loadStartPlatform } = await import('../src/entrypoints/sidepanel/usePlatform');
  container = document.createElement('div');
  document.body.appendChild(container);
  observer = new MutationObserver(() => {
    mutations += 1;
    const text = container.querySelector('main')?.textContent?.slice(0, 60) ?? '';
    const shown = `${document.documentElement.dataset.platform ?? '-'}|${text}`;
    if (screens[screens.length - 1] !== shown) screens.push(shown);
  });
  observer.observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true });
  await loadStartPlatform(); // what main.tsx does before the first paint
  root = createRoot(container);
  await act(async () => { root.render(createElement(App)); });
  await settle(600);
});

afterAll(() => {
  observer.disconnect();
  act(() => root.unmount());
});

/** After loading, a tab must stop changing. Continuous changes on screen are flicker. */
async function expectStable(tab: string): Promise<void> {
  mutations = 0;
  const before = container.innerHTML;
  await settle(1_200);
  // On failure, show what changed so the cause is obvious.
  const changed = mutations === 0 ? '' : diffText(before, container.innerHTML);
  expect([tab, mutations, changed]).toEqual([tab, 0, '']);
}

function diffText(before: string, after: string): string {
  let start = 0;
  while (start < before.length && before[start] === after[start]) start += 1;
  return `…${before.slice(Math.max(0, start - 60), start + 80)}… -> …${after.slice(Math.max(0, start - 60), start + 80)}…`;
}

describe('side panel: no flicker, no errors', () => {
  it('opens straight in the saved site\'s colours (LinkedIn), never flashing Naukri first', () => {
    expect(document.documentElement.dataset.platform).toBe('linkedin');
    expect(screens.some((screen) => screen.startsWith('naukri|'))).toBe(false);
  });

  it('every tab loads without showing a wrong screen first, and then stays still', async () => {
    await click('Jobs');
    expect(screens.some((screen) => screen.includes('No jobs yet'))).toBe(false);
    expect(container.textContent).toContain('Job li-1');
    expect(container.textContent).not.toContain('Job n-1'); // Naukri job never shown on LinkedIn
    await expectStable('Jobs');

    await click('Review');
    expect(screens.some((screen) => screen.includes('Nothing needs your answer'))).toBe(false);
    expect(container.textContent).toContain('Notice period?');
    await expectStable('Review');

    await click('Setup');
    expect(container.textContent).toContain('Company-site applications');
    await expectStable('Setup');

    await click('Run');
    expect(screens.some((screen) => screen.includes('No runs yet'))).toBe(false);
    await expectStable('Run');

    for (const tab of ['Answers', 'Data', 'Debug']) {
      // The "More" button shows the open tab's name once one of its tabs is open: click it by position.
      await act(async () => { (container.querySelector('nav > button:last-of-type') as HTMLButtonElement).click(); });
      await untilLoaded();
      await click(tab);
      await expectStable(tab);
    }
    expect(container.textContent).toContain('Company sites by website');
    expect(container.textContent).toContain('acme.wd5.myworkdayjobs.com');
  }, 90_000);

  it('Setup: every detail is an editable box; list boxes keep a typed comma; "Write with AI" fills an editable box', async () => {
    await click('Setup');
    const row = Array.from(container.querySelectorAll('label')).find((label) => label.textContent?.startsWith('Allowed to work in'));
    const input = row!.querySelector('input') as HTMLInputElement;
    const type = async (element: HTMLInputElement | HTMLTextAreaElement, text: string) => {
      const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      await act(async () => {
        element.focus();
        Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(element, text);
        element.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };
    await type(input, 'India, ');
    expect(input.value).toBe('India, ');
    await type(input, 'India, Singapore');
    expect(input.value).toBe('India, Singapore');

    const email = Array.from(container.querySelectorAll('label')).find((label) => label.textContent?.startsWith('Email'))!.querySelector('input') as HTMLInputElement;
    expect(email.disabled).toBe(false);

    const write = Array.from(container.querySelectorAll('button')).filter((button) => button.textContent?.includes('Write with AI'));
    expect(write).toHaveLength(2);
    await act(async () => { write[1]!.click(); });
    await settle(300);
    const letter = Array.from(container.querySelectorAll('textarea')).find((area) => area.value.startsWith('Dear Hiring Team'))!;
    expect(letter.value).toBe('Dear Hiring Team at {company},\nI am applying for {title}.');
    await type(letter, `${letter.value}\nRegards, Priya`);
    expect(letter.value.endsWith('Regards, Priya')).toBe(true);
    expect(container.textContent).toContain('You have unsaved changes');
  }, 30_000);

  it('React reported no errors', () => {
    expect(errors).toEqual([]);
  });
});
