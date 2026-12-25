import { lazy, type ReactNode, Suspense, useEffect, useState } from 'react';
import { HashRouter, Link, Navigate, Outlet, Route, Routes, useParams } from 'react-router';
import { AdminSessionProvider, useAdmin } from './admin-session';
import { AdminClient } from './api/admin';
import { Page, Shell } from './layout/Shell';
import { useLoad } from './lib/useLoad';
import { Access } from './pages/Access';
import { Audit } from './pages/Audit';
import { Billing } from './pages/Billing';
import { Credentials } from './pages/Credentials';
import { Jobs } from './pages/Jobs';
import { Knowledge } from './pages/Knowledge';
import { Models } from './pages/Models';
import { Overview } from './pages/Overview';
import { AdminAudit } from './pages/platform/AdminAudit';
import { Administrators } from './pages/platform/Administrators';
import { Health } from './pages/platform/Health';
import { PlatformOverview } from './pages/platform/PlatformOverview';
import { ProductDetail } from './pages/platform/ProductDetail';
import { Organizations, Team } from './pages/platform/Organizations';
import { Reports } from './pages/platform/Reports';
import { Products } from './pages/platform/Products';
import { Runbooks } from './pages/platform/Runbooks';
import { Security } from './pages/platform/Security';
import { Playground } from './pages/Playground';
import { Prompts } from './pages/Prompts';
import { Quotas } from './pages/Quotas';
import { SignIn } from './pages/SignIn';
import { Usage } from './pages/Usage';
import { type Session, SessionProvider, useSessionState } from './session';
import { ThemeProvider } from './theme';
import { Card, ErrorState, Loading, ToastProvider } from './ui/primitives';

function Checking() {
  return (
    <div className="row" style={{ padding: 40, gap: 10 }} aria-busy="true">
      <span className="spinner" /> Loading…
    </div>
  );
}

// Every console page needs a fully signed-in user (password, second factor, recovery codes
// acknowledged). The API enforces this independently on every request.
function RequireUser() {
  const admin = useAdmin();
  if (admin.status === 'loading') return <Checking />;
  if (admin.info?.stage !== 'active' || admin.recoveryCodes !== null) return <Navigate to="/signin" replace />;
  return <Outlet />;
}

// Opens the product console named in the URL with the user's session, so links and reloads work.
// The platform decides whether the user has access (403 product_access_denied otherwise).
function ProductScope() {
  const { productId = '' } = useParams();
  const { session, openProduct } = useSessionState();
  const { client, can } = useAdmin();
  const ready = session?.productId === productId;
  const [choice, setChoice] = useState<string>();
  const [error, setError] = useState<unknown>();
  // A customer-only grant cannot open product-level context. Discover its targets
  // before opening a deep link. The server still authorizes every selection.
  const lookup = !ready && !can('consoles:read') && !can('consoles:manage');
  const access = useLoad(async () => {
    if (!lookup) return null;
    const { products } = await client.myProducts();
    return products.find((p) => p.productTenantId === productId)?.access.allowedCustomerTenantIds ?? null;
  }, [lookup, client, productId]);
  const customers = lookup ? access.data : null;
  const customerTenantId = customers?.length === 1 ? customers[0] : choice;
  const choose = !!customers?.length && !customerTenantId;
  const waiting = lookup && (access.loading || access.error !== undefined);
  useEffect(() => {
    if (ready || waiting || choose) return;
    let cancelled = false;
    openProduct(productId, customerTenantId ? { customerTenantId } : {}).then(
      () => !cancelled && setError(undefined),
      (err: unknown) => !cancelled && setError(err),
    );
    return () => {
      cancelled = true;
    };
  }, [productId, ready, openProduct, waiting, choose, customerTenantId]);
  if (choose && !waiting) {
    return (
      <Page title={productId} subtitle="Choose a customer to open this product console.">
        <Card>
          <div className="stack">
            {customers.map((id) => (
              <button key={id} type="button" className="btn" onClick={() => setChoice(id)}>
                {id}
              </button>
            ))}
          </div>
        </Card>
      </Page>
    );
  }
  if (!ready && (error !== undefined || access.error !== undefined)) {
    return (
      <Page title={productId} subtitle="Product console">
        <Card>
          <div className="stack">
            <ErrorState error={error ?? access.error} />
            <Link to="/platform" className="btn" style={{ alignSelf: 'flex-start' }}>
              Back to home
            </Link>
          </div>
        </Card>
      </Page>
    );
  }
  if (!ready) {
    return (
      <Page title={productId} subtitle="Opening the product console…">
        <Card>
          <Loading />
        </Card>
      </Page>
    );
  }
  // A verified context change must discard drafts, results and in-flight view state.
  return <Outlet key={JSON.stringify([productId, session.context.customerTenantId, session.context.resourceScope])} />;
}

function Root() {
  const admin = useAdmin();
  if (admin.status === 'loading') return <Checking />;
  return <Navigate to={admin.info?.stage === 'active' ? '/platform' : '/signin'} replace />;
}

// The docs viewer carries the bundled documentation, so it loads as its own chunk.
const Docs = lazy(() => import('./pages/platform/Docs').then((m) => ({ default: m.Docs })));

const PLATFORM: [string, ReactNode][] = [
  ['platform', <PlatformOverview key="o" />],
  ['platform/products', <Products key="p" />],
  ['platform/products/:productId', <ProductDetail key="pd" />],
  ['platform/admins', <Administrators key="a" />],
  ['platform/audit', <AdminAudit key="au" />],
  ['platform/health', <Health key="h" />],
  ['platform/security', <Security key="s" />],
  ['platform/runbooks', <Runbooks key="r" />],
  [
    'docs/*',
    <Suspense key="d" fallback={<Loading />}>
      <Docs />
    </Suspense>,
  ],
];

const PRODUCT: [string, ReactNode][] = [
  ['playground', <Playground key="pg" />],
  ['prompts', <Prompts key="pr" />],
  ['knowledge', <Knowledge key="k" />],
  ['jobs', <Jobs key="j" />],
  ['models', <Models key="m" />],
  ['credentials', <Credentials key="c" />],
  ['usage', <Usage key="u" />],
  ['quotas', <Quotas key="q" />],
  ['billing', <Billing key="b" />],
  ['audit', <Audit key="au" />],
  ['access', <Access key="ac" />],
];

export function AppRoutes() {
  const { client, can, selectOrganization, status } = useAdmin();
  if (status === 'loading') return <Checking />;
  const scoped = !!client.organizationId;
  const embedded = scoped && !selectOrganization;
  return (
    <Routes>
      <Route path="/signin" element={embedded ? <Root /> : <SignIn />} />
      <Route index element={<Root />} />
      <Route element={<RequireUser />}>
        <Route element={<Shell />}>
          {!scoped && can('admins:manage', 'tenants:manage') && (
            <Route path="platform/organizations" element={<Organizations />} />
          )}
          {scoped && can('tenants:manage') && <Route path="platform/team" element={<Team />} />}
          {scoped && <Route path="platform/reports" element={<Reports />} />}
          {PLATFORM.filter(
            ([path]) =>
              !scoped ||
              ['platform', 'platform/products', 'platform/products/:productId', 'docs/*'].includes(path) ||
              (!embedded && path === 'platform/security'),
          ).map(([path, el]) => (
            <Route key={path} path={path} element={el} />
          ))}
          <Route path="p/:productId" element={<ProductScope />}>
            <Route index element={<Overview />} />
            {PRODUCT.map(([path, el]) => (
              <Route key={path} path={path} element={el} />
            ))}
          </Route>
        </Route>
      </Route>
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}

// Hash routing keeps the console a plain static bundle: any static host works without rewrite
// rules, and route paths never reach server logs.
export function App({
  initialSession = null,
  adminClient,
  onSessionExpired,
}: {
  initialSession?: Session | null;
  adminClient?: AdminClient;
  onSessionExpired?: () => void;
}) {
  const [local, setLocal] = useState(() => (!adminClient?.organizationId && adminClient) || new AdminClient());
  const embedded = !!adminClient?.organizationId;
  const client = embedded ? adminClient : local;
  function selectOrganization(id?: string) {
    if (id === client.organizationId) return;
    // No selected authority or product is recovered from history or browser storage.
    client.dispose();
    window.history.replaceState(null, '', '#/platform');
    setLocal(client.withOrganization(id));
  }
  return (
    <ThemeProvider>
      <ToastProvider key={client.organizationId ? 'org:' + client.organizationId : 'account'}>
        <AdminSessionProvider
          client={client}
          {...(!embedded && { selectOrganization })}
          {...(onSessionExpired && { onSessionExpired })}
        >
          <SessionProvider initial={client.organizationId ? null : initialSession}>
            <HashRouter>
              <AppRoutes />
            </HashRouter>
          </SessionProvider>
        </AdminSessionProvider>
      </ToastProvider>
    </ThemeProvider>
  );
}
