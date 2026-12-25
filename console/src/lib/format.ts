// Display helpers. All formatting is local; nothing is sent anywhere.

const nf = new Intl.NumberFormat('en-US');
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });

export function num(value: number | null | undefined): string {
  return value === null || value === undefined ? '—' : nf.format(value);
}

export function short(value: number | null | undefined): string {
  return value === null || value === undefined ? '—' : compact.format(value);
}

export function pct(part: number, total: number, digits = 1): string {
  if (total === 0) return '—';
  return `${((part / total) * 100).toFixed(digits)}%`;
}

export function dateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  return d.toLocaleString('en-GB', {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function date(iso: string | null | undefined): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleDateString('en-GB', { year: 'numeric', month: 'short', day: '2-digit' });
}

export function relative(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return '—';
  const diff = now - Date.parse(iso);
  const abs = Math.abs(diff);
  const units: [number, string][] = [
    [86_400_000, 'd'],
    [3_600_000, 'h'],
    [60_000, 'm'],
  ];
  for (const [ms, unit] of units) {
    if (abs >= ms) return diff >= 0 ? `${Math.floor(abs / ms)}${unit} ago` : `in ${Math.floor(abs / ms)}${unit}`;
  }
  return 'just now';
}

export function duration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '—';
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(2)} s`;
}

export function shortId(id: string | null | undefined): string {
  if (!id) return '—';
  return id.length > 12 ? `${id.slice(0, 8)}…` : id;
}

export function money(cost: { micros: number; currency: string } | null): string {
  if (cost === null) return '—';
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: cost.currency }).format(cost.micros / 1_000_000);
}

export function humanize(code: string | null | undefined): string {
  if (!code) return '—';
  return code.replace(/^ai_/, '').replaceAll('_', ' ');
}

// UTC day boundaries, matching how the ledger buckets quota windows.
export function utcDay(offsetDays: number, now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + offsetDays));
}

export function bytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}
