import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { cn } from '@/lib/utils'

interface MiniDatePickerProps {
  value: string // ISO yyyy-mm-dd, '' if unset
  onChange: (iso: string) => void
  children: ReactNode
  className?: string
}

// The date picker behind the Validations tables' date cells. Validity dates
// are usually months or years away, so besides the day grid it has Month and
// Year dropdowns (native selects: a portaled searchable dropdown inside this
// panel would trip its outside-click close), a typed DD/MM/YYYY box, and quick
// renewals (+6 months, +1 / +5 years from the current date). Browsing never
// saves; only picking a day, a quick renewal or pressing Set does.

const WEEKDAYS = ['S', 'M', 'T', 'W', 'T', 'F', 'S']
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
const pad = (n: number) => String(n).padStart(2, '0')
const isoOf = (y: number, m: number, d: number) => `${y}-${pad(m + 1)}-${pad(d)}`
const todayParts = () => {
  const [y, m, d] = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).split('-').map(Number)
  return { y, m: m - 1, d }
}
const parseIso = (iso: string) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || '')
  return m ? { y: Number(m[1]), m: Number(m[2]) - 1, d: Number(m[3]) } : null
}
const daysIn = (y: number, m: number) => new Date(y, m + 1, 0).getDate()
// Adds months to a date, keeping the day where the month allows (31 Jan + 1 month = 28/29 Feb).
const addMonths = (p: { y: number; m: number; d: number }, n: number) => {
  const total = p.y * 12 + p.m + n
  const y = Math.floor(total / 12), m = total % 12
  return isoOf(y, m, Math.min(p.d, daysIn(y, m)))
}
const toDisplay = (iso: string) => { const p = parseIso(iso); return p ? `${pad(p.d)}/${pad(p.m + 1)}/${p.y}` : '' }
// DD/MM/YYYY (also - or . separators) to ISO, or null when it is not a real date.
const fromTyped = (text: string) => {
  const m = /^\s*(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})\s*$/.exec(text)
  if (!m) return null
  const d = Number(m[1]), mo = Number(m[2]) - 1, y = Number(m[3])
  if (mo < 0 || mo > 11 || d < 1 || d > daysIn(y, mo)) return null
  return isoOf(y, mo, d)
}

export function MiniDatePicker({ value, onChange, children, className }: MiniDatePickerProps) {
  const [open, setOpen] = useState(false)
  const [rect, setRect] = useState<DOMRect | null>(null)
  const [viewYear, setViewYear] = useState(0)
  const [viewMonth, setViewMonth] = useState(0)
  const [typed, setTyped] = useState('')
  const btnRef = useRef<HTMLButtonElement>(null)

  const openPicker = () => {
    if (btnRef.current) setRect(btnRef.current.getBoundingClientRect())
    const base = parseIso(value) ?? todayParts()
    setViewYear(base.y)
    setViewMonth(base.m)
    setTyped(toDisplay(value))
    setOpen(true)
  }

  useEffect(() => {
    if (!open) return
    const close = (e: MouseEvent) => {
      if (document.getElementById('mdp-panel')?.contains(e.target as Node) || btnRef.current?.contains(e.target as Node)) return
      setOpen(false)
    }
    const onScroll = (e: Event) => {
      if (document.getElementById('mdp-panel')?.contains(e.target as Node)) return
      setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false) }
    document.addEventListener('mousedown', close)
    window.addEventListener('scroll', onScroll, true)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', close)
      window.removeEventListener('scroll', onScroll, true)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const goPrevMonth = () => { if (viewMonth === 0) { setViewMonth(11); setViewYear((y) => y - 1) } else setViewMonth((m) => m - 1) }
  const goNextMonth = () => { if (viewMonth === 11) { setViewMonth(0); setViewYear((y) => y + 1) } else setViewMonth((m) => m + 1) }

  const pick = (iso: string) => { onChange(iso); setOpen(false) }
  const typedIso = fromTyped(typed)
  const submitTyped = () => { if (typedIso) pick(typedIso) }

  const today = todayParts()
  const base = parseIso(value) ?? today
  const quick = [
    { label: 'Today', iso: isoOf(today.y, today.m, today.d) },
    { label: '+6 Months', iso: addMonths(base, 6) },
    { label: '+1 Year', iso: addMonths(base, 12) },
    { label: '+5 Years', iso: addMonths(base, 60) },
  ]
  const years: number[] = []
  for (let y = Math.min(today.y - 30, viewYear); y <= Math.max(today.y + 25, viewYear); y++) years.push(y)

  const firstWeekday = new Date(viewYear, viewMonth, 1).getDay()
  const cells: (number | null)[] = [
    ...Array(firstWeekday).fill(null),
    ...Array.from({ length: daysIn(viewYear, viewMonth) }, (_, i) => i + 1),
  ]
  const todayIso = isoOf(today.y, today.m, today.d)

  const PANEL_H = 430
  const spaceBelow = rect ? window.innerHeight - rect.bottom : 999
  const openUpward = spaceBelow < PANEL_H && (rect ? rect.top > spaceBelow : false)
  const left = rect ? Math.max(8, Math.min(rect.left, window.innerWidth - 296)) : 0

  const selectCls = 'h-8 rounded-lg border border-slate-200 bg-white px-1.5 text-sm font-semibold text-slate-700 focus:outline-none focus:ring-2 focus:ring-blue-500/40'

  const panel = open && rect && createPortal(
    <div
      id="mdp-panel"
      style={{
        position: 'fixed',
        top: openUpward ? undefined : rect.bottom + 4,
        bottom: openUpward ? window.innerHeight - rect.top + 4 : undefined,
        left,
        zIndex: 99999,
      }}
      className="w-72 rounded-xl border border-slate-200 bg-white shadow-2xl p-3 space-y-2.5"
    >
      {/* Typed date */}
      <div className="flex items-center gap-2">
        <input
          autoFocus
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); submitTyped() } }}
          placeholder="DD/MM/YYYY"
          className={cn('h-9 flex-1 min-w-0 rounded-lg border px-2.5 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-blue-500/40',
            typed && !typedIso ? 'border-red-300 bg-red-50/50' : 'border-slate-200')}
        />
        <button type="button" onClick={submitTyped} disabled={!typedIso}
          className="h-9 px-3 rounded-lg bg-blue-600 text-white text-xs font-bold disabled:opacity-40 hover:bg-blue-700 transition-colors">
          Set
        </button>
      </div>

      {/* Quick renewals */}
      <div className="grid grid-cols-4 gap-1">
        {quick.map((q) => (
          <button key={q.label} type="button" onClick={() => pick(q.iso)} title={toDisplay(q.iso)}
            className="h-7 rounded-lg border border-slate-200 bg-slate-50 text-[11px] font-semibold text-slate-600 hover:bg-blue-50 hover:text-blue-700 hover:border-blue-200 transition-colors">
            {q.label}
          </button>
        ))}
      </div>

      {/* Month / year */}
      <div className="flex items-center gap-1">
        <button type="button" onClick={goPrevMonth} className="p-1 rounded-lg text-slate-500 hover:bg-slate-100 hover:text-slate-800 transition-colors" title="Previous month">
          <ChevronLeft className="w-4 h-4" />
        </button>
        <select aria-label="Month" value={viewMonth} onChange={(e) => setViewMonth(Number(e.target.value))} className={cn(selectCls, 'flex-1')}>
          {MONTHS.map((m, i) => <option key={m} value={i}>{m}</option>)}
        </select>
        <select aria-label="Year" value={viewYear} onChange={(e) => setViewYear(Number(e.target.value))} className={selectCls}>
          {years.map((y) => <option key={y} value={y}>{y}</option>)}
        </select>
        <button type="button" onClick={goNextMonth} className="p-1 rounded-lg text-slate-500 hover:bg-slate-100 hover:text-slate-800 transition-colors" title="Next month">
          <ChevronRight className="w-4 h-4" />
        </button>
      </div>

      {/* Days */}
      <div>
        <div className="grid grid-cols-7 gap-1 mb-1">
          {WEEKDAYS.map((d, i) => (
            <div key={i} className="h-6 flex items-center justify-center text-[10px] font-bold text-slate-400">{d}</div>
          ))}
        </div>
        <div className="grid grid-cols-7 gap-1">
          {cells.map((day, i) => {
            if (day == null) return <div key={i} />
            const iso = isoOf(viewYear, viewMonth, day)
            const isSelected = value === iso
            const isToday = iso === todayIso
            return (
              <button
                key={i}
                type="button"
                onClick={() => pick(iso)}
                className={cn(
                  'h-8 w-full rounded-lg text-xs transition-colors',
                  isSelected ? 'bg-blue-600 text-white font-bold'
                    : isToday ? 'ring-1 ring-blue-400 text-blue-700 font-semibold hover:bg-blue-50'
                      : 'text-slate-700 hover:bg-blue-50'
                )}
              >
                {day}
              </button>
            )
          })}
        </div>
      </div>

      <div className="flex items-center justify-between pt-1 border-t border-slate-100 text-[11px] text-slate-500">
        <span>Current: <strong className="text-slate-700">{toDisplay(value) || 'Not set'}</strong></span>
        <button type="button" onClick={() => { setViewYear(today.y); setViewMonth(today.m) }} className="font-semibold text-blue-600 hover:underline">
          Go to today
        </button>
      </div>
    </div>,
    document.body
  )

  return (
    <>
      <button ref={btnRef} type="button" onClick={openPicker} className={className}>
        {children}
      </button>
      {panel}
    </>
  )
}
