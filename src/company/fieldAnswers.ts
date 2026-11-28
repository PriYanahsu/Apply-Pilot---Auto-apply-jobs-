/**
 * FILE: company/fieldAnswers.ts
 * WHAT: Answers company-form questions straight from your profile, without Gemini: name parts, contact,
 *       address, links, work authorization, "how did you hear about us", previous employer, diversity
 *       questions ("prefer not to say" unless you chose otherwise), each work-history / education block,
 *       and dates in the format the form asks for. Returns null when it is not sure (the AI or you answer it).
 * CALLED BY: steps/company/fillCompanyPage.ts
 * IF IT BREAKS: a field answered wrongly -> its pattern in IDENTITIES below; add a test in tests/companyEngine.test.ts.
 */
import type { CandidateProfile, EducationEntry, Facts, Job, Settings, WorkEntry } from '../db/types';
import { answerFromRules, bestOptionMatch } from '../matching/answerRules';
import type { CompanyField } from '../shared/messages';

export type FieldIdentity =
  | 'firstName' | 'middleName' | 'lastName' | 'preferredName' | 'fullName' | 'email' | 'phone' | 'phoneCountryCode' | 'phoneType'
  | 'addressLine1' | 'addressLine2' | 'city' | 'state' | 'postalCode' | 'country' | 'currentLocation' | 'nationality'
  | 'linkedin' | 'github' | 'portfolio' | 'currentCompany' | 'currentTitle' | 'totalExperience' | 'currentCtc' | 'expectedCtc'
  | 'salaryCurrency' | 'noticePeriod' | 'startDate' | 'heardAbout' | 'referrerName' | 'workAuthorized' | 'sponsorship' | 'relocate'
  | 'previouslyEmployed' | 'gender' | 'pronouns' | 'disability' | 'veteran' | 'ethnicity' | 'sexualOrientation' | 'dateOfBirth'
  | 'coverLetter' | 'aboutMe' | 'languages' | 'consent'
  | 'exp.title' | 'exp.company' | 'exp.location' | 'exp.start' | 'exp.end' | 'exp.current' | 'exp.description'
  | 'edu.school' | 'edu.degree' | 'edu.field' | 'edu.grade' | 'edu.start' | 'edu.end';

/** Contact facts are not "screening": they are filled even in "I'll answer" mode. */
export const CONTACT_IDENTITIES = new Set<FieldIdentity>([
  'firstName', 'middleName', 'lastName', 'fullName', 'preferredName', 'email', 'phone', 'phoneCountryCode', 'phoneType',
  'addressLine1', 'addressLine2', 'city', 'state', 'postalCode', 'country', 'currentLocation', 'linkedin', 'github', 'portfolio', 'consent',
]);

const EEO_IDENTITIES = new Set<FieldIdentity>(['gender', 'pronouns', 'disability', 'veteran', 'ethnicity', 'sexualOrientation']);

const EXPERIENCE_SECTION = /experience|employment|work history|employer|career history/;
const EDUCATION_SECTION = /education|degree|qualification|academic|school|universit|college/;

const EXPERIENCE_FIELDS: [RegExp, FieldIdentity][] = [
  [/currently work|current(ly)? (job|role|employer|position)|i work here|still work|present/, 'exp.current'],
  [/job ?title|^title$|position|designation|^role$/, 'exp.title'],
  [/company|employer|organi[sz]ation/, 'exp.company'],
  [/location|city/, 'exp.location'],
  [/^from\b|start|from date|joining/, 'exp.start'],
  [/^to\b|end|to date|until|leaving|relieving/, 'exp.end'],
  [/description|responsibilit|summary|duties|achievements|role ?description/, 'exp.description'],
];

const EDUCATION_FIELDS: [RegExp, FieldIdentity][] = [
  [/school|university|institut|college/, 'edu.school'],
  [/field of study|major|discipline|speciali[sz]ation|branch|stream/, 'edu.field'],
  [/degree|qualification|course/, 'edu.degree'],
  [/gpa|grade|cgpa|percentage|marks|score|division/, 'edu.grade'],
  [/^from\b|start/, 'edu.start'],
  [/^to\b|end|graduat|passing|completion|year of/, 'edu.end'],
];

// Order matters: the first match wins. Patterns run on the label first, then on the HTML hints.
const IDENTITIES: [RegExp, FieldIdentity][] = [
  // Whole questions first: "authorized to work in the country..." must not become "Country".
  [/sponsor/, 'sponsorship'],
  [/(legally )?(authori[sz]ed|eligible|permitted|entitled|right) to work|work authori[sz]ation|work permit|work visa/, 'workAuthorized'],
  [/relocat/, 'relocate'],
  [/(previously|ever|formerly) (been )?(employed|worked)|have you (ever )?worked (for|at|with) (us|this company)|former employee|worked (here|for us) before|previous(ly)? worked|previousworker|ex-employee/, 'previouslyEmployed'],
  [/how did you (hear|find|learn|come to know)|how you (heard|found|learned)|hear(d)? about (us|this)|where did you (hear|find|see|learn)|^source$|source of (application|hire)|sourcedropdown|^source\b/, 'heardAbout'],
  [/country (phone )?code|phone country|dial(l)?ing code|countryphonecode|phone-code|isd code/, 'phoneCountryCode'],
  [/phone (device )?type|phone-device-type|type of phone/, 'phoneType'],
  [/middle name|middlename|middle_name/, 'middleName'],
  [/first name|given name|firstname|first_name|\bfname\b|given-name|legalname.*first/, 'firstName'],
  [/last name|surname|family name|lastname|last_name|\blname\b|family-name|legalname.*last/, 'lastName'],
  [/preferred (first )?name|nick ?name/, 'preferredName'],
  [/full name|^name$|^your name|legal name|candidate name|applicant name|^name\b/, 'fullName'],
  [/e-?mail/, 'email'],
  [/phone|mobile|contact (no|number)|telephone|\bcell\b|whatsapp/, 'phone'],
  [/address line 2|address2|addressline2|address-line2|apartment|suite/, 'addressLine2'],
  [/address line 1|address1|addressline1|address-line1|street|^address$|residential address|current address/, 'addressLine1'],
  [/postal|zip|pin ?code|pincode|postcode/, 'postalCode'],
  [/nationality|citizenship/, 'nationality'],
  [/current location|where are you (currently )?(located|based)|city of residence|^location$|preferred location/, 'currentLocation'],
  [/\bcity\b|\btown\b|address-level2/, 'city'],
  [/\bstate\b|province|address-level1|^region$/, 'state'],
  [/currency/, 'salaryCurrency'],
  [/country|countryregion/, 'country'],
  [/linked ?in/, 'linkedin'],
  [/github/, 'github'],
  [/portfolio|personal (web)?site|^website|website url|blog|personal url/, 'portfolio'],
  [/current (company|employer|organi[sz]ation)|present (company|employer)|current company name/, 'currentCompany'],
  [/current (job )?(title|designation|role|position)/, 'currentTitle'],
  [/total (years of )?(work )?experience|overall experience|years of (professional |relevant |work |total )?experience|how many years of experience/, 'totalExperience'],
  [/current (ctc|salary|compensation|package|annual|fixed)/, 'currentCtc'],
  [/expected (ctc|salary|compensation|package)|salary expectation|desired (salary|compensation|pay)|compensation expectation|expected annual/, 'expectedCtc'],
  [/notice period|how soon can you join|joining time|days to join/, 'noticePeriod'],
  [/start date|available (from|to start)|earliest (start|joining)|when can you (start|join)|availability date|date of joining/, 'startDate'],
  [/referr(er|al)('s)? name|name of (the )?referr|who referred|employee id of referr/, 'referrerName'],
  [/pronoun/, 'pronouns'],
  [/sexual orientation|lgbt/, 'sexualOrientation'],
  [/\bgender\b|\bsex\b/, 'gender'],
  [/disabilit/, 'disability'],
  [/veteran|military|armed forces|protected veteran/, 'veteran'],
  [/ethnic|\brace\b|racial|hispanic|latino/, 'ethnicity'],
  [/date of birth|\bdob\b|birth ?date|date-of-birth/, 'dateOfBirth'],
  [/cover ?letter|covering letter|motivation letter|letter of motivation/, 'coverLetter'],
  [/tell us (a little )?about yourself|about yourself|introduce yourself|^summary$|professional summary|brief introduction/, 'aboutMe'],
  [/languages? (known|spoken|you speak|proficiency)|which languages|^languages?$/, 'languages'],
];

// Short "noun" fields (name, city, country...) only match short labels, never a sentence that mentions the word.
const NOUN_IDENTITIES = new Set<FieldIdentity>([
  'firstName', 'middleName', 'lastName', 'preferredName', 'fullName', 'email', 'phone', 'phoneCountryCode', 'phoneType', 'addressLine1', 'addressLine2',
  'city', 'state', 'postalCode', 'country', 'currentLocation', 'nationality', 'linkedin', 'github', 'portfolio', 'currentCompany', 'currentTitle',
]);
const NOT_A_PROFILE_FIELD = /pronounc|phonetic|emergency contact|reference|referee|manager('s)? (name|email|phone)|supervisor/;

// The control itself says what it holds (type="email", autocomplete="family-name", name="email"): that beats a
// label, which on some sites belongs to the field next to it ("Last name" read for the email box).
const DECLARED_TOKENS: Record<string, FieldIdentity> = {
  'given-name': 'firstName', 'additional-name': 'middleName', 'family-name': 'lastName', email: 'email', 'e-mail': 'email',
  tel: 'phone', 'tel-national': 'phone', 'postal-code': 'postalCode', 'address-line1': 'addressLine1', 'address-line2': 'addressLine2',
  'address-level2': 'city', 'address-level1': 'state', 'country-name': 'country',
};

function declaredIdentity(field: Pick<CompanyField, 'hints' | 'kind'>): FieldIdentity | null {
  if (field.kind === 'email') return 'email';
  if (field.kind === 'tel') return 'phone';
  for (const token of field.hints.toLowerCase().split(/\s+/)) {
    const identity = DECLARED_TOKENS[token];
    if (identity) return identity;
  }
  return null;
}

function looksLikeSentence(label: string): boolean {
  return /\?\s*$/.test(label) || label.length > 70;
}

// Government IDs, bank details and passwords are never stored and never filled (EXTERNAL_APPLY_PLAN 5.13).
// "Pan India" (all over India) is not a PAN number.
const SENSITIVE_ID = /aadhaa?r|\bpan\b(?!\s*-?\s*india)|permanent account number|passport\s*(number|no\b|#)|\bbank\b|\bifsc\b|account (number|no\b)|social security|\bssn\b|national (id|insurance)|\bpassword\b/i;

export function isSensitiveIdField(field: Pick<CompanyField, 'label' | 'hints'>): boolean {
  return SENSITIVE_ID.test(field.label) || SENSITIVE_ID.test(field.hints.replace(/[-_]/g, ' '));
}

/** What a field asks for, from its label (first) and its HTML hints; inside a work-history / education block too. */
export function identifyField(field: Pick<CompanyField, 'label' | 'hints' | 'section' | 'kind'>): FieldIdentity | null {
  if (field.kind === 'consent') return 'consent';
  const label = field.label.toLowerCase();
  const section = field.section.toLowerCase();
  // Greenhouse puts a "Country" picker inside the "Phone" group: that is the dialling code.
  if (/^country( code)?$/.test(label) && /phone|mobile/.test(section)) return 'phoneCountryCode';
  const hints = field.hints.toLowerCase();
  const inBlock = (pattern: RegExp) => pattern.test(section) || pattern.test(hints.replace(/[-_]/g, ' '));
  if (inBlock(EDUCATION_SECTION) && !/years? of|total/.test(label)) {
    for (const [pattern, identity] of EDUCATION_FIELDS) if (pattern.test(label)) return identity;
  }
  if (inBlock(EXPERIENCE_SECTION) && !/years? of|total|how many/.test(label)) {
    for (const [pattern, identity] of EXPERIENCE_FIELDS) if (pattern.test(label)) return identity;
  }
  if (NOT_A_PROFILE_FIELD.test(label)) return null;
  const declared = declaredIdentity(field);
  if (declared) return declared;
  const sentence = looksLikeSentence(label);
  for (const text of [label, hints]) {
    if (!text) continue;
    for (const [pattern, identity] of IDENTITIES) {
      if (text === label && sentence && NOUN_IDENTITIES.has(identity)) continue;
      if (pattern.test(text)) return identity;
    }
  }
  if (field.kind === 'email') return 'email';
  if (field.kind === 'tel') return 'phone';
  return null;
}

export interface FieldContext {
  facts: Facts;
  profile: CandidateProfile;
  settings: Pick<Settings, 'externalApply' | 'autoAnswerPreferences'>;
  job: Pick<Job, 'title' | 'company' | 'platform' | 'location'>;
  pageIdentities: Set<FieldIdentity>;
  blockIndex: number;        // which work-history / education block this field is in (0 = first)
  today?: Date;
}

// ---------- small helpers ----------

function nameParts(facts: Facts): { first?: string; middle?: string; last?: string } {
  const words = (facts.fullName ?? '').trim().split(/\s+/).filter(Boolean);
  return {
    first: facts.firstName ?? words[0],
    middle: facts.middleName ?? (words.length > 2 ? words.slice(1, -1).join(' ') : undefined),
    last: facts.lastName ?? (words.length > 1 ? words[words.length - 1] : undefined),
  };
}

/** "+91 98765 43210" -> { code: '+91', national: '9876543210' }. A bare 10-digit number is taken as Indian. */
export function splitPhone(facts: Facts): { code?: string; national?: string; full?: string } {
  const raw = (facts.phone ?? '').trim();
  const digits = raw.replace(/\D/g, '');
  if (!digits) return {};
  const explicit = facts.phoneCountryCode?.replace(/[^\d+]/g, '');
  let code = explicit ? (explicit.startsWith('+') ? explicit : `+${explicit}`) : undefined;
  let national = digits;
  if (raw.startsWith('+') && digits.length > 10) {
    code ??= `+${digits.slice(0, digits.length - 10)}`;
    national = digits.slice(-10);
  } else if (digits.length === 12 && digits.startsWith('91')) {
    code ??= '+91';
    national = digits.slice(2);
  } else if (digits.length === 11 && digits.startsWith('0')) {
    national = digits.slice(1);
  }
  if (!code && national.length === 10 && /^[6-9]/.test(national)) code = '+91';
  return { code, national, full: code ? `${code} ${national}` : national };
}

const COUNTRY_BY_CODE: Record<string, string> = { '+91': 'India', '+1': 'United States', '+44': 'United Kingdom', '+971': 'United Arab Emirates', '+65': 'Singapore', '+61': 'Australia', '+49': 'Germany' };

function countryOf(facts: Facts): string | undefined {
  if (facts.country) return facts.country;
  const code = splitPhone(facts).code;
  return code ? COUNTRY_BY_CODE[code] : undefined;
}

function currentJob(profile: CandidateProfile): WorkEntry | undefined {
  const history = profile.workHistory ?? [];
  return history.find((entry) => entry.end === 'present') ?? history[0];
}

/** "Acme Technologies Pvt. Ltd." -> "acme". Used to spot a company you worked for before. */
export function normalizeCompany(name: string): string {
  return name.toLowerCase().replace(/\(.*?\)/g, ' ')
    .replace(/\b(private|pvt|limited|ltd|llp|inc|corp(oration)?|co|company|technologies|technology|tech|solutions|services|software|systems|india|global|group|labs?|the)\b\.?/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ').trim();
}

const DECLINE_OPTION = /decline|prefer not|rather not|do not wish|don.?t wish|not (to )?(say|disclose|answer|specify|identify)|i don.?t want|choose not|no answer|undisclosed/i;

export function declineOption(options: string[]): string | null {
  return options.find((option) => DECLINE_OPTION.test(option)) ?? null;
}

/** For dropdowns / radios the value must be one of the options; free text keeps the value. */
function fit(field: CompanyField, value: string | undefined | null): string[] | null {
  if (value === undefined || value === null || value === '') return null;
  if (field.options.length === 0) return field.kind === 'custom_select' ? [value] : [value];
  const match = bestOptionMatch(value, field.options);
  return match ? [match] : null;
}

function fitContaining(field: CompanyField, ...needles: string[]): string[] | null {
  for (const needle of needles) {
    const lower = needle.toLowerCase();
    const found = field.options.find((option) => option.toLowerCase().includes(lower));
    if (found) return [found];
  }
  return null;
}

function yesNo(field: CompanyField, yes: boolean | undefined): string[] | null {
  if (yes === undefined) return null;
  return fit(field, yes ? 'Yes' : 'No');
}

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** 'YYYY-MM' / 'YYYY-MM-DD' / 'YYYY' / '12 Mar 2001' -> { year, month, day } (month and day 1-based). */
export function parseDateParts(value: string | undefined): { year: number; month: number; day: number } | null {
  if (!value || value === 'present') return null;
  const iso = value.match(/^(\d{4})(?:-(\d{1,2}))?(?:-(\d{1,2}))?$/);
  if (iso) return { year: Number(iso[1]), month: Number(iso[2] ?? 1), day: Number(iso[3] ?? 1) };
  const dmy = value.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/);
  if (dmy) return { year: Number(dmy[3]), month: Number(dmy[2]), day: Number(dmy[1]) };
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  return { year: parsed.getFullYear(), month: parsed.getMonth() + 1, day: parsed.getDate() };
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

/** Writes a date the way this field wants it (native date input, month input, placeholder, Month / Year boxes). */
export function formatDateFor(field: Pick<CompanyField, 'kind' | 'placeholder' | 'label' | 'options'>, value: string | undefined): string | null {
  const parts = parseDateParts(value);
  if (!parts) return null;
  const { year, month, day } = parts;
  const placeholder = field.placeholder.toLowerCase();
  const label = field.label.toLowerCase();
  if (field.kind === 'date') return `${year}-${pad(month)}-${pad(day)}`;
  if (field.kind === 'month') return `${year}-${pad(month)}`;
  if (/^year$|\byyyy\b$/.test(label) || placeholder === 'yyyy') return String(year);
  if (/^month$/.test(label) || placeholder === 'mm') {
    return field.options.length > 0 ? (bestOptionMatch(MONTH_NAMES[month - 1] ?? '', field.options) ?? pad(month)) : pad(month);
  }
  if (/dd.mm.yyyy/.test(placeholder)) return `${pad(day)}/${pad(month)}/${year}`;
  if (/mm.dd.yyyy/.test(placeholder)) return `${pad(month)}/${pad(day)}/${year}`;
  if (/yyyy.mm.dd/.test(placeholder)) return `${year}-${pad(month)}-${pad(day)}`;
  if (/mm.yyyy|mm.yy/.test(placeholder)) return `${pad(month)}/${year}`;
  return `${pad(month)}/${year}`;
}

function addDays(today: Date, days: number): string {
  const date = new Date(today.getTime() + days * 24 * 60 * 60 * 1000);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

const COUNTRY_WORDS: [RegExp, string][] = [
  [/united states|\bu\.?s\.?a?\b|america/, 'United States'], [/united kingdom|\bu\.?k\.?\b|britain|england/, 'United Kingdom'],
  [/canada/, 'Canada'], [/india/, 'India'], [/germany/, 'Germany'], [/singapore/, 'Singapore'], [/australia/, 'Australia'],
  [/\buae\b|emirates|dubai/, 'United Arab Emirates'], [/ireland/, 'Ireland'], [/netherlands/, 'Netherlands'], [/japan/, 'Japan'],
];

function countryInQuestion(question: string): string | undefined {
  const lower = question.toLowerCase();
  return COUNTRY_WORDS.find(([pattern]) => pattern.test(lower))?.[1];
}

function authorizedFor(facts: Facts, question: string): boolean | undefined {
  const countries = facts.workAuthorizedCountries;
  if (!countries || countries.length === 0) return undefined;
  const asked = countryInQuestion(question);
  if (!asked) return true; // "Are you legally authorized to work?" for a job in a country you listed
  return countries.some((country) => country.toLowerCase() === asked.toLowerCase());
}

function platformName(job: FieldContext['job']): string {
  return job.platform === 'linkedin' ? 'LinkedIn' : 'Naukri';
}

export function fillTemplate(template: string, job: FieldContext['job']): string {
  return template.replace(/\{company\}/gi, job.company).replace(/\{title\}/gi, job.title).trim();
}

function experienceEntry(ctx: FieldContext): WorkEntry | undefined {
  return (ctx.profile.workHistory ?? [])[ctx.blockIndex];
}

function educationEntry(ctx: FieldContext): EducationEntry | undefined {
  return (ctx.profile.education ?? [])[ctx.blockIndex];
}

function eeoAnswer(field: CompanyField, identity: FieldIdentity, ctx: FieldContext): string[] | null {
  const own: Partial<Record<FieldIdentity, string | undefined>> = {
    gender: ctx.facts.gender, disability: ctx.facts.disability, veteran: ctx.facts.veteranStatus, ethnicity: ctx.facts.ethnicity,
  };
  const decline = declineOption(field.options);
  if (ctx.settings.externalApply.eeo === 'answer') {
    const mine = fit(field, own[identity]);
    if (mine) return mine;
  }
  if (decline) return [decline];
  // Many Indian forms ask gender with only Male / Female: your own answer is the only honest choice.
  if (identity === 'gender') return fit(field, ctx.facts.gender);
  if (field.options.length === 0 && field.required) return ['Prefer not to say'];
  return null;
}

/** Answers that come from the existing screening rules (CTC in LPA, notice days, relocation, experience years). */
function fromScreeningRules(field: CompanyField, ctx: FieldContext): string[] | null {
  const answer = answerFromRules(field.label, field.options, ctx.facts, ctx.profile, ctx.settings.autoAnswerPreferences);
  return answer ? [answer] : null;
}

/** The answer for one field from your profile, or null when it is not certain. */
export function ruleAnswerForField(field: CompanyField, ctx: FieldContext): string[] | null {
  const identity = identifyField(field);
  if (!identity) return null;
  const { facts, profile, job } = ctx;
  const names = nameParts(facts);
  const phone = splitPhone(facts);
  switch (identity) {
    case 'firstName': return fit(field, names.first);
    case 'middleName': return fit(field, names.middle);
    case 'lastName': return fit(field, names.last);
    case 'preferredName': return fit(field, names.first);
    case 'fullName': return fit(field, facts.fullName);
    case 'email': return fit(field, facts.email);
    case 'phone': {
      // A separate country-code box on the page: the number box gets only the national number.
      const separateCode = ctx.pageIdentities.has('phoneCountryCode');
      return fit(field, separateCode || field.kind === 'number' ? phone.national : facts.phone?.trim().startsWith('+') ? facts.phone.trim() : phone.full);
    }
    case 'phoneCountryCode': {
      if (!phone.code) return null;
      // A dropdown / searchable box lists countries ("India (+91)"): the country name finds it, "+91" often does not.
      if (field.options.length === 0) return field.kind === 'custom_select' || field.kind === 'typeahead' ? [countryOf(facts) ?? phone.code] : [phone.code];
      const country = countryOf(facts);
      return fitContaining(field, `(${phone.code})`, phone.code, ...(country ? [country] : []));
    }
    case 'phoneType': return field.options.length > 0 ? fit(field, 'Mobile') ?? fitContaining(field, 'mobile', 'cell') : ['Mobile'];
    case 'addressLine1': return fit(field, facts.addressLine1);
    case 'addressLine2': return fit(field, facts.addressLine2);
    case 'city': return fit(field, facts.city ?? facts.currentLocation?.split(',')[0]?.trim());
    case 'state': return fit(field, facts.state);
    case 'postalCode': return fit(field, facts.postalCode);
    case 'country': {
      const country = countryOf(facts);
      return fit(field, country) ?? (country ? fitContaining(field, country) : null);
    }
    case 'nationality': return fit(field, facts.nationality) ?? (facts.nationality ? fitContaining(field, facts.nationality) : null);
    case 'currentLocation': return fit(field, facts.currentLocation);
    case 'linkedin': return fit(field, facts.linkedinUrl);
    case 'github': return fit(field, facts.githubUrl);
    case 'portfolio': return fit(field, facts.portfolioUrl);
    case 'currentCompany': return fit(field, facts.currentCompany ?? currentJob(profile)?.company);
    case 'currentTitle': return fit(field, profile.currentTitle || currentJob(profile)?.title);
    case 'totalExperience':
    case 'currentCtc':
    case 'expectedCtc':
    case 'noticePeriod':
    case 'relocate':
      return fromScreeningRules(field, ctx);
    case 'salaryCurrency': {
      const country = countryOf(facts);
      if (country !== 'India') return null;
      return fit(field, 'INR') ?? fitContaining(field, 'inr', 'rupee');
    }
    case 'startDate': {
      if (facts.noticePeriodDays === undefined) return null;
      const iso = addDays(ctx.today ?? new Date(), facts.noticePeriodDays);
      if (field.options.length > 0) return null; // "Immediately / 15 days / 1 month" options: the AI matches them
      return [formatDateFor(field, iso) ?? iso];
    }
    case 'heardAbout': {
      const site = platformName(job);
      if (field.options.length === 0) return field.kind === 'custom_select' ? [site] : [site === 'Naukri' ? 'Naukri.com' : site];
      return fit(field, site) ?? fitContaining(field, site, 'job board', 'job portal', 'job site', 'online job', 'website', 'internet', 'other');
    }
    case 'referrerName': return null;
    case 'workAuthorized': return yesNo(field, authorizedFor(facts, `${field.label} ${field.section}`));
    case 'sponsorship': {
      const authorized = authorizedFor(facts, `${field.label} ${field.section}`);
      if (authorized === false) return yesNo(field, true);
      return yesNo(field, facts.needsSponsorship);
    }
    case 'previouslyEmployed': {
      const target = normalizeCompany(job.company);
      if (!target || !profile.workHistory) return null;
      const worked = profile.workHistory.some((entry) => normalizeCompany(entry.company) === target);
      return yesNo(field, worked);
    }
    case 'gender':
    case 'pronouns':
    case 'disability':
    case 'veteran':
    case 'ethnicity':
    case 'sexualOrientation':
      return eeoAnswer(field, identity, ctx);
    case 'dateOfBirth': {
      if (!facts.dateOfBirth) return null;
      return field.options.length > 0 ? null : [formatDateFor(field, facts.dateOfBirth) ?? facts.dateOfBirth];
    }
    case 'coverLetter': return ctx.settings.externalApply.coverLetter.trim() ? [fillTemplate(ctx.settings.externalApply.coverLetter, job)] : null;
    case 'aboutMe': return ctx.settings.externalApply.aboutMe.trim() ? [fillTemplate(ctx.settings.externalApply.aboutMe, job)] : null;
    case 'languages': {
      const languages = facts.languages ?? [];
      if (languages.length === 0) return null;
      if (field.options.length === 0) return [languages.join(', ')];
      const matched = languages.map((language) => bestOptionMatch(language, field.options)).filter((option): option is string => Boolean(option));
      return matched.length > 0 ? (field.kind === 'checkbox' ? matched : [matched[0] as string]) : null;
    }
    case 'consent': return ctx.settings.externalApply.autoConsent ? ['yes'] : null;
    case 'exp.title': return fit(field, experienceEntry(ctx)?.title);
    case 'exp.company': return fit(field, experienceEntry(ctx)?.company);
    case 'exp.location': return fit(field, experienceEntry(ctx)?.location);
    case 'exp.start': return wrapDate(field, experienceEntry(ctx)?.start);
    case 'exp.end': {
      const entry = experienceEntry(ctx);
      if (!entry || entry.end === 'present') return null;
      return wrapDate(field, entry.end);
    }
    case 'exp.current': {
      const entry = experienceEntry(ctx);
      if (!entry) return null;
      if (field.kind === 'checkbox') return entry.end === 'present' ? [field.options[0] ?? 'yes'] : null;
      return yesNo(field, entry.end === 'present');
    }
    case 'exp.description': {
      const entry = experienceEntry(ctx);
      if (!entry) return null;
      return fit(field, entry.description ?? (entry.skills.length > 0 ? `Worked with ${entry.skills.slice(0, 8).join(', ')}.` : undefined));
    }
    case 'edu.school': return fit(field, educationEntry(ctx)?.institution);
    case 'edu.degree': return fit(field, educationEntry(ctx)?.degree);
    case 'edu.field': return fit(field, educationEntry(ctx)?.field);
    case 'edu.grade': return fit(field, educationEntry(ctx)?.grade);
    case 'edu.start': return wrapDate(field, educationEntry(ctx)?.start);
    case 'edu.end': return wrapDate(field, educationEntry(ctx)?.end);
  }
}

function wrapDate(field: CompanyField, value: string | undefined): string[] | null {
  const formatted = formatDateFor(field, value);
  if (!formatted) return null;
  return field.options.length > 0 ? fit(field, formatted) : [formatted];
}

/** Diversity questions are never sent to the AI: they come from your Setup choice only. */
export function isEeoField(field: CompanyField): boolean {
  const identity = identifyField(field);
  return identity !== null && EEO_IDENTITIES.has(identity);
}

/**
 * Which work-history / education block each field sits in: "Work Experience 2" -> 1; otherwise the n-th
 * "Job title" on the page belongs to the n-th job (sites repeat the same labels in every block).
 */
export function blockIndexes(fields: CompanyField[]): number[] {
  const seen = new Map<FieldIdentity, number>();
  return fields.map((field) => {
    const identity = identifyField(field);
    if (!identity || !(identity.startsWith('exp.') || identity.startsWith('edu.'))) return 0;
    const occurrence = seen.get(identity) ?? 0;
    seen.set(identity, occurrence + 1);
    const numbered = field.section.match(/(\d+)\s*$/);
    return numbered ? Math.max(0, Number(numbered[1]) - 1) : occurrence;
  });
}
