import { todayISO } from '@/lib/utils'

// ── Pay period ────────────────────────────────────────────────────────────────
// Salaries run from the 21st of one month to the 20th of the next. A period is
// keyed by the month it ends in: '2026-12' = 21/11/2026 – 20/12/2026. Plain
// string arithmetic on purpose (no toISOString - IST midnight shifts the day).
const pad = (n: number) => String(n).padStart(2, '0')
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

// label = the whole name; month and range are its two parts, for showing the
// month with its dates small beside it.
export interface Period { key: string; fromdate: string; todate: string; label: string; month: string; range: string }

export function periodEnding(year: number, month: number): Period {
  const py = month === 1 ? year - 1 : year
  const pm = month === 1 ? 12 : month - 1
  const name = `${MONTHS[month - 1]} ${year}`
  const range = `21 ${MONTHS[pm - 1]}${py === year ? '' : ` ${py}`} – 20 ${MONTHS[month - 1]}`
  return {
    key: `${year}-${pad(month)}`,
    fromdate: `${py}-${pad(pm)}-21`,
    todate: `${year}-${pad(month)}-20`,
    label: `${name} (${range})`, month: name, range,
  }
}

/** The running period first, then the 23 before it. */
export function recentPeriods(): Period[] {
  const [y, m, d] = todayISO().split('-').map(Number)
  let year = y, month = d >= 21 ? m + 1 : m
  if (month > 12) { month = 1; year += 1 }
  const out: Period[] = []
  for (let i = 0; i < 24; i++) {
    out.push(periodEnding(year, month))
    month -= 1
    if (month < 1) { month = 12; year -= 1 }
  }
  return out
}


/** Every date of a period, 'YYYY-MM-DD', first to last (string arithmetic, no Date-to-ISO). */
export function periodDates(p: Period): string[] {
  const out: string[] = []
  let [y, m, d] = p.fromdate.split('-').map(Number)
  const end = p.todate
  for (let guard = 0; guard < 40; guard++) {
    const iso = `${y}-${pad(m)}-${pad(d)}`
    if (iso > end) break
    out.push(iso)
    d += 1
    if (d > new Date(y, m, 0).getDate()) { d = 1; m += 1; if (m > 12) { m = 1; y += 1 } }
  }
  return out
}

// ── Calendar month ────────────────────────────────────────────────────────────
// Staff Attendance runs by calendar month (1st to the last day), not by the
// 21st-to-20th pay period. Same shape as a Period, keyed '2026-12'.
export function calendarMonth(year: number, month: number): Period {
  const last = new Date(year, month, 0).getDate()
  return {
    key: `${year}-${pad(month)}`,
    fromdate: `${year}-${pad(month)}-01`,
    todate: `${year}-${pad(month)}-${pad(last)}`,
    label: `${MONTHS[month - 1]} ${year}`, month: `${MONTHS[month - 1]} ${year}`, range: `1 – ${last} ${MONTHS[month - 1]}`,
  }
}

/** The running month first, then the 23 before it. */
export function recentMonths(): Period[] {
  let [year, month] = todayISO().split('-').map(Number)
  const out: Period[] = []
  for (let i = 0; i < 24; i++) {
    out.push(calendarMonth(year, month))
    month -= 1
    if (month < 1) { month = 12; year -= 1 }
  }
  return out
}

/** Under a month's salary box: where its value comes from. A salary holds from
 *  the month it was set until it is set again (monthly_salary_rates). */
export function salaryFromNote(from: unknown, month: string): string {
  const f = String(from ?? '')
  if (!/^\d{4}-\d{2}$/.test(f)) return ''
  if (f === month) return 'Set for this month'
  const [y, m] = f.split('-').map(Number)
  return `Carried from ${new Date(y, m - 1, 1).toLocaleString('en-IN', { month: 'short' })} ${y}`
}
