import { useMemo, useState } from 'react'
import { AnimatePresence } from 'motion/react'
import { FileCheck2, RotateCcw, Trash2 } from 'lucide-react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import {
  ApprovalBulkButtons, ApprovalModalButtons, ApprovalRowActions, ApprovalStatusTabs, approvalTabOf, askDelete, Badge, Button,
  DataTable, DetailField, DetailGrid, LedgerSideLists, RecordModal, RejectionReasonNote,
} from '@/components/shared'
import type { ApprovalTab, Column } from '@/components/shared'
import { TableExport } from '@/components/shared/TableExport'
import ActivityHistory from '@/components/shared/ActivityHistory'
import { accountingService } from '@/services/accounting.service'
import { payrollService } from '@/services/payroll.service'
import { useCanReviseApproved } from '@/lib/approvedEditors'
import { usePermissions } from '@/lib/usePermissions'
import { formatAmount, formatDate, formatDateTime, todayISO } from '@/lib/utils'

// "Generated Vouchers" tab of Salary Generation and Monthly Salaries: every
// voucher made by Generate, reviewed here the way Fuel and Laundry review their
// own records. They are not listed on Voucher Approvals. Deleting one sends its
// salaries back to Salary Payments, to be generated again.

type PayType = 'duty' | 'monthly'
const VOUCHER_KEY = (payType: PayType) => ['salary-generated', 'vouchers', payType]

export function useSalaryVouchers(payType: PayType) {
  const { data, isLoading } = useQuery({ queryKey: VOUCHER_KEY(payType), queryFn: () => payrollService.getSalaryVouchers({ pay_type: payType }) })
  const vouchers = useMemo(() => ((data?.data ?? []) as any[]), [data])
  return { vouchers, loading: isLoading }
}

const side = (v: any, type: string) => (v.lines ?? []).filter((l: any) => l.account_type === type).map((l: any) => l.expensives).join(', ')
const STATUS = { pending: ['Awaiting Approval', 'warning'], approved: ['Approved', 'success'], rejected: ['Rejected', 'danger'] } as const

export function SalaryVouchers({ payType, periodLabel, vouchers, loading }: {
  payType: PayType
  periodLabel: (period: string) => string
  vouchers: any[]
  loading: boolean
}) {
  const qc = useQueryClient()
  const { canApprove, canDelete } = usePermissions()
  const canRevise = useCanReviseApproved()
  const [tab, setTab] = useState<ApprovalTab>('pending')
  const [filters, setFilters] = useState<Record<string, string[]>>({})
  const [picked, setPicked] = useState<any[]>([])
  const [viewNo, setViewNo] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const rows = vouchers.map((v) => ({
    ...v,
    period_label: Array.from(new Set((v.salaries as any[]).map((s) => periodLabel(s.period)))).join(', '),
    employees: v.salaries.length, names: v.salaries.map((s: any) => s.name).join(', '),
    debit_names: side(v, 'Debit Account'), credit_names: side(v, 'Credit Account'), amount: Number(v.creditanddebitamount) || 0,
  }))
  const counts: Record<ApprovalTab, number> = { pending: 0, approved: 0, rejected: 0 }
  rows.forEach((r) => { counts[approvalTabOf(r.status)]++ })
  const shown = rows.filter((r) => approvalTabOf(r.status) === tab)
  const view = rows.find((r) => r.c_number === viewNo)
  const changeTab = (t: ApprovalTab) => { setTab(t); setFilters({}); setPicked([]) }

  const { data: auditRes } = useQuery({ queryKey: ['voucher-audit', viewNo], queryFn: () => accountingService.getVoucherAudit(viewNo!), enabled: !!viewNo })

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['salary-generated'] })
    qc.invalidateQueries({ queryKey: ['voucher-audit'] })
  }
  const setStatus = async (list: any[], status: 0 | 1) => {
    if (busy || !list.length) return
    setBusy(true)
    let done = 0, problem = ''
    for (const r of list) {
      const res = await accountingService.updateVoucherStatus({
        vouchervalue: status, admin_status_by_id: localStorage.getItem('user_id'), admin_status_by_name: localStorage.getItem('usr_nm'),
        admin_status_by_date: todayISO(), rejection_reason: '', voucherdata: { c_number: r.c_number },
      }).catch((e: any) => e?.response?.data)
      if (res?.status === 200) done++
      else problem = res?.message || 'Server error'
    }
    setBusy(false)
    setPicked([])
    if (done) toast.success(`${done} voucher${done === 1 ? '' : 's'} ${status === 1 ? 'approved' : 'reopened'}`)
    if (problem) toast.error(problem)
    else setViewNo(null)
    refresh()
  }
  const markPaid = async (s: any) => {
    if (busy || !window.confirm(`Mark ${s.name}'s salary (₹${formatAmount(s.final_amount)}) as paid? A paid salary cannot be changed.`)) return
    setBusy(true)
    const res = await payrollService.updateGeneratedSalary({ id: s.id, action: 'pay' }).catch(() => null)
    setBusy(false)
    if (res?.status !== 200) { toast.error(res?.message || 'Failed to update'); return }
    toast.success(res.message)
    refresh()
  }
  const remove = (r: any) => askDelete(`Voucher ${r.c_number}: its ${r.employees} salar${r.employees === 1 ? 'y goes' : 'ies go'} back to Salary Payments`, async () => {
    const res = await payrollService.deleteSalaryVoucher({ c_number: r.c_number }).catch(() => null)
    if (res?.status !== 200) { toast.error(res?.message || 'Failed to delete'); return }
    toast.success(res.message)
    setViewNo(null)
    refresh()
  }, r)

  const columns: Column[] = [
    { label: 'Sl No', key: '_idx', align: 'center', render: (_v, _r, i) => <span className="text-sm text-slate-500">{i + 1}</span> },
    { label: 'Serial No', key: 'c_number', filterable: true, ownRefRender: true, render: (v) => <button type="button" onClick={() => setViewNo(String(v))} className="font-mono font-bold text-blue-700 hover:underline">{String(v)}</button> },
    { label: 'Payment Date', key: 'voucherdate', filterable: true, render: (v) => formatDate(String(v ?? '')) },
    { label: payType === 'monthly' ? 'Month' : 'Pay Period', key: 'period_label', filterable: true },
    { label: 'Employees', key: 'employees', align: 'center', render: (v, r: any) => <span className="font-bold text-blue-700" title={r.names}>{String(v)}</span> },
    { label: 'Debit Ledger', key: 'debit_names', filterable: true },
    { label: 'Credit Ledger', key: 'credit_names', filterable: true },
    { label: 'Amount (₹)', key: 'amount', align: 'right', render: (v) => <span className="font-bold text-emerald-700">₹{formatAmount(v)}</span> },
    { label: 'Generated By', key: 'entry_by', filterable: true, render: (v, r: any) => <div className="text-xs"><div className="font-medium text-slate-700">{String(v || '—')}</div><div className="text-slate-400">{formatDateTime(r.i_ts)}</div></div> },
    ...(tab === 'pending' ? [] : [{ label: tab === 'approved' ? 'Approved By' : 'Rejected By', key: 'admin_status_by_name', filterable: true, render: (v: unknown) => String(v || '—') } as Column]),
    {
      label: 'Actions', key: '_actions',
      render: (_v, r: any) => (
        <div className="flex gap-1.5">
          <ApprovalRowActions tab={tab} onView={() => setViewNo(r.c_number)} onApprove={() => setStatus([r], 1)} onReopen={() => setStatus([r], 0)} onDelete={() => remove(r)} />
          {tab === 'approved' && canRevise && (
            <button type="button" onClick={() => setStatus([r], 0)} title="Reopen" className="p-1.5 text-amber-600 bg-amber-50 border border-amber-100 rounded-lg hover:bg-amber-100"><RotateCcw className="w-4 h-4" /></button>
          )}
        </div>
      ),
    },
  ]

  return (
    <>
      <ApprovalStatusTabs tab={tab} onChange={changeTab} counts={counts} />
      <DataTable
        key={tab}
        title={tab === 'pending' ? 'Salary Vouchers Awaiting Approval' : tab === 'approved' ? 'Approved Salary Vouchers' : 'Rejected Salary Vouchers'}
        columns={columns} data={shown} loading={loading} actions={[]}
        rowKey={(r: any) => r.c_number}
        selectable={canApprove && tab === 'pending'} sumKey="amount" onSelectionChange={setPicked}
        selectionActions={canApprove && tab === 'pending' ? <ApprovalBulkButtons approving={busy} onApprove={() => setStatus(picked, 1)} /> : undefined}
        columnFilters={filters} onColumnFilterChange={(k, v) => setFilters((prev) => ({ ...prev, [k]: v }))}
        footer={(list: any[]) => ({ _idx: 'Total', employees: list.reduce((s, r) => s + r.employees, 0), amount: <span className="text-emerald-700">₹{formatAmount(list.reduce((s, r) => s + r.amount, 0))}</span> })}
        paginated pageSize={50} icon={<FileCheck2 className="w-5 h-5 text-blue-500" />}
      />
      <AnimatePresence>
        {view && (
          <RecordModal size="xl" title="Salary Voucher" subtitle={view.c_number} icon={<FileCheck2 className="w-4 h-4 text-blue-500" />} onClose={() => setViewNo(null)}>
            <DetailGrid cols={4}>
              <DetailField label="Payment Date" value={formatDate(String(view.voucherdate ?? ''))} />
              <DetailField label={payType === 'monthly' ? 'Month' : 'Pay Period'} value={view.period_label} />
              <DetailField label="Amount" value={`₹${formatAmount(view.amount)}`} strong />
              <DetailField label="Status" value={<Badge variant={STATUS[approvalTabOf(view.status)][1]}>{STATUS[approvalTabOf(view.status)][0]}</Badge>} />
            </DetailGrid>
            <RejectionReasonNote reason={view.rejection_reason} />
            <LedgerSideLists rows={view.lines} />
            <div data-export-table>
            <div className="flex items-center mb-2"><p className="text-xs font-bold uppercase text-slate-500">Employees</p><TableExport title={`Salary Voucher ${view.c_number}`} /></div>
            <div className="rounded-xl border border-slate-200 overflow-auto max-h-80">
              <table className="w-full text-sm">
                <thead className="sticky top-0 bg-slate-100 text-left text-[11px] font-bold uppercase text-slate-500">
                  <tr><th className="px-4 py-2">Sl No</th><th className="px-4 py-2">Employee</th><th className="px-4 py-2">Role</th><th className="px-4 py-2 text-right">Earned</th><th className="px-4 py-2 text-right">Arrears / Bonus</th><th className="px-4 py-2 text-right">Advances</th><th className="px-4 py-2 text-right">Final Amount</th><th className="px-4 py-2">Payment</th></tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {view.salaries.map((s: any, i: number) => (
                    <tr key={s.id}>
                      <td className="px-4 py-2 text-slate-500">{i + 1}</td><td className="px-4 py-2 font-semibold text-slate-800">{s.name}</td>
                      <td className="px-4 py-2 capitalize">{Number(s.is_van) === 1 ? 'Van driver' : s.person_type}</td>
                      <td className="px-4 py-2 text-right">₹{formatAmount(s.duty_amount)}</td><td className="px-4 py-2 text-right">₹{formatAmount(s.arrears)}</td>
                      <td className="px-4 py-2 text-right">₹{formatAmount(s.advances)}</td><td className="px-4 py-2 text-right font-bold">₹{formatAmount(s.final_amount)}</td>
                      <td className="px-4 py-2"><Badge variant={s.status === 'Paid' ? 'success' : 'warning'}>{s.status === 'Paid' ? 'Paid' : 'Not paid'}</Badge>
                        {s.status !== 'Paid' && canApprove && <button type="button" data-no-export disabled={busy} onClick={() => markPaid(s)} className="ml-2 text-xs font-semibold text-blue-700 underline disabled:opacity-50">Mark paid</button>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            </div>
            <div>
              <p className="text-xs font-bold uppercase text-slate-500 mb-3">History</p>
              <ActivityHistory data={auditRes?.data ?? []} initialCreator={view.entry_by} initialDate={view.i_ts} />
            </div>
            <div className="flex justify-end gap-2">
              {canDelete && approvalTabOf(view.status) === 'pending' && <Button variant="outline" onClick={() => remove(view)}><Trash2 className="w-4 h-4" /> Delete</Button>}
              {canRevise && approvalTabOf(view.status) === 'approved' && <Button variant="outline" disabled={busy} onClick={() => setStatus([view], 0)}><RotateCcw className="w-4 h-4" /> Reopen</Button>}
            </div>
            <ApprovalModalButtons tab={approvalTabOf(view.status)} onApprove={() => setStatus([view], 1)} onReopen={() => setStatus([view], 0)} />
          </RecordModal>
        )}
      </AnimatePresence>
    </>
  )
}
