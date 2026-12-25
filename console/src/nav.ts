import { type AdminPermission } from './api/admin';
import { type PlatformAction } from './api/types';
import { type IconName } from './ui/Icon';

export interface NavItem {
  // Platform items: an absolute path. Product items: a path inside /p/<product>.
  readonly to: string;
  readonly label: string;
  readonly icon: IconName;
  // Product console: any one of these product scopes shows the page; pages gate each action.
  readonly anyOf: readonly PlatformAction[];
  // Platform: any one of these user permissions shows the page (empty: every signed-in user).
  readonly adminAnyOf?: readonly AdminPermission[];
  readonly scoped?: boolean;
  readonly standalone?: boolean;
  readonly adminAllOf?: readonly AdminPermission[];
  readonly keywords?: string;
}

export interface NavSection {
  readonly title: string;
  readonly platform?: boolean;
  readonly items: readonly NavItem[];
}

export const NAV: readonly NavSection[] = [
  {
    title: 'Platform',
    platform: true,
    items: [
      {
        to: '/platform',
        label: 'Home',
        icon: 'pulse',
        anyOf: [],
        adminAnyOf: [],
        keywords: 'overview status my products',
      },
      {
        to: '/platform/products',
        label: 'Products',
        icon: 'building',
        anyOf: [],
        adminAnyOf: ['tenants:read'],
        keywords: 'tenants customers keys grants',
      },
      {
        to: '/platform/organizations',
        label: 'Organizations',
        icon: 'layers',
        anyOf: [],
        adminAllOf: ['admins:manage', 'tenants:manage'],
        scoped: false,
      },
      { to: '/platform/team', label: 'Team', icon: 'users', anyOf: [], adminAnyOf: ['tenants:manage'], scoped: true },
      {
        to: '/platform/reports',
        label: 'Reports',
        icon: 'chart',
        anyOf: [],
        scoped: true,
        keywords: 'usage costs audit export',
      },
      {
        to: '/platform/admins',
        label: 'Users',
        icon: 'users',
        anyOf: [],
        adminAnyOf: ['admins:read'],
        keywords: 'accounts roles people access',
      },
      {
        to: '/platform/audit',
        scoped: false,
        label: 'Audit trail',
        icon: 'shield',
        anyOf: [],
        adminAnyOf: ['audit:read'],
        keywords: 'activity sign-in',
      },
      {
        to: '/platform/health',
        label: 'Health & operations',
        icon: 'server',
        anyOf: [],
        adminAnyOf: ['monitoring:read', 'operations:run'],
        keywords: 'ready live reconcile',
      },
      {
        to: '/platform/runbooks',
        label: 'Runbooks',
        icon: 'history',
        anyOf: [],
        adminAnyOf: ['monitoring:read', 'operations:run'],
        keywords: 'incidents operations',
      },
      {
        to: '/docs',
        label: 'Docs',
        icon: 'book',
        anyOf: [],
        adminAnyOf: [],
        keywords: 'documentation guides help getting started quickstart reference api',
      },
      {
        to: '/platform/security',
        standalone: true,
        label: 'My security',
        icon: 'lock',
        anyOf: [],
        adminAnyOf: [],
        keywords: 'password 2fa sessions recovery',
      },
    ],
  },
  {
    title: 'Product',
    items: [
      { to: '', label: 'Overview', icon: 'dashboard', anyOf: [], keywords: 'dashboard product home' },
      {
        to: 'playground',
        label: 'AI Playground',
        icon: 'sparkles',
        anyOf: ['ai:invoke'],
        keywords: 'invoke chat embed',
      },
      { to: 'prompts', label: 'Prompts', icon: 'file', anyOf: ['prompts:read'], keywords: 'templates versions' },
      {
        to: 'knowledge',
        label: 'Knowledge',
        icon: 'book',
        anyOf: ['documents:read'],
        keywords: 'rag retrieval documents search answer',
      },
      { to: 'jobs', label: 'Jobs', icon: 'layers', anyOf: ['jobs:read'], keywords: 'background ingestion queue' },
    ],
  },
  {
    title: 'Product settings',
    items: [
      {
        to: 'models',
        label: 'Models & policy',
        icon: 'cube',
        anyOf: ['models:read'],
        keywords: 'catalog allowlist fallback',
      },
      {
        to: 'credentials',
        label: 'Credentials',
        icon: 'key',
        anyOf: ['credentials:read'],
        keywords: 'byok provider keys',
      },
      {
        to: 'usage',
        label: 'Usage',
        icon: 'chart',
        anyOf: ['usage:read'],
        keywords: 'ledger tokens requests analytics',
      },
      { to: 'quotas', label: 'Quotas', icon: 'gauge', anyOf: ['usage:read'], keywords: 'limits' },
      { to: 'billing', label: 'Billing policy', icon: 'wallet', anyOf: ['usage:read'], keywords: 'payer' },
      { to: 'audit', label: 'Audit log', icon: 'shield', anyOf: ['audit:read'], keywords: 'events trail' },
      { to: 'access', label: 'My access', icon: 'user', anyOf: [], keywords: 'context scopes role' },
    ],
  },
];

export function productHref(productId: string, sub: string): string {
  return `/p/${encodeURIComponent(productId)}${sub === '' ? '' : `/${sub}`}`;
}

// Sections visible to the signed-in user, with product links resolved for the open product.
export function visibleSections(
  scopes: readonly PlatformAction[] | null,
  adminPermissions: readonly AdminPermission[] | null,
  productId: string | null,
  scoped: boolean,
  standalone: boolean,
): NavSection[] {
  return NAV.map((section) => ({
    ...section,
    items: section.items
      .filter((item) =>
        section.platform
          ? adminPermissions !== null &&
            (!item.standalone || standalone) &&
            (item.scoped === undefined || item.scoped === scoped) &&
            (item.adminAllOf ?? []).every((p) => adminPermissions.includes(p)) &&
            ((item.adminAnyOf ?? []).length === 0 || (item.adminAnyOf ?? []).some((p) => adminPermissions.includes(p)))
          : scopes !== null &&
            productId !== null &&
            (item.anyOf.length === 0 || item.anyOf.some((s) => scopes.includes(s))),
      )
      .map((item) =>
        section.platform || productId === null ? item : { ...item, to: productHref(productId, item.to) },
      ),
  })).filter((s) => s.items.length > 0);
}
