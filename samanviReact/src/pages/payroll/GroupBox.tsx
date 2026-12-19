import type { LucideIcon } from 'lucide-react'
import { cn } from '@/lib/utils'

// A clickable box for one group of people (Drivers, VD, Helpers, Staff): the
// group's total, and how many it covers. The picked one is outlined.
export function GroupBox({ label, total, note, hint, details, Icon, color, active, onClick }: {
  label: string
  total: string
  note: string
  hint?: string
  /** Smaller figures under the total, e.g. arrears and advances. */
  details?: { label: string; value: string; className?: string }[]
  Icon: LucideIcon
  color: string
  active: boolean
  onClick: () => void
}) {
  return (
    <button type="button" onClick={onClick} aria-pressed={active}
      className={cn('text-left rounded-2xl border bg-white/80 p-4 flex items-center gap-3 transition-all hover:shadow-md focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400',
        active ? 'border-blue-500 ring-2 ring-blue-500/30 shadow-md' : 'border-slate-200')}>
      <div className={`w-11 h-11 rounded-xl bg-gradient-to-br ${color} flex items-center justify-center flex-shrink-0`}><Icon className="w-5 h-5 text-white" /></div>
      <div className="min-w-0">
        <div className="text-sm font-bold text-slate-700">{label}</div>
        <div className="text-xl font-black text-slate-800">{total}</div>
        <div className="text-xs text-slate-500 font-semibold">{note}</div>
        {details?.map((d) => (
          <div key={d.label} className="text-xs text-slate-500">{d.label}: <span className={cn('font-bold', d.className)}>{d.value}</span></div>
        ))}
        {hint && <div className="text-[11px] text-slate-400 mt-0.5">{hint}</div>}
      </div>
    </button>
  )
}

// A group's money in one box: the main figure on top (e.g. Gross Salary), the
// smaller lines under it, and the result at the bottom (e.g. Net Pay).
export function SalaryBox({ label, note, top, lines, bottom, foot, Icon, color, active, onClick }: {
  label: string
  note: string
  top: { label: string; value: string }
  lines?: { label: string; value: string; className?: string }[]
  bottom?: { label: string; value: string; className?: string }
  foot?: string
  Icon: LucideIcon
  color: string
  active: boolean
  onClick: () => void
}) {
  return (
    <button type="button" onClick={onClick} aria-pressed={active}
      className={cn('min-w-0 text-left rounded-2xl border bg-white/80 p-4 transition-all hover:shadow-md focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400',
        active ? 'border-blue-500 ring-2 ring-blue-500/30 shadow-md' : 'border-slate-200')}>
      <div className="flex items-center gap-3">
        <div className={`w-10 h-10 rounded-xl bg-gradient-to-br ${color} flex items-center justify-center flex-shrink-0`}><Icon className="w-5 h-5 text-white" /></div>
        <div className="min-w-0">
          <div className="text-sm font-bold text-slate-700">{label}</div>
          <div className="text-xs text-slate-500 font-semibold">{note}</div>
        </div>
      </div>
      <div className="mt-3 flex flex-wrap items-baseline justify-between gap-x-2">
        <span className="text-xs font-semibold text-slate-500 whitespace-nowrap">{top.label}</span>
        <span className="ml-auto text-base font-black text-slate-800 whitespace-nowrap">{top.value}</span>
      </div>
      {lines?.map((d) => (
        <div key={d.label} className="flex flex-wrap items-baseline justify-between gap-x-2 text-xs text-slate-500">
          <span className="whitespace-nowrap">{d.label}</span><span className={cn('ml-auto font-bold whitespace-nowrap', d.className)}>{d.value}</span>
        </div>
      ))}
      {bottom && (
        <div className="mt-2 pt-2 border-t border-slate-200 flex flex-wrap items-baseline justify-between gap-x-2">
          <span className="text-xs font-bold text-slate-600 whitespace-nowrap">{bottom.label}</span>
          <span className={cn('ml-auto text-base font-black whitespace-nowrap', bottom.className ?? 'text-emerald-700')}>{bottom.value}</span>
        </div>
      )}
      {foot && <div className="text-[11px] text-slate-400 mt-1">{foot}</div>}
    </button>
  )
}
