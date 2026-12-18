import { useEffect, useMemo, useRef, useState } from 'react'
import { motion } from 'motion/react'
import { CalendarCheck, CheckCircle2, XCircle, CircleDashed, Users, Save, CalendarRange, Undo2, Eraser } from 'lucide-react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { GlassCard, Button, Select, Label, Input, DataTable, Badge, PageHeader, TopNavTabs, DateRangePicker } from '@/components/shared'
import type { Column } from '@/components/shared'
import { payrollService } from '@/services/payroll.service'
import { formatDate, formatDateTime, todayISO } from '@/lib/utils'
import { recentMonths, periodDates, salaryFromNote } from '@/lib/payPeriod'

// Pay Roll > Staff Attendance. Every staff member and van driver (VD), marked
// Present or Absent for the day; every day is a working day. The register tab
// shows a calendar month (1st to the last day) day by day with the monthly
// salary: monthly salary / days in the month x present days. Monthly Salaries
// pays staff and van drivers on it; a van driver's staff_id here is 'd<id>', and
// their amount is worked out there because it also depends on their trips.

type Status = 'Present' | 'Absent'
interface Mark { status: Status | ''; remarks: string }

const rupees = (v: unknown) => `₹${Number(v ?? 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`
const TABS = ['Daily Attendance', 'Attendance Register']

// An inactive person (Masters > Staff) is listed only where a day is already marked.
const inactiveTag = (r: any) => r.is_active === false
  ? <span className="ml-2 align-middle text-[10px] font-bold uppercase rounded bg-slate-200 text-slate-600 px-1.5 py-0.5">Inactive</span>
  : null
// Van drivers only: their own trips a day from Masters > Staff, else the Duty Rates default.
const tripsPerDayCell = (v: unknown, r: any) => r.person_type !== 'driver' || !v
  ? <span className="text-slate-300">—</span>
  : <span title={r.trips_per_day_own ? 'Set on Masters > Staff' : 'Default from Duty Rates'}><span className="font-bold text-blue-700">{String(v)}</span>{!r.trips_per_day_own && <span className="ml-1 text-[10px] text-slate-400">default</span>}</span>

export default function StaffAttendancePage() {
  const qc = useQueryClient()
  const today = todayISO()
  const [tab, setTab] = useState(TABS[0])
  const [date, setDate] = useState(today)
  const [marks, setMarks] = useState<Record<string, Mark>>({})
  const [dirty, setDirty] = useState(false)
  const [dayFilters, setDayFilters] = useState<Record<string, string[]>>({})

  // ── Daily ──────────────────────────────────────────────────────────────────
  const { data: dayRes, isLoading: dayLoading } = useQuery({
    queryKey: ['staff-attendance', date],
    queryFn: () => payrollService.getStaffAttendance({ date }),
  })
  const staff: any[] = dayRes?.data ?? []
  // The saved marks of the day are the starting point; edits stay local until Save.
  useEffect(() => {
    const m: Record<string, Mark> = {}
    staff.forEach((s) => { m[s.staff_id] = { status: (s.status as Status) || '', remarks: s.remarks ?? '' } })
    setMarks(m)
    setDirty(false)
  }, [dayRes]) // eslint-disable-line react-hooks/exhaustive-deps

  const setMark = (id: string, patch: Partial<Mark>) => {
    setMarks((prev) => ({ ...prev, [id]: { ...(prev[id] ?? { status: '', remarks: '' }), ...patch } }))
    setDirty(true)
  }
  // '' takes the mark (and its remarks) off again.
  const markAll = (status: Status | '') => {
    setMarks((prev) => {
      const next = { ...prev }
      staff.forEach((s) => { next[s.staff_id] = status ? { ...(next[s.staff_id] ?? { remarks: '' }), status } : { status: '', remarks: '' } })
      return next
    })
    setDirty(true)
  }

  const counts = useMemo(() => {
    let present = 0, absent = 0
    staff.forEach((s) => { const st = marks[s.staff_id]?.status; if (st === 'Present') present++; else if (st === 'Absent') absent++ })
    return { total: staff.length, present, absent, notMarked: staff.length - present - absent }
  }, [staff, marks])

  // Saved marks taken off on screen: Save removes them.
  const removed = staff.filter((s) => s.status && !marks[s.staff_id]?.status)
  // Locked from the first click until the save settles: no double save.
  const savingRef = useRef(false)
  const { mutate: saveDay, isPending: saving } = useMutation({
    mutationFn: () => payrollService.saveStaffAttendance({
      date,
      rows: staff.filter((s) => s.status || marks[s.staff_id]?.status).map((s) => ({ staff_id: s.staff_id, status: marks[s.staff_id]?.status ?? '', remarks: marks[s.staff_id]?.remarks ?? '' })),
    }),
    onSuccess: (res) => {
      if (res?.status !== 200) { toast.error(res?.message || 'Failed to save attendance'); return }
      toast.success(`${res.message} on ${formatDate(date)}`)
      setDirty(false)
      qc.invalidateQueries({ queryKey: ['staff-attendance', date] })
      qc.invalidateQueries({ queryKey: ['staff-attendance-register'] }); qc.invalidateQueries({ queryKey: ['monthly-salary-sheet'] }); qc.invalidateQueries({ queryKey: ['salary-generated'] })
    },
    onError: () => toast.error('Server error'),
    onSettled: () => { savingRef.current = false },
  })
  const handleSave = () => {
    if (savingRef.current || saving) return
    if (counts.present + counts.absent + removed.length === 0) { toast.error('Mark at least one staff member Present or Absent'); return }
    if (removed.length && !window.confirm(`Remove the attendance of ${removed.length === 1 ? removed[0].name : `${removed.length} people`} on ${formatDate(date)}? The day becomes Not marked and is not paid.`)) return
    savingRef.current = true
    saveDay()
  }

  const rows = staff.map((s) => ({ ...s, _status: marks[s.staff_id]?.status || 'Not marked' }))
  const dayColumns: Column[] = [
    { label: 'Sl No', key: '_idx', align: 'center', render: (_v, _r, i) => <span className="text-sm text-slate-500">{i + 1}</span> },
    { label: 'Staff ID', key: 'id_number', filterable: true, render: (v) => <span className="font-mono text-xs text-slate-600">{String(v || '—')}</span> },
    { label: 'Name', key: 'name', filterable: true, render: (v, r: any) => <span className="font-bold text-slate-800">{String(v ?? '—')}{inactiveTag(r)}</span> },
    { label: 'Designation', key: 'designation', filterable: true, render: (v) => v ? <Badge variant="slate">{String(v)}</Badge> : <span className="text-slate-300">—</span> },
    { label: 'Trips / Day', key: 'trips_per_day', align: 'center', render: (v, r: any) => tripsPerDayCell(v, r) },
    { label: 'Mobile', key: 'mobile', render: (v) => <span className="text-sm text-slate-600">{String(v || '—')}</span> },
    {
      label: 'Attendance', key: '_status', filterable: true,
      filterOptions: [{ label: 'Present', value: 'Present' }, { label: 'Absent', value: 'Absent' }, { label: 'Not marked', value: 'Not marked' }],
      render: (_v, r: any) => {
        const st = marks[r.staff_id]?.status
        const btn = (value: Status, Icon: typeof CheckCircle2, on: string) => (
          <button type="button" onClick={() => setMark(r.staff_id, { status: value })}
            className={`inline-flex items-center gap-1.5 h-9 px-3 rounded-xl border text-sm font-semibold transition-all ${st === value ? on : 'border-slate-200 bg-white text-slate-500 hover:bg-slate-50'}`}>
            <Icon className="w-4 h-4" /> {value}
          </button>
        )
        return (
          <div className="flex items-center gap-2">
            {btn('Present', CheckCircle2, 'border-emerald-500 bg-emerald-500 text-white shadow-sm')}
            {btn('Absent', XCircle, 'border-red-500 bg-red-500 text-white shadow-sm')}
            {st && (
              <button type="button" onClick={() => setMark(r.staff_id, { status: '', remarks: '' })} aria-label={`Remove mark: ${r.name}`} title="Remove the mark (Not marked)"
                className="inline-flex items-center gap-1 h-9 px-2 rounded-xl text-xs font-semibold text-slate-400 hover:bg-slate-100 hover:text-red-600 transition-all">
                <Eraser className="w-4 h-4" /> Remove
              </button>
            )}
          </div>
        )
      },
    },
    {
      label: 'Remarks', key: 'remarks',
      render: (_v, r: any) => <Input className="h-9 w-48" placeholder="Remarks" value={marks[r.staff_id]?.remarks ?? ''} onChange={(e) => setMark(r.staff_id, { remarks: e.target.value })} />,
    },
    { label: 'Last Marked', key: 'marked_by_name', render: (v, r: any) => v ? <div className="text-xs"><div className="font-medium text-slate-700">{String(v)}</div><div className="text-slate-400">{formatDateTime(r.marked_at)}</div></div> : <span className="text-slate-300">—</span> },
  ]

  // ── Register ───────────────────────────────────────────────────────────────
  const periods = useMemo(recentMonths, [])
  const [periodKey, setPeriodKey] = useState(periods[0].key)
  const period = periods.find((p) => p.key === periodKey) ?? periods[0]
  const dates = useMemo(() => periodDates(period), [period])
  const [regFilters, setRegFilters] = useState<Record<string, string[]>>({})
  const { data: regRes, isLoading: regLoading } = useQuery({
    queryKey: ['staff-attendance-register', period.fromdate, period.todate],
    queryFn: () => payrollService.getStaffAttendanceRegister({ fromdate: period.fromdate, todate: period.todate }),
    enabled: tab === 'Attendance Register',
  })
  const [salaryEdits, setSalaryEdits] = useState<Record<string, string>>({})
  // Unsaved marks on the register grid, key "staffId|YYYY-MM-DD": Present,
  // Absent, or '' to clear a saved mark. Saved together with one click.
  const [pending, setPending] = useState<Record<string, Status | ''>>({})
  const [wholeDay, setWholeDay] = useState('')
  const pendingCount = Object.keys(pending).length
  const savedMark = (r: any, d: string): Status | '' => (r.days?.[d] as Status) || ''
  const markOf = (r: any, d: string): Status | '' => {
    const k = `${r.staff_id}|${d}`
    return k in pending ? pending[k] : savedMark(r, d)
  }
  const setCells = (cells: { r: any; d: string; status: Status | '' }[]) => setPending((prev) => {
    const next = { ...prev }
    cells.forEach(({ r, d, status }) => {
      if (d > today) return
      const k = `${r.staff_id}|${d}`
      if (status === savedMark(r, d)) delete next[k]
      else next[k] = status
    })
    return next
  })
  // A click steps a day: Not marked -> Present -> Absent -> Not marked.
  const cycle = (r: any, d: string) => {
    const cur = markOf(r, d)
    setCells([{ r, d, status: cur === '' ? 'Present' : cur === 'Present' ? 'Absent' : '' }])
  }
  const { mutate: saveSalary } = useMutation({
    mutationFn: (v: { staff_id: string; monthly_salary: number }) => payrollService.setStaffMonthlySalary({ ...v, month: period.fromdate.slice(0, 7) }),
    onSuccess: (res) => {
      if (res?.status !== 200) { toast.error(res?.message || 'Failed to save salary'); return }
      toast.success(res.message || 'Saved')
      qc.invalidateQueries({ queryKey: ['staff-attendance-register'] }); qc.invalidateQueries({ queryKey: ['monthly-salary-sheet'] }); qc.invalidateQueries({ queryKey: ['salary-generated'] })
    },
    onError: () => toast.error('Server error'),
  })
  const commitSalary = (r: any) => {
    const raw = salaryEdits[r.staff_id]
    if (raw === undefined) return
    const n = Number(raw)
    if (raw.trim() === '' || !Number.isFinite(n) || n < 0) { toast.error('Monthly salary must be 0 or more'); return }
    if (n !== Number(r.monthly_salary)) saveSalary({ staff_id: r.staff_id, monthly_salary: n })
    setSalaryEdits((prev) => { const next = { ...prev }; delete next[r.staff_id]; return next })
  }

  const regRows: any[] = useMemo(() => (regRes?.data ?? []).map((r: any) => {
    const vals = dates.map((d) => { const k = `${r.staff_id}|${d}`; return k in pending ? pending[k] : r.days?.[d] })
    const present = vals.filter((v) => v === 'Present').length
    const absent = vals.filter((v) => v === 'Absent').length
    const perDay = dates.length ? Number(r.monthly_salary) / dates.length : 0
    return { ...r, present, absent, not_marked: dates.length - present - absent, per_day: Math.round(perDay * 100) / 100, amount: r.person_type === 'driver' ? null : Math.round(perDay * present) }
  }), [regRes, dates, pending])

  const regColumns: Column[] = useMemo(() => [
    { label: 'Sl No', key: '_idx', align: 'center', render: (_v, _r, i) => <span className="text-sm text-slate-500">{i + 1}</span> },
    { label: 'Name', key: 'name', filterable: true, render: (v, r: any) => <div><div className="font-bold text-slate-800 whitespace-nowrap">{String(v ?? '—')}{inactiveTag(r)}</div><div className="text-[10px] text-slate-400">{r.id_number} · {r.designation || '—'}{r.person_type === 'driver' && r.trips_per_day ? ` · ${r.trips_per_day} trips/day` : ''}</div></div> },
    {
      label: 'Monthly Salary (₹)', key: 'monthly_salary', align: 'right',
      render: (v, r: any) => (
        <div className="inline-flex flex-col items-end">
          <Input words type="number" min={0} className="h-9 w-28 text-right" value={salaryEdits[r.staff_id] ?? String(Number(v) || '')} placeholder="0"
            onChange={(e) => setSalaryEdits((prev) => ({ ...prev, [r.staff_id]: e.target.value }))}
            onBlur={() => commitSalary(r)} onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }} />
          {salaryFromNote(r.salary_from, period.fromdate.slice(0, 7)) && <span className="text-[10px] text-slate-400 mt-0.5 whitespace-nowrap">{salaryFromNote(r.salary_from, period.fromdate.slice(0, 7))}</span>}
        </div>
      ),
    },
    {
      label: 'Fill Row', key: '_fill', align: 'center',
      render: (_v, r: any) => {
        const open = dates.filter((d) => d <= today && markOf(r, d) === '')
        const marked = dates.filter((d) => d <= today && markOf(r, d) !== '')
        const fill = (status: Status) => setCells(open.map((d) => ({ r, d, status })))
        return (
          <div className="flex items-center gap-1" title="All P / All A fill this person's unmarked days">
            <button type="button" disabled={!open.length} onClick={() => fill('Present')} className="h-7 px-2 rounded-md border border-emerald-300 bg-emerald-50 text-[11px] font-bold text-emerald-700 disabled:opacity-30">All P</button>
            <button type="button" disabled={!open.length} onClick={() => fill('Absent')} className="h-7 px-2 rounded-md border border-red-300 bg-red-50 text-[11px] font-bold text-red-700 disabled:opacity-30">All A</button>
            <button type="button" disabled={!marked.length} onClick={() => setCells(marked.map((d) => ({ r, d, status: '' })))} title="Remove this person's marks in the month" className="h-7 px-2 rounded-md border border-slate-300 bg-slate-50 text-[11px] font-bold text-slate-600 disabled:opacity-30">Clear</button>
          </div>
        )
      },
    },
    ...dates.map((d): Column => ({
      label: d.slice(8), key: `day_${d}`, align: 'center',
      headerClassName: d === today ? 'bg-indigo-700' : undefined,
      render: (_v, r: any) => {
        if (d > today) return <span className="text-slate-200">·</span>
        const st = markOf(r, d)
        const changed = `${r.staff_id}|${d}` in pending
        return (
          <button type="button" title={`${formatDate(d)}: ${st || 'Not marked'}${changed ? ' (not saved)' : ''} - click to change`}
            onClick={() => cycle(r, d)}
            className={`w-7 h-7 rounded-md text-[11px] font-bold transition-all ${st === 'Present' ? 'bg-emerald-500 text-white' : st === 'Absent' ? 'bg-red-500 text-white' : 'bg-slate-100 text-slate-400 hover:bg-slate-200'} ${changed ? 'ring-2 ring-offset-1 ring-amber-400' : ''}`}>
            {st === 'Present' ? 'P' : st === 'Absent' ? 'A' : '–'}
          </button>
        )
      },
    })),
    { label: 'Present', key: 'present', align: 'center', render: (v) => <span className="font-bold text-emerald-600">{String(v)}</span> },
    { label: 'Absent', key: 'absent', align: 'center', render: (v) => <span className="font-bold text-red-600">{String(v)}</span> },
    { label: 'Not Marked', key: 'not_marked', align: 'center', render: (v) => <span className="text-slate-500">{String(v)}</span> },
    { label: 'Per Day (₹)', key: 'per_day', align: 'right', render: (v) => <span className="text-slate-600">{rupees(v)}</span> },
    { label: 'Amount (₹)', key: 'amount', align: 'right', render: (v) => v === null ? <span className="text-xs text-slate-400" title="Also depends on trips per day: see Monthly Salaries">By trips</span> : <span className="font-extrabold text-emerald-600">{rupees(v)}</span> },
  // eslint-disable-next-line react-hooks/exhaustive-deps
  ], [dates, today, salaryEdits, pending])

  const bulkLock = useRef(false)
  const { mutate: saveBulk, isPending: savingBulk } = useMutation({
    mutationFn: () => payrollService.saveStaffAttendanceBulk({
      rows: Object.entries(pending).map(([k, status]) => { const [staff_id, date] = k.split('|'); return { staff_id, date, status } }),
    }),
    onSuccess: (res) => {
      if (res?.status !== 200) { toast.error(res?.message || 'Failed to save attendance'); return }
      toast.success(res.message || 'Saved')
      setPending({})
      qc.invalidateQueries({ queryKey: ['staff-attendance-register'] }); qc.invalidateQueries({ queryKey: ['monthly-salary-sheet'] }); qc.invalidateQueries({ queryKey: ['salary-generated'] })
      qc.invalidateQueries({ queryKey: ['staff-attendance'] })
    },
    onError: () => toast.error('Server error'),
    onSettled: () => { bulkLock.current = false },
  })
  const handleSaveBulk = () => {
    if (bulkLock.current || savingBulk || !pendingCount) return
    const off = Object.values(pending).filter((s) => s === '').length
    if (off && !window.confirm(`${off} saved attendance mark${off === 1 ? '' : 's'} will be removed. Those days become Not marked and are not paid. Continue?`)) return
    bulkLock.current = true
    saveBulk()
  }
  const regStaff: any[] = regRes?.data ?? []
  const markWholeDay = (status: Status | '') => {
    if (!wholeDay) { toast.error('Pick the date to mark'); return }
    setCells(regStaff.map((r) => ({ r, d: wholeDay, status })))
  }
  const fillAllUnmarked = () => setCells(regStaff.flatMap((r) => dates.filter((d) => d <= today && markOf(r, d) === '').map((d) => ({ r, d, status: 'Present' as Status }))))
  const pastDates = dates.filter((d) => d <= today)

  const sumOf = (list: any[], k: string) => list.reduce((s, r) => s + (Number(r[k]) || 0), 0)

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="space-y-6">
      <PageHeader title="Staff Attendance" subtitle="Mark every staff member and van driver Present or Absent each day; the register shows each calendar month" />
      <TopNavTabs tabs={TABS} activeTab={tab} onChange={setTab} />

      {tab === 'Daily Attendance' && (<>
        <GlassCard className="p-5" colorBar="bg-gradient-to-r from-emerald-400 to-teal-500">
          <div className="flex items-end gap-4 flex-wrap">
            <div>
              <Label>Date <span className="text-red-500">*</span></Label>
              <DateRangePicker single max={today} from={date} to={date}
                onChange={(r) => { if (!r.fromdate) return; if (dirty && !window.confirm('Attendance changes for this date are not saved. Leave them?')) return; setDate(r.fromdate) }} />
            </div>
            <div className="flex items-center gap-2 flex-wrap">
              {[
                { label: 'Staff', value: counts.total, icon: Users, cls: 'border-blue-200 bg-blue-50 text-blue-700' },
                { label: 'Present', value: counts.present, icon: CheckCircle2, cls: 'border-emerald-200 bg-emerald-50 text-emerald-700' },
                { label: 'Absent', value: counts.absent, icon: XCircle, cls: 'border-red-200 bg-red-50 text-red-700' },
                { label: 'Not Marked', value: counts.notMarked, icon: CircleDashed, cls: 'border-slate-200 bg-slate-50 text-slate-600' },
              ].map((c) => (
                <div key={c.label} className={`flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-semibold ${c.cls}`}>
                  <c.icon className="w-4 h-4" /> {c.label}: <span className="text-sm font-black">{c.value}</span>
                </div>
              ))}
            </div>
            <div className="ml-auto flex items-center gap-2 flex-wrap">
              <Button variant="ghost" onClick={() => markAll('Present')} disabled={!staff.length}><CheckCircle2 className="w-4 h-4 text-emerald-600" /> All Present</Button>
              <Button variant="ghost" onClick={() => markAll('Absent')} disabled={!staff.length}><XCircle className="w-4 h-4 text-red-600" /> All Absent</Button>
              <Button variant="ghost" onClick={() => markAll('')} disabled={!(counts.present + counts.absent)}><Eraser className="w-4 h-4 text-slate-500" /> Remove All</Button>
              <Button onClick={handleSave} disabled={saving || !dirty}>
                <Save className="w-4 h-4" /> {saving ? 'Saving…' : dirty ? 'Save Attendance' : 'Saved'}
              </Button>
            </div>
          </div>
          <p className="text-xs text-slate-500 mt-3">
            Every day is a working day. A day left Not Marked is not counted as present. Attendance can be corrected at any time: <strong>Remove</strong> takes a mark off when you press Save.
          </p>
        </GlassCard>

        <DataTable
          title={`Attendance — ${formatDate(date)}`}
          columns={dayColumns}
          data={rows}
          loading={dayLoading}
          actions={[]}
          rowKey={(r: any) => String(r.staff_id)}
          columnFilters={dayFilters}
          onColumnFilterChange={(k, v) => setDayFilters((prev) => ({ ...prev, [k]: v }))}
          icon={<CalendarCheck className="w-5 h-5 text-emerald-500" />}
        />
      </>)}

      {tab === 'Attendance Register' && (<>
        <GlassCard className="p-5" colorBar="bg-gradient-to-r from-blue-400 to-indigo-500">
          <div className="flex items-end gap-4 flex-wrap">
            <div className="min-w-[18rem]">
              <Label>Month <span className="ml-1 font-normal text-slate-500">({formatDate(period.fromdate)} to {formatDate(period.todate)}, {dates.length} days)</span></Label>
              <Select value={periodKey} onChange={(e) => { if (pendingCount && !window.confirm(`${pendingCount} attendance change(s) are not saved. Leave them?`)) return; setPending({}); setPeriodKey(e.target.value) }}>
                {periods.map((p, i) => <option key={p.key} value={p.key}>{p.label}{i === 0 ? ' (current)' : ''}</option>)}
              </Select>
            </div>
            <p className="text-xs text-slate-500 flex-1 min-w-[16rem]">
              <span className="inline-block w-4 h-4 rounded bg-emerald-500 align-middle mr-1" /> Present
              <span className="inline-block w-4 h-4 rounded bg-red-500 align-middle ml-3 mr-1" /> Absent
              <span className="inline-block w-4 h-4 rounded bg-slate-100 align-middle ml-3 mr-1" /> Not marked.
              {' '}Click a day to change it (P → A → –); <strong>All P / All A</strong> fill a person's unmarked days and <strong>Clear</strong> removes their marks. Changed cells have an amber ring until you press Save.
              {' '}Amount = Monthly Salary ÷ {dates.length} days in the month × Present days; set each Monthly Salary here (saved when you leave the box). Van drivers are paid on trips per day too, so their amount is on Monthly Salaries.
            </p>
          </div>
          <div className="mt-4 flex items-end gap-3 flex-wrap border-t border-slate-100 pt-4">
            <div className="min-w-[12rem]">
              <Label>Mark a whole day</Label>
              <Select value={wholeDay} onChange={(e) => setWholeDay(e.target.value)}>
                <option value="">Select date</option>
                {pastDates.map((d) => <option key={d} value={d}>{formatDate(d)}</option>)}
              </Select>
            </div>
            <Button variant="ghost" onClick={() => markWholeDay('Present')} disabled={!wholeDay}><CheckCircle2 className="w-4 h-4 text-emerald-600" /> Everyone Present</Button>
            <Button variant="ghost" onClick={() => markWholeDay('Absent')} disabled={!wholeDay}><XCircle className="w-4 h-4 text-red-600" /> Everyone Absent</Button>
            <Button variant="ghost" onClick={() => markWholeDay('')} disabled={!wholeDay}><Eraser className="w-4 h-4 text-slate-500" /> Remove Marks</Button>
            <Button variant="ghost" onClick={fillAllUnmarked} disabled={!regStaff.length}><CheckCircle2 className="w-4 h-4 text-emerald-600" /> All Unmarked Days → Present</Button>
            <div className="ml-auto flex items-center gap-2">
              {pendingCount > 0 && <span className="text-sm font-semibold text-amber-700">{pendingCount} unsaved change{pendingCount === 1 ? '' : 's'}</span>}
              <Button variant="ghost" onClick={() => setPending({})} disabled={!pendingCount || savingBulk}><Undo2 className="w-4 h-4" /> Discard</Button>
              <Button onClick={handleSaveBulk} disabled={!pendingCount || savingBulk}>
                <Save className="w-4 h-4" /> {savingBulk ? 'Saving…' : `Save Changes${pendingCount ? ` (${pendingCount})` : ''}`}
              </Button>
            </div>
          </div>
        </GlassCard>
        <DataTable
          title={`Attendance Register — ${period.label}`}
          columns={regColumns}
          data={regRows}
          loading={regLoading}
          actions={[]}
          rowKey={(r: any) => String(r.staff_id)}
          columnFilters={regFilters}
          onColumnFilterChange={(k, v) => setRegFilters((prev) => ({ ...prev, [k]: v }))}
          footer={(list) => ({
            _idx: 'Total',
            monthly_salary: rupees(sumOf(list, 'monthly_salary')),
            present: sumOf(list, 'present'),
            absent: sumOf(list, 'absent'),
            not_marked: sumOf(list, 'not_marked'),
            amount: <span className="text-emerald-700">{rupees(sumOf(list, 'amount'))}</span>,
          })}
          icon={<CalendarRange className="w-5 h-5 text-blue-500" />}
        />
      </>)}
    </motion.div>
  )
}
