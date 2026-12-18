import { useMemo, useState } from 'react'
import { motion } from 'motion/react'
import { Bus, FileText, HardHat, RefreshCw, Truck, Users } from 'lucide-react'
import { toast } from 'sonner'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, GlassCard, Label, Select, DataTable, Badge, PageHeader } from '@/components/shared'
import type { Column } from '@/components/shared'
import { payrollService } from '@/services/payroll.service'
import { formatDate } from '@/lib/utils'
import { GroupBox } from './GroupBox'
import { advancesColumn, arrearsColumn, extraFlags } from './salaryColumns'
import { calendarMonth, periodEnding } from '@/lib/payPeriod'
import { SalaryEditModal, salaryLock } from './SalaryEditModal'
import { usePermissions } from '@/lib/usePermissions'

// Pay Roll > Salary Report: every salary generated, for drivers, van drivers,
// helpers and staff. Drivers and helpers paid per duty run by pay period (21st
// of a month to the 20th of the next, keyed by the month it ends in); staff and
// everyone on Staff Attendance (van drivers, helpers switched on) by calendar
// month. Each row carries its own dates, so both read side by side. Four boxes
// hold each group's total; clicking one shows that group's table, with the
// columns its way of being paid uses. Edit changes the typed amounts;
// Regenerate works the salary out again from the latest trips / attendance.

type Kind = 'Driver' | 'Van Driver' | 'Helper' | 'Staff'
const KINDS: Kind[] = ['Driver', 'Staff', 'Van Driver', 'Helper']
const DUTY = 'Per duty · 21st to 20th', MONTH = 'Monthly salary · calendar month'
const BOXES: Record<Kind, { label: string; hint: string; from: string; icon: typeof Bus; color: string }> = {
  Driver: { label: 'Drivers', hint: DUTY, from: 'Salary Generation', icon: Bus, color: 'from-blue-500 to-indigo-500' },
  Staff: { label: 'Staff', hint: MONTH, from: 'Monthly Salaries', icon: Users, color: 'from-amber-400 to-orange-500' },
  'Van Driver': { label: 'VD (Van Drivers)', hint: MONTH, from: 'Monthly Salaries', icon: Truck, color: 'from-teal-400 to-cyan-500' },
  Helper: { label: 'Helpers', hint: DUTY, from: 'Salary Generation', icon: HardHat, color: 'from-violet-400 to-purple-500' },
}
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
// The dates a month stands for: the pay period, and the calendar month of those paid monthly.
const monthHint = (key: string, kind: '' | Kind) => {
  const [y, m] = key.split('-').map(Number)
  const duty = periodEnding(y, m).range, month = calendarMonth(y, m).range
  return kind === 'Staff' || kind === 'Van Driver' ? month : kind ? duty : `${duty} (staff, VD: ${month})`
}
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
    ...extraFlags(r),
    _kind: kindOf(r),
    _period: periodLabel(r),
    // Pending until Salary Payments posts it to a voucher; then the voucher's stage.
    _status: r.status === 'Paid' ? 'Paid' : r.voucher_status === null || r.voucher_status === undefined ? 'Not yet posted'
      : `Voucher ${['pending approval', 'approved', 'rejected'][Number(r.voucher_status)] ?? ''}`,
    _base: r.pay_type === 'monthly' ? Number(r.monthly_salary) || 0 : Number(r.rate) || 0,
  })), [data])

  // Periods present, latest first; a pay period and the calendar month that share a key sit together.
  const periods = useMemo(() => Array.from(new Set(all.map((r) => String(r.period)))).sort().reverse(), [all])
  const inMonth = useMemo(() => all.filter((r) => !period || String(r.period) === period), [all, period])
  const rows = useMemo(() => inMonth
    .filter((r) => !kind || r._kind === kind)
    .sort((a, b) => String(b.period).localeCompare(String(a.period)) || KINDS.indexOf(a._kind) - KINDS.indexOf(b._kind) || String(a.name).localeCompare(String(b.name))),
  [inMonth, kind])
  const boxes = KINDS.map((k) => { const list = inMonth.filter((r) => r._kind === k); return { kind: k, ...BOXES[k], count: list.length, total: sum(list, 'final_amount'), arrears: sum(list, 'arrears'), advances: sum(list, 'advances') } })

  const qc = useQueryClient()
  const { canEdit } = usePermissions()
  const [editing, setEditing] = useState<any | null>(null)
  const [picked, setPicked] = useState<any[]>([])
  const [progress, setProgress] = useState('')
  const reload = () => { for (const key of ['salary-report-all', 'salary-generated']) qc.invalidateQueries({ queryKey: [key] }) }
  const { mutate: updateSalary, isPending: updating } = useMutation({
    mutationFn: (body: any) => payrollService.updateGeneratedSalary(body),
    onSuccess: (res) => {
      if (res?.status !== 200) { toast.error(res?.message || 'Failed to update'); return }
      toast.success(res.message || 'Updated')
      setEditing(null)
      reload()
    },
    onError: () => toast.error('Server error'),
  })
  // The ticked salaries as they stand now, without paid ones and approved vouchers.
  const toRegenerate = rows.filter((r) => !salaryLock(r) && picked.some((p) => p.id === r.id))
  // One after another: each is worked out again on the server from its own period.
  const regenerate = async (list: any[]) => {
    if (!list.length || progress) return
    const who = list.length === 1 ? `${list[0].name}'s salary (${list[0]._period})` : `${list.length} salaries`
    if (!window.confirm(`Regenerate ${who} from the latest trips and attendance? Arrears, advances and remarks are kept.`)) return
    const failed: string[] = []
    for (let i = 0; i < list.length; i++) {
      setProgress(`${i + 1} of ${list.length}`)
      try {
        const res = await payrollService.updateGeneratedSalary({ id: list[i].id, refresh: true })
        if (res?.status !== 200) failed.push(res?.message || list[i].name)
      } catch { failed.push(`${list[i].name}: server error`) }
    }
    setProgress('')
    const done = list.length - failed.length
    if (done) toast.success(`${done} salar${done === 1 ? 'y' : 'ies'} regenerated`)
    if (failed.length) toast.error(`${failed.length} not regenerated. ${failed.slice(0, 3).join('; ')}`)
    reload()
  }
  // Which way of being paid the table shows; with no rows, the picked group's own.
  const hasMonthly = rows.length ? rows.some((r) => r.pay_type === 'monthly') : kind === 'Staff' || kind === 'Van Driver'
  const hasDuty = rows.length ? rows.some((r) => r.pay_type !== 'monthly') : !hasMonthly
  const only = (type: 'monthly' | 'duty', r: any, v: unknown) => (r.pay_type === 'monthly') === (type === 'monthly') && v !== null && v !== undefined ? Number(v) : <span className="text-slate-300">—</span>

  const columns: Column[] = [
    { label: 'Sl No', key: '_sl', align: 'center', render: (_v, _r, i) => <span className="text-sm text-slate-500">{i + 1}</span> },
    { label: 'Salary No', key: 'c_number', filterable: true, render: (v) => String(v ?? '') ? <span className="font-mono font-semibold">{String(v)}</span> : <span className="text-slate-300">—</span> },
    { label: 'Type', key: '_kind', filterable: true, render: (v) => kindBadge(String(v)) },
    { label: 'Name', key: 'name', filterable: true, render: (v, r: any) => <div><div className="font-bold text-slate-800">{String(v ?? '—')}</div><div className="text-[11px] text-slate-400">{r.id_number || ''}{r.designation ? ` · ${r.designation}` : ''}</div></div> },
    { label: 'Period', key: '_period', filterable: true, render: (v, r: any) => <div><div className="font-semibold text-slate-700 whitespace-nowrap">{String(v)}</div><div className="text-[11px] text-slate-400 whitespace-nowrap">{formatDate(r.fromdate)} – {formatDate(r.todate)}</div></div> },
    ...(hasDuty ? [{ label: 'Duties', key: 'duties', align: 'center', render: (v, row: any) => only('duty', row, v) }] as Column[] : []),
    ...(kind !== 'Staff' ? [{ label: 'Trips', key: 'trips', align: 'center', render: (v, row: any) => row.person_type === 'staff' ? <span className="text-slate-300">—</span> : row.pay_type === 'monthly' && row.target_trips ? `${Number(v)} / ${Number(row.target_trips)}` : Number(v) }] as Column[] : []),
    // Van drivers are paid on trips, so days present and leaves are staff's only.
    ...(hasMonthly && kind !== 'Van Driver' ? [
      { label: 'Present', key: 'present_days', align: 'center', render: (v, row: any) => only('monthly', row, row._kind === 'Van Driver' ? null : v) },
      { label: 'Leaves', key: 'absent_days', align: 'center', render: (v, row: any) => only('monthly', row, row._kind === 'Van Driver' ? null : v) },
    ] as Column[] : []),
    ...(hasMonthly ? [
      { label: 'Paid Days', key: 'paid_days', align: 'center', render: (v, row: any) => only('monthly', row, v) },
    ] as Column[] : []),
    { label: hasDuty && hasMonthly ? 'Rate / Monthly Salary' : hasMonthly ? 'Monthly Salary' : 'Rate / Duty', key: '_base', align: 'right', render: (v, r: any) => <span className="text-sm whitespace-nowrap">{rupees(v)}{r.pay_type === 'monthly' ? ' / month' : ' / duty'}</span> },
    { label: 'Earned', key: 'duty_amount', align: 'right', render: (v) => <span className="font-semibold">{rupees(v)}</span> },
    arrearsColumn('Arrears / Bonus'),
    advancesColumn('Advances / Deductions'),
    { label: 'Final', key: 'final_amount', align: 'right', render: (v) => <span className="font-extrabold text-emerald-700">{rupees(v)}</span> },
    { label: 'Status', key: '_status', filterable: true, render: (v, r: any) => <Badge variant={r.status === 'Paid' ? 'success' : String(r.c_number ?? '') ? 'info' : 'warning'}>{String(v)}</Badge> },
    { label: 'Payment Date', key: 'payment_date', render: (v) => v ? formatDate(v) : <span className="text-slate-300">—</span> },
  ]
  const footer = (list: any[]) => ({
    name: `${list.length} salar${list.length === 1 ? 'y' : 'ies'}`,
    duty_amount: rupees(sum(list, 'duty_amount')), _arrears: rupees(sum(list, 'arrears')),
    _advances: rupees(sum(list, 'advances')), final_amount: rupees(sum(list, 'final_amount')),
  })

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="space-y-5">
      <PageHeader title="Salary Report" subtitle="Generated salaries for drivers, van drivers, helpers and staff" />
      <GlassCard className="p-4" colorBar="bg-gradient-to-r from-emerald-400 to-teal-500">
        <div className="flex items-end gap-3 flex-wrap">
          <div className="w-full sm:w-[30rem]">
            <Label>Month</Label>
            <Select value={period} onChange={(e) => setPeriod(e.target.value)}>
              <option value="">All months</option>
              {periods.map((p) => <option key={p} value={p} data-hint={monthHint(p, kind)}>{monthName(p)}</option>)}
            </Select>
          </div>
        </div>
        <p className="text-xs text-slate-500 mt-3">
          Drivers and helpers paid per duty run by pay period: the 21st of the month before to the 20th (Dec = 21 Nov – 20 Dec).
          Staff, van drivers and others on Staff Attendance run by calendar month (Dec = 1 – 31 Dec). Each row shows its own dates.
        </p>
      </GlassCard>
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        {boxes.map((b) => (
          <GroupBox key={b.kind} label={b.label} total={rupees(b.total)} Icon={b.icon} color={b.color} active={kind === b.kind}
            note={b.count ? `${b.count} salar${b.count === 1 ? 'y' : 'ies'}` : `None generated yet (${b.from})`} hint={b.hint}
            details={[{ label: 'Arrears', value: rupees(b.arrears), className: 'text-emerald-700' }, { label: 'Advances', value: rupees(b.advances), className: 'text-red-600' }]}
            onClick={() => { setKind(kind === b.kind ? '' : b.kind); setColFilters({}); setPicked([]) }} />
        ))}
      </div>
      <DataTable
        key={`${kind}|${period}`}
        title={`${kind ? BOXES[kind].label : 'All Salaries'}${period ? `, ${monthName(period)}` : ''} (${rows.length})`}
        exportTitle={`Salary Report${kind ? ` - ${BOXES[kind].label}` : ''}`}
        icon={<FileText className="w-5 h-5 text-emerald-500" />}
        columns={columns}
        data={rows}
        loading={isLoading}
        actions={['edit', 'regenerate']}
        rowActionDisabled={(_a, r: any) => salaryLock(r) || (progress || updating ? 'Please wait' : undefined)}
        onAction={(action, r: any) => { if (action === 'edit') setEditing(r); else if (action === 'regenerate') regenerate([r]) }}
        selectable={canEdit}
        rowKey={(r: any) => String(r.id)}
        onSelectionChange={setPicked}
        selectionActions={
          <Button size="sm" onClick={() => regenerate(toRegenerate)} disabled={!!progress || !toRegenerate.length}>
            <RefreshCw className="w-4 h-4" /> {progress ? `Regenerating ${progress}…` : `Regenerate (${toRegenerate.length})`}
          </Button>
        }
        footer={footer}
        paginated pageSize={50}
        columnFilters={colFilters}
        onColumnFilterChange={(k, v) => setColFilters((f) => ({ ...f, [k]: v }))}
      />
      {editing && (
        <SalaryEditModal key={editing.id} row={editing} saving={updating} onSave={updateSalary} onClose={() => setEditing(null)}
          details={<><strong>{editing.name}</strong> · {BOXES[editing._kind as Kind].label} · {editing._period} · Earned <strong>{rupees(editing.duty_amount)}</strong></>} />
      )}
    </motion.div>
  )
}
