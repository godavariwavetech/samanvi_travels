import { useMemo, useState } from 'react'
import { motion } from 'motion/react'
import { FileText } from 'lucide-react'
import { useQuery } from '@tanstack/react-query'
import { GlassCard, Label, Select, DataTable, Badge, PageHeader } from '@/components/shared'
import type { Column } from '@/components/shared'
import { payrollService } from '@/services/payroll.service'
import { formatDate } from '@/lib/utils'

// Pay Roll > Salary Report: every salary generated, for drivers, van drivers,
// helpers and staff. Drivers and helpers paid per duty run by pay period (21st
// of a month to the 20th of the next, keyed by the month it ends in); staff and
// everyone on Staff Attendance (van drivers, helpers switched on) by calendar
// month. Each row carries its own dates, so both read side by side.

type Kind = 'Driver' | 'Van Driver' | 'Helper' | 'Staff'
const KINDS: Kind[] = ['Driver', 'Van Driver', 'Helper', 'Staff']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

const kindOf = (r: any): Kind => r.person_type === 'staff' ? 'Staff'
  : r.person_type === 'helper' ? 'Helper'
  : r.pay_type === 'monthly' || Number(r.is_van) ? 'Van Driver' : 'Driver'
const kindBadge = (k: string) => <Badge variant={k === 'Driver' ? 'info' : k === 'Van Driver' ? 'teal' : k === 'Helper' ? 'purple' : 'slate'}>{k}</Badge>
const money = (v: unknown) => Math.round((Number(v) || 0) * 100) / 100
const rupees = (v: unknown) => `₹${money(v).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
const monthName = (key: string) => { const [y, m] = key.split('-').map(Number); return `${MONTHS[m - 1]} ${y}` }
// "Dec 2026 period (21 Nov – 20 Dec 2026)" or "Dec 2026 (calendar month)".
const periodLabel = (r: any) => r.pay_type === 'monthly' ? `${monthName(r.period)} (month)` : `${monthName(r.period)} period`
const sum = (rows: any[], k: string) => money(rows.reduce((s, r) => s + (Number(r[k]) || 0), 0))

export default function SalaryReportPage() {
  const [kind, setKind] = useState<'' | Kind>('')
  const [period, setPeriod] = useState('')
  const [colFilters, setColFilters] = useState<Record<string, string[]>>({})

  const { data, isLoading } = useQuery({
    queryKey: ['salary-report-all'],
    queryFn: () => payrollService.getGeneratedSalaries({ plain: 1 }),
  })

  const all = useMemo(() => ((data?.data ?? []) as any[]).map((r) => ({
    ...r,
    _kind: kindOf(r),
    _period: periodLabel(r),
    // Pending until Salary Payments posts it to a voucher; then the voucher's stage.
    _status: r.status === 'Paid' ? 'Paid' : r.voucher_status === null || r.voucher_status === undefined ? 'Not yet posted'
      : `Voucher ${['pending approval', 'approved', 'rejected'][Number(r.voucher_status)] ?? ''}`,
    // Trips / duties for per-duty pay, present days for attendance pay.
    _work: r.pay_type === 'monthly'
      ? `${r.present_days ?? 0} present${r.person_type === 'driver' ? ` · ${r.trips ?? 0} trips` : ''}`
      : `${r.duties ?? 0} duties · ${r.trips ?? 0} trips`,
    _base: r.pay_type === 'monthly' ? Number(r.monthly_salary) || 0 : Number(r.rate) || 0,
  })), [data])

  // Periods present, latest first; a pay period and the calendar month that share a key sit together.
  const periods = useMemo(() => Array.from(new Set(all.map((r) => String(r.period)))).sort().reverse(), [all])
  const rows = useMemo(() => all
    .filter((r) => (!kind || r._kind === kind) && (!period || String(r.period) === period))
    .sort((a, b) => String(b.period).localeCompare(String(a.period)) || KINDS.indexOf(a._kind) - KINDS.indexOf(b._kind) || String(a.name).localeCompare(String(b.name))),
  [all, kind, period])

  const columns: Column[] = [
    { label: 'Sl No', key: '_sl', align: 'center', render: (_v, _r, i) => <span className="text-sm text-slate-500">{i + 1}</span> },
    { label: 'Salary No', key: 'c_number', filterable: true, render: (v) => String(v ?? '') ? <span className="font-mono font-semibold">{String(v)}</span> : <span className="text-slate-300">—</span> },
    { label: 'Type', key: '_kind', filterable: true, render: (v) => kindBadge(String(v)) },
    { label: 'Name', key: 'name', filterable: true, render: (v, r: any) => <div><div className="font-bold text-slate-800">{String(v ?? '—')}</div><div className="text-[11px] text-slate-400">{r.id_number || ''}{r.designation ? ` · ${r.designation}` : ''}</div></div> },
    { label: 'Period', key: '_period', filterable: true, render: (v, r: any) => <div><div className="font-semibold text-slate-700 whitespace-nowrap">{String(v)}</div><div className="text-[11px] text-slate-400 whitespace-nowrap">{formatDate(r.fromdate)} – {formatDate(r.todate)}</div></div> },
    { label: 'Work', key: '_work', render: (v) => <span className="text-sm whitespace-nowrap">{String(v)}</span> },
    { label: 'Rate / Monthly Salary', key: '_base', align: 'right', render: (v, r: any) => <span className="text-sm whitespace-nowrap">{rupees(v)}{r.pay_type === 'monthly' ? ' / month' : ' / duty'}</span> },
    { label: 'Earned', key: 'duty_amount', align: 'right', render: (v) => <span className="font-semibold">{rupees(v)}</span> },
    { label: 'Arrears / Bonus', key: 'arrears', align: 'right', render: (v) => Number(v) ? <span className="text-emerald-700">+{rupees(v)}</span> : <span className="text-slate-300">—</span> },
    { label: 'Advances / Deductions', key: 'advances', align: 'right', render: (v) => Number(v) ? <span className="text-red-600">−{rupees(v)}</span> : <span className="text-slate-300">—</span> },
    { label: 'Final', key: 'final_amount', align: 'right', render: (v) => <span className="font-extrabold text-emerald-700">{rupees(v)}</span> },
    { label: 'Status', key: '_status', filterable: true, render: (v, r: any) => <Badge variant={r.status === 'Paid' ? 'success' : String(r.c_number ?? '') ? 'info' : 'warning'}>{String(v)}</Badge> },
    { label: 'Payment Date', key: 'payment_date', render: (v) => v ? formatDate(v) : <span className="text-slate-300">—</span> },
  ]
  const footer = (list: any[]) => ({
    name: `${list.length} salar${list.length === 1 ? 'y' : 'ies'}`,
    duty_amount: rupees(sum(list, 'duty_amount')), arrears: rupees(sum(list, 'arrears')),
    advances: rupees(sum(list, 'advances')), final_amount: rupees(sum(list, 'final_amount')),
  })

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="space-y-5">
      <PageHeader title="Salary Report" subtitle="Generated salaries for drivers, van drivers, helpers and staff" />
      <GlassCard className="p-4" colorBar="bg-gradient-to-r from-emerald-400 to-teal-500">
        <div className="flex items-end gap-3 flex-wrap">
          <div>
            <Label>Type</Label>
            <Select value={kind} onChange={(e) => setKind(e.target.value as '' | Kind)}>
              <option value="">All</option>
              {KINDS.map((k) => <option key={k} value={k}>{k === 'Driver' ? 'Drivers (bus)' : `${k}s`}</option>)}
            </Select>
          </div>
          <div>
            <Label>Month</Label>
            <Select value={period} onChange={(e) => setPeriod(e.target.value)}>
              <option value="">All months</option>
              {periods.map((p) => <option key={p} value={p}>{monthName(p)}</option>)}
            </Select>
          </div>
        </div>
        <p className="text-xs text-slate-500 mt-3">
          Drivers and helpers paid per duty run by pay period: the 21st of the month before to the 20th (Dec = 21 Nov – 20 Dec).
          Staff, van drivers and others on Staff Attendance run by calendar month (Dec = 1 – 31 Dec). Each row shows its own dates.
        </p>
      </GlassCard>
      <DataTable
        title={`Salary Report (${rows.length})`}
        icon={<FileText className="w-5 h-5 text-emerald-500" />}
        columns={columns}
        data={rows}
        loading={isLoading}
        actions={[]}
        footer={footer}
        paginated pageSize={50}
        columnFilters={colFilters}
        onColumnFilterChange={(k, v) => setColFilters((f) => ({ ...f, [k]: v }))}
      />
    </motion.div>
  )
}
