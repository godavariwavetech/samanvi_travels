// One click, one record. While a save (submit, approve, delete, pay...) is on
// its way to the server the whole screen is blocked until it succeeds or
// fails, so a second click can never enter the same thing twice. The same
// save asked for again while the first is still running is not sent again;
// the caller simply gets the first one's answer.
//
// Reads (lists, searches, histories) are left alone. The rule that tells the
// two apart mirrors samanviBackend/utils/duplicateGuard.js.

const WRITE = /(^|\/)(add|aditional|delete|dlt|edit|update|submit|save|mark|undo|set|create|bulk|generate|authorize|assign|terminate|rejoin|reactivate|move|upload|rundbbackup|tripcreated|changeJobSatus|problemdone|workflow-action|complete|sell|remove|link-job-card|postsalaries|postdistrictsdata|postusermenulist|postrepairentry|expensessubmit|cashreceiptsubmit|driverone$|sud$|equilitiessingle|incomesingle)/i
// Quick repeated clicks that are meant (attendance cells, inline salary) and background notes.
const SKIP = /(^|\/)(logdeletedrecord|loginuser|setpersonattendance|savestaffattendance$|setstaffmonthlysalary|check-permission|price-history|job-approval-history|job-full-history|job-categories|battery\/history|battery\/ledgers|alldistrictsget)/i

export function isWrite(method: string | undefined, url: string | undefined): boolean {
  const path = String(url ?? '').split('?')[0]
  if (SKIP.test(path)) return false
  if (/^(put|delete|patch)$/i.test(method ?? '')) return true
  return WRITE.test(path)
}

let busy = 0
let layer: HTMLDivElement | null = null
let showTimer: number | undefined
let slowTimer: number | undefined

// Keys are swallowed too, so Enter or Space on a focused button cannot repeat the save.
const stopKeys = (e: Event) => { if (busy > 0) { e.stopPropagation(); e.preventDefault() } }

function build(): HTMLDivElement {
  const el = document.createElement('div')
  el.setAttribute('data-submit-block', '')
  el.setAttribute('role', 'alert')
  el.setAttribute('aria-busy', 'true')
  el.style.cssText = 'position:fixed;inset:0;z-index:2147483000;cursor:wait;display:flex;align-items:center;justify-content:center;background:transparent;transition:background .15s'
  el.innerHTML = `
    <div data-box style="display:none;flex-direction:column;align-items:center;gap:12px;background:#fff;border-radius:16px;padding:22px 30px;box-shadow:0 20px 50px rgba(15,23,42,.35);font-family:inherit;max-width:90vw;text-align:center">
      <div style="width:34px;height:34px;border-radius:50%;border:4px solid #dbeafe;border-top-color:#2563eb;animation:submit-guard-spin .8s linear infinite"></div>
      <div style="font-weight:700;color:#1e293b;font-size:15px">Please wait, saving…</div>
      <div style="color:#64748b;font-size:12px">Do not click again. The screen opens as soon as this is done.</div>
      <button type="button" data-release style="display:none;margin-top:4px;border:1px solid #cbd5e1;border-radius:10px;padding:6px 14px;font-size:12px;font-weight:600;color:#334155;background:#f8fafc;cursor:pointer">This is taking long. Open the screen</button>
    </div>
    <style>@keyframes submit-guard-spin{to{transform:rotate(360deg)}}</style>`
  el.querySelector('[data-release]')!.addEventListener('click', () => hide())
  return el
}

function hide() {
  window.clearTimeout(showTimer); window.clearTimeout(slowTimer)
  layer?.remove()
  layer = null
  for (const t of ['keydown', 'keypress', 'keyup']) document.removeEventListener(t, stopKeys, true)
}

function begin() {
  busy++
  if (busy > 1 || typeof document === 'undefined') return
  layer = build()
  document.body.appendChild(layer)
  ;(document.activeElement as HTMLElement | null)?.blur?.()
  for (const t of ['keydown', 'keypress', 'keyup']) document.addEventListener(t, stopKeys, true)
  // Clicks are blocked at once; the message shows only when the save is not instant.
  showTimer = window.setTimeout(() => {
    if (!layer) return
    layer.style.background = 'rgba(15,23,42,.45)'
    ;(layer.querySelector('[data-box]') as HTMLElement).style.display = 'flex'
  }, 350)
  // A way out if the connection hangs: the save may still finish in the background.
  slowTimer = window.setTimeout(() => {
    const b = layer?.querySelector('[data-release]') as HTMLElement | null
    if (b) b.style.display = 'block'
  }, 30000)
}

function end() {
  busy = Math.max(0, busy - 1)
  if (busy === 0) hide()
}

const running = new Map<string, Promise<unknown>>()

/** Wraps one request: a save blocks the screen and is never sent twice at the same time. */
export function guarded<T>(method: string | undefined, url: string | undefined, body: unknown, send: () => Promise<T>): Promise<T> {
  if (!isWrite(method, url)) return send()
  let key = `${method}|${url}|`
  // A file upload has no text to compare; it still blocks the screen.
  try { key += typeof FormData !== 'undefined' && body instanceof FormData ? `form${Math.random()}` : JSON.stringify(body ?? null) } catch { key += Math.random() }
  const same = running.get(key)
  if (same) return same as Promise<T>
  begin()
  const p = send().finally(() => { running.delete(key); end() })
  running.set(key, p)
  return p
}
