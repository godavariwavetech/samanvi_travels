import { useMemo, useRef, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router'
import { motion } from 'motion/react'
import { AlertTriangle, Bell, CalendarDays, FileCheck2, RefreshCw, Truck, Users, X } from 'lucide-react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { GlassCard, Button, Select, Label, Input, DataTable, Badge, PageHeader, FormModal, TopNavTabs } from '@/components/shared'
import type { Column } from '@/components/shared'
import { payrollService } from '@/services/payroll.service'
import { GeneratedSwitch, SalaryPostBar, canPost, voucherCell } from './SalaryPostBar'
import { SalaryEditModal } from './SalaryEditModal'
import { GroupBox } from './GroupBox'
import { SalaryVouchers, useSalaryVouchers } from './SalaryVouchers'
import { calendarMonth, recentMonths, salaryFromNote } from '@/lib/payPeriod'
import { formatDate, formatDateTime } from '@/lib/utils'

// Pay Roll > Monthly Salaries > Staff and > Van Drivers: one page each, with its
// own columns (trips only matter for van drivers). Both are paid a monthly
// salary on attendance by calendar month - unlike bus drivers and helpers, who
// are paid per duty on Salary Generation. The server works every figure out
// (models/monthlySalaryModel.js): a van driver's present day is a full day only
// with the day's trips done (Duty Rates, 4 by default); fewer pay that share.

const rupees = (v: unknown) => `₹${Number(v ?? 0).toLocaleString('en-IN')}`
const money = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0 }
const personKey = (r: any) => `${r.person_type}|${r.person_id}`
type Group = 'staff' | 'driver'
const GROUPS = {
  staff: { label: 'Staff', path: '/payroll/monthly/staff', icon: Users, color: 'from-blue-500 to-indigo-500' },
  driver: { label: 'Van Drivers', path: '/payroll/monthly/van-drivers', icon: Truck, color: 'from-teal-400 to-cyan-500' },
}
// The attendance key of a person: 12 (staff), d12 (driver).
const staffIdOf = (r: any) => (r.person_type === 'driver' ? 'd' : '') + String(r.person_id)
const sumOf = (rows: any[], key: string) => rows.reduce((s, r) => s + (Number(r[key]) || 0), 0)
const dash = <span className="text-slate-300">—</span>
const monthLabel = (key: string) => { const [y, m] = key.split('-').map(Number); return y && m ? calendarMonth(y, m).label : key }
const count = (cls: string) => (v: unknown) => Number(v) ? <span className={`font-bold ${cls}`}>{String(v)}</span> : <span className="text-slate-400">0</span>
const slNo: Column = { label: 'Sl No', key: '_idx', align: 'center', render: (_v, _r, i) => <span className="text-sm text-slate-500">{i + 1}</span> }

interface Inputs { arrears: string; advances: string; remarks: string }
const blank: Inputs = { arrears: '', advances: '', remarks: '' }
const SHEET = 'Monthly Sheet', PAYMENTS = 'Salary Payments', VOUCHERS = 'Generated Vouchers'

// Trips done against the trips the present days ask for.
const tripsCell = (trips: unknown, target: unknown) => target === null || target === undefined ? dash : (
  <span className="whitespace-nowrap">
    <span className={`font-bold ${Number(trips) < Number(target) ? 'text-red-600' : 'text-emerald-700'}`}>{String(trips ?? 0)}</span>
    <span className="text-slate-400"> / {String(target)}</span>
  </span>
)

// One person's month, day by day: what each day was marked and what it paid.
function DaysModal({ row, month, onClose }: { row: any; month: string; onClose: () => void }) {
  const van = row.person_type === 'driver'
  const columns: Column[] = [
    slNo,
    { label: 'Date', key: 'date', filterable: true, render: (v) => formatDate(String(v)) },
    { label: 'Attendance', key: 'status', filterable: true, render: (v) => <Badge variant={v === 'Present' ? 'success' : v === 'Absent' ? 'danger' : 'warning'}>{v === 'Absent' ? 'Leave' : String(v)}</Badge> },
    ...(van ? [
      { label: 'Trips Done', key: 'trips', align: 'center', render: (v, r: any) => <span className={`font-bold ${r.status === 'Present' && Number(v) < row.trips_per_day ? 'text-red-600' : 'text-slate-700'}`}>{String(v)} / {row.trips_per_day}</span> },
      { label: 'Awaiting Approval', key: 'pending', align: 'center', render: count('text-amber-600') },
      { label: 'Halts', key: 'halts', align: 'center', render: count('text-amber-600') },
    ] as Column[] : []),
    { label: 'Paid Day', key: 'paid_day', align: 'center', render: (v) => <span className="font-bold">{String(v)}</span> },
  ]
  return (
    <FormModal size="2xl">
      <GlassCard className="p-6">
        <div className="flex justify-between items-start mb-4 gap-4">
          <div>
            <h2 className="text-lg font-bold text-slate-800">{row.name}: {monthLabel(month)}</h2>
            <p className="text-sm text-slate-500">
              Present {row.present_days}, Leaves {row.absent_days}, Not marked {row.not_marked} · Paid days {row.paid_days} of {row.days_in_month}
              {van && (row.monthly_target_trips
                ? ` · Trips ${row.trips} of the monthly target ${row.monthly_target_trips}: paid that share of the monthly salary (at most all of it).`
                : ` · Trips ${row.trips} of ${row.target_trips}. A present day with fewer than ${row.trips_per_day} approved trips is paid in proportion.`)}
            </p>
          </div>
          <button onClick={onClose} className="text-slate-400 hover:text-red-500 p-1" title="Close"><X className="w-5 h-5" /></button>
        </div>
        <DataTable columns={columns} data={row.daily ?? []}
          footer={(list) => ({ _idx: 'Total', trips: sumOf(list, 'trips'), pending: sumOf(list, 'pending'), halts: sumOf(list, 'halts'), paid_day: Math.round(sumOf(list, 'paid_day') * 100) / 100 })} />
      </GlassCard>
    </FormModal>
  )
}

export default function MonthlySalaryPage({ group }: { group: Group }) {
  const van = group === 'driver'
  const qc = useQueryClient()
  const navigate = useNavigate()
  const months = useMemo(recentMonths, [])
  // Switching between Staff and Van Drivers keeps the month.
  const cameWith = useLocation().state?.month
  const [month, setMonth] = useState<string>(months.some((m) => m.key === cameWith) ? cameWith : months[0].key)
  const [tab, setTab] = useState(SHEET)
  const [inputs, setInputs] = useState<Record<string, Inputs>>({})
  const [salaryEdits, setSalaryEdits] = useState<Record<string, string>>({})
  const [picked, setPicked] = useState<any[]>([])
  const [daysFor, setDaysFor] = useState<any | null>(null)
  const [editing, setEditing] = useState<any | null>(null)
  const [sheetFilters, setSheetFilters] = useState<Record<string, string[]>>({})
  const [payFilters, setPayFilters] = useState<Record<string, string[]>>({})

  const { data: sheetRes, isLoading } = useQuery({
    queryKey: ['monthly-salary-sheet', month],
    queryFn: () => payrollService.getMonthlySalarySheet({ month }),
    staleTime: 0,
  })
  const { data: genRes, isLoading: genLoading } = useQuery({
    queryKey: ['salary-generated', 'monthly'],
    queryFn: () => payrollService.getGeneratedSalaries({ pay_type: 'monthly' }),
    staleTime: 0,
  })
  const generated: any[] = useMemo(() => (genRes?.data ?? []).filter((r: any) => r.person_type === group).map((r: any) => ({
    ...r, voucher_label: r.voucher_status === null || r.voucher_status === undefined ? '' : `${r.c_number} · ${['Pending approval', 'Approved', 'Rejected'][Number(r.voucher_status)] ?? ''}`, change_status: r.needs_attention ? 'Changed' : 'No change',
  })), [genRes, group])
  const payments = generated.filter((r) => r.period === month)
  const generatedRef = useMemo(() => {
    const out: Record<string, string> = {}
    generated.filter((g) => g.period === month).forEach((g) => { out[personKey(g)] = g.c_number ? `Generated ${g.c_number}` : 'In Salary Payments' })
    return out
  }, [generated, month])

  const allRows: any[] = (sheetRes?.data ?? []).map((r: any) => {
    const inp = inputs[personKey(r)] ?? blank
    const arrears = money(inp.arrears), advances = money(inp.advances)
    return { ...r, arrears, advances, final_amount: money(Number(r.amount) + arrears - advances) }
  })
  const rows = allRows.filter((r) => r.person_type === group)
  // Helpers are paid per duty on Salary Generation; one switched to attendance is on neither list.
  const helpers = allRows.filter((r) => r.person_type === 'helper')
  const pendingTrips = sumOf(rows, 'pending_trips'), unmarkedTrips = sumOf(rows, 'unmarked_trips')
  const perDay = rows.find((r) => r.person_type === 'driver')?.trips_per_day ?? 4
  const daysInMonth = rows[0]?.days_in_month ?? 0

  const refreshAll = () => {
    qc.invalidateQueries({ queryKey: ['salary-generated'] })
    qc.invalidateQueries({ queryKey: ['monthly-salary-sheet'] })
  }
  const setInput = (key: string, field: keyof Inputs, value: string) =>
    setInputs((prev) => ({ ...prev, [key]: { ...(prev[key] ?? blank), [field]: value } }))

  const { mutate: saveSalary } = useMutation({
    mutationFn: (v: { staff_id: string; monthly_salary: number }) => payrollService.setStaffMonthlySalary({ ...v, month }),
    onSuccess: (res) => {
      if (res?.status !== 200) { toast.error(res?.message || 'Failed to save salary'); return }
      toast.success(res.message)
      refreshAll()
      qc.invalidateQueries({ queryKey: ['staff-attendance-register'] })
    },
    onError: () => toast.error('Server error'),
  })
  const commitSalary = (r: any) => {
    const key = personKey(r), raw = salaryEdits[key]
    if (raw === undefined) return
    const n = Number(raw)
    if (raw.trim() === '' || !Number.isFinite(n) || n < 0) toast.error('Monthly salary must be 0 or more')
    else if (n !== Number(r.monthly_salary)) saveSalary({ staff_id: staffIdOf(r), monthly_salary: n })
    setSalaryEdits((prev) => { const next = { ...prev }; delete next[key]; return next })
  }

  const { vouchers: allVouchers, loading: vouchersLoading } = useSalaryVouchers('monthly')
  const vouchers = allVouchers.filter((v) => (v.salaries as any[]).some((s) => s.person_type === group))
  const [postPicked, setPostPicked] = useState<any[]>([])
  // The ticked payments as they stand now (an edit after ticking included).
  const [showDone, setShowDone] = useState(false)
  const toPost = payments.filter(canPost)
  const paymentRows = showDone ? payments.filter((r) => !canPost(r)) : toPost
  const postRows = toPost.filter((r) => postPicked.some((p) => p.id === r.id))

  const lock = useRef(false)
  const { mutate: generate, isPending: generating } = useMutation({
    mutationFn: (list: any[]) => payrollService.generateSalary({
      period: month, pay_type: 'monthly',
      rows: list.map((r) => ({ person_type: r.person_type, person_id: r.person_id, arrears: r.arrears, advances: r.advances, remarks: inputs[personKey(r)]?.remarks ?? '' })),
    }),
    onSuccess: (res) => {
      if (res?.status !== 200) { toast.error(res?.message || 'Failed to generate salaries'); return }
      toast.success(`${res.message}. Pick the ledgers there and press Generate.`)
      setPicked([]); setInputs({}); setTab(PAYMENTS)
      refreshAll()
    },
    onError: () => toast.error('Server error'),
    onSettled: () => { lock.current = false },
  })
  // The ticked rows as they stand now (amounts typed after ticking included).
  const toGenerate: any[] = picked.filter((r) => !generatedRef[personKey(r)])
    .map((r) => rows.find((x) => personKey(x) === personKey(r))).filter(Boolean)
  const runGenerate = () => {
    if (lock.current || !toGenerate.length) return
    const noSalary = toGenerate.find((r) => !(Number(r.monthly_salary) > 0))
    if (noSalary) { toast.error(`Set a monthly salary for ${noSalary.name} first`); return }
    const bad = toGenerate.find((r) => r.arrears < 0 || r.advances < 0)
    if (bad) { toast.error(`Arrears and advances cannot be negative (${bad.name})`); return }
    if (month === months[0].key && !window.confirm(`${monthLabel(month)} is not over yet. Days not marked so far are not paid. Move to Salary Payments anyway?`)) return
    lock.current = true
    generate(toGenerate)
  }

  const { mutate: updateSalary, isPending: updating } = useMutation({
    mutationFn: (body: any) => payrollService.updateGeneratedSalary(body),
    onSuccess: (res) => {
      if (res?.status !== 200) { toast.error(res?.message || 'Failed to update'); return }
      toast.success(res.message || 'Updated')
      setEditing(null)
      refreshAll()
    },
    onError: () => toast.error('Server error'),
  })
  const { mutate: deleteSalary } = useMutation({
    mutationFn: (row: any) => payrollService.deleteGeneratedSalary({ id: row.id, c_number: row.c_number }),
    onSuccess: (res) => {
      if (res?.status !== 200) { toast.error(res?.message || 'Failed to delete'); return }
      toast.success(res.message || 'Deleted')
      refreshAll()
    },
    onError: () => toast.error('Server error'),
  })
  const amountBox = (field: 'arrears' | 'advances') => (_v: unknown, r: any) => generatedRef[personKey(r)] ? dash : (
    <Input words type="number" min={0} className="h-9 w-28 text-right" placeholder="0"
      value={inputs[personKey(r)]?.[field] ?? ''} onChange={(e) => setInput(personKey(r), field, e.target.value)} />
  )
  const sheetColumns: Column[] = [
    slNo,
    { label: 'ID', key: 'id_number', filterable: true, render: (v) => <span className="font-mono text-xs text-slate-600">{String(v || '—')}</span> },
    {
      label: 'Name', key: 'name', filterable: true,
      render: (v, r: any) => (
        <span className="whitespace-nowrap">
          <button type="button" onClick={() => setDaysFor(r)} title="Show the month day by day"
            className="font-bold text-blue-700 underline decoration-dotted underline-offset-2 hover:text-blue-900 text-left">{String(v || '—')}</button>
          {generatedRef[personKey(r)] && <span className="ml-2"><Badge variant="success">{generatedRef[personKey(r)]}</Badge></span>}
        </span>
      ),
    },
    ...(van ? [] : [{ label: 'Designation', key: 'designation', filterable: true, render: (v) => v ? String(v) : dash }] as Column[]),
    {
      label: 'Monthly Salary (₹)', key: 'monthly_salary', align: 'right',
      render: (v, r: any) => (
        <div className="inline-flex flex-col items-end">
          <Input words type="number" min={0} className={`h-9 w-28 text-right ${Number(v) > 0 ? '' : 'border-amber-400'}`} placeholder="Set salary"
            value={salaryEdits[personKey(r)] ?? String(Number(v) || '')}
            onChange={(e) => setSalaryEdits((prev) => ({ ...prev, [personKey(r)]: e.target.value }))}
            onBlur={() => commitSalary(r)} onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }} />
          {salaryFromNote(r.salary_from, month) && <span className="text-[10px] text-slate-400 mt-0.5 whitespace-nowrap">{salaryFromNote(r.salary_from, month)}</span>}
        </div>
      ),
    },
    { label: 'Days Present', key: 'present_days', align: 'center', filterable: true, render: count('text-emerald-700') },
    { label: 'Leaves', key: 'absent_days', align: 'center', filterable: true, render: count('text-red-600') },
    { label: 'Not Marked', key: 'not_marked', align: 'center', filterable: true, render: count('text-amber-600') },
    ...(van ? [
    { label: 'Trips Done / Needed', key: 'trips', align: 'center', render: (v, r: any) => <div>{tripsCell(v, r.target_trips)}{r.monthly_target_trips ? <div className="text-[10px] text-slate-400 whitespace-nowrap">monthly target</div> : null}</div> },
    { label: 'Short Days', key: 'short_days', align: 'center', filterable: true, render: count('text-red-600') },
    { label: 'Halts', key: 'halts', align: 'center', filterable: true, render: count('text-amber-600') },
    ] as Column[] : []),
    { label: 'Paid Days', key: 'paid_days', align: 'center', render: (v) => <span className="font-bold text-slate-800">{String(v)}</span> },
    { label: 'Salary Earned (₹)', key: 'amount', align: 'right', render: (v) => <span className="font-bold text-slate-800">{rupees(v)}</span> },
    { label: 'Arrears / Bonus (₹)', key: '_arrears', align: 'right', render: amountBox('arrears') },
    { label: 'Advances / Deductions (₹)', key: '_advances', align: 'right', render: amountBox('advances') },
    {
      label: 'Remarks', key: '_remarks',
      render: (_v, r: any) => generatedRef[personKey(r)] ? dash
        : <Input className="h-9 w-48" placeholder="Remarks" value={inputs[personKey(r)]?.remarks ?? ''} onChange={(e) => setInput(personKey(r), 'remarks', e.target.value)} />,
    },
    { label: 'Final Amount (₹)', key: 'final_amount', align: 'right', render: (v) => <span className={`font-extrabold ${Number(v) < 0 ? 'text-red-600' : 'text-emerald-600'}`}>{rupees(v)}</span> },
  ]
  const totals = (list: any[]) => ({
    _idx: 'Total', monthly_salary: rupees(sumOf(list, 'monthly_salary')),
    present_days: sumOf(list, 'present_days'), absent_days: sumOf(list, 'absent_days'), not_marked: sumOf(list, 'not_marked'),
    trips: `${sumOf(list, 'trips')} / ${sumOf(list, 'target_trips')}`, short_days: sumOf(list, 'short_days'), halts: sumOf(list, 'halts'),
    paid_days: Math.round(sumOf(list, 'paid_days') * 100) / 100,
    amount: rupees(sumOf(list, 'amount')), duty_amount: rupees(sumOf(list, 'duty_amount')),
    _arrears: rupees(sumOf(list, 'arrears')), _advances: rupees(sumOf(list, 'advances')),
    arrears: rupees(sumOf(list, 'arrears')), advances: rupees(sumOf(list, 'advances')),
    final_amount: <span className="text-emerald-700">{rupees(sumOf(list, 'final_amount'))}</span>,
  })

  const changeLine = (label: string, was: unknown, now: unknown) => String(was) === String(now) ? null : (
    <div className="text-xs"><span className="text-slate-500">{label}:</span> <span className="line-through text-rose-500">{String(was)}</span> → <span className="font-bold text-emerald-700">{String(now)}</span></div>
  )
  const payColumns: Column[] = [
    slNo,
    { label: 'Name', key: 'name', filterable: true, render: (v) => <span className="font-bold text-slate-800">{String(v ?? '—')}</span> },
    {
      label: 'Change After Generation', key: 'change_status', filterable: true,
      render: (_v, r: any) => !r.needs_attention ? <span className="text-xs font-semibold text-emerald-600">No change</span> : (
        <div className="min-w-[14rem] rounded-lg border border-red-200 bg-red-50 px-2.5 py-1.5 space-y-0.5">
          <div className="flex items-center justify-between gap-2">
            <Badge variant="danger">Changed</Badge>
            {r.status === 'Paid' ? <span className="text-[10px] font-semibold text-red-700">Already paid: adjust next month</span> : (
              <button className="inline-flex items-center gap-1 text-xs font-semibold text-blue-700 hover:underline disabled:opacity-50" disabled={updating}
                onClick={() => updateSalary({ id: r.id, refresh: true })}>
                <RefreshCw className="w-3 h-3" /> Refresh
              </button>
            )}
          </div>
          {changeLine('Days present', Number(r.duties), Number(r.live_duties))}
          {van && changeLine('Trips', Number(r.trips), Number(r.live_trips))}
          {van && changeLine('Halts', Number(r.halts), Number(r.live_halts))}
          {changeLine('Salary earned', rupees(r.duty_amount), rupees(r.live_amount))}
        </div>
      ),
    },
    { label: 'Monthly Salary (₹)', key: 'monthly_salary', align: 'right', render: (v) => rupees(v) },
    { label: 'Days Present', key: 'present_days', align: 'center', render: count('text-emerald-700') },
    { label: 'Leaves', key: 'absent_days', align: 'center', render: count('text-red-600') },
    ...(van ? [
      { label: 'Trips Done / Needed', key: 'trips', align: 'center', render: (v, r: any) => tripsCell(v, r.target_trips) },
      { label: 'Halts', key: 'halts', align: 'center', render: count('text-amber-600') },
    ] as Column[] : []),
    { label: 'Paid Days', key: 'paid_days', align: 'center', render: (v) => <span className="font-bold">{Number(v)}</span> },
    { label: 'Salary Earned (₹)', key: 'duty_amount', align: 'right', render: (v) => rupees(v) },
    { label: 'Arrears / Bonus (₹)', key: 'arrears', align: 'right', render: (v) => Number(v) ? <span className="text-emerald-700">+{rupees(v)}</span> : dash },
    { label: 'Advances / Deductions (₹)', key: 'advances', align: 'right', render: (v) => Number(v) ? <span className="text-red-600">−{rupees(v)}</span> : dash },
    { label: 'Final Amount (₹)', key: 'final_amount', align: 'right', render: (v) => <span className="font-extrabold text-emerald-600">{rupees(v)}</span> },
    { label: 'Debit Ledger', key: 'debit_ledger_name', filterable: true, render: (v) => v ? String(v) : <span className="text-slate-300">—</span> },
    { label: 'Credit Ledger', key: 'credit_ledger_name', filterable: true, render: (v) => v ? String(v) : <span className="text-slate-300">—</span> },
    { label: 'Payment Date', key: 'payment_date', filterable: true, render: (v) => v ? formatDate(String(v)) : <span className="text-slate-300">—</span> },
    { label: 'Voucher', key: 'voucher_label', filterable: true, ownRefRender: true, render: voucherCell },
    { label: 'Remarks', key: 'remarks', render: (v) => v ? <span className="text-xs text-slate-600">{String(v)}</span> : dash },
    { label: 'Status', key: 'status', filterable: true, render: (v, r: any) => <div><Badge variant={v === 'Paid' ? 'success' : v === 'Pending' ? 'warning' : 'info'}>{String(v)}</Badge>{r.paid_at && <div className="text-[10px] text-slate-400 mt-0.5">{r.paid_by_name} · {formatDateTime(r.paid_at)}</div>}</div> },
    { label: 'Generated', key: 'generated_by_name', filterable: true, render: (v, r: any) => <div className="text-xs"><div className="font-medium text-slate-700">{String(v ?? '—')}</div><div className="text-slate-400">{formatDateTime(r.generated_at)}</div></div> },
  ]

  // What each group is paid this month; clicking the other one opens its page.
  const boxes = (['staff', 'driver'] as Group[]).map((key) => {
    const list = allRows.filter((r) => r.person_type === key)
    return { key, ...GROUPS[key], people: list.length, total: sumOf(list, 'final_amount') }
  })
  const changed = generated.filter((r) => r.needs_attention)

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="space-y-6">
      <PageHeader title={`Monthly Salaries: ${GROUPS[group].label}`} subtitle={van ? 'Van drivers (VD), paid by calendar month on attendance and trips' : 'Staff, paid by calendar month on attendance'} />

      {changed.length > 0 && (
        <div className="flex items-start gap-3 rounded-xl border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-900">
          <Bell className="w-5 h-5 text-red-500 flex-shrink-0 mt-0.5" />
          <div>
            <strong>{changed.length} generated salar{changed.length === 1 ? 'y has' : 'ies have'} changed since generation</strong>
            {' '}({Array.from(new Set(changed.map((r) => monthLabel(r.period)))).join(', ')}): attendance, trips or the monthly salary was edited. See the {PAYMENTS} tab of that month (Show: Already generated).
          </div>
        </div>
      )}

      <GlassCard className="p-6" colorBar="bg-gradient-to-r from-emerald-400 to-teal-500">
        <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
          <div>
            <Label>Month <span className="text-red-500">*</span></Label>
            <Select value={month} onChange={(e) => { setMonth(e.target.value); setInputs({}); setPicked([]); setSheetFilters({}); setPayFilters({}) }}>
              {months.map((m, i) => <option key={m.key} value={m.key}>{m.label}{i === 0 ? ' (current)' : ''}</option>)}
            </Select>
          </div>
        </div>
        <p className="text-xs text-slate-500 mt-4">
          Salary Earned = Monthly Salary ÷ {daysInMonth || 'days in the month'}{daysInMonth ? ' days' : ''} × Paid Days. Days come from <Link to="/payroll/attendance" className="text-blue-600 underline">Staff Attendance</Link>; leaves and days not marked are not paid.
          {van && <>{' '}A van driver needs <strong>{perDay} approved trips</strong> for a full day; with fewer, that share of the day is paid. Change the number in <Link to="/mainmasters/duty-rates" className="text-blue-600 underline">Duty Rates</Link>.</>}
          {' '}Click a name to see the month day by day.
        </p>
      </GlassCard>

      <TopNavTabs tabs={[SHEET, PAYMENTS, VOUCHERS]} activeTab={tab} onChange={setTab} counts={{ [SHEET]: rows.length, [PAYMENTS]: toPost.length, [VOUCHERS]: vouchers.length }} />

      {tab === SHEET && (<>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 max-w-2xl">
          {boxes.map((b) => (
            <GroupBox key={b.label} label={b.label} total={rupees(b.total)} note={`${b.people} ${b.people === 1 ? 'person' : 'people'}`} Icon={b.icon} color={b.color}
              active={group === b.key} onClick={() => { if (b.key !== group) navigate(b.path, { state: { month } }) }} />
          ))}
        </div>
        {helpers.length > 0 && (
          <div className="flex items-start gap-3 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
            <AlertTriangle className="w-5 h-5 text-amber-500 flex-shrink-0 mt-0.5" />
            <div><strong>{helpers.length} helper{helpers.length === 1 ? ' is' : 's are'} switched on to attendance</strong> ({helpers.map((h) => h.name).join(', ')}) and cannot be paid here. Switch their Attendance off in Masters &gt; Staff, and they are paid per duty on <Link to="/payroll/generation" className="underline font-semibold">Salary Generation</Link>.</div>
          </div>
        )}
        {(pendingTrips > 0 || unmarkedTrips > 0) && (
          <div className="flex items-start gap-3 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
            <AlertTriangle className="w-5 h-5 text-amber-500 flex-shrink-0 mt-0.5" />
            <div>
              {pendingTrips > 0 && <div><strong>{pendingTrips} van-driver trip{pendingTrips === 1 ? ' is' : 's are'} not approved yet</strong> and not counted. Approve them before generating, or those days are paid short.</div>}
              {unmarkedTrips > 0 && <div><strong>{unmarkedTrips} trip{unmarkedTrips === 1 ? ' was' : 's were'} done on days not marked Present</strong>, so those days are not paid. Check the attendance.</div>}
            </div>
          </div>
        )}
        {sheetRes && sheetRes.status !== 200 ? <GlassCard className="p-10 text-center text-red-600">{sheetRes.message || 'Could not load the sheet'}</GlassCard> : (
          <DataTable
            title={`${GROUPS[group].label} Sheet: ${monthLabel(month)}`}
            columns={sheetColumns} data={rows} loading={isLoading} actions={[]}
            selectable rowKey={(r: any) => `${month}|${personKey(r)}|${generatedRef[personKey(r)] ?? ''}`} onSelectionChange={setPicked}
            selectionActions={
              <Button size="sm" onClick={runGenerate} disabled={generating || !toGenerate.length}>
                <FileCheck2 className="w-4 h-4" /> {generating ? 'Moving…' : `Move to Salary Payments (${toGenerate.length})`}
              </Button>
            }
            columnFilters={sheetFilters} onColumnFilterChange={(k, v) => setSheetFilters((prev) => ({ ...prev, [k]: v }))}
            footer={totals} paginated pageSize={50} icon={<CalendarDays className="w-5 h-5 text-emerald-500" />}
          />
        )}
      </>)}

      {tab === PAYMENTS && (
        <DataTable
          key={showDone ? 'done' : 'todo'}
          tableTop={showDone ? undefined : <SalaryPostBar picked={postRows} onDone={() => { setPostPicked([]); setTab(VOUCHERS) }} />}
          selectable={!showDone} rowKey={(r: any) => `${r.id}|${r.status}|${r.voucher_label}`} onSelectionChange={(sel) => setPostPicked(sel.filter(canPost))}
          title={`${GROUPS[group].label}, ${showDone ? 'Generated Salaries' : 'Salaries to Generate'}: ${monthLabel(month)}`}
          columns={payColumns} data={paymentRows} loading={genLoading}
          actions={['edit', 'regenerate', 'approve', 'delete']} rowActionAllowed={(a, r: any) => r.status !== 'Paid' && (a !== 'approve' || !!r.c_number)}
          onAction={(action, row: any) => {
            if (action === 'edit') setEditing(row)
            else if (action === 'regenerate') { if (window.confirm(`Regenerate ${row.name}'s salary from the latest attendance and trips? Arrears, advances and remarks are kept.`)) updateSalary({ id: row.id, refresh: true }) }
            else if (action === 'approve') { if (window.confirm(`Mark ${row.name}'s salary (${row.c_number}, ${rupees(row.final_amount)}) as paid? A paid salary cannot be changed.`)) updateSalary({ id: row.id, action: 'pay' }) }
            else if (action === 'delete') deleteSalary(row)
          }}
          filterBar={<GeneratedSwitch value={showDone} onChange={(v) => { setShowDone(v); setPostPicked([]) }} />}
          columnFilters={payFilters} onColumnFilterChange={(k, v) => setPayFilters((prev) => ({ ...prev, [k]: v }))}
          footer={totals} paginated pageSize={50} icon={<FileCheck2 className="w-5 h-5 text-blue-500" />}
        />
      )}

      {tab === VOUCHERS && <SalaryVouchers payType="monthly" periodLabel={monthLabel} vouchers={vouchers} loading={vouchersLoading} />}

      {daysFor && <DaysModal row={daysFor} month={month} onClose={() => setDaysFor(null)} />}

      {editing && (
        <SalaryEditModal key={editing.id} row={editing} saving={updating} onSave={updateSalary} onClose={() => setEditing(null)}
          details={<><strong>{editing.name}</strong> · {GROUPS[group].label} · {monthLabel(editing.period)} · Salary Earned <strong>{rupees(editing.duty_amount)}</strong></>} />
      )}
    </motion.div>
  )
}
