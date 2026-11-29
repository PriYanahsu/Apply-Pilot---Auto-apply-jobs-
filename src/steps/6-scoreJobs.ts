/**
 * FILE: steps/6-scoreJobs.ts
 * WHAT: Gives each enriched job a match score (0-100):
 *       ruleScore (skill overlap + title + experience fit, no AI) and aiScore (Gemini P2, up to 8 jobs per call),
 *       finalScore = round(0.35*rule + 0.65*ai), capped at 40 when Gemini flags a deal-breaker.
 * CALLED BY: orchestrator/runPipeline.ts (step SCORING)
 * READS: db.jobs (status 'enriched'), db.profile
 * WRITES: ruleScore / aiScore / finalScore / matchReason / matched + missing skills / experienceFit, status -> 'scored'
 * IF IT BREAKS: Debug > AI calls (turn on debug mode) shows exactly what Gemini saw and said.
 */
import { askGemini } from '../ai/gemini';
import { jobScorerPrompt, type JobScore } from '../ai/prompts';
import {
  AI_SCORE_WEIGHT, DEAL_BREAKER_MAX_SCORE, GEMINI_SCORE_BATCH_SIZE, RULE_SCORE_WEIGHT,
} from '../config';
import { db, getEffectiveFacts, getProfile, getSettings, jobPlatform, updateJob } from '../db/database';
import type { CandidateProfile, Job, Settings } from '../db/types';
import { computeFinalScore, computeRuleScore, experienceFit, jobSkillsFor, matchedSkills } from '../matching/ruleScore';
import { normalizeSkill, normalizeSkillSet } from '../matching/skillSynonyms';
import { handleJobError, isRunLevelError } from '../orchestrator/jobFailures';
import { bumpCounter, checkpoint } from '../orchestrator/runState';
import { makeError } from '../shared/errors';
import { log } from '../shared/log';

export async function scoreJobs(runId: number): Promise<void> {
  const profile = await getProfile();
  if (!profile) throw makeError('SETUP_MISSING', 'No profile yet. Click "Refresh profile" in the Setup tab.');
  const settings = await getSettings();
  const jobs = await db.jobs.where('status').equals('enriched').toArray();
  await log('6-score', `Scoring ${jobs.length} jobs in batches of ${GEMINI_SCORE_BATCH_SIZE}`);

  for (let start = 0; start < jobs.length; start += GEMINI_SCORE_BATCH_SIZE) {
    await checkpoint(runId);
    const batch = jobs.slice(start, start + GEMINI_SCORE_BATCH_SIZE);
    try {
      const aiScores = await askGemini(jobScorerPrompt(profile, batch));
      // Gemini sometimes leaves a job out of a batch: ask once more for just those before failing them.
      const skipped = batch.filter((job) => !aiScores.some((score) => score.jobId === job.jobId));
      if (skipped.length > 0) {
        await log('6-score', `Gemini skipped ${skipped.length} job(s) in this batch - asking again for those`);
        aiScores.push(...await askGemini(jobScorerPrompt(profile, skipped)).catch((error: unknown) => {
          if (isRunLevelError(error)) throw error; // quota / no key: pause the run as usual
          return [];
        }));
      }
      for (const job of batch) await saveScore(runId, job, profile, settings, aiScores.find((score) => score.jobId === job.jobId));
    } catch (error) {
      // A bad batch (e.g. invalid JSON twice) fails only those jobs; quota errors re-throw and pause the run.
      for (const job of batch) await handleJobError(runId, job.jobId, '6-score', error);
    }
  }
}

/**
 * The AI sometimes calls a skill "missing" that you have under another spelling, or that your resume names.
 * Those are dropped, so "Missing" on the job card is only what you really lack.
 */
export function reallyMissing(missing: string[], profile: CandidateProfile): string[] {
  const have = normalizeSkillSet(profile.skills.map((skill) => skill.name));
  const resume = profile.resumeText.toLowerCase();
  return missing.filter((skill) => {
    const key = normalizeSkill(skill);
    return key && !have.has(key) && !(key.length > 2 && resume.includes(skill.toLowerCase().trim()));
  });
}

async function saveScore(runId: number, job: Job, profile: CandidateProfile, settings: Settings, aiScore: JobScore | undefined): Promise<void> {
  if (!aiScore) {
    await handleJobError(runId, job.jobId, '6-score', makeError('GEMINI_INVALID', 'Gemini returned no score for this job'));
    return;
  }
  const candidateSkills = profile.skills.map((skill) => skill.name);
  const jobSkills = jobSkillsFor(job, candidateSkills);
  const candidateYears = getEffectiveFacts(settings, profile, jobPlatform(job)).totalExperienceYears ?? profile.totalExperienceYears;
  const fit = experienceFit(candidateYears, job.experienceText);
  const ruleScore = computeRuleScore(jobSkills, job.title, candidateSkills, profile.targetTitles, fit);
  const finalScore = computeFinalScore(ruleScore, aiScore.score, aiScore.dealBreaker, RULE_SCORE_WEIGHT, AI_SCORE_WEIGHT, DEAL_BREAKER_MAX_SCORE);
  const matched = new Map<string, string>();
  for (const skill of [...matchedSkills(jobSkills, candidateSkills), ...aiScore.matchedSkills]) if (!matched.has(normalizeSkill(skill))) matched.set(normalizeSkill(skill), skill);
  const companySite = job.companySite === true;
  await updateJob(job.jobId, {
    ruleScore, aiScore: aiScore.score, finalScore, dealBreaker: aiScore.dealBreaker, experienceFit: fit,
    matchReason: aiScore.reason, missingSkills: reallyMissing(aiScore.missingSkills, profile), matchedSkills: Array.from(matched.values()).slice(0, 10),
    status: companySite ? 'external' : 'scored',
  });
  await bumpCounter(runId, 'scored');
  if (companySite) await bumpCounter(runId, 'external');
  await log('6-score', companySite
    ? `Company site scored ${finalScore} - applied on the company site after Naukri and LinkedIn (Setup > Company-site applications): ${aiScore.reason}`
    : `Scored ${finalScore} (rule ${ruleScore}, ai ${aiScore.score}${aiScore.dealBreaker ? ', DEAL-BREAKER' : ''}): ${aiScore.reason}`, { jobId: job.jobId });
}
