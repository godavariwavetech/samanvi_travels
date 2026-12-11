import { useMemo, useState } from 'react'
import { X, Truck, User } from 'lucide-react'
import { GlassCard, DataTable, Badge, Label, DateRangePicker, TopNavTabs, FormModal } from '@/components/shared'
import type { Column } from '@/components/shared'
import { formatDate, todayISO } from '@/lib/utils'

// Trip Creation > Van tab: how many trips each van, or each van driver, did
// over a date range, split by status and approval. Click a van or driver to
// see the trips themselves. Counts every saved van trip (not only approved
// ones - Salary Generation counts approved trips only).

type View = 'By Van' | 'By Driver'
const VIEWS: View[] = ['By Van', 'By Driver']

const tripDate = (t: any) => String(t.trip_date ?? t.cts ?? '').split('T')[0]
const status = (t: any) => String(t.trip_run_status || 'Running').trim() || 'Running'
const approval = (t: any) => Number(t.admin_status) === 1 ? 'Approved' : Number(t.admin_status) === 2 ? 'Rejected' : 'Pending'
const isOpting = (t: any) => /^opting/i.test(String(t.driver1_name ?? '')) || (!t.driver1_id && !!t.opt_driver1_name)
const driverName = (t: any) => isOpting(t)
  ? `${t.opt_driver1_name || 'Opting driver'} (opting)`
  : String(t.driver1_name || '').trim() || 'No driver'
const driverKey = (t: any) => isOpting(t)
  ? `o:${String(t.opt_driver1_mobile || t.opt_driver1_name || '').trim().toLowerCase()}`
  : t.driver1_id ? `d:${t.driver1_id}` : `n:${String(t.driver1_name || '').trim().toLowerCase()}`
// A halted van trip has no van or driver on it.
const vanNo = (t: any) => String(t.bus_no || '').trim() || 'No van'
const statusVariant = (s: string) => s === 'Halt' ? 'danger' : s === 'Full Trip' ? 'info' : s === 'Road Service' ? 'purple' : 'success'
const firstOfMonth = () => todayISO().slice(0, 8) + '01'

interface Group {
  key: string; label: string; others: string
  total: number; running: number; full: number; road: number; halt: number
  approved: number; pending: number; rejected: number
  trips: any[]
}

const tripColumns: Column[] = [
  { label: 'Sl No', key: '_idx', align: 'center', render: (_v, _r, i) => <span className="text-sm text-slate-500">{i + 1}</span> },
  { label: 'Trip No', key: 'c_number', filterable: true, render: (v) => <span className="font-mono font-bold text-blue-700">{String(v ?? '—')}</span> },
  { label: 'Trip Date', key: '_date', filterable: true, render: (v) => formatDate(String(v)) },
  { label: 'Service No', key: 'service_no', filterable: true },
  { label: 'Van', key: '_van', filterable: true, render: (v) => <span className="font-medium">{String(v)}</span> },
  { label: 'Driver', key: '_driver', filterable: true },
  { label: 'Status', key: '_status', filterable: true, render: (v) => <Badge variant={statusVariant(String(v))}>{String(v)}</Badge> },
  { label: 'Approval', key: '_approval', filterable: true, render: (v) => <Badge variant={v === 'Approved' ? 'success' : v === 'Rejected' ? 'danger' : 'warning'}>{String(v)}</Badge> },
]

export function VanTripCounts({ trips }: { trips: any[] }) {
  const [view, setView] = useState<View>('By Van')
  const [range, setRange] = useState({ from: firstOfMonth(), to: todayISO() })
  const [open, setOpen] = useState<Group | null>(null)

  const inRange = useMemo(() => trips
    .filter((t) => String(t.vehicle_type ?? '') === 'van')
    .filter((t) => { const d = tripDate(t); return (!range.from || d >= range.from) && (!range.to || d <= range.to) })
    .map((t) => ({ ...t, _date: tripDate(t), _van: vanNo(t), _driver: driverName(t), _status: status(t), _approval: approval(t) })),
  [trips, range])

  const groups = useMemo(() => {
    const map = new Map<string, Group>()
    const others = new Map<string, Set<string>>()
    inRange.forEach((t) => {
      const key = view === 'By Van' ? `v:${t._van.toUpperCase()}` : driverKey(t)
      const label = view === 'By Van' ? t._van : t._driver
      const other = view === 'By Van' ? t._driver : t._van
      let g = map.get(key)
      if (!g) {
        g = { key, label, others: '', total: 0, running: 0, full: 0, road: 0, halt: 0, approved: 0, pending: 0, rejected: 0, trips: [] }
        map.set(key, g); others.set(key, new Set())
      }
      g.total++
      if (t._status === 'Halt') g.halt++
      else if (t._status === 'Road Service') g.road++
      else if (t._status === 'Full Trip') g.full++
      else g.running++
      if (t._approval === 'Approved') g.approved++
      else if (t._approval === 'Rejected') g.rejected++
      else g.pending++
      g.trips.push(t)
      if (other && other !== 'No van' && other !== 'No driver') others.get(key)!.add(other)
    })
    return Array.from(map.values()).map((g) => ({
      ...g,
      others: Array.from(others.get(g.key) ?? []).join(', '),
      trips: g.trips.sort((a, b) => a._date.localeCompare(b._date) || String(a.c_number).localeCompare(String(b.c_number))),
    })).sort((a, b) => b.total - a.total || a.label.localeCompare(b.label))
  }, [inRange, view])

  const num = (cls: string) => (v: unknown) => Number(v) ? <span className={`font-bold ${cls}`}>{String(v)}</span> : <span className="text-slate-300">0</span>
  const columns: Column[] = [
    { label: 'Sl No', key: '_idx', align: 'center', render: (_v, _r, i) => <span className="text-sm text-slate-500">{i + 1}</span> },
    {
      label: view === 'By Van' ? 'Van' : 'Driver', key: 'label', filterable: true,
      render: (v, r: any) => (
        <button type="button" onClick={() => setOpen(r as Group)} title="Show these trips"
          className="font-bold text-blue-700 underline decoration-dotted underline-offset-2 hover:text-blue-900 text-left">{String(v)}</button>
      ),
    },
    { label: view === 'By Van' ? 'Drivers' : 'Vans', key: 'others', filterable: true, render: (v) => <span className="text-xs text-slate-600">{String(v || '—')}</span> },
    { label: 'Total Trips', key: 'total', align: 'center', filterable: true, render: (v) => <span className="text-base font-extrabold text-blue-700">{String(v)}</span> },
    { label: 'Running', key: 'running', align: 'center', render: num('text-emerald-700') },
    { label: 'Full Trip', key: 'full', align: 'center', render: num('text-sky-700') },
    { label: 'Road Service', key: 'road', align: 'center', render: num('text-purple-700') },
    { label: 'Halt', key: 'halt', align: 'center', render: num('text-amber-600') },
    { label: 'Approved', key: 'approved', align: 'center', render: num('text-emerald-700') },
    { label: 'Pending', key: 'pending', align: 'center', render: num('text-amber-600') },
    { label: 'Rejected', key: 'rejected', align: 'center', render: num('text-red-600') },
  ]
  // Totals follow the table's search and column filters.
  const footer = (rows: Group[]) => {
    const sum = (k: keyof Group) => rows.reduce((s, g) => s + (Number(g[k]) || 0), 0)
    return { label: 'Total', total: sum('total'), running: sum('running'), full: sum('full'), road: sum('road'), halt: sum('halt'), approved: sum('approved'), pending: sum('pending'), rejected: sum('rejected') }
  }

  return (
    <GlassCard className="p-5" colorBar="bg-gradient-to-r from-teal-400 to-cyan-500">
      <div className="flex items-end justify-between gap-4 flex-wrap mb-4">
        <div className="min-w-0 flex-1 basis-[22rem]">
          <h3 className="text-base font-bold text-slate-800 flex items-center gap-2">
            {view === 'By Van' ? <Truck className="w-4 h-4 text-teal-600" /> : <User className="w-4 h-4 text-teal-600" />}
            Van Trip Count {view === 'By Van' ? 'per Van' : 'per Driver'}
          </h3>
          <p className="text-xs text-slate-500 mt-1 break-words">
            Every saved van trip from {formatDate(range.from)} to {formatDate(range.to)} ({inRange.length} trips). Click a {view === 'By Van' ? 'van' : 'driver'} to see the trips.
            {' '}Salary Generation counts approved trips only.
          </p>
        </div>
        <div className="flex items-end gap-3 flex-wrap">
          <div>
            <Label>Date / Date range</Label>
            <DateRangePicker max={todayISO()} from={range.from} to={range.to}
              onChange={(r) => setRange({ from: r.fromdate, to: r.todate || r.fromdate })} />
          </div>
          <div>
            <Label>View</Label>
            <TopNavTabs tabs={VIEWS} activeTab={view} onChange={(v) => setView(v as View)} className="mb-0 p-[3px]" />
          </div>
        </div>
      </div>
      <DataTable columns={columns} data={groups} footer={footer} paginated pageSize={25} />

      {open && (
        <FormModal size="2xl">
          <GlassCard className="p-6">
            <div className="flex justify-between items-start mb-4 gap-4">
              <div>
                <h2 className="text-lg font-bold text-slate-800">{view === 'By Van' ? 'Van' : 'Driver'} {open.label}: {open.total} trip{open.total === 1 ? '' : 's'}</h2>
                <p className="text-sm text-slate-500">
                  {formatDate(range.from)} to {formatDate(range.to)} · Running {open.running} · Full Trip {open.full} · Road Service {open.road} · Halt {open.halt}
                  {' '}· Approved {open.approved}, Pending {open.pending}, Rejected {open.rejected}
                </p>
              </div>
              <button onClick={() => setOpen(null)} className="text-slate-400 hover:text-red-500 p-1" title="Close"><X className="w-5 h-5" /></button>
            </div>
            <DataTable columns={tripColumns} data={open.trips} paginated pageSize={50} />
          </GlassCard>
        </FormModal>
      )}
    </GlassCard>
  )
}
