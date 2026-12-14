import { useQuery } from '@tanstack/react-query'
import { X } from 'lucide-react'
import { GlassCard, DataTable, Badge, FormModal } from '@/components/shared'
import type { Column } from '@/components/shared'
import { payrollService } from '@/services/payroll.service'
import { formatDate } from '@/lib/utils'

// Salary Generation: click a person's name to see every trip behind their
// counts for the period - the same approved trips the salary sheet adds up
// (Halt trips listed as halts). A trip driven alone is 2 duties: they were both
// Driver 1 and Driver 2.
export interface DutiesTarget {
  person_type: string
  person_id: string | number
  name: string
  role_label?: string
  fromdate: string
  todate: string
  period_label?: string
}

const statusVariant = (s: string) => s === 'Halt' ? 'danger' : s === 'Full Trip' ? 'info' : s === 'Road Service' ? 'purple' : 'success'

// 1 under each slot the trip counts for, so the columns add up to the sheet's
// Driver 1 and Driver 2 counts (a halt is in neither).
const slotCount = (v: unknown) => Number(v) ? <span className="font-bold text-blue-700">{String(v)}</span> : <span className="text-slate-300">—</span>

const makeColumns = (isDriver: boolean): Column[] => [
  { label: 'Sl No', key: '_idx', align: 'center', render: (_v, _r, i) => <span className="text-sm text-slate-500">{i + 1}</span> },
  { label: 'Trip No', key: 'c_number', filterable: true, render: (v) => <span className="font-mono font-bold text-blue-700">{String(v)}</span> },
  { label: 'Trip Date', key: 'trip_date', filterable: true, render: (v) => formatDate(String(v ?? '')) },
  { label: 'Service No', key: 'service_no', filterable: true },
  { label: 'Service For', key: 'trip_for', filterable: true },
  { label: 'Bus / Van', key: 'bus_no', filterable: true, render: (v) => <span className="font-medium">{String(v || '—')}</span> },
  { label: 'Status', key: 'trip_run_status', filterable: true, render: (v) => <Badge variant={statusVariant(String(v))}>{String(v)}</Badge> },
  ...(isDriver ? [
    { label: 'Driver 1', key: 'as_driver1', align: 'center', render: slotCount },
    { label: 'Driver 2', key: 'as_driver2', align: 'center', render: slotCount },
  ] as Column[] : [{ label: 'As', key: 'role', filterable: true }]),
  { label: 'Counted As', key: 'counted_as', filterable: true, render: (v) => v === 'Halt'
    ? <span className="font-semibold text-amber-600">Halt</span>
    : <span className="font-semibold text-emerald-700">{String(v)}</span> },
]

export function PersonDutiesModal({ target, onClose }: { target: DutiesTarget; onClose: () => void }) {
  const { data: res, isLoading } = useQuery({
    queryKey: ['salary-person-duties', target.person_type, String(target.person_id), target.fromdate, target.todate],
    queryFn: () => payrollService.getSalaryPersonDuties({
      person_type: target.person_type, person_id: String(target.person_id),
      fromdate: target.fromdate, todate: target.todate,
    }),
  })
  const rows: any[] = (res?.data ?? []).map((r: any) => ({
    ...r,
    as_driver1: !r.halt && String(r.role).includes('Driver 1') ? 1 : 0,
    as_driver2: !r.halt && String(r.role).includes('Driver 2') ? 1 : 0,
    counted_as: r.halt ? 'Halt' : Number(r.duties) > 1 ? `${r.duties} Duties` : 'Duty',
  }))
  const duties = rows.filter((r) => !r.halt)
  const count = (f: (r: any) => boolean) => duties.filter(f).length
  const chip = (label: string, value: number, cls: string) => (
    <div className={`rounded-xl border px-4 py-2 ${cls}`}>
      <div className="text-[11px] font-semibold uppercase tracking-wide opacity-80">{label}</div>
      <div className="text-xl font-extrabold">{value}</div>
    </div>
  )

  return (
    <FormModal size="2xl">
      <GlassCard className="p-6">
        <div className="flex justify-between items-start mb-4 gap-4">
          <div>
            <h2 className="text-lg font-bold text-slate-800">Duties of {target.name}</h2>
            <p className="text-sm text-slate-500">
              {target.role_label ? `${target.role_label} · ` : ''}{target.period_label ? `${target.period_label} · ` : ''}
              {formatDate(target.fromdate)} to {formatDate(target.todate)} · approved trips only
            </p>
          </div>
          <button onClick={onClose} className="text-slate-400 hover:text-red-500 p-1" title="Close"><X className="w-5 h-5" /></button>
        </div>
        {isLoading ? <div className="py-10 text-center text-slate-400">Loading…</div> : res?.status !== 200 ? (
          <div className="py-10 text-center text-red-600">{res?.message || 'Could not load the duties'}</div>
        ) : (<>
          <div className="flex flex-wrap gap-3 mb-4">
            {chip('Duties', duties.reduce((s, r) => s + (Number(r.duties) || 0), 0), 'border-emerald-200 bg-emerald-50 text-emerald-800')}
            {chip('Halts', rows.length - duties.length, 'border-amber-200 bg-amber-50 text-amber-800')}
            {chip('Total Trips', rows.length, 'border-blue-200 bg-blue-50 text-blue-800')}
            {target.person_type === 'driver' && chip('As Driver 1', count((r) => String(r.role).includes('Driver 1')), 'border-slate-200 bg-slate-50 text-slate-700')}
            {target.person_type === 'driver' && chip('As Driver 2', count((r) => String(r.role).includes('Driver 2')), 'border-slate-200 bg-slate-50 text-slate-700')}
            {chip('Road Service', count((r) => r.trip_run_status === 'Road Service'), 'border-purple-200 bg-purple-50 text-purple-800')}
          </div>
          <DataTable columns={makeColumns(target.person_type === 'driver')} data={rows} paginated pageSize={50}
            footer={(list: any[]) => ({
              _idx: 'Total',
              as_driver1: list.reduce((n, r) => n + r.as_driver1, 0),
              as_driver2: list.reduce((n, r) => n + r.as_driver2, 0),
              counted_as: `${list.reduce((n, r) => n + (Number(r.duties) || 0), 0)} duties`,
            })} />
        </>)}
      </GlassCard>
    </FormModal>
  )
}
