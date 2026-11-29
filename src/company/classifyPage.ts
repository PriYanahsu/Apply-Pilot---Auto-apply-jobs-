/**
 * FILE: company/classifyPage.ts
 * WHAT: Decides what kind of page is open on a company website, so the company step knows what to do:
 *         success          -> the site confirmed the application
 *         captcha / otp / login / assessment -> stop and hand it to you (never bypassed)
 *         closed           -> the job is gone
 *         form             -> fill it
 *         apply_choice     -> "Apply manually / Autofill with resume" chooser: pick the manual form
 *         job_description  -> click the "Apply" control
 *       Also finds that "Apply" control (never "Apply with LinkedIn / Indeed", which open a sign-in popup).
 * CALLED BY: company/readApplyForm.ts, company/applyActions.ts
 */
import type { CompanyField, CompanyForm, CompanyPageKind } from '../shared/messages';
import type { AtsAdapter } from './adapters';
import { cleanText, deepQueryAll, findClickableByText, firstVisible, isVisible, pageText as readPageText } from './dom';

// Not "thank you for your interest in": job pages greet visitors with it before anything is sent.
// Exported: after Submit, the company step also checks it on a job page the site sent us back to (Zoho Recruit).
export const SUCCESS_TEXT = /your response has been recorded|you('ve| have) already responded|thank you for (applying|your application|submitting)|thanks for (applying|submitting)|application (has been |was )?(successfully )?(submitted|received|sent|completed)|(successfully|already) (submitted|applied)|(applied|submitted) successfully|we (have )?received your application|you have (successfully )?applied|your application is (complete|on its way)/i;
// /formResponse = Google Forms after Submit (its message can be anything the form owner wrote).
const SUCCESS_PATH = /\/(thanks|thank-you|thankyou|confirmation|submitted|application_confirmation|success|applied|formResponse)(\/|$|\?)/i;
const CLOSED_TEXT = /no longer (available|accepting|open|active)|position (has been )?(filled|closed)|job (posting )?(is |has )?(closed|expired|been removed)|this job has expired|job not found|page not found|requisition (is )?(closed|no longer)|not accepting applications/i;
const OTP_TEXT = /verification code|enter (the |your )?(otp|code|pin)|one[- ]time (password|code|passcode)|we('ve| have) sent (a |you a )?(code|otp)|verify your (email|phone|mobile)/i;
const ASSESSMENT_TEXT = /\b(start|begin|take) (the |your )?(online )?(test|assessment|challenge|quiz)\b|hackerrank|hirevue|codility|mettl|testgorilla|codesignal|imocha/i;
const CAPTCHA_SELECTORS = ['iframe[src*="recaptcha"]:not([src*="size=invisible"])', 'iframe[src*="hcaptcha"]', 'iframe[src*="challenges.cloudflare.com"]', '#captcha', '.g-recaptcha:not(.grecaptcha-badge)', '[data-sitekey]:not(.grecaptcha-badge)'];
const CAPTCHA_TEXT = /verify (that )?you are (a )?human|are you a robot|complete the security check|checking your browser/i;

// The manual form is always preferred over importing from another site.
export const APPLY_CHOICE_TEXTS = ['apply manually', 'apply without an account', 'continue without signing in', 'continue as guest', 'apply as guest', 'autofill with resume', 'apply with resume', 'use my last application'];
export const APPLY_TEXTS = [
  'apply for this job', 'apply for this position', 'apply for this role', 'apply to this job', 'apply for job', 'apply now',
  'apply online', 'apply here', 'start application', 'start your application', 'begin application', "i'm interested", 'i am interested', 'apply',
];
// A sign-in step without a password box (Workday shows only "Sign in with Google / LinkedIn / email").
const SIGN_IN_TEXTS = ['sign in with email', 'sign in with google', 'sign in with linkedin', 'continue with email', 'create account', 'sign up', 'register', 'sign in', 'log in', 'login'];
const NEVER_CLICK = /linkedin|indeed|seek|google|facebook|filter|glassdoor|naukri|refer a friend|job alert|similar jobs/i;

export interface ApplyControl {
  element: HTMLElement;
  choice: boolean; // an "Apply manually" chooser button rather than the first "Apply"
}

/** "Apply with LinkedIn / Indeed..." - checked on the visible text AND the aria-label / title (icon-only buttons). */
function neverClick(element: HTMLElement): boolean {
  return NEVER_CLICK.test(`${cleanText(element.textContent)} ${element.getAttribute('aria-label') ?? ''} ${element.getAttribute('title') ?? ''}`);
}

export function findApplyControl(doc: Document, adapter: AtsAdapter | null): ApplyControl | null {
  const choice = findClickableByText(doc, APPLY_CHOICE_TEXTS, neverClick);
  if (choice) return { element: choice, choice: true };
  const own = adapter ? adapter.applySelectors.flatMap((selector) => deepQueryAll<HTMLElement>(doc, selector)).find((element) => isVisible(element) && !neverClick(element)) : undefined;
  if (own) return { element: own, choice: false };
  const byText = findClickableByText(doc, APPLY_TEXTS, neverClick);
  if (byText) return { element: byText, choice: false };
  return null;
}

function successHeading(doc: Document, adapter: AtsAdapter | null): string {
  const candidates = deepQueryAll<HTMLElement>(doc, 'h1, h2, h3, h4, [role="status"], [role="alert"], [aria-live], [role="dialog"] p, [data-automation-id*="ongratulation"], .thank-you, .confirmation, [class*="success"], [class*="toast"], [class*="snackbar"], [class*="notification"], [class*="thank"]').filter(isVisible);
  for (const element of candidates) {
    const text = cleanText(element.textContent);
    if (text.length > 400) continue;
    if (SUCCESS_TEXT.test(text) || adapter?.successTexts.some((wanted) => text.toLowerCase().includes(wanted))) return text;
  }
  return '';
}

/** The captcha's hidden answer box holds a token: the person solved it (reCAPTCHA, hCaptcha, Turnstile). */
export function captchaSolved(doc: Document): boolean {
  return deepQueryAll<HTMLTextAreaElement | HTMLInputElement>(doc, '[name="g-recaptcha-response"], [name="h-captcha-response"], [name="cf-turnstile-response"]')
    .some((element) => element.value.trim().length > 20);
}

export function visibleCaptcha(doc: Document): boolean {
  return CAPTCHA_SELECTORS.some((selector) => deepQueryAll<HTMLElement>(doc, selector).some((element) => {
    if (element.closest('.grecaptcha-badge')) return false;
    // An invisible reCAPTCHA is on many forms for scoring only; a captcha you must solve is at least 40 px high.
    return isVisible(element) && element.getBoundingClientRect().height >= 40;
  }));
}

function looksLikeOtp(doc: Document, questionCount: number): boolean {
  if (deepQueryAll<HTMLInputElement>(doc, 'input[autocomplete="one-time-code"]').some(isVisible)) return true;
  const singleDigitBoxes = deepQueryAll<HTMLInputElement>(doc, 'input[maxlength="1"]').filter(isVisible);
  if (singleDigitBoxes.length >= 4 && singleDigitBoxes.length <= 8) return true;
  return questionCount <= 2 && OTP_TEXT.test(readPageText(doc).slice(0, 3_000));
}

interface ClassifyInput {
  doc: Document;
  href: string;
  fields: CompanyField[];
  hasPrimary: boolean;
  adapter: AtsAdapter | null;
}

export function classifyPage({ doc, href, fields, hasPrimary, adapter }: ClassifyInput): { page: CompanyPageKind; blocked: CompanyForm['blocked']; successText: string; pageText: string } {
  const result = (page: CompanyPageKind, blocked: CompanyForm['blocked'] = '', successText = '', pageText = '') => ({ page, blocked, successText, pageText });
  const questions = fields.filter((field) => field.kind !== 'resume' && field.kind !== 'consent');
  const heading = successHeading(doc, adapter);
  if (heading || (SUCCESS_PATH.test(href) && questions.length === 0)) return result('success', '', heading || href);

  const text = readPageText(doc);
  // A confirmation written in a paragraph, not a heading - only on a page with no questions and no "Apply".
  const bodySuccess = questions.length === 0 ? SUCCESS_TEXT.exec(text.slice(0, 3_000)) : null;
  if (bodySuccess && !findApplyControl(doc, adapter)) return result('success', '', bodySuccess[0]);
  if (questions.length === 0 && (visibleCaptcha(doc) || CAPTCHA_TEXT.test(text.slice(0, 2_000)))) return result('captcha', 'captcha');
  if (looksLikeOtp(doc, questions.length)) return result('otp', 'otp');
  const password = deepQueryAll<HTMLInputElement>(doc, 'input[type="password"]').find(isVisible);
  // Sign in / create account. A long application form with an optional "save your profile" password is still a form.
  if (password && (questions.length < 8 || password.required)) return result('login', 'login');

  const titleText = cleanText(`${doc.title} ${deepQueryAll(doc, 'h1, h2').slice(0, 4).map((element) => element.textContent).join(' ')}`);
  if (questions.length === 0 && CLOSED_TEXT.test(`${titleText} ${text.slice(0, 1_500)}`)) return result('closed');

  // Account-first systems (Workday...): an email box with "Create Account" / "Sign In" and no Next under it.
  if (adapter?.needsAccount && questions.length <= 2 && !hasPrimary && findClickableByText(doc, ['create account', 'sign in with email', 'sign in'])) return result('login', 'login');
  if (questions.length >= 2 || (questions.length >= 1 && hasPrimary) || (fields.some((field) => field.kind === 'resume') && hasPrimary)) return result('form');
  const apply = findApplyControl(doc, adapter);
  if (apply?.choice) return result('apply_choice');
  if (apply) return result('job_description', '', '', text.slice(0, 8_000));
  if (questions.length === 0 && ASSESSMENT_TEXT.test(text.slice(0, 3_000))) return result('assessment', 'assessment');
  // Checked after "Apply": a job page with a "Sign In" link in its header is still a job page.
  if (questions.length === 0 && findClickableByText(doc, SIGN_IN_TEXTS)) return result('login', 'login');
  if (questions.length === 1) return result('form');
  return result('unknown');
}
