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
import { payStatusBadge } from './SalaryPostBar'
import { salaryKind, salaryPeriodLabel } from './salaryColumns'

// Salary Approvals: every Payment voucher made on Salary Payables, reviewed
// here the way Fuel and Laundry review their own records. They are not listed
// on Voucher Approvals. A voucher may pay only a part of a salary. Deleting one
// puts what it paid back on the balance of its salaries in Salary Payables.

export function useSalaryVouchers() {
  const { data, isLoading } = useQuery({ queryKey: ['salary-generated', 'vouchers'], queryFn: () => payrollService.getSalaryVouchers({}), staleTime: 0 })
  const vouchers = useMemo(() => ((data?.data ?? []) as any[]), [data])
  return { vouchers, loading: isLoading }
}

const side = (v: any, type: string) => (v.lines ?? []).filter((l: any) => l.account_type === type).map((l: any) => l.expensives).join(', ')
const STATUS = { pending: ['Awaiting Approval', 'warning'], approved: ['Approved', 'success'], rejected: ['Rejected', 'danger'] } as const

export function SalaryVouchers({ vouchers, loading }: {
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
    period_label: Array.from(new Set((v.salaries as any[]).map((s) => salaryPeriodLabel(s)))).join(', '),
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
    qc.invalidateQueries({ queryKey: ['salary-report-all'] })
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
  const remove = (r: any) => askDelete(`Voucher ${r.c_number}: what it paid of ${r.employees} salar${r.employees === 1 ? 'y goes' : 'ies go'} back to Salary Payables`, async () => {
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
    { label: 'Pay Period', key: 'period_label', filterable: true },
    { label: 'Employees', key: 'employees', align: 'center', render: (v, r: any) => <span className="font-bold text-blue-700" title={r.names}>{String(v)}</span> },
    { label: 'Debit Ledger', key: 'debit_names', filterable: true },
    { label: 'Credit Ledger', key: 'credit_names', filterable: true },
    { label: 'Amount (₹)', key: 'amount', align: 'right', render: (v) => <span className="font-bold text-emerald-700">₹{formatAmount(v)}</span> },
    { label: 'Entered By', key: 'entry_by', filterable: true, render: (v, r: any) => <div className="text-xs"><div className="font-medium text-slate-700">{String(v || '—')}</div><div className="text-slate-400">{formatDateTime(r.i_ts)}</div></div> },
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
        title={tab === 'pending' ? 'Salary Payment Vouchers Awaiting Approval' : tab === 'approved' ? 'Approved Salary Vouchers' : 'Rejected Salary Vouchers'}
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
              <DetailField label="Pay Period" value={view.period_label} />
              <DetailField label="Amount" value={`₹${formatAmount(view.amount)}`} strong />
              <DetailField label="Status" value={<Badge variant={STATUS[approvalTabOf(view.status)][1]}>{STATUS[approvalTabOf(view.status)][0]}</Badge>} />
            </DetailGrid>
            {view.remarks && <div className="rounded-xl border border-slate-200 bg-slate-50 px-4 py-2 text-sm"><span className="text-[11px] font-bold uppercase text-slate-400 mr-2">Remarks</span>{view.remarks}</div>}
            <RejectionReasonNote reason={view.rejection_reason} />
            <LedgerSideLists rows={view.lines} />
            <div data-export-table>
            <div className="flex items-center mb-2"><p className="text-xs font-bold uppercase text-slate-500">Employees</p><TableExport title={`Salary Voucher ${view.c_number}`} /></div>
            <div className="rounded-xl border border-slate-200 overflow-auto max-h-80">
              <table className="w-full text-sm">
                <thead className="sticky top-0 bg-slate-100 text-left text-[11px] font-bold uppercase text-slate-500">
                  <tr><th className="px-4 py-2">Sl No</th><th className="px-4 py-2">Group ID</th><th className="px-4 py-2">Employee</th><th className="px-4 py-2">Role</th><th className="px-4 py-2">Pay Period</th><th className="px-4 py-2 text-right">Final Amount</th><th className="px-4 py-2 text-right">Paid In This Voucher</th><th className="px-4 py-2 text-right">Paid In All</th><th className="px-4 py-2 text-right">Balance</th><th className="px-4 py-2">Payment</th><th className="px-4 py-2">Remarks</th></tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {view.salaries.map((s: any, i: number) => (
                    <tr key={s.id}>
                      <td className="px-4 py-2 text-slate-500">{i + 1}</td><td className="px-4 py-2 font-mono text-xs font-bold text-indigo-700">{s.batch_no || '—'}</td><td className="px-4 py-2 font-semibold text-slate-800">{s.name}</td>
                      <td className="px-4 py-2">{salaryKind(s)}</td><td className="px-4 py-2 whitespace-nowrap">{salaryPeriodLabel(s)}</td>
                      <td className="px-4 py-2 text-right">₹{formatAmount(s.final_amount)}</td><td className="px-4 py-2 text-right font-bold text-emerald-700">₹{formatAmount(s.pay_amount)}</td>
                      <td className="px-4 py-2 text-right">₹{formatAmount(s.paid_amount)}</td><td className="px-4 py-2 text-right font-bold text-red-600">{Number(s.balance) ? `₹${formatAmount(s.balance)}` : <span className="font-normal text-slate-300">—</span>}</td>
                      <td className="px-4 py-2 whitespace-nowrap">{payStatusBadge(s)}</td><td className="px-4 py-2 text-xs text-slate-600">{s.pay_remarks || '—'}</td>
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
