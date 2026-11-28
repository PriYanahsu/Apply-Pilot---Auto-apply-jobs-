/**
 * FILE: company/describePage.ts
 * WHAT: A plain-text picture of a company application page when something went wrong there (no Submit button, no
 *       confirmation after Submit, page not recognised): address, headings, messages, every box with its state, the
 *       buttons and the start of the visible text. Saved with the job; shown in Debug > "Copy company-site report".
 *       Box VALUES are never included (your details stay out of the report) - only whether a box is filled.
 * CALLED BY: entrypoints/company.content.ts (CO_DESCRIBE_PAGE)
 */
import { cleanText, controlText, deepQueryAll, isVisible } from './dom';
import { readCompanyForm } from './readApplyForm';

const TEXT_CHARS = 2_500;

export function describeCompanyPage(doc: Document = document, href: string = doc.URL): string {
  const form = readCompanyForm(doc, href);
  const headings = deepQueryAll<HTMLElement>(doc, 'h1, h2, h3, [role="heading"]').filter(isVisible).map((element) => cleanText(element.textContent)).filter(Boolean).slice(0, 12);
  const buttons = deepQueryAll<HTMLElement>(doc, 'button, [role="button"], input[type="submit"], input[type="button"], a[class*="btn" i], a[class*="button" i]')
    .filter(isVisible).map((element) => controlText(element) || cleanText((element as HTMLInputElement).value)).filter(Boolean);
  const boxes = form.fields.map((field) => `  ${field.required ? '*' : ' '} [${field.kind}] "${field.label}"${field.section ? ` (section: ${field.section})` : ''} - ${field.value.length > 0 ? 'filled' : 'EMPTY'}${field.error ? ` - ERROR: ${field.error}` : ''}`);
  return [
    `Page: ${href}`,
    `Title: ${doc.title}`,
    `ApplyPilot reads it as: ${form.page}${form.blocked ? ` (${form.blocked})` : ''}; button under the form: ${form.primaryButton ?? 'none found'}; captcha: ${form.captcha ? (form.captchaSolved ? 'solved' : 'showing') : 'no'}`,
    `Headings: ${headings.join(' | ') || '(none)'}`,
    `Messages: ${form.errors.join(' | ') || '(none)'}`,
    `Boxes (${boxes.length}):`, ...(boxes.length ? boxes : ['  (none)']),
    `Buttons: ${Array.from(new Set(buttons)).slice(0, 40).join(' | ') || '(none)'}`,
    `Visible text (first ${TEXT_CHARS} characters):`,
    cleanText(doc.body?.innerText).slice(0, TEXT_CHARS) || '(empty)',
  ].join('\n');
}
