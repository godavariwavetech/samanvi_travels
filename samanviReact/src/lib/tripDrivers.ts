// Both drivers of a trip as names (Driver 1, then Driver 2), for a table
// filter that finds a driver's every trip whichever slot they were in. An
// opting driver shows by the name typed in; a name in both slots is listed once.
const pick = (name: unknown, opt: unknown) => {
  const n = String(name ?? '').trim(), o = String(opt ?? '').trim()
  return /^opting/i.test(n) && o ? o : n || o
}
/**
 * No. of Trips on a van trip: one per service it covers. The services a driver
 * did that day are merged into one saved trip; a halted van did none.
 */
export function vanTripCount(t: any): number {
  if (String(t?.trip_run_status ?? '') === 'Halt') return 0
  return 1 + String(t?.merged_service_ids ?? '').split(',').filter((x) => x.trim()).length
}
export function tripDrivers(t: any): string[] {
  const out: string[] = []
  ;[pick(t?.driver1_name, t?.opt_driver1_name), pick(t?.driver2_name, t?.opt_driver2_name)]
    .forEach((n) => { if (n && !out.includes(n)) out.push(n) })
  return out
}
