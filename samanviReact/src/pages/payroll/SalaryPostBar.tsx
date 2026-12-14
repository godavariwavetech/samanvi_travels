import { useEffect, useRef, useState } from 'react'
import { FileCheck2 } from 'lucide-react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { GlassCard, Button, Label, DateRangePicker, SearchableSelect } from '@/components/shared'
import { accountingService } from '@/services/accounting.service'
import { payrollService } from '@/services/payroll.service'
import { todayISO } from '@/lib/utils'

// On top of the Salary Payments table (Salary Generation and Monthly Salaries):
// tick salaries, pick Debit (Salaries) and Credit (bank), press Generate. Only
// then does each salary get its S serial number, with a Payment voucher of the
// same number waiting in Voucher Approvals.

/** A salary that can still be generated: not paid and no live voucher. */
export const canPost = (r: any) => r.status !== 'Paid' && (r.voucher_status === null || r.voucher_status === undefined)

export function SalaryPostBar({ picked, onDone }: { picked: any[]; onDone: () => void }) {
  const qc = useQueryClient()
  const [debit, setDebit] = useState('')
  const [credit, setCredit] = useState('')
  const [date, setDate] = useState(todayISO())
  const { data } = useQuery({ queryKey: ['ledger-names'], queryFn: () => accountingService.getLedgerName() })
  const ledgers: any[] = data?.data ?? []
  const option = (l: any) => ({ value: String(l.id), label: String(l.temple_name ?? ''), hint: String(l.subchildtwo || l.mandal_name || '') })
  const debitOptions = ledgers.filter((l) => /expense/i.test(String(l.staticname ?? ''))).map(option)
  // Banks first, then cash: the same groups the server accepts.
  const creditOptions = ledgers.filter((l) => /bank|cash/i.test(`${l.child ?? ''} ${l.subchildtwo ?? ''}`))
    .sort((a, b) => Number(/bank/i.test(String(b.subchildtwo))) - Number(/bank/i.test(String(a.subchildtwo)))).map(option)

  // Debit starts on the Salaries ledger.
  const salariesId = debitOptions.find((o) => /^salar(y|ies)( account| a\/c)?$/i.test(o.label.trim()))?.value ?? ''
  useEffect(() => { if (salariesId) setDebit((d) => d || salariesId) }, [salariesId])

  const ready = picked.filter(canPost)
  const total = ready.reduce((s, r) => s + (Number(r.final_amount) || 0), 0)
  const lock = useRef(false)
  const { mutate, isPending } = useMutation({
    mutationFn: () => payrollService.postSalaries({ ids: ready.map((r) => r.id), debit_ledger_id: debit, credit_ledger_id: credit, payment_date: date }),
    onSuccess: (res) => {
      if (res?.status !== 200) { toast.error(res?.message || 'Failed to generate'); return }
      const n: string[] = res.numbers ?? []
      toast.success(`${res.message} (${n.length > 1 ? `${n[0]} – ${n[n.length - 1]}` : n[0]}). The vouchers are in Voucher Approvals.`)
      qc.invalidateQueries({ queryKey: ['salary-generated'] })
      onDone()
    },
    onError: () => toast.error('Server error'),
    onSettled: () => { lock.current = false },
  })
  const run = () => {
    if (lock.current || isPending) return
    if (!ready.length) { toast.error('Tick the salaries to generate'); return }
    if (!debit) { toast.error('Pick the Debit ledger'); return }
    if (!credit) { toast.error('Pick the Credit ledger (bank)'); return }
    const zero = ready.find((r) => !(Number(r.final_amount) > 0))
    if (zero) { toast.error(`${zero.name} has nothing to pay. Untick or edit that salary.`); return }
    lock.current = true
    mutate()
  }

  return (
    <GlassCard className="p-5" colorBar="bg-gradient-to-r from-blue-400 to-indigo-500">
      <div className="grid grid-cols-1 md:grid-cols-4 gap-4 items-end">
        <div>
          <Label>Debit Ledger <span className="text-red-500">*</span></Label>
          <SearchableSelect options={debitOptions} value={debit} onChange={setDebit} onClear={() => setDebit('')} placeholder="Salaries account" />
        </div>
        <div>
          <Label>Credit Ledger (Bank) <span className="text-red-500">*</span></Label>
          <SearchableSelect options={creditOptions} value={credit} onChange={setCredit} onClear={() => setCredit('')} placeholder="Select bank" />
        </div>
        <div>
          <Label>Payment Date <span className="text-red-500">*</span></Label>
          <DateRangePicker single max={todayISO()} from={date} to={date} onChange={(r) => { if (r.fromdate) setDate(r.fromdate) }} />
        </div>
        <Button className="w-full" onClick={run} disabled={isPending || !ready.length || !debit || !credit}>
          <FileCheck2 className="w-4 h-4" /> {isPending ? 'Generating…' : `Generate (${ready.length})${ready.length ? ` · ₹${total.toLocaleString('en-IN')}` : ''}`}
        </Button>
      </div>
      <p className="text-xs text-slate-500 mt-3">
        Tick the salaries below, pick both ledgers and press Generate. Each salary then gets its serial number and a Payment voucher with the same number, which waits in Voucher Approvals.
      </p>
    </GlassCard>
  )
}
