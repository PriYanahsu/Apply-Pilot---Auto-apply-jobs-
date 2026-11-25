/**
 * FILE: tabs/setup/ExternalApplySection.tsx
 * WHAT: Setup for applying on company websites (after Naukri and LinkedIn): on/off, "any company website" with the
 *       one-time Chrome permission, limits, diversity / consent choices, cover-letter and "about me" texts,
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

export default function ExternalApplySection({ draft, change }: { draft: Settings; change: ChangeSettings }) {
  const external = draft.externalApply;
  const [allowed, setAllowed] = useState<boolean | null>(null);
  const [message, setMessage] = useState({ text: '', kind: 'info' as 'info' | 'error' | 'success' });
  const [filling, setFilling] = useState(false);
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
      <Field label="About me (optional)" hint='Used for "Tell us about yourself". The AI may shorten it; it never adds facts. {company} and {title} are replaced.'>
        <textarea rows={3} value={external.aboutMe} onChange={(event) => set({ aboutMe: event.target.value })} placeholder="Frontend developer with 4 years of React…" />
      </Field>
      <Field label="Cover letter (optional)" hint="Empty = the AI writes a short one from your resume and the job. {company} and {title} are replaced.">
        <textarea rows={4} value={external.coverLetter} onChange={(event) => set({ coverLetter: event.target.value })} placeholder="Dear hiring team at {company}, …" />
      </Field>

      <div className="mt-2 rounded-lg bg-slate-50 px-3 py-2">
        <p className="mb-1.5 text-[11px] text-slate-600"><b>Fill this page:</b> open any job application form in this window, then press the button. ApplyPilot fills what it can and stops - you check it and click Next / Submit yourself.</p>
        <Button size="sm" icon="sparkles" loading={filling} onClick={fillThisPage}>Fill this page</Button>
      </div>
      <Message text={message.text} kind={message.kind} />
    </Section>
  );
}
