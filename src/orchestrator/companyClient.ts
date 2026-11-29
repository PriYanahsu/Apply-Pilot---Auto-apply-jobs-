/**
 * FILE: orchestrator/companyClient.ts
 * WHAT: Talks to the company-website content script in one tab (the worker tab during a run, or the tab
 *       you are looking at for "Fill this page"). Before each command it injects the script into every frame
 *       (once per page; it is not in the manifest) and picks the frame that holds the form - iCIMS, Taleo and
 *       embedded Greenhouse put the form inside an iframe.
 * CALLED BY: steps/company/applyCompanySites.ts, steps/company/fillCompanyPage.ts, steps/company/assistFill.ts
 */
import type { z } from 'zod';
import { originPattern } from '../company/hosts';
import { errorCode, errorMessage, makeError } from '../shared/errors';
import type { CompanyCommand } from '../shared/messages';
import { sleep } from '../shared/sleep';
import { CONTENT_SCRIPT_SILENT, getWorkerTabId, sendToContent } from './workerTab';

const SCRIPT_FILE = '/content-scripts/company.js';
const TAB_READY_WAIT_MS = 15_000;

export interface CompanyClient {
  tabId(): Promise<number>;
  send<T>(command: CompanyCommand, schema: z.ZodType<T>, jobId?: string): Promise<T>;
}

/** Can the extension run on this page? Known application systems always; other sites after your OK in Setup. */
export async function hasSitePermission(url: string): Promise<boolean> {
  const pattern = originPattern(url);
  if (!pattern) return false;
  try {
    return await chrome.permissions.contains({ origins: [pattern] });
  } catch (error) {
    console.log('[companyClient] permission check failed', url, error);
    return false;
  }
}

/**
 * Why the script could not go into the page, in words you can act on: the page did not load (Chrome's error page,
 * a temporary problem), it moved to a site you have not allowed, or the site itself refuses extensions.
 */
async function injectionError(tabId: number, pageError: unknown): Promise<Error> {
  const url = (await chrome.tabs.get(tabId).catch(() => undefined))?.url ?? '';
  if (!url || url.startsWith('chrome-error:') || url === 'about:blank') {
    return makeError('TIMEOUT', `The company page did not load (Chrome showed ${url || 'an empty page'})`);
  }
  let host = url;
  try {
    host = new URL(url).hostname;
  } catch {
    // keep the raw address
  }
  if (!(await hasSitePermission(url))) {
    return makeError('UNKNOWN', `The page moved to ${host}, which ApplyPilot is not allowed on yet. Setup > Company-site applications > "Allow company websites".`);
  }
  return makeError('UNKNOWN', `${host} does not let extensions read its page (${String(pageError).slice(0, 120)}) - apply there by hand`);
}

async function inject(tabId: number): Promise<void> {
  try {
    await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: [SCRIPT_FILE] });
  } catch (error) {
    // A frame from a site we may not touch makes "all frames" fail; the page itself may still be allowed.
    console.log('[companyClient] all-frames injection failed, trying the page only', error);
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: [SCRIPT_FILE] });
    } catch (pageError) {
      console.log('[companyClient] injection failed', pageError);
      throw await injectionError(tabId, pageError);
    }
  }
}

/**
 * The frame with the most form controls; the page itself unless an iframe clearly holds the form.
 * Once an iframe held the form it is kept while it exists: after Submit it shows "Thank you" with no inputs,
 * and switching to the outer careers page (with its "Apply" button) would hide the proof and could re-apply.
 */
async function formFrame(tabId: number, keptFrame: number | undefined): Promise<number> {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => document.querySelectorAll('input:not([type="hidden"]):not([type="search"]), select, textarea, button[aria-haspopup="listbox"]').length,
    });
    if (keptFrame !== undefined && results.some((result) => result.frameId === keptFrame)) return keptFrame;
    const top = results.find((result) => result.frameId === 0);
    const best = results.reduce((winner, result) => ((result.result as number) > (winner.result as number) ? result : winner), top ?? results[0]!);
    const topCount = (top?.result as number | undefined) ?? 0;
    return (best.result as number) > Math.max(topCount, 2) ? best.frameId : 0;
  } catch (error) {
    console.log('[companyClient] could not count frames, using the page', error);
    return 0;
  }
}

async function waitForTabReady(tabId: number): Promise<void> {
  const deadline = Date.now() + TAB_READY_WAIT_MS;
  while (Date.now() < deadline) {
    const tab = await chrome.tabs.get(tabId);
    if (tab.status === 'complete') return;
    await sleep(500);
  }
}

function makeClient(getTab: () => Promise<number>, step: string): CompanyClient {
  let keptFrame: number | undefined;
  return {
    tabId: getTab,
    async send<T>(command: CompanyCommand, schema: z.ZodType<T>, jobId?: string): Promise<T> {
      const tabId = await getTab();
      for (let attempt = 1; ; attempt += 1) {
        try {
          await inject(tabId);
          const frameId = await formFrame(tabId, keptFrame);
          if (frameId !== 0) keptFrame = frameId;
          return await sendToContent(command, schema, { step, jobId, tabId, frameId });
        } catch (error) {
          // The page was still loading (or navigated, or an embedded form reloaded its frame) when we injected:
          // wait for it, look for the form frame again and inject again - twice at most.
          // A script that never answered PING never got the command, so even a long wait command is safe to resend.
          const neverReached = errorMessage(error).startsWith(CONTENT_SCRIPT_SILENT);
          if (attempt >= 3 || errorCode(error) !== 'TIMEOUT' || ('timeoutMs' in command && !neverReached)) throw error;
          keptFrame = undefined;
          await waitForTabReady(tabId);
          await sleep(1_000);
        }
      }
    },
  };
}

export function workerCompanyClient(): CompanyClient {
  return makeClient(getWorkerTabId, 'company-apply');
}

export function tabCompanyClient(tabId: number): CompanyClient {
  return makeClient(async () => tabId, 'assist-fill');
}
