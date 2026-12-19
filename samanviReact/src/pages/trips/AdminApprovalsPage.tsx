import { usePermissions } from '@/lib/usePermissions'
﻿import { useState, useMemo } from 'react'
import { tripDrivers, tripLineCodes, tripLineCodeList, vanTripCount } from '@/lib/tripDrivers'
import { LineCodeChips } from '@/components/shared/LineCodeChips'
import { motion, AnimatePresence } from 'motion/react'
import { CheckCircle, XCircle, Clock, X, User, FileText, ShieldCheck, Pencil, Trash2 } from 'lucide-react'
import { useCanReviseApproved } from '@/lib/approvedEditors'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { GlassCard, Button, Label, DataTable, Badge, PageHeader, DateRangePicker, TopNavTabs, ApprovalStatusTabs, ApprovalRowActions, ApprovalBulkButtons, ApprovalModalButtons, RejectionReasonNote, askDelete } from '@/components/shared'
import type { Column, ApprovalTab } from '@/components/shared'
import { PayablesVoucherOpener } from '@/pages/accounting/PayablesPopup'
import { tripsService } from '@/services/trips.service'
import { formatDate, todayISO, localDateTime } from '@/lib/utils'
import ReferenceAuditModal from '@/components/shared/ReferenceAuditModal'
import VoucherApprovalsPage from '@/pages/accounting/VoucherApprovalsPage'
import TripCreationPage from './TripCreationPage'
import { needsAuthorization, awaitingApproval, tripStage } from '@/lib/tripAuthorization'

// Authorized and waiting for its expense; once filed it is under Awaiting Approval only.
const isAuthorized = (t: any) => tripStage(t) === 'authorized'
const today = todayISO()
const firstOfMonth = today.slice(0, 8) + '01'
// Approved trips open on the last 10 days, so the long history is not loaded
// into view; the date range can still be widened.
const daysAgoISO = (n: number) => {
  const d = new Date(); d.setDate(d.getDate() - n)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
type TabKey = ApprovalTab | 'To Authorize' | 'Authorized'
// A trip's voucher ledgers, one entry per debit / credit line with its amount.
const ledgerLines = (r: any, side: 'debit' | 'credit'): { name: string; amount: number }[] => {
  const names = String(r[`${side}_lines_names`] ?? '').split('|').filter(Boolean)
  const amounts = String(r[`${side}_lines_amounts`] ?? '').split('|')
  if (names.length) return names.map((name, i) => ({ name, amount: Number(amounts[i]) || 0 }))
  const single = String(r[`${side}_ledger_name`] ?? '').trim()
  return single ? [{ name: single, amount: 0 }] : []
}

// The step between filing and approval. It only exists once someone has been
// given the Authorize grant (the server sends auth_required with every trip);
// until then trips go straight to Approval as before.

export default function AdminApprovalsPage() {
  const { canApprove, canAuthorize, canEdit } = usePermissions()
  // 'To Authorize' is this page's own first stage; the other three are the
  // standard approval tabs Fuel uses.
  const [tab, setTab] = useState<TabKey>(canAuthorize ? 'To Authorize' : 'pending')
  const [viewTrip, setViewTrip] = useState<any>(null)
  // A Payables voucher opened from the approved list's Payables Vouchers column.
  const [viewVoucher, setViewVoucher] = useState<string | null>(null)
  const [editRef, setEditRef] = useState<string | null>(null)
  const [selectedTrips, setSelectedTrips] = useState<any[]>([])
  const [bulkApproving, setBulkApproving] = useState(false)
  // To Authorize / Authorized open with no date selected, so every trip is listed until a range is picked.
  const [applied, setApplied] = useState(canAuthorize ? { from: '', to: '' } : { from: firstOfMonth, to: today })
  // Once a date is picked (or cleared) it stays as you switch tabs; until then
  // each tab opens with its own default range.
  const [datesChosen, setDatesChosen] = useState(false)
  const chooseDates = (r: { from: string; to: string }) => { setApplied(r); setDatesChosen(true) }
  const [colFilters, setColFilters] = useState<Record<string, string[]>>({})
  // Bus and van trips are reviewed apart, each with its own columns.
  const [vehicle, setVehicle] = useState<'Bus' | 'Van'>('Bus')
  const qc = useQueryClient()
  const canReviseApproved = useCanReviseApproved()

  // All trips from trip_created table (same source as TripCreationPage)
  const { data: tripData, isLoading } = useQuery({
    queryKey: ['trips'],
    queryFn: () => tripsService.getTrips1(),
    staleTime: 0,
    refetchOnWindowFocus: true,
  })

  const refreshAfterStatus = () => {
    for (const key of ['trips', 'trip-expenses', 'bs-transactions', 'pl-transactions', 'trial-balance', 'trial-balance-opening', 'daybook']) {
      qc.invalidateQueries({ queryKey: [key] })
    }
  }
  const sendStatus = (row: any, status: 0 | 1 | 2, reason = '') => tripsService.updateTripAdminStatus({
    vouchervalue: status,
    voucherdata: { id: row.id, c_number: row.c_number },
    rejection_reason: reason,
    user_id: localStorage.getItem('user_id'),
    user_nm: localStorage.getItem('usr_nm'),
    updated_date: localDateTime(),
  })
  const [updating, setUpdating] = useState(false)
  const onStatusChange = async (row: any, status: 0 | 1 | 2, reason = '') => {
    setUpdating(true)
    const res = await sendStatus(row, status, reason).catch(() => null)
    setUpdating(false)
    if (res?.status === 200) {
      toast.success(status === 1 ? 'Trip approved' : status === 2 ? 'Trip rejected' : 'Trip reopened for review')
      refreshAfterStatus()
      setViewTrip(null)
    } else {
      const message = typeof res?.data === 'string' ? res.data : res?.message || res?.msg
      toast.error(message || 'Failed to update status')
    }
  }

  const { mutate: authorize, isPending: authorizing } = useMutation({
    mutationFn: (row: any) => tripsService.authorizeTrip({
      c_number: row.c_number,
      user_id: localStorage.getItem('user_id'),
      user_nm: localStorage.getItem('usr_nm'),
    }),
    onSuccess: (res) => {
      if (res?.status === 200) {
        toast.success('Trip authorized')
        qc.invalidateQueries({ queryKey: ['trips'] })
        qc.invalidateQueries({ queryKey: ['trip-expenses'] })
        qc.invalidateQueries({ queryKey: ['trip-audit'] })
      } else toast.error(res?.data?.msg || 'Could not authorize')
    },
    onError: () => toast.error('Server error'),
  })

  // Delete (soft) any trip, approved ones too, for the approved editors; an
  // approved trip's ledger lines and voucher leave the books with it.
  const tripDeletable = (_t: any) => canReviseApproved
  const { mutate: deleteTrip, isPending: deleting } = useMutation({
    mutationFn: (row: any) => tripsService.deleteTrip({ id: row.id, c_number: row.c_number }),
    onSuccess: (res: any, row: any) => {
      if (res?.status === 200) {
        toast.success(`Trip ${row.c_number} deleted`)
        setViewTrip(null)
        for (const key of ['trips', 'trip-expenses', 'trip-audit', 'bs-transactions', 'pl-transactions', 'trial-balance', 'trial-balance-opening', 'daybook']) qc.invalidateQueries({ queryKey: [key] })
      } else toast.error(res?.msg || 'Could not delete the trip')
    },
    onError: () => toast.error('Could not delete the trip'),
  })

  const everyTrip: any[] = tripData?.data ?? []
  const isVanTrip = (t: any) => String(t.vehicle_type ?? '') === 'van'
  const allTrips = useMemo(() => everyTrip.filter((t) => isVanTrip(t) === (vehicle === 'Van')), [everyTrip, vehicle])
  const vanCount = everyTrip.filter(isVanTrip).length

  // Approve the selected trips one after another, as Fuel does.
  const runBulk = async (rows: any[]) => {
    const eligible = rows.filter(awaitingApproval)
    if (!canApprove || !eligible.length) { toast.error('Select trips that are awaiting approval'); return }
    setBulkApproving(true)
    let done = 0
    for (const row of eligible) {
      const result = await sendStatus(row, 1, '').catch(() => null)
      if (result?.status === 200) done++
    }
    setBulkApproving(false)
    setSelectedTrips([])
    if (done === eligible.length) toast.success(`${done} trip${done === 1 ? '' : 's'} approved`)
    else toast.error(`${done} of ${eligible.length} trips approved`)
    refreshAfterStatus()
  }

  const changeTab = (next: TabKey) => {
    setTab(next); setSelectedTrips([]); setColFilters({})
    if (datesChosen) return
    setApplied(next === 'To Authorize' || next === 'Authorized' ? { from: '', to: '' } : next === 'approved' ? { from: daysAgoISO(10), to: today } : { from: firstOfMonth, to: today })
  }

  // Date-range filter + status filter
  const filtered = useMemo(() => {
    const statusMap: Record<string, number> = { approved: 1, rejected: 2 }
    return allTrips.filter((t) => {
      if (tab === 'To Authorize') { if (!needsAuthorization(t)) return false }
      else if (tab === 'Authorized') { if (!isAuthorized(t)) return false }
      else if (tab === 'pending') { if (!awaitingApproval(t)) return false }
      else if (Number(t.admin_status) !== statusMap[tab]) return false
      // The date range only narrows the list once one is picked; the authorization
      // tabs start with none, so no older trip is hidden.
      const d = String(t.trip_date ?? t.cts ?? '').split('T')[0]
      if (!d) return true
      if (applied.from && d < applied.from) return false
      if (applied.to && d > applied.to) return false
      return true
    // Latest trip date on top on every tab (then the latest trip number).
    }).sort((a, b) => String(b.trip_date ?? b.cts ?? '').slice(0, 10).localeCompare(String(a.trip_date ?? a.cts ?? '').slice(0, 10))
      || String(b.c_number ?? '').localeCompare(String(a.c_number ?? ''))
      || (Number(b.id) || 0) - (Number(a.id) || 0))
  }, [allTrips, tab, applied])

  // Debit / credit ledgers as lists, so the column filters see each ledger.
  const rows = useMemo(() => filtered.map((t) => ({
    ...t,
    _drivers: tripDrivers(t),
    _line: tripLineCodes(t),
    _trips: vanTripCount(t),
    debit_ledger_name: ledgerLines(t, 'debit').map((l) => l.name),
    credit_ledger_name: ledgerLines(t, 'credit').map((l) => l.name),
    _debit: ledgerLines(t, 'debit'), _credit: ledgerLines(t, 'credit'), _paid: t.paid_refs ? 'Paid' : 'Not paid',
  })), [filtered])

  const pendingCount = allTrips.filter(awaitingApproval).length
  const authorizedCount = allTrips.filter(isAuthorized).length
  const authorizeCount = allTrips.filter(needsAuthorization).length
  const approvedCount = allTrips.filter((t) => Number(t.admin_status) === 1).length
  const rejectedCount = allTrips.filter((t) => Number(t.admin_status) === 2).length

  const dash = (v: unknown) => String(v ?? '').trim() ? String(v) : <span className="text-slate-300">—</span>
  const money = (v: unknown) => Number(v) ? <span className="text-sm font-semibold">{Number(v).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span> : <span className="text-slate-300 text-xs">—</span>
  // Same columns, in the same order, as the Trip Records table on Trip Creation;
  // the money columns are picked out with a green header.
  const authStage = tab === 'To Authorize' || tab === 'Authorized'
  const isVan = vehicle === 'Van'
  // Each ledger on its own line with its amount under the name.
  const ledgerCell = (lines: { name: string; amount: number }[]) => !lines?.length ? <span className="text-slate-300">—</span> : (
    <div className="space-y-1.5">
      {lines.map((l, i) => (
        <div key={i} className="leading-tight">
          <div className="text-sm text-slate-800">{l.name}</div>
          {l.amount > 0 && <div className="text-xs font-semibold text-slate-500">₹{l.amount.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</div>}
        </div>
      ))}
    </div>
  )
  const buildCols = (): Column[] => [
    { label: 'Sl No', key: '_sl', align: 'center', render: (_v, _r, i) => i + 1 },
    {
      label: 'Ref ID', key: 'c_number', ownRefRender: true, filterable: true,
      render: (v, r: any) => (
        <button type="button" onClick={() => r.c_number && setViewTrip(r)}
          className="font-bold text-blue-600 hover:text-blue-800 hover:underline">{String(v ?? `#${r.id}`)}</button>
      ),
    },
    { label: 'Date', key: 'trip_date', render: (v) => formatDate(v) },
    {
      label: 'Status', key: 'trip_run_status', filterable: true,
      filterOptions: [{ label: 'Running', value: 'Running' }, { label: 'Full Trip', value: 'Full Trip' }, { label: 'Road Service', value: 'Road Service' }, { label: 'Halt', value: 'Halt' }],
      render: (v) => <Badge variant={v === 'Halt' ? 'danger' : v === 'Full Trip' ? 'info' : v === 'Road Service' ? 'purple' : 'success'}>{String(v ?? 'Running')}</Badge>,
    },
    { label: isVan ? 'Van No' : 'Bus No', key: 'bus_no', filterable: true, render: (v) => <span className="font-semibold">{String(v ?? '—')}</span> },
    { label: 'Service For', key: 'trip_for', filterable: true, render: dash },
    // A van trip's services read in its line codes (service · code (start) · Pick/Drop).
    ...(isVan ? [
      { label: 'Line Code', key: '_line', filterable: true, render: (_v: unknown, r: any) => <LineCodeChips codes={tripLineCodeList(r)} /> } as Column,
      { label: 'No. of Trips', key: '_trips', align: 'center', filterable: true, render: (v: unknown) => <span className="font-bold text-blue-700">{String(v ?? 0)}</span> } as Column,
      { label: 'Driver', key: 'driver1_name', filterable: true, render: (v: unknown, r: any) => dash(v || r.opt_driver1_name) } as Column,
      { label: 'Hirer / Opting', key: 'hirer_name', filterable: true, render: (v: unknown, r: any) => dash(v || r.opt_driver1_name) } as Column,
    ] : [
      { label: 'Service No', key: 'service_no', filterable: true, render: dash } as Column,
      { label: 'Up/Down', key: 'up_down', filterable: true, render: dash } as Column,
      { label: 'Driver 1', key: 'driver1_name', filterable: true, render: (v: unknown, r: any) => dash(v || r.opt_driver1_name) } as Column,
      { label: 'Driver 2', key: 'driver2_name', filterable: true, render: (v: unknown, r: any) => dash(v || r.opt_driver2_name) } as Column,
      // One filter for a driver's every trip, as Driver 1 or Driver 2 (as Salary
      // counts them) - not on To Authorize, where Driver 1 / Driver 2 are enough.
      ...(tab === 'To Authorize' ? [] : [{ label: 'Driver (1 or 2)', key: '_drivers', filterable: true, render: (v: unknown) => dash((v as string[] | undefined)?.join(' / ')) } as Column]),
      { label: 'Helper', key: 'helper_name', filterable: true, render: (v: unknown, r: any) => dash(v || r.opt_helper_name) } as Column,
      { label: 'Conductor', key: 'conductor_name', filterable: true, render: dash } as Column,
    ]),
    { label: 'Paid To', key: 'paid_to_name', filterable: true, render: dash },
    ...(authStage ? [] : [
      { label: 'Amount', key: 'booking_amount', headerClassName: 'bg-emerald-600', render: (v: unknown, r: any) => money(v || r.total_amount) } as Column,
      { label: 'Debit Ledger', key: 'debit_ledger_name', filterable: true, headerClassName: 'bg-emerald-600', render: (_v: unknown, r: any) => ledgerCell(r._debit) } as Column,
      { label: 'Credit Ledger', key: 'credit_ledger_name', filterable: true, headerClassName: 'bg-emerald-600', render: (_v: unknown, r: any) => ledgerCell(r._credit) } as Column,
    ]),
    // The Payables vouchers (or Already Paid marks) that paid the trip's dues;
    // a voucher number opens that voucher's details.
    ...(tab === 'approved' ? [{
      label: 'Payables Vouchers', key: '_paid', filterable: true, ownRefRender: true, headerClassName: 'bg-emerald-600',
      filterOptions: ['Paid', 'Not paid'].map((o) => ({ label: o, value: o })),
      render: (_v: unknown, r: any) => {
        const list = String(r.paid_refs ?? '').split('|').filter(Boolean).map((x) => { const [no, amount, date, ...name] = x.split(':'); return { no, amount: Number(amount) || 0, date, name: name.join(':') } })
        if (!list.length) return <span className="inline-block whitespace-nowrap rounded-full bg-amber-50 border border-amber-200 px-2 py-0.5 text-[11px] font-semibold text-amber-700" title="No payment has been made for this trip in Payables yet">Not paid yet</span>
        return (
          <div className="min-w-[12rem] space-y-0.5 text-xs">
            {list.map((x, i) => (
              <div key={i} className="flex items-center gap-2 whitespace-nowrap" title={x.name ? `Paid to ${x.name}` : undefined}>
                {/^(AP|Paid)/.test(x.no)
                  ? <span className="font-mono font-bold text-slate-600" title="Marked Already Paid in Payables (no voucher)">{x.no}</span>
                  : <button type="button" data-payable-voucher onClick={() => setViewVoucher(x.no)} title="Open this voucher in Payables" className="font-mono font-bold text-blue-700 underline decoration-dotted underline-offset-2 hover:text-blue-900">{x.no}</button>}
                {x.date && <span className="text-slate-500">{formatDate(x.date)}</span>}
                <span className="font-semibold text-emerald-700">₹{x.amount.toLocaleString('en-IN')}</span>
                {x.name && <span className="text-slate-400 truncate max-w-[9rem]">{x.name}</span>}
              </div>
            ))}
          </div>
        )
      },
    } as Column] : []),
    // The expense's own remarks once it is filed; the trip's from creation before that.
    { label: 'Remarks', key: 'remarks', render: (v, r: any) => <span className="text-xs text-slate-500 truncate max-w-[10rem] block">{String(r.expense_remarks || v || '—')}</span> },
    ...(tab === 'rejected' ? [{ label: 'Reason', key: 'rejection_reason', render: (v: unknown) => v ? <span className="text-red-700 text-xs max-w-[220px] line-clamp-2 block">{String(v)}</span> : <span className="text-slate-300">—</span> } as Column] : []),
    {
      label: 'Action', key: 'id',
      render: (_, row: any) => (
        <div className="flex gap-1.5 items-center">
          {canAuthorize && needsAuthorization(row) && (
            <Button size="sm" disabled={authorizing} onClick={() => authorize(row)}>
              <ShieldCheck className="w-3.5 h-3.5" /> Authorize
            </Button>
          )}
          {!authStage && (
            <ApprovalRowActions tab={tab as ApprovalTab}
              onView={() => setViewTrip(row)}
              onApprove={() => onStatusChange(row, 1)} onReopen={() => onStatusChange(row, 0)} />
          )}
          {authStage && (
            <button type="button" onClick={() => setViewTrip(row)} className="text-xs font-bold text-blue-600 hover:underline">View</button>
          )}
          {canReviseApproved && (
            <button type="button" title="Edit the trip" onClick={() => setEditRef(String(row.c_number))}
              className="p-1.5 text-slate-600 bg-slate-50 border border-slate-200 rounded-lg hover:bg-slate-100"><Pencil className="w-4 h-4" /></button>
          )}
          {tripDeletable(row) && (
            <button type="button" title="Delete the trip" disabled={deleting}
              onClick={() => askDelete(`Trip ${row.c_number}`, () => deleteTrip(row), row)}
              className="p-1.5 text-red-600 bg-red-50 border border-red-100 rounded-lg hover:bg-red-100 disabled:opacity-50"><Trash2 className="w-4 h-4" /></button>
          )}
        </div>
      ),
    },
  ]

  const leadingTabs = [
    ...(canAuthorize ? [{ key: 'To Authorize', label: 'To Authorize', desc: 'Needs authorization', count: authorizeCount, Icon: ShieldCheck, color: 'text-teal-700', activeBg: 'bg-teal-50', activeBorder: 'border-teal-300' }] : []),
    ...(canAuthorize || authorizedCount > 0 ? [{ key: 'Authorized', label: 'Authorized', desc: 'Waiting for its expense', count: authorizedCount, Icon: CheckCircle, color: 'text-sky-700', activeBg: 'bg-sky-50', activeBorder: 'border-sky-300' }] : []),
  ]
  const tabCounts = { pending: pendingCount, approved: approvedCount, rejected: rejectedCount }

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="space-y-5">
      <PageHeader title="Trip Approvals" subtitle="Review pending trips and approve or reject them" />

      <TopNavTabs tabs={['Bus', 'Van']} activeTab={vehicle}
        onChange={(v) => { setVehicle(v as 'Bus' | 'Van'); setSelectedTrips([]); setColFilters({}) }} />
      <p className="-mt-3 text-xs text-slate-500">{everyTrip.length - vanCount} bus trips · {vanCount} van trips. The counts below are for {vehicle.toLowerCase()} trips.</p>

      <ApprovalStatusTabs tab={tab} onChange={changeTab} counts={tabCounts} leading={leadingTabs} />

      {/* Date filter */}
      <GlassCard className="p-4" colorBar="bg-gradient-to-r from-slate-400 to-slate-500">
        <div className="flex items-end gap-3 flex-wrap">
          <div>
            <Label>Date / Date range</Label>
            <DateRangePicker max={today} from={applied.from} to={applied.to}
              onChange={(r) => chooseDates({ from: r.fromdate, to: r.todate })} />
          </div>
          {(applied.from || applied.to) && (
            <Button variant="outline" onClick={() => chooseDates({ from: '', to: '' })}>Clear dates</Button>
          )}
        </div>
      </GlassCard>

      {/* Table */}
      {/* How many of the approved trips shown were paid in Payables; a click filters the list. */}
      {tab === 'approved' && rows.length > 0 && (() => {
        const paid = rows.filter((r: any) => r._paid === 'Paid').length
        const now = colFilters._paid ?? []
        const pick = (v: string) => setColFilters((f) => ({ ...f, _paid: now.length === 1 && now[0] === v ? [] : [v] }))
        const chip = (v: string, n: number, on: string, off: string) => (
          <button type="button" data-paid-chip={v} onClick={() => pick(v)}
            className={`rounded-full border px-3 py-1 text-xs font-bold transition-colors ${now.length === 1 && now[0] === v ? on : off}`}>{v === 'Paid' ? 'Paid in Payables' : 'Not paid yet'}: {n}</button>
        )
        return (
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
            <span className="font-semibold">Payables, for the dates shown:</span>
            {chip('Paid', paid, 'bg-emerald-600 text-white border-emerald-600', 'bg-emerald-50 text-emerald-700 border-emerald-200 hover:bg-emerald-100')}
            {chip('Not paid', rows.length - paid, 'bg-amber-500 text-white border-amber-500', 'bg-amber-50 text-amber-700 border-amber-200 hover:bg-amber-100')}
            <span>Click one to list only those trips. The newest trips are usually not paid yet; choose an earlier date range to see older ones.</span>
          </div>
        )
      })()}
      <DataTable
        title={`${vehicle} ` + (tab === 'To Authorize' ? `Trips To Authorize (${filtered.length})` : tab === 'Authorized' ? `Authorized Trips (${filtered.length})` : tab === 'pending' ? `Trips Awaiting Approval (${filtered.length})` : tab === 'approved' ? `Approved Trips (${filtered.length})` : `Rejected Trips (${filtered.length})`)}
        columns={buildCols()}
        data={rows}
        actions={[]}
        columnFilters={colFilters}
        onColumnFilterChange={(key, vals) => setColFilters((f) => ({ ...f, [key]: vals }))}
        loading={isLoading}
        selectable={canApprove && tab === 'pending'}
        onSelectionChange={(rows) => setSelectedTrips(rows as any[])}
        selectionActions={canApprove && tab === 'pending' ? (
          <ApprovalBulkButtons approving={bulkApproving}
            onApprove={() => runBulk(selectedTrips)} />
        ) : undefined}
        icon={
          tab === 'To Authorize' ? <ShieldCheck className="w-5 h-5 text-teal-500" />
          : tab === 'Authorized' ? <CheckCircle className="w-5 h-5 text-sky-500" />
          : tab === 'pending' ? <Clock className="w-5 h-5 text-amber-500" />
          : tab === 'approved' ? <CheckCircle className="w-5 h-5 text-emerald-500" />
          : <XCircle className="w-5 h-5 text-red-500" />
        }
      />


      {/* Edit the trip in place - the Trip Creation edit form, with no navigation */}
      {editRef && <TripCreationPage editRef={editRef} onEditClose={() => { setEditRef(null); qc.invalidateQueries({ queryKey: ['trips'] }) }} />}

      {/* View modal */}
      {/* The trip's full record (trip, filed expense, ledger entries, activity) with
          the stage's actions in its footer; the Ref ID and the eye open the same view. */}
      {viewTrip && viewTrip.voucher_number && (
        <VoucherApprovalsPage viewRef={String(viewTrip.voucher_number)}
          onViewClose={() => { setViewTrip(null); refreshAfterStatus(); qc.invalidateQueries({ queryKey: ['voucher-search'] }) }} />
      )}
      {/* The Payables voucher behind a number in the Payables Vouchers column */}
      {viewVoucher && <PayablesVoucherOpener key={viewVoucher} voucherNo={viewVoucher} onClose={() => setViewVoucher(null)} />}
      {viewTrip && !viewTrip.voucher_number && (
        <ReferenceAuditModal reference={String(viewTrip.c_number ?? '')} initialRecord={viewTrip} moduleLabel="Trip"
          onClose={() => setViewTrip(null)}
          footerActions={<>
            {(canReviseApproved || (canEdit && tripStage(viewTrip) === 'created')) && (
              <Button variant="outline" onClick={() => { const r = viewTrip; setViewTrip(null); setEditRef(String(r.c_number)) }}>
                <Pencil className="w-4 h-4" /> Edit
              </Button>
            )}
            {canAuthorize && needsAuthorization(viewTrip) ? (
              <Button disabled={authorizing} onClick={() => { authorize(viewTrip); setViewTrip(null) }}>
                <ShieldCheck className="w-4 h-4" /> Authorize
              </Button>
            ) : awaitingApproval(viewTrip) || Number(viewTrip.admin_status) === 2 ? (
              <ApprovalModalButtons tab={Number(viewTrip.admin_status) === 2 ? 'rejected' : 'pending'}
                onApprove={() => onStatusChange(viewTrip, 1)} onReopen={() => onStatusChange(viewTrip, 0)} />
            ) : undefined}
          </>} />
      )}
    </motion.div>
  )
}
