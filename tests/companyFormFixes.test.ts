// @vitest-environment jsdom
/**
 * FILE: tests/companyFormFixes.test.ts
 * WHAT: What a company form needs beyond typing answers: closing the cookie banner (necessary-only first), the right
 *       value in the right box (an unlabelled email box next to "Last name"), re-checking values the site pre-filled,
 *       the cover letter as a PDF file, why the site refused Submit, and noticing that you solved a captcha.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/shared/sleep', () => ({ sleep: () => Promise.resolve(), randomDelay: () => Promise.resolve(0), randomBetween: (min: number) => min }));
vi.mock('../src/naukri/domHelpers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/naukri/domHelpers')>()),
  humanClick: async (element: HTMLElement) => element.click(),
}));
vi.mock('../src/shared/log', () => ({ log: vi.fn(async () => undefined) }));

import { captchaSolved } from '../src/company/classifyPage';
import { dismissCookieBanner } from '../src/company/cookieBanner';
import { describeCompanyPage } from '../src/company/describePage';
import { identifyField, type FieldContext } from '../src/company/fieldAnswers';
import { fillCompanyField } from '../src/company/applyActions';
import { FIELD_KEY_ATTR, readCompanyForm } from '../src/company/readApplyForm';
import { textToPdf, wrapLines } from '../src/company/textPdf';
import type { CandidateProfile, Facts, Job } from '../src/db/types';
import type { CompanyField, CompanyForm } from '../src/shared/messages';
import { pageProblems } from '../src/steps/company/applyCompanySites';
import { choicesAfterRefusal, refusedRetry, wrongContactValues } from '../src/steps/company/fillCompanyPage';

HTMLElement.prototype.getClientRects = () => [{}] as unknown as DOMRectList;
HTMLElement.prototype.scrollIntoView = () => undefined;
// jsdom lacks CSS.escape, which the page actions use.
(globalThis as unknown as { CSS: { escape: (text: string) => string } }).CSS ??= { escape: (text: string) => text.replace(/["\\]/g, '\\$&') };

function field(partial: Partial<CompanyField>): CompanyField {
  return { key: 'f0', label: '', kind: 'text', options: [], value: [], required: false, error: '', section: '', hints: '', placeholder: '', ...partial };
}

const FACTS: Facts = { fullName: 'Bobby Kumar Singh', email: 'bobby@example.com', phone: '+91 98765 43210' };
const PROFILE = { id: 'main', name: 'Bobby Kumar Singh', workHistory: [], education: [], skills: [] } as unknown as CandidateProfile;
const JOB = { title: 'Java Developer', company: 'Acme', platform: 'naukri', location: 'Hyderabad' } as unknown as Job;
const context = (): FieldContext => ({
  facts: FACTS, profile: PROFILE, job: JOB, pageIdentities: new Set(), blockIndex: 0,
  settings: { autoAnswerPreferences: true, externalApply: { enabled: true, anySite: true, maxPerRun: 5, perHostDaily: 3, autoConsent: true, eeo: 'decline', coverLetter: '', aboutMe: '' } },
});

describe('cookie banners', () => {
  it('chooses "Reject all" / necessary-only when the banner offers it', async () => {
    document.body.innerHTML = `<div id="cookie-banner"><p>We use cookies to improve your experience.</p>
      <button id="yes">Accept all</button><button id="no">Reject all</button></div><form><input name="first"></form>`;
    const clicked: string[] = [];
    document.querySelectorAll('button').forEach((button) => button.addEventListener('click', () => clicked.push(button.id)));
    await expect(dismissCookieBanner(document)).resolves.toBe('reject all');
    expect(clicked).toEqual(['no']);
  });

  it('uses the banner tool\'s own reject button (OneTrust)', async () => {
    document.body.innerHTML = '<div id="onetrust-banner-sdk"><button id="onetrust-accept-btn-handler">Accept</button><button id="onetrust-reject-all-handler">Reject All</button></div>';
    await expect(dismissCookieBanner(document)).resolves.toBe('reject all');
  });

  it('accepts when that is the only way past the banner', async () => {
    document.body.innerHTML = '<div class="cookie-consent">This site uses cookies. <button>Got it</button></div>';
    await expect(dismissCookieBanner(document)).resolves.toBe('got it');
  });

  it('never clicks anything on the application form itself, even when it mentions cookies', async () => {
    document.body.innerHTML = `<div role="dialog"><h2>Apply</h2><p>Read our cookie policy.</p><input type="email"><input type="file">
      <button>OK</button><button>Close</button></div>`;
    await expect(dismissCookieBanner(document)).resolves.toBe('');
  });
});

describe('the right value in the right box', () => {
  it('an unlabelled email box next to "Last name" is not read as "Last name"', () => {
    document.body.innerHTML = `<form><div class="fields-row">
      <div class="field"><label>First name</label><input name="a1"></div>
      <div class="field"><label>Last name</label><input name="a2"></div>
      <div class="field"><input type="text" name="a3"></div>
      </div></form>`;
    const fields = readCompanyForm(document, 'https://careers.acme.com/apply').fields;
    expect(fields.map((item) => item.label)).toEqual(['First name', 'Last name', 'a3']);
  });

  it('type="email" or autocomplete wins over a wrong label', () => {
    expect(identifyField(field({ label: 'Last name', kind: 'email' }))).toBe('email');
    expect(identifyField(field({ label: 'Name', hints: 'family-name surname' }))).toBe('lastName');
    expect(identifyField(field({ label: 'Last name', hints: 'email' }))).toBe('email');
    expect(identifyField(field({ label: 'Referee email', kind: 'email' }))).toBeNull(); // someone else's email: never yours
  });

  it('finds a pre-filled box that holds the wrong value (the site\'s resume parser put the last name in the email box)', () => {
    const fields = [
      field({ key: 'f0', label: 'First name', value: ['Bobby'] }),
      field({ key: 'f1', label: 'Last name', value: ['Singh'] }),
      field({ key: 'f2', label: 'Email', kind: 'email', value: ['Singh'] }),
      field({ key: 'f3', label: 'Phone', kind: 'tel', value: ['9876543210'] }),
    ];
    const wrong = wrongContactValues(fields, () => context());
    expect([...wrong.entries()]).toEqual([['f2', ['bobby@example.com']]]);
  });
});

describe('cover letter file', () => {
  it('wraps long lines and makes a well-formed PDF', () => {
    const text = `Dear Hiring Team at Acme,\n${'I build Java services with Spring Boot. '.repeat(10)}\nRegards,\nBobby`;
    expect(wrapLines(text).every((line) => line.length <= 92)).toBe(true);
    const pdf = textToPdf(text);
    expect(pdf.startsWith('%PDF-1.4')).toBe(true);
    expect(pdf).toContain('(Dear Hiring Team at Acme,) Tj');
    const xref = Number(/startxref\n(\d+)/.exec(pdf)?.[1]);
    expect(pdf.slice(xref, xref + 4)).toBe('xref');
  });
});

describe('why the site refused Submit', () => {
  const form = (partial: Partial<CompanyForm>): CompanyForm => ({
    page: 'form', open: true, done: false, blocked: '', progress: '', fields: [], primaryButton: 'submit', addButtons: [], errors: [],
    captcha: false, captchaSolved: false, successText: '', pageText: '', signature: 's', ...partial,
  });

  it('lists the site\'s messages and, when nothing moved, every empty required box', () => {
    const page = form({
      errors: ['Please fix the errors below', 'invalid'],
      fields: [field({ label: 'Phone', error: 'invalid', value: ['123'] }), field({ label: 'Notice period', required: true }), field({ label: 'Resume', kind: 'resume', required: true })],
    });
    expect(pageProblems(page, true)).toEqual(['Please fix the errors below', '"Phone" is marked invalid', '"Notice period" is empty']);
    expect(pageProblems(page, false)).toEqual(['Please fix the errors below', '"Phone" is marked invalid']);
  });

  it('reads a message shown above the form, and the browser\'s own format check', () => {
    document.body.innerHTML = `<div role="alert">There was a problem submitting your application</div>
      <form><div class="field"><label for="e">Email</label><input id="e" type="email" value="bobby"></div><div class="field"><label for="n">Name</label><input id="n"></div><button type="submit">Submit application</button></form>`;
    const page = readCompanyForm(document, 'https://careers.acme.com/apply');
    expect(page.errors).toContain('There was a problem submitting your application');
    expect(page.fields.find((item) => item.label === 'Email')?.error).not.toBe('');
  });
});

describe('a box the site refused after Submit', () => {
  it('a refused phone number is tried in another format, never the same one again', () => {
    const phone = field({ label: 'Mobile', kind: 'tel', value: ['+91 98765 43210'], error: 'Enter a valid 10-digit mobile number' });
    expect(refusedRetry(phone, ['+91 98765 43210'], 'phone', context())).toEqual(['9876543210']);
    const again = { ...phone, value: ['9876543210'] };
    expect(refusedRetry(again, ['9876543210'], 'phone', context())).toEqual(['+919876543210']);
  });

  it('anything else refused with the same value goes to the AI (null); a missing or different value is typed as is', () => {
    const notice = field({ label: 'Notice period (days)', value: ['30 days'], error: 'Numbers only' });
    expect(refusedRetry(notice, ['30 days'], 'noticePeriod', context())).toBeNull();
    expect(refusedRetry({ ...notice, value: [] }, ['30'], 'noticePeriod', context())).toEqual(['30']);
    expect(refusedRetry({ ...notice, error: '' }, ['30 days'], 'noticePeriod', context())).toEqual(['30 days']);
  });
});

describe('a refused dropdown, radio or checkbox: what the site says decides the retry', () => {
  const dropdown = (error: string) => field({ label: 'Notice period', kind: 'custom_select', options: ['Immediate', '15 days', '30 days', '60 days'], value: ['15 days'], error });

  it('"This field is required" while a choice shows: the site never registered it - the same choice again', () => {
    expect(refusedRetry(dropdown('This field is required'), ['15 days'], 'noticePeriod', context())).toEqual(['15 days']);
    expect(choicesAfterRefusal(dropdown('Please select an option'))).toEqual(['Immediate', '15 days', '30 days', '60 days']);
  });

  it('"Invalid selection": a different choice, never the refused one again', () => {
    expect(refusedRetry(dropdown('Invalid selection for this role'), ['15 days'], 'noticePeriod', context())).toBeNull();
    expect(choicesAfterRefusal(dropdown('Invalid selection for this role'))).toEqual(['Immediate', '30 days', '60 days']);
  });

  it('radio buttons and multi-choice checkboxes are handled the same way', () => {
    const radio = field({ label: 'Willing to relocate?', kind: 'radio', options: ['Yes', 'No'], value: ['No'], error: 'Candidates must be willing to relocate' });
    expect(choicesAfterRefusal(radio)).toEqual(['Yes']);
    const boxes = field({ label: 'Skills', kind: 'checkbox', options: ['Java', 'React', 'PHP'], value: ['Java', 'React'], error: 'Select at least 3' });
    expect(refusedRetry(boxes, ['Java', 'React'], null, context())).toBeNull();
    expect(choicesAfterRefusal(boxes)).toEqual(['Java', 'React', 'PHP']); // "at least 3" needs more ticks, not other ones
    expect(choicesAfterRefusal({ ...boxes, error: 'Required' })).toEqual(['Java', 'React', 'PHP']);
  });
});

describe('searchable dropdowns (React Select): a choice must be picked, typing is not enough', () => {
  // A small React-Select look-alike: the list opens on ArrowDown, a click shows the choice next to the input.
  function reactSelect(options: string[], opensOnKey = true): HTMLInputElement {
    document.body.innerHTML = `<div class="select__container"><div class="select__value"></div><input role="combobox" aria-autocomplete="list" ${FIELD_KEY_ATTR}="k1"><div class="menu"></div></div>`;
    const input = document.querySelector('input') as HTMLInputElement;
    const menu = document.querySelector('.menu') as HTMLElement;
    const open = () => {
      menu.innerHTML = options.map((option) => `<div role="option">${option}</div>`).join('');
      menu.querySelectorAll('[role="option"]').forEach((element) => element.addEventListener('click', () => {
        (document.querySelector('.select__value') as HTMLElement).textContent = element.textContent;
        input.value = '';
        menu.innerHTML = '';
      }));
    };
    if (opensOnKey) input.addEventListener('keydown', (event) => { if ((event as KeyboardEvent).key === 'ArrowDown') open(); });
    return input;
  }

  it('opens the list, picks the matching choice and checks the box now shows it', async () => {
    reactSelect(['India (+91)', 'Indonesia (+62)', 'United States (+1)']);
    await expect(fillCompanyField('k1', 'typeahead', ['India'])).resolves.toEqual({ filled: true, options: [] });
    expect(document.querySelector('.select__value')?.textContent).toBe('India (+91)');
  });

  it('never reports a typed value as filled when nothing could be picked', async () => {
    const input = reactSelect(['Yes', 'No'], false);
    await expect(fillCompanyField('k1', 'typeahead', ['No'])).resolves.toEqual({ filled: false, options: [] });
    expect(input.value).toBe(''); // the unpicked text is not left behind
  }, 10_000); // waits for a list twice (after typing, after ArrowDown)
});

describe('Zoho Recruit style form (labels in a column, plain-text errors, image captcha)', () => {
  const ZOHO = `<form>
    <div class="row"><div class="col-label">First Name *</div><div class="col-input"><input name="rec-form_590244000000063542" value="PRIYANSHU"></div></div>
    <div class="row"><div class="col-label">Industry *</div><div class="col-input"><input name="rec-form_590244000000063570"><span>Industry cannot be empty.</span></div></div>
    <div class="row"><div class="col-label">Email *</div><div class="col-input"><input type="email" name="rec-form_590244000000063544" value="bobby"><span>Please enter a valid Email.</span></div></div>
    <div class="row"><div class="col-label">Type below image text</div><div class="col-input"><img alt=""><input name="rec-form_9"></div></div>
    <div class="row"><div class="col-input"><span class="dd">Please select an option</span></div></div>
    <button type="submit">Submit application</button></form>`;

  it('reads each question from the text before its box', () => {
    document.body.innerHTML = ZOHO;
    const page = readCompanyForm(document, 'https://cloudlims.zohorecruit.com/jobs/Careers/1');
    expect(page.fields.map((item) => item.label)).toEqual(['First Name', 'Industry', 'Email']);
  });

  it('real Zoho markup: the row label named after the box (crc-label-{name}), the box nested deep in Lyte components', () => {
    const row = (id: string, label: string) => `<div class="crc-form-row"><label class="crm-from-label" id="crc-label-rec-form_${id}">
      <span class="crc-label-text"><span>${label}</span><span class="crc-form-mandatory">*</span></span></label>
      <div class="crc-form-field"><crux-text-component><div class="cxElementValue"><lyte-input><div class="lyteField"><div class="lyteInputBox">
      <input type="text" name="rec-form_${id}" id="" class="cxBorderBottom"></div></div></lyte-input></div></crux-text-component></div></div>`;
    document.body.innerHTML = `<form>${row('590244000000063542', 'First Name')}${row('590244000000063568', 'Zip/Postal Code')}<button type="submit">Submit Application</button></form>`;
    const page = readCompanyForm(document, 'https://cloudlims.zohorecruit.com/jobs/Careers/1');
    expect(page.fields.map((item) => [item.label, item.required])).toEqual([['First Name', true], ['Zip/Postal Code', true]]);
  });

  it('real Zoho markup: autocomplete box, Yes/No question, and dropdowns showing "None" / "Month" are empty', () => {
    const label = (id: string, text: string) => `<label class="crm-from-label" id="crc-label-rec-form_${id}"><span class="crc-label-text"><span>${text}</span><span class="crc-form-mandatory">*</span></span></label>`;
    document.body.innerHTML = `<form>
      <div class="crc-form-row">${label('66', 'City')}<div class="crc-form-field"><crux-text-component id="rec-form_66"><lyte-autocomplete>
        <div class="lyteDummyEventContainer" role="combobox" aria-haspopup="listbox"><lyte-input><input type="text" aria-label="value"></lyte-input></div></lyte-autocomplete></crux-text-component></div></div>
      <div class="crc-form-row">${label('36', 'Do you have experience with Git?')}<div class="crc-form-field"><rec-multi-radio-component id="rec-form_36">
        <lyte-radiobutton lt-prop-label="Yes"><label><input type="radio" name="rec-form_36" value="1"><span>Yes</span></label></lyte-radiobutton>
        <lyte-radiobutton lt-prop-label="No"><label><input type="radio" name="rec-form_36" value="2"><span>No</span></label></lyte-radiobutton></rec-multi-radio-component></div></div>
      <div class="crc-form-row">${label('40', 'What is your current notice period?')}<div class="crc-form-field"><button aria-haspopup="listbox">None</button></div></div>
      <div class="crc-form-row">${label('41', 'Work Duration')}<div class="crc-form-field"><button aria-haspopup="listbox">Month</button></div></div>
      <button type="submit">Submit Application</button></form>`;
    const page = readCompanyForm(document, 'https://cloudlims.zohorecruit.com/jobs/Careers/1');
    expect(page.fields.map((item) => [item.kind, item.label, item.value])).toEqual([
      ['text', 'City', []], ['radio', 'Do you have experience with Git?', []],
      ['custom_select', 'What is your current notice period?', []], ['custom_select', 'Work Duration', []],
    ]);
  });

  it('real Zoho markup: the "Search and add skills" tag box is a question, and its chips are its answers', () => {
    const form = (chips: string) => `<form><div class="crc-form-row"><label class="crm-from-label" id="crc-label-rec-form_76"><span class="crc-label-text"><span>Skill Set</span><span>*</span></span></label>
      <div class="crc-form-field"><rec-skills-component id="rec-form_76"><skills-tag><ul>${chips}<li><lyte-input><div><input type="text" id="addSkills" name="-add-skills" placeholder="Search and add skills"></div></lyte-input></li></ul></skills-tag></rec-skills-component></div></div>
      <button type="submit">Submit Application</button></form>`;
    document.body.innerHTML = form('');
    expect(readCompanyForm(document, 'https://x.zohorecruit.com/jobs/Careers/1').fields.map((item) => [item.kind, item.label, item.required, item.value])).toEqual([['typeahead', 'Skill Set', true, []]]);
    document.body.innerHTML = form('<li>Java ✕</li><li>React ✕</li>');
    expect(readCompanyForm(document, 'https://x.zohorecruit.com/jobs/Careers/1').fields[0]?.value).toEqual(['Java', 'React']);
  });

  it('sees the plain-text error messages, but not a dropdown placeholder', () => {
    document.body.innerHTML = ZOHO;
    const page = readCompanyForm(document, 'https://cloudlims.zohorecruit.com/jobs/Careers/1');
    expect(page.errors).toEqual(expect.arrayContaining(['Industry cannot be empty.', 'Please enter a valid Email.']));
    expect(page.errors.join(' ')).not.toContain('Please select an option');
  });

  it('an image captcha box is a captcha for you - never a question - and counts as solved once typed into', () => {
    document.body.innerHTML = ZOHO;
    let page = readCompanyForm(document, 'https://cloudlims.zohorecruit.com/jobs/Careers/1');
    expect(page.fields.some((item) => /image text/i.test(item.label))).toBe(false);
    expect(page).toMatchObject({ captcha: true, captchaSolved: false });
    (document.querySelector('input[name="rec-form_9"]') as HTMLInputElement).value = 'x7Kq2';
    page = readCompanyForm(document, 'https://cloudlims.zohorecruit.com/jobs/Careers/1');
    expect(page.captchaSolved).toBe(true);
  });
});

describe('React Select after a pick (Greenhouse job-boards)', () => {
  it('the transparent search box is still the question, and its answer is the choice drawn beside it', () => {
    document.body.innerHTML = `<form><div class="select__container"><label id="q1-label" for="q1">How would you rate your knowledge of Git?<span>*</span></label>
      <div class="select-shell"><div class="select__control"><div class="select__value-container"><div class="select__single-value">Good</div>
      <div class="select__input-container"><input class="select__input" id="q1" role="combobox" aria-labelledby="q1-label" aria-required="true" style="opacity:0" value=""></div></div></div></div></div>
      <button type="submit">Submit application</button></form>`;
    const page = readCompanyForm(document, 'https://job-boards.greenhouse.io/gitlab/jobs/1');
    expect(page.fields.map((item) => [item.kind, item.label, item.value])).toEqual([['typeahead', 'How would you rate your knowledge of Git?', ['Good']]]);
  });
});

describe('after Submit', () => {
  it('a confirmation written in a paragraph (not a heading) counts as success', () => {
    document.body.innerHTML = '<div class="content"><p>Thank you for applying! Our team will review your profile.</p></div>';
    expect(readCompanyForm(document, 'https://jobs.smartrecruiters.com/Crux/123').page).toBe('success');
  });

  it('a job page that mentions applications is still a job page', () => {
    document.body.innerHTML = '<h1>Java Developer</h1><p>Once your application is submitted we call within a week.</p><button>Apply now</button>';
    expect(readCompanyForm(document, 'https://careers.acme.com/jobs/1').page).toBe('job_description');
  });
});

describe('Workday sign-in', () => {
  it('"Create Account" with one email box and no Next is a sign-in page, not a form', () => {
    document.body.innerHTML = '<div><label for="em">Email Address</label><input id="em" type="email"><button>Create Account</button><button>Sign In</button></div>';
    expect(readCompanyForm(document, 'https://lnw.wd5.myworkdayjobs.com/en-US/careers/job/123/apply').page).toBe('login');
  });
});

describe('page record for the report', () => {
  it('lists headings, boxes and buttons - and never what you typed', () => {
    document.body.innerHTML = `<h1>Your application</h1><form><div class="field"><label for="em">Email *</label><input id="em" type="email" required value="bobby@example.com"></div>
      <div class="field"><label for="ph">Phone *</label><input id="ph" required></div><button type="submit">Submit</button></form>`;
    const text = describeCompanyPage(document, 'https://careers.acme.com/apply');
    expect(text).toContain('Headings: Your application');
    expect(text).toContain('[email] "Email" (section: Your application) - filled');
    expect(text).toContain('"Phone" (section: Your application) - EMPTY');
    expect(text).not.toContain('bobby@example.com');
  });
});

describe('captcha', () => {
  it('notices that you solved it (the answer token is filled)', () => {
    document.body.innerHTML = '<textarea name="g-recaptcha-response"></textarea>';
    expect(captchaSolved(document)).toBe(false);
    (document.querySelector('textarea') as HTMLTextAreaElement).value = '03AFcWeA7-a-long-token-from-google-recaptcha';
    expect(captchaSolved(document)).toBe(true);
  });
});
