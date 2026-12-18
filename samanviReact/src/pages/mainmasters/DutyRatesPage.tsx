import { useEffect, useState } from 'react'
import { motion } from 'motion/react'
import { IndianRupee, Save } from 'lucide-react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { GlassCard, Button, Input, Label, PageHeader } from '@/components/shared'
import { payrollService } from '@/services/payroll.service'

// What one duty pays a driver / a helper. Salary Generation multiplies each
// person's duty count in the pay period by these amounts. The backend falls
// back to 500 / 300 until someone saves different values here.
export default function DutyRatesPage() {
  const qc = useQueryClient()
  const { data, isLoading } = useQuery({ queryKey: ['duty-rates'], queryFn: () => payrollService.getDutyRates() })
  const saved = {
    perDay: String(data?.data?.van_trips_per_day ?? ''),
    driver: String(data?.data?.driver_duty_rate ?? ''),
    helper: String(data?.data?.helper_duty_rate ?? ''),
  }
  const [form, setForm] = useState({ driver: '', helper: '', perDay: '' })
  useEffect(() => { setForm(saved) }, [saved.driver, saved.helper, saved.perDay]) // eslint-disable-line react-hooks/exhaustive-deps

  const valid = (v: string) => v.trim() !== '' && Number.isFinite(Number(v)) && Number(v) >= 0
  const changed = form.driver !== saved.driver || form.helper !== saved.helper || form.perDay !== saved.perDay
  const validPerDay = /^[1-9]\d*$/.test(form.perDay.trim())
  const canSave = valid(form.driver) && valid(form.helper) && validPerDay && changed

  const { mutate: save, isPending } = useMutation({
    mutationFn: () => payrollService.saveDutyRates({
      driver_duty_rate: form.driver.trim(),
      helper_duty_rate: form.helper.trim(),
      van_trips_per_day: form.perDay.trim(),
      userid: localStorage.getItem('user_id'),
      usrnm: localStorage.getItem('usr_nm'),
    }),
    onSuccess: (res) => {
      if (res.status === 200) {
        toast.success('Duty amounts saved')
        qc.invalidateQueries({ queryKey: ['duty-rates'] })
        qc.invalidateQueries({ queryKey: ['salary-gen'] })
        qc.invalidateQueries({ queryKey: ['salary-generated'] })
        qc.invalidateQueries({ queryKey: ['monthly-salary-sheet'] })
      } else toast.error(res.msg ?? 'Failed to save')
    },
    onError: () => toast.error('Server error'),
  })

  const field = (key: 'driver' | 'helper', label: string) => (
    <div>
      <Label>{label} <span className="text-red-500">*</span></Label>
      <div className="relative">
        <IndianRupee className="w-4 h-4 text-slate-400 absolute left-3 top-[22px] -translate-y-1/2" />
        <Input
          words type="number" min={0} className="pl-9"
          value={form[key]} disabled={isLoading}
          onChange={(e) => setForm({ ...form, [key]: e.target.value })}
          onKeyDown={(e) => e.key === 'Enter' && canSave && save()}
        />
      </div>
      <p className="text-xs text-slate-500 mt-1">{saved[key] ? `Currently ₹${Number(saved[key]).toLocaleString('en-IN')} per duty.` : ''}</p>
    </div>
  )

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="space-y-5">
      <PageHeader title="Duty Rates" subtitle="Amount paid per duty, used for the Duty Amount in Salary Generation" />

      <GlassCard className="p-6 max-w-2xl" colorBar="bg-gradient-to-r from-emerald-400 to-teal-500">
        <h3 className="font-bold text-slate-700 flex items-center gap-2 mb-4">
          <IndianRupee className="w-4 h-4 text-emerald-500" /> Amount per Duty
        </h3>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          {field('driver', 'Driver (₹ per duty)')}
          {field('helper', 'Helper (₹ per duty)')}
          <div>
            <Label>Van driver: trips for a full day <span className="text-red-500">*</span></Label>
            <Input type="number" min={1} step={1} value={form.perDay} disabled={isLoading}
              onChange={(e) => setForm({ ...form, perDay: e.target.value })}
              onKeyDown={(e) => e.key === 'Enter' && canSave && save()} />
            <p className="text-xs text-slate-500 mt-1">Used in Monthly Salaries: a day with fewer trips is paid in proportion.</p>
          </div>
        </div>
        <div className="flex justify-end mt-5">
          <Button onClick={() => save()} disabled={isPending || !canSave}>
            <Save className="w-4 h-4" /> {isPending ? 'Saving…' : 'Save'}
          </Button>
        </div>
      </GlassCard>
    </motion.div>
  )
}
