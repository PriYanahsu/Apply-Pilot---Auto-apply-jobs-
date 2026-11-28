/**
 * FILE: orchestrator/allowJobSitePopups.ts
 * WHAT: "Apply on company site" (Naukri) and "Apply" on an external LinkedIn job open the company page in a NEW
 *       tab. Chrome only lets a page open a tab after a person's click; ApplyPilot's click is not one, so Chrome
 *       blocks it as a pop-up and Naukri falls back to its /myapply/showAcp page, where the company link is lost.
 *       This allows pop-ups on these two job sites only (the same as Site settings > Pop-ups > Allow), nowhere else.
 * CALLED BY: steps/company/applyCompanySites.ts (before the first click)
 */
import { log } from '../shared/log';

const JOB_SITE_PATTERNS = ['https://*.naukri.com/*', 'https://www.linkedin.com/*'];

export async function allowJobSitePopups(): Promise<void> {
  if (!chrome.contentSettings?.popups) {
    await log('company-apply', 'Chrome did not give ApplyPilot the pop-up setting (reload the extension) - company pages may not open', { level: 'warn' });
    return;
  }
  for (const primaryPattern of JOB_SITE_PATTERNS) {
    try {
      await chrome.contentSettings.popups.set({ primaryPattern, setting: 'allow' });
    } catch (error) {
      await log('company-apply', `Could not allow pop-ups on ${primaryPattern}: ${String(error)}`, { level: 'warn' });
    }
  }
}
