import React from 'react'
import { cn } from '@/lib/utils'
import { AmountWords } from './AmountWords'

interface InputProps extends React.InputHTMLAttributes<HTMLInputElement> {
  /** An amount of money: shows it in words under the box ("Five thousand"). */
  words?: boolean
}

// Classes that size or place the box; with words they belong to the wrapper.
const LAYOUT = /^(?:(?:sm|md|lg|xl):)?-?(?:w-|min-w-|max-w-|m[trblxy]?-|flex-|grow|shrink|basis-|self-|col-span-)/

export const Input = React.forwardRef<HTMLInputElement, InputProps>(
  ({ className, type, onClick, words, ...props }, ref) => {
    const classes = (className ?? '').split(/\s+/).filter(Boolean)
    const box = (own?: string) => <input
      ref={ref}
      type={type}
      onClick={e => {
        // Date/time inputs only open their native picker on the small
        // calendar/clock glyph by default — clicking anywhere else in the
        // field does nothing. Opening it on any click matches how every
        // other field in the app responds to a click, and saves individually
        // wiring this up on every date/time input across the codebase.
        if (type === 'date' || type === 'time') (e.target as HTMLInputElement).showPicker?.()
        onClick?.(e)
      }}
      className={cn(
        'flex h-11 w-full rounded-xl border border-slate-200 bg-white/50 px-4 py-2 text-sm text-slate-900 placeholder:text-slate-400',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2563EB]/50 focus-visible:border-[#2563EB] focus-visible:bg-white',
        'disabled:cursor-not-allowed disabled:opacity-60 disabled:bg-slate-100',
        'transition-all shadow-sm',
        own
      )}
      {...props}
    />
    if (!words) return box(className)
    return (
      <div className={cn('w-full', classes.filter(c => LAYOUT.test(c)).join(' '))}>
        {box(classes.filter(c => !LAYOUT.test(c)).join(' '))}
        <AmountWords value={props.value} className={classes.includes('text-right') ? 'text-right' : undefined} />
      </div>
    )
  }
)
Input.displayName = 'Input'
