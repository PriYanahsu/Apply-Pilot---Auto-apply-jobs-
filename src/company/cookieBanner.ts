/**
 * FILE: company/cookieBanner.ts
 * WHAT: Closes the cookie / privacy banner a company career site shows on arrival, so it never covers the Apply
 *       button or the form. "Only necessary cookies" / "Reject all" is chosen whenever the banner offers it;
 *       otherwise "Accept" (the only way past it). Only buttons INSIDE a banner about cookies are ever clicked.
 * CALLED BY: company/applyActions.ts (before reading a page and before clicking Apply / Next / Submit)
 */
import { humanClick } from '../naukri/domHelpers';
import { sleep } from '../shared/sleep';
import { cleanText, controlText, deepQueryAll, isVisible } from './dom';

const SETTLE_MS = 500;

// Banner tools many career sites use, by their own button ids: least cookies first.
const KNOWN_DECLINE = [
  '#onetrust-reject-all-handler', '#CybotCookiebotDialogBodyButtonDecline', '#didomi-notice-disagree-button',
  '#truste-consent-required', '[data-testid="uc-deny-all-button"]', '.cc-deny', '#cookie-reject', '.cky-btn-reject',
];
const KNOWN_ACCEPT = [
  '#onetrust-accept-btn-handler', '#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll', '#CybotCookiebotDialogBodyButtonAccept',
  '#didomi-notice-agree-button', '#truste-consent-button', '[data-testid="uc-accept-all-button"]', '.cc-allow', '.cc-dismiss', '.cky-btn-accept',
];

// Any other banner: a visible box that talks about cookies, with buttons in it.
const BANNER = '[id*="cookie" i], [class*="cookie" i], [id*="consent" i], [class*="consent" i], [aria-label*="cookie" i], [id*="gdpr" i], [class*="gdpr" i], [role="dialog"], [role="alertdialog"], [aria-modal="true"]';
const BANNER_TEXT = /\bcookies?\b|tracking technologies|your privacy choices/i;
const DECLINE_TEXT = /^(reject( all)?( cookies)?|decline( all)?( cookies)?|deny( all)?|(use |allow )?(only )?(strictly )?necessary( cookies)?( only)?|(accept )?(only )?essential( cookies)?( only)?|refuse( all)?|continue without accepting)$/i;
const ACCEPT_TEXT = /^(accept( all)?( cookies)?|allow( all)?( cookies)?|i accept|agree( and close)?|i agree|got it|ok(ay)?|understood|accept and (close|continue)|allow and close|close)$/i;

function visibleButton(root: ParentNode, selectors: readonly string[]): HTMLElement | null {
  for (const selector of selectors) {
    const found = deepQueryAll<HTMLElement>(root, selector).find(isVisible);
    if (found) return found;
  }
  return null;
}

/** Visible banners about cookies, smallest (innermost) first, so the buttons found belong to the banner itself. */
function cookieBanners(doc: Document): HTMLElement[] {
  return deepQueryAll<HTMLElement>(doc, BANNER)
    .filter((element) => isVisible(element) && BANNER_TEXT.test(cleanText(element.textContent).slice(0, 2_000)))
    // A whole page that merely mentions cookies is not a banner (its form must never be touched).
    .filter((element) => !element.querySelector('input[type="email"], input[type="file"], textarea'))
    .sort((left, right) => cleanText(left.textContent).length - cleanText(right.textContent).length);
}

function buttonIn(banner: HTMLElement, text: RegExp): HTMLElement | null {
  return deepQueryAll<HTMLElement>(banner, 'button, [role="button"], a[href="#"], a:not([href]), input[type="button"], input[type="submit"]')
    .find((element) => isVisible(element) && text.test(cleanText(controlText(element) || (element as HTMLInputElement).value))) ?? null;
}

/** Closes a cookie banner if one is showing. Returns what was clicked ('' = no banner). */
export async function dismissCookieBanner(doc: Document = document): Promise<string> {
  let button = visibleButton(doc, KNOWN_DECLINE) ?? visibleButton(doc, KNOWN_ACCEPT);
  if (!button) {
    const banners = cookieBanners(doc);
    for (const banner of banners) {
      button = buttonIn(banner, DECLINE_TEXT);
      if (button) break;
    }
    if (!button) {
      for (const banner of banners) {
        button = buttonIn(banner, ACCEPT_TEXT);
        if (button) break;
      }
    }
  }
  if (!button) return '';
  const label = cleanText(controlText(button) || (button as HTMLInputElement).value) || button.id;
  await humanClick(button);
  await sleep(SETTLE_MS);
  console.log('[company] closed the cookie banner with', label);
  return label;
}
