/**
 * FILE: tabs/setup/ExternalApplySection.tsx
 * WHAT: Setup for applying on company websites (after Naukri and LinkedIn): on/off, "any company website" with the
 *       one-time Chrome permission, limits, diversity / consent choices, cover-letter and "about me" texts
 *       (typed by you, or written by the AI from your resume with "Write with AI" - always editable before Save),
 *       and "Fill this page" for the application open in your current tab.
 * CALLED BY: tabs/SetupTab.tsx
 */
import { useEffect, useState } from 'react';
import { ADAPTERS } from '../../../../company/adapters';
import type { ExternalApplySettings, Settings } from '../../../../db/types';
import { sendToBackground } from '../../../../shared/messages';
import { Button, Field, Message, Section, Toggle } from '../../ui';
import type { ChangeSettings } from '../SetupTab';

const ANY_SITE_ORIGINS = ['https://*/*', 'http://*/*'];

/** "Fill this page" on the tab you are looking at (also used from a job card). */
export async function fillCurrentTab(jobId?: string): Promise<string> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id === undefined) throw new Error('No open tab found.');
  return sendToBackground<string>({ type: 'ASSIST_FILL_TAB', tabId: tab.id, jobId });
}

/** A text box you type in, with a "Write with AI" button that drafts it (the box stays fully editable). */
function TextWithAi(props: {
  label: string; hint: string; rows: number; value: string; placeholder: string; writing: boolean; disabled: boolean;
  onChange: (value: string) => void; onWrite: () => void;
}) {
  return (
    <div className="mb-3">
      <div className="mb-1 flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-slate-700">{props.label} <span className="font-normal text-slate-400">(optional)</span></span>
        <Button size="sm" kind="ghost" icon="sparkles" loading={props.writing} disabled={props.disabled} onClick={props.onWrite}>{props.value.trim() ? 'Rewrite with AI' : 'Write with AI'}</Button>
      </div>
      <textarea rows={props.rows} value={props.value} placeholder={props.placeholder} onChange={(event) => props.onChange(event.target.value)} />
      <span className="mt-1 block text-[11px] leading-snug text-slate-500">{props.hint}</span>
    </div>
  );
}

export default function ExternalApplySection({ draft, change }: { draft: Settings; change: ChangeSettings }) {
  const external = draft.externalApply;
  const [allowed, setAllowed] = useState<boolean | null>(null);
  const [message, setMessage] = useState({ text: '', kind: 'info' as 'info' | 'error' | 'success' });
  const [filling, setFilling] = useState(false);
  const [writing, setWriting] = useState<'aboutMe' | 'coverLetter' | null>(null);
  const set = (changes: Partial<ExternalApplySettings>) => change({ externalApply: { ...external, ...changes } });

  useEffect(() => {
    chrome.permissions.contains({ origins: ANY_SITE_ORIGINS }).then(setAllowed).catch(() => setAllowed(false));
  }, []);

  function allowAnySite() {
    // Must be called straight from the click (Chrome only shows the prompt for a user gesture).
    chrome.permissions.request({ origins: ANY_SITE_ORIGINS }).then((granted) => {
      setAllowed(granted);
      setMessage(granted ? { text: 'Allowed. ApplyPilot can now fill application forms on any company website.', kind: 'success' } : { text: 'Not allowed. Only the known application systems will be filled.', kind: 'error' });
    }).catch((error) => setMessage({ text: String(error), kind: 'error' }));
  }

  /** The AI writes the text INTO the box; you read it, change anything, then press Save settings. */
  async function writeWithAi(kind: 'aboutMe' | 'coverLetter') {
    const current = kind === 'aboutMe' ? external.aboutMe : external.coverLetter;
    if (current.trim() && !confirm('Replace the text in this box with a new AI draft?')) return;
    setWriting(kind);
    setMessage({ text: '', kind: 'info' });
    try {
      const text = await sendToBackground<string>({ type: 'WRITE_PROFILE_TEXT', kind, aboutMe: external.aboutMe });
      set(kind === 'aboutMe' ? { aboutMe: text } : { coverLetter: text });
      setMessage({ text: 'Written from your resume. Read it, edit anything you like, then press Save settings at the bottom.', kind: 'success' });
    } catch (error) {
      setMessage({ text: String(error).replace(/^Error: /, ''), kind: 'error' });
    } finally {
      setWriting(null);
    }
  }

  async function fillThisPage() {
    setFilling(true);
    setMessage({ text: '', kind: 'info' });
    try {
      setMessage({ text: await fillCurrentTab(), kind: 'success' });
    } catch (error) {
      setMessage({ text: String(error).replace(/^Error: /, ''), kind: 'error' });
    } finally {
      setFilling(false);
    }
  }

  return (
    <Section step={5} done={external.enabled} title="Company-site applications" description="Jobs that apply on the company's website are done last, after every Naukri and LinkedIn application.">
      <Toggle checked={external.enabled} onChange={(enabled) => set({ enabled })} label="Apply on company websites"
        description={`Known systems: ${ADAPTERS.slice(0, 12).map((adapter) => adapter.label).join(', ')} and ${ADAPTERS.length - 12} more.`} />
      <Toggle checked={external.anySite} onChange={(anySite) => set({ anySite })} label="Any other company website (AI)"
        description="Career pages that are not a known system are read and filled by the AI form filler." />
      {external.anySite && allowed === false && (
        <div className="my-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          <p className="mb-1.5">Chrome needs your OK once before ApplyPilot can fill forms on other company websites.</p>
          <Button size="sm" kind="primary" icon="shield" onClick={allowAnySite}>Allow company websites</Button>
        </div>
      )}
      {external.anySite && allowed && <p className="mb-2 text-[11px] text-emerald-700">Allowed on company websites.</p>}

      <div className="mt-2 grid grid-cols-2 gap-2">
        <Field label="Company sites per run"><input type="number" min={0} max={50} value={external.maxPerRun} onChange={(event) => set({ maxPerRun: Number(event.target.value) })} /></Field>
        <Field label="Per website per day" hint="e.g. one company's Workday"><input type="number" min={1} max={20} value={external.perHostDaily} onChange={(event) => set({ perHostDaily: Number(event.target.value) })} /></Field>
      </div>
      <Field label="Diversity questions (gender, disability, veteran, ethnicity)">
        <select value={external.eeo} onChange={(event) => set({ eeo: event.target.value as ExternalApplySettings['eeo'] })}>
          <option value="decline">Prefer not to say (recommended)</option>
          <option value="answer">Answer from my details below</option>
        </select>
      </Field>
      <Toggle checked={external.autoConsent} onChange={(autoConsent) => set({ autoConsent })} label='Tick "I agree to the privacy policy" boxes'
        description="Only data-processing / privacy / terms boxes. Legal declarations (background checks, criminal record) always come to you." />
      <TextWithAi label="About me" hint='Used for "Tell us about yourself". Type it, or let the AI write it from your resume - you can edit it either way. {company} and {title} are replaced.'
        rows={4} value={external.aboutMe} onChange={(aboutMe) => set({ aboutMe })} placeholder="e.g. Frontend developer with 4 years of React at …"
        writing={writing === 'aboutMe'} disabled={writing !== null} onWrite={() => writeWithAi('aboutMe')} />
      <TextWithAi label="Cover letter" hint="Used when a form asks for a cover letter. {company} and {title} are filled in for each job. Empty = the AI writes a fresh one for every job from your resume."
        rows={8} value={external.coverLetter} onChange={(coverLetter) => set({ coverLetter })} placeholder="e.g. Dear Hiring Team at {company}, I am applying for the {title} role…"
        writing={writing === 'coverLetter'} disabled={writing !== null} onWrite={() => writeWithAi('coverLetter')} />

      <div className="mt-2 rounded-lg bg-slate-50 px-3 py-2">
        <p className="mb-1.5 text-[11px] text-slate-600"><b>Fill this page:</b> open any job application form in this window, then press the button. ApplyPilot fills what it can and stops - you check it and click Next / Submit yourself.</p>
        <Button size="sm" icon="sparkles" loading={filling} onClick={fillThisPage}>Fill this page</Button>
      </div>
      <Message text={message.text} kind={message.kind} />
    </Section>
  );
}
