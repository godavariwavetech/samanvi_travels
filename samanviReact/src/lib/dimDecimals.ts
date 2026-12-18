// Greys out the decimals of every amount on screen (1,250<.00>), app-wide.
//
// Amounts are written out in hundreds of places, so this marks them where they
// are shown instead: the browser's CSS Custom Highlight API colours stretches of
// text (see ::highlight(amount-decimals) in styles/index.css) without touching
// the page React manages. A browser without it simply shows amounts as before.
// Text typed inside a box cannot be marked this way.

// 1,250.00, or ₹1,250.5 - but not a date, an IP, a time or a quantity with its
// unit (35.20 L). Without a ₹ it takes exactly two decimals to be an amount.
const AMOUNT = /(?<![\d.,/:-])(?:-?₹\s?-?\d[\d,]*(\.\d{1,2})|-?\d[\d,]*(\.\d{2}))(?![\d.,/:%-]*\d|%|\s*(?:L|Ltrs?|Litres?|KMs?|KMPL|KM\/L|hrs?|days?)\b)/gi

export function decimalSpans(text: string): [number, number][] {
  if (!text.includes('.')) return []
  return Array.from(text.matchAll(AMOUNT), (m) => [m.index + m[0].length - (m[1] ?? m[2]).length, m.index + m[0].length] as [number, number])
}

export function startDimDecimals() {
  if (typeof CSS === 'undefined' || !('highlights' in CSS) || typeof Highlight === 'undefined') return
  let queued = false, cost = 0
  const scan = () => {
    queued = false
    const started = performance.now()
    const marks = new Highlight()
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = (node as Text).data
      if (!text.includes('.')) continue
      // ₹{amount} is two pieces of text side by side: read them as one.
      const before = node.previousSibling
      const lead = before instanceof Text && before.data.endsWith('₹') ? '₹' : ''
      for (const [from, to] of decimalSpans(lead + text)) {
        marks.add(new StaticRange({ startContainer: node, startOffset: from - lead.length, endContainer: node, endOffset: to - lead.length }))
      }
    }
    CSS.highlights.set('amount-decimals', marks)
    cost = performance.now() - started
  }
  // Once per frame at most, however much changed in it. A page with tens of
  // thousands of amounts (Day Book) takes longer to go through, so there it
  // leaves gaps, and typing in its search box stays smooth.
  const queue = () => {
    if (queued) return
    queued = true
    if (cost < 8) requestAnimationFrame(scan)
    else setTimeout(() => requestAnimationFrame(scan), cost * 5)
  }
  new MutationObserver(queue).observe(document.body, { subtree: true, childList: true, characterData: true })
  queue()
}
