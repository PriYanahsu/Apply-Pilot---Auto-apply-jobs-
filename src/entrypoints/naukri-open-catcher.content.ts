/**
 * FILE: entrypoints/naukri-open-catcher.content.ts
 * WHAT: Runs INSIDE Naukri's own page code (world MAIN), before Naukri's scripts. "Apply on company site" makes
 *       Naukri open the company's page in a new tab with window.open - which Chrome blocks when no person
 *       clicked, so the company link was lost. This only WRITES DOWN the address Naukri tries to open (and still
 *       lets Naukri open it); naukri/readAcpPage.ts reads it from there. It sends nothing anywhere.
 * CALLED BY: Chrome, on every naukri.com page (manifest content script, world MAIN, document_start)
 * NOTE: page code cannot use extension APIs; the address is kept in sessionStorage (same tab, survives Naukri's
 *       move to /myapply/showAcp) and on <html data-ap-opened>.
 */
import { defineContentScript } from 'wxt/utils/define-content-script';

const STORAGE_KEY = 'applypilot:opened';

export default defineContentScript({
  matches: ['https://*.naukri.com/*'],
  world: 'MAIN',
  runAt: 'document_start',
  main() {
    const remember = (address: unknown) => {
      if (typeof address !== 'string' && !(address instanceof URL)) return;
      try {
        const url = new URL(String(address), location.href).href;
        if (!/^https?:/i.test(url)) return;
        sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ url, at: Date.now() }));
        document.documentElement.setAttribute('data-ap-opened', url);
      } catch (error) {
        console.log('[applypilot] could not note the opened address', address, error);
      }
    };

    const originalOpen = window.open;
    window.open = function openAndRemember(...args: Parameters<typeof window.open>) {
      remember(args[0]);
      return originalOpen.apply(window, args);
    };
    // Links and forms that open a new tab (target=_blank), also when Naukri's code "clicks" them itself.
    document.addEventListener('click', (event) => {
      const link = (event.target as Element | null)?.closest?.('a[target="_blank"]') as HTMLAnchorElement | null;
      if (link?.href) remember(link.href);
    }, true);
    document.addEventListener('submit', (event) => {
      const form = event.target as HTMLFormElement | null;
      if (form?.target === '_blank' && form.action) remember(form.action);
    }, true);
  },
});
