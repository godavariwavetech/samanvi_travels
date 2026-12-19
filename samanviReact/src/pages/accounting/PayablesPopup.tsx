import { useEffect, useRef } from 'react'
import { useQuery } from '@tanstack/react-query'
import { toast } from 'sonner'
import { accountingService } from '@/services/accounting.service'
import { createPortal } from 'react-dom'
import { PayablesView } from './PayablesViewPage'

// Payables for one ledger, opened over the report the user is on rather than
// in a second tab. The ledger - and, for an edit from Voucher Approvals, the
// voucher - come in as props, so nothing goes through localStorage, and
// closing (the Close button, a click outside, or Escape) returns to the report
// with nothing to reload.
export function PayablesPopup({ ledger, editVoucher, compact, onClose }: {
  ledger: { id: number; name: string }
  editVoucher?: any
  /** Only the dates, the table and the voucher entry: no edit banner, history or Already Paid list. */
  compact?: boolean
  onClose: () => void
}) {
  const data = {
    groupName: ledger.name,
    entries: [{ id: ledger.id, name: ledger.name, temple_name: ledger.name }],
    editVoucher,
    compact,
  }
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // A voucher / payment-history modal opened from inside the sheet takes
      // Escape first — otherwise one keypress would tear down the whole sheet
      // underneath it.
      if (e.key !== 'Escape') return
      if (document.querySelector('[data-payables-inner-modal]')) return
      onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  // The page behind must not scroll under the sheet — two live scrollbars made
  // the wheel act on whichever the pointer happened to be over.
  useEffect(() => {
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => { document.body.style.overflow = prev }
  }, [])

  // Portalled to <body> so the sheet covers the whole window. Rendered in
  // place it stays inside <main>, and the sidebar (its own stacking context at
  // z-50) painted straight over the left edge of the panel with no dimming.
  return createPortal(
    <div
      id="modal-scroll-container"
      className="fixed inset-0 z-[70] bg-slate-900/50 backdrop-blur-sm overflow-y-auto p-3 sm:p-6"
      onClick={onClose}
    >
      {/* The view's own modals portal to <body> at z-80, so they sit above this sheet. */}
      <div
        className="mx-auto max-w-[96rem] min-w-0 rounded-3xl bg-slate-50 shadow-2xl p-5 sm:p-6"
        onClick={(e) => e.stopPropagation()}
      >
        <PayablesView initialData={data} onClose={onClose} />
      </div>
    </div>,
    document.body
  )
}

// Opens a Payables voucher straight in the Payables screen, by its number: the
// same place "Open in Payables" on the voucher leads to, without the voucher
// popup in between.
export function PayablesVoucherOpener({ voucherNo, onClose }: { voucherNo: string; onClose: () => void }) {
  const { data, isLoading, isError } = useQuery({
    queryKey: ['voucher-modal', voucherNo],
    queryFn: () => accountingService.getVoucherModalData({ serviceNo: voucherNo }),
  })
  const head = data?.data?.[0]?.[0]
  const lines: any[] = data?.data?.[1] ?? []
  const debit = lines.find((r) => r.account_type === 'Debit Account' && r.ledger_id)
  const missing = !isLoading && (isError || !head || !debit)
  const told = useRef(false)
  useEffect(() => {
    if (!missing || told.current) return
    told.current = true
    toast.error(`Voucher ${voucherNo} could not be opened in Payables`)
    onClose()
  }, [missing, voucherNo, onClose])
  if (isLoading) return createPortal(
    <div className="fixed inset-0 z-[70] bg-slate-900/50 backdrop-blur-sm flex items-center justify-center">
      <div className="rounded-2xl bg-white px-6 py-4 text-sm font-semibold text-slate-700 shadow-2xl">Opening {voucherNo} in Payables…</div>
    </div>, document.body)
  if (missing) return null
  const day = (v: unknown) => v ? String(v).split('T')[0] : ''
  return (
    <PayablesPopup compact onClose={onClose}
      ledger={{ id: debit.ledger_id, name: debit.expensives }}
      editVoucher={{
        c_number: head.c_number, voucherdate: day(head.voucherdate), valueDate: day(head.valueDate),
        vehicleNo: head.vehicleNo || '', name: head.name || '', staff_type: head.staff_type || '', staff_type_id: head.staff_type_id || '',
        description: head.description || '',
        creditEntries: lines.filter((r) => r.account_type === 'Credit Account').map((r) => ({ ledger_id: r.ledger_id, amount: Number(r.amount) || 0 })),
        entry_by: head.entry_by || '', i_ts: head.i_ts || '',
      }} />
  )
}
