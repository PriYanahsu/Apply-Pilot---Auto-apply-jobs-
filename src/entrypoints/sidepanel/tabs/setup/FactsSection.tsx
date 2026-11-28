/**
 * FILE: tabs/setup/FactsSection.tsx
 * WHAT: The details used for screening questions and company-website forms - read AUTOMATICALLY from your
 *       resume first, then your Naukri profile for the gaps - as editable boxes: type over any value, or fill a
 *       missing one. Only what you type is stored (settings.factOverrides); ✕ returns to the automatic value.
 * CALLED BY: tabs/SetupTab.tsx
 */
import { useLiveQuery } from 'dexie-react-hooks';
import { useState } from 'react';
import { db, getEffectiveFacts, getFactSources, getSettings } from '../../../../db/database';
import type { CandidateProfile, Facts, Settings } from '../../../../db/types';
import { Section, Toggle } from '../../ui';
import type { ChangeSettings } from '../SetupTab';
import { usePlatform } from '../../usePlatform';

type FactKey = keyof Facts;

type Row = { key: FactKey; label: string; kind: 'text' | 'number' | 'yesno' | 'list'; group: string };

const SCREENING = 'Screening questions';
const FORMS = 'Company-website forms';
const DIVERSITY = 'Diversity (used only if you choose to answer them)';

const ROWS: Row[] = [
  { key: 'fullName', label: 'Name', kind: 'text', group: SCREENING },
  { key: 'email', label: 'Email', kind: 'text', group: SCREENING },
  { key: 'phone', label: 'Phone', kind: 'text', group: SCREENING },
  { key: 'currentLocation', label: 'Current location', kind: 'text', group: SCREENING },
  { key: 'preferredLocations', label: 'Preferred locations', kind: 'list', group: SCREENING },
  { key: 'totalExperienceYears', label: 'Total experience (years)', kind: 'number', group: SCREENING },
  { key: 'currentCtcLpa', label: 'Current CTC (LPA)', kind: 'number', group: SCREENING },
  { key: 'expectedCtcLpa', label: 'Expected CTC (LPA)', kind: 'number', group: SCREENING },
  { key: 'noticePeriodDays', label: 'Notice period (days)', kind: 'number', group: SCREENING },
  { key: 'willingToRelocate', label: 'Willing to relocate', kind: 'yesno', group: SCREENING },
  { key: 'dateOfBirth', label: 'Date of birth', kind: 'text', group: SCREENING },
  { key: 'gender', label: 'Gender', kind: 'text', group: SCREENING },
  { key: 'notes', label: 'Other notes', kind: 'text', group: SCREENING },
  { key: 'firstName', label: 'First name', kind: 'text', group: FORMS },
  { key: 'lastName', label: 'Last name', kind: 'text', group: FORMS },
  { key: 'phoneCountryCode', label: 'Phone country code', kind: 'text', group: FORMS },
  { key: 'addressLine1', label: 'Address line 1', kind: 'text', group: FORMS },
  { key: 'addressLine2', label: 'Address line 2', kind: 'text', group: FORMS },
  { key: 'city', label: 'City', kind: 'text', group: FORMS },
  { key: 'state', label: 'State', kind: 'text', group: FORMS },
  { key: 'postalCode', label: 'PIN / postal code', kind: 'text', group: FORMS },
  { key: 'country', label: 'Country', kind: 'text', group: FORMS },
  { key: 'nationality', label: 'Nationality', kind: 'text', group: FORMS },
  { key: 'linkedinUrl', label: 'LinkedIn URL', kind: 'text', group: FORMS },
  { key: 'githubUrl', label: 'GitHub URL', kind: 'text', group: FORMS },
  { key: 'portfolioUrl', label: 'Portfolio / website', kind: 'text', group: FORMS },
  { key: 'workAuthorizedCountries', label: 'Allowed to work in (countries)', kind: 'list', group: FORMS },
  { key: 'needsSponsorship', label: 'Need visa sponsorship', kind: 'yesno', group: FORMS },
  { key: 'currentCompany', label: 'Current company', kind: 'text', group: FORMS },
  { key: 'servingNotice', label: 'Serving notice now', kind: 'yesno', group: FORMS },
  { key: 'lastWorkingDay', label: 'Last working day', kind: 'text', group: FORMS },
  { key: 'languages', label: 'Languages', kind: 'list', group: FORMS },
  { key: 'disability', label: 'Disability', kind: 'text', group: DIVERSITY },
  { key: 'veteranStatus', label: 'Veteran status', kind: 'text', group: DIVERSITY },
  { key: 'ethnicity', label: 'Ethnicity', kind: 'text', group: DIVERSITY },
];
const GROUPS = [SCREENING, FORMS, DIVERSITY];

/** What company-website forms almost always ask. Name / country count when they can be worked out. */
const FORM_ESSENTIALS: { label: string; has: (facts: Facts, profile?: CandidateProfile) => boolean }[] = [
  { label: 'Name', has: (facts) => Boolean(facts.firstName || facts.fullName) },
  { label: 'Email', has: (facts) => Boolean(facts.email) },
  { label: 'Phone', has: (facts) => Boolean(facts.phone) },
  { label: 'City', has: (facts) => Boolean(facts.city || facts.currentLocation) },
  { label: 'PIN / postal code', has: (facts) => Boolean(facts.postalCode) },
  { label: 'LinkedIn URL', has: (facts) => Boolean(facts.linkedinUrl) },
  { label: 'Allowed to work in', has: (facts) => Boolean(facts.workAuthorizedCountries?.length) },
  { label: 'Need visa sponsorship', has: (facts) => facts.needsSponsorship !== undefined },
  { label: 'Current CTC', has: (facts) => facts.currentCtcLpa !== undefined },
  { label: 'Expected CTC', has: (facts) => facts.expectedCtcLpa !== undefined },
  { label: 'Notice period', has: (facts) => facts.noticePeriodDays !== undefined },
  { label: 'Work history (from resume)', has: (_facts, profile) => Boolean(profile?.workHistory?.length) },
  { label: 'Education (from resume)', has: (_facts, profile) => Boolean(profile?.education?.length) },
];

function FormReadiness({ facts, profile }: { facts: Facts; profile?: CandidateProfile }) {
  const missing = FORM_ESSENTIALS.filter((item) => !item.has(facts, profile)).map((item) => item.label);
  const done = FORM_ESSENTIALS.length - missing.length;
  const percent = Math.round((done / FORM_ESSENTIALS.length) * 100);
  return (
    <div className="mb-3 rounded-lg border border-slate-200 px-3 py-2">
      <div className="mb-1 flex items-center justify-between text-[11px] font-medium text-slate-700">
        <span>Ready for company-website forms</span><span>{done}/{FORM_ESSENTIALS.length}</span>
      </div>
      <div className="h-1.5 rounded-full bg-slate-100"><div className={`h-1.5 rounded-full ${percent >= 85 ? 'bg-emerald-500' : 'bg-amber-500'}`} style={{ width: `${percent}%` }} /></div>
      {missing.length > 0 && <p className="mt-1 text-[11px] text-slate-500">Missing: {missing.join(', ')}. Add them under "Correct a detail" so forms don't stop for them.</p>}
    </div>
  );
}

function asText(value: Facts[FactKey]): string {
  if (value === undefined) return '';
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (Array.isArray(value)) return value.join(', ');
  return String(value);
}

/**
 * One editable detail. Shows the value in use (yours, or the one read automatically) and lets you type over it.
 * List boxes keep your raw text while you type (so "India, " keeps its comma) and are split when stored.
 */
function FactInput({ row, value, source, edited, onChange }: { row: Row; value: Facts[FactKey]; source: string; edited: boolean; onChange: (raw: string) => void }) {
  const shown = asText(value);
  const [typing, setTyping] = useState<string | null>(null);
  const input = row.kind === 'yesno' ? (
    <select value={shown} onChange={(event) => onChange(event.target.value)}>
      <option value="">(not set)</option>
      <option value="yes">Yes</option>
      <option value="no">No</option>
    </select>
  ) : (
    <input
      type={row.kind === 'number' ? 'number' : 'text'}
      value={typing ?? shown}
      placeholder={row.kind === 'list' ? 'comma separated' : 'not known yet'}
      onFocus={() => row.kind === 'list' && setTyping(shown)}
      onBlur={() => setTyping(null)}
      onChange={(event) => { if (row.kind === 'list') setTyping(event.target.value); onChange(event.target.value); }}
    />
  );
  return (
    <label className="mb-1 grid grid-cols-[38%_1fr_auto] items-center gap-1.5">
      <span className="text-slate-600">{row.label}</span>
      {input}
      <span className="flex w-12 items-center justify-end gap-1 text-[10px] text-slate-400">
        {source}
        {edited && <button type="button" title="Use the automatic value again" className="text-slate-400 hover:text-red-600" onClick={(event) => { event.preventDefault(); onChange(''); }}>✕</button>}
      </span>
    </label>
  );
}

export default function FactsSection({ draft, change }: { draft: Settings; change: ChangeSettings }) {
  const profile = useLiveQuery(() => db.profile.get('main'));
  const platform = usePlatform();
  const effective = getEffectiveFacts(draft, profile, platform);
  const sources = getFactSources(profile, platform);
  const overrides = draft.factOverrides;

  function setOverride(key: FactKey, raw: string, kind: string) {
    const next: Facts = { ...overrides };
    if (raw === '') delete next[key];
    else if (kind === 'number') (next as Record<string, unknown>)[key] = Number(raw);
    else if (kind === 'yesno') (next as Record<string, unknown>)[key] = raw === 'yes';
    else if (kind === 'list') (next as Record<string, unknown>)[key] = raw.split(',').map((item) => item.trim()).filter(Boolean);
    else (next as Record<string, unknown>)[key] = raw;
    change({ factOverrides: next });
  }

  function sourceOf(key: FactKey): string {
    if (overrides[key] !== undefined) return 'you';
    return sources?.[key] ?? '';
  }

  return (
    <Section step={4} done={Boolean(profile?.autoFacts)} title="Your details" description="Read automatically - used to answer screening questions and company-website forms.">
      <p className="mb-2 text-[11px] text-slate-500">
        Read from your <b>resume first</b>, then your <b>{platform === 'linkedin' ? 'LinkedIn' : 'Naukri'} profile</b>, then the other site's profile for anything still missing. Click "Refresh profile" above to re-read.
        Unknown details are never guessed: such questions go to the Review tab once, and your answer is remembered.
      </p>
      <div className="mb-3 rounded-lg bg-slate-50 px-3 py-2">
        <Toggle
          checked={draft.autoAnswerPreferences}
          onChange={(autoAnswerPreferences) => change({ autoAnswerPreferences })}
          label='Answer "willing to…" questions with Yes'
          description="Relocation, shifts, work from office, travel, immediate joining - so applications don't stop for them."
        />
      </div>
      <FormReadiness facts={effective} profile={profile} />
      <p className="mb-1 text-[11px] text-slate-500">Every box is yours to edit. Values read from your resume / profile are filled in; type over any of them. ✕ goes back to the automatic value. Press <b>Save settings</b> at the bottom.</p>
      {GROUPS.map((group) => (
        <details key={group} open={group !== DIVERSITY} className="mb-1 text-xs">
          <summary className="cursor-pointer py-1 text-[10px] font-semibold tracking-wide text-slate-500 uppercase">{group}</summary>
          {ROWS.filter((row) => row.group === group).map((row) => (
            <FactInput key={row.key} row={row} value={effective[row.key]} source={sourceOf(row.key)} edited={overrides[row.key] !== undefined}
              onChange={(raw) => setOverride(row.key, raw, row.kind)} />
          ))}
        </details>
      ))}
      {(profile?.education?.length ?? 0) > 0 && (
        <p className="mt-2 text-[11px] text-slate-500">Education from your resume: {profile?.education?.map((entry) => [entry.degree, entry.institution, entry.end].filter(Boolean).join(', ')).join(' · ')}</p>
      )}
    </Section>
  );
}
