import { useState } from 'react';
import { endpoints } from '../api/endpoints';
import { type QuotaLimits, type QuotaStatus, type QuotaWindow } from '../api/types';
import { Page } from '../layout/Shell';
import { dateTime, num, relative, short } from '../lib/format';
import { useLoad } from '../lib/useLoad';
import { useSession } from '../session';
import { DensityBars } from '../ui/charts';
import { Icon } from '../ui/Icon';
import { Callout, Card, Empty, ErrorState, Field, Loading, Meter, Modal, NeedsScope, useToast } from '../ui/primitives';

function ratio(q: QuotaStatus): number {
  const parts = [
    q.maxRequests ? q.requests / q.maxRequests : 0,
    q.maxTokens ? q.tokens / q.maxTokens : 0,
    q.maxConcurrent ? q.concurrent / q.maxConcurrent : 0,
  ];
  return Math.max(...parts);
}

export function Quotas() {
  const { api, can, context } = useSession();
  const quotas = useLoad(async () => (await endpoints.quotas(api)).quotas, [api]);
  const [editing, setEditing] = useState<QuotaWindow | null>(null);
  const myLevel = context.customerTenantId ? 'customer' : 'product';

  if (!can('usage:read')) {
    return (
      <Page title="Quotas">
        <Card>
          <NeedsScope scopes={['usage:read']} />
        </Card>
      </Page>
    );
  }

  return (
    <Page
      title="Quotas"
      subtitle="Platform limits checked before every provider call. Windows are UTC days and months; the product and customer levels both apply."
      actions={
        can('billing:manage') &&
        context.resourceScope === null && (
          <>
            <button type="button" className="btn" onClick={() => setEditing('day')}>
              <Icon name="gauge" size={16} /> Daily quota
            </button>
            <button type="button" className="btn primary" onClick={() => setEditing('month')}>
              <Icon name="gauge" size={16} /> Monthly quota
            </button>
          </>
        )
      }
    >
      <ErrorState error={quotas.error} onRetry={quotas.reload} />
      {quotas.loading ? (
        <Card>
          <Loading />
        </Card>
      ) : (quotas.data ?? []).length === 0 ? (
        <Card>
          <Empty icon="gauge" title="No quotas apply to this context">
            Without quotas, only provider rate limits and model policy constrain usage.
          </Empty>
        </Card>
      ) : (
        <div className="grid g-2">
          {quotas.data!.map((q) => (
            <Card
              key={`${q.level}-${q.window}`}
              title={`${q.level === 'product' ? 'Product' : 'Customer'} · ${q.window === 'day' ? 'daily' : 'monthly'}`}
              hint={`Window ${dateTime(q.windowStart)} – ${dateTime(q.windowEnd)} · resets ${relative(q.windowEnd)}`}
            >
              <div className="kpi-value">{Math.round(ratio(q) * 100)}%</div>
              <DensityBars ratio={ratio(q)} label={`${q.level} ${q.window} quota used`} />
              <div className="stack" style={{ gap: 12, marginTop: 14 }}>
                {(
                  [
                    ['Requests', q.requests, q.maxRequests, num],
                    ['Tokens', q.tokens, q.maxTokens, short],
                    ['Concurrent', q.concurrent, q.maxConcurrent, num],
                  ] as const
                ).map(([label, used, max, fmt]) => (
                  <div key={label}>
                    <div className="row between small" style={{ marginBottom: 4 }}>
                      <span className="text-2">{label}</span>
                      <span>
                        <span className="strong">{fmt(used)}</span> / {max === null ? 'no limit' : fmt(max)}
                      </span>
                    </div>
                    <Meter value={used} max={max} />
                  </div>
                ))}
              </div>
            </Card>
          ))}
        </div>
      )}
      {editing && (
        <QuotaEditor
          window={editing}
          level={myLevel}
          current={quotas.data?.find((q) => q.window === editing && q.level === myLevel)}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            quotas.reload();
          }}
        />
      )}
    </Page>
  );
}

function QuotaEditor({
  window,
  level,
  current,
  onClose,
  onSaved,
}: {
  window: QuotaWindow;
  level: string;
  current: QuotaStatus | undefined;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { api } = useSession();
  const toast = useToast();
  const [values, setValues] = useState({
    maxRequests: current?.maxRequests?.toString() ?? '',
    maxTokens: current?.maxTokens?.toString() ?? '',
    maxConcurrent: current?.maxConcurrent?.toString() ?? '',
  });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(undefined);
  const parse = (v: string) => (v.trim() === '' ? null : Number(v));
  const limits: QuotaLimits = {
    maxRequests: parse(values.maxRequests),
    maxTokens: parse(values.maxTokens),
    maxConcurrent: parse(values.maxConcurrent),
  };
  const invalid = Object.values(limits).some((v) => v !== null && (!Number.isInteger(v) || v < 1));
  const removing = Object.values(limits).every((v) => v === null);

  const save = async () => {
    setPending(true);
    setError(undefined);
    try {
      await endpoints.putQuota(api, window, limits);
      toast(removing ? 'Quota removed' : 'Quota saved');
      onSaved();
    } catch (err: unknown) {
      setError(err);
    } finally {
      setPending(false);
    }
  };

  return (
    <Modal
      title={`${window === 'day' ? 'Daily' : 'Monthly'} quota · ${level} level`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className={`btn ${removing ? 'danger' : 'primary'}`}
            disabled={invalid || pending}
            onClick={() => void save()}
          >
            {pending && <span className="spinner" />}
            {removing ? 'Remove quota' : 'Save quota'}
          </button>
        </>
      }
    >
      <div className="stack">
        <div className="form-grid">
          <Field label="Max requests">
            <input
              className="input"
              type="number"
              min={1}
              value={values.maxRequests}
              onChange={(e) => setValues((v) => ({ ...v, maxRequests: e.target.value }))}
              placeholder="No limit"
            />
          </Field>
          <Field label="Max tokens">
            <input
              className="input"
              type="number"
              min={1}
              value={values.maxTokens}
              onChange={(e) => setValues((v) => ({ ...v, maxTokens: e.target.value }))}
              placeholder="No limit"
            />
          </Field>
          <Field label="Max concurrent" hint="Requests in flight at once, across all instances.">
            <input
              className="input"
              type="number"
              min={1}
              max={10000}
              value={values.maxConcurrent}
              onChange={(e) => setValues((v) => ({ ...v, maxConcurrent: e.target.value }))}
              placeholder="No limit"
            />
          </Field>
        </div>
        <Callout>
          Leave every limit empty to remove this quota. Requests over a limit fail with ai_quota_exceeded (429) and a
          retry hint.
        </Callout>
        {invalid && <Callout tone="warn">Limits are whole numbers of at least 1.</Callout>}
        <ErrorState error={error} />
      </div>
    </Modal>
  );
}
