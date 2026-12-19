import type { Column } from '@/components/shared'
import { calendarMonth, periodEnding } from '@/lib/payPeriod'

// Pieces the salary tables share.

/** "Dec 2026 (21 Nov – 20 Dec)" as the month, with its dates small beside it. */
export const periodCell = (v: unknown) => {
  const [, month, range] = /^([^(]+) \(([^)]+)\)$/.exec(String(v ?? '')) ?? []
  return month
    ? <span className="whitespace-nowrap"><span className="font-bold text-slate-800">{month}</span> <span className="text-[11px] text-slate-400">{range}</span></span>
    : <span className="font-bold text-slate-800">{String(v ?? '')}</span>
}

const rupees = (v: unknown) => `₹${(Math.round((Number(v) || 0) * 100) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

/** What the Arrears and Advances columns filter on; goes into each row. */
export const extraFlags = (r: any) => ({
  _arrears: Number(r.arrears) ? 'With arrears' : 'No arrears',
  _advances: Number(r.advances) ? 'With advances' : 'No advances',
})
const choices = (what: string) => [`With ${what}`, `No ${what}`].map((o) => ({ label: o, value: o }))
export const arrearsColumn = (label: string): Column => ({
  label, key: '_arrears', align: 'right', filterable: true, filterOptions: choices('arrears'),
  render: (_v, r: any) => Number(r.arrears) ? <span className="text-emerald-700">+{rupees(r.arrears)}</span> : <span className="text-slate-300">—</span>,
})
export const advancesColumn = (label: string): Column => ({
  label, key: '_advances', align: 'right', filterable: true, filterOptions: choices('advances'),
  render: (_v, r: any) => Number(r.advances) ? <span className="text-red-600">−{rupees(r.advances)}</span> : <span className="text-slate-300">—</span>,
})

/** Bus Driver / Helper / Van Driver / Staff. */
export const salaryKind = (r: any) => r.person_type === 'staff' ? 'Staff' : r.person_type === 'helper' ? 'Helper' : Number(r.is_van) === 1 || r.pay_type === 'monthly' ? 'Van Driver' : 'Bus Driver'

/** "Dec 2026 (21 Nov – 20 Dec)" for a pay period, "Dec 2026 (1 – 31 Dec)" for a calendar month. */
export const salaryPeriodLabel = (r: any) => {
  const [y, m] = String(r.period ?? '').split('-').map(Number)
  if (!y || !m) return String(r.period ?? '')
  // Van drivers are paid monthly on the 21st-to-20th period; each row carries its own dates.
  const p = r.pay_type === 'monthly' && String(r.fromdate ?? '').slice(8, 10) !== '21' ? calendarMonth(y, m) : periodEnding(y, m)
  return `${p.month} (${p.range})`
}

/** The group a salary was moved to Salary Payables in (everyone ticked together shares one). */
export const groupColumn: Column = {
  label: 'Group ID', key: 'batch_no', filterable: true, ownRefRender: true,
  render: (v) => v ? <span className="font-mono font-bold text-indigo-700 whitespace-nowrap">{String(v)}</span> : <span className="text-slate-300">—</span>,
}
