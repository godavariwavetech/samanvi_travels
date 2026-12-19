import { motion } from 'motion/react'
import { PageHeader } from '@/components/shared'
import { SalaryVouchers, useSalaryVouchers } from './SalaryVouchers'

// Pay Roll > Salary Approvals: the Payment vouchers made on Salary Payables.
export default function SalaryApprovalsPage() {
  const { vouchers, loading } = useSalaryVouchers()
  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="space-y-6">
      <PageHeader title="Salary Approvals" subtitle="Payment vouchers made on Salary Payables: view, approve, reopen or delete" />
      <SalaryVouchers vouchers={vouchers} loading={loading} />
    </motion.div>
  )
}
