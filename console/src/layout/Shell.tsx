import { type ChangeEvent, createContext, type ReactNode, useContext, useMemo, useState } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router';
import { useAdmin } from '../admin-session';
import { type TenantClaims } from '../api/client';
import { useLoad } from '../lib/useLoad';
import { NAV, productHref, visibleSections } from '../nav';
import { useOptionalSession, useSessionState } from '../session';
import { useTheme } from '../theme';
import { Icon, LogoMark } from '../ui/Icon';
import { Badge, ErrorState, Field, Modal } from '../ui/primitives';

const ShellContext = createContext<{ openNav: () => void; openContext: () => void }>({
  openNav: () => undefined,
  openContext: () => undefined,
});

function useSignedInPermissions() {
  const admin = useAdmin();
  return admin.info?.stage === 'active' ? admin.info.admin.permissions : null;
}

export function Shell() {
  const session = useOptionalSession();
  const admin = useAdmin();
  const permissions = useSignedInPermissions();
  const [collapsed, setCollapsed] = useState(false);
  const [navOpen, setNavOpen] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  const location = useLocation();
  const sections = visibleSections(
    session?.context.scopes ?? null,
    permissions,
    session?.productId ?? null,
    !!admin.client.organizationId,
    !!admin.selectOrganization,
  );
  const ctx = session?.context;
  const contextLabel = ctx
    ? [
        ctx.customerTenantId ?? 'product level',
        ctx.resourceScope && `${ctx.resourceScope.type}:${ctx.resourceScope.id}`,
      ]
        .filter(Boolean)
        .join(' · ')
    : null;

  return (
    <ShellContext.Provider value={{ openNav: () => setNavOpen(true), openContext: () => setContextOpen(true) }}>
      <div className={`app ${collapsed ? 'collapsed' : ''} ${navOpen ? 'nav-open' : ''}`}>
        {navOpen && <div className="scrim" onClick={() => setNavOpen(false)} />}
        <aside
          className="sidebar"
          aria-label="Main navigation"
          onClick={(e) => (e.target as HTMLElement).closest('a') && setNavOpen(false)}
        >
          <div className="brand">
            <LogoMark />
            <span className="brand-name">Praetor LLM</span>
            <button
              type="button"
              className="icon-btn plain collapse desktop-only"
              onClick={() => setCollapsed((c) => !c)}
              aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
              style={collapsed ? { transform: 'rotate(180deg)', marginLeft: 0 } : undefined}
            >
              <Icon name="chevronsLeft" />
            </button>
          </div>

          {permissions !== null && admin.selectOrganization && admin.info?.admin.role === 'member' && (
            <OrganizationSwitcher />
          )}
          {permissions !== null && <ProductSwitcher />}

          {sections.map((section) => (
            <nav key={section.title} aria-label={section.title}>
              <div className="nav-section">
                {section.platform ? section.title : `${section.title} · ${session?.productId ?? ''}`}
              </div>
              {section.items.map((item) => (
                <NavLink
                  key={item.to}
                  to={item.to}
                  end={item.to === '/platform' || (session !== null && item.to === productHref(session.productId, ''))}
                  className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}
                  title={collapsed ? item.label : undefined}
                >
                  <Icon name={item.icon} />
                  <span className="nav-label">{item.label}</span>
                </NavLink>
              ))}
            </nav>
          ))}

          {session && (
            <div className="sidebar-card">
              <LogoMark size={36} />
              <h4>{session.productId}</h4>
              <p>
                Working as <strong>{contextLabel}</strong> with {session.role.label.toLowerCase()} access. The platform
                checks every action against your access.
              </p>
              <button type="button" className="btn sm" style={{ width: '100%' }} onClick={() => setContextOpen(true)}>
                Switch customer <Icon name="arrowRight" size={14} />
              </button>
            </div>
          )}

          {admin.info?.stage === 'active' && (
            <div className="identity">
              <span className="avatar">{admin.info.admin.displayName.slice(0, 1)}</span>
              <div className="identity-text grow">
                <strong>{admin.info.admin.displayName}</strong>
                <Badge tone="accent">{admin.info.admin.role}</Badge>
              </div>
              {admin.selectOrganization && (
                <button
                  type="button"
                  className="icon-btn plain"
                  onClick={() => void admin.signOut().finally(() => admin.selectOrganization?.())}
                  aria-label="Sign out"
                  title="Sign out"
                >
                  <Icon name="logout" />
                </button>
              )}
            </div>
          )}
        </aside>

        <main className="main" key={location.pathname}>
          <Outlet />
        </main>
        {contextOpen && session && <ContextSwitcher onClose={() => setContextOpen(false)} />}
      </div>
    </ShellContext.Provider>
  );
}

function OrganizationSwitcher() {
  const { client, selectOrganization, run } = useAdmin();
  const memberships = useLoad(async () => (await run(() => client.memberships())).memberships, [client]);
  if (!memberships.data?.length && !client.organizationId) return null;
  return (
    <div className="field" style={{ margin: '4px 6px 8px' }}>
      <label htmlFor="org-switcher" className="nav-section">
        Organization
      </label>
      <select
        className="select"
        id="org-switcher"
        value={client.organizationId ?? ''}
        onChange={(e) => selectOrganization?.(e.target.value || undefined)}
      >
        <option value="">Account home</option>
        {memberships.data?.map((m) => (
          <option key={m.organizationId} value={m.organizationId}>
            {m.organizationId} · {m.role}
          </option>
        ))}
      </select>
      <ErrorState error={memberships.error} onRetry={memberships.reload} />
    </div>
  );
}

// Lists the product consoles the user can open and switches between them.
function ProductSwitcher() {
  const { client, run } = useAdmin();
  const session = useOptionalSession();
  const navigate = useNavigate();
  const products = useLoad(async () => (await run(() => client.myProducts())).products, [client]);
  const list = products.data ?? [];
  if (!products.loading && list.length === 0) return null;
  return (
    <div className="field" style={{ margin: '4px 6px 8px' }}>
      <label className="nav-section" style={{ margin: '4px 2px' }} htmlFor="product-switcher">
        Product console
      </label>
      <select
        id="product-switcher"
        className="select"
        value={session?.productId ?? ''}
        onChange={(e) => {
          if (e.target.value) void navigate(productHref(e.target.value, ''));
        }}
      >
        <option value="">Open a product…</option>
        {list.map((p) => (
          <option key={p.productTenantId} value={p.productTenantId}>
            {p.productTenantId}
            {p.status !== 'active' ? ' (suspended)' : ''}
          </option>
        ))}
      </select>
    </div>
  );
}

export function Page({
  title,
  subtitle,
  actions,
  children,
}: {
  title: string;
  subtitle?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const { openNav, openContext } = useContext(ShellContext);
  const { theme, setTheme } = useTheme();
  const session = useOptionalSession();
  // The customer switcher belongs to product console pages only.
  const inProduct = useLocation().pathname.startsWith('/p/');
  return (
    <>
      <header className="topbar">
        <button type="button" className="icon-btn mobile-only" onClick={openNav} aria-label="Open navigation">
          <Icon name="menu" />
        </button>
        <h1>{title}</h1>
        <div className="spacer" />
        <GlobalSearch />
        {session && inProduct && (
          <button type="button" className="btn" onClick={openContext} title="Switch customer">
            <Icon name="filter" size={16} />
            <span className="ellipsis" style={{ maxWidth: 160 }}>
              {session.context.customerTenantId ?? 'All of product'}
            </span>
          </button>
        )}
        <div className="segmented" role="group" aria-label="Theme">
          <button
            type="button"
            aria-pressed={theme === 'light'}
            onClick={() => setTheme('light')}
            aria-label="Light theme"
          >
            <Icon name="sun" size={16} />
          </button>
          <button
            type="button"
            aria-pressed={theme === 'dark'}
            onClick={() => setTheme('dark')}
            aria-label="Dark theme"
          >
            <Icon name="moon" size={16} />
          </button>
        </div>
      </header>
      <div className="row between" style={{ margin: '4px 0 20px', alignItems: 'flex-start' }}>
        {subtitle !== undefined ? (
          <p className="subtitle grow" style={{ margin: 0 }}>
            {subtitle}
          </p>
        ) : (
          <span />
        )}
        {actions !== undefined && <div className="row">{actions}</div>}
      </div>
      {children}
    </>
  );
}

function GlobalSearch() {
  const admin = useAdmin();
  const session = useOptionalSession();
  const permissions = useSignedInPermissions();
  const navigate = useNavigate();
  const [q, setQ] = useState('');
  const [focus, setFocus] = useState(0);
  const items = useMemo(() => {
    const needle = q.trim().toLowerCase();
    if (needle === '') return [];
    const visible = visibleSections(
      session?.context.scopes ?? null,
      permissions,
      session?.productId ?? null,
      !!admin.client.organizationId,
      !!admin.selectOrganization,
    );
    const titles = new Map(NAV.map((s) => [s.title, s.title]));
    return visible
      .flatMap((s) => s.items.map((i) => ({ ...i, section: titles.get(s.title) ?? s.title })))
      .filter((i) => `${i.label} ${i.keywords ?? ''} ${i.section}`.toLowerCase().includes(needle))
      .slice(0, 6);
  }, [q, session, permissions, admin.client.organizationId, admin.selectOrganization]);
  const go = (to: string) => {
    setQ('');
    void navigate(to);
  };
  return (
    <div className="search desktop-only">
      <Icon name="search" size={16} />
      <input
        className="input"
        placeholder="Search the console…"
        aria-label="Search the console"
        value={q}
        onChange={(e) => {
          setQ(e.target.value);
          setFocus(0);
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') setFocus((f) => Math.min(f + 1, items.length - 1));
          if (e.key === 'ArrowUp') setFocus((f) => Math.max(f - 1, 0));
          if (e.key === 'Enter' && items[focus]) go(items[focus].to);
          if (e.key === 'Escape') setQ('');
        }}
      />
      {items.length > 0 && (
        <div className="search-results" role="listbox">
          {items.map((i, idx) => (
            <a
              key={i.to}
              href={`#${i.to}`}
              role="option"
              aria-selected={idx === focus}
              className={idx === focus ? 'focused' : ''}
              onMouseDown={(e) => {
                e.preventDefault();
                go(i.to);
              }}
            >
              <span className="strong">{i.label}</span> <span className="muted small">· {i.section}</span>
            </a>
          ))}
        </div>
      )}
    </div>
  );
}

// Customer and resource scope inside the open product. The platform validates both against the
// user's access; the actor is always the signed-in user.
function ContextSwitcher({ onClose }: { onClose: () => void }) {
  const { session, switchContext } = useSessionState();
  const ctx = session!.context;
  const [claims, setClaims] = useState<Required<{ [K in keyof Omit<TenantClaims, 'actorId'>]: string }>>({
    customerTenantId: ctx.customerTenantId ?? '',
    resourceType: ctx.resourceScope?.type ?? '',
    resourceId: ctx.resourceScope?.id ?? '',
  });
  const [error, setError] = useState<unknown>(undefined);
  const [pending, setPending] = useState(false);
  const set = (k: keyof typeof claims) => (e: ChangeEvent<HTMLInputElement>) =>
    setClaims((c) => ({ ...c, [k]: e.target.value.trim() }));
  const submit = async () => {
    setPending(true);
    setError(undefined);
    try {
      await switchContext(claims);
      onClose();
    } catch (err: unknown) {
      setError(err);
    } finally {
      setPending(false);
    }
  };
  return (
    <Modal
      title="Switch customer"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn primary" disabled={pending} onClick={() => void submit()}>
            {pending && <span className="spinner" />}
            Verify and switch
          </button>
        </>
      }
    >
      <div className="stack" style={{ gap: 14 }}>
        <p className="text-2" style={{ margin: 0 }}>
          You are in <span className="mono">{session!.productId}</span>. Choose a customer to work with its data, or
          leave it empty if you have product-level access. The platform checks your access before anything is shown.
        </p>
        <Field label="Customer tenant" hint="Leave empty only if you have product-level access.">
          <input
            className="input"
            id="ctx-customer"
            value={claims.customerTenantId}
            onChange={set('customerTenantId')}
            placeholder="e.g. acme"
          />
        </Field>
        <div className="form-grid">
          <Field label="Resource type" hint="Optional, with a resource ID.">
            <input
              className="input"
              id="ctx-rtype"
              value={claims.resourceType}
              onChange={set('resourceType')}
              placeholder="e.g. collection"
            />
          </Field>
          <Field label="Resource ID">
            <input
              className="input"
              id="ctx-rid"
              value={claims.resourceId}
              onChange={set('resourceId')}
              placeholder="e.g. c-42"
            />
          </Field>
        </div>
        <ErrorState error={error} />
      </div>
    </Modal>
  );
}
