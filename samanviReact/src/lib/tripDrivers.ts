// Both drivers of a trip as names (Driver 1, then Driver 2), for a table
// filter that finds a driver's every trip whichever slot they were in. An
// opting driver shows by the name typed in; a name in both slots is listed once.
const pick = (name: unknown, opt: unknown) => {
  const n = String(name ?? '').trim(), o = String(opt ?? '').trim()
  return /^opting/i.test(n) && o ? o : n || o
}
export function tripDrivers(t: any): string[] {
  const out: string[] = []
  ;[pick(t?.driver1_name, t?.opt_driver1_name), pick(t?.driver2_name, t?.opt_driver2_name)]
    .forEach((n) => { if (n && !out.includes(n)) out.push(n) })
  return out
}
