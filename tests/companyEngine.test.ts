// @vitest-environment jsdom
/**
 * FILE: tests/companyEngine.test.ts
 * WHAT: The company-website engine: which sites are known, what kind of page is open, reading every kind of
 *       question (shadow DOM, custom dropdowns, consent, sections, "Add another"), answering from the profile,
 *       dates / phone formats, duplicates and the per-site report, and the actions on a live DOM.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/shared/sleep', () => ({
  sleep: () => Promise.resolve(),
  randomDelay: () => Promise.resolve(0),
  randomBetween: (min: number) => min,
}));

// jsdom cannot build mouse events with `view: window`; a plain click is the same for these tests.
vi.mock('../src/naukri/domHelpers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/naukri/domHelpers')>()),
  humanClick: async (element: HTMLElement) => element.click(),
}));

import { ADAPTERS, adapterFor, KNOWN_ATS_MATCH_PATTERNS } from '../src/company/adapters';
import { clickAddButton, clickApplyControl, clickCompanyPrimary, fillCompanyField } from '../src/company/applyActions';
import {
  blockIndexes, declineOption, formatDateFor, identifyField, normalizeCompany, parseDateParts, ruleAnswerForField, splitPhone, type FieldContext,
} from '../src/company/fieldAnswers';
import { classifyHost, originPattern } from '../src/company/hosts';
import { appliedTodayOnHost, companyHostReport, findDuplicateApplication } from '../src/company/policy';
import { readCompanyForm } from '../src/company/readApplyForm';
import type { CandidateProfile, Facts, Job } from '../src/db/types';
import type { CompanyField } from '../src/shared/messages';

HTMLElement.prototype.getClientRects = () => [{}] as unknown as DOMRectList;
HTMLElement.prototype.scrollIntoView = () => undefined;
// jsdom lacks CSS.escape, which the page actions use.
(globalThis as unknown as { CSS: { escape: (text: string) => string } }).CSS ??= { escape: (text: string) => text.replace(/["\\]/g, '\\$&') };

function field(partial: Partial<CompanyField>): CompanyField {
  return { key: 'f0', label: '', kind: 'text', options: [], value: [], required: false, error: '', section: '', hints: '', placeholder: '', ...partial };
}

function job(partial: Partial<Job>): Job {
  return {
    jobId: '1', url: 'https://www.naukri.com/job-1', title: 'React Developer', company: 'Acme', location: 'Bengaluru', experienceText: '',
    skills: [], description: '', postedText: '', postedAt: '2026-11-25T00:00:00Z', keyword: '', fetchedAt: '2026-11-25T00:00:00Z', status: 'external',
    ...partial,
  };
}

const FACTS: Facts = {
  fullName: 'Priya Ravi Sharma', email: 'priya@example.com', phone: '+91 98765 43210', currentLocation: 'Bengaluru, Karnataka',
  totalExperienceYears: 4, currentCtcLpa: 12, expectedCtcLpa: 18, noticePeriodDays: 30, gender: 'Female',
  linkedinUrl: 'https://linkedin.com/in/priya', workAuthorizedCountries: ['India'], needsSponsorship: false, postalCode: '560001', state: 'Karnataka',
};

const PROFILE: CandidateProfile = {
  id: 'main', name: 'Priya Ravi Sharma', summary: '', currentTitle: 'Frontend Developer', totalExperienceYears: 4,
  skills: [{ name: 'React', years: 4, source: 'resume' }], preferredLocations: [], targetTitles: [], searchKeywords: [],
  workHistory: [
    { title: 'Frontend Developer', company: 'Flipkart Internet Pvt Ltd', start: '2023-04', end: 'present', skills: ['React'], location: 'Bengaluru', description: 'Built the checkout in React.' },
    { title: 'Software Engineer', company: 'Infosys Limited', start: '2021-07', end: '2023-03', skills: ['Angular'] },
  ],
  education: [{ degree: 'B.Tech', field: 'Computer Science', institution: 'VIT University', start: '2017', end: '2021', grade: '8.4 CGPA' }],
  resumeText: '', naukriProfileText: '', conflicts: [], autoFacts: FACTS, factSources: {}, updatedAt: '',
};

function ctx(partial: Partial<FieldContext> = {}): FieldContext {
  return {
    facts: FACTS, profile: PROFILE, job: job({ platform: 'naukri' }), pageIdentities: new Set(), blockIndex: 0, today: new Date(2026, 10, 25),
    settings: { autoAnswerPreferences: true, externalApply: { enabled: true, anySite: true, maxPerRun: 5, perHostDaily: 3, autoConsent: true, eeo: 'decline', coverLetter: '', aboutMe: '' } },
    ...partial,
  };
}

describe('known application systems', () => {
  it('recognises the main systems by host', () => {
    const cases: [string, string | null][] = [
      ['https://acme.wd5.myworkdayjobs.com/en-US/External/job/Bengaluru/Dev_R1', 'workday'],
      ['https://jobs.smartrecruiters.com/Acme/123', 'smartrecruiters'],
      ['https://apply.workable.com/acme/j/ABC/', 'workable'],
      ['https://acme.zohorecruit.in/jobs/Careers/1', 'zoho'],
      ['https://acme.darwinbox.in/ms/candidate/careers/1', 'darwinbox'],
      ['https://acme.keka.com/careers/jobdetails/1', 'keka'],
      ['https://careers-acme.icims.com/jobs/1/job', 'icims'],
      ['https://career5.successfactors.eu/career?company=acme', 'successfactors'],
      ['https://eeho.fa.us2.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX/job/1', 'oracle'],
      ['https://acme.taleo.net/careersection/2/jobdetail.ftl?job=1', 'taleo'],
      ['https://jobs.lever.co/acme/1', 'lever'],
      ['https://acme.keka.com/hr/payroll', null],          // Keka only on its careers pages
      ['https://login.oraclecloud.com/anything', null],    // Oracle only on Candidate Experience
      ['https://careers.acme.com/jobs/1', null],
    ];
    for (const [url, name] of cases) expect(adapterFor(url)?.name ?? null).toBe(name);
  });

  it('gives Chrome a host permission pattern for every system', () => {
    for (const adapter of ADAPTERS) {
      for (const suffix of adapter.hostSuffixes) expect(KNOWN_ATS_MATCH_PATTERNS).toContain(`https://*.${suffix}/*`);
    }
  });

  it('sorts every link into known system, any website, or not a form', () => {
    expect(classifyHost('https://acme.wd1.myworkdayjobs.com/job/1')).toMatchObject({ tier: 'adapter', ats: 'workday' });
    expect(classifyHost('https://careers.acme.com/apply/1')).toMatchObject({ tier: 'generic', ats: null, host: 'careers.acme.com' });
    expect(classifyHost('https://www.linkedin.com/jobs/view/1').tier).toBe('none');
    expect(classifyHost('mailto:hr@acme.com').tier).toBe('none');
    expect(classifyHost('https://acme.com/jd.pdf').tier).toBe('none');
    expect(classifyHost('https://docs.google.com/forms/d/e/1/viewform').tier).toBe('generic');
    expect(originPattern('https://careers.acme.com/apply/1?x=1')).toBe('https://careers.acme.com/*');
  });
});

describe('what kind of page is open', () => {
  const href = 'https://careers.acme.com/jobs/1';

  it('a job description with an Apply button', () => {
    document.body.innerHTML = '<h1>React Developer</h1><p>We build things.</p><a href="/jobs/1/apply">Apply now</a>';
    const form = readCompanyForm(document, href);
    expect(form.page).toBe('job_description');
    expect(form.pageText).toContain('we build things');
  });

  it('the Workday "Start your application" chooser', () => {
    document.body.innerHTML = '<div role="dialog"><a data-automation-id="autofillWithResume">Autofill with Resume</a><a data-automation-id="applyManually">Apply Manually</a></div>';
    expect(readCompanyForm(document, 'https://acme.wd5.myworkdayjobs.com/job/1/apply').page).toBe('apply_choice');
  });

  it('a form wins over the Apply link on the same page (Greenhouse shows both)', () => {
    document.body.innerHTML = '<a href="#app">Apply</a><form><label for="fn">First Name *</label><input id="fn" required><label for="em">Email *</label><input id="em" type="email" required><button type="submit">Submit application</button></form>';
    const form = readCompanyForm(document, 'https://job-boards.greenhouse.io/acme/jobs/1');
    expect(form.page).toBe('form');
    expect(form.primaryButton).toBe('submit');
  });

  it('verification code, captcha, closed job, online test, success', () => {
    document.body.innerHTML = '<p>Enter the code we sent to your email</p><input maxlength="1"><input maxlength="1"><input maxlength="1"><input maxlength="1"><input maxlength="1"><input maxlength="1">';
    expect(readCompanyForm(document, href).page).toBe('otp');

    document.body.innerHTML = '<p>Please verify you are human</p>';
    expect(readCompanyForm(document, href).page).toBe('captcha');

    document.body.innerHTML = '<h1>This job is no longer available</h1>';
    expect(readCompanyForm(document, href).page).toBe('closed');

    document.body.innerHTML = '<p>Next step: start the assessment on HackerRank.</p><a href="https://hackerrank.com/x">Open</a>';
    expect(readCompanyForm(document, href).page).toBe('assessment');

    document.body.innerHTML = '<h2>Congratulations! Your application has been submitted.</h2>';
    const done = readCompanyForm(document, 'https://acme.wd5.myworkdayjobs.com/job/1/apply');
    expect(done.page).toBe('success');
    expect(done.successText).toContain('Congratulations');
  });

  it('confirmations shown as a toast / banner (Zoho Recruit, SmartRecruiters)', () => {
    document.body.innerHTML = '<div class="zrc-toast-msg">Applied successfully</div><h1>Java Developer</h1><p>About the role</p>';
    const zoho = readCompanyForm(document, 'https://acme.zohorecruit.in/jobs/Careers/1');
    expect(zoho.page).toBe('success');
    expect(zoho.successText).toContain('Applied successfully');

    document.body.innerHTML = '<div aria-live="polite">Your application has been successfully submitted</div>';
    expect(readCompanyForm(document, 'https://jobs.smartrecruiters.com/Acme/1').page).toBe('success');

    // A job page greeting visitors is not a confirmation.
    document.body.innerHTML = '<h1>Java Developer</h1><p>Thank you for your interest in Acme.</p><a href="/apply">Apply now</a>';
    expect(readCompanyForm(document, 'https://acme.zohorecruit.in/jobs/Careers/1').page).toBe('job_description');
  });

  it('sign-in wall vs a long form with an optional password', () => {
    document.body.innerHTML = '<form><label for="e">Email</label><input id="e" type="email"><label for="p">Password</label><input id="p" type="password"><label for="p2">Verify Password</label><input id="p2" type="password"><button>Create Account</button></form>';
    expect(readCompanyForm(document, href).page).toBe('login');

    const questions = Array.from({ length: 9 }, (_, index) => `<label for="q${index}">Question ${index}</label><input id="q${index}">`).join('');
    document.body.innerHTML = `<form>${questions}<label for="pw">Create a password (optional)</label><input id="pw" type="password"><button>Submit</button></form>`;
    expect(readCompanyForm(document, href).page).toBe('form');
  });

  it('a sign-in step with only "Sign in with …" buttons (Workday) is a sign-in wall, a job page with a Sign In link is not', () => {
    document.body.innerHTML = '<header><button>Sign In</button></header><p>current step 1 of 6 Create Account/Sign In</p><button>Sign in with Google</button><button>Sign in with LinkedIn</button><button>Sign in with email</button>';
    expect(readCompanyForm(document, 'https://nvidia.wd5.myworkdayjobs.com/en-US/X/job/Y/apply/applyManually').page).toBe('login');
    document.body.innerHTML = '<header><button>Sign In</button></header><h1>Engineer</h1><a data-automation-id="adventureButton" href="#">Apply</a>';
    expect(readCompanyForm(document, 'https://nvidia.wd5.myworkdayjobs.com/en-US/X/job/Y').page).toBe('job_description');
  });

  it('ignores the site search box and newsletter sign-up', () => {
    document.body.innerHTML = '<header><form role="search"><input type="search" name="q"></form></header><input name="newsletter_email" placeholder="Subscribe to our newsletter"><a href="/apply">Apply</a>';
    expect(readCompanyForm(document, href).page).toBe('job_description');
  });
});

describe('reading every kind of question', () => {
  it('reads inputs inside a shadow root (web components)', () => {
    document.body.innerHTML = '<form id="f"><app-field id="host"></app-field><button>Next</button></form>';
    const shadow = document.getElementById('host')!.attachShadow({ mode: 'open' });
    shadow.innerHTML = '<label for="city">City *</label><input id="city" autocomplete="address-level2" required><label for="zip">Postal code</label><input id="zip">';
    const form = readCompanyForm(document, 'https://career5.successfactors.eu/x');
    expect(form.fields.map((item) => item.label)).toEqual(['City', 'Postal code']);
    expect(form.fields[0]).toMatchObject({ required: true, hints: expect.stringContaining('address-level2') });
  });

  it('reads a Workday-style button dropdown, a consent box, a hidden styled radio and sections', () => {
    document.body.innerHTML = `
      <div data-automation-id="applyFlowPage">
        <section><h3>My Information</h3>
          <button aria-haspopup="listbox" aria-label="How Did You Hear About Us? Select One Required" data-automation-id="sourceDropdown">Select One</button>
          <fieldset><legend>Have you previously worked for Acme? *</legend>
            <label for="y">Yes</label><input type="radio" id="y" name="prev" style="opacity:0">
            <label for="n">No</label><input type="radio" id="n" name="prev" style="opacity:0">
          </fieldset>
        </section>
        <section><h3>Work Experience 1</h3><label for="jt">Job Title *</label><input id="jt" required></section>
        <section><h3>Work Experience 2</h3><label for="jt2">Job Title *</label><input id="jt2" required></section>
        <label for="c"><input type="checkbox" id="c" name="consent" required> I agree to the Privacy Policy</label>
        <button data-automation-id="bottom-navigation-next-button">Save and Continue</button>
      </div>`;
    const form = readCompanyForm(document, 'https://acme.wd5.myworkdayjobs.com/job/1/apply');
    const byLabel = Object.fromEntries(form.fields.map((item) => [item.label, item]));
    expect(form.page).toBe('form');
    expect(form.primaryButton).toBe('next');
    expect(byLabel['How Did You Hear About Us?']).toMatchObject({ kind: 'custom_select', required: true, value: [] });
    expect(byLabel['Have you previously worked for Acme?']).toMatchObject({ kind: 'radio', options: ['Yes', 'No'], required: true });
    expect(byLabel['I agree to the Privacy Policy']).toMatchObject({ kind: 'consent', required: true });
    expect(form.fields.filter((item) => item.label === 'Job Title').map((item) => item.section)).toEqual(['Work Experience 1', 'Work Experience 2']);
  });

  it('finds "Add another" buttons and counts the blocks already there', () => {
    document.body.innerHTML = `<form>
      <h3>Work Experience</h3><label for="t">Job Title</label><input id="t"><button type="button">Add another</button>
      <h3>Education</h3><button type="button">Add</button>
      <button type="submit">Next</button></form>`;
    const form = readCompanyForm(document, 'https://careers.acme.com/apply');
    expect(form.addButtons).toEqual([{ key: 'a0', kind: 'experience', blocks: 1 }, { key: 'a1', kind: 'education', blocks: 0 }]);
  });

  it('uses the input type for email / phone / date fields and keeps the date placeholder', () => {
    document.body.innerHTML = '<form><label for="e">Email</label><input id="e" type="email"><label for="t">Mobile</label><input id="t" type="tel"><label for="d">Start date</label><input id="d" placeholder="MM/YYYY"><label for="b">Date of birth</label><input id="b" type="date"><button>Submit</button></form>';
    const kinds = readCompanyForm(document, 'https://careers.acme.com/apply').fields.map((item) => [item.kind, item.placeholder]);
    expect(kinds).toEqual([['email', ''], ['tel', ''], ['text', 'MM/YYYY'], ['date', '']]);
  });

  it('never treats an "Apply" link outside the form as Submit', () => {
    document.body.innerHTML = '<nav><a href="/x">Apply</a></nav><a href="/other">Apply</a><form><label for="a">A</label><input id="a"><label for="b">B</label><input id="b"></form>';
    expect(readCompanyForm(document, 'https://careers.acme.com/apply').primaryButton).toBeNull();
  });
});

describe('what each field asks for', () => {
  it('names, contact, address, links, legal and diversity questions', () => {
    const cases: [Partial<CompanyField>, string][] = [
      [{ label: 'Legal First Name' }, 'firstName'], [{ label: 'Surname' }, 'lastName'], [{ label: 'Full name' }, 'fullName'],
      [{ label: 'Email Address' }, 'email'], [{ label: 'Phone Number' }, 'phone'], [{ label: 'Country Phone Code' }, 'phoneCountryCode'],
      [{ label: 'Phone Device Type' }, 'phoneType'], [{ label: 'Address Line 1' }, 'addressLine1'], [{ label: 'PIN code' }, 'postalCode'],
      [{ label: 'City' }, 'city'], [{ label: 'State / Province' }, 'state'], [{ label: 'Country' }, 'country'],
      [{ label: 'LinkedIn Profile' }, 'linkedin'], [{ label: 'Website' }, 'portfolio'], [{ label: 'Current CTC (LPA)' }, 'currentCtc'],
      [{ label: 'Expected Salary' }, 'expectedCtc'], [{ label: 'Notice Period (days)' }, 'noticePeriod'],
      [{ label: 'How did you hear about this job?' }, 'heardAbout'], [{ label: 'Will you now or in the future require visa sponsorship?' }, 'sponsorship'],
      [{ label: 'Are you legally authorized to work in India?' }, 'workAuthorized'], [{ label: 'Have you ever worked for Acme before?' }, 'previouslyEmployed'],
      [{ label: 'Gender' }, 'gender'], [{ label: 'Veteran Status' }, 'veteran'], [{ label: 'Race/Ethnicity' }, 'ethnicity'],
      [{ label: 'Cover Letter', kind: 'textarea' }, 'coverLetter'], [{ label: 'I agree', kind: 'consent' }, 'consent'],
      [{ label: 'Field 12', hints: 'legalnamesection_firstname' }, 'firstName'], [{ label: 'Field 3', kind: 'tel' }, 'phone'],
      [{ label: 'Job Title', section: 'Work Experience 2' }, 'exp.title'], [{ label: 'From', section: 'Work Experience 1' }, 'exp.start'],
      [{ label: 'School or University', section: 'Education' }, 'edu.school'], [{ label: 'Degree', section: 'Education 1' }, 'edu.degree'],
      [{ label: 'Total years of experience', section: 'Work Experience' }, 'totalExperience'],
    ];
    for (const [partial, identity] of cases) expect([partial.label, identifyField(field(partial))]).toEqual([partial.label, identity]);
  });
});

describe('answers from your profile', () => {
  it('splits your name and phone, and fills only the national number when the code has its own box', () => {
    expect(ruleAnswerForField(field({ label: 'First Name' }), ctx())).toEqual(['Priya']);
    expect(ruleAnswerForField(field({ label: 'Middle Name' }), ctx())).toEqual(['Ravi']);
    expect(ruleAnswerForField(field({ label: 'Last Name' }), ctx())).toEqual(['Sharma']);
    expect(ruleAnswerForField(field({ label: 'Phone', kind: 'tel' }), ctx())).toEqual(['+91 98765 43210']);
    expect(ruleAnswerForField(field({ label: 'Phone Number', kind: 'tel' }), ctx({ pageIdentities: new Set(['phoneCountryCode']) }))).toEqual(['9876543210']);
    expect(ruleAnswerForField(field({ label: 'Country Phone Code', kind: 'select', options: ['United States of America (+1)', 'India (+91)'] }), ctx())).toEqual(['India (+91)']);
    expect(ruleAnswerForField(field({ label: 'Country', kind: 'select', options: ['Germany', 'India', 'Indonesia'] }), ctx())).toEqual(['India']);
    expect(ruleAnswerForField(field({ label: 'City' }), ctx())).toEqual(['Bengaluru']);
  });

  it('answers where you heard about the job with the site it came from', () => {
    expect(ruleAnswerForField(field({ label: 'Source', kind: 'select', options: ['Employee Referral', 'LinkedIn', 'Naukri', 'Other'] }), ctx())).toEqual(['Naukri']);
    expect(ruleAnswerForField(field({ label: 'How did you hear about us?', kind: 'select', options: ['Referral', 'Job Board', 'Other'] }), ctx())).toEqual(['Job Board']);
    expect(ruleAnswerForField(field({ label: 'How did you hear about us?' }), ctx({ job: job({ platform: 'linkedin' }) }))).toEqual(['LinkedIn']);
  });

  it('diversity questions: "prefer not to say" unless you chose to answer; gender-only forms use your gender', () => {
    const options = ['Male', 'Female', 'I do not wish to self-identify'];
    expect(ruleAnswerForField(field({ label: 'Gender', kind: 'select', options }), ctx())).toEqual(['I do not wish to self-identify']);
    const answering = ctx({ settings: { ...ctx().settings, externalApply: { ...ctx().settings.externalApply, eeo: 'answer' } } });
    expect(ruleAnswerForField(field({ label: 'Gender', kind: 'select', options }), answering)).toEqual(['Female']);
    expect(ruleAnswerForField(field({ label: 'Gender', kind: 'radio', options: ['Male', 'Female'] }), ctx())).toEqual(['Female']);
    expect(ruleAnswerForField(field({ label: 'Veteran status', kind: 'select', options: ['I am a veteran', 'I am not a veteran'] }), ctx())).toBeNull();
    expect(declineOption(['Yes', 'No', 'Decline to answer'])).toBe('Decline to answer');
  });

  it('work authorization, sponsorship and previous employer', () => {
    const yesNo = { kind: 'radio' as const, options: ['Yes', 'No'] };
    expect(ruleAnswerForField(field({ label: 'Are you legally authorized to work in India?', ...yesNo }), ctx())).toEqual(['Yes']);
    expect(ruleAnswerForField(field({ label: 'Are you legally authorized to work in the United States?', ...yesNo }), ctx())).toEqual(['No']);
    expect(ruleAnswerForField(field({ label: 'Will you require sponsorship to work in the United States?', ...yesNo }), ctx())).toEqual(['Yes']);
    expect(ruleAnswerForField(field({ label: 'Will you require visa sponsorship?', ...yesNo }), ctx())).toEqual(['No']);
    expect(ruleAnswerForField(field({ label: 'Have you previously worked for this company?', ...yesNo }), ctx({ job: job({ company: 'Infosys' }) }))).toEqual(['Yes']);
    expect(ruleAnswerForField(field({ label: 'Have you previously worked for this company?', ...yesNo }), ctx({ job: job({ company: 'Wipro' }) }))).toEqual(['No']);
  });

  it('fills each work-history and education block from the matching resume entry', () => {
    const fields = [
      field({ key: 'a', label: 'Job Title', section: 'Work Experience' }), field({ key: 'b', label: 'Company', section: 'Work Experience' }),
      field({ key: 'c', label: 'Job Title', section: 'Work Experience' }), field({ key: 'd', label: 'Company', section: 'Work Experience' }),
    ];
    const blocks = blockIndexes(fields);
    expect(blocks).toEqual([0, 0, 1, 1]);
    expect(ruleAnswerForField(fields[2]!, ctx({ blockIndex: blocks[2]! }))).toEqual(['Software Engineer']);
    expect(ruleAnswerForField(fields[3]!, ctx({ blockIndex: blocks[3]! }))).toEqual(['Infosys Limited']);
    expect(ruleAnswerForField(field({ label: 'From', section: 'Work Experience 2', kind: 'month' }), ctx({ blockIndex: 1 }))).toEqual(['2021-07']);
    expect(ruleAnswerForField(field({ label: 'To', section: 'Work Experience 1' }), ctx())).toBeNull(); // current job: no end date
    expect(ruleAnswerForField(field({ label: 'I currently work here', section: 'Work Experience 1', kind: 'checkbox', options: ['I currently work here'] }), ctx())).toEqual(['I currently work here']);
    expect(ruleAnswerForField(field({ label: 'School or University', section: 'Education 1' }), ctx())).toEqual(['VIT University']);
    expect(ruleAnswerForField(field({ label: 'Overall Result (GPA)', section: 'Education' }), ctx())).toEqual(['8.4 CGPA']);
    expect(blockIndexes([field({ label: 'Job Title', section: 'Work Experience 3' })])).toEqual([2]);
  });

  it('start date from your notice period, consent only when allowed, cover letter from your template', () => {
    expect(ruleAnswerForField(field({ label: 'Earliest start date', kind: 'date' }), ctx())).toEqual(['2026-12-25']);
    expect(ruleAnswerForField(field({ label: 'I agree to the privacy policy', kind: 'consent' }), ctx())).toEqual(['yes']);
    const noConsent = ctx({ settings: { ...ctx().settings, externalApply: { ...ctx().settings.externalApply, autoConsent: false } } });
    expect(ruleAnswerForField(field({ label: 'I agree to the privacy policy', kind: 'consent' }), noConsent)).toBeNull();
    const withLetter = ctx({ settings: { ...ctx().settings, externalApply: { ...ctx().settings.externalApply, coverLetter: 'I would love to join {company} as a {title}.' } } });
    expect(ruleAnswerForField(field({ label: 'Cover letter', kind: 'textarea' }), withLetter)).toEqual(['I would love to join Acme as a React Developer.']);
    expect(ruleAnswerForField(field({ label: 'Cover letter', kind: 'textarea' }), ctx())).toBeNull(); // the AI writes it
  });

  it('salary and notice come from the screening rules (LPA, days)', () => {
    expect(ruleAnswerForField(field({ label: 'Current CTC (in LPA)' }), ctx())).toEqual(['12']);
    expect(ruleAnswerForField(field({ label: 'Expected CTC' }), ctx())).toEqual(['18']);
    expect(ruleAnswerForField(field({ label: 'Notice period (in days)' }), ctx())).toEqual(['30']);
  });

  it('unknown facts stay unknown', () => {
    expect(ruleAnswerForField(field({ label: 'Address Line 1' }), ctx())).toBeNull();
    expect(ruleAnswerForField(field({ label: 'GitHub URL' }), ctx())).toBeNull();
    expect(ruleAnswerForField(field({ label: 'What is your favourite colour?' }), ctx())).toBeNull();
  });
});

describe('formats', () => {
  it('splits phone numbers written many ways', () => {
    expect(splitPhone({ phone: '9876543210' })).toEqual({ code: '+91', national: '9876543210', full: '+91 9876543210' });
    expect(splitPhone({ phone: '919876543210' })).toMatchObject({ code: '+91', national: '9876543210' });
    expect(splitPhone({ phone: '+1 (415) 555-0100' })).toMatchObject({ code: '+1', national: '4155550100' });
    expect(splitPhone({ phone: '09876543210' })).toMatchObject({ national: '9876543210' });
    expect(splitPhone({})).toEqual({});
  });

  it('writes dates in the format each field asks for', () => {
    const text = (placeholder: string, label = 'Date') => ({ kind: 'text' as const, placeholder, label, options: [] });
    expect(formatDateFor({ kind: 'date', placeholder: '', label: 'Start', options: [] }, '2021-07')).toBe('2021-07-01');
    expect(formatDateFor({ kind: 'month', placeholder: '', label: 'Start', options: [] }, '2021-07')).toBe('2021-07');
    expect(formatDateFor(text('DD/MM/YYYY'), '12 Mar 2001')).toBe('12/03/2001');
    expect(formatDateFor(text('MM/DD/YYYY'), '2001-03-12')).toBe('03/12/2001');
    expect(formatDateFor(text(''), '2021-07')).toBe('07/2021');
    expect(formatDateFor(text('', 'Year'), '2021-07')).toBe('2021');
    expect(formatDateFor({ kind: 'select', placeholder: '', label: 'Month', options: ['January', 'July'] }, '2021-07')).toBe('July');
    expect(formatDateFor(text(''), 'present')).toBeNull();
    expect(parseDateParts('2021')).toEqual({ year: 2021, month: 1, day: 1 });
  });

  it('recognises the same company under different spellings', () => {
    expect(normalizeCompany('Flipkart Internet Pvt. Ltd.')).toBe(normalizeCompany('Flipkart Internet'));
    expect(normalizeCompany('Infosys Limited')).toBe('infosys');
  });
});

describe('no double applications, and nothing missed', () => {
  const now = new Date('2026-11-25T12:00:00');

  it('finds the same job already applied on another site', () => {
    const applied = job({ jobId: 'li-9', platform: 'linkedin', title: 'React Developer (Remote)', company: 'Acme Pvt Ltd', status: 'applied', appliedAt: '2026-11-20T10:00:00' });
    expect(findDuplicateApplication(job({ jobId: '5', company: 'Acme' }), [applied], 60, now)?.jobId).toBe('li-9');
    expect(findDuplicateApplication(job({ jobId: '5', company: 'Acme', title: 'Java Developer' }), [applied], 60, now)).toBeNull();
    const old = { ...applied, appliedAt: '2026-08-01T10:00:00' };
    expect(findDuplicateApplication(job({ jobId: '5', company: 'Acme' }), [old], 60, now)).toBeNull();
  });

  it('counts today\'s applications per company website', () => {
    const jobs = [
      job({ jobId: 'a', status: 'applied', companyHost: 'acme.wd5.myworkdayjobs.com', appliedAt: '2026-11-25T09:00:00' }),
      job({ jobId: 'b', status: 'applied', companyHost: 'acme.wd5.myworkdayjobs.com', appliedAt: '2026-11-24T09:00:00' }),
      job({ jobId: 'c', status: 'failed', companyHost: 'acme.wd5.myworkdayjobs.com' }),
    ];
    expect(appliedTodayOnHost(jobs, 'acme.wd5.myworkdayjobs.com', now)).toBe(1);
  });

  it('reports every company-site job by website, including ones with no link', () => {
    const rows = companyHostReport([
      job({ jobId: 'a', companySite: true, status: 'external', companyUrl: 'https://acme.wd5.myworkdayjobs.com/job/1' }),
      job({ jobId: 'b', companySite: true, status: 'applied', companyUrl: 'https://acme.wd5.myworkdayjobs.com/job/2' }),
      job({ jobId: 'c', companySite: true, status: 'needs_review', companyUrl: 'https://careers.beta.com/1', error: 'Sign in' }),
      job({ jobId: 'd', companySite: true, status: 'external' }),
      job({ jobId: 'e', status: 'scored' }),
    ]);
    expect(rows).toEqual([
      expect.objectContaining({ host: 'acme.wd5.myworkdayjobs.com', system: 'Workday', total: 2, applied: 1, waiting: 1 }),
      expect.objectContaining({ host: '(no link found)', system: 'No link found', total: 1 }),
      expect.objectContaining({ host: 'careers.beta.com', system: 'Any website (AI)', needsAnswer: 1, lastReason: 'Sign in' }),
    ]);
  });
});

describe('actions on the page', () => {
  beforeEach(() => { document.body.innerHTML = ''; });

  it('picks a dropdown option by meaning, and returns the real options when the answer is not one', async () => {
    document.body.innerHTML = '<form><label for="s">Experience</label><select id="s"><option value="">Select</option><option value="a">0-2 years</option><option value="b">3-5 years</option></select><button>Submit</button></form>';
    readCompanyForm(document, 'https://careers.acme.com/apply');
    expect(await fillCompanyField('f0', 'select', ['4'])).toEqual({ filled: true, options: [] });
    expect((document.getElementById('s') as HTMLSelectElement).value).toBe('b');
    expect(await fillCompanyField('f0', 'select', ['Purple'])).toEqual({ filled: false, options: ['Select', '0-2 years', '3-5 years'] });
  });

  it('opens a custom dropdown and clicks the matching option', async () => {
    document.body.innerHTML = '<form><button type="button" aria-haspopup="listbox" aria-label="Country Select One Required" id="dd">Select One</button><label for="x">Other</label><input id="x"><button>Next</button></form><ul role="listbox" id="lb"></ul>';
    const dropdown = document.getElementById('dd')!;
    dropdown.addEventListener('click', () => {
      document.getElementById('lb')!.innerHTML = '<li role="option">Germany</li><li role="option">India</li>';
      document.querySelectorAll('[role="option"]').forEach((option) => option.addEventListener('click', () => { dropdown.textContent = option.textContent; }));
    });
    const form = readCompanyForm(document, 'https://acme.wd5.myworkdayjobs.com/job/1/apply');
    expect(form.fields[0]).toMatchObject({ kind: 'custom_select', label: 'Country', value: [] });
    expect(await fillCompanyField('f0', 'custom_select', ['India'])).toEqual({ filled: true, options: [] });
    expect(dropdown.textContent).toBe('India');
  });

  it('ticks a consent box and types into text fields so the page notices', async () => {
    document.body.innerHTML = '<form><label for="n">Name</label><input id="n"><label for="c"><input type="checkbox" id="c"> I agree to the privacy policy</label><button>Submit</button></form>';
    let changes = 0;
    document.getElementById('n')!.addEventListener('input', () => { changes += 1; });
    const form = readCompanyForm(document, 'https://careers.acme.com/apply');
    expect(form.fields.map((item) => item.kind)).toEqual(['text', 'consent']);
    await fillCompanyField('f0', 'text', ['Priya']);
    await fillCompanyField('f1', 'consent', ['yes']);
    expect((document.getElementById('n') as HTMLInputElement).value).toBe('Priya');
    expect(changes).toBeGreaterThan(0);
    expect((document.getElementById('c') as HTMLInputElement).checked).toBe(true);
  });

  it('prefers "Apply manually", never "Apply with LinkedIn", and follows a new-tab link without clicking it', async () => {
    document.body.innerHTML = '<button id="li">Apply with LinkedIn</button><button id="m">Apply Manually</button>';
    let manual = 0;
    let linkedIn = 0;
    document.getElementById('m')!.addEventListener('click', () => { manual += 1; });
    document.getElementById('li')!.addEventListener('click', () => { linkedIn += 1; });
    expect(await clickApplyControl()).toMatchObject({ clicked: true, text: 'Apply Manually' });
    expect([manual, linkedIn]).toEqual([1, 0]);

    document.body.innerHTML = '<button>Apply with Indeed</button>';
    expect((await clickApplyControl()).clicked).toBe(false);

    document.body.innerHTML = '<a href="https://acme.wd5.myworkdayjobs.com/job/1" target="_blank">Apply now</a>';
    expect(await clickApplyControl()).toEqual({ clicked: true, href: 'https://acme.wd5.myworkdayjobs.com/job/1', opensNewTab: true, text: 'Apply now' });
  });

  it('never clicks Submit in Test mode, and clicks Next / Add another', async () => {
    let submitted = 0;
    document.body.innerHTML = '<form><label for="a">A</label><input id="a"><label for="b">B</label><input id="b"><h3>Work Experience</h3><button type="button" id="add">Add another</button><button type="button" id="s">Submit application</button></form>';
    document.getElementById('s')!.addEventListener('click', () => { submitted += 1; });
    let added = 0;
    document.getElementById('add')!.addEventListener('click', () => { added += 1; });
    expect(await clickCompanyPrimary(false)).toEqual({ action: 'submit', clicked: false });
    expect(submitted).toBe(0);
    readCompanyForm(document, 'https://careers.acme.com/apply');
    expect(await clickAddButton('a0')).toEqual({ clicked: true });
    expect(added).toBe(1);
    expect(await clickCompanyPrimary(true)).toEqual({ action: 'submit', clicked: true });
    expect(submitted).toBe(1);
  });
});

describe('AI writer for About me / cover letter (P5)', () => {
  it('asks for a reusable cover-letter template with {company} and {title}, from the resume only', async () => {
    const { profileTextPrompt } = await import('../src/ai/prompts');
    const prompt = profileTextPrompt('coverLetter', FACTS, { ...PROFILE, resumeText: 'Built checkout in React at Flipkart.' }, 'React developer.');
    expect(prompt.promptName).toBe('P5-cover-letter');
    expect(prompt.user).toContain('{company}');
    expect(prompt.user).toContain('{title}');
    expect(prompt.user).toContain('Built checkout in React at Flipkart.');
    expect(prompt.user).toContain('THEIR OWN "ABOUT ME": React developer.');
    expect(prompt.system).toMatch(/never invent/);
    expect(prompt.zodSchema.parse({ text: '  Dear Hiring Team at {company},  ' })).toBe('Dear Hiring Team at {company},');
    expect(() => prompt.zodSchema.parse({ text: '' })).toThrow();
    expect(profileTextPrompt('aboutMe', FACTS, PROFILE, '').promptName).toBe('P5-about-me');
  });
});
