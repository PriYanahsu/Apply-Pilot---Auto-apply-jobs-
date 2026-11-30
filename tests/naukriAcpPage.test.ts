// @vitest-environment jsdom
/**
 * FILE: tests/naukriAcpPage.test.ts
 * WHAT: Naukri's "apply on company site" page (/myapply/showAcp): the company link is read from a labelled link,
 *       a redirect tag or the page's script data - and an ad / footer link never passes as the company.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/shared/sleep', () => ({ sleep: () => Promise.resolve(), randomDelay: () => Promise.resolve(0), randomBetween: (min: number) => min }));

import { forgetOpenedAddress, readAcpCompanyLink, readJobApiCompanyLink, readOpenedAddress } from '../src/naukri/readAcpPage';

const NAUKRI_CHROME = '<a href="https://www.naukri.com/mnjuser/homepage">Home</a><a href="https://play.google.com/store/apps/details?id=naukriApp">Get the app</a>';

describe("Naukri's apply-on-company-site page", () => {
  it('reads the "go to company website" link', async () => {
    document.body.innerHTML = `${NAUKRI_CHROME}<p>You are being redirected</p><a href="https://careers.acme.com/jobs/123">Continue to company website</a>`;
    await expect(readAcpCompanyLink()).resolves.toEqual({ url: 'https://careers.acme.com/jobs/123', from: 'link' });
  });

  it('reads the link from the page\'s own script data when no link is drawn', async () => {
    document.head.innerHTML = '';
    document.body.innerHTML = `${NAUKRI_CHROME}<script>var acp = {"redirectUrl":"https:\\/\\/acme.wd3.myworkdayjobs.com\\/en-US\\/careers\\/job\\/123"};</script>`;
    await expect(readAcpCompanyLink()).resolves.toEqual({ url: 'https://acme.wd3.myworkdayjobs.com/en-US/careers/job/123', from: 'page data' });
  });

  it('an unlabelled link counts only when it is a known application system', async () => {
    document.body.innerHTML = `${NAUKRI_CHROME}<a href="https://jobs.lever.co/acme/abc">Acme</a>`;
    await expect(readAcpCompanyLink()).resolves.toEqual({ url: 'https://jobs.lever.co/acme/abc', from: 'link' });
  });

  it('never takes an ad or footer link for the company - it reports the page instead', async () => {
    document.body.innerHTML = `${NAUKRI_CHROME}<a href="https://some-ad-network.example/banner">Big sale</a>`;
    await expect(readAcpCompanyLink()).rejects.toMatchObject({ code: 'SELECTOR_MISSING' });
  }, 20_000);
});

describe('when no company link is found', () => {
  it('the error carries what the page showed and what Naukri\'s job data answered', async () => {
    window.history.replaceState({}, '', '/myapply/showAcp?jquery=1&file=261126503112');
    forgetOpenedAddress();
    document.body.innerHTML = `${NAUKRI_CHROME}<p>Redirecting you to the company website</p><button id="go">Proceed</button><script>var x = {"companyRedirect":"https://careers.acme.com/7"};</script>`;
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ jobDetails: { title: 'x', staticUrl: 'https://example.org/brochure' } }), { status: 200 })));
    const failure = await readAcpCompanyLink().catch((error: { evidence?: string }) => error);
    vi.unstubAllGlobals();
    expect(failure).toMatchObject({ code: 'SELECTOR_MISSING' });
    const evidence = (failure as { evidence: string }).evidence;
    expect(evidence).toContain('/myapply/showAcp?jquery=1&file=261126503112');
    expect(evidence).toContain('Redirecting you to the company website');
    expect(evidence).toContain('<button#go> "Proceed"');
    expect(evidence).toContain('jobDetails.staticUrl = https://example.org/brochure');
    expect(evidence).toContain('companyRedirect');
    expect(evidence).not.toContain('<script>');
  }, 10_000);
});

describe("Naukri's menu on that page", () => {
  it('never takes Naukri\'s own menu links (AmbitionBox "Salaries", "Companies") for the company', async () => {
    document.body.innerHTML = `<div class="nI-gNb-header"><a href="https://www.ambitionbox.com/salaries?utm_source=naukri&utm_medium=desktop&utm_campaign=gnb">Company salaries</a>
      <a href="https://www.ambitionbox.com/reviews">Companies</a></div>
      <main><a href="https://careers.acme.com/apply/9">Continue to company website</a></main>`;
    await expect(readAcpCompanyLink()).resolves.toEqual({ url: 'https://careers.acme.com/apply/9', from: 'link' });
  });
});

describe('the address Naukri tried to open (blocked new tab)', () => {
  it('is used first - and an old one from an earlier job never counts', async () => {
    document.body.innerHTML = NAUKRI_CHROME;
    sessionStorage.setItem('applypilot:opened', JSON.stringify({ url: 'https://careers.eagletechnosys.com/apply?job=7', at: Date.now() }));
    await expect(readAcpCompanyLink()).resolves.toEqual({ url: 'https://careers.eagletechnosys.com/apply?job=7', from: 'opened by Naukri' });

    forgetOpenedAddress();
    sessionStorage.setItem('applypilot:opened', JSON.stringify({ url: 'https://old.example.com/job', at: Date.now() - 5 * 60_000 }));
    await expect(readAcpCompanyLink()).rejects.toMatchObject({ code: 'SELECTOR_MISSING' });
  }, 20_000); // the "no link" path waits the real ACP_WAIT_MS (6 s); 10 s was too tight when the whole suite runs

  it('never takes a Naukri sister site even if Naukri opened it', async () => {
    document.body.innerHTML = NAUKRI_CHROME;
    sessionStorage.setItem('applypilot:opened', JSON.stringify({ url: 'https://www.ambitionbox.com/salaries?utm_source=naukri', at: Date.now() }));
    await expect(readAcpCompanyLink()).rejects.toMatchObject({ code: 'SELECTOR_MISSING' });
  }, 20_000);
});

describe('on the job page, after clicking "Apply on company site" (Chrome blocked the new tab)', () => {
  const noted = (url: string, ageMs = 0) => sessionStorage.setItem('applypilot:opened', JSON.stringify({ url, at: Date.now() - ageMs }));

  it('gives the company site Naukri tried to open', () => {
    forgetOpenedAddress();
    noted('https://careers.eagletechnosys.com/apply?job=7');
    expect(readOpenedAddress()).toEqual({ url: 'https://careers.eagletechnosys.com/apply?job=7' });
  });

  it('gives Naukri\'s company-site redirect link (saveCompanyApply), which forwards to the company when opened', () => {
    forgetOpenedAddress();
    noted('https://www.naukri.com/cloudgateway-apply/apply-services/v0/apply/saveCompanyApply?id=&file=261126503112&logstr=jdrestapi');
    expect(readOpenedAddress()).toEqual({ url: 'https://www.naukri.com/cloudgateway-apply/apply-services/v0/apply/saveCompanyApply?id=&file=261126503112&logstr=jdrestapi' });
  });

  it('gives Naukri\'s own "apply on company site" page, so the background can open and read it', () => {
    forgetOpenedAddress();
    noted('https://www.naukri.com/myapply/showAcp?file=281126014418&multiApplyResp=%7B%7D');
    expect(readOpenedAddress()).toEqual({ url: 'https://www.naukri.com/myapply/showAcp?file=281126014418&multiApplyResp=%7B%7D' });
  });

  it('gives nothing for a sister site, another Naukri page, an old address or no address', () => {
    forgetOpenedAddress();
    expect(readOpenedAddress()).toEqual({ url: '' });
    noted('https://www.ambitionbox.com/reviews/acme?utm_source=naukri');
    expect(readOpenedAddress()).toEqual({ url: '' });
    noted('https://www.naukri.com/mnjuser/homepage');
    expect(readOpenedAddress()).toEqual({ url: '' });
    forgetOpenedAddress();
    noted('https://careers.acme.com/job/1', 5 * 60_000);
    expect(readOpenedAddress()).toEqual({ url: '' });
  });
});

describe("the company link from Naukri's job data (no click on Naukri)", () => {
  it('reads applyRedirectUrl from the job data, with your login', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      jobDetails: { title: 'React Developer', applyRedirectUrl: 'https://acme.wd3.myworkdayjobs.com/careers/job/123', companyDetail: { websiteUrl: 'https://www.ambitionbox.com/x' } },
    }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(readJobApiCompanyLink('261126501544')).resolves.toBe('https://acme.wd3.myworkdayjobs.com/careers/job/123');
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/jobapi/v4/job/261126501544'), expect.objectContaining({ credentials: 'include' }));
    vi.unstubAllGlobals();
  });
  it('returns nothing (never a guess) when Naukri has no company link or refuses', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ jobDetails: { title: 'x' } }), { status: 200 })));
    await expect(readJobApiCompanyLink('261126501544')).resolves.toBe('');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('no', { status: 403 })));
    await expect(readJobApiCompanyLink('261126501544')).resolves.toBe('');
    await expect(readJobApiCompanyLink('not-a-job')).resolves.toBe('');
    vi.unstubAllGlobals();
  });
});
