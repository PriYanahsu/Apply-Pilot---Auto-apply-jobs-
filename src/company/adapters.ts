/**
 * FILE: company/adapters.ts
 * WHAT: Every company-application system (ATS) ApplyPilot knows by name, with the few hints the generic form
 *       engine needs for it: which hosts it lives on, where the form is, the "Apply" control on its job page,
 *       and the text that proves an application went through. Hosts that are not listed here are still filled
 *       by the same engine (the "generic" tier) when you allow ApplyPilot on other company websites.
 * CALLED BY: company/hosts.ts, company/readApplyForm.ts, company/classifyPage.ts, wxt.config.ts (host permissions)
 * IF IT BREAKS: a site's layout changed -> fix its hints here; save the page under Debug > Snapshots first.
 */

export type AtsName =
  | 'greenhouse' | 'lever' | 'ashby' | 'workday' | 'smartrecruiters' | 'workable' | 'zoho' | 'darwinbox' | 'keka'
  | 'icims' | 'successfactors' | 'oracle' | 'taleo' | 'jobvite' | 'bamboohr' | 'recruitee' | 'teamtailor'
  | 'personio' | 'jazzhr' | 'freshteam' | 'breezy' | 'eightfold' | 'avature' | 'ukg' | 'adp' | 'rippling' | 'pinpoint';

export interface AtsAdapter {
  name: AtsName;
  label: string;
  hostSuffixes: string[];
  pathPattern?: RegExp;          // when the host suffix is shared with unrelated sites (oraclecloud.com)
  needsAccount: boolean;         // you sign in once per company site; later jobs there run by themselves
  applySelectors: string[];      // the "Apply" control on the job page (text matching is the fallback)
  primarySelectors: string[];    // Next / Save and continue / Submit outside the <form>
  successTexts: string[];        // lowercase text that only shows after a real submit
}

export const ADAPTERS: AtsAdapter[] = [
  { name: 'greenhouse', label: 'Greenhouse', hostSuffixes: ['greenhouse.io'], needsAccount: false, applySelectors: ['a[href*="#app"]', 'button[aria-label*="Apply"]'], primarySelectors: [], successTexts: ['thank you for applying', 'application has been submitted'] },
  { name: 'lever', label: 'Lever', hostSuffixes: ['lever.co'], needsAccount: false, applySelectors: ['a.postings-btn[href*="/apply"]', 'a[href$="/apply"]'], primarySelectors: [], successTexts: ['application submitted', 'thanks for applying'] },
  { name: 'ashby', label: 'Ashby', hostSuffixes: ['ashbyhq.com'], needsAccount: false, applySelectors: ['a[href$="/application"]', '[role="tab"][id*="application"]'], primarySelectors: [], successTexts: ['thanks for applying', 'application has been submitted', 'successfully submitted'] },
  {
    name: 'workday', label: 'Workday', hostSuffixes: ['myworkdayjobs.com', 'myworkdaysite.com'], needsAccount: true,
    applySelectors: ['[data-automation-id="applyManually"]', 'a[data-automation-id="adventureButton"]', '[data-automation-id="adventureButton"]'],
    primarySelectors: ['[data-automation-id="bottom-navigation-next-button"]', '[data-automation-id="pageFooterNextButton"]'],
    successTexts: ['application submitted', 'congratulations', 'thank you for applying', 'your application has been submitted'],
  },
  { name: 'smartrecruiters', label: 'SmartRecruiters', hostSuffixes: ['smartrecruiters.com'], needsAccount: false, applySelectors: ['[data-test="footer-apply-button"]', 'a[href*="oneclick-ui"]', '#st-apply'], primarySelectors: ['[data-test="footer-next-button"]', '[data-test="footer-submit-button"]'], successTexts: ['thank you for applying', 'application has been sent', 'we have received your application', 'your application has been successfully submitted', 'application submitted'] },
  { name: 'workable', label: 'Workable', hostSuffixes: ['workable.com'], needsAccount: false, applySelectors: ['[data-ui="apply-button"]', 'a[href$="/apply/"]'], primarySelectors: ['[data-ui="apply-button"]'], successTexts: ['application submitted', 'thank you for applying', 'thanks for applying'] },
  { name: 'zoho', label: 'Zoho Recruit', hostSuffixes: ['zohorecruit.com', 'zohorecruit.in', 'zohorecruit.eu'], needsAccount: false, applySelectors: ['#apply_job_button', 'a[href*="/apply"]'], primarySelectors: [], successTexts: ['application has been submitted', 'thank you for applying', 'successfully applied', 'applied successfully', 'already applied', 'thank you for your interest in this position. your application'] },
  { name: 'darwinbox', label: 'Darwinbox', hostSuffixes: ['darwinbox.in', 'darwinbox.com', 'darwinbox.io'], needsAccount: false, applySelectors: ['button.apply-btn', '[class*="apply"] button'], primarySelectors: [], successTexts: ['successfully applied', 'application submitted', 'thank you for applying'] },
  { name: 'keka', label: 'Keka', hostSuffixes: ['keka.com'], pathPattern: /\/careers/i, needsAccount: false, applySelectors: ['button[class*="apply"]'], primarySelectors: [], successTexts: ['successfully applied', 'application submitted', 'thank you for applying'] },
  { name: 'icims', label: 'iCIMS', hostSuffixes: ['icims.com'], needsAccount: true, applySelectors: ['a.iCIMS_ApplyOnlineButton', 'a[href*="mode=apply"]', '#applyButton'], primarySelectors: ['#enterEmailSubmitButton', 'button[type="submit"]'], successTexts: ['thank you for applying', 'application has been submitted', 'you have successfully applied'] },
  { name: 'successfactors', label: 'SAP SuccessFactors', hostSuffixes: ['successfactors.com', 'successfactors.eu', 'sapsf.com', 'sapsf.eu'], needsAccount: true, applySelectors: ['a.dialogApplyBtn', 'button[aria-label*="Apply"]', 'a[href*="applyJob"]'], primarySelectors: [], successTexts: ['thank you for applying', 'application has been submitted', 'successfully applied'] },
  { name: 'oracle', label: 'Oracle Recruiting', hostSuffixes: ['oraclecloud.com'], pathPattern: /candidateexperience/i, needsAccount: true, applySelectors: ['[data-qa="applyButton"]', 'a[href*="/apply/"]'], primarySelectors: ['[data-qa="nextButton"]', '[data-qa="submitButton"]'], successTexts: ['thank you for applying', 'application submitted', 'we received your application'] },
  { name: 'taleo', label: 'Oracle Taleo', hostSuffixes: ['taleo.net'], needsAccount: true, applySelectors: ['a[id*="applyNow"]', 'a[title*="Apply"]'], primarySelectors: ['input[id*="saveContinueCmdBottom"]', 'input[value="Submit"]'], successTexts: ['thank you for applying', 'application has been submitted', 'submission complete'] },
  { name: 'jobvite', label: 'Jobvite', hostSuffixes: ['jobvite.com'], needsAccount: false, applySelectors: ['a.jv-button-apply', 'a[href*="/apply"]'], primarySelectors: [], successTexts: ['thank you for applying', 'application has been submitted'] },
  { name: 'bamboohr', label: 'BambooHR', hostSuffixes: ['bamboohr.com'], needsAccount: false, applySelectors: ['button[data-fabric-component*="Apply"]', 'a[href*="/apply"]'], primarySelectors: [], successTexts: ['application submitted', 'thank you for applying', 'thanks for applying'] },
  { name: 'recruitee', label: 'Recruitee', hostSuffixes: ['recruitee.com'], needsAccount: false, applySelectors: ['a[href*="#apply"]', 'a[href$="/c/new"]'], primarySelectors: [], successTexts: ['application has been sent', 'thank you for applying'] },
  { name: 'teamtailor', label: 'Teamtailor', hostSuffixes: ['teamtailor.com'], needsAccount: false, applySelectors: ['a[href*="/applications/new"]', '[data-test="apply-button"]'], primarySelectors: [], successTexts: ['application has been received', 'thank you for applying', 'thanks for applying'] },
  { name: 'personio', label: 'Personio', hostSuffixes: ['jobs.personio.de', 'jobs.personio.com'], needsAccount: false, applySelectors: ['a[href*="#apply"]', 'button[data-test-id="apply-button"]'], primarySelectors: [], successTexts: ['application has been sent', 'thank you for your application'] },
  { name: 'jazzhr', label: 'JazzHR', hostSuffixes: ['applytojob.com'], needsAccount: false, applySelectors: ['a[href*="/apply/"]', '#apply_button'], primarySelectors: [], successTexts: ['application has been submitted', 'thank you for applying'] },
  { name: 'freshteam', label: 'Freshteam', hostSuffixes: ['freshteam.com'], needsAccount: false, applySelectors: ['a.apply-btn', 'button[class*="apply"]'], primarySelectors: [], successTexts: ['application has been submitted', 'thank you for applying'] },
  { name: 'breezy', label: 'Breezy HR', hostSuffixes: ['breezy.hr'], needsAccount: false, applySelectors: ['a.button.apply', 'a[href$="/apply"]'], primarySelectors: [], successTexts: ['application has been submitted', 'thank you for applying'] },
  { name: 'eightfold', label: 'Eightfold', hostSuffixes: ['eightfold.ai'], needsAccount: false, applySelectors: ['button[data-test-id="apply-button"]', 'button[aria-label*="Apply"]'], primarySelectors: [], successTexts: ['application submitted', 'thank you for applying', 'successfully applied'] },
  { name: 'avature', label: 'Avature', hostSuffixes: ['avature.net'], needsAccount: true, applySelectors: ['a[href*="ApplicationMethods"]', 'a.button--primary[href*="apply"]'], primarySelectors: [], successTexts: ['thank you for applying', 'application has been submitted'] },
  { name: 'ukg', label: 'UKG', hostSuffixes: ['ultipro.com', 'ukg.net'], needsAccount: true, applySelectors: ['a[data-automation="apply-button"]', 'button[aria-label*="Apply"]'], primarySelectors: [], successTexts: ['thank you for applying', 'application submitted'] },
  { name: 'adp', label: 'ADP', hostSuffixes: ['workforcenow.adp.com', 'recruiting.adp.com'], needsAccount: false, applySelectors: ['button[aria-label*="Apply"]', '#applyButton'], primarySelectors: [], successTexts: ['thank you for applying', 'application submitted'] },
  { name: 'rippling', label: 'Rippling', hostSuffixes: ['ats.rippling.com'], needsAccount: false, applySelectors: ['a[href$="/apply"]', 'button[aria-label*="Apply"]'], primarySelectors: [], successTexts: ['application submitted', 'thank you for applying'] },
  { name: 'pinpoint', label: 'Pinpoint', hostSuffixes: ['pinpointhq.com'], needsAccount: false, applySelectors: ['a[href*="/applications/new"]'], primarySelectors: [], successTexts: ['application has been submitted', 'thank you for applying'] },
];

/** Chrome match patterns for every known system: the extension always has access to these. */
export const KNOWN_ATS_MATCH_PATTERNS: string[] = ADAPTERS.flatMap((adapter) => adapter.hostSuffixes.flatMap((suffix) => [`https://${suffix}/*`, `https://*.${suffix}/*`]));

function hostMatches(host: string, suffix: string): boolean {
  return host === suffix || host.endsWith(`.${suffix}`);
}

export function adapterFor(url: string): AtsAdapter | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch (error) {
    console.log('[adapters] not a URL', url, error);
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  return ADAPTERS.find((adapter) => adapter.hostSuffixes.some((suffix) => hostMatches(host, suffix))
    && (!adapter.pathPattern || adapter.pathPattern.test(parsed.pathname + parsed.hash))) ?? null;
}

export function adapterByName(name: string | undefined): AtsAdapter | null {
  return ADAPTERS.find((adapter) => adapter.name === name) ?? null;
}
