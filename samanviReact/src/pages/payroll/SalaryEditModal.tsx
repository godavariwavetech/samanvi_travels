import { useState } from 'react'
import { Save, X } from 'lucide-react'
import { GlassCard, Button, Label, Input, FormModal, useEditReason } from '@/components/shared'

// Edit a generated salary (Salary Generation, Monthly Salaries, Salary Report):
// the typed amounts and remarks. What was earned comes from trips / attendance
// and changes only through Regenerate.

const money = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0 }
const rupees = (v: unknown) => `₹${Number(v ?? 0).toLocaleString('en-IN')}`

/** Why a generated salary can no longer be changed, or '' while it can. The server refuses the same rows. */
export const salaryLock = (r: any) => r.status === 'Paid' ? 'Already paid, so it cannot be changed' : ''

export function SalaryEditModal({ row, details, saving, onSave, onClose }: {
  row: any
  details: React.ReactNode
  saving: boolean
  onSave: (body: { id: number; arrears: number; advances: number; remarks: string; reason: string }) => void
  onClose: () => void
}) {
  const [form, setForm] = useState({ arrears: String(Number(row.arrears) || ''), advances: String(Number(row.advances) || ''), remarks: String(row.remarks ?? '') })
  const editReason = useEditReason(true)
  const arrears = money(form.arrears), advances = money(form.advances)
  const paid = Number(row.paid_amount) || 0
  const below = money(Number(row.duty_amount) + arrears - advances) < paid
  const invalid = arrears < 0 || advances < 0 || below
  const save = () => {
    if (saving || invalid || !editReason.check()) return
    onSave({ id: row.id, arrears, advances, remarks: form.remarks, reason: editReason.reason })
  }
  return (
    <FormModal size="lg">
      <GlassCard className="p-6">
        <div className="flex justify-between items-center mb-4">
          <h2 className="text-lg font-bold text-slate-800">Edit Salary <span className="font-mono text-blue-700">{row.c_number || ''}</span></h2>
          <button onClick={onClose} className="text-slate-400 hover:text-red-500 p-1" title="Close"><X className="w-5 h-5" /></button>
        </div>
        <div className="mb-4 text-sm text-slate-600">{details}</div>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <Label>Arrears / Bonus (₹)</Label>
            <Input words type="number" min={0} value={form.arrears} onChange={(e) => setForm({ ...form, arrears: e.target.value })} placeholder="0" />
          </div>
          <div>
            <Label>Advances / Deductions (₹)</Label>
            <Input words type="number" min={0} value={form.advances} onChange={(e) => setForm({ ...form, advances: e.target.value })} placeholder="0" />
          </div>
          <div className="md:col-span-2">
            <Label>Remarks</Label>
            <Input value={form.remarks} onChange={(e) => setForm({ ...form, remarks: e.target.value })} placeholder="Remarks" />
          </div>
        </div>
        {invalid && <p className="mt-2 text-xs text-red-500">{below ? `${rupees(paid)} is already paid, so the final amount cannot go below that` : 'Arrears and advances cannot be negative'}</p>}
        <div className="mt-4 text-right text-sm">Final Amount: <span className="text-lg font-extrabold text-emerald-600">{rupees(money(Number(row.duty_amount) + arrears - advances))}</span>{paid > 0 && <span className="ml-3 text-slate-500">Already paid: <b>{rupees(paid)}</b></span>}</div>
        <div className="mt-3">{editReason.field}</div>
        <div className="flex justify-center gap-3 pt-4">
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button onClick={save} disabled={saving || invalid || !editReason.ok} className="px-10"><Save className="w-4 h-4" /> {saving ? 'Saving…' : 'Save'}</Button>
        </div>
      </GlassCard>
    </FormModal>
  )
}
