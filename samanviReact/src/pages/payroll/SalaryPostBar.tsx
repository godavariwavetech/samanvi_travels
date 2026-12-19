import { useEffect, useRef, useState } from 'react'
import { amountInWords } from '@/lib/amountWords'
import { FileCheck2 } from 'lucide-react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Badge, Button, Input, Label, DateRangePicker, LedgerLines, emptyLedgerLine, filledLedgerLines, halfFilledLedgerLine, ledgerLinesTotal, syncAutoLedgerLines } from '@/components/shared'
import type { Column, LedgerLine } from '@/components/shared'
import { accountingService } from '@/services/accounting.service'
import { payrollService } from '@/services/payroll.service'
import { formatAmount, formatDate, todayISO } from '@/lib/utils'

// Salary Payables, right above the table headings: tick salaries, type what is
// paid now for each (the whole balance unless a smaller amount is typed), fill
// the Debit (Salaries) and Credit (bank or any ledger) panels - the same ones as
// Fuel and Laundry, several ledgers a side - and press Pay. One Payment voucher
// is made for everything ticked; it is reviewed on Salary Approvals. A salary
// paid in part stays on the list with its balance.

/** A salary that still has something to pay. */
export const canPost = (r: any) => Number(r.balance) > 0

const dash = <span className="text-slate-300">—</span>
const VOUCHER_STATE = ['Pending approval', 'Approved', 'Rejected']

/** Not paid / Part paid / Paid. */
export const payStatusBadge = (r: any) => (
  <span className="inline-block whitespace-nowrap">
    {r.status === 'Paid' ? <Badge variant="success">Paid</Badge>
      : r.status === 'Part Paid' ? <Badge variant="info">Part paid</Badge>
      : Number(r.final_amount) > 0 ? <Badge variant="warning">Not paid</Badge> : <Badge variant="default">Nothing to pay</Badge>}
    {r.status === 'Part Paid' && <span className="block text-[10px] font-semibold text-slate-500 mt-0.5">₹{formatAmount(r.paid_amount)} of ₹{formatAmount(r.final_amount)}</span>}
  </span>
)

/** What a salary row shows about its payments; goes into each row. */
export const payFlags = (r: any) => ({
  paid_amount: Number(r.paid_amount) || 0,
  balance: Number(r.balance) || 0,
  _pay_status: r.status === 'Paid' ? 'Paid' : r.status === 'Part Paid' ? 'Part paid' : Number(r.final_amount) > 0 ? 'Not paid' : 'Nothing to pay',
  _vouchers: ((r.payments ?? []) as any[]).map((p) => `${p.c_number} ₹${formatAmount(p.amount)} ${formatDate(String(p.payment_date ?? ''))} ${VOUCHER_STATE[Number(p.voucher_status)] ?? ''}${p.remarks ? ` (${p.remarks})` : ''}`).join('; '),
})

/** Paid, Balance, the vouchers that paid it, and the status: for every table of moved salaries. */
export const paidColumns: Column[] = [
  { label: 'Paid (₹)', key: 'paid_amount', align: 'right', render: (v) => Number(v) ? <span className="font-semibold text-blue-700">₹{formatAmount(v)}</span> : dash },
  { label: 'Balance (₹)', key: 'balance', align: 'right', render: (v) => Number(v) ? <span className="font-extrabold text-red-600">₹{formatAmount(v)}</span> : dash },
  {
    label: 'Payment Vouchers', key: '_vouchers', filterable: false,
    render: (_v, r: any) => !(r.payments ?? []).length ? dash : (
      <div className="space-y-1">
        {(r.payments as any[]).map((p, i) => (
          <div key={i}>
          <div className="flex items-center gap-2 whitespace-nowrap text-xs">
            <span className="font-mono font-bold text-blue-700">{p.c_number}</span>
            <span className="font-semibold text-slate-700">₹{formatAmount(p.amount)}</span>
            <span className="text-slate-400">{formatDate(String(p.payment_date ?? ''))}</span>
            <Badge variant={Number(p.voucher_status) === 1 ? 'success' : Number(p.voucher_status) === 2 ? 'danger' : 'warning'}>{VOUCHER_STATE[Number(p.voucher_status)] ?? ''}</Badge>
          </div>
          {p.remarks && <div className="text-[11px] text-slate-500 max-w-[18rem] whitespace-normal">{p.remarks}</div>}
          </div>
        ))}
      </div>
    ),
  },
  { label: 'Payment', key: '_pay_status', filterable: true, render: (_v, r: any) => payStatusBadge(r) },
]

export function SalaryPostBar({ picked, payOf, remarkOf, onDone }: { picked: any[]; payOf: (r: any) => number; remarkOf?: (r: any) => string; onDone: () => void }) {
  // Remarks for the whole payment; each person's own is typed in their row.
  const [remarks, setRemarks] = useState('')
  const qc = useQueryClient()
  const [debits, setDebits] = useState<LedgerLine[]>([emptyLedgerLine()])
  const [credits, setCredits] = useState<LedgerLine[]>([emptyLedgerLine()])
  const [date, setDate] = useState(todayISO())
  const { data, refetch, isFetching } = useQuery({ queryKey: ['ledger-names'], queryFn: () => accountingService.getLedgerName() })
  const ledgers: any[] = data?.data ?? []
  // Every ledger can be credited; banks come first, then cash, then the rest.
  const creditRank = (l: any) => /bank/i.test(String(l.subchildtwo ?? '')) ? 0 : /bank|cash/i.test(`${l.child ?? ''} ${l.subchildtwo ?? ''}`) ? 1 : 2
  const creditLedgers = [...ledgers].sort((a, b) => creditRank(a) - creditRank(b))
  const salaries = ledgers.find((l) => /expense/i.test(String(l.staticname ?? '')) && /^salar(y|ies)( account| a\/c)?$/i.test(String(l.temple_name ?? '').trim()))

  const ready = picked.filter(canPost)
  const total = Math.round(ready.reduce((s, r) => s + (payOf(r) || 0), 0) * 100) / 100
  const due = ready.reduce((s, r) => s + (Number(r.balance) || 0), 0)
  // Debit starts on the Salaries ledger; amounts not typed by hand follow the ticks.
  const salariesId = salaries?.id
  useEffect(() => {
    if (salariesId) setDebits((d) => (d.length === 1 && !d[0].ledger && d[0].amount === '' ? [{ ledger: salaries, amount: '', auto: true }] : d))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [salariesId])
  useEffect(() => {
    setDebits((d) => syncAutoLedgerLines(d, total))
    setCredits((c) => syncAutoLedgerLines(c, total))
  }, [total, salariesId])
  const debitSum = ledgerLinesTotal(debits), creditSum = ledgerLinesTotal(credits)
  const same = (a: number, b: number) => Math.abs(a - b) < 0.005
  const balanced = total > 0 && same(debitSum, total) && same(creditSum, total)

  const lock = useRef(false)
  const toLines = (rows: LedgerLine[]) => filledLedgerLines(rows).map((r) => ({ ledger_id: r.ledger!.id, amount: Number(r.amount) }))
  const { mutate, isPending } = useMutation({
    mutationFn: () => payrollService.postSalaries({ payments: ready.map((r) => ({ id: r.id, amount: payOf(r), remarks: remarkOf?.(r) ?? '' })), remarks, debit: toLines(debits), credit: toLines(credits), payment_date: date }),
    onSuccess: (res) => {
      if (res?.status !== 200) { toast.error(res?.message || 'Failed to save the payment'); return }
      toast.success(`${String(res.message).replace('Rs ', '₹')}. Approve it in Pay Roll > Salary Approvals.`)
      qc.invalidateQueries({ queryKey: ['salary-generated'] })
      qc.invalidateQueries({ queryKey: ['salary-report-all'] })
      setDebits([salaries ? { ledger: salaries, amount: '', auto: true } : emptyLedgerLine()])
      setCredits([emptyLedgerLine()])
      setRemarks('')
      onDone()
    },
    onError: () => toast.error('Server error'),
    onSettled: () => { lock.current = false },
  })
  const run = () => {
    if (lock.current || isPending) return
    if (!ready.length) { toast.error('Tick the salaries to pay'); return }
    const none = ready.find((r) => !(payOf(r) > 0))
    if (none) { toast.error(`Enter the amount to pay for ${none.name}, or untick it`); return }
    const over = ready.find((r) => payOf(r) > Number(r.balance) + 0.005)
    if (over) { toast.error(`${over.name}: only ₹${formatAmount(over.balance)} is left to pay`); return }
    if (!filledLedgerLines(debits).length) { toast.error('Pick the Debit ledger'); return }
    if (!filledLedgerLines(credits).length) { toast.error('Pick the Credit ledger'); return }
    if (halfFilledLedgerLine(debits) || halfFilledLedgerLine(credits)) { toast.error('Every Debit / Credit row needs a ledger and an amount'); return }
    if (!balanced) { toast.error(`Debit and Credit must both equal the amount being paid (₹${formatAmount(total)})`); return }
    lock.current = true
    mutate()
  }

  return (
    <div>
      <div className="flex flex-wrap items-end justify-between gap-4 mb-3">
        <div>
          <Label>Payment Date <span className="text-red-500">*</span></Label>
          <DateRangePicker single max={todayISO()} from={date} to={date} onChange={(r) => { if (r.fromdate) setDate(r.fromdate) }} />
        </div>
        <div className="flex-1 min-w-[14rem] max-w-md">
          <Label>Remarks (for the whole payment)</Label>
          <Input data-pay-remarks maxLength={500} value={remarks} onChange={(e) => setRemarks(e.target.value)} placeholder="Optional, e.g. November salaries, first part" />
        </div>
        {ready.length > 0 && (
          <div className={`flex flex-wrap gap-5 text-sm rounded-xl px-4 py-2.5 border ${balanced ? 'bg-emerald-50 border-emerald-200' : 'bg-red-50 border-red-200'}`}>
            <span>Paying Now: <b>₹{formatAmount(total)}</b></span>
            {!same(total, due) && <span>Stays Due: <b>₹{formatAmount(due - total)}</b></span>}
            <span>Debit: <b>₹{formatAmount(debitSum)}</b></span>
            <span>Credit: <b>₹{formatAmount(creditSum)}</b></span>
            <span className={balanced ? 'text-emerald-700 font-bold' : 'text-red-700 font-bold'}>{balanced ? <>✓ Balanced <span data-amount-words className="ml-2 text-xs font-medium">{amountInWords(total)}</span></> : 'Not balanced'}</span>
          </div>
        )}
        <Button onClick={run} disabled={isPending || !ready.length}>
          <FileCheck2 className="w-4 h-4" /> {isPending ? 'Saving…' : `Pay (${ready.length})`}
        </Button>
      </div>
      <p className="text-xs text-slate-500 mb-3">
        Tick the salaries below. Each one is paid in full unless you type a smaller amount in its <b>Pay Now</b> box; the rest stays here as its balance. Fill the Debit and Credit accounts (Add Row to use more than one) and press Pay. Everything ticked goes into one Payment voucher, approved on Salary Approvals.
      </p>
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <LedgerLines side="debit" rows={debits} ledgers={ledgers} otherRows={credits} remaining={total - debitSum} onChange={setDebits} onReload={() => refetch()} reloading={isFetching} />
        <LedgerLines side="credit" rows={credits} ledgers={creditLedgers} otherRows={debits} remaining={total - creditSum} onChange={setCredits} onReload={() => refetch()} reloading={isFetching} />
      </div>
    </div>
  )
}
