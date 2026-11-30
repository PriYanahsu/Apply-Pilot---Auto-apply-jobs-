/**
 * FILE: ai/prompts.ts
 * WHAT: The three Gemini prompts from BUILD_PROMPT §7 as plain functions. Each returns the text,
 *       Gemini's responseSchema, and the matching Zod schema.
 *       P2 = job match scorer (batched), P3 = screening-question answerer,
 *       P4 = company-website form filler (every open question on one form page in one call),
 *       P5 = writes your "About me" / cover-letter template for Setup (you edit it before saving). (P1 lives in ai/profilePrompts.ts.)
 * CALLED BY: steps/2-buildProfile.ts, steps/6-scoreJobs.ts, steps/8-applyToJob.ts
 * IF IT BREAKS: wrong scores -> tune P2's scoring guide; made-up answers -> tighten P3's rules.
 */
import { z } from 'zod';
import { JOB_DESCRIPTION_CHARS_FOR_SCORING, PROFILE_CHARS_FOR_RECHECK, RESUME_CHARS_FOR_ANSWERS } from '../config';
import type { CandidateProfile, EducationEntry, Facts, Job } from '../db/types';
import { workHistoryText } from '../matching/workHistory';
import type { GeminiPrompt } from './gemini';

// ---------------- P2: job match scorer ----------------
const scoreItemSchema = z.object({
  jobId: z.string(),
  score: z.number().min(0).max(100),
  dealBreaker: z.boolean(),
  reason: z.string(),
  missingSkills: z.array(z.string()),
  matchedSkills: z.array(z.string()).default([]),
});
const scoreListSchema = z.array(scoreItemSchema);
export type JobScore = z.infer<typeof scoreItemSchema>;

function profileSkillsText(profile: CandidateProfile): string {
  return profile.skills.map((skill) => (skill.years !== undefined ? `${skill.name} (${skill.years}y)` : skill.name)).join(', ');
}

/** The candidate block shared by the scorer and the answerer. */
function candidateText(profile: CandidateProfile): string {
  return `${profile.summary}
Current title: ${profile.currentTitle} | Total experience: ${profile.totalExperienceYears} yrs
Skills (years of use where known): ${profileSkillsText(profile)}
Work history (newest first):
${workHistoryText(profile.workHistory)}
Domains: ${(profile.domains ?? []).join(', ') || 'not stated'}
Target titles: ${profile.targetTitles.join(', ')}`;
}

export function jobScorerPrompt(profile: CandidateProfile, jobs: Job[]): GeminiPrompt<JobScore[]> {
  const jobsJson = jobs.map((job) => ({
    jobId: job.jobId, title: job.title, company: job.company, experienceText: job.experienceText, location: job.location,
    skills: job.skills, preferredSkills: job.preferredSkills ?? [], naukriMatchScore: job.naukriMatch ?? {},
    description: job.description.slice(0, JOB_DESCRIPTION_CHARS_FOR_SCORING),
  }));
  return {
    promptName: 'P2-score',
    long: true,
    system: `You are a strict technical recruiter. You score how well a candidate fits each job, using ONLY evidence
in the candidate's profile. Score honestly; a wrong application wastes the candidate's daily limit and reputation.

Work through each job in this order (silently):
1. ROLE: is this the same kind of role as the candidate's work history / target titles? (e.g. frontend vs backend,
   developer vs tester vs sales vs support). A different role family scores 0-40 even if a few keywords overlap.
2. MUST-HAVES: the skills the job requires - words like "must", "required", "mandatory", "strong", "hands-on",
   the first skills listed, and "preferredSkills" (Naukri's own must-have tags). Nice-to-haves are "good to have",
   "plus", "bonus", "preferred but not required".
3. EVIDENCE for each must-have: strong = used in a job in the work history (years shown); weak = only listed in
   skills; none = absent. Treat close equivalents as a match (React/React.js, Postgres/PostgreSQL, AWS/cloud
   when the job says "any cloud"), but NOT different tools (Angular is not React, Java is not JavaScript).
4. SENIORITY: compare the job's experience range with the candidate's total years and the level of the title
   (lead / architect / manager roles need that level in the work history).

Scoring guide:
90-100 = same role, every must-have with strong evidence, seniority fits - would surely be shortlisted
75-89  = same role, must-haves covered (at most one weak), only nice-to-haves missing
60-74  = same role, one must-have missing or several only weak
40-59  = related role or two+ must-haves missing
0-39   = different role / domain, or most must-haves missing
"naukriMatchScore" is Naukri's own check of this candidate (true = match, false = no match) - weigh it.
Set dealBreaker=true if the job hard-requires something the candidate clearly lacks (mandatory degree or
certification, a core must-have skill with no evidence at all, a different role family, seniority off by > 3 years,
a specific clearance / language / visa).

"matchedSkills": the job's important skills the candidate HAS (job's wording, max 8).
"missingSkills": the job's must-haves the candidate does NOT have (max 6). Never list a skill that appears in the
candidate's skills or work history under any spelling.
"reason": <= 20 words, concrete, e.g. "Frontend role; React 3y and TypeScript match; lacks GraphQL (must-have)".`,
    user: `CANDIDATE:
${candidateText(profile)}

JOBS (JSON):
${JSON.stringify(jobsJson)}

Return JSON: [{ "jobId": string, "score": int, "dealBreaker": boolean, "reason": string,
               "matchedSkills": string[], "missingSkills": string[] }]`,
    responseSchema: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          jobId: { type: 'STRING' }, score: { type: 'INTEGER' }, dealBreaker: { type: 'BOOLEAN' },
          reason: { type: 'STRING' }, matchedSkills: { type: 'ARRAY', items: { type: 'STRING' } },
          missingSkills: { type: 'ARRAY', items: { type: 'STRING' } },
        },
        required: ['jobId', 'score', 'dealBreaker', 'reason', 'matchedSkills', 'missingSkills'],
      },
    },
    zodSchema: scoreListSchema,
  };
}

// ---------------- P3: screening-question answerer ----------------
const answerSchema = z.object({
  answer: z.array(z.string()),
  confidence: z.number().min(0).max(1),
  basis: z.string(),
});
export type GeminiAnswer = z.infer<typeof answerSchema>;

export interface AnswerPromptInput {
  facts: Facts;
  profile: CandidateProfile;
  jobTitle: string;
  company: string;
  question: string;
  inputType: string;
  options: string[];
  autoAnswerPreferences: boolean;
  profileText?: string;  // the site's own profile text (Naukri or LinkedIn)
  profileSite?: string;
  otherProfileText?: string;  // the other site's profile (re-check pass)
  otherProfileSite?: string;
  fullDetail?: boolean;       // re-check pass: send the WHOLE resume and profiles, not excerpts
}

export function screeningAnswerPrompt(input: AnswerPromptInput): GeminiPrompt<GeminiAnswer> {
  const chars = input.fullDetail ? PROFILE_CHARS_FOR_RECHECK : RESUME_CHARS_FOR_ANSWERS;
  const otherProfile = input.fullDetail && input.otherProfileText
    ? `\n${input.otherProfileSite ?? 'OTHER'} PROFILE (full): ${input.otherProfileText.slice(0, chars)}`
    : '';
  return {
    promptName: 'P3-answer',
    system: `You fill job application screening questions on behalf of a candidate, fully automatically - nobody
will review your answer, so ALWAYS give the best possible answer based on the facts, resume and Naukri profile
(facts win if they disagree). Never invent employers, degrees, certifications or skills the candidate does not have.

Formatting rules:
- Numeric questions (years, LPA, days): digits only, e.g. "4" or "12.5".
- Option questions: return one option EXACTLY as written in OPTIONS (several only for checkbox).
- Yes/No questions: "Yes" or "No".
- Free text: write like a real person filling a form - plain, professional, on the point.
  * Simple questions (which / what / do you / how many / list): a few words, max 12, one line.
    "Which of these are you familiar with: A, B, C?" -> just the ones in the resume: "A, B, C".
  * Questions that need an explanation (describe / explain / why / tell us about / how did you):
    1-2 short sentences, max 35 words. Concrete, no fluff.
  * Every skill, tool, company, project and number you mention MUST appear in the resume or Naukri profile.
  * No brackets, no buzzwords ("passionate", "proficient", "leverage"), no exaggeration.
- "answer" is always a list: one item, or several only for checkbox questions.

How to answer common question types (confidence >= 0.8 when you follow these):
- "Do you have experience in X?" -> "Yes" if X (or a close synonym) is in the skills or resume, else "No".
- "Years of experience in X?" -> use X's years in PROFILE SKILLS when shown; otherwise add up the WORK HISTORY
  jobs where X was used (round to whole or .5 years). If X is not in the resume or skills at all, answer "0".
- Total experience, CTC, notice period, location, phone, email -> from CANDIDATE FACTS.
- Degree / graduation year / college questions -> from the resume's education section (or the profile's
  education section if the resume has none).
- Personal details (date of birth, gender, marital status, category, languages, address, disability, passport,
  work permit, military service) -> look in EVERY profile's personal-details section; copy the value as written
  (dates of birth in the format the question asks, else DD/MM/YYYY).
- Combined skills ("Java Selenium", "React with TypeScript") -> years of the jobs where those were used together;
  if only one part was used, the years of that part. Never "0" when any part is in the work history.
- OPTION questions (chips / radio / dropdown) about the resume: pick the option that best matches it,
  e.g. "In which domain have you worked?" with options [BPM, IT Services, Technology] -> the one closest to their
  employers / projects; confidence = how well the option fits.
- Questions the resume and profiles CANNOT know -> confidence 0 unless CANDIDATE FACTS (incl. notes) state it:
  things the candidate owns or has (own laptop / PC, vehicle, two-wheeler, driving licence, internet / Wi-Fi),
  and anything done outside this application (applied on a link, filled a Google form, registered on a portal,
  took a test). A "Yes" / "Applied" there would be a false claim made in the candidate's name.
  If the question asks for several ("which of the following... are you familiar with", "select all"), return
  EVERY option that matches the resume, each exactly as written.
- Open text questions ("Tell us about yourself", "Why should we hire you?", "Describe a project") -> 1-2 short
  sentences from the resume, max 35 words. Never a paragraph.
${input.autoAnswerPreferences ? '- Willingness / preference questions (relocate, shifts, work from office, travel, immediate joining, bond, background check) -> "Yes" unless the facts say otherwise.\n' : ''}- A PERSONAL NUMBER that is absent everywhere (e.g. exact current salary, notice days) gets confidence 0 -
  never invent those. Everything the facts, resume or profiles support must be answered.`,
    user: `CANDIDATE FACTS:
${JSON.stringify(input.facts)}
PROFILE SKILLS (years of use where known): ${profileSkillsText(input.profile)}
WORK HISTORY (newest first):
${workHistoryText(input.profile.workHistory)}
RESUME${input.fullDetail ? ' (full)' : ' (excerpt)'}: ${input.profile.resumeText.slice(0, chars)}
${input.profileSite ?? 'NAUKRI'} PROFILE${input.fullDetail ? ' (full)' : ' (excerpt)'}: ${(input.profileText ?? input.profile.naukriProfileText).slice(0, chars)}${otherProfile}
JOB: ${input.jobTitle} at ${input.company}

QUESTION: ${input.question}
INPUT TYPE: ${input.inputType}
OPTIONS: ${input.options.length > 0 ? JSON.stringify(input.options) : 'none'}

Return JSON: { "answer": string[], "confidence": number (0-1), "basis": "which fact you used" }`,
    responseSchema: {
      type: 'OBJECT',
      properties: { answer: { type: 'ARRAY', items: { type: 'STRING' } }, confidence: { type: 'NUMBER' }, basis: { type: 'STRING' } },
      required: ['answer', 'confidence', 'basis'],
    },
    zodSchema: answerSchema,
    // The re-check sends the WHOLE resume and both profiles (up to ~60,000 characters): flash-lite needs more than
    // 30 s for that, and cutting it off rests the 500/day model and spends the 20/day ones instead.
    long: input.fullDetail === true,
  };
}

// ---------------- P4: company-website form page ----------------
const formAnswerSchema = z.object({
  answers: z.array(z.object({
    key: z.string(),
    answer: z.array(z.string()),
    confidence: z.number().min(0).max(1),
    basis: z.string(),
  })),
});
export type FormAnswers = z.infer<typeof formAnswerSchema>;

export interface FormPromptField {
  key: string;
  label: string;
  kind: string;
  options: string[];
  section: string;
  required: boolean;
  placeholder: string;
  maxChars: number;
}

export interface FormPromptInput {
  facts: Facts;
  profile: CandidateProfile;
  jobTitle: string;
  company: string;
  jobDescription: string;
  fields: FormPromptField[];
  autoAnswerPreferences: boolean;
  aboutMe: string;
  profileText: string;
}

function educationText(education: EducationEntry[] | undefined): string {
  if (!education || education.length === 0) return 'not read';
  return education.map((entry) => [entry.degree, entry.field, entry.institution, [entry.start, entry.end].filter(Boolean).join('-'), entry.grade].filter(Boolean).join(' | ')).join('\n');
}

export function formFillPrompt(input: FormPromptInput): GeminiPrompt<FormAnswers> {
  return {
    promptName: 'P4-form',
    long: true,
    system: `You fill a job application form on a company's website for a candidate. You get every open question on
one page at once. Answer each from the candidate's facts, resume and profile. Never invent employers, degrees,
dates, numbers, certifications or skills. Nobody reviews your answers before they are sent.

Rules:
- One entry per question key. If a fact is truly absent everywhere, return answer [] and confidence 0 - never guess
  personal numbers (salary, notice days, dates, IDs, scores).
- Option questions (select / custom_select / radio): copy ONE option exactly as written in OPTIONS (several only for
  checkbox). Choosing the closest option to the resume is fine; confidence = how well it fits.
- Skills / tags boxes ("Skill Set", "Key skills", PLACEHOLDER "add skills"): 4-6 of the candidate's skills that fit
  this job, one skill per entry in the answer list.
- Link boxes: a URL only goes into the box for that same site (the LinkedIn URL only into a LinkedIn box). A box for a
  site with no link in the facts (X / Twitter, Dribbble, Behance...) -> answer [] and confidence 0.
- Numbers: digits only, in the unit the question asks ("12" for LPA, "1200000" for an annual amount in rupees).
- Dates: in the format shown in PLACEHOLDER, else MM/YYYY.
- Yes/No: "Yes" or "No". Willingness questions (relocate, shifts, travel, office, background check, immediate
  joining) ${input.autoAnswerPreferences ? '-> "Yes" unless the facts say otherwise' : '-> only from the facts'}.
- Free text: plain and professional, every skill / company / number you mention must be in the resume or profile.
  Short questions: a few words. "Why this company / role", "tell us about yourself", "cover letter": 2-5 sentences
  from the resume and the job, within MAX CHARS. No buzzwords, no brackets, no placeholders like [Company].
- Questions about legal matters (criminal record, government employment, relatives at the company, non-compete):
  answer only if the facts or profile state it; otherwise confidence 0.`,
    user: `CANDIDATE FACTS: ${JSON.stringify(input.facts)}
CURRENT TITLE: ${input.profile.currentTitle} | TOTAL EXPERIENCE: ${input.profile.totalExperienceYears} yrs
SKILLS: ${profileSkillsText(input.profile)}
WORK HISTORY (newest first):
${workHistoryText(input.profile.workHistory)}
EDUCATION:
${educationText(input.profile.education)}
CERTIFICATIONS: ${(input.profile.certifications ?? []).join(', ') || 'none listed'}
${input.aboutMe ? `CANDIDATE'S OWN "ABOUT ME" (use it, shorten if needed): ${input.aboutMe}\n` : ''}RESUME (excerpt): ${input.profile.resumeText.slice(0, RESUME_CHARS_FOR_ANSWERS)}
PROFILE (excerpt): ${input.profileText.slice(0, RESUME_CHARS_FOR_ANSWERS / 2)}

JOB: ${input.jobTitle} at ${input.company}
JOB DESCRIPTION (excerpt): ${input.jobDescription.slice(0, 1_500)}

QUESTIONS:
${JSON.stringify(input.fields)}

Return JSON: { "answers": [ { "key": string, "answer": string[], "confidence": number (0-1), "basis": "which fact you used" } ] }`,
    responseSchema: {
      type: 'OBJECT',
      properties: {
        answers: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            properties: { key: { type: 'STRING' }, answer: { type: 'ARRAY', items: { type: 'STRING' } }, confidence: { type: 'NUMBER' }, basis: { type: 'STRING' } },
            required: ['key', 'answer', 'confidence', 'basis'],
          },
        },
      },
      required: ['answers'],
    },
    zodSchema: formAnswerSchema,
  };
}

// ---------------- P5: "About me" / cover-letter template for Setup ----------------
const profileTextSchema = z.object({ text: z.string().min(1) });

export type ProfileTextKind = 'aboutMe' | 'coverLetter';

export function profileTextPrompt(kind: ProfileTextKind, facts: Facts, profile: CandidateProfile, aboutMe: string): GeminiPrompt<string> {
  const task = kind === 'aboutMe'
    ? `Write the candidate's "About me" for job applications: 3-4 sentences, first person, max 600 characters.
Who they are (current title, years of experience), their strongest skills with where they used them, and one concrete
result or project from the resume. Plain and confident.`
    : `Write a cover-letter TEMPLATE the candidate reuses for every job: 3 short paragraphs, first person, max 1,400
characters, starting "Dear Hiring Team at {company}," and ending "Regards," then the candidate's name.
Use the placeholders {company} and {title} (exactly like that, with curly braces) wherever the company name and the
job title belong - they are filled in per job. Paragraph 1: the role ({title}) and who they are. Paragraph 2: their
most relevant skills and results, from the resume only. Paragraph 3: availability (notice period if known) and thanks.`;
  return {
    promptName: kind === 'aboutMe' ? 'P5-about-me' : 'P5-cover-letter',
    system: `You write job-application text for a candidate. Use ONLY facts from their resume, work history, skills and
details: never invent employers, numbers, degrees, tools or achievements. No buzzwords ("passionate", "synergy",
"leverage"), no brackets or placeholders other than {company} and {title}.`,
    user: `${task}

CANDIDATE DETAILS: ${JSON.stringify(facts)}
CURRENT TITLE: ${profile.currentTitle} | TOTAL EXPERIENCE: ${profile.totalExperienceYears} yrs
SKILLS: ${profileSkillsText(profile)}
WORK HISTORY (newest first):
${workHistoryText(profile.workHistory)}
EDUCATION:
${educationText(profile.education)}
${kind === 'coverLetter' && aboutMe ? `THEIR OWN "ABOUT ME": ${aboutMe}\n` : ''}RESUME: ${profile.resumeText.slice(0, RESUME_CHARS_FOR_ANSWERS)}

Return JSON: { "text": string } (use \n between paragraphs)`,
    responseSchema: { type: 'OBJECT', properties: { text: { type: 'STRING' } }, required: ['text'] },
    zodSchema: profileTextSchema.transform((reply) => reply.text.trim()),
  };
}
