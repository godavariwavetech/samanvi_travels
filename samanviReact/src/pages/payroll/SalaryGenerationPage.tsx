import { useMemo, useRef, useState, type ReactNode } from 'react'
import { Link } from 'react-router'
import { motion } from 'motion/react'
import { Calculator, Search, Users, TrendingUp, Wallet, PauseCircle, CalendarRange, History, AlertTriangle, Bell, FileCheck2, RefreshCw, X, Save } from 'lucide-react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { GlassCard, Button, Select, Label, Input, DataTable, Badge, PageHeader, FormModal, useEditReason, TopNavTabs } from '@/components/shared'
import type { Column } from '@/components/shared'
import { payrollService } from '@/services/payroll.service'
import { formatDate, formatDateTime } from '@/lib/utils'

import { periodEnding, recentPeriods } from '@/lib/payPeriod'
import { GeneratedSwitch, SalaryPostBar, canPost, voucherCell } from './SalaryPostBar'
import { SalaryVouchers, useSalaryVouchers } from './SalaryVouchers'
import { PersonDutiesModal, type DutiesTarget } from './PersonDutiesModal'

const rupees = (v: unknown) => `₹${Number(v ?? 0).toLocaleString('en-IN')}`

// "VD" in a driver's name marks a van driver (e.g. "VD Karre Babu").
const roleLabel = (r: any) => r.person_type === 'helper' ? 'Helper' : r.is_van ? 'Van Driver' : 'Bus Driver'
const roleBadge = (label: string) => <Badge variant={label === 'Helper' ? 'purple' : label === 'Van Driver' ? 'teal' : 'info'}>{label}</Badge>
// Clicking a name opens that person's duties for the period (set by the page).
const dutiesOpener: { current: ((r: any) => void) | null } = { current: null }
const employeeCell = (name: unknown, r: any, extra?: ReactNode) => (
  <span className="font-bold text-slate-800">
    <button type="button" title="Show this person's duties for the period"
      onClick={(e) => { e.stopPropagation(); dutiesOpener.current?.(r) }}
      className="font-bold text-blue-700 underline decoration-dotted underline-offset-2 hover:text-blue-900 text-left">
      {String(name ?? '—')}
    </button>
    {r.is_van ? <span className="ml-2"><Badge variant="teal">VD · Van</Badge></span> : null}
    {extra}
  </span>
)
const money = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0 }
const personKey = (r: any) => `${r.person_type}|${r.person_id}`

export interface SalaryInputs { arrears: string; advances: string; remarks: string }
const blankInputs: SalaryInputs = { arrears: '', advances: '', remarks: '' }

function sheetColumns(inputs: Record<string, SalaryInputs>, setInput: (key: string, field: keyof SalaryInputs, value: string) => void, generatedRef: Record<string, string>): Column[] {
  const amountBox = (r: any, field: 'arrears' | 'advances') => {
    const key = personKey(r)
    if (generatedRef[key]) return <span className="text-slate-300">—</span>
    return (
      <Input type="number" min={0} step="1" className="h-9 w-28 text-right" placeholder="0"
        value={inputs[key]?.[field] ?? ''} onChange={(e) => setInput(key, field, e.target.value)} />
    )
  }
  return [
    { label: 'Sl No', key: '_idx', align: 'center', render: (_v, _r, i) => <span className="text-sm text-slate-500">{i + 1}</span> },
    { label: 'ID', key: 'id_number', filterable: true, render: (v) => <span className="font-mono text-xs text-slate-600">{String(v || '—')}</span> },
    {
      label: 'Employee', key: 'name', filterable: true,
      render: (v, r: any) => employeeCell(v, r, <>
        {r._changed > 0 && <span title="Crew changed on some of this person's trips - see Crew Changes below" className="ml-2"><Badge variant="warning">Changed</Badge></span>}
        {generatedRef[personKey(r)] && <span title={generatedRef[personKey(r)].includes('Changed') ? 'Trips changed after this salary was made - see the Changed After Generation tab' : 'Already in Salary Payments for this period'} className="ml-2"><Badge variant={generatedRef[personKey(r)].includes('Changed') ? 'danger' : 'success'}>{generatedRef[personKey(r)]}</Badge></span>}
      </>),
    },
    { label: 'Role', key: 'role_label', filterable: true, render: (v) => roleBadge(String(v)) },
    { label: 'Trips', key: 'trips', align: 'center', filterable: true, render: (v) => <span className="font-bold text-blue-700">{String(v ?? 0)}</span> },
    { label: 'Driver 1', key: 'driver1_count', align: 'center', filterable: true, render: (v, r: any) => r.person_type === 'driver' ? String(v ?? 0) : <span className="text-slate-300">—</span> },
    { label: 'Driver 2', key: 'driver2_count', align: 'center', filterable: true, render: (v, r: any) => r.person_type === 'driver' ? String(v ?? 0) : <span className="text-slate-300">—</span> },
    { label: 'Duties', key: 'totalduties', align: 'center', filterable: true, render: (v) => <span className="font-bold">{String(v ?? 0)}</span> },
    { label: 'Halts', key: 'halts', align: 'center', filterable: true, render: (v) => <span className={Number(v) > 0 ? 'font-semibold text-amber-600' : 'text-slate-400'}>{String(v ?? 0)}</span> },
    { label: 'Rate / Duty (₹)', key: 'rate', align: 'right', filterable: true, render: (v) => <span className="text-slate-600">{rupees(v)}</span> },
    { label: 'Duty Amount (₹)', key: 'amount', align: 'right', filterable: true, render: (v) => <span className="font-bold text-slate-800">{rupees(v)}</span> },
    { label: 'Arrears / Bonus (₹)', key: '_arrears', align: 'right', render: (_v, r: any) => amountBox(r, 'arrears') },
    { label: 'Advances / Deductions (₹)', key: '_advances', align: 'right', render: (_v, r: any) => amountBox(r, 'advances') },
    {
      label: 'Remarks', key: '_remarks',
      render: (_v, r: any) => {
        const key = personKey(r)
        if (generatedRef[key]) return <span className="text-slate-300">—</span>
        return <Input className="h-9 w-48" placeholder="Remarks" value={inputs[key]?.remarks ?? ''} onChange={(e) => setInput(key, 'remarks', e.target.value)} />
      },
    },
    { label: 'Final Amount (₹)', key: 'final_amount', align: 'right', render: (v) => <span className={`font-extrabold ${Number(v) < 0 ? 'text-red-600' : 'text-emerald-600'}`}>{rupees(v)}</span> },
  ]
}

const statusBadge = (v: unknown) => <Badge variant={v === 'Paid' ? 'success' : v === 'Pending' ? 'warning' : 'info'}>{String(v || 'Generated')}</Badge>

const sumOf = (rows: any[], key: string) => rows.reduce((s, r) => s + (Number(r[key]) || 0), 0)

// Totals of the rows left after the column filters, under each number column.
const sheetFooter = (rows: any[]) => ({
  _idx: 'Total',
  driver1_count: sumOf(rows.filter((r) => r.person_type === 'driver'), 'driver1_count'),
  driver2_count: sumOf(rows.filter((r) => r.person_type === 'driver'), 'driver2_count'),
  trips: sumOf(rows, 'trips'),
  totalduties: sumOf(rows, 'totalduties'),
  halts: sumOf(rows, 'halts'),
  amount: rupees(sumOf(rows, 'amount')),
  _arrears: rupees(sumOf(rows, 'arrears')),
  _advances: rupees(sumOf(rows, 'advances')),
  final_amount: <span className="text-emerald-700">{rupees(sumOf(rows, 'final_amount'))}</span>,
})

const generatedFooter = (rows: any[]) => ({
  _idx: 'Total',
  trips: sumOf(rows, 'trips'),
  duties: sumOf(rows, 'duties'),
  halts: sumOf(rows, 'halts'),
  duty_amount: rupees(sumOf(rows, 'duty_amount')),
  arrears: rupees(sumOf(rows, 'arrears')),
  advances: rupees(sumOf(rows, 'advances')),
  final_amount: <span className="text-emerald-700">{rupees(sumOf(rows, 'final_amount'))}</span>,
})

const periodLabel = (key: string) => {
  const [y, m] = key.split('-').map(Number)
  return y && m ? periodEnding(y, m).label : key
}

const monthCols: Column[] = [
  { label: 'Sl No', key: '_idx', align: 'center', render: (_v, _r, i) => <span className="text-sm text-slate-500">{i + 1}</span> },
  { label: 'Pay Period', key: 'period_label', filterable: true, render: (v) => <span className="font-bold text-slate-800">{String(v)}</span> },
  { label: 'Drivers', key: 'drivers', align: 'center' },
  { label: 'Helpers', key: 'helpers', align: 'center' },
  { label: 'Driver 1', key: 'driver1_count', align: 'center' },
  { label: 'Driver 2', key: 'driver2_count', align: 'center' },
  { label: 'Helper Duties', key: 'helper_duties', align: 'center' },
  { label: 'Total Duties', key: 'totalduties', align: 'center', render: (v) => <span className="font-bold">{String(v ?? 0)}</span> },
  { label: 'Halts', key: 'halts', align: 'center', render: (v) => <span className={Number(v) > 0 ? 'font-semibold text-amber-600' : 'text-slate-400'}>{String(v ?? 0)}</span> },
  { label: 'Duty Amount (₹)', key: 'amount', align: 'right', render: (v) => <span className="font-extrabold text-emerald-600">{rupees(v)}</span> },
  { label: 'Crew Changes', key: 'changed_trips', align: 'center', render: (v) => Number(v) > 0 ? <Badge variant="warning">{`${v} trip${Number(v) === 1 ? '' : 's'}`}</Badge> : <span className="text-slate-300">—</span> },
]

const changeCols: Column[] = [
  { label: 'Sl No', key: '_idx', align: 'center', render: (_v, _r, i) => <span className="text-sm text-slate-500">{i + 1}</span> },
  { label: 'Trip Ref', key: 'c_number', filterable: true },
  { label: 'Trip Date', key: 'trip_date', render: (v) => formatDate(v as string) },
  { label: 'Bus No', key: 'bus_no', filterable: true },
  { label: 'Role', key: 'role', filterable: true, render: (v) => <Badge variant={String(v).startsWith('Driver') ? 'info' : 'purple'}>{String(v)}</Badge> },
  { label: 'Was', key: 'from', filterable: true, render: (v) => <span className="text-rose-600 line-through decoration-rose-300">{String(v || '—')}</span> },
  { label: 'Now', key: 'to', filterable: true, render: (v) => <span className="font-semibold text-emerald-700">{String(v || '—')}</span> },
  { label: 'Changed By', key: 'changed_by_name', filterable: true },
  { label: 'Changed At', key: 'changed_at', render: (v) => formatDateTime(v as string) },
]

const norm = (v: unknown) => String(v ?? '').trim().replace(/\s+/g, ' ').toLowerCase()

const monthFooter = (rows: any[]) => ({
  _idx: 'Total',
  driver1_count: sumOf(rows, 'driver1_count'),
  driver2_count: sumOf(rows, 'driver2_count'),
  changed_trips: sumOf(rows, 'changed_trips'),
  helper_duties: sumOf(rows, 'helper_duties'),
  totalduties: sumOf(rows, 'totalduties'),
  halts: sumOf(rows, 'halts'),
  amount: <span className="text-emerald-700">{rupees(sumOf(rows, 'amount'))}</span>,
})

const generatedCols: Column[] = [
  { label: 'Sl No', key: '_idx', align: 'center', render: (_v, _r, i) => <span className="text-sm text-slate-500">{i + 1}</span> },
  { label: 'Pay Period', key: 'period_label', filterable: true },
  {
    label: 'Employee', key: 'name', filterable: true,
    render: (v, r: any) => employeeCell(v, r, r.needs_attention
      ? <span className="ml-2" title="Trips changed after this salary was generated"><Badge variant="danger">Changed</Badge></span> : null),
  },
  { label: 'Role', key: 'role_label', filterable: true, render: (v) => roleBadge(String(v)) },
  { label: 'Trips', key: 'trips', align: 'center', render: (v) => <span className="font-bold text-blue-700">{String(v ?? 0)}</span> },
  { label: 'Duties', key: 'duties', align: 'center' },
  { label: 'Halts', key: 'halts', align: 'center' },
  { label: 'Duty Amount (₹)', key: 'duty_amount', align: 'right', render: (v) => rupees(v) },
  { label: 'Arrears / Bonus (₹)', key: 'arrears', align: 'right', render: (v) => Number(v) ? <span className="text-emerald-700">+{rupees(v)}</span> : <span className="text-slate-300">—</span> },
  { label: 'Advances / Deductions (₹)', key: 'advances', align: 'right', render: (v) => Number(v) ? <span className="text-red-600">−{rupees(v)}</span> : <span className="text-slate-300">—</span> },
  { label: 'Final Amount (₹)', key: 'final_amount', align: 'right', render: (v) => <span className="font-extrabold text-emerald-600">{rupees(v)}</span> },
  { label: 'Debit Ledger', key: 'debit_ledger_name', filterable: true, render: (v) => v ? String(v) : <span className="text-slate-300">—</span> },
  { label: 'Credit Ledger', key: 'credit_ledger_name', filterable: true, render: (v) => v ? String(v) : <span className="text-slate-300">—</span> },
  { label: 'Payment Date', key: 'payment_date', filterable: true, render: (v) => v ? formatDate(String(v)) : <span className="text-slate-300">—</span> },
  { label: 'Voucher', key: 'voucher_label', filterable: true, ownRefRender: true, render: voucherCell },
  { label: 'Remarks', key: 'remarks', render: (v) => v ? <span className="text-xs text-slate-600">{String(v)}</span> : <span className="text-slate-300">—</span> },
  { label: 'Status', key: 'status', filterable: true, render: (v, r: any) => <div>{statusBadge(v)}{r.paid_at && <div className="text-[10px] text-slate-400 mt-0.5">{r.paid_by_name} · {formatDateTime(r.paid_at)}</div>}</div> },
  { label: 'Generated', key: 'generated_by_name', filterable: true, render: (v, r: any) => <div className="text-xs"><div className="font-medium text-slate-700">{String(v ?? '—')}</div><div className="text-slate-400">{formatDateTime(r.generated_at)}</div></div> },
]

// What changed on a generated salary since it was generated (or last
// refreshed): the counts and amount then vs now, and each crew edit on the
// period's trips that took this person off or put them on a trip.
function changeColumn(onRefresh: (r: any) => void, busy: boolean): Column {
  return {
    label: 'Change After Generation', key: 'change_status', filterable: true,
    render: (_v, r: any) => {
      if (!r.needs_attention) return <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-600">✔ No change</span>
      const diff = (label: string, was: unknown, now: unknown, money?: boolean) => String(was) === String(now) ? null : (
        <div className="text-xs"><span className="text-slate-500">{label}:</span>{' '}
          <span className="line-through text-rose-500">{money ? rupees(was) : String(was)}</span> → <span className="font-bold text-emerald-700">{money ? rupees(now) : String(now)}</span></div>
      )
      return (
        <div className="min-w-[16rem] rounded-lg border border-red-200 bg-red-50 px-2.5 py-1.5 space-y-0.5">
          <div className="flex items-center justify-between gap-2">
            <Badge variant="danger">Changed</Badge>
            {r.status !== 'Paid' ? (
              <button className="inline-flex items-center gap-1 text-xs font-semibold text-blue-700 hover:underline disabled:opacity-50" disabled={busy}
                onClick={() => onRefresh(r)} title="Take the latest trips into this salary">
                <RefreshCw className="w-3 h-3" /> Refresh
              </button>
            ) : <span className="text-[10px] font-semibold text-red-700">Already paid – adjust next period</span>}
          </div>
          {r.counts_changed && <>
            {diff('Duties', Number(r.duties), Number(r.live_duties))}
            {diff('Halts', Number(r.halts), Number(r.live_halts))}
            {diff('Duty Amount', Number(r.duty_amount), Number(r.live_amount), true)}
          </>}
          {(r.edits_after ?? []).map((e: any, i: number) => (
            <div key={i} className="text-xs text-slate-700">
              <span className="font-mono font-semibold">{e.c_number}</span> {e.role}: <span className="line-through text-rose-500">{e.from || '—'}</span> → <span className="font-semibold text-emerald-700">{e.to || '—'}</span>
              <span className="text-slate-400"> · {e.changed_by_name} {formatDateTime(e.changed_at)}</span>
            </div>
          ))}
        </div>
      )
    },
  }
}

export default function SalaryGenerationPage() {
  const qc = useQueryClient()
  const periods = useMemo(recentPeriods, [])
  const [filter, setFilter] = useState({ period: periods[0].key, role: '' })
  const [applied, setApplied] = useState<{ fromdate: string; todate: string; role: string; label: string; key: string } | null>(null)
  const [dutiesFor, setDutiesFor] = useState<DutiesTarget | null>(null)
  // Sheet rows use the period on screen; a generated salary carries its own.
  dutiesOpener.current = (r: any) => {
    const from = String(r.fromdate || applied?.fromdate || '').slice(0, 10)
    const to = String(r.todate || applied?.todate || '').slice(0, 10)
    if (!from || !to || !r.person_id) return
    setDutiesFor({ person_type: r.person_type, person_id: r.person_id, name: String(r.name ?? ''), role_label: r.role_label,
      fromdate: from, todate: to, period_label: r.period_label || applied?.label })
  }
  const [columnFilters, setColumnFilters] = useState<Record<string, string[]>>({})
  const [monthFilters, setMonthFilters] = useState<Record<string, string[]>>({})
  const [generatedFilters, setGeneratedFilters] = useState<Record<string, string[]>>({})
  const [genPeriod, setGenPeriod] = useState<string>('')
  const [tab, setTab] = useState<string>('Salary Sheet')
  const [inputs, setInputs] = useState<Record<string, SalaryInputs>>({})
  const [picked, setPicked] = useState<any[]>([])
  const [editing, setEditing] = useState<any | null>(null)
  const [editForm, setEditForm] = useState<SalaryInputs>(blankInputs)
  const editReason = useEditReason(!!editing)

  const selected = periods.find((p) => p.key === filter.period) ?? periods[0]

  const { data: ratesRes } = useQuery({ queryKey: ['duty-rates'], queryFn: () => payrollService.getDutyRates() })
  const rates = ratesRes?.data ?? {}

  // Van drivers (VD) are paid monthly, on their own page: never on this sheet.
  const serverRole = (role: string) => role
  const { data, isLoading } = useQuery({
    queryKey: ['salary-gen', applied],
    queryFn: () => payrollService.getSalaryReport(applied ? { ...applied, role: serverRole(applied.role) } : applied),
    enabled: !!applied,
  })

  // Month-wise report: every pay period up to the running one, drivers and
  // helpers, whatever period / role is picked above. Shown from the start.
  const monthRange = useMemo(() => ({ fromdate: '2000-01-01', todate: periods[0].todate, role: '' }), [periods])
  const { data: monthData, isLoading: monthLoading } = useQuery({
    queryKey: ['salary-monthly', monthRange],
    queryFn: () => payrollService.getSalaryMonthly(monthRange),
  })

  // Every generated salary (all periods), each compared by the server with the
  // live sheet and with crew edits made after it was generated.
  const { data: genData, isLoading: genLoading } = useQuery({
    queryKey: ['salary-generated'],
    queryFn: () => payrollService.getGeneratedSalaries({ pay_type: 'duty' }),
  })
  const generated: any[] = useMemo(() => (genData?.data ?? []).map((r: any) => ({
    ...r,
    is_van: !!Number(r.is_van),
    role_label: roleLabel({ ...r, is_van: !!Number(r.is_van) }),
    period_label: periodLabel(String(r.period)),
    voucher_label: r.voucher_status === null || r.voucher_status === undefined ? '' : `${r.c_number} · ${['Pending approval', 'Approved', 'Rejected'][Number(r.voucher_status)] ?? ''}`,
    change_status: r.needs_attention ? 'Changed' : 'No change',
  })), [genData])
  const attention = generated.filter((r) => r.needs_attention)
  const shownGenerated = genPeriod ? generated.filter((r) => r.period === genPeriod) : generated
  const genPeriods = Array.from(new Set(generated.map((r) => String(r.period)))).sort().reverse()

  // Crew changes (Driver 1 / Driver 2 / Helper) on the period's approved trips.
  const { data: changeData, isLoading: changesLoading } = useQuery({
    queryKey: ['salary-changes', applied],
    queryFn: () => payrollService.getSalaryChanges(applied),
    enabled: !!applied,
  })
  const changes: any[] = useMemo(() => {
    const role = serverRole(applied?.role ?? '')
    return (changeData?.data ?? []).flatMap((c: any) => (c.changes ?? [])
      .filter((p: any) => !role || (role === 'driver' ? p.role.startsWith('Driver') : p.role === 'Helper'))
      .map((p: any) => ({ ...c, ...p })))
  }, [changeData, applied])
  const changedTrips = new Set(changes.map((c) => c.c_number)).size
  const months: any[] = useMemo(
    () => (monthData?.data ?? []).map((r: any) => ({ ...r, period_label: periodLabel(String(r.period)) })),
    [monthData],
  )

  // Employees already generated for the sheet's period: their S number.
  const generatedRef: Record<string, string> = useMemo(() => {
    const out: Record<string, string> = {}
    if (applied) generated.filter((g) => g.period === applied.key).forEach((g) => { out[personKey(g)] = (g.c_number ? `Generated ${g.c_number}` : 'In Salary Payments') + (g.needs_attention ? ' · Changed' : '') })
    return out
  }, [generated, applied])

  // Names a crew change took off or put on a trip, by role kind, so the
  // affected employees carry a "Changed" mark.
  const list: any[] = useMemo(() => {
    const touched = new Map<string, number>()
    for (const c of changes) {
      const kind = c.role === 'Helper' ? 'helper' : 'driver'
      for (const n of [c.from, c.to]) {
        const k = `${kind}|${norm(n)}`
        touched.set(k, (touched.get(k) ?? 0) + 1)
      }
    }
    return (data?.data ?? [])
      // People on Staff Attendance are paid on Monthly Salaries.
      .filter((r: any) => !r.is_van && !r.is_monthly)
      .map((r: any) => {
        const inp = inputs[personKey(r)] ?? blankInputs
        const arrears = money(inp.arrears), advances = money(inp.advances)
        return {
          ...r,
          role_label: roleLabel(r),
          trips: Number(r.trips) || 0,
          arrears, advances,
          final_amount: money((Number(r.amount) || 0) + arrears - advances),
          _changed: (touched.get(`${r.person_type}|${norm(r.name)}`) ?? 0) + (norm(r.dl_name) !== norm(r.name) ? touched.get(`${r.person_type}|${norm(r.dl_name)}`) ?? 0 : 0),
        }
      })
  }, [data, changes, inputs, applied])

  const setInput = (key: string, field: keyof SalaryInputs, value: string) =>
    setInputs((prev) => ({ ...prev, [key]: { ...(prev[key] ?? blankInputs), [field]: value } }))
  const columns = useMemo(() => sheetColumns(inputs, setInput, generatedRef), [inputs, generatedRef])

  const totalAmount = list.reduce((s, r) => s + (Number(r.final_amount) || 0), 0)
  const totalDuties = list.reduce((s, r) => s + (Number(r.totalduties) || 0), 0)
  const totalTrips = list.reduce((s, r) => s + (Number(r.trips) || 0), 0)
  const totalHalts = list.reduce((s, r) => s + (Number(r.halts) || 0), 0)

  const handleGenerate = () => {
    setColumnFilters({})
    setInputs({})
    setApplied({ fromdate: selected.fromdate, todate: selected.todate, role: filter.role, label: selected.label, key: selected.key })
    setGenPeriod(selected.key)
    setTab('Salary Sheet')
  }

  const { vouchers, loading: vouchersLoading } = useSalaryVouchers('duty')
  const [postPicked, setPostPicked] = useState<any[]>([])
  // The ticked payments as they stand now (an edit after ticking included).
  const [showDone, setShowDone] = useState(false)
  const toGenerate = shownGenerated.filter(canPost)
  const paymentRows = showDone ? shownGenerated.filter((r) => !canPost(r)) : toGenerate
  const postRows = toGenerate.filter((r) => postPicked.some((p) => p.id === r.id))
  const refreshGenerated = () => qc.invalidateQueries({ queryKey: ['salary-generated'] })

  // Generate the ticked employees: one S-numbered salary each.
  // Set on the first click, before any re-render, so a double click cannot
  // send Generate twice; cleared when the request settles.
  const genLockRef = useRef(false)
  const [genLock, setGenLock] = useState(false)
  const { mutate: generateSalaries, isPending: generating } = useMutation({
    mutationFn: (rows: any[]) => payrollService.generateSalary({
      period: applied?.key, pay_type: 'duty',
      rows: rows.map((r) => ({ person_type: r.person_type, person_id: r.person_id, arrears: r.arrears, advances: r.advances, remarks: inputs[personKey(r)]?.remarks ?? '' })),
    }),
    onSuccess: (res) => {
      if (res?.status !== 200) { toast.error(res?.message || 'Failed to generate salaries'); return }
      toast.success(`${res.message}. Pick the ledgers there and press Generate.`)
      setGenPeriod(applied?.key ?? '')
      setTab('Salary Payments')
      setInputs((prev) => { const next = { ...prev }; picked.forEach((r) => { delete next[personKey(r)] }); return next })
      setPicked([])
      refreshGenerated()
    },
    onError: () => toast.error('Server error'),
    onSettled: () => { genLockRef.current = false; setGenLock(false) },
  })
  const pickedToGenerate = picked.filter((r) => !generatedRef[personKey(r)])
  const runGenerate = () => {
    if (genLockRef.current || generating) return
    if (!pickedToGenerate.length) { toast.error('Tick the employees to move (those already in Salary Payments are skipped)'); return }
    const bad = pickedToGenerate.find((r) => Number(r.arrears) < 0 || Number(r.advances) < 0)
    if (bad) { toast.error(`Arrears and advances cannot be negative (${bad.name})`); return }
    genLockRef.current = true
    setGenLock(true)
    generateSalaries(pickedToGenerate.map((r) => list.find((x) => personKey(x) === personKey(r)) ?? r))
  }

  const { mutate: updateSalary, isPending: updating } = useMutation({
    mutationFn: (body: any) => payrollService.updateGeneratedSalary(body),
    onSuccess: (res) => {
      if (res?.status !== 200) { toast.error(res?.message || 'Failed to update'); return }
      toast.success(res.message || 'Updated')
      setEditing(null)
      refreshGenerated()
    },
    onError: () => toast.error('Server error'),
  })
  const genColumns = useMemo(() => {
    const c = [...generatedCols]
    c.splice(3, 0, changeColumn((r) => updateSalary({ id: r.id, refresh: true }), updating))
    return c
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [updating])
  // Refresh every changed salary that is not paid yet, one after another.
  const [refreshingAll, setRefreshingAll] = useState(false)
  const refreshAllChanged = async () => {
    const rows = attention.filter((r) => r.status !== 'Paid')
    if (!rows.length || refreshingAll) return
    if (!window.confirm(`Refresh ${rows.length} changed salar${rows.length === 1 ? 'y' : 'ies'} with the latest trips? Arrears, advances and remarks are kept.`)) return
    setRefreshingAll(true)
    let ok = 0
    for (const r of rows) {
      try { const res = await payrollService.updateGeneratedSalary({ id: r.id, refresh: true }); if (res?.status === 200) ok++ } catch { /* counted below */ }
    }
    setRefreshingAll(false)
    if (ok === rows.length) toast.success(`${ok} salar${ok === 1 ? 'y' : 'ies'} refreshed`)
    else toast.error(`${ok} of ${rows.length} refreshed - try the rest again`)
    refreshGenerated()
  }
  const { mutate: deleteSalary } = useMutation({
    mutationFn: (row: any) => payrollService.deleteGeneratedSalary({ id: row.id, c_number: row.c_number }),
    onSuccess: (res) => {
      if (res?.status !== 200) { toast.error(res?.message || 'Failed to delete'); return }
      toast.success(res.message || 'Deleted')
      refreshGenerated()
    },
    onError: () => toast.error('Server error'),
  })

  const openEdit = (row: any) => {
    setEditing(row)
    setEditForm({ arrears: String(Number(row.arrears) || ''), advances: String(Number(row.advances) || ''), remarks: String(row.remarks ?? '') })
  }
  const saveEdit = () => {
    if (!editing || updating) return
    if (!editReason.check()) return
    if (money(editForm.arrears) < 0 || money(editForm.advances) < 0) { toast.error('Arrears and advances cannot be negative'); return }
    updateSalary({ id: editing.id, arrears: money(editForm.arrears), advances: money(editForm.advances), remarks: editForm.remarks, reason: editReason.reason })
  }
  const editFinal = editing ? money(Number(editing.duty_amount) + money(editForm.arrears) - money(editForm.advances)) : 0

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="space-y-6">
      <PageHeader title="Salary Generation" subtitle="Duties per bus driver / helper for the pay period (21st to 20th of next month)" />

      {/* Notification: generated salaries whose trips changed afterwards. */}
      {attention.length > 0 && (
        <div className="rounded-xl border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-900">
          <div className="flex items-start gap-3">
            <Bell className="w-5 h-5 text-red-500 flex-shrink-0 mt-0.5" />
            <div className="flex-1">
              <strong>{attention.length} generated salar{attention.length === 1 ? 'y has' : 'ies have'} changed since generation.</strong>
              {' '}Trips were edited, approved or re-opened after these were generated. Check each one and press <strong>Refresh</strong> to take the latest trips.
              {' '}<button className="font-semibold text-blue-700 underline" onClick={() => setTab('Changed After Generation')}>View all changes</button>
              <ul className="mt-2 space-y-1">
                {attention.slice(0, 5).map((r) => (
                  <li key={r.id} className="flex flex-wrap items-center gap-2">
                    {r.c_number && <span className="font-mono font-bold">{r.c_number}</span>}
                    <span>{r.name}</span>
                    <span className="text-red-700">
                      {r.counts_changed && <>duties {r.duties} → {r.live_duties}, halts {r.halts} → {r.live_halts}, amount {rupees(r.duty_amount)} → {rupees(r.live_amount)}</>}
                      {r.counts_changed && r.edits_after?.length > 0 && '; '}
                      {r.edits_after?.length > 0 && <>{r.edits_after.length} crew edit{r.edits_after.length === 1 ? '' : 's'} ({r.edits_after.slice(0, 3).map((e: any) => `${e.c_number}: ${e.role} '${e.from}' → '${e.to}'`).join(', ')})</>}
                    </span>
                    {r.status !== 'Paid' && (
                      <button className="inline-flex items-center gap-1 text-xs font-semibold text-blue-700 underline" disabled={updating}
                        onClick={() => updateSalary({ id: r.id, refresh: true })}>
                        <RefreshCw className="w-3 h-3" /> Refresh
                      </button>
                    )}
                  </li>
                ))}
                {attention.length > 5 && <li className="text-red-700">…and {attention.length - 5} more on the <strong>Changed After Generation</strong> tab</li>}
              </ul>
            </div>
          </div>
        </div>
      )}

      <GlassCard className="p-6" colorBar="bg-gradient-to-r from-emerald-400 to-teal-500">
        <h2 className="text-base font-bold text-slate-800 flex items-center gap-2 mb-5">
          <Calculator className="w-4 h-4 text-emerald-500" /> Generate Salary Sheet
        </h2>
        <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
          <div className="md:col-span-2">
            <Label>
              Pay Period <span className="text-red-500">*</span>
              <span className="ml-2 font-normal text-slate-500">({formatDate(selected.fromdate)} to {formatDate(selected.todate)})</span>
            </Label>
            <Select value={filter.period} onChange={(e) => setFilter({ ...filter, period: e.target.value })}>
              {periods.map((p, i) => <option key={p.key} value={p.key}>{p.label}{i === 0 ? ' (current)' : ''}</option>)}
            </Select>
          </div>
          <div>
            <Label>Role</Label>
            <Select value={filter.role} onChange={(e) => setFilter({ ...filter, role: e.target.value })}>
              <option value="">Drivers &amp; Helpers</option>
              <option value="driver">Bus Drivers</option>
              <option value="helper">Helpers</option>
            </Select>
          </div>
          <div className="flex items-end">
            <Button className="w-full" onClick={handleGenerate} disabled={isLoading}>
              <Search className="w-4 h-4" /> {isLoading ? 'Loading…' : 'Show Sheet'}
            </Button>
          </div>
        </div>
        <p className="text-xs text-slate-500 mt-4">
          Duty amount per duty: Driver <strong>{rupees(rates.driver_duty_rate ?? 500)}</strong>, Helper <strong>{rupees(rates.helper_duty_rate ?? 300)}</strong>.
          {' '}Change these in <Link to="/mainmasters/duty-rates" className="text-blue-600 underline">Main Masters → Duty Rates</Link>.
          {' '}Only approved trips are counted, each in the period of its trip date (even if approved later). Names are as per Aadhaar.
          {' '}A bus trip with only one driver counts for them as Driver 1 and Driver 2 (2 duties).
          {' '}Van drivers (VD) and staff are on <Link to="/payroll/monthly" className="text-blue-600 underline">Monthly Salaries</Link>.
          {' '}Halts are counted but not paid here. Final Amount = Duty Amount + Arrears / Bonus − Advances / Deductions.
          {' '}Tick employees and press <strong>Move to Salary Payments</strong>; the serial number is given there, when you pick the ledgers and press Generate.
        </p>
      </GlassCard>

      <TopNavTabs
        tabs={['Salary Sheet', 'Salary Payments', 'Generated Vouchers', 'Changed After Generation', 'Crew Changes', 'Month-wise Report']}
        activeTab={tab}
        onChange={setTab}
        counts={{ 'Salary Sheet': list.length, 'Salary Payments': toGenerate.length, 'Generated Vouchers': vouchers.length, 'Changed After Generation': attention.length, 'Crew Changes': changes.length, 'Month-wise Report': months.length }}
      />

      {tab === 'Salary Sheet' && (<>
      {applied && list.length > 0 && (
        <div className="grid grid-cols-2 md:grid-cols-5 gap-4">
          {[
            { label: 'Employees', value: list.length, icon: Users, color: 'from-blue-500 to-indigo-500' },
            { label: 'Trips', value: totalTrips, icon: CalendarRange, color: 'from-sky-400 to-blue-500' },
            { label: 'Total Duties', value: totalDuties, icon: TrendingUp, color: 'from-amber-400 to-orange-500' },
            { label: 'Halts', value: totalHalts, icon: PauseCircle, color: 'from-rose-400 to-red-500' },
            { label: 'Final Amount', value: rupees(totalAmount), icon: Wallet, color: 'from-emerald-400 to-teal-500' },
          ].map((s) => (
            <GlassCard key={s.label} className="p-4 flex items-center gap-3">
              <div className={`w-10 h-10 rounded-xl bg-gradient-to-br ${s.color} flex items-center justify-center flex-shrink-0`}>
                <s.icon className="w-5 h-5 text-white" />
              </div>
              <div>
                <div className="text-xl font-black text-slate-800">{s.value}</div>
                <div className="text-xs text-slate-500 font-semibold">{s.label}</div>
              </div>
            </GlassCard>
          ))}
        </div>
      )}

      {applied && !changesLoading && changes.length > 0 && (
        <div className="flex items-start gap-3 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          <AlertTriangle className="w-5 h-5 text-amber-500 flex-shrink-0 mt-0.5" />
          <div>
            <strong>{changedTrips} trip{changedTrips === 1 ? '' : 's'}</strong> in this period had the crew changed after the trip was created
            ({changes.length} change{changes.length === 1 ? '' : 's'}). The sheet already counts the updated crew; employees affected are marked
            <span className="mx-1"><Badge variant="warning">Changed</Badge></span>and every change is listed on the <strong>Crew Changes</strong> tab.
          </div>
        </div>
      )}

      {applied && (
        <DataTable
          title={`Salary Sheet — ${applied.label}`}
          columns={columns}
          data={list}
          loading={isLoading}
          actions={[]}
          selectable
          rowKey={(r: any) => `${personKey(r)}|${generatedRef[personKey(r)] ?? ''}`}
          onSelectionChange={setPicked}
          selectionActions={
            <Button size="sm" onClick={runGenerate} disabled={generating || genLock || pickedToGenerate.length === 0}>
              <FileCheck2 className="w-4 h-4" /> {generating || genLock ? 'Moving…' : `Move to Salary Payments (${pickedToGenerate.length})`}
            </Button>
          }
          columnFilters={columnFilters}
          onColumnFilterChange={(k, v) => setColumnFilters((prev) => ({ ...prev, [k]: v }))}
          footer={sheetFooter}
          paginated
          pageSize={50}
          icon={<Calculator className="w-5 h-5 text-emerald-500" />}
        />
      )}

      {!applied && (
        <GlassCard className="p-12 text-center">
          <Calculator className="w-12 h-12 text-slate-300 mx-auto mb-4" />
          <p className="text-slate-500 font-medium">Pick a pay period and click <strong>Show Sheet</strong>, tick the employees and press <strong>Move to Salary Payments</strong>.</p>
        </GlassCard>
      )}

      </>)}

      {tab === 'Salary Payments' && (<>
      {(() => {
        const paid = shownGenerated.filter((r) => r.status === 'Paid')
        const cards = [
          { label: 'Salaries', value: shownGenerated.length, icon: FileCheck2, color: 'from-blue-500 to-indigo-500' },
          { label: 'Not Paid', value: shownGenerated.length - paid.length, icon: PauseCircle, color: 'from-amber-400 to-orange-500' },
          { label: 'Paid', value: paid.length, icon: Users, color: 'from-emerald-400 to-teal-500' },
          { label: 'Total Final Amount', value: rupees(sumOf(shownGenerated, 'final_amount')), icon: Wallet, color: 'from-sky-400 to-blue-500' },
          { label: 'Paid Amount', value: rupees(sumOf(paid, 'final_amount')), icon: Wallet, color: 'from-emerald-500 to-green-600' },
        ]
        return (
          <div className="grid grid-cols-2 md:grid-cols-5 gap-4">
            {cards.map((c) => (
              <GlassCard key={c.label} className="p-4 flex items-center gap-3">
                <div className={`w-10 h-10 rounded-xl bg-gradient-to-br ${c.color} flex items-center justify-center flex-shrink-0`}>
                  <c.icon className="w-5 h-5 text-white" />
                </div>
                <div>
                  <div className="text-xl font-black text-slate-800">{c.value}</div>
                  <div className="text-xs text-slate-500 font-semibold">{c.label}</div>
                </div>
              </GlassCard>
            ))}
          </div>
        )
      })()}
      {/* Ticked rows get their S serial number from the ledger bar over the rows; editable until paid. */}
      <DataTable
        key={showDone ? 'done' : 'todo'}
        title={`${showDone ? 'Generated Salaries' : 'Salaries to Generate'}${genPeriod ? ` — ${periodLabel(genPeriod)}` : ' (all periods)'}`}
        columns={genColumns}
        data={paymentRows}
        loading={genLoading}
        actions={['edit', 'approve', 'delete']}
        tableTop={showDone ? undefined : <SalaryPostBar picked={postRows} onDone={() => { setPostPicked([]); setTab('Generated Vouchers') }} />}
        selectable={!showDone}
        rowKey={(r: any) => `${r.id}|${r.status}|${r.voucher_label}`}
        onSelectionChange={(sel) => setPostPicked(sel.filter(canPost))}
        rowActionAllowed={(a, r: any) => r.status !== 'Paid' && (a !== 'approve' || !!r.c_number)}
        onAction={(action, row: any) => {
          if (action === 'edit') openEdit(row)
          else if (action === 'approve') { if (window.confirm(`Mark ${row.name}'s salary (${row.c_number}, ${rupees(row.final_amount)}) as paid? A paid salary cannot be changed.`)) updateSalary({ id: row.id, action: 'pay' }) }
          else if (action === 'delete') deleteSalary(row)
        }}
        filterBar={
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="text-slate-500 font-medium">Pay Period</span>
            <Select className="h-9 w-64" value={genPeriod} onChange={(e) => setGenPeriod(e.target.value)}>
              <option value="">All periods</option>
              {genPeriods.map((p) => <option key={p} value={p}>{periodLabel(p)}</option>)}
            </Select>
            <GeneratedSwitch value={showDone} onChange={(v) => { setShowDone(v); setPostPicked([]) }} />
          </div>
        }
        columnFilters={generatedFilters}
        onColumnFilterChange={(k, v) => setGeneratedFilters((prev) => ({ ...prev, [k]: v }))}
        footer={generatedFooter}
        paginated
        pageSize={50}
        icon={<FileCheck2 className="w-5 h-5 text-blue-500" />}
      />

      </>)}

      {tab === 'Generated Vouchers' && <SalaryVouchers payType="duty" periodLabel={periodLabel} vouchers={vouchers} loading={vouchersLoading} />}

      {tab === 'Changed After Generation' && (<>
      <div className={`flex items-start gap-3 rounded-xl border px-4 py-3 text-sm ${attention.length ? 'border-red-300 bg-red-50 text-red-900' : 'border-emerald-300 bg-emerald-50 text-emerald-900'}`}>
        <Bell className={`w-5 h-5 flex-shrink-0 mt-0.5 ${attention.length ? 'text-red-500' : 'text-emerald-500'}`} />
        <div className="flex-1">
          {attention.length
            ? <>These salaries were generated, but their trips changed afterwards: a crew swap, or a trip approved, re-opened, halted or deleted. The figures in red are what was generated; green is what the trips give now. <strong>Refresh</strong> takes the latest trips in (arrears, advances and remarks are kept). A salary already paid cannot change; settle the difference in the next period.</>
            : <>No changes. Every generated salary still matches its trips.</>}
        </div>
        {attention.some((r) => r.status !== 'Paid') && (
          <Button size="sm" onClick={refreshAllChanged} disabled={refreshingAll || updating}>
            <RefreshCw className="w-4 h-4" /> {refreshingAll ? 'Refreshing…' : `Refresh All Unpaid (${attention.filter((r) => r.status !== 'Paid').length})`}
          </Button>
        )}
      </div>
      <DataTable
        title="Changed After Generation (all periods)"
        columns={genColumns}
        data={attention}
        loading={genLoading}
        actions={[]}
        paginated
        pageSize={50}
        icon={<Bell className="w-5 h-5 text-red-500" />}
      />
      </>)}

      {tab === 'Crew Changes' && (<>
      {applied ? (
        <DataTable
          title={`Crew Changes — ${applied.label} (${changes.length})`}
          columns={changeCols}
          data={changes}
          loading={changesLoading}
          actions={[]}
          icon={<History className="w-5 h-5 text-amber-500" />}
        />
      ) : (
        <GlassCard className="p-10 text-center text-slate-500">Pick a pay period and click <strong>Show Sheet</strong> to see its crew changes.</GlassCard>
      )}
      </>)}

      {tab === 'Month-wise Report' && (<>
      {/* Always shown: every pay period, whatever is picked above. */}
      <DataTable
        title="Month-wise Salary Report (all pay periods)"
        columns={monthCols}
        data={months}
        loading={monthLoading}
        actions={[]}
        columnFilters={monthFilters}
        onColumnFilterChange={(k, v) => setMonthFilters((prev) => ({ ...prev, [k]: v }))}
        footer={monthFooter}
        icon={<CalendarRange className="w-5 h-5 text-emerald-500" />}
      />

      </>)}

      {dutiesFor && <PersonDutiesModal target={dutiesFor} onClose={() => setDutiesFor(null)} />}

      {editing && (
        <FormModal size="lg">
          <GlassCard className="p-6">
            <div className="flex justify-between items-center mb-4">
              <h2 className="text-lg font-bold text-slate-800">Edit Salary <span className="font-mono text-blue-700">{editing.c_number || ''}</span></h2>
              <button onClick={() => setEditing(null)} className="text-slate-400 hover:text-red-500 p-1" title="Close"><X className="w-5 h-5" /></button>
            </div>
            <div className="mb-4 text-sm text-slate-600">
              {employeeCell(editing.name, editing)} · {editing.role_label} · {editing.period_label}
              <div className="mt-1">Trips <strong>{editing.trips}</strong>, Duties <strong>{editing.duties}</strong>, Halts <strong>{editing.halts}</strong>, Duty Amount <strong>{rupees(editing.duty_amount)}</strong></div>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <Label>Arrears / Bonus (₹)</Label>
                <Input type="number" min={0} value={editForm.arrears} onChange={(e) => setEditForm({ ...editForm, arrears: e.target.value })} placeholder="0" />
              </div>
              <div>
                <Label>Advances / Deductions (₹)</Label>
                <Input type="number" min={0} value={editForm.advances} onChange={(e) => setEditForm({ ...editForm, advances: e.target.value })} placeholder="0" />
              </div>
              <div className="md:col-span-2">
                <Label>Remarks</Label>
                <Input value={editForm.remarks} onChange={(e) => setEditForm({ ...editForm, remarks: e.target.value })} placeholder="Remarks" />
              </div>
            </div>
            <div className="mt-4 text-right text-sm">Final Amount: <span className="text-lg font-extrabold text-emerald-600">{rupees(editFinal)}</span></div>
            <div className="mt-3">{editReason.field}</div>
            <div className="flex justify-center gap-3 pt-4">
              <Button variant="ghost" onClick={() => setEditing(null)}>Cancel</Button>
              <Button onClick={saveEdit} disabled={updating || !editReason.ok} className="px-10">
                <Save className="w-4 h-4" /> {updating ? 'Saving…' : 'Save'}
              </Button>
            </div>
          </GlassCard>
        </FormModal>
      )}
    </motion.div>
  )
}
