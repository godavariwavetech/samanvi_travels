import { useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { AnimatePresence, motion } from 'motion/react'
import { Search, Printer, Eye, Edit2, FileText, Trash2, AlertCircle, History, CheckCircle, ShieldCheck, RefreshCw } from 'lucide-react'
import { QueryClientContext } from '@tanstack/react-query'
import { GlassCard } from './GlassCard'
import { Button } from './Button'
import { Input } from './Input'
import { ColumnFilterDropdown } from './ColumnFilterDropdown'
import { ExportMenu } from './ExportMenu'
import { cn } from '@/lib/utils'
import { usePermissions } from '@/lib/usePermissions'
import { exportRows, loadCellRenderer, nodeText, type ExportFormat } from '@/lib/tableExport'
import { ReferenceDetailsLink } from './ReferenceDetailsLink'
import ReferenceAuditModal from './ReferenceAuditModal'
import { noteDeleteReason } from '@/lib/deletionLog'

const REFERENCE_KEYS = ['c_number', 'job_card_number', 'ref_number', 'voucher_number', 'trip_c_number', 'parent_job_card_number', 'generated_reminder_ref', 'ref_no', 'reference_no', 'bill_no', 'pnr_no']
const AUDIT_REFERENCE_KEYS = new Set(['c_number', 'job_card_number', 'ref_number', 'voucher_number', 'trip_c_number', 'generated_reminder_ref'])

export interface Column<T = Record<string, unknown>> {
  label: string
  key: string
  // A reference column normally opens the shared audit modal; set this to keep the column's own render (e.g. a page's own view modal).
  ownRefRender?: boolean
  filterable?: boolean
  filterType?: 'text' | 'select' | 'date'
  filterOptions?: { label: string; value: string }[]
  /** Custom look for a value in the column's filter list. */
  filterOptionRender?: (value: string) => ReactNode
  align?: 'left' | 'center' | 'right'
  /** Header background in place of the default blue, e.g. 'bg-emerald-600'. */
  headerClassName?: string
  render?: (value: any, row: T, index: number) => ReactNode
}

const alignText: Record<'left' | 'center' | 'right', string> = { left: 'text-left', center: 'text-center', right: 'text-right' }
const alignJustify: Record<'left' | 'center' | 'right', string> = { left: 'justify-start', center: 'justify-center', right: 'justify-end' }

type ActionType = 'view' | 'edit' | 'authorize' | 'approve' | 'pdf' | 'print' | 'delete' | 'history' | 'regenerate'

interface DataTableProps<T extends Record<string, unknown>> {
  title?: string
  columns: Column<T>[]
  data: T[]
  /** Edit and Delete arrive only after the user gave a reason (passed as `reason`). */
  onAction?: (action: ActionType, row: T, reason?: string) => void
  loading?: boolean
  actions?: ActionType[]
  /** Hides an action's button on rows where it is not allowed (a locked record). */
  rowActionAllowed?: (action: ActionType, row: T) => boolean
  /** Greys an action's button out on a row: the returned text says why (its tooltip). */
  rowActionDisabled?: (action: ActionType, row: T) => string | undefined
  icon?: ReactNode
  selectable?: boolean
  sumKey?: string
  onSelectionChange?: (rows: T[]) => void
  /** What identifies a row across renders for selection. Defaults to id, then
   *  c_number, then the row's own contents. */
  rowKey?: (row: T) => string
  selectionActions?: ReactNode
  columnFilters?: Record<string, string[]>
  onColumnFilterChange?: (key: string, vals: string[]) => void
  /** The rows left after the search box and column filters, whenever that set
   *  changes - so a page's Excel / PDF download can carry exactly what the
   *  table shows. */
  onFilteredChange?: (rows: T[]) => void
  filterBar?: ReactNode
  /** Full-width content directly above the column headings (under the page
   *  controls and selection bar), e.g. the ledgers the ticked rows post to. */
  tableTop?: ReactNode
  className?: string
  /** Opt-in: paginate `filtered` rows and show page controls above and below the table. */
  paginated?: boolean
  /** Rows per page when `paginated` is set. Default 25. */
  pageSize?: number
  /** Opt-in: mirror a slim scrollbar above the table, synced with the table's own horizontal scroll — lets wide tables be scrolled without hunting for the scrollbar below a long list of rows. */
  topScrollbar?: boolean
  /** Export button (Excel / PDF of the rows left after search and filters). On by default. */
  exportable?: boolean
  /** File / PDF heading for the export. Defaults to the title. */
  exportTitle?: string
  /** A page whose export has its own layout (an import-ready sheet, a report
   *  with totals) plugs it into this button per format, so the page never
   *  shows two Export buttons. A format left out uses the built-in export. */
  onExport?: Partial<Record<ExportFormat, (rows: T[]) => void | Promise<void>>>
  /** Opt-in totals row under the table: given the rows left after search and
   *  filters, return a cell per column key (keys left out stay blank). */
  footer?: (rows: T[]) => Partial<Record<string, ReactNode>>
  /** Refresh button: reloads the table's data without reloading the page, so
   *  the page's dates, tabs, filters, search and ticks stay as they are. By
   *  default it refetches every query the page has open; a page with its own
   *  loading passes this instead. Set refreshable={false} to hide it. */
  onRefresh?: () => unknown
  refreshable?: boolean
}

function buildPageList(current: number, total: number): (number | '…')[] {
  const delta = 1
  const pages: number[] = []
  for (let i = 1; i <= total; i++) {
    if (i === 1 || i === total || (i >= current - delta && i <= current + delta)) pages.push(i)
  }
  const withDots: (number | '…')[] = []
  let prev = 0
  for (const p of pages) {
    if (prev && p - prev > 1) withDots.push('…')
    withDots.push(p)
    prev = p
  }
  return withDots
}

function PaginationBar({ page, totalPages, pageSize, total, onChange }: {
  page: number
  totalPages: number
  pageSize: number
  total: number
  onChange: (page: number) => void
}) {
  if (totalPages <= 1) return null
  const from = (page - 1) * pageSize + 1
  const to = Math.min(page * pageSize, total)
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 px-4 sm:px-5 py-3">
      <span className="text-xs text-slate-500 font-medium whitespace-nowrap">
        Showing {from}–{to} of {total}
      </span>
      <div className="flex items-center gap-1 flex-wrap">
        <button
          onClick={() => onChange(page - 1)}
          disabled={page === 1}
          className="px-3 py-1.5 rounded-lg text-xs font-semibold border border-slate-200 text-slate-600 disabled:opacity-40 disabled:cursor-not-allowed hover:bg-slate-50 transition-colors"
        >
          Prev
        </button>
        {buildPageList(page, totalPages).map((p, i) =>
          p === '…' ? (
            <span key={`dots-${i}`} className="px-1.5 text-xs text-slate-400">…</span>
          ) : (
            <button
              key={p}
              onClick={() => onChange(p)}
              className={cn(
                'min-w-[2rem] px-2 py-1.5 rounded-lg text-xs font-bold border transition-colors',
                p === page ? 'bg-blue-600 text-white border-blue-600' : 'border-slate-200 text-slate-600 hover:bg-slate-50'
              )}
            >
              {p}
            </button>
          )
        )}
        <button
          onClick={() => onChange(page + 1)}
          disabled={page === totalPages}
          className="px-3 py-1.5 rounded-lg text-xs font-semibold border border-slate-200 text-slate-600 disabled:opacity-40 disabled:cursor-not-allowed hover:bg-slate-50 transition-colors"
        >
          Next
        </button>
      </div>
    </div>
  )
}

export function DataTable<T extends Record<string, unknown>>({
  title = 'Records',
  columns,
  data,
  onAction,
  loading = false,
  actions: requestedActions = ['view', 'edit', 'delete'],
  rowActionAllowed,
  rowActionDisabled,
  icon,
  selectable = false,
  sumKey,
  onSelectionChange,
  rowKey,
  selectionActions,
  columnFilters,
  onColumnFilterChange,
  onFilteredChange,
  filterBar,
  tableTop,
  className,
  paginated = false,
  pageSize = 25,
  // On by default: every list gets a scrollbar above its header, so a wide
  // table can be swiped from the top instead of hunting for the bar under it.
  topScrollbar = true,
  exportable = true,
  exportTitle,
  onExport,
  footer,
  onRefresh,
  refreshable = true,
}: DataTableProps<T>) {
  // Read softly: a table rendered without a query client (a test) has no Refresh.
  const queryClient = useContext(QueryClientContext)
  const [refreshing, setRefreshing] = useState(false)
  const refresh = async () => {
    if (refreshing) return
    setRefreshing(true)
    try { await (onRefresh ? onRefresh() : queryClient?.refetchQueries({ type: 'active' })) } catch { /* the page's own query shows its error */ }
    finally { setRefreshing(false) }
  }
  const permissions = usePermissions()
  // Authorize / Approve rights live on other screens (Trip Approvals), so the
  // page decides those per row through rowActionAllowed.
  const actions = requestedActions.filter(action => action === 'edit' || action === 'regenerate' ? permissions.canEdit
    : action === 'delete' ? permissions.canDelete
    : action === 'approve' || action === 'authorize' ? true : permissions.canView)
  const [search, setSearch] = useState('')
  const [confirmDelete, setConfirmDelete] = useState<T | null>(null)
  const [deleteReason, setDeleteReason] = useState('')
  // Selection is held by row key, not position: rows that leave the list
  // (vouchers just approved, say) drop out of the selection instead of handing
  // their tick to whichever rows slide into their places, and a search or
  // filter that reorders the list leaves the ticked rows ticked. A key rather
  // than the object itself because owners routinely rebuild their row objects
  // on every render (mapping a query result), which would otherwise untick a
  // row the moment it was ticked.
  const keyOf = (row: T): string => {
    if (rowKey) return rowKey(row)
    const r = row as any
    if (r.id != null && r.id !== '') return 'id:' + String(r.id)
    if (r.c_number != null && r.c_number !== '') return 'cn:' + String(r.c_number)
    return 'row:' + JSON.stringify(r)
  }
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [page, setPage] = useState(1)
  const [referenceView, setReferenceView] = useState<{ reference: string; row: T; loadAudit: boolean } | null>(null)

  const scrollTopRef = useRef<HTMLDivElement>(null)
  const scrollBodyRef = useRef<HTMLDivElement>(null)
  const [contentWidth, setContentWidth] = useState(0)
  const syncingScroll = useRef(false)

  const filterableCols = columns.filter(c => c.filterable)
  const activeFilterCount = columnFilters
    ? Object.values(columnFilters).filter(v => v && v.length > 0).length
    : 0

  const clearAllFilters = () => {
    filterableCols.forEach(col => onColumnFilterChange?.(col.key, []))
  }

  const colOptions = useMemo(() => {
    const result: Record<string, string[]> = {}
    filterableCols.forEach(col => {
      if (col.filterOptions) {
        result[col.key] = col.filterOptions.map(o => o.label)
        return
      }
      const set = new Set<string>()
      data.forEach(row => {
        const v = (row as any)[col.key]
        if (Array.isArray(v)) v.forEach(item => { if (item != null && item !== '') set.add(String(item)) })
        else if (v != null && v !== '') set.add(String(v))
      })
      result[col.key] = Array.from(set).sort()
    })
    return result
  }, [filterableCols, data])

  const filtered = data
    .filter((row) =>
      Object.values(row).some((v) =>
        String(v ?? '').toLowerCase().includes(search.toLowerCase())
      )
    )
    .filter((row) => {
      if (!columnFilters) return true
      return Object.entries(columnFilters).every(([key, vals]) => {
        if (!vals || vals.length === 0) return true
        const v = (row as any)[key]
        if (Array.isArray(v)) return v.some((item: any) => vals.includes(String(item)))
        return vals.includes(String(v ?? ''))
      })
    })

  // Reset to page 1 whenever the search text or column filters change, so the
  // user never lands on a now-empty page after narrowing the result set.
  useEffect(() => { setPage(1) }, [search, columnFilters])

  // Report the visible set to the page, but only when it actually changed:
  // `data` is often rebuilt on every render, so comparing the rows' keys keeps
  // a page that stores these rows in state from re-rendering forever.
  const filteredSigRef = useRef('')
  useEffect(() => {
    if (!onFilteredChange) return
    const sig = filtered.map(keyOf).join('\u0001')
    if (sig === filteredSigRef.current) return
    filteredSigRef.current = sig
    onFilteredChange(filtered)
  })

  const totalPages = paginated ? Math.max(1, Math.ceil(filtered.length / pageSize)) : 1
  const safePage = Math.min(page, totalPages)
  const pageRows = paginated ? filtered.slice((safePage - 1) * pageSize, safePage * pageSize) : filtered

  useEffect(() => {
    if (!topScrollbar) return
    const body = scrollBodyRef.current
    if (!body) return
    const update = () => setContentWidth(body.scrollWidth)
    update()
    const ro = new ResizeObserver(update)
    ro.observe(body)
    window.addEventListener('resize', update)
    return () => { ro.disconnect(); window.removeEventListener('resize', update) }
  }, [topScrollbar, columns, pageRows])

  const handleTopScroll = () => {
    if (syncingScroll.current) { syncingScroll.current = false; return }
    if (!scrollTopRef.current || !scrollBodyRef.current) return
    syncingScroll.current = true
    scrollBodyRef.current.scrollLeft = scrollTopRef.current.scrollLeft
  }
  const handleBodyScroll = () => {
    if (syncingScroll.current) { syncingScroll.current = false; return }
    if (!scrollTopRef.current || !scrollBodyRef.current) return
    syncingScroll.current = true
    scrollTopRef.current.scrollLeft = scrollBodyRef.current.scrollLeft
  }

  const selectedRows = (keys: Set<string>) => data.filter((r) => keys.has(keyOf(r)))

  // Rows no longer in the data (refetched after an action) leave the selection,
  // and the owner hears about it so its own copy agrees with the checkboxes.
  useEffect(() => {
    if (!selected.size) return
    const present = new Set(data.map(keyOf))
    const kept = [...selected].filter((k) => present.has(k))
    if (kept.length === selected.size) return
    const next = new Set(kept)
    setSelected(next)
    onSelectionChange?.(selectedRows(next))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data])

  const allSelected = filtered.length > 0 && filtered.every((r) => selected.has(keyOf(r)))
  const someSelected = selected.size > 0

  const toggleAll = () => {
    const next = allSelected ? new Set<string>() : new Set<string>(filtered.map(keyOf))
    setSelected(next)
    onSelectionChange?.(allSelected ? [] : [...filtered])
  }

  const toggleRow = (row: T) => {
    const k = keyOf(row)
    const next = new Set(selected)
    next.has(k) ? next.delete(k) : next.add(k)
    setSelected(next)
    onSelectionChange?.(filtered.filter((r) => next.has(keyOf(r))))
  }

  const selectedSum = sumKey
    ? selectedRows(selected).reduce((acc, r) => {
        const val = Number((r as any)?.[sumKey] ?? 0)
        return acc + (isNaN(val) ? 0 : val)
      }, 0)
    : 0

  const handleAction = (action: ActionType, row: T) => {
    if (action === 'delete') { setDeleteReason(''); setConfirmDelete(row); return }
    // Edit opens the page's form straight away; the form itself ends with the
    // required Reason for Edit field (useEditReason), so no popup comes first.
    if (action === 'edit') { onAction?.('edit', row); return }
    if (action === 'view') {
      const record = row as any
      const referenceKey = REFERENCE_KEYS.find(key => record[key] !== null && record[key] !== undefined && String(record[key]).trim() !== '')
      const fallbackKey = ['name', 'title', 'serial_no', 'pnr_no', 'bus_no', 'vehicle_number', 'id'].find(key => record[key] !== null && record[key] !== undefined && String(record[key]).trim() !== '')
      const reference = referenceKey ? String(record[referenceKey]) : fallbackKey ? `Record ${String(record[fallbackKey])}` : 'Record Details'
      setReferenceView({ reference, row, loadAudit: Boolean(referenceKey && AUDIT_REFERENCE_KEYS.has(referenceKey)) })
      return
    }
    onAction?.(action, row)
  }

  // Every row the search and filters leave (all pages, not just the one shown),
  // each cell as the text it renders on screen.
  const handleExport = async (format: ExportFormat) => {
    const custom = onExport?.[format]
    if (custom) return custom(filtered)
    const render = await loadCellRenderer()
    const cols = columns.filter((c) => c.label.trim())
    const rows = filtered.map((row, i) => cols.map((col) => {
      const raw = (row as any)[col.key]
      if (col.render) return nodeText(render, col.render(raw, row, i), raw)
      return raw == null || typeof raw === 'object' ? '' : typeof raw === 'number' ? raw : String(raw)
    }))
    exportRows({ title: exportTitle || title, headers: cols.map((c) => c.label), rows, format })
  }

  // View, Edit, Authorize, Approve, Delete (Edit and Delete ask for a reason), then the utility icons.
  const actionButtons = [
    { type: 'view' as const, icon: Eye, cls: 'text-blue-600 bg-blue-50 hover:bg-blue-100 border-blue-100' },
    { type: 'edit' as const, icon: Edit2, cls: 'text-amber-600 bg-amber-50 hover:bg-amber-100 border-amber-100' },
    { type: 'regenerate' as const, icon: RefreshCw, cls: 'text-blue-600 bg-blue-50 hover:bg-blue-100 border-blue-100' },
    { type: 'authorize' as const, icon: ShieldCheck, cls: 'text-teal-600 bg-teal-50 hover:bg-teal-100 border-teal-100' },
    { type: 'approve' as const, icon: CheckCircle, cls: 'text-emerald-600 bg-emerald-50 hover:bg-emerald-100 border-emerald-100' },
    { type: 'delete' as const, icon: Trash2, cls: 'text-red-600 bg-red-50 hover:bg-red-100 border-red-100' },
    { type: 'history' as const, icon: History, cls: 'text-slate-600 bg-slate-50 hover:bg-slate-100 border-slate-200' },
    { type: 'pdf' as const, icon: FileText, cls: 'text-purple-600 bg-purple-50 hover:bg-purple-100 border-purple-100' },
    { type: 'print' as const, icon: Printer, cls: 'text-slate-600 bg-slate-50 hover:bg-slate-100 border-slate-200' },
  ].filter((b) => actions.includes(b.type))

  return (
    <GlassCard className={cn('flex flex-col overflow-hidden mt-6', className)}>

      {/* Header */}
      <div className="border-b border-slate-100 bg-white/40">
      <div className="p-4 sm:p-5 flex flex-col sm:flex-row sm:justify-between sm:items-center gap-3 sm:gap-4">
        <div className="flex items-center gap-2 min-w-0">
          {icon}
          <h3 className="font-bold text-slate-900 text-base sm:text-lg truncate">{title}</h3>
          <p className="text-xs text-slate-500 font-medium whitespace-nowrap">
            {`${filtered.length} record${filtered.length !== 1 ? 's' : ''}`}
          </p>
        </div>
        <div className="flex items-center gap-2 sm:gap-3 flex-wrap">
          <div className="relative flex-1 sm:flex-none">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
            <Input
              className="pl-9 h-9 sm:h-10 w-full sm:w-48 lg:w-56 bg-white"
              placeholder="Search records..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>

          {activeFilterCount > 0 && (
            <button
              onClick={clearAllFilters}
              className="inline-flex items-center gap-1.5 h-9 sm:h-10 px-3 rounded-xl border text-sm font-medium transition-all flex-shrink-0 bg-blue-600 text-white border-blue-600 shadow-sm shadow-blue-200"
            >
              <span className="text-[11px] font-bold bg-white text-blue-600 px-1.5 py-0.5 rounded-full leading-none">
                {activeFilterCount}
              </span>
              <span className="hidden sm:inline">Clear filters</span>
            </button>
          )}

          {refreshable && (onRefresh || queryClient) && (
            <button type="button" onClick={refresh} disabled={refreshing} title="Refresh this table (keeps your dates, filters and selections)"
              className="inline-flex items-center gap-1.5 h-9 sm:h-10 px-3 rounded-xl border border-slate-200 bg-white text-sm font-medium text-slate-600 hover:bg-slate-50 hover:text-blue-600 transition-colors flex-shrink-0 disabled:opacity-60">
              <RefreshCw className={cn('w-4 h-4', refreshing && 'animate-spin')} />
              <span className="hidden sm:inline">{refreshing ? 'Refreshing…' : 'Refresh'}</span>
            </button>
          )}
          {exportable && <ExportMenu onExport={handleExport} disabled={loading || filtered.length === 0} />}
        </div>
      </div>
      {filterBar && (
        <div className="px-4 sm:px-5 pb-3 pt-2 flex flex-wrap items-center gap-2 border-t border-slate-100/80">
          {filterBar}
        </div>
      )}
      </div>

      {paginated && (
        <div className="border-b border-slate-100">
          <PaginationBar page={safePage} totalPages={totalPages} pageSize={pageSize} total={filtered.length} onChange={setPage} />
        </div>
      )}

      {/* Selection summary bar */}
      <AnimatePresence>
        {selectable && someSelected && (
          <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
            className="flex items-center gap-4 flex-wrap px-5 py-3 bg-blue-50 border-b border-blue-100"
          >
            <span className="text-sm font-semibold text-blue-700 whitespace-nowrap">
              {selected.size} row{selected.size !== 1 ? 's' : ''} selected
            </span>
            {sumKey && (
              <span className="text-sm font-bold text-blue-900 whitespace-nowrap">
                Total: ₹{selectedSum.toLocaleString('en-IN', { minimumFractionDigits: 2 })}
              </span>
            )}
            {selectionActions && (
              <div className="flex items-center gap-2 flex-wrap">
                {selectionActions}
              </div>
            )}
            <button
              onClick={() => { setSelected(new Set()); onSelectionChange?.([]) }}
              className="ml-auto text-xs text-blue-500 hover:text-blue-700 underline whitespace-nowrap"
            >
              Clear
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      {tableTop && <div className="border-b border-slate-100 px-4 sm:px-5 py-4">{tableTop}</div>}

      {topScrollbar && (
        <div ref={scrollTopRef} onScroll={handleTopScroll} className="overflow-x-auto scrollbar-thin border-b border-slate-100 h-3">
          <div style={{ width: contentWidth, height: 1 }} />
        </div>
      )}

      {/* Table — bounded height + overflow-auto (not just overflow-x) is required for the
          sticky header below to actually work: overflow-x-auto alone still makes the browser
          compute overflow-y as auto too (CSS spec quirk), which silently redirects the sticky
          thead's positioning context to this div — but since an unbounded div always grows to
          fit its content, it never actually scrolls, so the header just scrolled away with the
          page instead of sticking. Giving it a real height + overflow-y makes the scrolling
          (and the sticky header) happen inside the table itself. */}
      <div ref={scrollBodyRef} onScroll={topScrollbar ? handleBodyScroll : undefined} className="overflow-auto scrollbar-thin max-h-[70vh]">
        <table className="w-full text-left border-collapse min-w-[700px]">
          <thead>
            <tr className="bg-blue-600 text-white [&>th:first-child]:rounded-tl-xl [&>th:last-child]:rounded-tr-xl">
              {selectable && (
                <th className="sticky top-0 z-10 bg-blue-600 pl-5 pr-2 py-4 w-10">
                  <input
                    type="checkbox"
                    checked={allSelected}
                    onChange={toggleAll}
                    className="w-4 h-4 rounded accent-blue-600 cursor-pointer"
                  />
                </th>
              )}
              {columns.map((col, i) => (
                <th
                  key={i}
                  className={`sticky top-0 z-10 ${col.headerClassName ?? 'bg-blue-600'} p-4 text-xs font-bold text-white uppercase tracking-wider whitespace-nowrap ${alignText[col.align ?? 'left']} ${!selectable && i === 0 ? 'pl-6' : ''}`}
                >
                  <div className={`flex items-center gap-1.5 ${alignJustify[col.align ?? 'left']}`}>
                    {col.label}
                    {col.filterable && (
                      <ColumnFilterDropdown
                        options={colOptions[col.key] ?? []}
                        selected={columnFilters?.[col.key] ?? []}
                        onChange={vals => onColumnFilterChange?.(col.key, vals)}
                        variant="light"
                        renderOption={col.filterOptionRender}
                      />
                    )}
                  </div>
                </th>
              ))}
              {actionButtons.length > 0 && (
                <th className="sticky top-0 z-10 bg-blue-600 p-4 text-right pr-6 text-xs font-bold text-white uppercase tracking-wider whitespace-nowrap w-[220px]">
                  Actions
                </th>
              )}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 bg-white/30">
            {loading ? (
              Array.from({ length: 6 }).map((_, i) => (
                <tr key={i} className="border-b border-slate-100">
                  {selectable && <td className="px-4 py-3"><div className="h-4 w-4 bg-slate-100 rounded animate-pulse" /></td>}
                  {columns.map((_, ci) => (
                    <td key={ci} className="px-5 py-3">
                      <div className="h-3.5 bg-slate-100 rounded-full animate-pulse" style={{ width: `${55 + ((i + ci) * 17) % 40}%` }} />
                    </td>
                  ))}
                  <td className="px-5 py-3"><div className="h-3.5 w-16 bg-slate-100 rounded-full animate-pulse" /></td>
                </tr>
              ))
            ) : filtered.length === 0 ? (
              <tr>
                <td colSpan={columns.length + (selectable ? 2 : 1)} className="p-10 text-center text-slate-400 font-medium">
                  {activeFilterCount > 0 ? (
                    <span>
                      No results match your filters.{' '}
                      <button onClick={clearAllFilters} className="text-blue-500 underline hover:text-blue-700">
                        Clear filters
                      </button>
                    </span>
                  ) : 'No records found.'}
                </td>
              </tr>
            ) : (
              pageRows.map((row, localIndex) => {
                const i = paginated ? (safePage - 1) * pageSize + localIndex : localIndex
                return (
                <tr
                  key={i}
                  className={`hover:bg-blue-50/30 transition-colors ${selected.has(keyOf(row)) ? 'bg-blue-50/50' : ''}`}
                >
                  {selectable && (
                    <td className="pl-5 pr-2 py-4 align-middle">
                      <input
                        type="checkbox"
                        checked={selected.has(keyOf(row))}
                        onChange={() => toggleRow(row)}
                        className="w-4 h-4 rounded accent-blue-600 cursor-pointer"
                      />
                    </td>
                  )}
                  {columns.map((col, j) => (
                    <td
                      key={j}
                      className={`p-4 align-middle ${alignText[col.align ?? 'left']} ${j === 0 && !selectable ? 'pl-6 font-semibold text-slate-900' : 'text-slate-600 text-sm'}`}
                    >
                      {REFERENCE_KEYS.includes(col.key) && !(col.ownRefRender && col.render)
                        && !/^actions?$/i.test(col.label.trim()) && !!row[col.key]
                        ? <ReferenceDetailsLink value={row[col.key]} initialRecord={row} moduleLabel={title} loadAudit={AUDIT_REFERENCE_KEYS.has(col.key)} />
                        : col.render ? col.render(row[col.key], row, i) : String(row[col.key] ?? '')}
                    </td>
                  ))}
                  {actionButtons.length > 0 && (
                    <td className="p-4 align-middle text-right pr-6">
                      <div className="flex items-center justify-end gap-1.5">
                        {actionButtons.filter(({ type }) => !rowActionAllowed || rowActionAllowed(type, row)).map(({ type, icon: Icon, cls }) => {
                          const why = rowActionDisabled?.(type, row)
                          return <button
                            key={type}
                            disabled={!!why}
                            onClick={() => handleAction(type, row)}
                            className={`p-1.5 border rounded-lg transition-colors ${why ? 'text-slate-300 bg-slate-50 border-slate-200 cursor-not-allowed' : cls}`}
                            title={why || type.charAt(0).toUpperCase() + type.slice(1)}
                          >
                            <Icon className="w-4 h-4" />
                          </button>
                        })}
                      </div>
                    </td>
                  )}
                </tr>
                )
              })
            )}
          </tbody>
          {footer && !loading && filtered.length > 0 && (() => {
            const cells = footer(filtered)
            return (
              <tfoot>
                <tr className="bg-slate-100 border-t-2 border-slate-300 font-extrabold text-slate-800">
                  {selectable && <td className="sticky bottom-0 bg-slate-100" />}
                  {columns.map((col, j) => (
                    <td key={j} className={`sticky bottom-0 bg-slate-100 p-4 text-sm whitespace-nowrap ${alignText[col.align ?? 'left']} ${j === 0 && !selectable ? 'pl-6' : ''}`}>
                      {cells[col.key] ?? ''}
                    </td>
                  ))}
                  {actionButtons.length > 0 && <td className="sticky bottom-0 bg-slate-100" />}
                </tr>
              </tfoot>
            )
          })()}
        </table>
      </div>

      {paginated && (
        <div className="border-t border-slate-100">
          <PaginationBar page={safePage} totalPages={totalPages} pageSize={pageSize} total={filtered.length} onChange={setPage} />
        </div>
      )}

      {/* Delete confirm modal — portaled to <body> so it isn't clipped/repositioned by
          this card's backdrop-blur (which creates a containing block for `fixed` children) */}
      {createPortal(
        <AnimatePresence>
          {confirmDelete && (
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 backdrop-blur-sm"
            >
              <motion.div
                initial={{ scale: 0.95 }}
                animate={{ scale: 1 }}
                exit={{ scale: 0.95 }}
                className="bg-white p-6 rounded-3xl max-w-sm w-full shadow-2xl mx-4"
              >
                <div className="w-12 h-12 bg-red-100 rounded-full flex items-center justify-center mb-4 text-red-600">
                  <AlertCircle className="w-6 h-6" />
                </div>
                <h3 className="text-xl font-bold text-slate-900">Delete Record?</h3>
                <p className="text-slate-500 text-sm mt-2 mb-4">
                  This action cannot be undone. Give a reason to continue.
                </p>
                <label className="block text-xs font-bold uppercase tracking-wide text-slate-500 mb-1.5">Reason <span className="text-red-500">*</span></label>
                <textarea autoFocus rows={3} placeholder="Enter the reason for deleting…" value={deleteReason}
                  onChange={(e) => setDeleteReason(e.target.value)}
                  className="w-full rounded-xl border border-slate-200 px-3 py-2.5 text-sm resize-none mb-6 focus:outline-none focus:ring-2 focus:ring-red-400/40 placeholder:text-slate-400" />
                <div className="flex justify-end gap-3">
                  <Button variant="ghost" onClick={() => { setDeleteReason(''); setConfirmDelete(null) }}>Cancel</Button>
                  <Button
                    variant="danger"
                    disabled={!deleteReason.trim()}
                    onClick={() => {
                      const reason = deleteReason.trim()
                      noteDeleteReason(reason, title ?? '', confirmDelete)
                      onAction?.('delete', confirmDelete, reason)
                      setDeleteReason('')
                      setConfirmDelete(null)
                    }}
                  >
                    Yes, Delete
                  </Button>
                </div>
              </motion.div>
            </motion.div>
          )}
        </AnimatePresence>,
        document.body
      )}
      {referenceView && <ReferenceAuditModal reference={referenceView.reference} initialRecord={referenceView.row} moduleLabel={title} loadAudit={referenceView.loadAudit} onClose={() => setReferenceView(null)} />}
    </GlassCard>
  )
}
