// Both drivers of a trip as names (Driver 1, then Driver 2), for a table
// filter that finds a driver's every trip whichever slot they were in. An
// opting driver shows by the name typed in; a name in both slots is listed once.
const pick = (name: unknown, opt: unknown) => {
  const n = String(name ?? '').trim(), o = String(opt ?? '').trim()
  return /^opting/i.test(n) && o ? o : n || o
}
/** "FLC-IN4111 (Gachibowli)": a line code with its starting point, the place cut to 10 characters. */
export function lineCodeWithStart(code: unknown, start: unknown): string {
  const c = String(code ?? '').trim(), s = String(start ?? '').trim().slice(0, 10).trim()
  return c && s ? `${c} (${s})` : c || (s ? `(${s})` : '')
}
/** A van service's trip type ('pickup' / 'drop') as it reads beside a line code. */
export function pickDropLabel(tripType: unknown): string {
  const t = String(tripType ?? '').trim()
  return /^pick/i.test(t) ? 'Pick' : /^drop/i.test(t) ? 'Drop' : ''
}
/** A van trip's line codes, each with its service number in front, and the start
 *  and Pick/Drop of the service that used it behind (van_stops from the server:
 *  "code|start|service|trip_type" per service, '~' between):
 *  "FXV-23 · FLC-IN4110 (Gachibowli) · Pick". */
export function tripLineCodes(t: any): string {
  return tripLineCodeList(t).join(', ')
}
/** The same line codes, one entry per code (for showing them apart). */
export function tripLineCodeList(t: any): string[] {
  const codes = String(t?.line_code ?? '').split(',').map((x) => x.trim()).filter(Boolean)
  const used = new Set<string>(), out: string[] = []
  String(t?.van_stops ?? '').split('~').filter(Boolean).forEach((stop) => {
    const [ownRaw = '', start = '', service = '', tripType = ''] = stop.split('|')
    const own = ownRaw.trim()
    // The code saved on the trip wins over the service's own (it can be changed per trip).
    const code = codes.includes(own) ? own : codes.length === 1 ? codes[0] : own
    used.add(code)
    const withStart = lineCodeWithStart(code, start)
    const pickDrop = pickDropLabel(tripType)
    // A service with no line code or start still shows by its number.
    const label = [service.trim(), withStart, pickDrop].filter(Boolean).join(' · ')
    if (label && !out.includes(label)) out.push(label)
  })
  codes.forEach((c) => { if (!used.has(c)) out.push(c) })
  return out
}

/**
 * No. of Trips on a van trip: one per service it covers. The services a driver
 * did that day are merged into one saved trip; a halted van did none.
 */
export function vanTripCount(t: any): number {
  if (String(t?.trip_run_status ?? '') === 'Halt') return 0
  return 1 + String(t?.merged_service_ids ?? '').split(',').filter((x) => x.trim()).length
}
// A van service's own Amount as entered on Trip Creation (the server's
// service_amounts: "serviceId:amount|..."). A trip of one service with no
// record yet is its Amount; a merged trip's service with no record (saved
// before amounts were kept per service) is null - only the trip total is known.
export function serviceAmountOf(t: any, serviceId: string | number): number | null {
  const sid = String(serviceId ?? '').trim()
  for (const part of String(t?.service_amounts ?? '').split('|')) {
    const i = part.lastIndexOf(':')
    if (i > 0 && part.slice(0, i).trim() === sid) return Number(part.slice(i + 1)) || 0
  }
  if (vanTripCount(t) <= 1 && String(t?.service_no_id ?? '').trim() === sid) return Number(t?.booking_amount) || 0
  return null
}
export function tripDrivers(t: any): string[] {
  const out: string[] = []
  ;[pick(t?.driver1_name, t?.opt_driver1_name), pick(t?.driver2_name, t?.opt_driver2_name)]
    .forEach((n) => { if (n && !out.includes(n)) out.push(n) })
  return out
}
