// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
vi.mock('../src/naukri/domHelpers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/naukri/domHelpers')>()),
  humanClick: async (element: HTMLElement) => element.click(),
}));
import { fillEasyApplyField } from '../src/linkedin/easyApplyActions';
import { readEasyApplyForm } from '../src/linkedin/easyApplyForm';

HTMLElement.prototype.getClientRects = () => [{}] as unknown as DOMRectList; // jsdom draws nothing: count elements as shown
HTMLElement.prototype.scrollIntoView = () => undefined;

describe('Easy Apply options named by aria-labelledby', () => {
  it('the option the reader listed is the one that gets clicked ("I currently work here" was "not found")', async () => {
    document.body.innerHTML = `<dialog open><div data-testid="dialog-content"><div data-sdui-screen="com.linkedin.sdui.flagshipnav.jobs.easyapply.EasyApply">
      <span>3/5 pages</span><fieldset componentkey="easyApplyFieldFocus_cw"><legend>Current role</legend>
      <input type="checkbox" id="cw" aria-labelledby="cw-text"><span id="cw-text">I currently work here</span></fieldset>
      <button type="button"><span>Next</span></button></div></div></dialog>`;
    const field = readEasyApplyForm().fields[0]!;
    expect(field.options).toEqual(['I currently work here']);
    await fillEasyApplyField(field.key, field.kind, ['I currently work here']);
    expect((document.getElementById('cw') as HTMLInputElement).checked).toBe(true);
  });
});
