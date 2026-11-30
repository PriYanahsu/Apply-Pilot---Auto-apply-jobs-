// @vitest-environment jsdom
/**
 * FILE: tests/companyFill.test.ts
 * WHAT: fillCompanyPage end to end on a real DOM: every command goes through the real content-script code and
 *       every reply is checked against the real message schema. Gemini is mocked.
 *       Covers: resume upload, "Add another" work-history / education blocks, profile answers, one AI call
 *       for the rest, diversity questions never sent to the AI, optional questions left empty when unsure,
 *       a required question nobody can answer stopping the application, and "I'll answer" mode.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { z } from 'zod';

const geminiCalls: { promptName: string; user: string }[] = [];
let p4Reply: (keys: { key: string; label: string }[]) => { key: string; answer: string[]; confidence: number; basis: string }[] = () => [];
let p3Reply = { answer: [] as string[], confidence: 0, basis: 'not found' };

vi.mock('../src/shared/sleep', () => ({ freshTimeout: (callback: () => void, ms: number) => setTimeout(callback, ms), sleep: () => Promise.resolve(), randomDelay: () => Promise.resolve(0), randomBetween: (min: number) => min }));
vi.mock('../src/naukri/domHelpers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/naukri/domHelpers')>()),
  humanClick: async (element: HTMLElement) => element.click(),
}));
vi.mock('../src/shared/log', () => ({ log: async () => undefined, setLogRunId: () => undefined }));
vi.mock('../src/db/database', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/db/database')>()),
  db: { answers: { toArray: async () => [] } },
  updateJob: async () => undefined,
}));
vi.mock('../src/ai/gemini', () => ({
  askGemini: async (prompt: { promptName: string; user: string }) => {
    geminiCalls.push(prompt);
    if (prompt.promptName === 'P4-form') {
      const questions = JSON.parse(prompt.user.split('QUESTIONS:\n')[1]!.split('\n\nReturn JSON')[0]!) as { key: string; label: string }[];
      return { answers: p4Reply(questions) };
    }
    return p3Reply;
  },
}));

import { clickAddButton, fillCompanyField, readFieldOptions } from '../src/company/applyActions';
import { readCompanyForm } from '../src/company/readApplyForm';
import { DEFAULT_SETTINGS } from '../src/config';
import type { CandidateProfile, Job, QaItem, Settings } from '../src/db/types';
import type { CompanyClient } from '../src/orchestrator/companyClient';
import type { CompanyCommand } from '../src/shared/messages';
import { fillCompanyPage } from '../src/steps/company/fillCompanyPage';

HTMLElement.prototype.getClientRects = () => [{}] as unknown as DOMRectList;
HTMLElement.prototype.scrollIntoView = () => undefined;
(globalThis as unknown as { CSS: { escape: (text: string) => string } }).CSS ??= { escape: (text: string) => text };

const HREF = 'https://careers.acme.com/apply/42';
const uploads: string[] = [];

/** A client that runs each command on this jsdom page and validates the reply like the real one does. */
const client: CompanyClient = {
  tabId: async () => 1,
  async send<T>(command: CompanyCommand, schema: z.ZodType<T>): Promise<T> {
    const run = async (): Promise<unknown> => {
      switch (command.type) {
        case 'CO_READ_FORM': return readCompanyForm(document, HREF);
        case 'CO_FILL_FIELD': return fillCompanyField(command.key, command.kind, command.answer);
        case 'CO_READ_OPTIONS': return readFieldOptions(command.key);
        case 'CO_CLICK_ADD': return clickAddButton(command.key);
        case 'CO_UPLOAD_RESUME': uploads.push(command.fileName); return { filled: true };
        default: throw new Error(`unexpected ${command.type}`);
      }
    };
    return schema.parse(await run());
  },
};

const PROFILE: CandidateProfile = {
  id: 'main', name: 'Priya Sharma', summary: 'Frontend developer.', currentTitle: 'Frontend Developer', totalExperienceYears: 4,
  skills: [{ name: 'React', years: 4, source: 'resume' }], preferredLocations: [], targetTitles: [], searchKeywords: [],
  workHistory: [
    { title: 'Frontend Developer', company: 'Flipkart', start: '2023-04', end: 'present', skills: ['React'] },
    { title: 'Software Engineer', company: 'Infosys', start: '2021-07', end: '2023-03', skills: ['Angular'] },
  ],
  education: [{ degree: 'B.Tech', institution: 'VIT University', end: '2021' }],
  resumeText: 'Priya Sharma. React developer.', naukriProfileText: '', conflicts: [], factSources: {}, updatedAt: '',
  autoFacts: { fullName: 'Priya Sharma', email: 'priya@example.com', phone: '9876543210', gender: 'Female', noticePeriodDays: 30 },
};

const JOB: Job = {
  jobId: '42', platform: 'naukri', url: 'https://www.naukri.com/job-42', title: 'React Developer', company: 'Acme', location: 'Pune',
  experienceText: '', skills: [], description: 'React role', postedText: '', postedAt: '', keyword: '', fetchedAt: '', status: 'external',
};

function settings(changes: Partial<Settings> = {}): Settings {
  return { ...DEFAULT_SETTINGS, resumeFileData: 'data:application/pdf;base64,JVBERg==', resumeFileName: 'Priya_Sharma.pdf', ...changes };
}

const WORK_BLOCK = (index: number) => `<div class="block"><h4>Work Experience ${index}</h4>
  <label for="jt${index}">Job Title *</label><input id="jt${index}" required>
  <label for="co${index}">Company *</label><input id="co${index}" required>
  <label for="fr${index}">From *</label><input id="fr${index}" placeholder="MM/YYYY" required></div>`;

function buildPage(): void {
  document.body.innerHTML = `<form id="app">
    <label for="cv">Resume/CV *</label><input type="file" id="cv" required>
    <label for="fn">First Name *</label><input id="fn" required>
    <label for="ln">Last Name *</label><input id="ln" required>
    <label for="em">Email *</label><input id="em" type="email" required>
    <label for="ph">Phone *</label><input id="ph" type="tel" required>
    <section id="work"><h3>Work Experience</h3><div id="blocks"></div><button type="button" id="addWork">Add</button></section>
    <section><h3>Education</h3><div id="edu"></div><button type="button" id="addEdu">Add another</button></section>
    <label for="why">Why do you want to join Acme? *</label><textarea id="why" required></textarea>
    <label for="tw">Twitter handle</label><input id="tw">
    <label for="ns">Are you comfortable with night shifts? *</label><select id="ns" required><option value="">Select</option><option>Yes</option><option>No</option></select>
    <label for="gd">Gender</label><select id="gd"><option value="">Select</option><option>Male</option><option>Female</option><option>Decline to self-identify</option></select>
    <label for="pp"><input type="checkbox" id="pp" required> I agree to the privacy policy</label>
    <button type="submit">Submit application</button></form>`;
  let blocks = 0;
  document.getElementById('addWork')!.addEventListener('click', () => {
    blocks += 1;
    document.getElementById('blocks')!.insertAdjacentHTML('beforeend', WORK_BLOCK(blocks));
  });
  document.getElementById('addEdu')!.addEventListener('click', () => {
    document.getElementById('edu')!.insertAdjacentHTML('beforeend', '<label for="sc">School *</label><input id="sc" required><label for="dg">Degree</label><input id="dg">');
  });
}

const value = (id: string) => (document.getElementById(id) as HTMLInputElement).value;

describe('filling a whole company form page', () => {
  beforeEach(() => {
    geminiCalls.length = 0;
    uploads.length = 0;
    p3Reply = { answer: [], confidence: 0, basis: 'not found' };
    p4Reply = (questions) => questions.map((question) => {
      if (question.label.startsWith('Why do you want')) return { key: question.key, answer: ['I build React apps at scale, as at Flipkart.'], confidence: 0.9, basis: 'resume' };
      if (question.label.startsWith('Are you comfortable')) return { key: question.key, answer: ['Yes'], confidence: 0.9, basis: 'preferences' };
      return { key: question.key, answer: ['@guess'], confidence: 0.3, basis: 'guess' };
    });
    buildPage();
  });

  it('uploads the resume, adds work-history and education blocks, and answers every question', async () => {
    const qa: QaItem[] = [];
    const stopped = await fillCompanyPage(readCompanyForm(document, HREF), JOB, settings(), PROFILE, qa, client);

    expect(stopped).toBeNull();
    expect(uploads).toEqual(['Priya_Sharma.pdf']);
    expect([value('fn'), value('ln'), value('em'), value('ph')]).toEqual(['Priya', 'Sharma', 'priya@example.com', '+91 9876543210']);
    // Two jobs on the resume -> two blocks, each filled from its own job.
    expect([value('jt1'), value('co1'), value('fr1')]).toEqual(['Frontend Developer', 'Flipkart', '04/2023']);
    expect([value('jt2'), value('co2'), value('fr2')]).toEqual(['Software Engineer', 'Infosys', '07/2021']);
    expect(document.getElementById('jt3')).toBeNull();
    expect(value('sc')).toBe('VIT University');
    expect(value('dg')).toBe('B.Tech');
    expect(value('why')).toBe('I build React apps at scale, as at Flipkart.');
    expect(value('ns')).toBe('Yes');
    expect(value('gd')).toBe('Decline to self-identify');
    expect((document.getElementById('pp') as HTMLInputElement).checked).toBe(true);
    expect(value('tw')).toBe(''); // optional + unsure -> left empty, never a guess

    // ONE AI call for the page, and diversity / consent / profile questions are not in it.
    expect(geminiCalls.map((call) => call.promptName)).toEqual(['P4-form']);
    const asked = JSON.parse(geminiCalls[0]!.user.split('QUESTIONS:\n')[1]!.split('\n\nReturn JSON')[0]!).map((item: { label: string }) => item.label);
    expect(asked).toEqual(['Why do you want to join Acme?', 'Twitter handle', 'Are you comfortable with night shifts?']);
    expect(qa.find((item) => item.question === 'First Name')?.source).toBe('rules');
    expect(qa.find((item) => item.question.startsWith('Why do you want'))?.source).toBe('gemini');
  });

  it('stops at a required question nobody can answer, after a second full check', async () => {
    p4Reply = (questions) => questions.map((question) => ({ key: question.key, answer: [], confidence: 0, basis: 'not in resume' }));
    const stopped = await fillCompanyPage(readCompanyForm(document, HREF), JOB, settings(), PROFILE, [], client);
    expect(stopped).toMatchObject({ question: 'Why do you want to join Acme?' });
    expect(stopped?.reason).toMatch(/Not found/);
    expect(geminiCalls.map((call) => call.promptName)).toEqual(['P4-form', 'P3-answer', 'P3-answer']);
  });

  it('stops for a required file it does not have, and for a required consent box when ticking is off', async () => {
    const noFile = await fillCompanyPage(readCompanyForm(document, HREF), JOB, settings({ resumeFileData: undefined }), PROFILE, [], client);
    expect(noFile).toMatchObject({ inputType: 'file' });

    buildPage();
    const noConsent = await fillCompanyPage(readCompanyForm(document, HREF), JOB, settings({ externalApply: { ...DEFAULT_SETTINGS.externalApply, autoConsent: false } }), PROFILE, [], client);
    expect(noConsent).toMatchObject({ question: 'I agree to the privacy policy', inputType: 'checkbox' });
  });

  it('"I\'ll answer" mode fills contact details but leaves questions for you', async () => {
    const stopped = await fillCompanyPage(readCompanyForm(document, HREF), JOB, settings({ answerMode: 'manual' }), PROFILE, [], client);
    expect(value('fn')).toBe('Priya');
    expect(geminiCalls).toEqual([]);
    expect(stopped?.reason).toMatch(/Manual mode/);
  });

  it('keeps answers the site already filled in, but corrects a contact detail its resume reader got wrong', async () => {
    (document.getElementById('em') as HTMLInputElement).value = 'Sharma'; // the last name, put in the email box
    (document.getElementById('why') as HTMLTextAreaElement).value = 'Typed by the site from my profile.';
    await fillCompanyPage(readCompanyForm(document, HREF), JOB, settings(), PROFILE, [], client);
    expect(value('em')).toBe('priya@example.com');
    expect(value('why')).toBe('Typed by the site from my profile.');
  });
});
