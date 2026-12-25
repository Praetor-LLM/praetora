import { type FormEvent, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { useSignedInAdmin } from '../../admin-session';
import { ID_PATTERN } from '../../api/types';
import { Page } from '../../layout/Shell';
import { date, num } from '../../lib/format';
import { useLoad } from '../../lib/useLoad';
import { Icon } from '../../ui/Icon';
import { Card, Empty, ErrorState, Field, Loading, Modal, NeedsAdmin, StatusBadge, useToast } from '../../ui/primitives';

export function Products() {
  const { client, run, can } = useSignedInAdmin();
  const list = useLoad(
    async () => (can('tenants:read') ? (await run(() => client.products())).products : null),
    [client],
  );
  const mine = useLoad(async () => (await run(() => client.myProducts())).products, [client]);
  const openable = new Set((mine.data ?? []).map((m) => m.productTenantId));
  const [creating, setCreating] = useState(false);
  const [filter, setFilter] = useState('');
  const navigate = useNavigate();

  if (list.data === null) {
    return (
      <Page title="Products">
        <Card>
          <NeedsAdmin permissions={['tenants:read']} />
        </Card>
      </Page>
    );
  }
  const rows = (list.data ?? []).filter(
    (p) => (p.alias ?? '').includes(filter.trim().toLowerCase()) || p.id.includes(filter.trim().toLowerCase()),
  );

  return (
    <Page
      title="Products"
      subtitle="Each consuming product (in one environment) is a tenant. Its customers, API keys and grants live inside it."
      actions={
        can('tenants:manage') && (
          <button type="button" className="btn primary" onClick={() => setCreating(true)}>
            <Icon name="plus" size={16} /> New product
          </button>
        )
      }
    >
      <Card flush>
        <div className="row" style={{ padding: 14 }}>
          <div className="search" style={{ width: 280 }}>
            <Icon name="search" size={16} />
            <input
              className="input"
              id="product-filter"
              placeholder="Filter by ID"
              aria-label="Filter products by ID"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
          </div>
          <span className="muted small">{num(list.data?.length)} products</span>
        </div>
        <ErrorState error={list.error} onRetry={list.reload} />
        {list.loading && !list.data ? (
          <div style={{ padding: 18 }}>
            <Loading />
          </div>
        ) : rows.length === 0 ? (
          <Empty icon="building" title={filter ? 'No product matches' : 'No products yet'}>
            {!filter && 'Create the first product, then add its customers and issue its API key.'}
          </Empty>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Product</th>
                  <th>Status</th>
                  <th className="num">Customers</th>
                  <th className="num">Active keys</th>
                  <th>Created</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {rows.map((p) => (
                  <tr
                    key={p.alias ?? p.id}
                    className="clickable"
                    onClick={() => void navigate(`/platform/products/${encodeURIComponent(p.id)}`)}
                  >
                    <td className="mono strong">
                      <Link to={`/platform/products/${encodeURIComponent(p.id)}`} onClick={(e) => e.stopPropagation()}>
                        {p.alias ?? p.id}
                      </Link>
                    </td>
                    <td>
                      <StatusBadge status={p.status} />
                    </td>
                    <td className="num">{num(p.customerCount)}</td>
                    <td className="num">{num(p.activeKeyCount)}</td>
                    <td>{date(p.createdAt)}</td>
                    <td className="num">
                      {openable.has(p.id) ? (
                        <Link
                          className="btn sm"
                          to={`/p/${encodeURIComponent(p.id)}`}
                          onClick={(e) => e.stopPropagation()}
                        >
                          Open console
                        </Link>
                      ) : (
                        <Icon name="chevronRight" size={14} />
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      {creating && (
        <CreateProduct
          onClose={() => setCreating(false)}
          onCreated={(id) => {
            setCreating(false);
            void navigate(`/platform/products/${encodeURIComponent(id)}`);
          }}
        />
      )}
    </Page>
  );
}

function CreateProduct({ onClose, onCreated }: { onClose: () => void; onCreated: (id: string) => void }) {
  const { client, run } = useSignedInAdmin();
  const toast = useToast();
  const [id, setId] = useState('');
  const [error, setError] = useState<unknown>(undefined);
  const [pending, setPending] = useState(false);
  const invalid = id !== '' && !ID_PATTERN.test(id);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setPending(true);
    setError(undefined);
    try {
      const created = await run(() => client.createProduct(id));
      toast(`Created ${id}`);
      onCreated(created.id);
    } catch (err: unknown) {
      setError(err);
    } finally {
      setPending(false);
    }
  };
  return (
    <Modal title="New product" onClose={onClose}>
      <form className="stack" onSubmit={(e) => void submit(e)}>
        <Field
          label={client.organizationId ? 'Product alias' : 'Product ID'}
          hint={
            client.organizationId
              ? 'Unique in this organization. The server assigns a permanent ID.'
              : 'Opaque and permanent. Use one product per environment.'
          }
          error={invalid ? 'Letters, digits, ".", "_", ":" or "-", up to 128' : undefined}
        >
          <input className="input mono" id="new-product-id" value={id} onChange={(e) => setId(e.target.value.trim())} />
        </Field>
        <ErrorState error={error} />
        <div className="modal-foot">
          <button type="button" className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={pending || id === '' || invalid}>
            {pending && <span className="spinner" />}
            Create product
          </button>
        </div>
      </form>
    </Modal>
  );
}
