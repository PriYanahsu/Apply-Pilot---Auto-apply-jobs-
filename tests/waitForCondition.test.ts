// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { waitForCondition } from '../src/naukri/domHelpers';

describe('waitForCondition', () => {
  it('a check that changes the page itself (re-tags fields) still times out instead of freezing the page', async () => {
    document.body.innerHTML = '<input id="a">';
    let runs = 0;
    const retagging = () => {
      runs += 1;
      document.getElementById('a')?.setAttribute('data-ap-key', `f${runs}`);
      return null;
    };
    await expect(waitForCondition(retagging, 600, 'did not change')).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(runs).toBeLessThan(10); // batched, not one run per mutation
  });

  it('resolves soon after the page shows what it waits for', async () => {
    document.body.innerHTML = '';
    setTimeout(() => { document.body.innerHTML = '<p class="done">ok</p>'; }, 50);
    await expect(waitForCondition(() => document.querySelector('.done'), 2_000, 'never')).resolves.toBeTruthy();
  });
});
