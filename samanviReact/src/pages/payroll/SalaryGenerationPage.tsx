import { useMemo, useState } from 'react'
import { Link } from 'react-router'
import { motion } from 'motion/react'
import { Calculator, Search, Users, TrendingUp, Wallet, PauseCircle, CalendarRange } from 'lucide-react'
import { useQuery } from '@tanstack/react-query'
import { GlassCard, Button, Select, Label, DataTable, Badge, PageHeader } from '@/components/shared'
import type { Column } from '@/components/shared'
import { payrollService } from '@/services/payroll.service'
import { formatDate, todayISO } from '@/lib/utils'

// ── Pay period ────────────────────────────────────────────────────────────────
// Salaries run from the 21st of one month to the 20th of the next. A period is
// keyed by the month it ends in: '2026-12' = 21/11/2026 – 20/12/2026. Plain
// string arithmetic on purpose (no toISOString - IST midnight shifts the day).
const pad = (n: number) => String(n).padStart(2, '0')
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

interface Period { key: string; fromdate: string; todate: string; label: string }

function periodEnding(year: number, month: number): Period {
  const py = month === 1 ? year - 1 : year
  const pm = month === 1 ? 12 : month - 1
  return {
    key: `${year}-${pad(month)}`,
    fromdate: `${py}-${pad(pm)}-21`,
    todate: `${year}-${pad(month)}-20`,
    label: `21 ${MONTHS[pm - 1]} ${py} – 20 ${MONTHS[month - 1]} ${year}`,
  }
}

/** The running period first, then the 23 before it. */
function recentPeriods(): Period[] {
  const [y, m, d] = todayISO().split('-').map(Number)
  let year = y, month = d >= 21 ? m + 1 : m
  if (month > 12) { month = 1; year += 1 }
  const out: Period[] = []
  for (let i = 0; i < 24; i++) {
    out.push(periodEnding(year, month))
    month -= 1
    if (month < 1) { month = 12; year -= 1 }
  }
  return out
}

const rupees = (v: unknown) => `₹${Number(v ?? 0).toLocaleString('en-IN')}`

const cols: Column[] = [
  { label: 'Sl No', key: '_idx', align: 'center', render: (_v, _r, i) => <span className="text-sm text-slate-500">{i + 1}</span> },
  { label: 'ID', key: 'id_number', filterable: true, render: (v) => <span className="font-mono text-xs text-slate-600">{String(v || '—')}</span> },
  { label: 'Employee', key: 'name', filterable: true, render: (v) => <span className="font-bold text-slate-800">{String(v ?? '—')}</span> },
  { label: 'Role', key: 'role_label', filterable: true, render: (v) => <Badge variant={v === 'Driver' ? 'info' : 'purple'}>{String(v)}</Badge> },
  { label: 'Driver 1', key: 'driver1_count', align: 'center', filterable: true, render: (v, r: any) => r.person_type === 'driver' ? String(v ?? 0) : <span className="text-slate-300">—</span> },
  { label: 'Driver 2', key: 'driver2_count', align: 'center', filterable: true, render: (v, r: any) => r.person_type === 'driver' ? String(v ?? 0) : <span className="text-slate-300">—</span> },
  { label: 'Total Duties', key: 'totalduties', align: 'center', filterable: true, render: (v) => <span className="font-bold">{String(v ?? 0)}</span> },
  { label: 'Halts', key: 'halts', align: 'center', filterable: true, render: (v) => <span className={Number(v) > 0 ? 'font-semibold text-amber-600' : 'text-slate-400'}>{String(v ?? 0)}</span> },
  { label: 'Rate / Duty (₹)', key: 'rate', align: 'right', filterable: true, render: (v) => <span className="text-slate-600">{rupees(v)}</span> },
  { label: 'Duty Amount (₹)', key: 'amount', align: 'right', filterable: true, render: (v) => <span className="font-extrabold text-emerald-600">{rupees(v)}</span> },
]

const sumOf = (rows: any[], key: string) => rows.reduce((s, r) => s + (Number(r[key]) || 0), 0)

// Totals of the rows left after the column filters, under each number column.
const sheetFooter = (rows: any[]) => ({
  _idx: 'Total',
  driver1_count: sumOf(rows.filter((r) => r.person_type === 'driver'), 'driver1_count'),
  driver2_count: sumOf(rows.filter((r) => r.person_type === 'driver'), 'driver2_count'),
  totalduties: sumOf(rows, 'totalduties'),
  halts: sumOf(rows, 'halts'),
  amount: <span className="text-emerald-700">{rupees(sumOf(rows, 'amount'))}</span>,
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
]

const monthFooter = (rows: any[]) => ({
  _idx: 'Total',
  driver1_count: sumOf(rows, 'driver1_count'),
  driver2_count: sumOf(rows, 'driver2_count'),
  helper_duties: sumOf(rows, 'helper_duties'),
  totalduties: sumOf(rows, 'totalduties'),
  halts: sumOf(rows, 'halts'),
  amount: <span className="text-emerald-700">{rupees(sumOf(rows, 'amount'))}</span>,
})

export default function SalaryGenerationPage() {
  const periods = useMemo(recentPeriods, [])
  const [filter, setFilter] = useState({ period: periods[0].key, role: '' })
  const [applied, setApplied] = useState<{ fromdate: string; todate: string; role: string; label: string; key: string } | null>(null)
  const [columnFilters, setColumnFilters] = useState<Record<string, string[]>>({})
  const [monthFilters, setMonthFilters] = useState<Record<string, string[]>>({})

  const selected = periods.find((p) => p.key === filter.period) ?? periods[0]

  const { data: ratesRes } = useQuery({ queryKey: ['duty-rates'], queryFn: () => payrollService.getDutyRates() })
  const rates = ratesRes?.data ?? {}

  const { data, isLoading } = useQuery({
    queryKey: ['salary-gen', applied],
    queryFn: () => payrollService.getSalaryReport(applied),
    enabled: !!applied,
  })

  // Month-wise report: the picked period and the 11 before it.
  const monthRange = useMemo(() => {
    if (!applied) return null
    const i = periods.findIndex((p) => p.key === applied.key)
    const oldest = periods[Math.min(i + 11, periods.length - 1)]
    return { fromdate: oldest.fromdate, todate: applied.todate, role: applied.role }
  }, [applied, periods])
  const { data: monthData, isLoading: monthLoading } = useQuery({
    queryKey: ['salary-monthly', monthRange],
    queryFn: () => payrollService.getSalaryMonthly(monthRange),
    enabled: !!monthRange,
  })
  const months: any[] = useMemo(
    () => (monthData?.data ?? []).map((r: any) => ({ ...r, period_label: periodLabel(String(r.period)) })),
    [monthData],
  )

  const list: any[] = useMemo(
    () => (data?.data ?? []).map((r: any) => ({ ...r, role_label: r.person_type === 'driver' ? 'Driver' : 'Helper' })),
    [data],
  )

  const totalAmount = list.reduce((s, r) => s + (Number(r.amount) || 0), 0)
  const totalDuties = list.reduce((s, r) => s + (Number(r.totalduties) || 0), 0)
  const totalHalts = list.reduce((s, r) => s + (Number(r.halts) || 0), 0)

  const handleGenerate = () => {
    setColumnFilters({}); setMonthFilters({})
    setApplied({ fromdate: selected.fromdate, todate: selected.todate, role: filter.role, label: selected.label, key: selected.key })
  }

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="space-y-6">
      <PageHeader title="Salary Generation" subtitle="Duties per driver / helper for the pay period (21st to 20th of next month)" />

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
              <option value="driver">Drivers</option>
              <option value="helper">Helpers</option>
            </Select>
          </div>
          <div className="flex items-end">
            <Button className="w-full" onClick={handleGenerate} disabled={isLoading}>
              <Search className="w-4 h-4" /> {isLoading ? 'Generating…' : 'Generate'}
            </Button>
          </div>
        </div>
        <p className="text-xs text-slate-500 mt-4">
          Duty amount per duty: Driver <strong>{rupees(rates.driver_duty_rate ?? 500)}</strong>, Helper <strong>{rupees(rates.helper_duty_rate ?? 300)}</strong>.
          {' '}Change these in <Link to="/mainmasters/duty-rates" className="text-blue-600 underline">Main Masters → Duty Rates</Link>.
          {' '}Only approved trips are counted, each in the period of its trip date (even if approved later). Names are as per Aadhaar.
          {' '}Halts are counted but not paid here.
        </p>
      </GlassCard>

      {applied && list.length > 0 && (
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
          {[
            { label: 'Employees', value: list.length, icon: Users, color: 'from-blue-500 to-indigo-500' },
            { label: 'Total Duties', value: totalDuties, icon: TrendingUp, color: 'from-amber-400 to-orange-500' },
            { label: 'Halts', value: totalHalts, icon: PauseCircle, color: 'from-rose-400 to-red-500' },
            { label: 'Duty Amount', value: rupees(totalAmount), icon: Wallet, color: 'from-emerald-400 to-teal-500' },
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

      {applied && (
        <DataTable
          title={`Salary Sheet — ${applied.label}`}
          columns={cols}
          data={list}
          loading={isLoading}
          actions={[]}
          columnFilters={columnFilters}
          onColumnFilterChange={(k, v) => setColumnFilters((prev) => ({ ...prev, [k]: v }))}
          footer={sheetFooter}
          icon={<Calculator className="w-5 h-5 text-emerald-500" />}
        />
      )}

      {applied && (
        <DataTable
          title="Month-wise Salary Report (last 12 pay periods)"
          columns={monthCols}
          data={months}
          loading={monthLoading}
          actions={[]}
          columnFilters={monthFilters}
          onColumnFilterChange={(k, v) => setMonthFilters((prev) => ({ ...prev, [k]: v }))}
          footer={monthFooter}
          icon={<CalendarRange className="w-5 h-5 text-emerald-500" />}
        />
      )}

      {!applied && (
        <GlassCard className="p-12 text-center">
          <Calculator className="w-12 h-12 text-slate-300 mx-auto mb-4" />
          <p className="text-slate-500 font-medium">Pick a pay period and click <strong>Generate</strong> to produce the salary sheet.</p>
        </GlassCard>
      )}
    </motion.div>
  )
}
