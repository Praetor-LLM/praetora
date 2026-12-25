import { createContext, type ReactNode, useCallback, useContext, useMemo, useRef, useState } from 'react';
import { useAdmin } from './admin-session';
import { type Api, ApiError, invalidClaims, type TenantClaims } from './api/client';
import { ConsoleApi } from './api/console-api';
import { endpoints } from './api/endpoints';
import { type ContextResponse, type PlatformAction } from './api/types';
import { can, deriveRole, type RoleInfo } from './lib/roles';

// The open product console (ADR 0021). A signed-in user opens a product they have access to; the
// console then calls that product's tenant routes with the user's session. The platform resolves
// the trusted context (product, customer, scopes) and returns it from GET /v1/context.

export interface Session {
  readonly api: Api;
  readonly productId: string;
  readonly context: ContextResponse;
  readonly role: RoleInfo;
}

interface SessionState {
  readonly session: Session | null;
  readonly openProduct: (productId: string, claims?: TenantClaims) => Promise<void>;
  readonly switchContext: (claims: TenantClaims) => Promise<void>;
  readonly closeProduct: () => void;
}

const SessionContext = createContext<SessionState | null>(null);

async function open(api: Api, productId: string): Promise<Session> {
  const bad = invalidClaims(api.claims);
  if (bad.length > 0) throw new ApiError(0, 'validation_failed', `Invalid tenant claim: ${bad.join(', ')}`);
  const context = await endpoints.context(api);
  return { api, productId, context, role: deriveRole(context) };
}

export function SessionProvider({ children, initial = null }: { children: ReactNode; initial?: Session | null }) {
  const { info } = useAdmin();
  // Discard the previous account's product, claims and pending requests on sign-out.
  return (
    <ProductSession key={info?.session.id} initial={initial}>
      {children}
    </ProductSession>
  );
}

function ProductSession({ children, initial }: { children: ReactNode; initial: Session | null }) {
  const { client } = useAdmin();
  const [session, setSession] = useState<Session | null>(initial);

  const generation = useRef(0);
  const openProduct = useCallback(
    async (productId: string, claims: TenantClaims = {}) => {
      const current = ++generation.current;
      const next = await open(new ConsoleApi(client, productId, claims), productId);
      if (current === generation.current) setSession(next);
    },
    [client],
  );

  const switchContext = useCallback(
    async (claims: TenantClaims) => {
      if (session === null) return;
      const current = ++generation.current;
      const next = await open(session.api.withClaims(claims), session.productId);
      if (current === generation.current) setSession(next);
    },
    [session],
  );

  const closeProduct = useCallback(() => {
    generation.current++;
    setSession(null);
  }, []);

  const value = useMemo(
    () => ({ session, openProduct, switchContext, closeProduct }),
    [session, openProduct, switchContext, closeProduct],
  );
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSessionState(): SessionState {
  const s = useContext(SessionContext);
  if (s === null) throw new Error('SessionProvider missing');
  return s;
}

// For pages rendered inside an open product console.
export function useSession(): Session & { can: (...scopes: PlatformAction[]) => boolean } {
  const { session } = useSessionState();
  if (session === null) throw new Error('No product console open');
  return { ...session, can: (...scopes: PlatformAction[]) => can(session.context.scopes, ...scopes) };
}

export function useOptionalSession(): Session | null {
  return useSessionState().session;
}

// Builds links inside the open product console.
export function useProductPath(): (sub?: string) => string {
  const { session } = useSessionState();
  return (sub = '') =>
    `/p/${encodeURIComponent(session?.productId ?? '')}${sub === '' ? '' : `/${sub.replace(/^\//, '')}`}`;
}
