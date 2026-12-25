import { PLATFORM_ACTIONS } from '../api/types';
import { Page } from '../layout/Shell';
import { SCOPE_DESCRIPTIONS } from '../lib/roles';
import { useSession } from '../session';
import { Icon } from '../ui/Icon';
import { Badge, Callout, Card } from '../ui/primitives';

export function Access() {
  const { context, role } = useSession();
  const granted = new Set(context.scopes);
  return (
    <Page
      title="My access"
      subtitle="What you can do in this product console, as the platform resolved it (GET /v1/context). The server checks every action."
    >
      <div className="stack">
        <div className="grid g-2-1">
          <Card className="hero" title="Where you are working">
            <dl className="kv">
              <dt>Product tenant</dt>
              <dd className="strong">{context.productTenantId}</dd>
              <dt>Customer tenant</dt>
              <dd>{context.customerTenantId ?? 'none (product level)'}</dd>
              <dt>Resource scope</dt>
              <dd>{context.resourceScope ? `${context.resourceScope.type}:${context.resourceScope.id}` : 'none'}</dd>
              <dt>Environment</dt>
              <dd>{context.environment}</dd>
              <dt>Signed in as</dt>
              <dd className="mono">{context.actorId ?? '—'}</dd>
            </dl>
          </Card>
          <Card title="Access level">
            <Badge tone="accent">{role.label}</Badge>
            <p className="text-2">{role.summary}</p>
            <p className="small muted" style={{ margin: 0 }}>
              Your installation role, organization membership and product grants determine your access.
              Customer-specific grants apply only to the selected customer.
            </p>
          </Card>
        </div>
        <Card title="Scopes" hint={`${context.scopes.length} of ${PLATFORM_ACTIONS.length} platform actions granted`}>
          <div className="matrix">
            {PLATFORM_ACTIONS.map((a) => (
              <div key={a} className={`scope-cell ${granted.has(a) ? 'on' : 'off'}`}>
                <Icon name={granted.has(a) ? 'circleCheck' : 'circleX'} />
                <div>
                  <div className="mono strong">{a}</div>
                  <div className="small muted">{SCOPE_DESCRIPTIONS[a]}</div>
                </div>
              </div>
            ))}
          </div>
        </Card>
        <Callout>
          The tenant hierarchy grants nothing by itself. Reaching a parent, child or sibling customer's data, or
          product-wide reports, needs an explicit access grant created on the Products page. Records owned by another
          product always look like they do not exist.
        </Callout>
      </div>
    </Page>
  );
}
