import { useState } from 'react'
import { CheckCheck, ChevronDown } from 'lucide-react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Badge, DataTable, askReason } from '@/components/shared'
import { ReferenceDetailsLink } from '@/components/shared/ReferenceDetailsLink'
import type { Column } from '@/components/shared'
import { accountingService } from '@/services/accounting.service'
import { formatDate, formatDateTime } from '@/lib/utils'

// Payables > Already Paid history: the ledger's dues that were settled without
// a voucher, who marked them and when, and any that were undone. Closed until
// the user opens it.

/** An Already Paid mark (AP00012) stands where a voucher number would. */
export const isAlreadyPaidRef = (c: unknown) => /^AP\d+$/.test(String(c ?? ''))

const amount = (v: unknown) => `₹${Number(v || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

export function AlreadyPaidList({ ledgerId, canUndo, onUndone }: { ledgerId: number; canUndo: boolean; onUndone: () => void }) {
  const qc = useQueryClient()
  const [open, setOpen] = useState(false)
  const { data } = useQuery({
    queryKey: ['payables-already-paid', ledgerId],
    queryFn: () => accountingService.getAlreadyPaid({ ledger_id: ledgerId }),
    enabled: ledgerId > 0,
  })
  const { mutate: undo, isPending } = useMutation({
    mutationFn: accountingService.undoAlreadyPaid,
    onSuccess: (res: any) => {
      if (res?.status !== 200) { toast.error(res?.message || 'Could not undo'); return }
      toast.success(res.message)
      qc.invalidateQueries({ queryKey: ['payables-already-paid'] })
      onUndone()
    },
    onError: (e: any) => toast.error(e?.response?.data?.msg || 'Server error'),
  })
  const rows = ((data?.data ?? []) as any[]).map((r) => ({ ...r, _state: r.undone_at ? 'Undone' : r.replaced ? 'No longer applies' : 'Already paid' }))
  if (!rows.length) return null

  const columns: Column[] = [
    { label: 'Sl No', key: '_sl', align: 'center', render: (_v, _r, i) => <span className="text-sm text-slate-500">{i + 1}</span> },
    { label: 'Mark No', key: 'ap_number', ownRefRender: true, render: (v) => <span className="font-mono font-semibold">{String(v)}</span> },
    { label: 'Date', key: 'row_date', render: (v) => v ? formatDate(String(v)) : '—' },
    { label: 'Ref No', key: 'ref_number', filterable: true, ownRefRender: true, render: (v) => <ReferenceDetailsLink value={v} /> },
    { label: 'Amount', key: 'amount', align: 'right', render: (v) => <span className="font-bold">{amount(v)}</span> },
    { label: 'Remarks', key: 'remarks', render: (v) => v ? String(v) : <span className="text-slate-300">—</span> },
    { label: 'Marked By', key: 'marked_by_name', filterable: true, render: (v, r: any) => <div><div>{String(v ?? '—')}</div><div className="text-[11px] text-slate-400 whitespace-nowrap">{formatDateTime(r.marked_at)}</div></div> },
    { label: 'Status', key: '_state', filterable: true, render: (v, r: any) => <div><Badge variant={r.undone_at || r.replaced ? 'slate' : 'success'}>{String(v)}</Badge>{!r.undone_at && !!r.replaced && <div className="text-[11px] text-slate-400 mt-0.5">The record was deleted or filed again later</div>}{r.undone_at && <div className="text-[11px] text-slate-400 mt-0.5">{r.undone_by_name} · {formatDateTime(r.undone_at)}<br />{r.undo_reason}</div>}</div> },
    { label: '', key: '_undo', render: (_v, r: any) => canUndo && !r.undone_at && !r.replaced ? (
      <button type="button" disabled={isPending} className="text-xs font-semibold text-red-600 hover:underline disabled:opacity-50"
        onClick={() => askReason({ title: 'Undo already paid', subject: `${r.ref_number} (${amount(r.amount)}) becomes due again`, confirmLabel: 'Undo', danger: true, onConfirm: (reason) => undo({ id: r.id, reason }) })}>Undo</button>
    ) : null },
  ]
  const total = (list: any[]) => list.filter((r) => !r.undone_at && !r.replaced).reduce((s, r) => s + Number(r.amount), 0)
  return (<div className="space-y-3">
    <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open}
      className="w-full flex items-center gap-3 rounded-2xl border border-slate-200 bg-white px-5 py-3.5 text-left shadow-sm hover:bg-slate-50 transition-colors">
      <CheckCheck className="w-5 h-5 text-violet-500 flex-shrink-0" />
      <span className="font-bold text-slate-800">Already Paid History</span>
      <span className="text-sm text-slate-500">{rows.length} record{rows.length === 1 ? '' : 's'} · {amount(total(rows))}</span>
      <span className="ml-auto text-xs font-semibold text-blue-600">{open ? 'Hide' : 'View'}</span>
      <ChevronDown className={`w-4 h-4 text-slate-400 transition-transform ${open ? 'rotate-180' : ''}`} />
    </button>
    {open && <DataTable title="Already Paid History" columns={columns} data={rows} actions={[]}
      footer={(list: any[]) => ({ ref_number: 'Total already paid', amount: amount(total(list)) })} />}
  </div>)
}
