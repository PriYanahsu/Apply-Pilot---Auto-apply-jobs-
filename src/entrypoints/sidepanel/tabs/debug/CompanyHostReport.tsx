/**
 * FILE: tabs/debug/CompanyHostReport.tsx
 * WHAT: Every company-site job grouped by website: which system it is (Workday, any website...), how many were
 *       applied, need you, failed or are still waiting, and the last reason. Shows which sites matter most and
 *       that no company site is silently skipped.
 * CALLED BY: tabs/DebugTab.tsx
 */
import { useLiveQuery } from 'dexie-react-hooks';
import { companyHostReport } from '../../../../company/policy';
import { db } from '../../../../db/database';
import { Section } from '../../ui';

export default function CompanyHostReport() {
  const rows = useLiveQuery(async () => companyHostReport(await db.jobs.toArray()));
  return (
    <Section title="Company sites by website" description="Every job that applies on a company website, grouped by site. Busiest first.">
      {!rows ? null : rows.length === 0 ? <p className="text-xs text-slate-500">No company-site jobs yet.</p> : (
        <div className="overflow-x-auto">
          <table className="w-full text-[11px]">
            <thead className="text-left text-slate-500">
              <tr><th className="pr-2 font-medium">Website</th><th className="pr-2 font-medium">System</th><th className="pr-1 font-medium" title="Total">All</th><th className="pr-1 font-medium" title="Applied">✓</th><th className="pr-1 font-medium" title="Needs you">?</th><th className="pr-1 font-medium" title="Failed">✗</th><th className="font-medium" title="Waiting">…</th></tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.host} className="border-t border-slate-100 align-top" title={row.lastReason}>
                  <td className="max-w-[130px] truncate py-1 pr-2 text-slate-800">{row.host}</td>
                  <td className="py-1 pr-2 text-slate-600">{row.system}</td>
                  <td className="py-1 pr-1">{row.total}</td>
                  <td className="py-1 pr-1 text-emerald-700">{row.applied}</td>
                  <td className="py-1 pr-1 text-amber-700">{row.needsAnswer}</td>
                  <td className="py-1 pr-1 text-red-600">{row.failed}</td>
                  <td className="py-1 text-purple-700">{row.waiting}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="mt-1 text-[10px] text-slate-400">Hover a row for its last reason.</p>
        </div>
      )}
    </Section>
  );
}
