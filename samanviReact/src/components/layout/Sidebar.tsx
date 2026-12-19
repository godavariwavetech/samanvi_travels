import type { ElementType } from 'react'
import { useEffect, useMemo, useState } from 'react'
import { motion } from 'motion/react'
import { NavLink, useLocation } from 'react-router'
import {
  LayoutDashboard, Users, Map, Building2, Briefcase,
  CreditCard, Shirt, Settings, LogOut,
  Fuel, ChevronDown, ChevronRight, X, Wrench, ShieldCheck, Trash2, DatabaseBackup,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { useAuthStore } from '@/store/auth.store'
import { buildAccess, canAccess, type Access } from '@/lib/access'
import { useCanManageBackups } from '@/lib/approvedEditors'

// ── Types ─────────────────────────────────────────────────────────────────────
interface NavLeaf {
  label: string
  path: string
}

interface NavSubGroup {
  label: string
  children: NavChild[]
}

type NavChild = NavLeaf | NavSubGroup

function isSubGroup(c: NavChild): c is NavSubGroup {
  return 'children' in c
}

function flattenLeafs(children: NavChild[]): NavLeaf[] {
  return children.flatMap(c => (isSubGroup(c) ? flattenLeafs(c.children) : [c]))
}

interface NavItem {
  id: string
  label: string
  icon: ElementType
  path?: string
  children?: NavChild[]
  /** Only the accounts allowed to manage DB Backups (useCanManageBackups). */
  backupsOnly?: boolean
}

// ── Nav data ──────────────────────────────────────────────────────────────────
const NAV_ITEMS: NavItem[] = [
  { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard, path: '/dashboard' },
  { id: 'users', label: 'User Management', icon: Users, path: '/users' },
  {
    id: 'masters', label: 'Masters', icon: Settings,
    children: [
      { label: 'Bus Numbers',    path: '/masters/bus-no' },
      { label: 'Service Numbers',path: '/masters/service-no' },
      { label: 'Staff Register', path: '/masters/staff' },
      { label: 'Sold Out / Service Out', path: '/masters/service-out' },
    ],
  },
  {
    id: 'validations', label: 'Validations', icon: ShieldCheck,
    children: [
      { label: 'Drivers',  path: '/validations/drivers' },
      { label: 'Vehicles', path: '/validations/vehicles' },
    ],
  },
  {
    id: 'trips', label: 'Trip Management', icon: Map,
    children: [
      { label: 'Trip Creation',  path: '/trips/creation' },
      { label: 'Trip Expenses',  path: '/trips/expenses' },
      { label: 'Admin Approvals',path: '/trips/approvals' },
      { label: 'Trip Reports',   path: '/trips/reports' },
      { label: 'Trip Logs',      path: '/trips/logs' },
    ],
  },
  {
    id: 'fuel', label: 'Fuel', icon: Fuel,
    children: [
      { label: 'Fuel Entry',       path: '/fuel/entry' },
      { label: 'Fuel Approved Reports', path: '/fuel/reports' },
      { label: 'Fuel Target',      path: '/fuel/target' },
      { label: 'Day Wise',         path: '/fuel/day-wise' },
      { label: 'Station Wise',     path: '/fuel/station-wise' },
      { label: 'Bus Wise',         path: '/fuel/bus-wise' },
      { label: 'Driver Wise',      path: '/fuel/driver-wise' },
      { label: 'Target Report',    path: '/fuel/target-report' },
      { label: 'Top Performers',   path: '/fuel/top-performers' },
    ],
  },
  {
    id: 'laundry', label: 'Laundry', icon: Shirt,
    children: [
      { label: 'Add Vendor',       path: '/laundry/vendor' },
      { label: 'Laundry Bill',     path: '/laundry/bill' },
      { label: 'Statement',        path: '/laundry/statement' },
      { label: 'Approved Vouchers',path: '/laundry/approved' },
    ],
  },
  {
    id: 'garage', label: 'Garage', icon: Wrench,
    children: [
      {
        label: 'Maintenance',
        children: [
          { label: 'Job Creation',      path: '/garage/repair-entry' },
          { label: 'Repair Tracking',   path: '/garage/tracking' },
          { label: 'Repeat Jobs',       path: '/garage/repeat-jobs' },
          { label: 'Service Reminders', path: '/garage/service-reminders' },
          { label: 'Reports',           path: '/garage/reports' },
        ],
      },
      {
        label: 'Tyre Management',
        children: [
          {
            label: 'Inventory',
            children: [
              { label: 'New Tyre Entry',     path: '/garage/tyre-inventory' },
              { label: 'Retread Tyre Entry', path: '/garage/tyre-retread' },
            ],
          },
          { label: 'Allocation',    path: '/garage/tyre-position' },
          { label: 'Tyre Movement', path: '/garage/tyre-movement' },
          { label: 'Tyre Repair',   path: '/garage/tyre-repair' },
          { label: 'Tyre Stock & Status', path: '/garage/tyre-stock-availability' },
          { label: 'Tyre Sale',     path: '/garage/tyre-sale' },
          { label: 'Reports',       path: '/garage/tyre-reports' },
        ],
      },
      { label: 'Battery Management', path: '/garage/battery-management' },
    ],
  },
  {
    id: 'payroll', label: 'Pay Roll', icon: Briefcase,
    children: [
      { label: 'Staff Attendance',  path: '/payroll/attendance' },
      { label: 'Salary Generation', path: '/payroll/generation' },
      {
        label: 'Monthly Salaries',
        children: [
          { label: 'Staff',       path: '/payroll/monthly/staff' },
          { label: 'Van Drivers', path: '/payroll/monthly/van-drivers' },
        ],
      },
      { label: 'Salary Report',     path: '/payroll/report' },
      { label: 'Salary Payables',   path: '/payroll/payables' },
      { label: 'Salary Approvals',  path: '/payroll/approvals' },
    ],
  },
  {
    id: 'accounting', label: 'Accounts', icon: CreditCard,
    children: [
      // NavSubGroup labels are now section dividers — all items visible directly
      {
        label: 'Entry',
        children: [
          { label: 'Voucher Entry', path: '/accounting/voucher' },
        ],
      },
      {
        label: 'Reports',
        children: [
          { label: 'Voucher',            path: '/accounting/voucher-approvals' },
          { label: 'Ledger',            path: '/accounting/ledger-wise' },
          { label: 'Group',             path: '/accounting/group-wise' },
          { label: 'Day Book',          path: '/accounting/daybook' },
          { label: 'Trial Balance',     path: '/accounting/trial-balance' },
          { label: 'Balance Sheet',     path: '/accounting/balance-sheet' },
          { label: 'Profit & Loss',     path: '/accounting/profit-loss' },
        ],
      },
    ],
  },
  {
    id: 'mainmasters', label: 'Main Masters', icon: Building2,
    children: [
      { label: 'Service For',        path: '/masters/service-for' },
      { label: 'Static Entry',       path: '/mainmasters/static-entry' },
      { label: 'Voucher Types',      path: '/mainmasters/voucher-type' },
      { label: 'Vendors',            path: '/mainmasters/vendors' },
      { label: 'Group Management',   path: '/mainmasters/groups' },
      { label: 'Laundry Products',   path: '/mainmasters/laundry-products' },
      { label: 'Garage Masters',     path: '/mainmasters/garage-masters' },
      { label: 'Tyre Masters',       path: '/mainmasters/tyre-masters' },
      { label: 'Vehicle Type',       path: '/mainmasters/vehicle-type' },
      { label: 'Vehicle Company',    path: '/mainmasters/vehicle-company' },
      { label: 'Seating Capacity',   path: '/mainmasters/seating-capacity' },
      { label: 'Chassis Model',      path: '/mainmasters/chassis-model' },
      { label: 'Body Builder',       path: '/mainmasters/body-builder' },
      { label: 'Luxury Type',        path: '/mainmasters/luxury-type' },
      { label: 'Mfg Year',           path: '/mainmasters/mfg-year' },
      { label: 'Battery Brand',      path: '/mainmasters/battery-brand' },
      { label: 'Battery Capacity',   path: '/mainmasters/battery-capacity' },
      { label: 'City List',          path: '/mainmasters/city-list' },
      { label: 'Boarding Point',     path: '/mainmasters/boarding-point' },
      { label: 'Bus Operator',       path: '/mainmasters/bus-operator' },
      { label: 'Line Code',          path: '/mainmasters/line-code' },
      { label: 'Route ID',           path: '/mainmasters/route-id' },
      { label: 'Duty Rates',         path: '/mainmasters/duty-rates' },
      { label: 'Designation',        path: '/mainmasters/designation' },
      { label: 'Roles & Permissions', path: '/mainmasters/roles' },
    ],
  },
  { id: 'deleted', label: 'Deleted Records', icon: Trash2, path: '/deleted-records' },
  { id: 'backups', label: 'DB Backups', icon: DatabaseBackup, path: '/db-backups', backupsOnly: true },
]

// ── What this user may open ────────────────────────────────────────────────────
// Screens the user has no permission for are dropped, and a group left with
// nothing in it goes too, so the menu only ever lists what will open.
function filterChildren(children: NavChild[], access: Access): NavChild[] {
  return children.flatMap((c): NavChild[] => {
    if (isSubGroup(c)) {
      const kids = filterChildren(c.children, access)
      return kids.length ? [{ ...c, children: kids }] : []
    }
    return canAccess(c.path, access) ? [c] : []
  })
}

export function visibleNav(access: Access, canBackup = false): NavItem[] {
  return NAV_ITEMS.flatMap((item): NavItem[] => {
    if (item.backupsOnly && !canBackup) return []
    if (item.children) {
      const kids = filterChildren(item.children, access)
      return kids.length ? [{ ...item, children: kids }] : []
    }
    return item.path && canAccess(item.path, access) ? [item] : []
  })
}

// Where to land when the requested screen is not allowed: the first menu entry.
export function firstAllowedPath(access: Access): string | null {
  for (const item of visibleNav(access)) {
    if (item.path) return item.path
    const leaf = flattenLeafs(item.children ?? [])[0]
    if (leaf) return leaf.path
  }
  return null
}

// ── Sub-group (3rd level) — always visible, label is a decorative divider ─────
function NavSubSection({
  group,
  onClose,
}: {
  group: NavSubGroup
  onClose: () => void
}) {
  const location = useLocation()
  const isAnyActive = flattenLeafs(group.children).some(c => location.pathname.startsWith(c.path))

  return (
    <div className="mt-1">
      {/* Section label — not clickable, just a visible category header */}
      <p className={cn(
        'px-2 pt-1 pb-0.5 text-[10px] font-bold uppercase tracking-widest',
        isAnyActive ? 'text-teal-400/80' : 'text-slate-600',
      )}>
        {group.label}
      </p>
      <div className="space-y-0.5">
        {group.children.map((child, i) =>
          isSubGroup(child) ? (
            <div key={i} className="pl-2 border-l border-slate-700/40">
              <NavSubSection group={child} onClose={onClose} />
            </div>
          ) : (
            <NavLink
              key={child.path}
              to={child.path}
              onClick={onClose}
              className={({ isActive }) =>
                cn(
                  'block px-3 py-1.5 rounded-lg text-xs font-medium transition-all',
                  isActive
                    ? 'text-[#14B8A6] bg-white/5'
                    : 'text-slate-500 hover:text-slate-200 hover:bg-slate-800/40',
                )
              }
            >
              {child.label}
            </NavLink>
          ),
        )}
      </div>
    </div>
  )
}

// ── Top-level group (2nd level) ───────────────────────────────────────────────
function NavGroup({ item, onClose, collapsed, onExpand }: { item: NavItem; onClose: () => void; collapsed?: boolean; onExpand?: () => void }) {
  const location = useLocation()
  // Folded to the icon rail on desktop, a group cannot show its children, so
  // its icon opens the rail back up with the group expanded.
  const railOnDesktop = () => !!collapsed && window.matchMedia('(min-width: 1024px)').matches

  const allLeafs = flattenLeafs(item.children ?? [])
  const isChildActive = allLeafs.some(c => location.pathname.startsWith(c.path))
  const [open, setOpen] = useState(isChildActive)

  return (
    <div>
      <button
        onClick={() => { if (railOnDesktop()) { onExpand?.(); setOpen(true); return } setOpen(o => !o) }}
        title={item.label}
        className={cn(
          'w-full flex items-center gap-3.5 px-4 py-3.5 rounded-2xl transition-all text-sm font-bold group relative overflow-hidden',
          collapsed && 'lg:justify-center lg:px-0',
          isChildActive
            ? 'text-white bg-white/10 border border-white/5'
            : 'text-slate-400 hover:text-slate-100 hover:bg-slate-800/50',
        )}
      >
        {isChildActive && (
          <motion.div
            layoutId="activeNav"
            className="absolute left-0 top-0 bottom-0 w-1.5 bg-gradient-to-b from-[#2563EB] to-[#7C3AED] rounded-r-full shadow-[0_0_10px_rgba(37,99,235,0.5)]"
          />
        )}
        <item.icon
          className={cn(
            'w-5 h-5 transition-colors flex-shrink-0',
            isChildActive ? 'text-[#14B8A6]' : 'text-slate-500 group-hover:text-slate-300',
          )}
        />
        <span className={cn('flex-1 text-left', collapsed && 'lg:hidden')}>{item.label}</span>
        {open
          ? <ChevronDown className={cn('w-4 h-4 text-slate-500', collapsed && 'lg:hidden')} />
          : <ChevronRight className={cn('w-4 h-4 text-slate-500', collapsed && 'lg:hidden')} />}
      </button>

      {open && (
        <div className={cn('ml-9 mt-1 space-y-0.5 border-l border-slate-700/50 pl-3', collapsed && 'lg:hidden')}>
          {(item.children ?? []).map((child, i) =>
            isSubGroup(child) ? (
              <NavSubSection key={i} group={child} onClose={onClose} />
            ) : (
              <NavLink
                key={child.path}
                to={child.path}
                onClick={onClose}
                className={({ isActive }) =>
                  cn(
                    'block px-3 py-2 rounded-xl text-xs font-semibold transition-all',
                    isActive
                      ? 'text-[#14B8A6] bg-white/5'
                      : 'text-slate-500 hover:text-slate-200 hover:bg-slate-800/40',
                  )
                }
              >
                {child.label}
              </NavLink>
            ),
          )}
        </div>
      )}
    </div>
  )
}

// ── Sidebar ───────────────────────────────────────────────────────────────────
interface SidebarProps {
  isOpen: boolean
  onClose: () => void
  /** Desktop only: folded to an icon rail so the page gets most of the width. */
  collapsed?: boolean
  /** Called when a group icon on the rail is clicked, to unfold the menu. */
  onExpand?: () => void
}

export function Sidebar({ isOpen, onClose, collapsed = false, onExpand }: SidebarProps) {
  const { user, logout, menu } = useAuthStore()
  const location = useLocation()
  const canBackup = useCanManageBackups()
  const navItems = useMemo(() => visibleNav(buildAccess(menu), canBackup), [menu, canBackup])

  useEffect(() => {
    onClose()
  }, [location.pathname])

  return (
    <aside
      className={cn(
        'w-[220px] bg-[#0F172A] text-white flex flex-col shadow-2xl flex-shrink-0',
        'fixed inset-y-0 left-0 z-50 transition-transform duration-300 ease-in-out',
        isOpen ? 'translate-x-0' : '-translate-x-full',
        'lg:relative lg:translate-x-0 lg:h-auto',
        // The rail keeps every icon (with its name on hover) and drops the labels.
        collapsed && 'lg:w-[76px]',
      )}
    >
      {/* Logo */}
      <div className={cn('h-24 flex items-center px-5 gap-3 border-b border-slate-800/80', collapsed && 'lg:justify-center lg:px-0')}>
        <div className="w-12 h-12 bg-gradient-to-br from-[#2563EB] to-[#7C3AED] rounded-2xl flex items-center justify-center shadow-lg border border-white/10 flex-shrink-0">
          <span className="font-black text-2xl text-white">S</span>
        </div>
        <div className={cn('flex-1 min-w-0', collapsed && 'lg:hidden')}>
          <h2 className="font-extrabold text-xl tracking-tight bg-clip-text text-transparent bg-gradient-to-r from-white to-slate-300">
            Samanvi
          </h2>
          <p className="text-[11px] text-blue-400 font-bold uppercase tracking-[0.2em] mt-0.5">
            Enterprise ERP
          </p>
        </div>
        <button
          onClick={onClose}
          className="lg:hidden text-slate-400 hover:text-white p-1 rounded-lg hover:bg-slate-700/50 transition-colors flex-shrink-0"
          aria-label="Close sidebar"
        >
          <X className="w-5 h-5" />
        </button>
      </div>

      {/* Nav */}
      <div className={cn('flex-1 overflow-y-auto py-6 px-4 space-y-1 scrollbar-hide', collapsed && 'lg:px-2')}>
        {navItems.map((item) => {
          if (item.children) return <NavGroup key={item.id} item={item} onClose={onClose} collapsed={collapsed} onExpand={onExpand} />
          return (
            <NavLink
              key={item.id}
              to={item.path!}
              onClick={onClose}
              title={item.label}
              className={({ isActive }) =>
                cn(
                  'w-full flex items-center gap-3.5 px-4 py-3.5 rounded-2xl transition-all text-sm font-bold group relative overflow-hidden',
                  collapsed && 'lg:justify-center lg:px-0',
                  isActive
                    ? 'text-white bg-white/10 border border-white/5'
                    : 'text-slate-400 hover:text-slate-100 hover:bg-slate-800/50',
                )
              }
            >
              {({ isActive }) => (
                <>
                  {isActive && (
                    <motion.div
                      layoutId="activeNav"
                      className="absolute left-0 top-0 bottom-0 w-1.5 bg-gradient-to-b from-[#2563EB] to-[#7C3AED] rounded-r-full"
                    />
                  )}
                  <item.icon
                    className={cn(
                      'w-5 h-5 transition-colors flex-shrink-0',
                      isActive ? 'text-[#14B8A6]' : 'text-slate-500 group-hover:text-slate-300',
                    )}
                  />
                  <span className={cn(collapsed && 'lg:hidden')}>{item.label}</span>
                </>
              )}
            </NavLink>
          )
        })}
      </div>

      {/* User footer */}
      <div className={cn('p-4 border-t border-slate-800/80', collapsed && 'lg:p-2')}>
        <div className={cn('flex items-center gap-3 p-3 rounded-2xl bg-slate-800/40 border border-slate-700/50 hover:bg-slate-800/60 transition-colors', collapsed && 'lg:flex-col lg:gap-2 lg:p-2')}>
          <div className="w-9 h-9 rounded-full bg-gradient-to-br from-teal-400 to-emerald-500 flex items-center justify-center font-bold text-sm text-white flex-shrink-0">
            {user?.name?.charAt(0) ?? 'A'}
          </div>
          <div className={cn('flex-1 min-w-0', collapsed && 'lg:hidden')}>
            <p className="text-sm font-bold truncate text-white">{user?.name ?? 'Admin'}</p>
            <p className="text-xs text-slate-400 truncate font-medium">{user?.department_name ?? 'Head Office'}</p>
          </div>
          <button
            onClick={logout}
            className="text-slate-500 hover:text-red-400 transition-colors p-1"
            title="Logout"
          >
            <LogOut className="w-4 h-4" />
          </button>
        </div>
      </div>
    </aside>
  )
}
