// An amount in words, the Indian way: 125000.50 -> "One lakh twenty five
// thousand and fifty paise". Empty for a blank, zero or unreadable amount.
const ONES = ['', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen']
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety']
const below100 = (n: number) => n < 20 ? ONES[n] : `${TENS[Math.floor(n / 10)]} ${ONES[n % 10]}`.trim()

function whole(n: number): string {
  const parts: string[] = []
  const crore = Math.floor(n / 1e7)
  if (crore) parts.push(`${whole(crore)} crore`)
  for (const [size, name] of [[1e5, 'lakh'], [1e3, 'thousand'], [100, 'hundred']] as const) {
    const count = Math.floor(n / size) % (size === 100 ? 10 : 100)
    if (count) parts.push(`${below100(count)} ${name}`)
  }
  if (n % 100) parts.push(below100(n % 100))
  return parts.join(' ')
}

export function amountInWords(value: unknown): string {
  const text = String(value ?? '').replace(/[₹,\s]/g, '')
  const amount = Number(text)
  if (!text || !Number.isFinite(amount) || Math.abs(amount) >= 1e12) return ''
  const paise = Math.round(Math.abs(amount) * 100)
  if (!paise) return ''
  const words = [whole(Math.floor(paise / 100)), paise % 100 ? `${below100(paise % 100)} paise` : ''].filter(Boolean).join(' and ')
  const out = amount < 0 ? `minus ${words}` : words
  return out[0].toUpperCase() + out.slice(1)
}
