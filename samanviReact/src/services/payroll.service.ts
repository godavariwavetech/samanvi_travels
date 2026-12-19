import api from '@/lib/api'

export const payrollService = {
  getSalaryReport: (data: unknown) => api.post('/getsalaryreport', data).then((r) => r.data),
  // One row per pay period (keyed by the month it ends in) over a date range.
  getSalaryPersonDuties: (data: unknown) => api.post('/getsalarypersonduties', data).then((r) => r.data),
  getSalaryMonthly: (data: unknown) => api.post('/getsalarymonthly', data).then((r) => r.data),
  // Driver / helper changes made to a period's approved trips (trip edit history).
  getSalaryChanges: (data: unknown) => api.post('/getsalarychanges', data).then((r) => r.data),
  // Generated salaries (S numbers): list with change alerts, generate, edit / refresh, delete.
  getGeneratedSalaries: (data: unknown) => api.post('/getsalarygenerated', data).then((r) => r.data),
  // Staff and van drivers for a calendar month: attendance, trips per day, amount.
  getMonthlySalarySheet: (data: unknown) => api.post('/getmonthlysalarysheet', data).then((r) => r.data),
  generateSalary: (data: unknown) => api.post('/generatesalary', data).then((r) => r.data),
  // Salary Payables > Pay: one Payment voucher for the ticked salaries, each paid in full or in part.
  postSalaries: (data: unknown) => api.post('/postsalaries', data).then((r) => r.data),
  // Salary Approvals: the vouchers with what they paid of which salary; deleting one puts that back on the balances.
  getSalaryVouchers: (data: unknown) => api.post('/getsalaryvouchers', data).then((r) => r.data),
  deleteSalaryVoucher: (data: unknown) => api.post('/deletesalaryvoucher', data).then((r) => r.data),
  updateGeneratedSalary: (data: unknown) => api.post('/updatesalarygenerated', data).then((r) => r.data),
  deleteGeneratedSalary: (data: unknown) => api.post('/deletesalarygenerated', data).then((r) => r.data),
  // Staff attendance: a day's marks, save a day, the period register, monthly salary.
  getStaffAttendance: (data: unknown) => api.post('/getstaffattendance', data).then((r) => r.data),
  saveStaffAttendance: (data: unknown) => api.post('/savestaffattendance', data).then((r) => r.data),
  saveStaffAttendanceBulk: (data: unknown) => api.post('/savestaffattendancebulk', data).then((r) => r.data),
  getStaffAttendanceRegister: (data: unknown) => api.post('/getstaffattendanceregister', data).then((r) => r.data),
  setStaffMonthlySalary: (data: unknown) => api.post('/setstaffmonthlysalary', data).then((r) => r.data),
  getOldBalance: (data: unknown) => api.post('/getoldBalance', data).then((r) => r.data),
  getAdvance: (data: unknown) => api.post('/getadvance', data).then((r) => r.data),
  sud: (data: unknown) => api.post('/sud', data).then((r) => r.data),
  // Main Masters > Duty Rates: amount one duty pays a driver / helper (plain JSON).
  getDutyRates: () => api.post('/getdutyrates', {}).then((r) => r.data),
  saveDutyRates: (data: unknown) => api.post('/savedutyrates', data).then((r) => r.data),
}
