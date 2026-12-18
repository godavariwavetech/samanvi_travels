import { useRef } from 'react'
import { ExportMenu } from './ExportMenu'
import { exportHtmlTable } from '@/lib/tableExport'

/** Excel / PDF button for a page's own <table>: downloads the first table
 *  inside the nearest element marked data-export-table, as it stands on screen. */
export function TableExport({ title, disabled }: { title: string; disabled?: boolean }) {
  const ref = useRef<HTMLDivElement>(null)
  return (
    <div ref={ref} className="ml-auto" data-no-export>
      <ExportMenu disabled={disabled} onExport={(f) => exportHtmlTable(ref.current?.closest('[data-export-table]')?.querySelector('table') ?? null, title, f)} />
    </div>
  )
}
