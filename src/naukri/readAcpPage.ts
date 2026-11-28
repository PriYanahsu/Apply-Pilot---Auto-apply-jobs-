/**
 * FILE: naukri/readAcpPage.ts
 * WHAT: "Apply on company site" on Naukri does not open the company page directly: Naukri records the click
 *       (/myapply/showAcp?...multiApplyResp={"<jobId>":202}) and that page then tries to open the company site
 *       in a new tab by itself - which Chrome blocks when no person clicked. This finds the company link, in order:
 *         1. the address Naukri tried to open (written down by entrypoints/naukri-open-catcher.content.ts)
 *         2. a link / button, an automatic-redirect tag, or the page's own script data
 *         3. Naukri's own job data for this job id (the page address says file=<jobId>), read as you
 * CALLED BY: entrypoints/naukri.content.ts (READ_ACP_LINK) <- steps/company/applyCompanySites.ts
 * RETURNS: { url, from } - the company's web address and where it was found.
 * IF IT BREAKS: Debug > Snapshots has the page (key "acpCompanyLink"); add the place the link sits to ACP_LINK_KEYS / ACP_LINK_TEXT.
 */
import { companyUrlFromHref, detectAts, isOffsiteUrl } from '../company/hosts';
import { cleanText, makeError, waitForCondition } from './domHelpers';
import { ACP_LINK_KEYS, ACP_LINK_TEXT, ACP_NOT_COMPANY_HOSTS, ACP_PAGE_PATH, ACP_SITE_CHROME } from './selectors';

const ACP_WAIT_MS = 6_000;
const OPENED_KEY = 'applypilot:opened';
const OPENED_MAX_AGE_MS = 60_000;
const JOB_API_URL = (jobId: string) => `https://www.naukri.com/jobapi/v4/job/${encodeURIComponent(jobId)}?microsite=y`;
// The headers Naukri's own job page sends to its job API.
const JOB_API_HEADERS = { appid: '121', systemid: 'Naukri', clientid: 'd3skt0p', accept: 'application/json' };
const JOB_API_LINK_KEY = /redirect|applyurl|companyapply|companyurl|externalurl|acpurl/i;

/** Called just before clicking "Apply on company site", so an address noted for an earlier job is never reused. */
export function forgetOpenedAddress(): void {
  sessionStorage.removeItem(OPENED_KEY);
  document.documentElement.removeAttribute('data-ap-opened');
}

/** The address Naukri's own code tried to open in a new tab (blocked by Chrome, noted by the catcher), unchecked. */
function notedAddress(): string {
  try {
    const saved = JSON.parse(sessionStorage.getItem(OPENED_KEY) ?? 'null') as { url?: string; at?: number } | null;
    if (saved?.url && Date.now() - (saved.at ?? 0) < OPENED_MAX_AGE_MS) return saved.url;
  } catch (error) {
    console.log('[acp] could not read the noted address', error);
  }
  return document.documentElement.getAttribute('data-ap-opened') ?? '';
}

function fromOpenedTab(): string {
  return usable(notedAddress());
}

/**
 * After clicking "Apply on company site" on the JOB page: where Naukri tried to go. Chrome blocks that new tab
 * (no person clicked), so the job page stays put. Either the company's own site, or Naukri's showAcp page
 * (which the background then opens and reads); anything else is ''.
 */
export function readOpenedAddress(): { url: string } {
  const noted = notedAddress();
  if (noted.includes(ACP_PAGE_PATH) && /^https:\/\/([a-z0-9-]+\.)*naukri\.com\//i.test(noted)) return { url: noted };
  return { url: usable(noted) };
}

/** Any company-looking link inside Naukri's job data (keys like applyRedirectUrl), depth-limited. */
function linkInJobData(value: unknown, depth = 0): string {
  if (depth > 5 || !value || typeof value !== 'object') return '';
  for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
    if (typeof inner === 'string' && JOB_API_LINK_KEY.test(key)) {
      const url = usable(inner);
      if (url) return url;
    }
  }
  for (const inner of Object.values(value as Record<string, unknown>)) {
    const url = linkInJobData(inner, depth + 1);
    if (url) return url;
  }
  return '';
}

/** Naukri's job API for the job this page is about (showAcp?file=<jobId>), with your own login. */
async function fromJobApi(): Promise<string> {
  return readJobApiCompanyLink(new URL(location.href).searchParams.get('file') ?? '');
}

/**
 * The company's apply link from Naukri's own job data, read as you - without clicking anything on Naukri.
 * Used when a company-site job is first read (5-enrichJobs) and before clicking "Apply on company site".
 */
export async function readJobApiCompanyLink(jobId: string): Promise<string> {
  return (await askJobApi(jobId)).url;
}

/** Naukri's job data for one job: the company link (or '') and what Naukri answered, for the evidence report. */
async function askJobApi(jobId: string): Promise<{ url: string; answer: string }> {
  if (!/^\d+$/.test(jobId)) return { url: '', answer: `no job id in the page address ("${jobId}")` };
  try {
    const response = await fetch(JOB_API_URL(jobId), { credentials: 'include', headers: JOB_API_HEADERS });
    if (!response.ok) {
      console.log('[acp] job API answered', response.status);
      return { url: '', answer: `HTTP ${response.status}: ${(await response.text()).slice(0, 300)}` };
    }
    const data = await response.json() as { jobDetails?: unknown };
    const urls = urlsInData(data).slice(0, 40).map(([path, url]) => `  ${path} = ${url}`);
    return { url: linkInJobData(data.jobDetails ?? data), answer: `HTTP ${response.status}; top-level keys: ${Object.keys(data).join(', ')}\nweb addresses in it:\n${urls.join('\n') || '  (none)'}` };
  } catch (error) {
    console.log('[acp] job API failed', error);
    return { url: '', answer: `request failed: ${String(error).slice(0, 200)}` };
  }
}

/** Every "key.path = https://..." inside Naukri's job data, so a new key name for the company link shows up. */
function urlsInData(value: unknown, path = '', depth = 0): Array<[string, string]> {
  if (depth > 6 || !value || typeof value !== 'object') return [];
  return Object.entries(value as Record<string, unknown>).flatMap(([key, inner]) => {
    const here = path ? `${path}.${key}` : key;
    if (typeof inner === 'string') return /^https?:\/\//i.test(inner) && !/naukimg\.com/i.test(inner) ? [[here, inner.slice(0, 300)] as [string, string]] : [];
    return urlsInData(inner, here, depth + 1);
  });
}

const EVIDENCE_TEXT_CHARS = 3_000;
const EVIDENCE_HTML_CHARS = 15_000;
const EVIDENCE_SCRIPT_HINT = /window\.open|location(\.href)?\s*=|location\.(assign|replace)|redirect|applyurl|companyurl|showacp/i;

/**
 * Everything on the showAcp page that could hold the company link, as plain text: visible text, links and
 * buttons, the body without scripts and styles, script lines about redirects, and Naukri's job data.
 * Read by a person or an AI assistant to add the right place to ACP_LINK_KEYS / ACP_LINK_TEXT.
 */
async function describeAcpPage(): Promise<string> {
  const controls = Array.from(document.querySelectorAll<HTMLElement>('a[href], button, [role="button"], [onclick], [data-url], [data-href], form, iframe'))
    .slice(0, 120)
    .map((element) => {
      const where = element.getAttribute('href') || element.getAttribute('action') || element.getAttribute('src') || element.getAttribute('data-url')
        || element.getAttribute('data-href') || element.getAttribute('onclick') || '';
      return `  <${element.tagName.toLowerCase()}${element.id ? `#${element.id}` : ''}> "${cleanText(element.textContent).slice(0, 60)}" ${where.slice(0, 200)}`;
    });
  const body = document.body?.cloneNode(true) as HTMLElement | undefined;
  body?.querySelectorAll('script, style, svg, noscript, link').forEach((element) => element.remove());
  const scriptHints = Array.from(document.scripts).flatMap((script) => {
    const code = script.textContent ?? '';
    const hits: string[] = [];
    for (const match of code.matchAll(new RegExp(EVIDENCE_SCRIPT_HINT.source, 'gi'))) {
      hits.push(`  ${code.slice(Math.max(0, match.index - 120), match.index + 200).replace(/\s+/g, ' ')}`);
      if (hits.length >= 3) break;
    }
    return script.src ? [`  <script src="${script.src}">`, ...hits] : hits;
  }).slice(0, 40);
  const jobApi = await askJobApi(new URL(location.href).searchParams.get('file') ?? '');
  return [
    `Page: ${location.href}`,
    `Title: ${document.title}`,
    `Address Naukri tried to open (blocked tab): ${notedAddress() || '(none)'}`,
    `Content type: ${document.contentType}`,
    '',
    "Naukri's job data (/jobapi/v4/job):",
    jobApi.answer,
    '',
    `Visible text (first ${EVIDENCE_TEXT_CHARS} characters):`,
    cleanText(document.body?.innerText).slice(0, EVIDENCE_TEXT_CHARS) || '(empty)',
    '',
    `Links, buttons, forms, frames (${controls.length}):`,
    ...controls,
    '',
    'Scripts that mention a redirect / apply address:',
    ...(scriptHints.length ? scriptHints : ['  (none)']),
    '',
    `Body HTML without scripts and styles (first ${EVIDENCE_HTML_CHARS} characters):`,
    (body?.innerHTML ?? '').replace(/\s+/g, ' ').slice(0, EVIDENCE_HTML_CHARS),
  ].join('\n');
}

function usable(href: string | null | undefined): string {
  const url = href ? companyUrlFromHref(href, location.href) : '';
  if (!url || !isOffsiteUrl(url)) return '';
  // Naukri's own promotion links carry utm_source=naukri; the company's link does not.
  if (/[?&]utm_source=naukri\b/i.test(url)) return '';
  const host = new URL(url).hostname.replace(/^www\./, '');
  return ACP_NOT_COMPANY_HOSTS.some((blocked) => host === blocked || host.endsWith(`.${blocked}`)) ? '' : url;
}

/**
 * Links and buttons on the page. One that says "company website / continue / apply" may go anywhere; any other
 * link only counts when it is a known application system (an ad or footer link must never pass as the company).
 */
function fromLinks(): string {
  const controls = Array.from(document.querySelectorAll<HTMLElement>('a[href], [data-url], [data-href], button[onclick], [role="button"]'))
    .filter((control) => !control.closest(ACP_SITE_CHROME));
  const hrefOf = (control: HTMLElement) => control.getAttribute('href') || control.getAttribute('data-url') || control.getAttribute('data-href')
    || control.getAttribute('onclick')?.match(/https?:\/\/[^'"\s)]+/)?.[0] || '';
  for (const control of controls.filter((item) => ACP_LINK_TEXT.test(cleanText(item.textContent)))) {
    const url = usable(hrefOf(control));
    if (url) return url;
  }
  return controls.map((control) => usable(hrefOf(control))).find((url) => url && detectAts(url)) ?? '';
}

function fromMetaRefresh(): string {
  const content = document.querySelector('meta[http-equiv="refresh" i]')?.getAttribute('content') ?? '';
  return usable(content.match(/url\s*=\s*['"]?([^'";\s]+)/i)?.[1]);
}

/** window.open("https://...") / location.href = "..." / {"redirectUrl":"https:\/\/..."} in the page's scripts. */
function fromScripts(): string {
  const html = document.documentElement.innerHTML;
  const keyed = new RegExp(`["']?(?:${ACP_LINK_KEYS.join('|')})["']?\\s*[:=]\\s*["'](https?:[^"']+)["']`, 'gi');
  const opened = /(?:window\.open|location(?:\.href)?\s*=|location\.(?:assign|replace))\s*\(?\s*["'](https?:[^"']+)["']/gi;
  for (const pattern of [keyed, opened]) {
    for (const match of html.matchAll(pattern)) {
      const url = usable((match[1] ?? '').replace(/\\\//g, '/').replace(/\\u002f/gi, '/').replace(/&amp;/g, '&'));
      if (url) return url;
    }
  }
  return '';
}

function findCompanyLink(): { url: string; from: string } | null {
  const sources: Array<[string, () => string]> = [['opened by Naukri', fromOpenedTab], ['link', fromLinks], ['redirect tag', fromMetaRefresh], ['page data', fromScripts]];
  for (const [from, read] of sources) {
    const url = read();
    if (url) return { url, from };
  }
  return null;
}

export async function readAcpCompanyLink(): Promise<{ url: string; from: string }> {
  try {
    // The page draws its "go to company website" part, or calls window.open, with JavaScript after loading.
    return await waitForCondition(findCompanyLink, ACP_WAIT_MS, 'No company link on the page');
  } catch (error) {
    console.log('[acp] no company link on the page - asking Naukri\'s job data', error);
    const fromApi = await fromJobApi();
    if (fromApi) return { url: fromApi, from: "Naukri's job data" };
    const failure = makeError('SELECTOR_MISSING', 'Naukri\'s "apply on company site" page shows no company link ApplyPilot can read - Debug > "Copy company-site report"', 'acpCompanyLink');
    failure.evidence = await describeAcpPage();
    throw failure;
  }
}
