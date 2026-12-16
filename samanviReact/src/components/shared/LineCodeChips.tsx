// A van trip's line codes as small chips, each in its own soft colour, so a
// trip with several codes can be read one code at a time. A single code wears
// the first colour, so every line code reads the same way.
const TONES = [
  'bg-blue-50 text-blue-700 border-blue-200',
  'bg-amber-50 text-amber-800 border-amber-200',
  'bg-emerald-50 text-emerald-700 border-emerald-200',
  'bg-violet-50 text-violet-700 border-violet-200',
  'bg-rose-50 text-rose-700 border-rose-200',
  'bg-cyan-50 text-cyan-700 border-cyan-200',
]

export function LineCodeChips({ codes }: { codes: string[] }) {
  if (!codes.length) return <span className="text-slate-300">—</span>
  return (
    <div className="flex flex-wrap gap-1 max-w-[22rem]">
      {codes.map((c, i) => (
        <span key={`${c}-${i}`} className={`inline-block rounded-md border px-1.5 py-0.5 text-xs font-medium whitespace-nowrap ${TONES[i % TONES.length]}`}>{c}</span>
      ))}
    </div>
  )
}
