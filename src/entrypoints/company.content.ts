/**
 * FILE: entrypoints/company.content.ts
 * WHAT: Runs on company-website application pages. It is NOT listed in the manifest: the company step injects
 *       it into the worker tab (every frame) only when it opens a company page, so it can work on any site you
 *       allowed. Does nothing until the background sends CO_* commands. Same reply shape as the other scripts.
 * CALLED BY: orchestrator/companyClient.ts (chrome.scripting.executeScript, then chrome.tabs.sendMessage)
 */
import { defineContentScript } from 'wxt/utils/define-content-script';
import {
  clickAddButton, clickApplyControl, clickCompanyPrimary, fillCompanyField, readFieldOptions, uploadCompanyResume, waitForCompanyFormChange, waitForPageReady,
} from '../company/applyActions';
import { KNOWN_ATS_MATCH_PATTERNS } from '../company/adapters';
import { describeCompanyPage } from '../company/describePage';
import { readCompanyForm } from '../company/readApplyForm';
import { SNAPSHOT_HTML_MAX_CHARS } from '../config';
import type { CodedError } from '../naukri/domHelpers';
import type { CommandResult, CompanyCommand } from '../shared/messages';

const LOADED_FLAG = '__applyPilotCompanyLoaded';

export default defineContentScript({
  // Runtime registration: these become the extension's fixed host permissions; other sites need your OK in Setup.
  matches: KNOWN_ATS_MATCH_PATTERNS,
  registration: 'runtime',
  allFrames: true,
  main() {
    // Injected again after every navigation step; one listener per page is enough.
    const flags = window as unknown as Record<string, boolean>;
    if (flags[LOADED_FLAG]) return;
    flags[LOADED_FLAG] = true;
    chrome.runtime.onMessage.addListener((command: CompanyCommand, _sender, sendResponse) => {
      if (!command?.type || (command.type !== 'PING' && !command.type.startsWith('CO_'))) return false;
      handleCommand(command).then(sendResponse);
      return true;
    });
  },
});

async function handleCommand(command: CompanyCommand): Promise<CommandResult<unknown>> {
  console.log('[company-content] command', command.type);
  try {
    return { ok: true, data: await runCommand(command) };
  } catch (error) {
    const codedError = error as CodedError;
    console.log('[company-content] command failed', command.type, codedError.message);
    return {
      ok: false,
      error: {
        code: codedError.code ?? 'UNKNOWN', message: codedError.message ?? String(error), selectorKey: codedError.selectorKey,
        snapshot: { url: location.href, title: document.title, html: document.documentElement.outerHTML.slice(0, SNAPSHOT_HTML_MAX_CHARS) },
      },
    };
  }
}

async function runCommand(command: CompanyCommand): Promise<unknown> {
  switch (command.type) {
    case 'PING': return { url: location.href };
    case 'CO_READ_FORM': return readCompanyForm(document, location.href);
    case 'CO_DESCRIBE_PAGE': return { text: describeCompanyPage(document, location.href) };
    case 'CO_WAIT_READY': return waitForPageReady(command.timeoutMs);
    case 'CO_FILL_FIELD': return fillCompanyField(command.key, command.kind, command.answer);
    case 'CO_READ_OPTIONS': return readFieldOptions(command.key);
    case 'CO_UPLOAD_RESUME': return uploadCompanyResume(command.key, command.fileName, command.dataUrl);
    case 'CO_CLICK_PRIMARY': return clickCompanyPrimary(command.allowSubmit);
    case 'CO_CLICK_APPLY': return clickApplyControl();
    case 'CO_CLICK_ADD': return clickAddButton(command.key);
    case 'CO_WAIT_FORM_CHANGE': return waitForCompanyFormChange(command.previousSignature, command.timeoutMs);
  }
}
