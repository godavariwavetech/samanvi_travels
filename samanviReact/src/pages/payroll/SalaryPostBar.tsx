import { useEffect, useRef, useState } from 'react'
import { FileCheck2 } from 'lucide-react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { GlassCard, Button, Label, DateRangePicker, LedgerLines, emptyLedgerLine, filledLedgerLines, halfFilledLedgerLine, ledgerLinesTotal, syncAutoLedgerLines } from '@/components/shared'
import type { LedgerLine } from '@/components/shared'
import { accountingService } from '@/services/accounting.service'
import { payrollService } from '@/services/payroll.service'
import { formatAmount, todayISO } from '@/lib/utils'

// On top of the Salary Payments table (Salary Generation and Monthly Salaries):
// tick salaries, fill the Debit (Salaries) and Credit (bank) panels - the same
// ones as Fuel and Laundry, several ledgers a side - and press Generate. Only
// then does each salary get its S serial number, with a Payment voucher of the
// same number waiting in Voucher Approvals.

/** A salary that can still be generated: not paid and no live voucher. */
export const canPost = (r: any) => r.status !== 'Paid' && (r.voucher_status === null || r.voucher_status === undefined)

export function SalaryPostBar({ picked, onDone }: { picked: any[]; onDone: () => void }) {
  const qc = useQueryClient()
  const [debits, setDebits] = useState<LedgerLine[]>([emptyLedgerLine()])
  const [credits, setCredits] = useState<LedgerLine[]>([emptyLedgerLine()])
  const [date, setDate] = useState(todayISO())
  const { data, refetch, isFetching } = useQuery({ queryKey: ['ledger-names'], queryFn: () => accountingService.getLedgerName() })
  const ledgers: any[] = data?.data ?? []
  // Banks first, then cash: the same groups the server accepts.
  const isBank = (l: any) => /bank/i.test(String(l.subchildtwo ?? ''))
  const creditLedgers = ledgers.filter((l) => /bank|cash/i.test(`${l.child ?? ''} ${l.subchildtwo ?? ''}`))
    .sort((a, b) => Number(isBank(b)) - Number(isBank(a)))
  const salaries = ledgers.find((l) => /expense/i.test(String(l.staticname ?? '')) && /^salar(y|ies)( account| a\/c)?$/i.test(String(l.temple_name ?? '').trim()))

  const ready = picked.filter(canPost)
  const total = ready.reduce((s, r) => s + (Number(r.final_amount) || 0), 0)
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
    mutationFn: () => payrollService.postSalaries({ ids: ready.map((r) => r.id), debit: toLines(debits), credit: toLines(credits), payment_date: date }),
    onSuccess: (res) => {
      if (res?.status !== 200) { toast.error(res?.message || 'Failed to generate'); return }
      const n: string[] = res.numbers ?? []
      toast.success(`${res.message} (${n.length > 1 ? `${n[0]} – ${n[n.length - 1]}` : n[0]}). The vouchers are in Voucher Approvals.`)
      qc.invalidateQueries({ queryKey: ['salary-generated'] })
      setDebits([salaries ? { ledger: salaries, amount: '', auto: true } : emptyLedgerLine()])
      setCredits([emptyLedgerLine()])
      onDone()
    },
    onError: () => toast.error('Server error'),
    onSettled: () => { lock.current = false },
  })
  const run = () => {
    if (lock.current || isPending) return
    if (!ready.length) { toast.error('Tick the salaries to generate'); return }
    if (!filledLedgerLines(debits).length) { toast.error('Pick the Debit ledger'); return }
    if (!filledLedgerLines(credits).length) { toast.error('Pick the Credit ledger (bank)'); return }
    const zero = ready.find((r) => !(Number(r.final_amount) > 0))
    if (zero) { toast.error(`${zero.name} has nothing to pay. Untick or edit that salary.`); return }
    if (halfFilledLedgerLine(debits) || halfFilledLedgerLine(credits)) { toast.error('Every Debit / Credit row needs a ledger and an amount'); return }
    if (!balanced) { toast.error(`Debit and Credit must both equal the ticked salaries (₹${formatAmount(total)})`); return }
    lock.current = true
    mutate()
  }

  return (
    <GlassCard className="p-5" colorBar="bg-gradient-to-r from-blue-400 to-indigo-500">
      <div className="flex flex-wrap items-end justify-between gap-4 mb-4">
        <div>
          <Label>Payment Date <span className="text-red-500">*</span></Label>
          <DateRangePicker single max={todayISO()} from={date} to={date} onChange={(r) => { if (r.fromdate) setDate(r.fromdate) }} />
        </div>
        {ready.length > 0 && (
          <div className={`flex flex-wrap gap-5 text-sm rounded-xl px-4 py-2.5 border ${balanced ? 'bg-emerald-50 border-emerald-200' : 'bg-red-50 border-red-200'}`}>
            <span>Ticked Salaries: <b>₹{formatAmount(total)}</b></span>
            <span>Debit: <b>₹{formatAmount(debitSum)}</b></span>
            <span>Credit: <b>₹{formatAmount(creditSum)}</b></span>
            <span className={balanced ? 'text-emerald-700 font-bold' : 'text-red-700 font-bold'}>{balanced ? '✓ Balanced' : 'Not balanced'}</span>
          </div>
        )}
        <Button onClick={run} disabled={isPending || !ready.length}>
          <FileCheck2 className="w-4 h-4" /> {isPending ? 'Generating…' : `Generate (${ready.length})`}
        </Button>
      </div>
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <LedgerLines side="debit" rows={debits} ledgers={ledgers} otherRows={credits} remaining={total - debitSum} onChange={setDebits} onReload={() => refetch()} reloading={isFetching} />
        <LedgerLines side="credit" rows={credits} ledgers={creditLedgers} otherRows={debits} remaining={total - creditSum} onChange={setCredits} onReload={() => refetch()} reloading={isFetching} />
      </div>
      <p className="text-xs text-slate-500 mt-3">
        Tick the salaries below, fill the Debit and Credit accounts (Add Row to use more than one) and press Generate. Each salary gets its serial number and a Payment voucher with the same number, which waits in Voucher Approvals. With more than one bank, salaries are paid from the first bank in name order until its amount is used up, then from the next.
      </p>
    </GlassCard>
  )
}
