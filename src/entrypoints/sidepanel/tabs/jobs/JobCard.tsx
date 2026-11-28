/**
 * FILE: tabs/jobs/JobCard.tsx
 * WHAT: One job as a card: match score, title, company, location, age, status, why, missing skills, actions.
 * CALLED BY: tabs/JobsTab.tsx
 */
import { useState } from 'react';
import { adapterFor } from '../../../../company/adapters';
import { classifyHost } from '../../../../company/hosts';
import { AI_SCORE_WEIGHT, RULE_SCORE_WEIGHT } from '../../../../config';
import { updateJob } from '../../../../db/database';
import type { Job } from '../../../../db/types';
import { Icon } from '../../icons';
import { ScoreBadge, StatusBadge } from '../../ui';
import { fillCurrentTab } from '../setup/ExternalApplySection';

const CAN_APPLY_NOW = ['scored', 'queued', 'failed', 'needs_review'];

function reasonFor(job: Job): { text: string; tone: string } | null {
  if (job.status === 'failed' && job.error) return { text: job.error, tone: 'text-red-600' };
  if (job.status === 'external' && job.error) return { text: job.error, tone: 'text-purple-800' };
  if (job.status === 'needs_review' && job.error) return { text: job.error, tone: 'text-amber-700' };
  if (job.matchReason) return { text: job.matchReason, tone: 'text-slate-600' };
  if (job.filterReason) return { text: job.filterReason, tone: 'text-slate-500' };
  return null;
}

function SkillChips({ label, skills, className }: { label: string; skills?: string[]; className: string }) {
  if (!skills || skills.length === 0) return null;
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-1">
      <span className="text-[10px] text-slate-500">{label}:</span>
      {skills.slice(0, 8).map((skill) => <span key={skill} className={`rounded px-1.5 py-px text-[10px] ${className}`}>{skill}</span>)}
    </div>
  );
}

/** How the match score was made, in plain words. */
function ScoreBreakdown({ job }: { job: Job }) {
  const fit = job.experienceFit;
  const fitText = fit === undefined ? 'not stated by the job' : fit >= 1 ? 'fits' : fit >= 0.5 ? 'slightly outside the range' : 'far outside the range';
  return (
    <details className="mt-1.5 text-[11px] text-slate-500">
      <summary className="cursor-pointer select-none hover:text-slate-800">Why {job.finalScore}?</summary>
      <ul className="mt-1 space-y-0.5 pl-1">
        <li>AI recruiter review: <b className="text-slate-700">{job.aiScore ?? '–'}</b>/100 (role, must-have skills, seniority) · counts {Math.round(AI_SCORE_WEIGHT * 100)}%</li>
        <li>Keyword check: <b className="text-slate-700">{job.ruleScore ?? '–'}</b>/100 (skills, title, experience) · counts {Math.round(RULE_SCORE_WEIGHT * 100)}%</li>
        <li>Your experience vs "{job.experienceText || 'not stated'}": {fitText}</li>
      </ul>
      <p className="mt-1 text-[10px] text-slate-400">Wrong? Fix your target roles and skills in Setup → Resume & profile. New jobs are scored with your changes.</p>
    </details>
  );
}

/** Where this company-site job stands: filled automatically, waiting for permission, or left for you. */
function CompanySiteNote({ job }: { job: Job }) {
  const [message, setMessage] = useState('');
  const route = job.companyUrl ? classifyHost(job.companyUrl) : null;
  const system = job.companyUrl ? adapterFor(job.companyUrl)?.label : undefined;
  const text = !route ? 'The company link is read when the company-site step runs.'
    : route.tier === 'adapter' ? `ApplyPilot fills this ${system} form after Naukri and LinkedIn applications finish.`
      : route.tier === 'generic' ? `ApplyPilot's AI fills this form on ${route.host} after Naukri and LinkedIn applications finish.`
        : 'This link is not an application form. Open it and apply yourself, then click Mark applied.';
  async function fill() {
    setMessage('Filling…');
    try {
      setMessage(await fillCurrentTab(job.jobId));
    } catch (error) {
      setMessage(String(error).replace(/^Error: /, ''));
    }
  }
  return (
    <div className="mt-2 rounded-lg bg-purple-50 px-2.5 py-1.5 text-[11px] text-purple-800">
      <p>{text}</p>
      <p className="mt-1">Applying yourself? Open the form, then <button className="font-semibold underline" onClick={fill}>Fill this page</button> and click Submit on the site.</p>
      {message && <p className="mt-1 text-purple-900">{message}</p>}
    </div>
  );
}

export default function JobCard({ job, onApplyNow }: { job: Job; onApplyNow: () => void }) {
  const reason = reasonFor(job);
  const actionClass = 'inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-100 hover:text-slate-900';
  return (
    <article className="rounded-xl border border-slate-200 bg-white p-3 shadow-xs transition hover:border-slate-300">
      <div className="flex gap-3">
        <ScoreBadge score={job.finalScore} />
        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-2">
            <a href={job.url} target="_blank" rel="noreferrer" className="line-clamp-2 text-[13px] leading-snug font-semibold text-slate-900 hover:text-brand-700">{job.title}</a>
            <StatusBadge status={job.status} />
          </div>
          <p className="mt-0.5 flex items-center gap-1 truncate text-xs text-slate-600"><Icon name="building" className="h-3 w-3 text-slate-400" />{job.company}</p>
          <p className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-slate-500">
            {job.location && <span className="flex items-center gap-1"><Icon name="mapPin" className="h-3 w-3" /><span className="max-w-[150px] truncate">{job.location}</span></span>}
            {job.experienceText && <span className="flex items-center gap-1"><Icon name="briefcase" className="h-3 w-3" />{job.experienceText}</span>}
            {job.postedText && <span className="flex items-center gap-1"><Icon name="clock" className="h-3 w-3" />{job.postedText}</span>}
          </p>
        </div>
      </div>

      {reason && <p className={`mt-2 text-xs leading-snug ${reason.tone}`}>{reason.text}</p>}
      {job.dealBreaker && <p className="mt-1 text-[11px] font-medium text-red-600">Deal-breaker: the job needs something your resume doesn't show, so the score is capped.</p>}
      <SkillChips label="You have" skills={job.matchedSkills} className="bg-emerald-50 text-emerald-800" />
      <SkillChips label="Missing" skills={job.missingSkills} className="bg-amber-50 text-amber-800" />
      {job.finalScore !== undefined && <ScoreBreakdown job={job} />}
      {job.appliedAt && job.status === 'applied' && <p className="mt-1.5 text-[11px] text-emerald-700">Applied {new Date(job.appliedAt).toLocaleString()}</p>}

      {job.status === 'external' && <CompanySiteNote job={job} />}
      {job.confirmation && job.status === 'applied' && <p className="mt-1 text-[11px] text-emerald-700">Company site confirmed: "{job.confirmation.text.slice(0, 100)}"</p>}

      <div className="mt-2 flex flex-wrap gap-0.5 border-t border-slate-100 pt-1.5">
        {job.status === 'external' ? (
          <a href={job.companyUrl || job.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 rounded-md bg-purple-600 px-2 py-1 text-[11px] font-semibold text-white transition hover:bg-purple-100 hover:text-black">
            <Icon name="external" className="h-3 w-3" />Apply on company site
          </a>
        ) : (
          <a href={job.url} target="_blank" rel="noreferrer" className={actionClass}><Icon name="external" className="h-3 w-3" />Open</a>
        )}
        {CAN_APPLY_NOW.includes(job.status) && <button className={`${actionClass} text-brand-700`} onClick={onApplyNow}><Icon name="play" className="h-3 w-3" />Apply now</button>}
        {job.status !== 'filtered_out' && job.status !== 'applied' && (
          <button className={actionClass} onClick={() => updateJob(job.jobId, { status: 'filtered_out', filterReason: 'Skipped by you' })}><Icon name="x" className="h-3 w-3" />Skip</button>
        )}
        {job.status !== 'applied' && (
          <button className={actionClass} title="I applied to this myself" onClick={() => updateJob(job.jobId, { status: 'applied', appliedAt: new Date().toISOString() })}><Icon name="check" className="h-3 w-3" />Mark applied</button>
        )}
      </div>
    </article>
  );
}
