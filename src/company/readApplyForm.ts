/**
 * FILE: company/readApplyForm.ts
 * WHAT: Reads the application page currently open on ANY company website (known system or not):
 *       each visible question (label, type, options, value, required, error, section, HTML hints),
 *       custom dropdowns, consent boxes, "Add another" buttons for work history / education,
 *       the button under the form (Next / Review / Submit), and what kind of page it is
 *       (form, job description, login, OTP, captcha, success, closed...). Looks inside open shadow roots.
 *       Each control gets data-ap-key so applyActions.ts can fill that exact control.
 * CALLED BY: entrypoints/company.content.ts
 */
import type { CompanyField, CompanyForm } from '../shared/messages';
import { adapterFor, type AtsAdapter } from './adapters';
import { classifyPage, captchaSolved, visibleCaptcha } from './classifyPage';
import { CLICKABLE, cleanText, controlText, deepQueryAll, firstVisible, isVisible } from './dom';

export const FIELD_KEY_ATTR = 'data-ap-key';

// What a custom dropdown shows while nothing is chosen (Zoho: "None", date parts "Month" / "Year"). Only for the
// CURRENT value: a real choice named "None" stays in the options list.
const EMPTY_DROPDOWN_TEXT = /^(none|month|year|day|mm|yyyy|dd)$/i;
const PLACEHOLDER_OPTION = /^(select( an option| one| \.\.\.)?|choose( one| an option)?|-+.*-+|--|please select.*|select\.\.\.|none selected)$/i;
const SKIPPED_INPUT_TYPES = ['hidden', 'submit', 'button', 'image', 'reset', 'password', 'search'];
// Site search boxes, newsletter sign-ups and captcha internals are not questions.
// "Search and add skills" (Zoho's Skill Set) is a question, not a site search box.
const TAG_INPUT = /\badd (your )?(skills?|tags?)\b|add-skills/i;
const IGNORED_CONTROL = /\b(search|keyword|newsletter|subscribe|captcha|recaptcha|g-recaptcha-response|cookie)\b/i;
export const CONSENT_LABEL = /\b(i (agree|accept|consent|acknowledge|confirm|certify|understand)|privacy (policy|notice)|terms (of|and)|data (protection|processing)|gdpr)\b/i;
// Google Forms (and other ARIA forms) draw choices as <div role="radio|checkbox"> and a dropdown as
// <div role="listbox" aria-expanded>, with no real <input> behind them.
const ARIA_CHOICE = '[role="radio"]:not(input), [role="checkbox"]:not(input)';
const ARIA_DROPDOWN = '[role="listbox"][aria-expanded]';
const CONTROL_SELECTOR = `input, select, textarea, [contenteditable="true"], button[aria-haspopup="listbox"], [role="combobox"]:not(input):not(select), ${ARIA_CHOICE}, ${ARIA_DROPDOWN}`;
const MAX_LABEL_CHARS = 300;

const PRIMARY_BUTTONS = [
  { action: 'submit' as const, texts: ['submit application', 'submit my application', 'submit your application', 'send application', 'submit', 'apply', 'apply now', 'finish', 'complete application', 'send'] },
  { action: 'review' as const, texts: ['review and submit', 'review application', 'review your application', 'review'] },
  { action: 'next' as const, texts: ['save and continue', 'save & continue', 'next step', 'next', 'continue', 'proceed', 'save and next'] },
];
// Outside the <form> only these words count, so an "Apply" link elsewhere on the page is never mistaken for Submit.
const PAGE_WIDE_PRIMARY = new Set(['submit application', 'submit my application', 'submit your application', 'submit', 'review and submit', 'save and continue', 'save & continue', 'next', 'continue']);

const ADD_BUTTON = /^\+?\s*add(\s+(another|more|new|an?))?(\s+(work\s+experience|experience|employment(\s+history)?|job|position|education|degree|school|qualification))?$/;

function rootNodeOf(control: Element): Document | ShadowRoot {
  const root = control.getRootNode();
  return root instanceof ShadowRoot ? root : control.ownerDocument;
}

function textById(control: Element, ids: string): string {
  const root = rootNodeOf(control);
  return ids.split(/\s+/).map((id) => cleanText((root.getElementById?.(id) ?? control.ownerDocument.getElementById(id))?.textContent)).join(' ').trim();
}

const LABELISH = 'legend, label, [role="heading"], .application-label, [class*="label"], [class*="question-text"], [class*="questionText"], [id$="-label"], [id$="_label"]';
const WRAPPER = '.field, .form-group, .form-field, .application-question, .question, li, [role="listitem"], [class*="field"], [class*="question"], [data-automation-id^="formField"], fieldset';

/**
 * The question text near a control when nothing points to it: the first label-like element in one of its
 * wrappers that holds no input itself (so an option's own "Yes" label is never taken as the question).
 */
function wrapperLabel(control: HTMLElement): string {
  let wrapper = control.parentElement?.closest(WRAPPER) ?? null;
  for (let depth = 0; wrapper && depth < 4; depth += 1) {
    const labelish = Array.from(wrapper.querySelectorAll(LABELISH)).find((element) => !element.contains(control)
      && !element.querySelector('input, select, textarea, [role="combobox"]') && !labelOfAnotherControl(element, control) && cleanText(element.textContent));
    if (labelish) return cleanText(labelish.textContent);
    wrapper = wrapper.parentElement?.closest(WRAPPER) ?? null;
  }
  return '';
}

/**
 * "Last name" next to an unlabelled email box belongs to the last-name box: a <label for> naming another control,
 * or a label whose own field wrapper holds a different control.
 */
function labelOfAnotherControl(labelish: Element, control: HTMLElement): boolean {
  if (labelish instanceof HTMLLabelElement && labelish.htmlFor && labelish.htmlFor !== control.id) return true;
  const own = labelish.parentElement?.closest(WRAPPER);
  return Boolean(own && !own.contains(control) && own.querySelector('input, select, textarea, [role="combobox"]'));
}

/** A <label> that wraps its input often also holds hints and status text: keep only the question part. */
function ownLabelText(label: Element, control: Element): string {
  const titled = Array.from(label.querySelectorAll('.application-label, [class*="label"], [class*="question-text"]')).find((element) => !element.contains(control) && cleanText(element.textContent));
  if (titled) return cleanText(titled.textContent);
  const parts: string[] = [];
  for (const node of Array.from(label.childNodes)) {
    if (node instanceof Element && (node.contains(control) || node.matches('[hidden], [aria-hidden="true"], [role="alert"], [class*="error"], [class*="loading"]'))) continue;
    parts.push(node.textContent ?? '');
  }
  return cleanText(parts.join(' '));
}

// Widget libraries label every box the same ("value", "input"): that names nothing, so look further.
const GENERIC_ARIA_LABEL = /^(value|input|text|textbox|search|field|edit|enter text)$/i;

export function labelFor(control: HTMLElement): string {
  const root = rootNodeOf(control);
  if (control.id) {
    const byFor = Array.from(root.querySelectorAll('label')).find((label) => label.htmlFor === control.id);
    if (byFor && cleanText(byFor.textContent)) return cleanText(byFor.textContent);
  }
  const labelledBy = control.getAttribute('aria-labelledby');
  if (labelledBy) {
    const text = textById(control, labelledBy);
    if (text) return text;
  }
  const aria = control.getAttribute('aria-label');
  if (aria && !GENERIC_ARIA_LABEL.test(aria.trim())) return cleanText(aria);
  const named = labelByName(control, root);
  if (named) return named;
  const wrapping = control.closest('label');
  const wrappingText = wrapping ? ownLabelText(wrapping, control) : '';
  if (wrappingText) return wrappingText;
  const nearby = wrapperLabel(control);
  if (nearby) return nearby;
  const before = textBefore(control);
  if (before) return before;
  return cleanText((control as HTMLInputElement).placeholder) || cleanText(control.getAttribute('title')) || cleanText(control.getAttribute('name'));
}

/**
 * Zoho Recruit (Lyte / Crux components): the row's <label id="crc-label-{name}"> names the box without "for", and a
 * component wrapper carries the question in cx-prop-label / lt-prop-label.
 */
function labelByName(control: HTMLElement, root: Document | ShadowRoot, componentLabel = true): string {
  // The box's own name / id, then the ids of its nearest wrappers (Zoho puts the id on the component around the box).
  const names = [control.getAttribute('name'), control.id];
  for (let node = control.parentElement, depth = 0; node && depth < 12; node = node.parentElement, depth += 1) names.push(node.id);
  for (const name of names.filter(Boolean) as string[]) {
    const quoted = name.replace(/["\\]/g, '\\$&');
    const byId = root.querySelector(`[id="crc-label-${quoted}"], [id="${quoted}-label"], [id="${quoted}_label"], [id="label-${quoted}"]`);
    const text = cleanText(byId?.textContent); // keeps the trailing * (required); cleanLabel() strips it
    if (text) return text;
  }
  if (!componentLabel) return ''; // a radio's own component label is the option ("Yes"), never the question
  const component = control.closest('[cx-prop-label], [lt-prop-label]');
  return cleanText(component?.getAttribute('cx-prop-label') || component?.getAttribute('lt-prop-label'));
}

/**
 * The question written just before a box when nothing names it (Zoho Recruit: "First Name *" in the column left of the
 * box): the nearest earlier sibling of the box or of one of its 3 wrappers that holds text and no other control.
 */
function textBefore(control: HTMLElement): string {
  let node: Element | null = control;
  for (let depth = 0; node && depth < 4; depth += 1) {
    for (let sibling = node.previousElementSibling; sibling; sibling = sibling.previousElementSibling) {
      if (sibling.querySelector('input, select, textarea, [role="combobox"], [role="listbox"]')) break;
      const text = cleanText(sibling.textContent);
      if (text && text.length <= 120 && !/^[*:]$/.test(text)) return text;
    }
    node = node.parentElement;
  }
  return '';
}

/** "How did you hear about us? Select One Required" (Workday's aria-label on a dropdown) -> the question. */
function cleanLabel(label: string): string {
  return label.replace(/\s+select one\b/gi, '').replace(/\s*\(?\brequired\)?\s*$/i, '').replace(/\s*[*✱∗]+\s*$/, '').trim().slice(0, MAX_LABEL_CHARS);
}

function isRequired(label: string, control: HTMLElement): boolean {
  return /[*✱∗]/.test(label.slice(-3)) || /\brequired\)?\s*$/i.test(label) || (control as HTMLInputElement).required || control.getAttribute('aria-required') === 'true';
}

function errorFor(control: HTMLElement): string {
  const describedBy = control.getAttribute('aria-describedby');
  if (describedBy && control.getAttribute('aria-invalid') === 'true') {
    const text = textById(control, describedBy);
    if (text) return text;
  }
  const block = control.closest('fieldset, .field, .form-group, .application-field, [class*="field"], [data-automation-id^="formField"]') ?? control.parentElement;
  const alert = block?.querySelector('[role="alert"], .error, .error-message, [class*="error-text"], [data-automation-id="errorMessage"]');
  if (alert && cleanText(alert.textContent) && isVisible(alert)) return cleanText(alert.textContent);
  if (control.getAttribute('aria-invalid') === 'true') return 'invalid';
  // The browser's own check: a filled box in the wrong format (an email without @, a too-short phone).
  const native = control as HTMLInputElement;
  if (native.validity && !native.validity.valid && native.value?.trim() && native.type !== 'file') return native.validationMessage || 'invalid';
  return '';
}

const FORM_ALERT = '[role="alert"], [aria-live="assertive"], [class*="error-summary" i], [class*="errorSummary" i], [class*="form-error" i], [class*="formError" i], [class*="alert-danger" i], [class*="error-banner" i], [class*="errorBanner" i], [data-automation-id="errorBanner"]';
const FIELD_BLOCK = 'fieldset, .field, .form-group, .application-field, [class*="field"], [data-automation-id^="formField"]';

// Wording that only a validation message uses (never a hint shown before Submit): "Industry cannot be empty.",
// "Please enter a valid Email.", "This field is required". Not "Please select...": dropdowns show that as a placeholder.
const VALIDATION_TEXT = /\b(cannot|can't|can not|must not) be (empty|blank|left blank)\b|\bthis field is required\b|\bis required\.?$|^required\.?$|\bplease enter a valid\b|\bis (not valid|invalid)\b/i;

/** "Please fix the errors below" / "There was a problem submitting": a message for the whole form, not one box. */
function formAlerts(doc: Document): string[] {
  const texts = deepQueryAll<HTMLElement>(doc, FORM_ALERT)
    .filter((element) => isVisible(element) && !element.closest(FIELD_BLOCK) && !/cookie/i.test(element.textContent ?? ''))
    .map((element) => cleanText(element.textContent))
    .filter((text) => text.length >= 3 && text.length <= 300);
  // Sites that write messages as plain text next to the box (Zoho Recruit): any small visible text in that wording.
  const written = deepQueryAll<HTMLElement>(doc, 'span, div, p, small, label, li, em, strong')
    .filter((element) => element.childElementCount === 0 && isVisible(element))
    .map((element) => cleanText(element.textContent))
    .filter((text) => text.length >= 5 && text.length <= 160 && VALIDATION_TEXT.test(text));
  return Array.from(new Set([...texts, ...written]));
}

// A text box that asks you to type what an image shows: a captcha - never filled by ApplyPilot, handed to you.
const IMAGE_CAPTCHA_BOX = /captcha|type (the )?(text |characters |code )?(below|above|shown|from the image|in the image)|(below|above) image text|enter (the )?(characters|text|code|letters) (shown|you see|in the image|from the image|above|below)|verification image/i;

function parentAcrossShadow(element: Element): Element | null {
  if (element.parentElement) return element.parentElement;
  const root = element.getRootNode();
  return root instanceof ShadowRoot ? root.host : null;
}

const HEADING = ':scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > h5, :scope > [role="heading"], :scope > legend, :scope > header h2, :scope > header h3, :scope > div > h2, :scope > div > h3, :scope > div > h4';

/** The nearest heading above a control: "Work Experience 2", "Education", "Voluntary Disclosures". */
export function sectionOf(control: Element): string {
  let element = parentAcrossShadow(control);
  for (let depth = 0; element && depth < 10; depth += 1) {
    if (element.getAttribute('role') === 'group' && element.getAttribute('aria-labelledby')) {
      const text = textById(element, element.getAttribute('aria-labelledby') ?? '');
      if (text) return text.slice(0, 120);
    }
    const headings = Array.from(element.querySelectorAll(HEADING)).filter((heading) => !heading.contains(control)
      && Boolean(heading.compareDocumentPosition(control) & Node.DOCUMENT_POSITION_FOLLOWING));
    const heading = headings[headings.length - 1];
    if (heading && cleanText(heading.textContent)) return cleanText(heading.textContent).slice(0, 120);
    element = parentAcrossShadow(element);
  }
  return '';
}

function hintsFor(control: HTMLElement): string {
  const attributes = ['autocomplete', 'name', 'id', 'data-automation-id', 'data-qa', 'data-testid', 'data-ui', 'data-test', 'accept'];
  return attributes.map((name) => control.getAttribute(name) ?? '').filter(Boolean).join(' ').toLowerCase().slice(0, 200);
}

function isIgnored(control: HTMLElement): boolean {
  if (control.closest('[role="search"], nav, header [role="search"]')) return true;
  const describe = `${control.getAttribute('name') ?? ''} ${control.id} ${(control as HTMLInputElement).placeholder ?? ''} ${control.getAttribute('aria-label') ?? ''}`;
  return IGNORED_CONTROL.test(describe) && !TAG_INPUT.test(describe);
}

/** A radio / checkbox hidden behind a styled label still counts when its label is on screen. */
function choiceVisible(input: HTMLInputElement): boolean {
  if (isVisible(input)) return true;
  const label = input.id ? Array.from(rootNodeOf(input).querySelectorAll('label')).find((item) => item.htmlFor === input.id) : input.closest('label');
  return Boolean(label && isVisible(label));
}

function base(control: HTMLElement, key: string, label: string): Omit<CompanyField, 'kind' | 'options' | 'value'> {
  const input = control as HTMLInputElement;
  const maxLength = input.maxLength > 0 ? input.maxLength : undefined;
  return {
    key, label: cleanLabel(label), required: isRequired(label, control), error: errorFor(control),
    section: sectionOf(control), hints: hintsFor(control), placeholder: cleanText(input.placeholder ?? ''),
    ...(maxLength ? { maxLength } : {}),
  };
}

function readGroup(group: HTMLInputElement[], key: string): CompanyField {
  group.forEach((input) => input.setAttribute(FIELD_KEY_ATTR, key));
  const first = group[0] as HTMLInputElement;
  const optionText = (input: HTMLInputElement) => labelFor(input) || input.value;
  const options = group.map(optionText).filter(Boolean);
  const legend = first.closest('fieldset')?.querySelector('legend');
  const groupLabelledBy = first.closest('[role="radiogroup"], [role="group"]')?.getAttribute('aria-labelledby');
  const question = cleanText(legend?.textContent) || (groupLabelledBy ? textById(first, groupLabelledBy) : '') || labelByName(first, rootNodeOf(first), false) || wrapperLabel(first) || labelFor(first);
  const singleConsent = group.length === 1 && first.type === 'checkbox' && CONSENT_LABEL.test(`${question} ${options[0] ?? ''}`);
  const kind = singleConsent ? 'consent' : first.type === 'radio' ? 'radio' : 'checkbox';
  const label = singleConsent ? (options[0] || question) : question;
  return {
    ...base(first, key, label), kind, options,
    value: group.filter((input) => input.checked).map(optionText),
    required: isRequired(question, first) || isRequired(options[0] ?? '', first) || group.some((input) => input.required),
  };
}

/** The text of an ARIA choice: Google Forms puts it in aria-label / data-value; others in the element's text. */
export function ariaChoiceText(choice: Element): string {
  return cleanText(choice.getAttribute('aria-label') || choice.getAttribute('data-value') || choice.getAttribute('data-answer-value') || choice.textContent);
}

/** One question made of <div role="radio|checkbox"> choices (Google Forms). */
function readAriaGroup(choices: HTMLElement[], container: Element, key: string): CompanyField {
  choices.forEach((choice) => choice.setAttribute(FIELD_KEY_ATTR, key));
  const first = choices[0] as HTMLElement;
  const labelledBy = container.getAttribute('aria-labelledby');
  const heading = container.closest('[role="listitem"]')?.querySelector('[role="heading"]');
  const question = (labelledBy ? textById(first, labelledBy) : '') || cleanText(heading?.textContent) || wrapperLabel(first);
  const options = choices.map(ariaChoiceText).filter(Boolean);
  const isCheckbox = first.getAttribute('role') === 'checkbox';
  const singleConsent = isCheckbox && choices.length === 1 && CONSENT_LABEL.test(`${question} ${options[0] ?? ''}`);
  const required = isRequired(question, first) || container.getAttribute('aria-required') === 'true';
  return {
    ...base(first, key, singleConsent ? (options[0] || question) : question),
    kind: singleConsent ? 'consent' : isCheckbox ? 'checkbox' : 'radio', options,
    value: choices.filter((choice) => choice.getAttribute('aria-checked') === 'true').map(ariaChoiceText),
    required,
  };
}

function optionsFromListbox(control: HTMLElement): string[] {
  // A Google Forms dropdown holds its own options.
  const inner = control.getAttribute('role') === 'listbox' ? Array.from(control.querySelectorAll('[role="option"]')) : [];
  if (inner.length > 0) return Array.from(new Set(inner.map(ariaChoiceText))).filter((text) => text && !PLACEHOLDER_OPTION.test(text));
  const ids = `${control.getAttribute('aria-controls') ?? ''} ${control.getAttribute('aria-owns') ?? ''}`.trim();
  if (!ids) return [];
  const root = rootNodeOf(control);
  return ids.split(/\s+/).flatMap((id) => Array.from((root.getElementById?.(id) ?? control.ownerDocument.getElementById(id))?.querySelectorAll('[role="option"]') ?? []))
    .map((option) => cleanText(option.textContent)).filter((text) => text && !PLACEHOLDER_OPTION.test(text));
}

function readSingle(control: HTMLElement, key: string): CompanyField {
  control.setAttribute(FIELD_KEY_ATTR, key);
  const label = labelFor(control);
  const common = base(control, key, label);
  if (control instanceof HTMLInputElement && control.type === 'file') {
    return { ...common, kind: 'resume', options: [], value: Array.from(control.files ?? []).map((file) => file.name) };
  }
  if (control instanceof HTMLSelectElement) {
    const options = Array.from(control.options).map((option) => cleanText(option.text)).filter((text) => text && !PLACEHOLDER_OPTION.test(text));
    const selected = cleanText(control.selectedOptions[0]?.text);
    return { ...common, kind: 'select', options, value: selected && !PLACEHOLDER_OPTION.test(selected) && control.value !== '' ? [selected] : [] };
  }
  if (!(control instanceof HTMLInputElement) && !(control instanceof HTMLTextAreaElement)) {
    if (control.isContentEditable || control.getAttribute('contenteditable') === 'true') {
      const text = cleanText(control.textContent);
      return { ...common, kind: 'richtext', options: [], value: text ? [text] : [] };
    }
    if (control.getAttribute('role') === 'listbox') {
      // Google Forms: the chosen option is aria-selected ("Choose" = nothing chosen yet).
      const chosen = ariaChoiceText(control.querySelector('[role="option"][aria-selected="true"]') ?? control);
      return { ...common, kind: 'custom_select', options: optionsFromListbox(control), value: chosen && !PLACEHOLDER_OPTION.test(chosen) && control.querySelector('[aria-selected="true"]') ? [chosen] : [] };
    }
    // A button or div acting as a dropdown: its text is the current choice ("Select One" = empty).
    const text = cleanText(control.textContent);
    const value = text && !PLACEHOLDER_OPTION.test(text) && !EMPTY_DROPDOWN_TEXT.test(text) && cleanLabel(label).toLowerCase() !== text.toLowerCase() ? [text] : [];
    return { ...common, kind: 'custom_select', options: optionsFromListbox(control), value };
  }
  const input = control as HTMLInputElement;
  const value = input.value?.trim() ? [input.value.trim()] : shownChoices(control).length > 0 ? shownChoices(control) : tagsBeside(control);
  if (control instanceof HTMLTextAreaElement) return { ...common, kind: 'textarea', options: [], value };
  const isTypeahead = control.getAttribute('role') === 'combobox' || control.hasAttribute('aria-autocomplete') || control.getAttribute('data-uxi-widget-type') === 'selectinput' || TAG_INPUT.test(`${control.getAttribute('name') ?? ''} ${input.placeholder ?? ''}`);
  const typeKinds: Record<string, CompanyField['kind']> = { email: 'email', tel: 'tel', url: 'url', number: 'number', date: 'date', 'datetime-local': 'date', month: 'month' };
  const kind = typeKinds[input.type] ?? (isTypeahead ? 'typeahead' : 'text');
  return { ...common, kind, options: optionsFromListbox(control), value };
}

const SHOWN_CHOICE = '[class*="single-value" i], [class*="singleValue"], [class*="multi-value__label" i], [class*="multiValue"] > :first-child';

/** A React Select search box is empty after a pick: the choice is drawn beside it (input -> container -> value container). */
function shownChoices(control: HTMLElement): string[] {
  if (control.getAttribute('role') !== 'combobox') return [];
  let box = control.parentElement;
  for (let depth = 0; box && depth < 3; box = box.parentElement, depth += 1) {
    const shown = Array.from(box.querySelectorAll(SHOWN_CHOICE)).map((element) => cleanText(element.textContent)).filter(Boolean);
    if (shown.length > 0) return shown;
  }
  return [];
}

/** React Select makes its search box transparent once a choice is picked: the box counts as shown when its control does. */
function comboboxShown(control: HTMLElement): boolean {
  if (control.getAttribute('role') !== 'combobox') return false;
  const wrapper = control.parentElement?.parentElement;
  return Boolean(wrapper && isVisible(wrapper));
}

/** A tag box's answers are the chips next to it in its list (Zoho Skill Set: <ul><li>Java ✕</li>...<li><input></li></ul>). */
function tagsBeside(control: HTMLElement): string[] {
  if (!TAG_INPUT.test(`${control.getAttribute('name') ?? ''} ${(control as HTMLInputElement).placeholder ?? ''}`)) return [];
  const list = control.closest('ul');
  if (!list) return [];
  return Array.from(list.children).filter((item) => !item.contains(control)).map((item) => cleanText(item.textContent).replace(/\s*[✕×x]$/, '')).filter(Boolean);
}

/** Inputs inside a custom dropdown (its search box) belong to that dropdown, not a question of their own. */
function insideOtherControl(control: HTMLElement): boolean {
  const owner = control.parentElement?.closest('[role="combobox"]:not(input), button[aria-haspopup="listbox"]');
  if (!owner || owner === control) return false;
  // An autocomplete wrapper (Zoho's Zip / City / State) is skipped itself because it holds a box: that box is the question.
  return !(owner.getAttribute('role') === 'combobox' && control instanceof HTMLInputElement && owner.querySelector('input') === control);
}

function readFields(root: HTMLElement): CompanyField[] {
  const fields: CompanyField[] = [];
  const groupsDone = new Set<string>();
  const ariaContainerIds = new Map<Element, number>();
  // Keys are positions on THIS read. A key left on a control from an earlier read would send an answer to the wrong question.
  deepQueryAll(root.ownerDocument, `[${FIELD_KEY_ATTR}]`).forEach((element) => element.removeAttribute(FIELD_KEY_ATTR));
  const controls = deepQueryAll<HTMLElement>(root, CONTROL_SELECTOR);
  for (const control of controls) {
    const input = control as HTMLInputElement;
    if (control instanceof HTMLInputElement && SKIPPED_INPUT_TYPES.includes(input.type)) continue;
    if (control.getAttribute('role') === 'combobox' && !(control instanceof HTMLInputElement) && control.querySelector('input')) continue;
    if (insideOtherControl(control) || isIgnored(control)) continue;
    if ((control as HTMLInputElement).disabled || control.getAttribute('aria-disabled') === 'true') continue;
    if (control.matches(ARIA_CHOICE)) {
      if (!isVisible(control)) continue;
      const container = control.closest('[role="radiogroup"], [role="list"], [role="group"], [role="listitem"]') ?? control.parentElement ?? control;
      const role = control.getAttribute('role');
      if (!ariaContainerIds.has(container)) ariaContainerIds.set(container, ariaContainerIds.size);
      const groupId = `aria:${role}:${ariaContainerIds.get(container)}`;
      if (groupsDone.has(groupId)) continue;
      groupsDone.add(groupId);
      const choices = Array.from(container.querySelectorAll<HTMLElement>(`[role="${role}"]:not(input)`)).filter(isVisible);
      fields.push(readAriaGroup(choices, container, `f${fields.length}`));
      continue;
    }
    if (input.type === 'radio' || input.type === 'checkbox') {
      if (!choiceVisible(input)) continue;
      const groupId = input.name ? `${input.type}:${input.name}` : `single:${fields.length}`;
      if (groupsDone.has(groupId)) continue;
      groupsDone.add(groupId);
      const group = input.name ? controls.filter((other) => (other as HTMLInputElement).type === input.type && (other as HTMLInputElement).name === input.name) as HTMLInputElement[] : [input];
      fields.push(readGroup(group.filter(choiceVisible), `f${fields.length}`));
      continue;
    }
    if (!isVisible(control) && input.type !== 'file' && !comboboxShown(control)) continue;
    fields.push(readSingle(control, `f${fields.length}`));
  }
  return fields;
}

const EXPERIENCE_SECTION = /experience|employment|work history|employer|positions?\b/i;
const EDUCATION_SECTION = /education|degree|school|qualification|academic/i;

function readAddButtons(root: ParentNode, fields: CompanyField[]): CompanyForm['addButtons'] {
  const buttons = deepQueryAll<HTMLElement>(root, CLICKABLE).filter((button) => isVisible(button) && ADD_BUTTON.test(controlText(button)));
  const added: CompanyForm['addButtons'] = [];
  for (const button of buttons) {
    const context = `${controlText(button)} ${button.getAttribute('aria-label') ?? ''} ${sectionOf(button)}`;
    const kind = EDUCATION_SECTION.test(context) ? 'education' : EXPERIENCE_SECTION.test(context) ? 'experience' : null;
    if (!kind || added.some((item) => item.kind === kind)) continue;
    const key = `a${added.length}`;
    button.setAttribute(FIELD_KEY_ATTR, key);
    const blockField = kind === 'experience' ? /^(job )?title$|job title|position title|^role$|occupation|designation/i : /school|university|institution|college/i;
    const blocks = fields.filter((field) => blockField.test(field.label)).length;
    added.push({ key, kind, blocks });
  }
  return added;
}

/** A link to another page is never the form's Next / Submit button (it would just leave the form). */
function navigatesAway(element: HTMLElement): boolean {
  const href = element.closest('a')?.getAttribute('href');
  return Boolean(href) && !href!.startsWith('#') && !/^javascript:/i.test(href!);
}

function actionFor(text: string): 'submit' | 'review' | 'next' {
  if (/submit|apply|send|finish|complete/.test(text)) return 'submit';
  if (/review/.test(text)) return 'review';
  return 'next';
}

/** The button that moves the form on: the system's own button first, then by its words. */
export function findPrimaryControl(doc: Document, formRoot: HTMLElement, adapter: AtsAdapter | null): { action: 'submit' | 'review' | 'next'; element: HTMLElement } | null {
  const own = adapter ? firstVisible(doc, adapter.primarySelectors) : null;
  if (own) return { action: actionFor(controlText(own)), element: own };
  const scopes = [formRoot, formRoot.parentElement, doc.body].filter((element): element is HTMLElement => Boolean(element));
  for (const [index, scope] of scopes.entries()) {
    const pageWide = index === scopes.length - 1 && scope === doc.body && formRoot !== doc.body;
    const buttons = deepQueryAll<HTMLElement>(scope, CLICKABLE).filter(isVisible).filter((button) => !button.closest('nav, header') && !navigatesAway(button));
    for (const wanted of PRIMARY_BUTTONS) {
      const texts = pageWide ? wanted.texts.filter((text) => PAGE_WIDE_PRIMARY.has(text)) : wanted.texts;
      const found = buttons.find((button) => texts.some((text) => controlText(button) === text || controlText(button).startsWith(`${text} `)));
      if (found) return { action: wanted.action, element: found };
    }
  }
  return null;
}

function countControls(element: ParentNode): number {
  return deepQueryAll<HTMLElement>(element, 'input:not([type="hidden"]):not([type="search"]), select, textarea, button[aria-haspopup="listbox"]').filter((control) => !isIgnored(control)).length;
}

/** The <form> with the most questions; the whole page when the site does not use a <form> (Workday, React apps). */
export function formRoot(doc: Document): HTMLElement {
  const forms = deepQueryAll<HTMLFormElement>(doc, 'form').filter((form) => !form.closest('[role="search"]') && form.getAttribute('role') !== 'search');
  const richest = forms.map((form) => ({ form, count: countControls(form) })).sort((left, right) => right.count - left.count)[0];
  const pageCount = countControls(doc);
  // A form holding most of the page's questions is the root; otherwise the questions are spread outside <form>.
  if (richest && richest.count >= 2 && richest.count >= pageCount * 0.6) return richest.form;
  return doc.body;
}

export function readCompanyForm(doc: Document = document, href: string = doc.URL ?? ''): CompanyForm {
  const adapter = adapterFor(href);
  const root = formRoot(doc);
  const allFields = readFields(root);
  const captchaBoxes = allFields.filter((field) => IMAGE_CAPTCHA_BOX.test(`${field.label} ${field.placeholder} ${field.hints}`));
  const fields = allFields.filter((field) => !captchaBoxes.includes(field));
  const primary = findPrimaryControl(doc, root, adapter);
  const addButtons = readAddButtons(root, fields);
  const { page, blocked, successText, pageText } = classifyPage({ doc, href, fields, hasPrimary: primary !== null, adapter });
  const isForm = page === 'form';
  const visibleFields = isForm ? fields : [];
  return {
    page,
    open: isForm,
    done: page === 'success',
    blocked,
    progress: '',
    fields: visibleFields,
    primaryButton: isForm ? primary?.action ?? null : null,
    addButtons: isForm ? addButtons : [],
    errors: isForm ? [...visibleFields.map((field) => field.error).filter(Boolean), ...formAlerts(doc)] : [],
    captcha: visibleCaptcha(doc) || captchaBoxes.length > 0,
    // An image captcha counts as solved once you typed into its box.
    captchaSolved: captchaSolved(doc) || (captchaBoxes.length > 0 && captchaBoxes.every((box) => box.value.length > 0)),
    successText,
    pageText,
    // Labels, not values: filling a page must not look like "the page moved on".
    signature: `${page}|${visibleFields.map((field) => `${field.section}:${field.label}`).join('|')}|${primary?.action ?? ''}|${blocked}|${visibleFields.map((field) => field.error).join('|')}`,
  };
}
