import { useMemo, useState } from 'react'
import { Link } from 'react-router'
import { motion } from 'motion/react'
import { AnimatePresence } from 'motion/react'
import { Bus, HardHat, Layers, Truck, Users, Wallet } from 'lucide-react'
import { useQuery } from '@tanstack/react-query'
import { Select, Input, DataTable, Badge, Button, PageHeader, RecordModal } from '@/components/shared'
import { SalaryBox } from './GroupBox'
import type { Column } from '@/components/shared'
import { payrollService } from '@/services/payroll.service'
import { formatAmount, formatDateTime } from '@/lib/utils'
import { SalaryPostBar, canPost, paidColumns, payFlags, payStatusBadge } from './SalaryPostBar'
import { TableExport } from '@/components/shared/TableExport'
import { groupColumn, periodCell, salaryKind, salaryPeriodLabel } from './salaryColumns'

// Pay Roll > Salary Payables: every salary moved from Salary Generation and
// Monthly Salaries, paid from here the way Accounts > Payables pays its dues.
// A salary can be paid in full or in part; a part-paid one stays with its
// balance, and a fully paid one leaves the list (Show: Completed). Everyone
// moved in one go forms a group with its own Group ID (Show: Groups).

const money = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0 }
const rupees = (v: unknown) => `₹${formatAmount(v)}`
const sumOf = (rows: any[], key: string) => rows.reduce((s, r) => s + (Number(r[key]) || 0), 0)
const kindBadge = (k: string) => <Badge variant={k === 'Bus Driver' ? 'info' : k === 'Van Driver' ? 'teal' : k === 'Helper' ? 'purple' : 'slate'}>{k}</Badge>
type View = 'todo' | 'done' | 'groups'
const KIND_ORDER = ['Van Driver', 'Bus Driver', 'Helper', 'Staff']
const uniq = (list: string[]) => Array.from(new Set(list.filter(Boolean)))

export default function SalaryPayablesPage() {
  const [view, setView] = useState<View>('todo')
  const [filters, setFilters] = useState<Record<string, string[]>>({})
  const [picked, setPicked] = useState<any[]>([])
  // What is typed in Pay Now, by salary id; empty pays the whole balance.
  const [pay, setPay] = useState<Record<string, string>>({})
  // The remark typed for each person's payment, by salary id.
  const [notes, setNotes] = useState<Record<string, string>>({})

  const { data, isLoading } = useQuery({
    queryKey: ['salary-generated', 'payables'],
    queryFn: () => payrollService.getGeneratedSalaries({ plain: 1 }),
    staleTime: 0,
  })
  // Van drivers first, then drivers, helpers and staff; names A to Z in each.
  const all: any[] = useMemo(() => ((data?.data ?? []) as any[]).map((r) => ({
    ...r, ...payFlags(r), _kind: salaryKind(r), _period: salaryPeriodLabel(r),
  })).sort((a, b) => KIND_ORDER.indexOf(a._kind) - KIND_ORDER.indexOf(b._kind) || String(a.name ?? '').trim().localeCompare(String(b.name ?? '').trim(), undefined, { sensitivity: 'base' })), [data])
  // The box picked on top: everyone, or one kind of employee.
  const [kind, setKind] = useState('')
  const shown = kind ? all.filter((r) => r._kind === kind) : all
  const todo = shown.filter(canPost), done = shown.filter((r) => !canPost(r))
  const rows = view === 'todo' ? todo : done
  // One row per move: the employees ticked together on a sheet.
  const [openGroup, setOpenGroup] = useState<string | null>(null)
  const groups: any[] = useMemo(() => {
    const by = new Map<string, any[]>()
    all.forEach((r) => { const k = String(r.batch_no || ''); if (k) by.set(k, [...(by.get(k) ?? []), r]) })
    return Array.from(by.entries()).map(([batch_no, list]) => {
      const balance = sumOf(list, 'balance'), paid = sumOf(list, 'paid_amount')
      return {
        batch_no, members: list.slice().sort((a, b) => String(a.name).localeCompare(String(b.name))), employees: list.length,
        _kinds: uniq(list.map((r) => r._kind)).join(', '), _period: uniq(list.map((r) => r._period)).join(', '),
        names: list.map((r) => r.name).join(', '),
        generated_by_name: list[0].generated_by_name, generated_at: list[0].generated_at,
        final_amount: sumOf(list, 'final_amount'), paid_amount: paid, balance,
        _state: balance <= 0 ? (paid > 0 ? 'Paid' : 'Nothing to pay') : paid > 0 ? 'Part paid' : 'Not paid',
      }
    }).sort((a, b) => String(b.batch_no).localeCompare(String(a.batch_no)))
  }, [all])
  const group = groups.find((g) => g.batch_no === openGroup)
  const payGroup = (g: any) => { setOpenGroup(null); setPicked([]); setKind(''); setView('todo'); setFilters({ batch_no: [g.batch_no] }) }
  const stateBadge = (s: string) => <Badge variant={s === 'Paid' ? 'success' : s === 'Part paid' ? 'info' : s === 'Not paid' ? 'warning' : 'default'}>{s}</Badge>
  const groupColumns: Column[] = [
    { label: 'Sl No', key: '_idx', align: 'center', render: (_v, _r, i) => <span className="text-sm text-slate-500">{i + 1}</span> },
    { label: 'Group ID', key: 'batch_no', filterable: true, ownRefRender: true, render: (v) => <button type="button" onClick={() => setOpenGroup(String(v))} className="font-mono font-bold text-indigo-700 hover:underline whitespace-nowrap">{String(v)}</button> },
    { label: 'Type', key: '_kinds', filterable: true },
    { label: 'Pay Period', key: '_period', filterable: true, render: periodCell },
    { label: 'Employees', key: 'employees', align: 'center', render: (v, r: any) => <button type="button" title={r.names} onClick={() => setOpenGroup(r.batch_no)} className="font-bold text-blue-700 underline decoration-dotted">{String(v)}</button> },
    { label: 'Final Amount (₹)', key: 'final_amount', align: 'right', render: (v) => <span className="font-extrabold text-emerald-600">{rupees(v)}</span> },
    paidColumns[0], paidColumns[1],
    { label: 'Payment', key: '_state', filterable: true, render: (v) => stateBadge(String(v)) },
    { label: 'Moved By', key: 'generated_by_name', filterable: true, render: (v, r: any) => <div className="text-xs"><div className="font-medium text-slate-700">{String(v || '—')}</div><div className="text-slate-400">{formatDateTime(r.generated_at)}</div></div> },
    { label: 'Actions', key: '_act', render: (_v, r: any) => (
      <div className="flex gap-1.5">
        <Button size="sm" variant="outline" onClick={() => setOpenGroup(r.batch_no)}>View</Button>
        {r.balance > 0 && <Button size="sm" onClick={() => payGroup(r)}>Pay</Button>}
      </div>
    ) },
  ]
  const payOf = (r: any) => { const typed = pay[r.id]; return typed === undefined || typed.trim() === '' ? money(r.balance) : money(typed) }
  // The ticked salaries as they stand now (a payment made meanwhile included).
  const postRows = todo.filter((r) => picked.some((p) => p.id === r.id))

  const columns: Column[] = [
    { label: 'Sl No', key: '_idx', align: 'center', render: (_v, _r, i) => <span className="text-sm text-slate-500">{i + 1}</span> },
    groupColumn,
    { label: 'Employee', key: 'name', filterable: true, render: (v, r: any) => <div><div className="font-bold text-slate-800">{String(v ?? '—')}</div><div className="text-[11px] text-slate-400">{r.id_number || ''}{r.designation ? ` · ${r.designation}` : ''}</div></div> },
    { label: 'Type', key: '_kind', filterable: true, render: (v) => <span className="whitespace-nowrap">{kindBadge(String(v))}</span> },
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
    {
      label: view === 'todo' ? 'Remarks (this payment)' : 'Remarks', key: 'remarks',
      render: (v, r: any) => view !== 'todo' ? (v ? <span className="text-xs text-slate-600">{String(v)}</span> : <span className="text-slate-300">—</span>) : (
        <div>
          <Input data-row-remarks maxLength={500} className="h-9 w-52" placeholder="Remarks for this person" value={notes[r.id] ?? ''} onChange={(e) => setNotes((prev) => ({ ...prev, [r.id]: e.target.value }))} />
          {v ? <div className="text-[10px] text-slate-400 mt-0.5 max-w-[13rem] truncate" title={String(v)}>Salary note: {String(v)}</div> : null}
        </div>
      ),
    },
  ]

  const boxes = [
    { kind: '', label: 'All Salaries', icon: Wallet, color: 'from-slate-500 to-slate-700' },
    { kind: 'Van Driver', label: 'VD (Van Drivers)', icon: Truck, color: 'from-teal-400 to-cyan-500' },
    { kind: 'Bus Driver', label: 'Drivers', icon: Bus, color: 'from-blue-500 to-indigo-500' },
    { kind: 'Helper', label: 'Helpers', icon: HardHat, color: 'from-violet-400 to-purple-500' },
    { kind: 'Staff', label: 'Staff', icon: Users, color: 'from-amber-400 to-orange-500' },
  ].map((b) => {
    const list = b.kind ? all.filter((r) => r._kind === b.kind) : all
    const open = list.filter(canPost)
    return { ...b, count: list.length, open: open.length, part: open.filter((r) => r.status === 'Part Paid').length, done: list.filter((r) => r.status === 'Paid').length,
      net: sumOf(list, 'final_amount'), paid: sumOf(list, 'paid_amount'), balance: sumOf(list, 'balance') }
  })

  const showBar = (
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="text-slate-500 font-medium">Show</span>
            <Select className="h-9 w-56" value={view} onChange={(e) => { setView(e.target.value as View); setPicked([]); setFilters({}) }}>
              <option value="todo">To be paid ({todo.length})</option>
              <option value="done">Completed ({done.length})</option>
              <option value="groups">Groups ({groups.length})</option>
            </Select>
            <span className="text-xs text-slate-400">
              Salaries come here from <Link to="/payroll/generation" className="text-blue-600 underline">Salary Generation</Link> and <Link to="/payroll/monthly/staff" className="text-blue-600 underline">Monthly Salaries</Link>; vouchers are approved on <Link to="/payroll/approvals" className="text-blue-600 underline">Salary Approvals</Link>.
            </span>
          </div>
  )

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="space-y-6">
      <PageHeader title="Salary Payables" subtitle="Pay the salaries moved from Salary Generation and Monthly Salaries, in full or in parts" />
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-5 gap-4">
        {boxes.map((b) => (
          <SalaryBox key={b.label} label={b.label} Icon={b.icon} color={b.color} active={kind === b.kind}
            note={b.count ? `${b.open} to pay · ${b.part} part paid · ${b.done} completed` : 'None moved yet'}
            top={{ label: 'Net Pay', value: rupees(b.net) }}
            lines={[{ label: 'Paid so far', value: rupees(b.paid), className: 'text-blue-700' }]}
            bottom={{ label: 'Balance To Pay', value: rupees(b.balance), className: 'text-red-600' }}
            onClick={() => { setKind(b.kind); setPicked([]); setFilters({}) }} />
        ))}
      </div>
      {view === 'groups' ? (
        <DataTable
          key="groups" title="Salary Groups" columns={groupColumns} data={groups} loading={isLoading} actions={[]}
          rowKey={(r: any) => r.batch_no} filterBar={showBar}
          columnFilters={filters} onColumnFilterChange={(k, v) => setFilters((prev) => ({ ...prev, [k]: v }))}
          footer={(list: any[]) => ({ _idx: 'Total', employees: sumOf(list, 'employees'), final_amount: <span className="text-emerald-700">{rupees(sumOf(list, 'final_amount'))}</span>, paid_amount: rupees(sumOf(list, 'paid_amount')), balance: <span className="text-red-600">{rupees(sumOf(list, 'balance'))}</span> })}
          paginated pageSize={50} icon={<Layers className="w-5 h-5 text-indigo-500" />}
        />
      ) : (
      <DataTable
        key={`${view}|${kind}`}
        title={`${view === 'todo' ? 'Salaries To Pay' : 'Completed Salaries'}${kind ? `: ${boxes.find((b) => b.kind === kind)?.label}` : ''}`}
        columns={columns} data={rows} loading={isLoading} actions={[]}
        tableTop={view === 'todo' ? <SalaryPostBar picked={postRows} payOf={payOf} remarkOf={(r) => notes[r.id] ?? ''} onDone={() => { setPicked([]); setPay({}); setNotes({}) }} /> : undefined}
        selectable={view === 'todo'} rowKey={(r: any) => `${r.id}|${r.balance}`} onSelectionChange={setPicked}
        filterBar={showBar}
        columnFilters={filters} onColumnFilterChange={(k, v) => setFilters((prev) => ({ ...prev, [k]: v }))}
        footer={(list: any[]) => ({
          _idx: 'Total',
          final_amount: <span className="text-emerald-700">{rupees(sumOf(list, 'final_amount'))}</span>, paid_amount: rupees(sumOf(list, 'paid_amount')),
          balance: <span className="text-red-600">{rupees(sumOf(list, 'balance'))}</span>,
          _pay: rupees(list.reduce((s, r) => s + payOf(r), 0)),
        })}
        paginated pageSize={50} icon={<Wallet className="w-5 h-5 text-blue-500" />}
      />
      )}
      <AnimatePresence>
        {group && (
          <RecordModal size="xl" title="Salary Group" subtitle={group.batch_no} icon={<Layers className="w-4 h-4 text-indigo-500" />} onClose={() => setOpenGroup(null)}>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-sm">
              <div><div className="text-[11px] font-bold uppercase text-slate-400">Pay Period</div><div className="font-semibold text-slate-800">{group._period}</div></div>
              <div><div className="text-[11px] font-bold uppercase text-slate-400">Moved By</div><div className="font-semibold text-slate-800">{group.generated_by_name || '—'} · {formatDateTime(group.generated_at)}</div></div>
              <div><div className="text-[11px] font-bold uppercase text-slate-400">Final / Paid</div><div className="font-semibold text-slate-800">{rupees(group.final_amount)} / {rupees(group.paid_amount)}</div></div>
              <div><div className="text-[11px] font-bold uppercase text-slate-400">Balance</div><div className="font-extrabold text-red-600">{rupees(group.balance)} {stateBadge(group._state)}</div></div>
            </div>
            <div data-export-table>
              <div className="flex items-center mb-2"><p className="text-xs font-bold uppercase text-slate-500">Employees ({group.employees})</p><TableExport title={`Salary Group ${group.batch_no}`} /></div>
              <div className="rounded-xl border border-slate-200 overflow-auto max-h-96">
                <table className="w-full text-sm">
                  <thead className="sticky top-0 bg-slate-100 text-left text-[11px] font-bold uppercase text-slate-500">
                    <tr><th className="px-4 py-2">Sl No</th><th className="px-4 py-2">Employee</th><th className="px-4 py-2">Type</th><th className="px-4 py-2 text-right">Final Amount</th><th className="px-4 py-2 text-right">Paid</th><th className="px-4 py-2 text-right">Balance</th><th className="px-4 py-2">Payment</th></tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {group.members.map((s: any, i: number) => (
                      <tr key={s.id}>
                        <td className="px-4 py-2 text-slate-500">{i + 1}</td><td className="px-4 py-2 font-semibold text-slate-800">{s.name}</td><td className="px-4 py-2">{s._kind}</td>
                        <td className="px-4 py-2 text-right">{rupees(s.final_amount)}</td><td className="px-4 py-2 text-right">{rupees(s.paid_amount)}</td>
                        <td className="px-4 py-2 text-right font-bold text-red-600">{Number(s.balance) ? rupees(s.balance) : <span className="font-normal text-slate-300">—</span>}</td>
                        <td className="px-4 py-2 whitespace-nowrap">{payStatusBadge(s)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
            {group.balance > 0 && <div className="flex justify-end"><Button onClick={() => payGroup(group)}><Wallet className="w-4 h-4" /> Pay this group</Button></div>}
          </RecordModal>
        )}
      </AnimatePresence>
    </motion.div>
  )
}
