import { cn } from '@/lib/utils'
import { amountInWords } from '@/lib/amountWords'

// The amount typed in a box, in words, right under it. <Input words /> shows it
// by itself; this is for the few boxes that are plain <input> elements.
export function AmountWords({ value, className }: { value: unknown; className?: string }) {
  const words = amountInWords(value)
  return words ? <p data-amount-words className={cn('mt-1 px-1 text-[11px] leading-tight font-medium text-slate-500 whitespace-normal break-words', className)}>{words}</p> : null
}
