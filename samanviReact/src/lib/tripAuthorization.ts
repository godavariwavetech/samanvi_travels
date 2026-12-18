type TripAuthorizationState = { admin_status?: unknown; status?: unknown; auth_required?: unknown; authorized_at?: unknown }

// Trip flow: created -> authorized (Trip Approvals) -> expense filed (Trip
// Expenses) -> approved. A trip waits for authorization from the moment it is
// created, filed or not.
export const needsAuthorization = (trip: TripAuthorizationState) =>
  Number(trip.admin_status) === 0 &&
  Number(trip.auth_required) === 1 && !trip.authorized_at

// A created trip that still has to be authorized cannot have its expense filed
// yet, so Trip Expenses does not list it.
export const awaitingAuthorizationBeforeExpense = (trip: TripAuthorizationState) =>
  Number(trip.status) !== 1 && needsAuthorization(trip)

// Where a trip stands now. Only this stage's own actions are open; the earlier
// ones are closed to everyone but the approved editors (Super Admin, DSP). The
// server applies the same rule.
export type TripStage = 'created' | 'authorized' | 'filed' | 'approved' | 'rejected'
export const tripStage = (trip: TripAuthorizationState): TripStage =>
  Number(trip.admin_status) === 1 ? 'approved'
    : Number(trip.admin_status) === 2 ? 'rejected'
      : Number(trip.status) === 1 ? 'filed'
        : trip.authorized_at ? 'authorized' : 'created'

// Why an earlier stage's button is greyed out.
export const stageLockReason = (trip: TripAuthorizationState) => ({
  created: '',
  authorized: 'Already authorized - only a Super Admin can change it now',
  filed: 'Expense already filed - only a Super Admin can change the trip now',
  approved: 'Already approved - only a Super Admin can change it now',
  rejected: 'Rejected - only a Super Admin can change it now',
}[tripStage(trip)])

export const awaitingApproval = (trip: TripAuthorizationState) =>
  Number(trip.admin_status) === 0 && Number(trip.status) === 1 &&
  (Number(trip.auth_required) !== 1 || !!trip.authorized_at)
