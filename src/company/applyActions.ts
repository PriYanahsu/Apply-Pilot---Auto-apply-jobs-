/**
 * FILE: company/applyActions.ts
 * WHAT: Does things on a company-website application page: fills one question (text, dropdown, custom
 *       dropdown, typeahead, radio, checkbox, consent box, date, rich text), uploads the resume, clicks
 *       "Add another" for work history / education, clicks the "Apply" control on a job page, and clicks the
 *       button under the form (Next / Review / Submit). Test mode never clicks Submit.
 *       When an answer is not one of the choices, it says so and returns the real choices (no wrong pick).
 * CALLED BY: entrypoints/company.content.ts
 */
import { bestOptionMatch } from '../matching/answerRules';
import { fillText, humanClick, makeError, waitForCondition } from '../naukri/domHelpers';
import type { CompanyField, CompanyForm } from '../shared/messages';
import { sleep } from '../shared/sleep';
import { adapterFor } from './adapters';
import { findApplyControl } from './classifyPage';
import { dismissCookieBanner } from './cookieBanner';
import { cleanText, deepQueryAll, isVisible } from './dom';
import { ariaChoiceText, FIELD_KEY_ATTR, findPrimaryControl, formRoot, labelFor, readCompanyForm } from './readApplyForm';

const OPTIONS_WAIT_MS = 3_000;
const OPEN_LIST_WAIT_MS = 1_200; // a fixed list shows at once when opened; a search box (cities) shows none until typed into
const SETTLE_MS = 700;
const OPTION_SELECTOR = '[role="option"], [data-automation-id="promptOption"], [role="listbox"] li';
const PLACEHOLDER_CHOICE = /^(choose|select|select one|select\.\.\.|please select)$/i;

export interface FillResult {
  filled: boolean;
  options: string[]; // the real choices when `filled` is false because the answer was not one of them
}

function elementsForKey(key: string): HTMLElement[] {
  return deepQueryAll<HTMLElement>(document, `[${FIELD_KEY_ATTR}="${CSS.escape(key)}"]`);
}

function optionLabel(input: HTMLInputElement): HTMLElement {
  const root = input.getRootNode() as Document | ShadowRoot;
  const byFor = input.id ? Array.from(root.querySelectorAll('label')).find((label) => label.htmlFor === input.id) : undefined;
  return byFor ?? input.closest('label') ?? input;
}

function blur(element: HTMLElement): void {
  element.dispatchEvent(new FocusEvent('blur'));
  element.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
}

/** Native radios / checkboxes, or ARIA ones (<div role="radio" aria-checked> in Google Forms). */
function isChecked(choice: HTMLElement): boolean {
  return choice instanceof HTMLInputElement ? choice.checked : choice.getAttribute('aria-checked') === 'true';
}

async function chooseOptions(choices: HTMLElement[], wanted: string[]): Promise<FillResult> {
  const labels = choices.map((choice) => (choice instanceof HTMLInputElement ? labelFor(choice) || choice.value : ariaChoiceText(choice)));
  for (const answer of wanted) {
    const match = bestOptionMatch(answer, labels);
    const choice = match === null ? undefined : choices[labels.indexOf(match)];
    if (!choice) return { filled: false, options: labels };
    if (isChecked(choice)) continue;
    await humanClick(choice instanceof HTMLInputElement ? optionLabel(choice) : choice);
    if (!isChecked(choice)) choice.click();
  }
  return { filled: true, options: [] };
}

async function chooseSelectOption(select: HTMLSelectElement, answer: string): Promise<FillResult> {
  const options = Array.from(select.options).filter((option) => option.value !== '' || cleanText(option.text) !== '');
  const texts = options.map((option) => cleanText(option.text));
  const match = bestOptionMatch(answer, texts);
  const option = match === null ? undefined : options[texts.indexOf(match)];
  if (!option) return { filled: false, options: texts.filter(Boolean) };
  select.focus();
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
  if (setter) setter.call(select, option.value);
  else select.value = option.value;
  select.dispatchEvent(new Event('input', { bubbles: true }));
  select.dispatchEvent(new Event('change', { bubbles: true }));
  blur(select);
  return { filled: true, options: [] };
}

function visibleOptions(): HTMLElement[] {
  return deepQueryAll<HTMLElement>(document, OPTION_SELECTOR).filter((option) => isVisible(option) && cleanText(option.textContent) !== '');
}

async function waitForOptions(timeoutMs = OPTIONS_WAIT_MS): Promise<HTMLElement[]> {
  try {
    return await waitForCondition(() => { const options = visibleOptions(); return options.length > 0 ? options : null; }, timeoutMs, 'No options appeared');
  } catch (error) {
    console.log('[company] no options appeared', error);
    return [];
  }
}

function closeDropdown(trigger: HTMLElement): void {
  trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
}

/** A button / div dropdown (Workday, React Select...): open it, pick the matching option, or report the real ones. */
async function chooseCustomOption(trigger: HTMLElement, answer: string): Promise<FillResult> {
  await humanClick(trigger);
  // Google Forms keeps the chosen option ("Choose") on screen while its list opens: give the list time to draw,
  // and never count the placeholder as a choice.
  if (trigger.getAttribute('role') === 'listbox') await sleep(SETTLE_MS);
  const options = (await waitForOptions()).filter((option) => !PLACEHOLDER_CHOICE.test(cleanText(option.textContent)));
  const texts = options.map((option) => cleanText(option.textContent));
  const match = bestOptionMatch(answer, texts);
  const option = match === null ? undefined : options[texts.indexOf(match)];
  if (!option) {
    closeDropdown(trigger);
    return { filled: false, options: texts };
  }
  await humanClick(option);
  await sleep(SETTLE_MS / 2);
  return { filled: true, options: [] };
}

/** A box that only takes a choice from its list (React Select, ARIA combobox): typed text alone never counts. */
function pickOnly(input: HTMLElement): boolean {
  return input.getAttribute('role') === 'combobox' || input.getAttribute('aria-autocomplete') === 'list' || input.getAttribute('aria-haspopup') === 'listbox';
}

/** After a pick, the box shows the choice (React Select draws it next to the input; plain boxes hold it as value). */
function pickShown(input: HTMLElement, choice: string): boolean {
  const wanted = choice.toLowerCase();
  if ((input as HTMLInputElement).value?.toLowerCase() === wanted) return true;
  // React Select draws the choice two levels up (input -> input-container -> value-container). Only the nearest 3
  // wrappers are checked: further up sits the open option list, whose text would look like a pick.
  // (input.closest() is not used: the input's own class, "select__input", already matches "select".)
  // A phone-country picker shows only the code after "India +91" is picked.
  const code = /\+\d{1,4}\s*\)?\s*$/.exec(choice)?.[0].replace(/[\s)]/g, '');
  let box: HTMLElement | null = input.parentElement;
  for (let depth = 0; box && depth < 3; box = box.parentElement, depth += 1) {
    const shown = cleanText(box.textContent).toLowerCase();
    if (shown.includes(wanted) || (code && shown.replace(/\s/g, '') === code)) return true;
  }
  return false;
}

/**
 * Type the answer, then pick the suggestion that matches it. A free-text box with no suggestion list keeps the typed
 * text; a pick-only box (React Select...) whose list does not open is reported as NOT filled - never "typed = done".
 * After the pick, the box must show the choice. Suggestions that don't match are never clicked (not even a lone
 * "Other" / "No results"): they go back to the caller, which chooses again from them or leaves the question to you.
 */
/** Opens the box's list and clicks the option that means the answer. null = no list, or the answer is not in it. */
async function pickFromOpenList(input: HTMLElement, answer: string): Promise<FillResult | null> {
  await humanClick(input);
  let options = await waitForOptions(OPEN_LIST_WAIT_MS);
  if (options.length === 0) {
    input.focus();
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40, bubbles: true }));
    options = await waitForOptions(OPEN_LIST_WAIT_MS);
  }
  const texts = options.map((option) => cleanText(option.textContent));
  const match = options.length > 0 ? bestOptionMatch(answer, texts) : null;
  const option = match === null ? undefined : options[texts.indexOf(match)];
  if (!option || match === null) {
    if (options.length > 0) closeDropdown(input);
    return null;
  }
  await humanClick(option);
  await sleep(SETTLE_MS / 2);
  if (!pickShown(input, match)) option.click();
  await sleep(SETTLE_MS / 2);
  return pickShown(input, match) ? { filled: true, options: [] } : null;
}

const MAX_TAGS = 6;

/** A box that collects several picks as tags ("Search and add skills"). */
function isTagInput(input: HTMLElement): boolean {
  return /\badd (your )?(skills?|tags?)\b|add-skills/i.test(`${input.getAttribute('name') ?? ''} ${(input as HTMLInputElement).placeholder ?? ''}`)
    || Boolean(input.closest('[class*="tag" i], [class*="skill" i]'));
}

/** Each skill is typed and its suggestion picked, one after another. Filled when at least one was taken. */
async function chooseTags(input: HTMLElement, answer: string[]): Promise<FillResult> {
  const tags = answer.flatMap((text) => text.split(/\s*[,;|]\s*/)).map((text) => text.trim()).filter(Boolean).slice(0, MAX_TAGS);
  let taken = 0;
  let options: string[] = [];
  for (const tag of tags) {
    if (await addTagWithEnter(input, tag)) { taken += 1; continue; }
    const result = await chooseTypeahead(input, tag);
    if (result.filled && chipCount(input) > 0) taken += 1;
    else options = result.options;
  }
  return { filled: taken > 0, options };
}

/** The chips already in the tag box's list (the box itself sits in the last list item). */
function chipCount(input: HTMLElement): number {
  const list = input.closest('ul');
  return list ? Array.from(list.children).filter((item) => !item.contains(input) && cleanText(item.textContent)).length : 0;
}

/** Most tag boxes (Zoho Skill Set) turn the typed text into a chip on Enter. True when a new chip appeared. */
async function addTagWithEnter(input: HTMLElement, tag: string): Promise<boolean> {
  const before = chipCount(input);
  await fillText(input, tag);
  for (const type of ['keydown', 'keypress', 'keyup'] as const) {
    input.dispatchEvent(new KeyboardEvent(type, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
  }
  await sleep(SETTLE_MS / 2);
  if (chipCount(input) > before) return true;
  await fillText(input, ''); // nothing was added: leave no half-typed text behind
  return false;
}

async function chooseTypeahead(input: HTMLElement, answer: string): Promise<FillResult> {
  const mustPick = pickOnly(input);
  // A pick-only box with a short fixed list (React Select "Poor / Fair / Good"): open it and click the choice.
  // Typing first does not open these lists. Long or searched lists (cities) fall through to typing.
  if (mustPick) {
    const picked = await pickFromOpenList(input, answer);
    if (picked) return picked;
  }
  await fillText(input, answer);
  let options = await waitForOptions();
  if (options.length === 0 && mustPick) {
    // Many pick-only boxes open their list on a key press, not on pasted text.
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', code: 'ArrowDown', bubbles: true }));
    options = await waitForOptions();
  }
  if (options.length === 0) {
    if (!mustPick) return { filled: true, options: [] };
    await fillText(input, '');
    blur(input);
    return { filled: false, options: [] };
  }
  const texts = options.map((option) => cleanText(option.textContent));
  const match = bestOptionMatch(answer, texts)
    ?? texts.find((text) => text.toLowerCase().startsWith(answer.toLowerCase()))
    ?? texts.find((text) => text.toLowerCase().includes(answer.toLowerCase()));
  const option = match === undefined || match === null ? undefined : options[texts.indexOf(match)];
  if (!option) {
    closeDropdown(input);
    await fillText(input, ''); // an unmatched typed value is not left behind
    blur(input);
    return { filled: false, options: texts };
  }
  await humanClick(option);
  await sleep(SETTLE_MS / 2);
  if (mustPick && !pickShown(input, match as string)) option.click();
  blur(input);
  await sleep(SETTLE_MS / 2);
  if (mustPick && !pickShown(input, match as string)) {
    console.log('[company] the pick did not register', match);
    return { filled: false, options: texts };
  }
  return { filled: true, options: [] };
}

async function tickConsent(input: HTMLInputElement): Promise<FillResult> {
  if (!input.checked) await humanClick(optionLabel(input));
  if (!input.checked) input.click();
  return { filled: input.checked, options: [] };
}

export async function fillCompanyField(key: string, kind: CompanyField['kind'], answer: string[]): Promise<FillResult> {
  const elements = elementsForKey(key);
  const first = elements[0];
  if (!first) throw makeError('SELECTOR_MISSING', `Form question ${key} disappeared`, 'field');
  if (kind === 'resume') throw makeError('UNKNOWN', 'A file upload is not a typed answer.');
  const value = answer[0] ?? '';
  if (kind === 'radio' || kind === 'checkbox') return chooseOptions(elements, kind === 'checkbox' ? answer : [value]);
  if (kind === 'consent') return first instanceof HTMLInputElement ? tickConsent(first) : chooseOptions([first], [ariaChoiceText(first)]);
  if (kind === 'select') return chooseSelectOption(first as HTMLSelectElement, value);
  if (kind === 'custom_select') return chooseCustomOption(first, value);
  if (kind === 'typeahead' && isTagInput(first)) return chooseTags(first, answer);
  if (kind === 'typeahead') return chooseTypeahead(first, value);
  await fillText(first, value);
  blur(first);
  return { filled: true, options: [] };
}

/** Opens a custom dropdown just to read its choices (so the AI picks from the real list), then closes it. */
export async function readFieldOptions(key: string): Promise<{ options: string[] }> {
  const trigger = elementsForKey(key)[0];
  if (!trigger) return { options: [] };
  await humanClick(trigger);
  let found = await waitForOptions();
  if (found.length === 0) {
    // React Select opens on a key press (or mousedown), not on a plain click.
    trigger.focus();
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40, bubbles: true }));
    found = await waitForOptions();
  }
  const options = found.map((option) => cleanText(option.textContent));
  closeDropdown(trigger);
  await sleep(SETTLE_MS / 2);
  return { options: Array.from(new Set(options)) };
}

/** The site shows the file name (or the input still holds the file) after an upload. */
function fileShown(zone: HTMLElement, input: HTMLInputElement, fileName: string): boolean {
  return (input.files?.length ?? 0) > 0 && cleanText(zone.textContent).toLowerCase().includes(fileName.toLowerCase().replace(/\.[a-z]+$/, ''));
}

/** Puts a file (resume PDF, cover letter PDF) into a file input (React / Angular sites read the input's change event). */
export async function uploadCompanyResume(key: string, fileName: string, dataUrl: string): Promise<{ filled: true }> {
  const input = elementsForKey(key)[0];
  if (!(input instanceof HTMLInputElement) || input.type !== 'file') throw makeError('SELECTOR_MISSING', `Resume upload ${key} disappeared`, 'field');
  const [meta = '', base64 = ''] = dataUrl.split(',');
  const type = /^data:([^;,]+)/.exec(meta)?.[1] ?? 'application/pdf';
  const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
  const transfer = new DataTransfer();
  transfer.items.add(new File([bytes], fileName, { type }));
  input.files = transfer.files;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
  await sleep(SETTLE_MS);
  // Drag-and-drop boxes (react-dropzone and others) may only listen for a drop: give them the file that way too.
  const dropZone = input.closest<HTMLElement>('[class*="drop" i], [data-testid*="drop" i], [class*="upload" i], [class*="attach" i]');
  if (dropZone && !fileShown(dropZone, input, fileName)) {
    for (const name of ['dragenter', 'dragover', 'drop']) {
      dropZone.dispatchEvent(new DragEvent(name, { bubbles: true, cancelable: true, dataTransfer: transfer }));
    }
  }
  // Many sites parse the resume and prefill name / email a moment later.
  await sleep(SETTLE_MS * 3);
  return { filled: true };
}

/** Clicks Submit / Review / Next. In Test mode Submit is never clicked. */
export async function clickCompanyPrimary(allowSubmit: boolean): Promise<{ action: 'submit' | 'review' | 'next' | 'none'; clicked: boolean }> {
  await dismissCookieBanner(); // a banner over the button would swallow the click
  const primary = findPrimaryControl(document, formRoot(document), adapterFor(location.href));
  if (!primary) return { action: 'none', clicked: false };
  if (primary.action === 'submit' && !allowSubmit) return { action: 'submit', clicked: false };
  await humanClick(primary.element);
  return { action: primary.action, clicked: true };
}

/** Clicks "Apply" (or "Apply manually") on a job page. Returns its link so the caller can follow a new tab. */
export async function clickApplyControl(): Promise<{ clicked: boolean; href: string; opensNewTab: boolean; text: string }> {
  await dismissCookieBanner();
  const control = findApplyControl(document, adapterFor(location.href));
  if (!control) return { clicked: false, href: '', opensNewTab: false, text: '' };
  const link = control.element.closest('a');
  const rawHref = link?.getAttribute('href') ?? '';
  const href = rawHref && !rawHref.startsWith('#') && !/^javascript:/i.test(rawHref) ? new URL(rawHref, location.href).href : '';
  const opensNewTab = link?.getAttribute('target') === '_blank';
  const text = cleanText(control.element.textContent);
  // A link that opens a new tab is not clicked: the caller opens its URL in the worker tab instead.
  if (!(opensNewTab && href)) await humanClick(control.element);
  return { clicked: true, href, opensNewTab, text };
}

export async function clickAddButton(key: string): Promise<{ clicked: boolean }> {
  const button = elementsForKey(key)[0];
  if (!button) return { clicked: false };
  await humanClick(button);
  await sleep(SETTLE_MS);
  return { clicked: true };
}

export async function waitForCompanyFormChange(previousSignature: string, timeoutMs: number): Promise<CompanyForm> {
  try {
    await waitForCondition(() => {
      const form = readCompanyForm(document, location.href);
      return form.done || form.blocked !== '' || form.signature !== previousSignature ? form : null;
    }, timeoutMs, 'Company form did not change');
  } catch (error) {
    console.log('[company] form did not change in time', error);
  }
  await sleep(SETTLE_MS);
  await dismissCookieBanner(); // a new page can bring its own banner
  return readCompanyForm(document, location.href);
}

/** Single-page apps draw the form after "load": wait until the page is something we recognise. */
export async function waitForPageReady(timeoutMs: number): Promise<CompanyForm> {
  await dismissCookieBanner();
  try {
    await waitForCondition(() => {
      const form = readCompanyForm(document, location.href);
      return form.page !== 'unknown' ? form : null;
    }, timeoutMs, 'Page not ready');
  } catch (error) {
    console.log('[company] page still not recognised', error);
  }
  await sleep(SETTLE_MS);
  await dismissCookieBanner(); // banners often appear a moment after the page
  return readCompanyForm(document, location.href);
}
