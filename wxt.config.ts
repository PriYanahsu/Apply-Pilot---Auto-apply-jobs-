/**
 * FILE: wxt.config.ts
 * WHAT: Build config + Chrome manifest (permissions, side panel, host access).
 * CALLED BY: WXT when you run `npm run dev` / `npm run build`.
 * IF IT BREAKS: compare permissions with BUILD_PROMPT.md section 10 (keep them minimal). Company websites outside the
 *              known systems are an OPTIONAL permission the user grants in Setup, never a required one.
 */
import { defineConfig } from 'wxt';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  srcDir: 'src',
  modules: ['@wxt-dev/module-react'],
  vite: () => ({ plugins: [tailwindcss()] }),
  manifest: {
    name: 'ApplyPilot - Auto Apply for Naukri & LinkedIn',
    short_name: 'ApplyPilot',
    description: 'Finds fresh Naukri and LinkedIn jobs that match your resume and applies to them, inside your own Chrome.',
    // contentSettings: allows pop-ups on naukri.com / linkedin.com only, so "Apply on company site" can open its
    // new tab when ApplyPilot (not a person) clicks it - see orchestrator/allowJobSitePopups.ts.
    permissions: ['storage', 'sidePanel', 'tabs', 'scripting', 'alarms', 'notifications', 'unlimitedStorage', 'contentSettings'],
    // Known application systems (Workday, Greenhouse, iCIMS...) are added from company.content.ts's matches.
    host_permissions: ['https://*.naukri.com/*', 'https://www.linkedin.com/*', 'https://generativelanguage.googleapis.com/*'],
    // Any other company career site: asked for ONCE from Setup > Company-site applications ("Allow company websites").
    optional_host_permissions: ['https://*/*', 'http://*/*'],
    action: { default_title: 'Open ApplyPilot' },
    // Lets Sarthi (voice assistant extension) start/stop runs. Same ID as config.ts ALLOWED_EXTERNAL_EXTENSION_IDS.
    externally_connectable: { ids: ['iekojnopppjmofbmibgmdklpecpeecfo'] },
  },
});
