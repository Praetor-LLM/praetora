import { useAdmin } from '../admin-session';
import { useState } from 'react';
import { endpoints } from '../api/endpoints';
import { type BillingPolicy, type Payer, PAYERS } from '../api/types';
import { Page } from '../layout/Shell';
import { humanize } from '../lib/format';
import { useLoad } from '../lib/useLoad';
import { useSession } from '../session';
import { Callout, Card, ErrorState, Field, Loading, NeedsScope, useToast } from '../ui/primitives';

const PAYER_HELP: Record<Payer, string> = {
  provider_direct: 'The credential owner pays the provider directly (typical for BYOK).',
  product_tenant: 'Usage is charged to the product.',
  customer_tenant: 'Usage is charged to the customer tenant.',
  platform: 'The platform operator absorbs the cost.',
};

export function Billing() {
  const { api, can, context } = useSession();
  const admin = useAdmin();
  const toast = useToast();
  const view = useLoad(async () => endpoints.billingPolicy(api), [api]);
  const [draft, setDraft] = useState<{ byok: Payer | 'inherit'; managed: Payer | 'inherit' } | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(undefined);

  if (!can('usage:read')) {
    return (
      <Page title="Billing policy">
        <Card>
          <NeedsScope scopes={['usage:read']} />
        </Card>
      </Page>
    );
  }

  const v = view.data;
  const current = draft ?? {
    byok: v?.policy?.byokPayer ?? 'inherit',
    managed: v?.policy?.platformManagedPayer ?? 'inherit',
  };
  const manage = admin.can('consoles:manage') && can('billing:manage') && context.resourceScope === null;

  const save = async () => {
    const body: BillingPolicy = {
      byokPayer: current.byok === 'inherit' ? null : current.byok,
      platformManagedPayer: current.managed === 'inherit' ? null : current.managed,
    };
    setPending(true);
    setError(undefined);
    try {
      await endpoints.putBillingPolicy(api, body);
      toast('Billing policy saved');
      setDraft(null);
      view.reload();
    } catch (err: unknown) {
      setError(err);
    } finally {
      setPending(false);
    }
  };

  const select = (key: 'byok' | 'managed', label: string, fallback: Payer | undefined) => (
    <Field
      label={label}
      hint={
        current[key] === 'inherit'
          ? `Inherits ${v?.level === 'customer' ? 'the product policy, else ' : ''}the default: ${humanize(fallback)}`
          : PAYER_HELP[current[key]]
      }
    >
      <select
        className="select"
        disabled={!manage}
        value={current[key]}
        onChange={(e) => setDraft({ ...current, [key]: e.target.value as Payer | 'inherit' })}
      >
        <option value="inherit">Inherit</option>
        {PAYERS.map((p) => (
          <option key={p} value={p}>
            {humanize(p)}
          </option>
        ))}
      </select>
    </Field>
  );

  return (
    <Page
      title="Billing policy"
      subtitle="Who pays for usage is separate from who owns the credential (ADR 0006). Each ledger entry records the payer at request time."
    >
      <ErrorState error={view.error} onRetry={view.reload} />
      {view.loading || !v ? (
        <Card>
          <Loading />
        </Card>
      ) : (
        <div className="grid g-2-1">
          <Card
            title={`${v.level === 'product' ? 'Product' : 'Customer'} billing policy`}
            hint={v.policy ? 'Set at this level' : 'Not set: inherits'}
          >
            <div className="stack">
              <div className="form-grid">
                {select('byok', 'BYOK credentials (customer_byok)', v.defaults.customer_byok)}
                {select('managed', 'Platform-managed credentials', v.defaults.platform_managed)}
              </div>
              <ErrorState error={error} />
              {manage ? (
                <div className="row">
                  <button
                    type="button"
                    className="btn primary"
                    disabled={pending || draft === null}
                    onClick={() => void save()}
                  >
                    {pending && <span className="spinner" />}
                    Save policy
                  </button>
                  {draft && (
                    <button type="button" className="btn ghost" onClick={() => setDraft(null)}>
                      Discard
                    </button>
                  )}
                </div>
              ) : (
                <Callout>Only installation console managers can change who pays.</Callout>
              )}
            </div>
          </Card>
          <Card title="How payers resolve">
            <ol className="text-2" style={{ margin: 0, paddingLeft: 18, lineHeight: 1.8 }}>
              <li>The customer policy, if the request has a customer and it sets the field.</li>
              <li>Otherwise the product policy.</li>
              <li>
                Otherwise the platform default: BYOK → <strong>{humanize(v.defaults.customer_byok)}</strong>,
                platform-managed → <strong>{humanize(v.defaults.platform_managed)}</strong>.
              </li>
            </ol>
            <div className="divider" style={{ margin: '14px 0' }} />
            <dl className="kv small">
              {PAYERS.map((p) => (
                <div key={p} style={{ display: 'contents' }}>
                  <dt className="mono">{p}</dt>
                  <dd>{PAYER_HELP[p]}</dd>
                </div>
              ))}
            </dl>
          </Card>
        </div>
      )}
    </Page>
  );
}
