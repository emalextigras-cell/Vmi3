/**
 * Graphiques SVG sans dépendance, principe Vmi2 repris : aucune
 * interpolation, ruptures sur trous/valeurs absentes, bornes physiques
 * pour l'humidité relative. Rendu réécrit en React.
 */
import { useMemo, useState } from 'react';

export interface ChartSeries {
  label: string;
  color: string;
  points: { t: number; v: number | null }[];
}

interface Props {
  title: string;
  unit: string;
  series: ChartSeries[];
  yMin?: number;
  yMax?: number;
}

const W = 420;
const H = 220;
const PAD = { left: 44, right: 8, top: 10, bottom: 24 };

export function TimeChart({ title, unit, series, yMin, yMax }: Props): React.JSX.Element {
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const visible = useMemo(() => series.filter((s) => !hidden.has(s.label)), [series, hidden]);
  const model = useMemo(() => {
    const all = visible.flatMap((s) => s.points.filter((p) => p.v !== null));
    if (all.length === 0) return null;
    let tMin = Infinity; let tMax = -Infinity; let vMin = Infinity; let vMax = -Infinity;
    for (const p of all) {
      if (p.t < tMin) tMin = p.t;
      if (p.t > tMax) tMax = p.t;
      if (p.v! < vMin) vMin = p.v!;
      if (p.v! > vMax) vMax = p.v!;
    }
    let lo = yMin ?? vMin;
    let hi = yMax ?? vMax;
    if (lo === hi) { lo -= 1; hi += 1; }
    if (yMin === undefined) lo -= (hi - lo) * 0.08;
    if (yMax === undefined) hi += (hi - lo) * 0.08;
    // Rupture si trou > max(4 h, 6× intervalle médian de toute la série).
    const gaps: number[] = [];
    for (const s of visible) {
      for (let i = 1; i < s.points.length; i++) gaps.push(s.points[i]!.t - s.points[i - 1]!.t);
    }
    gaps.sort((a, b) => a - b);
    const medianGap = gaps.length ? gaps[Math.floor(gaps.length / 2)]! : 3_600_000;
    const breakMs = Math.max(4 * 3_600_000, 6 * medianGap);
    const x = (t: number): number => PAD.left
      + ((t - tMin) / Math.max(1, tMax - tMin)) * (W - PAD.left - PAD.right);
    const y = (v: number): number => PAD.top
      + (1 - (v - lo) / (hi - lo)) * (H - PAD.top - PAD.bottom);
    const paths = visible.map((s) => {
      // Sous-échantillonnage par pas au-delà de 2 000 points.
      const step = Math.max(1, Math.floor(s.points.length / 2000));
      const pts = s.points.filter((_, i) => i % step === 0);
      let d = '';
      let pen = false;
      let prevT = 0;
      for (const p of pts) {
        if (p.v === null || p.t - prevT > breakMs) { pen = false; }
        if (p.v !== null) {
          d += `${pen ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)} `;
          pen = true;
        }
        prevT = p.t;
      }
      return { label: s.label, color: s.color, d };
    });
    const summary = visible.map((s) => {
      const values = s.points.filter((p) => p.v !== null);
      if (values.length === 0) return `${s.label} : aucune donnée`;
      let min = Infinity; let max = -Infinity;
      for (const p of values) { if (p.v! < min) min = p.v!; if (p.v! > max) max = p.v!; }
      const last = values[values.length - 1]!.v!;
      const fmtV = (v: number): string => v.toFixed(Math.abs(v) < 10 ? 1 : 0).replace('.', ',');
      return `${s.label} : de ${fmtV(min)} à ${fmtV(max)} ${unit}, dernier ${fmtV(last)} ${unit}`;
    }).join(' · ');
    return { tMin, tMax, lo, hi, paths, summary };
  }, [visible, yMin, yMax, unit]);

  const toggle = (label: string): void => {
    setHidden((prev) => {
      const next = new Set(prev);
      if (next.has(label)) next.delete(label);
      else next.add(label);
      return next;
    });
  };

  return (
    <figure className="chart">
      <figcaption>{title} <span className="muted">({unit})</span></figcaption>
      <div className="chart-legend">
        {series.map((s) => (
          <button key={s.label} type="button" className="chip"
            aria-pressed={!hidden.has(s.label)} onClick={() => toggle(s.label)}>
            <span className="swatch" style={{ background: s.color }} /> {s.label}
          </button>
        ))}
      </div>
      {model === null
        ? <p className="muted small">Pas de données sur la période.</p>
        : (
          <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={title} className="chart-svg">
            {[0, 0.5, 1].map((f) => {
              const value = model.lo + f * (model.hi - model.lo);
              const yy = PAD.top + (1 - f) * (H - PAD.top - PAD.bottom);
              return (
                <g key={f}>
                  <line x1={PAD.left} x2={W - PAD.right} y1={yy} y2={yy} className="grid-line" />
                  <text x={PAD.left - 4} y={yy + 4} textAnchor="end" className="axis-label">
                    {value.toFixed(Math.abs(value) < 10 ? 1 : 0)}
                  </text>
                </g>
              );
            })}
            {model.paths.map((p) => (
              <path key={p.label} d={p.d} fill="none" stroke={p.color} strokeWidth="1.6" />
            ))}
            <text x={PAD.left} y={H - 6} className="axis-label">
              {new Date(model.tMin).toLocaleDateString('fr-FR')}
            </text>
            <text x={W - PAD.right} y={H - 6} textAnchor="end" className="axis-label">
              {new Date(model.tMax).toLocaleDateString('fr-FR')}
            </text>
          </svg>
        )}
      {model !== null && <p className="muted small">{model.summary}</p>}
    </figure>
  );
}
