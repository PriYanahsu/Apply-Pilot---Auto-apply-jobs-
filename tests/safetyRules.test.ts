// @vitest-environment jsdom
/**
 * FILE: tests/safetyRules.test.ts
 * WHAT: Safety rules found in the Nov 2026 audit: no invented answers, no false "Applied" / "security check" /
 *       "thank you" signals, never "Apply with LinkedIn", never fill ID numbers, and Gemini key problems.
 */
import { describe, expect, it } from 'vitest';
import { classifyFailure, isResting, restModel, switchCooldownsToKey } from '../src/ai/modelCooldowns';
import { isSensitiveIdField } from '../src/company/fieldAnswers';
import { readCompanyForm } from '../src/company/readApplyForm';
import type { CandidateProfile, Facts } from '../src/db/types';
import { detectLinkedInApplyType } from '../src/linkedin/readJobPage';
import { LI_TEXT } from '../src/linkedin/selectors';
import { answerFromRules, asksForActionElsewhere, bestOptionMatch } from '../src/matching/answerRules';

HTMLElement.prototype.getClientRects = () => [{}] as unknown as DOMRectList;

const facts: Facts = {
  fullName: 'Test User', phone: '9999999999', currentLocation: 'Pune', totalExperienceYears: 4,
  currentCtcLpa: 12, expectedCtcLpa: 18, noticePeriodDays: 30, willingToRelocate: true, notes: '',
};
const profile = { skills: [{ name: 'React', years: 3, source: 'both' }] } as unknown as CandidateProfile;

describe('screening rules never invent a number', () => {
  it('does not answer "years in <skill you do not have>" with your total experience', () => {
    expect(answerFromRules('How many years of experience do you have in Kubernetes?', [], facts, profile)).toBeNull();
    expect(answerFromRules('Relevant experience in SAP (years)?', [], facts, profile)).toBeNull();
  });
  it('still answers total / overall experience', () => {
    expect(answerFromRules('How many years of experience do you have?', [], facts, profile)).toBe('4');
    expect(answerFromRules('Overall experience in years?', [], facts, profile)).toBe('4');
    expect(answerFromRules('How many years of experience do you have in total?', [], facts, profile)).toBe('4');
  });
  it('"No" picks a real No option, never "Not yet" / "None of these"', () => {
    expect(bestOptionMatch('No', ['Yes, immediately', 'Not yet', 'No, 30 days'])).toBe('No, 30 days');
    expect(bestOptionMatch('No', ['None of these', 'Yes'])).toBeNull();
    expect(bestOptionMatch('Yes', ['Yesterday', 'Yes - I can'])).toBe('Yes - I can');
  });
});

describe('LinkedIn signals', () => {
  it('"Applied Materials" is a company, not an applied job', () => {
    document.body.innerHTML = '<div><span>Applied Materials</span><button aria-label="Easy Apply to this job">Easy Apply</button></div>';
    expect(detectLinkedInApplyType(document)).toBe('easy_apply');
  });
  it('still sees "Applied" / "Applied 3 days ago"', () => {
    document.body.innerHTML = '<div><span>Applied 3 days ago</span></div>';
    expect(detectLinkedInApplyType(document)).toBe('already_applied');
    document.body.innerHTML = '<div><span>Applied</span></div>';
    expect(detectLinkedInApplyType(document)).toBe('already_applied');
  });
  it('a security check is LinkedIn\'s heading, not a job that mentions security checks', () => {
    expect(LI_TEXT.securityCheck.test("Let's do a quick security check")).toBe(true);
    expect(LI_TEXT.securityCheck.test('Security Check')).toBe(true);
    expect(LI_TEXT.securityCheck.test('You will perform security checks on cloud workloads')).toBe(false);
    expect(LI_TEXT.securityCheck.test('Security Check Analyst')).toBe(false);
  });
});

describe('company websites', () => {
  const href = 'https://careers.acme.com/jobs/1';
  it('"Thank you for your interest in Acme" on a job page is not a success page', () => {
    document.body.innerHTML = '<h2>Thank you for your interest in Acme</h2><p>About the role</p><a href="/jobs/1/apply">Apply now</a>';
    expect(readCompanyForm(document, href).page).toBe('job_description');
  });
  it('skips "Apply with LinkedIn" and still finds the plain Apply button after it', () => {
    document.body.innerHTML = '<h1>React Developer</h1><button>Apply with LinkedIn</button><button>Apply</button>';
    expect(readCompanyForm(document, href).page).toBe('job_description');
    document.body.innerHTML = '<h1>React Developer</h1><button aria-label="Apply with LinkedIn"></button>';
    expect(readCompanyForm(document, href).page).not.toBe('job_description');
  });
  it('marks a visible captcha on a form page', () => {
    document.body.innerHTML = '<form><label for="a">Name</label><input id="a"><label for="b">Email</label><input id="b" type="email"><div class="g-recaptcha" data-sitekey="x"></div><button type="submit">Submit</button></form>';
    const captchaBox = document.querySelector<HTMLElement>('.g-recaptcha')!;
    captchaBox.getBoundingClientRect = () => ({ height: 78, width: 300 }) as DOMRect;
    const form = readCompanyForm(document, href);
    expect(form.page).toBe('form');
    expect(form.captcha).toBe(true);
  });
  it('recognises ID numbers, bank details and passwords (never filled)', () => {
    const field = (label: string) => ({ label, hints: '' });
    expect(isSensitiveIdField(field('Aadhaar Number'))).toBe(true);
    expect(isSensitiveIdField(field('PAN'))).toBe(true);
    expect(isSensitiveIdField(field('Passport number'))).toBe(true);
    expect(isSensitiveIdField(field('Bank account number'))).toBe(true);
    expect(isSensitiveIdField(field('IFSC code'))).toBe(true);
    expect(isSensitiveIdField(field('Are you open to Pan India relocation?'))).toBe(false);
    expect(isSensitiveIdField(field('Do you hold a valid passport?'))).toBe(false);
    expect(isSensitiveIdField(field('First name'))).toBe(false);
  });
});

describe('Gemini key problems', () => {
  it('a 403 about the key\'s project is a key problem, not a model rest', () => {
    expect(classifyFailure(403, '{"error":{"status":"PERMISSION_DENIED","details":[{"reason":"SERVICE_DISABLED"}]}}')).toBe('bad_key');
  });
  it('a new key starts with every model ready', () => {
    switchCooldownsToKey('key-one');
    restModel('gemini-test', 60_000);
    expect(isResting('gemini-test')).toBe(true);
    switchCooldownsToKey('key-two');
    expect(isResting('gemini-test')).toBe(false);
  });
});

describe('questions only you can answer', () => {
  it('a link / external form / portal goes to Review, never "Applied"', () => {
    expect(asksForActionElsewhere('Kindly apply in the link to process your profile: https://forms.gle/PXmWjTsZt1UhgRq76')).toBe(true);
    expect(asksForActionElsewhere('Have you filled the Google form shared by HR?')).toBe(true);
    expect(asksForActionElsewhere('Please register on our careers portal before the interview')).toBe(true);
    expect(asksForActionElsewhere('Have you already applied through the link?')).toBe(true);
  });
  it('normal screening questions are still answered', () => {
    expect(asksForActionElsewhere('Are you comfortable with the location Teynampet (Chennai)?')).toBe(false);
    expect(asksForActionElsewhere('Please fill your current CTC in the form below')).toBe(false);
    expect(asksForActionElsewhere('How many years of experience do you have in React?')).toBe(false);
    expect(asksForActionElsewhere('Do you have your own laptop to work?')).toBe(false); // the AI prompt handles this one
  });
});
