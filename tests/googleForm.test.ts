// @vitest-environment jsdom
/**
 * FILE: tests/googleForm.test.ts
 * WHAT: A recruiter's Google Form (linked from a Naukri screening question): reading every question - text,
 *       email, ARIA radios / checkboxes, the "Choose" dropdown - filling them, the Next / Submit button,
 *       and the "response recorded" page. The HTML follows the structure Google Forms uses (role / aria hooks).
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/shared/sleep', () => ({
  sleep: () => Promise.resolve(),
  randomDelay: () => Promise.resolve(0),
  randomBetween: (min: number) => min,
}));
vi.mock('../src/naukri/domHelpers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/naukri/domHelpers')>()),
  humanClick: async (element: HTMLElement) => element.click(),
}));

import { fillCompanyField } from '../src/company/applyActions';
import { readCompanyForm } from '../src/company/readApplyForm';
import { linkInQuestion } from '../src/steps/8-fillChatbotLink';

HTMLElement.prototype.getClientRects = () => [{}] as unknown as DOMRectList;
// jsdom has no CSS.escape; the keys used here ("f2") need no escaping.
(globalThis as { CSS?: { escape: (value: string) => string } }).CSS ??= { escape: (value: string) => value };

const FORM_URL = 'https://docs.google.com/forms/d/e/1FAIpQLSd/viewform';

const question = (id: string, title: string, required: boolean, body: string) => `
<div role="listitem"><div jsmodel="CP1oW">
  <div role="heading" aria-level="3" id="${id}">${title}${required ? '<span aria-label="Required question"> *</span>' : ''}</div>
  ${body}
</div></div>`;

const GOOGLE_FORM = `
<form action="https://docs.google.com/forms/d/e/1FAIpQLSd/formResponse" method="POST">
<div role="list">
  ${question('q1', 'Full Name', true, '<input type="text" class="whsOnd zHQkBf" aria-labelledby="q1" required>')}
  ${question('q2', 'Email', true, '<input type="email" class="whsOnd zHQkBf" aria-labelledby="q2" required>')}
  ${question('q3', 'Are you an immediate joiner?', true, `<div role="radiogroup" aria-labelledby="q3">
     <div role="radio" aria-checked="false" data-value="Yes" aria-label="Yes" tabindex="0"></div>
     <div role="radio" aria-checked="false" data-value="No" aria-label="No" tabindex="0"></div></div>`)}
  ${question('q4', 'Skills you know', false, `<div role="list" aria-labelledby="q4">
     <div role="checkbox" aria-checked="false" data-answer-value="React" aria-label="React"></div>
     <div role="checkbox" aria-checked="false" data-answer-value="Angular" aria-label="Angular"></div></div>`)}
  ${question('q5', 'Preferred location', true, `<div role="listbox" aria-expanded="false" aria-labelledby="q5">
     <div role="option" aria-selected="true" data-value="">Choose</div>
     <div role="option" aria-selected="false" data-value="Chennai">Chennai</div>
     <div role="option" aria-selected="false" data-value="Bangalore">Bangalore</div></div>`)}
</div>
<div role="button" tabindex="0"><span>Submit</span></div>
<div role="button" tabindex="0"><span>Clear form</span></div>
</form>`;

// Clicking an ARIA radio / checkbox / option ticks it, as Google's own script does.
function wireAriaClicks(): void {
  document.querySelectorAll<HTMLElement>('[role="radio"]').forEach((radio) => radio.addEventListener('click', () => {
    radio.closest('[role="radiogroup"]')?.querySelectorAll('[role="radio"]').forEach((other) => other.setAttribute('aria-checked', 'false'));
    radio.setAttribute('aria-checked', 'true');
  }));
  document.querySelectorAll<HTMLElement>('[role="checkbox"]').forEach((box) => box.addEventListener('click', () => {
    box.setAttribute('aria-checked', box.getAttribute('aria-checked') === 'true' ? 'false' : 'true');
  }));
  document.querySelectorAll<HTMLElement>('[role="option"]').forEach((option) => option.addEventListener('click', () => {
    option.parentElement?.querySelectorAll('[role="option"]').forEach((other) => other.setAttribute('aria-selected', 'false'));
    option.setAttribute('aria-selected', 'true');
  }));
}

describe('a recruiter\'s Google Form', () => {
  it('finds the link in the chatbot question', () => {
    expect(linkInQuestion('Kindly apply in the link to process your profile: https://forms.gle/kWkkEhJYEJCqsFq5A')).toBe('https://forms.gle/kWkkEhJYEJCqsFq5A');
    expect(linkInQuestion('Fill this form (https://forms.gle/abc123).')).toBe('https://forms.gle/abc123');
    expect(linkInQuestion('Have you filled the Google form?')).toBe('');
  });

  it('reads every question with its type, choices and required mark', () => {
    document.body.innerHTML = GOOGLE_FORM;
    const form = readCompanyForm(document, FORM_URL);
    expect(form.page).toBe('form');
    expect(form.primaryButton).toBe('submit');
    expect(form.fields.map((field) => [field.label, field.kind, field.required])).toEqual([
      ['Full Name', 'text', true],
      ['Email', 'email', true],
      ['Are you an immediate joiner?', 'radio', true],
      ['Skills you know', 'checkbox', false],
      ['Preferred location', 'custom_select', true],
    ]);
    expect(form.fields[2]!.options).toEqual(['Yes', 'No']);
    expect(form.fields[3]!.options).toEqual(['React', 'Angular']);
    expect(form.fields[4]!.options).toEqual(['Chennai', 'Bangalore']);
    expect(form.fields[4]!.value).toEqual([]); // "Choose" = nothing chosen yet
  });

  it('ticks ARIA radios and checkboxes, and says so when an answer is not a choice', async () => {
    document.body.innerHTML = GOOGLE_FORM;
    wireAriaClicks();
    readCompanyForm(document, FORM_URL);
    expect(await fillCompanyField('f2', 'radio', ['No'])).toEqual({ filled: true, options: [] });
    expect(document.querySelector('[data-value="No"]')!.getAttribute('aria-checked')).toBe('true');
    expect(await fillCompanyField('f3', 'checkbox', ['React'])).toEqual({ filled: true, options: [] });
    expect(document.querySelector('[aria-label="React"]')!.getAttribute('aria-checked')).toBe('true');
    expect(await fillCompanyField('f2', 'radio', ['Maybe'])).toEqual({ filled: false, options: ['Yes', 'No'] });
    // Read again: the answers show up as values, so nothing is filled twice.
    const after = readCompanyForm(document, FORM_URL);
    expect(after.fields[2]!.value).toEqual(['No']);
    expect(after.fields[3]!.value).toEqual(['React']);
  });

  it('"Your response has been recorded" after Submit is the success page', () => {
    document.body.innerHTML = '<div class="vHW8K">Your response has been recorded.</div><a href="#">Submit another response</a>';
    expect(readCompanyForm(document, 'https://docs.google.com/forms/d/e/1FAIpQLSd/formResponse').page).toBe('success');
  });
});
