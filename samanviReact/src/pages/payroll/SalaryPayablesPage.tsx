import { useMemo, useState } from 'react'
import { Link } from 'react-router'
import { motion } from 'motion/react'
import { CheckCircle2, Hourglass, Users, Wallet } from 'lucide-react'
import { useQuery } from '@tanstack/react-query'
import { GlassCard, Select, Input, DataTable, Badge, PageHeader } from '@/components/shared'
import type { Column } from '@/components/shared'
import { payrollService } from '@/services/payroll.service'
import { formatAmount } from '@/lib/utils'
import { SalaryPostBar, canPost, paidColumns, payFlags } from './SalaryPostBar'
import { periodCell, salaryKind, salaryPeriodLabel } from './salaryColumns'

// Pay Roll > Salary Payables: every salary moved from Salary Generation and
// Monthly Salaries, paid from here the way Accounts > Payables pays its dues.
// A salary can be paid in full or in part; a part-paid one stays with its
// balance, and a fully paid one leaves the list (Show: Completed).

const money = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0 }
const rupees = (v: unknown) => `₹${formatAmount(v)}`
const sumOf = (rows: any[], key: string) => rows.reduce((s, r) => s + (Number(r[key]) || 0), 0)
const kindBadge = (k: string) => <Badge variant={k === 'Bus Driver' ? 'info' : k === 'Van Driver' ? 'teal' : k === 'Helper' ? 'purple' : 'slate'}>{k}</Badge>
export default function SalaryPayablesPage() {
  const [view, setView] = useState<'todo' | 'done'>('todo')
  const [filters, setFilters] = useState<Record<string, string[]>>({})
  const [picked, setPicked] = useState<any[]>([])
  // What is typed in Pay Now, by salary id; empty pays the whole balance.
  const [pay, setPay] = useState<Record<string, string>>({})

  const { data, isLoading } = useQuery({
    queryKey: ['salary-generated', 'payables'],
    queryFn: () => payrollService.getGeneratedSalaries({ plain: 1 }),
    staleTime: 0,
  })
  const all: any[] = useMemo(() => ((data?.data ?? []) as any[]).map((r) => ({
    ...r, ...payFlags(r), _kind: salaryKind(r), _period: salaryPeriodLabel(r),
  })), [data])
  const todo = all.filter(canPost), done = all.filter((r) => !canPost(r))
  const rows = view === 'todo' ? todo : done
  const payOf = (r: any) => { const typed = pay[r.id]; return typed === undefined || typed.trim() === '' ? money(r.balance) : money(typed) }
  // The ticked salaries as they stand now (a payment made meanwhile included).
  const postRows = todo.filter((r) => picked.some((p) => p.id === r.id))

  const columns: Column[] = [
    { label: 'Sl No', key: '_idx', align: 'center', render: (_v, _r, i) => <span className="text-sm text-slate-500">{i + 1}</span> },
    { label: 'Employee', key: 'name', filterable: true, render: (v, r: any) => <div><div className="font-bold text-slate-800">{String(v ?? '—')}</div><div className="text-[11px] text-slate-400">{r.id_number || ''}{r.designation ? ` · ${r.designation}` : ''}</div></div> },
    { label: 'Type', key: '_kind', filterable: true, render: (v) => kindBadge(String(v)) },
    { label: 'Pay Period', key: '_period', filterable: true, render: periodCell },
    { label: 'Final Amount (₹)', key: 'final_amount', align: 'right', render: (v) => <span className="font-extrabold text-emerald-600">{rupees(v)}</span> },
    paidColumns[0], paidColumns[1],
    ...(view === 'todo' ? [{
      label: 'Pay Now (₹)', key: '_pay', align: 'right',
      render: (_v, r: any) => {
        const typed = pay[r.id] ?? ''
        const bad = typed.trim() !== '' && (!(money(typed) > 0) || money(typed) > Number(r.balance) + 0.005)
        return (
          <div className="inline-flex flex-col items-end">
            <Input words type="number" min={0} max={r.balance} step="1" className={`h-9 w-32 text-right ${bad ? 'border-red-500' : ''}`} placeholder={String(r.balance)}
              title="Leave empty to pay the whole balance, or type a smaller amount to pay a part"
              value={typed} onChange={(e) => setPay((prev) => ({ ...prev, [r.id]: e.target.value }))} />
            {bad && <span className="text-[10px] font-semibold text-red-600 mt-0.5">{money(typed) > 0 ? `At most ${rupees(r.balance)}` : 'Enter an amount'}</span>}
            {!bad && typed.trim() !== '' && money(typed) < Number(r.balance) && <span className="text-[10px] text-slate-500 mt-0.5">{rupees(Number(r.balance) - money(typed))} stays due</span>}
          </div>
        )
      },
    } as Column] : []),
    paidColumns[2], paidColumns[3],
    { label: 'Remarks', key: 'remarks', render: (v) => v ? <span className="text-xs text-slate-600">{String(v)}</span> : <span className="text-slate-300">—</span> },
  ]

  const cards = [
    { label: 'Salaries To Pay', value: todo.length, icon: Users, color: 'from-amber-400 to-orange-500' },
    { label: 'Balance To Pay', value: rupees(sumOf(todo, 'balance')), icon: Wallet, color: 'from-rose-400 to-red-500' },
    { label: 'Part Paid', value: todo.filter((r) => r.status === 'Part Paid').length, icon: Hourglass, color: 'from-sky-400 to-blue-500' },
    { label: 'Completed', value: done.filter((r) => r.status === 'Paid').length, icon: CheckCircle2, color: 'from-emerald-400 to-teal-500' },
    { label: 'Paid So Far', value: rupees(sumOf(all, 'paid_amount')), icon: Wallet, color: 'from-emerald-500 to-green-600' },
  ]

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="space-y-6">
      <PageHeader title="Salary Payables" subtitle="Pay the salaries moved from Salary Generation and Monthly Salaries, in full or in parts" />
      <div className="grid grid-cols-2 md:grid-cols-5 gap-4">
        {cards.map((c) => (
          <GlassCard key={c.label} className="p-4 flex items-center gap-3">
            <div className={`w-10 h-10 rounded-xl bg-gradient-to-br ${c.color} flex items-center justify-center flex-shrink-0`}><c.icon className="w-5 h-5 text-white" /></div>
            <div><div className="text-xl font-black text-slate-800">{c.value}</div><div className="text-xs text-slate-500 font-semibold">{c.label}</div></div>
          </GlassCard>
        ))}
      </div>
      <DataTable
        key={view}
        title={view === 'todo' ? 'Salaries To Pay' : 'Completed Salaries'}
        columns={columns} data={rows} loading={isLoading} actions={[]}
        tableTop={view === 'todo' ? <SalaryPostBar picked={postRows} payOf={payOf} onDone={() => { setPicked([]); setPay({}) }} /> : undefined}
        selectable={view === 'todo'} rowKey={(r: any) => `${r.id}|${r.balance}`} onSelectionChange={setPicked}
        filterBar={
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="text-slate-500 font-medium">Show</span>
            <Select className="h-9 w-56" value={view} onChange={(e) => { setView(e.target.value as 'todo' | 'done'); setPicked([]); setFilters({}) }}>
              <option value="todo">To be paid ({todo.length})</option>
              <option value="done">Completed ({done.length})</option>
            </Select>
            <span className="text-xs text-slate-400">
              Salaries come here from <Link to="/payroll/generation" className="text-blue-600 underline">Salary Generation</Link> and <Link to="/payroll/monthly/staff" className="text-blue-600 underline">Monthly Salaries</Link>; vouchers are approved on <Link to="/payroll/approvals" className="text-blue-600 underline">Salary Approvals</Link>.
            </span>
          </div>
        }
        columnFilters={filters} onColumnFilterChange={(k, v) => setFilters((prev) => ({ ...prev, [k]: v }))}
        footer={(list: any[]) => ({
          _idx: 'Total',
          final_amount: <span className="text-emerald-700">{rupees(sumOf(list, 'final_amount'))}</span>, paid_amount: rupees(sumOf(list, 'paid_amount')),
          balance: <span className="text-red-600">{rupees(sumOf(list, 'balance'))}</span>,
          _pay: rupees(list.reduce((s, r) => s + payOf(r), 0)),
        })}
        paginated pageSize={50} icon={<Wallet className="w-5 h-5 text-blue-500" />}
      />
    </motion.div>
  )
}
