import { useId, useState } from 'react';

// Dependency-free SVG charts in the console's visual language: dotted rails, a lime highlight and
// a soft glow. Every chart has an accessible label; values are also available in tables nearby.

function scale(values: readonly number[], height: number, pad = 6): (v: number) => number {
  const max = Math.max(1, ...values);
  return (v) => height - pad - (v / max) * (height - pad * 2);
}

function maxIndex(values: readonly number[]): number {
  let best = 0;
  values.forEach((v, i) => {
    if (v > (values[best] ?? 0)) best = i;
  });
  return best;
}

// Line with a gradient wash below and a glowing highlighted point (hero chart).
export function AreaChart({
  values,
  labels,
  label,
  height = 220,
  format = (v: number) => String(v),
}: {
  values: readonly number[];
  labels: readonly string[];
  label: string;
  height?: number;
  format?: (v: number) => string;
}) {
  const id = useId();
  const [hover, setHover] = useState<number | null>(null);
  const width = 720;
  const top = 18;
  const bottom = 26;
  const plotH = height - top - bottom;
  const y = scale(values, plotH, 4);
  const step = values.length > 1 ? width / (values.length - 1) : width;
  const pts = values.map((v, i) => [i * step, top + y(v)] as const);
  const line = pts.map(([px, py], i) => `${i === 0 ? 'M' : 'L'}${px.toFixed(1)},${py.toFixed(1)}`).join(' ');
  const area = `${line} L${width},${top + plotH} L0,${top + plotH} Z`;
  const active = hover ?? maxIndex(values);
  const [ax, ay] = pts[active] ?? [0, 0];
  const labelEvery = Math.max(1, Math.ceil(labels.length / 7));
  return (
    <svg className="chart" viewBox={`-8 0 ${width + 16} ${height}`} role="img" aria-label={label}>
      <defs>
        <linearGradient id={`${id}-fill`} x1="0" x2="0" y1="0" y2="1">
          <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.28" />
          <stop offset="100%" stopColor="var(--accent)" stopOpacity="0" />
        </linearGradient>
        <linearGradient id={`${id}-col`} x1="0" x2="0" y1="0" y2="1">
          <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.5" />
          <stop offset="100%" stopColor="var(--accent)" stopOpacity="0" />
        </linearGradient>
        <filter id={`${id}-glow`} x="-50%" y="-50%" width="200%" height="200%">
          <feGaussianBlur stdDeviation="4" />
        </filter>
      </defs>
      {pts.map(([px], i) => (
        <line key={i} x1={px} x2={px} y1={top} y2={top + plotH} stroke="var(--chart-rail)" strokeDasharray="2 5" />
      ))}
      {values.length > 0 && (
        <>
          <path d={area} fill={`url(#${id}-fill)`} />
          <rect x={ax - 9} y={ay} width={18} height={top + plotH - ay} rx={9} fill={`url(#${id}-col)`} />
          <path d={line} fill="none" stroke="var(--accent)" strokeWidth={1.6} strokeLinejoin="round" />
          <circle cx={ax} cy={ay} r={9} fill="var(--accent)" opacity={0.45} filter={`url(#${id}-glow)`} />
          <circle cx={ax} cy={ay} r={5} fill="var(--accent)" stroke="var(--surface)" strokeWidth={2} />
          <g transform={`translate(${Math.min(Math.max(ax, 40), width - 40)}, ${Math.max(ay - 16, 10)})`}>
            <rect x={-36} y={-14} width={72} height={20} rx={10} fill="var(--surface-3)" />
            <text textAnchor="middle" y={0} style={{ fill: 'var(--text)', fontWeight: 600 }}>
              {format(values[active] ?? 0)}
            </text>
          </g>
        </>
      )}
      {labels.map((l, i) =>
        i % labelEvery === 0 || i === labels.length - 1 ? (
          <text key={i} x={i * step} y={height - 6} textAnchor="middle">
            {l}
          </text>
        ) : null,
      )}
      {pts.map(([px], i) => (
        <rect
          key={`h${i}`}
          x={px - step / 2}
          y={0}
          width={step}
          height={height}
          fill="transparent"
          onMouseEnter={() => setHover(i)}
          onMouseLeave={() => setHover(null)}
        >
          <title>{`${labels[i] ?? ''}: ${format(values[i] ?? 0)}`}</title>
        </rect>
      ))}
    </svg>
  );
}

// Dotted sparkline with a highlighted peak (KPI tiles).
export function DotLine({ values, label }: { values: readonly number[]; label: string }) {
  const width = 240;
  const height = 64;
  const y = scale(values, height, 8);
  const step = values.length > 1 ? width / (values.length - 1) : width;
  const peak = maxIndex(values);
  const d = values.map((v, i) => `${i === 0 ? 'M' : 'L'}${(i * step).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  return (
    <svg className="chart" viewBox={`-4 0 ${width + 8} ${height}`} role="img" aria-label={label}>
      <path d={d} fill="none" stroke="var(--accent)" strokeWidth={2} strokeDasharray="0.1 5" strokeLinecap="round" />
      {values.length > 0 && <circle cx={peak * step} cy={y(values[peak] ?? 0)} r={4.5} fill="var(--accent)" />}
    </svg>
  );
}

// Dotted columns, each capped with a dot; the latest column is solid (KPI tiles).
export function DotColumns({ values, label }: { values: readonly number[]; label: string }) {
  const width = 240;
  const height = 64;
  const y = scale(values, height, 6);
  const step = width / Math.max(1, values.length);
  const last = values.length - 1;
  return (
    <svg className="chart" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={label}>
      {values.map((v, i) => {
        const x = i * step + step / 2;
        const top = y(v);
        const hl = i === last;
        return (
          <g key={i}>
            <line
              x1={x}
              x2={x}
              y1={top}
              y2={height}
              stroke={hl ? 'var(--text)' : 'var(--chart-dim)'}
              strokeWidth={hl ? 1.6 : 1.2}
              strokeDasharray={hl ? undefined : '2 3'}
            />
            <circle cx={x} cy={top} r={hl ? 4 : 2.2} fill={hl ? 'var(--text)' : 'var(--chart-dim)'} />
          </g>
        );
      })}
    </svg>
  );
}

// Dense thin bars with dimmed rails (KPI tiles).
export function StripeBars({ values, label }: { values: readonly number[]; label: string }) {
  const width = 240;
  const height = 64;
  const y = scale(values, height, 2);
  const step = width / Math.max(1, values.length);
  const bar = Math.max(2, step * 0.42);
  return (
    <svg className="chart" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={label}>
      {values.map((v, i) => {
        const x = i * step + (step - bar) / 2;
        return (
          <g key={i}>
            <rect x={x} y={4} width={bar} height={height - 4} rx={bar / 2} fill="var(--chart-rail)" />
            <rect x={x} y={y(v)} width={bar} height={height - y(v)} rx={bar / 2} fill="var(--accent)" opacity={0.85} />
          </g>
        );
      })}
    </svg>
  );
}

// Semicircle gauge: lime arc for the used share, dotted remainder.
export function Gauge({ value, max, label }: { value: number; max: number; label: string }) {
  const ratio = max > 0 ? Math.min(1, value / max) : 0;
  const r = 70;
  const cx = 90;
  const cy = 84;
  const point = (t: number) => [cx - r * Math.cos(Math.PI * t), cy - r * Math.sin(Math.PI * t)] as const;
  const [ex, ey] = point(ratio);
  const [sx, sy] = point(0);
  const [fx, fy] = point(1);
  return (
    <svg
      className="chart"
      viewBox="0 0 180 96"
      role="img"
      aria-label={`${label}: ${Math.round(ratio * 100)}%`}
      style={{ maxWidth: 240, margin: '0 auto' }}
    >
      <path
        d={`M${sx},${sy} A${r},${r} 0 0 1 ${fx},${fy}`}
        fill="none"
        stroke="var(--chart-dim)"
        strokeWidth={2}
        strokeDasharray="0.1 6"
        strokeLinecap="round"
      />
      {ratio > 0 && (
        <path
          d={`M${sx},${sy} A${r},${r} 0 0 1 ${ex.toFixed(2)},${ey.toFixed(2)}`}
          fill="none"
          stroke="var(--accent)"
          strokeWidth={2.4}
          strokeLinecap="round"
        />
      )}
      <circle cx={sx} cy={sy} r={3.5} fill="var(--text)" />
      <circle cx={ex} cy={ey} r={5} fill="var(--text)" stroke="var(--surface)" strokeWidth={2} />
      <text x={cx} y={cy - 8} textAnchor="middle" style={{ fill: 'var(--text)', fontSize: 20, fontWeight: 600 }}>
        {Math.round(ratio * 100)}%
      </text>
    </svg>
  );
}

// Rounded vertical pills with a dot under each; the highlighted pill is bright.
export function PillBars({
  values,
  labels,
  label,
  highlight,
}: {
  values: readonly number[];
  labels: readonly string[];
  label: string;
  highlight?: number;
}) {
  const width = 360;
  const height = 150;
  const plot = 112;
  const max = Math.max(1, ...values);
  const step = width / Math.max(1, values.length);
  const hl = highlight ?? maxIndex(values);
  return (
    <svg className="chart" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={label}>
      {values.map((v, i) => {
        const x = i * step + step / 2;
        const h = Math.max(10, (v / max) * plot);
        const on = i === hl;
        return (
          <g key={i}>
            <title>{`${labels[i] ?? ''}: ${v}`}</title>
            <rect
              x={x - 5}
              y={plot - h + 4}
              width={10}
              height={h}
              rx={5}
              fill={on ? 'var(--text)' : 'var(--chart-dim)'}
              opacity={on ? 1 : 0.9}
            />
            <circle cx={x} cy={plot + 14} r={2.4} fill={on ? 'var(--accent)' : 'var(--chart-dim)'} />
            <text x={x} y={height - 4} textAnchor="middle">
              {labels[i]}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

// Many thin lines; a lime band shows the used share (quota windows).
export function DensityBars({ ratio, label }: { ratio: number; label: string }) {
  const width = 360;
  const height = 92;
  const n = 72;
  const step = width / n;
  const used = Math.round(Math.min(1, Math.max(0, ratio)) * n);
  return (
    <svg
      className="chart"
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label={`${label}: ${Math.round(ratio * 100)}%`}
    >
      <line x1={0} x2={width} y1={22} y2={22} stroke="var(--chart-rail)" strokeDasharray="3 4" />
      {Array.from({ length: n }, (_, i) => {
        const on = i < used;
        const edge = on && i >= used - 6;
        const h = edge ? 70 : on ? 50 : 34;
        return (
          <line
            key={i}
            x1={i * step + step / 2}
            x2={i * step + step / 2}
            y1={height - h}
            y2={height}
            stroke={on ? 'var(--accent)' : 'var(--chart-dim)'}
            strokeOpacity={on ? (edge ? 1 : 0.55) : 0.6}
            strokeWidth={1.4}
          />
        );
      })}
    </svg>
  );
}

// Horizontal bars for grouped breakdowns.
export function HBars({
  rows,
  label,
  format = (v: number) => String(v),
}: {
  rows: readonly { key: string; value: number }[];
  label: string;
  format?: (v: number) => string;
}) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    <div className="stack" style={{ gap: 10 }} role="img" aria-label={label}>
      {rows.map((r) => (
        <div key={r.key}>
          <div className="row between small" style={{ marginBottom: 4 }}>
            <span className="ellipsis text-2" style={{ maxWidth: '70%' }}>
              {r.key}
            </span>
            <span className="strong">{format(r.value)}</span>
          </div>
          <div className="meter">
            <span style={{ width: `${(r.value / max) * 100}%` }} />
          </div>
        </div>
      ))}
    </div>
  );
}
