/**
 * FILE: shared/sleep.ts
 * WHAT: sleep(ms) and randomDelay({min,max}) - used to look human and to wait for Naukri's UI.
 * CALLED BY: steps, naukri DOM helpers.
 */

/**
 * setTimeout started from a fresh (non-timer) task. Chrome throttles a page that has been hidden for 5 minutes hard:
 * a timer started from inside another timer ("chained", 5+ deep) fires at most once a MINUTE. ApplyPilot's worker tab
 * is hidden most of the time (you use Chrome meanwhile), and "wait, click, wait, type" chains timers - forms and
 * LinkedIn searches crawled or timed out (seen live, 30 Nov 2026). Hopping through a MessageChannel message first
 * resets the chain, so every wait is an ordinary (lightly throttled) timer.
 */
export function freshTimeout(callback: () => void, milliseconds: number): void {
  if (typeof MessageChannel === 'undefined') {
    setTimeout(callback, milliseconds);
    return;
  }
  const channel = new MessageChannel();
  channel.port1.onmessage = () => {
    channel.port1.close();
    setTimeout(callback, milliseconds);
  };
  channel.port2.postMessage(null);
}

export function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => freshTimeout(resolve, milliseconds));
}

export function randomBetween(min: number, max: number): number {
  return Math.round(min + Math.random() * (max - min));
}

/** Waits a random time inside the range and returns how long it waited. */
export async function randomDelay(range: { min: number; max: number }): Promise<number> {
  const waitMs = randomBetween(range.min, range.max);
  await sleep(waitMs);
  return waitMs;
}
