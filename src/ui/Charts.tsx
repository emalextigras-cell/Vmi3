/**
 * Graphiques SVG sans dépendance, principe Vmi2 repris : aucune
 * interpolation présentée comme mesure. Ruptures sur vrais trous,
 * liaison en pointillés quand seules des valeurs exclues (placeholder,
 * pic) séparent deux mesures valides proches, point visible pour une
 * mesure isolée. Bornes physiques pour l'humidité relative.
 */
import { useMemo, useState } from 'react';

export interface ChartPoint {
  t: number;
  v: number | null;
  /** Valeur présente mais exclue par le contrôle qualité (placeholder/pic). */
  excluded?: boolean;
}

export interface ChartSeries {
  label: string;
  color: string;
  points: ChartPoint[];
}

interface Props {
  title: string;
  unit: string;
  series: ChartSeries[];
  yMin?: number;
  yMax?: number;
  note?: string;
}

const W = 420;
const H = 220;
const PAD = { left: 44, right: 8, top: 10, bottom: 24 };

export interface ChartSegments {
  /** Segments de mesures valides consécutives (trait plein). */
  solid: { t: number; v: number }[][];
  /** Liaisons entre mesures valides séparées par des valeurs exclues. */
  bridges: [{ t: number; v: number }, { t: number; v: number }][];
}

/**
 * Découpe une série en segments. Entre deux mesures valides :
 * - écart > breakMs : vrai trou, rupture, aucune liaison ;
 * - valeurs exclues/absentes entre elles : liaison pointillée (ce n'est
 *   pas une mesure, juste un repère visuel) ;
 * - sinon : trait plein.
 */
export function buildSegments(points: ChartPoint[], breakMs: number): ChartSegments {
  const solid: { t: number; v: number }[][] = [];
  const bridges: ChartSegments['bridges'] = [];
  let current: { t: number; v: number }[] = [];
  let prev: { t: number; v: number } | null = null;
  let gapBetween = false;
  for (const p of points) {
    if (p.v === null) { gapBetween = true; continue; }
    const point = { t: p.t, v: p.v };
    if (prev !== null && point.t - prev.t > breakMs) {
      if (current.length) solid.push(current);
      current = [point];
    } else if (prev !== null && gapBetween) {
      if (current.length) solid.push(current);
      bridges.push([prev, point]);
      current = [point];
    } else {
      current.push(point);
    }
    prev = point;
    gapBetween = false;
  }
  if (current.length) solid.push(current);
  return { solid, bridges };
}

/** Seuil de rupture : max(4 h, 6× intervalle médian positif). */
export function breakThresholdMs(series: ChartSeries[]): number {
  const gaps: number[] = [];
  for (const s of series) {
    for (let i = 1; i < s.points.length; i++) {
      const gap = s.points[i]!.t - s.points[i - 1]!.t;
      if (gap > 0) gaps.push(gap);
    }
  }
  gaps.sort((a, b) => a - b);
  if (gaps.length === 0) return 4 * 3_600_000;
  const medianGap = gaps[Math.floor(gaps.length / 2)]!;
  return Math.max(4 * 3_600_000, 6 * medianGap);
}

export function TimeChart({ title, unit, series, yMin, yMax, note }: Props): React.JSX.Element {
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
    const breakMs = breakThresholdMs(visible);
    const x = (t: number): number => PAD.left
      + ((t - tMin) / Math.max(1, tMax - tMin)) * (W - PAD.left - PAD.right);
    const y = (v: number): number => PAD.top
      + (1 - (v - lo) / (hi - lo)) * (H - PAD.top - PAD.bottom);
    const paths = visible.map((s) => {
      // Sous-échantillonnage par pas au-delà de 2 000 points, en gardant
      // les points exclus/absents qui portent les ruptures.
      const step = Math.max(1, Math.floor(s.points.length / 2000));
      const pts = s.points.filter((p, i) => i % step === 0 || p.v === null);
      const { solid, bridges } = buildSegments(pts, breakMs);
      const d = solid
        .filter((seg) => seg.length > 1)
        .map((seg) => seg.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join(' '))
        .join(' ');
      const bridgeD = bridges
        .map(([a, b]) => `M${x(a.t).toFixed(1)},${y(a.v).toFixed(1)} L${x(b.t).toFixed(1)},${y(b.v).toFixed(1)}`)
        .join(' ');
      const dots = solid
        .filter((seg) => seg.length === 1)
        .map((seg) => ({ cx: x(seg[0]!.t), cy: y(seg[0]!.v) }));
      return { label: s.label, color: s.color, d, bridgeD, dots };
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
              <g key={p.label}>
                {p.bridgeD && (
                  <path d={p.bridgeD} fill="none" stroke={p.color} strokeWidth="1.2"
                    strokeDasharray="3 3" opacity="0.55" />
                )}
                {p.d && <path d={p.d} fill="none" stroke={p.color} strokeWidth="1.6" />}
                {p.dots.map((dot) => (
                  <circle key={`${dot.cx}-${dot.cy}`} cx={dot.cx} cy={dot.cy} r="2.2" fill={p.color} />
                ))}
              </g>
            ))}
            <text x={PAD.left} y={H - 6} className="axis-label">
              {new Date(model.tMin).toLocaleDateString('fr-FR')}
            </text>
            <text x={(PAD.left + W - PAD.right) / 2} y={H - 6} textAnchor="middle" className="axis-label">
              {new Date((model.tMin + model.tMax) / 2).toLocaleDateString('fr-FR')}
            </text>
            <text x={W - PAD.right} y={H - 6} textAnchor="end" className="axis-label">
              {new Date(model.tMax).toLocaleDateString('fr-FR')}
            </text>
          </svg>
        )}
      {model !== null && <p className="muted small">{model.summary}</p>}
      {note && <p className="muted small">{note}</p>}
    </figure>
  );
}
