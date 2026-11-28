/**
 * FILE: company/dom.ts
 * WHAT: DOM helpers for company-website pages. They look inside open shadow roots too
 *       (Workday, SuccessFactors UI5 and many design systems put inputs there), and read
 *       button / control labels the same way everywhere.
 * CALLED BY: company/readApplyForm.ts, company/classifyPage.ts, company/applyActions.ts (content script side)
 */
import { cleanText, isVisible } from '../naukri/domHelpers';

export { cleanText, isVisible };

/** Every element matching `selector` under `root`, including inside open shadow roots, in document order. */
export function deepQueryAll<T extends Element = HTMLElement>(root: ParentNode, selector: string): T[] {
  const found: T[] = [];
  const visit = (node: ParentNode) => {
    found.push(...Array.from(node.querySelectorAll<T>(selector)));
    for (const element of Array.from(node.querySelectorAll('*'))) {
      if (element.shadowRoot) visit(element.shadowRoot);
    }
  };
  visit(root);
  if (found.length < 2) return found;
  // Shadow-root matches were appended after the light DOM; put them back in page order.
  return found.sort((left, right) => {
    if (left.getRootNode() !== right.getRootNode()) return 0;
    return left.compareDocumentPosition(right) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
  });
}

export function deepQuery<T extends Element = HTMLElement>(root: ParentNode, selector: string): T | null {
  return deepQueryAll<T>(root, selector)[0] ?? null;
}

/** Visible text of a button, link or input[type=submit], lowercase. */
export function controlText(element: Element): string {
  if (element instanceof HTMLInputElement) return cleanText(element.value || element.getAttribute('aria-label')).toLowerCase();
  return cleanText(element.textContent || element.getAttribute('aria-label') || element.getAttribute('title')).toLowerCase();
}

export const CLICKABLE = 'button, a, [role="button"], input[type="submit"], input[type="button"]';

/**
 * Visible clickable elements whose text equals one of `texts`, or starts with "<text> ". Earlier texts win.
 * `skip` leaves out controls that must never be clicked, so a later good match is still found.
 */
export function findClickableByText(root: ParentNode, texts: readonly string[], skip?: (element: HTMLElement) => boolean): HTMLElement | null {
  const clickables = deepQueryAll<HTMLElement>(root, CLICKABLE).filter((element) => isVisible(element) && !skip?.(element));
  for (const text of texts) {
    const found = clickables.find((element) => {
      const label = controlText(element);
      return label === text || label.startsWith(`${text} `);
    });
    if (found) return found;
  }
  return null;
}

/** First visible element for any selector in the list. */
export function firstVisible(root: ParentNode, selectors: readonly string[]): HTMLElement | null {
  for (const selector of selectors) {
    const found = deepQueryAll<HTMLElement>(root, selector).find(isVisible);
    if (found) return found;
  }
  return null;
}

/** The whole page's visible text, lowercase (light DOM + open shadow roots). */
export function pageText(doc: Document): string {
  const parts = [doc.body?.innerText ?? doc.body?.textContent ?? ''];
  for (const element of Array.from(doc.querySelectorAll('*'))) {
    if (element.shadowRoot) parts.push(element.shadowRoot.textContent ?? '');
  }
  return cleanText(parts.join(' ')).toLowerCase();
}
