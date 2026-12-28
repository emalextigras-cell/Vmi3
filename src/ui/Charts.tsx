/**
 * Graphiques SVG sans dépendance, principe Vmi2 repris : aucune
 * interpolation présentée comme mesure. Ruptures sur vrais trous,
 * liaison en pointillés quand seules des valeurs exclues (placeholder,
 * pic) séparent deux mesures valides proches, point visible pour une
 * mesure isolée. Bornes physiques pour l'humidité relative.
 */
import { useMemo, useRef, useState } from 'react';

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

export const TIME_CHART_MAX_SHOWN = 2000;

/**
 * Pas temporel déterministe bornant réellement les points dessinés :
 * ceil, pas floor. Avec floor, 2 001 à 3 999 points restaient tous
 * dessinés (pas 1) malgré la borne annoncée de 2 000.
 */
export function timeChartStep(
  pointCount: number, maxShown = TIME_CHART_MAX_SHOWN,
): number {
  return Math.max(1, Math.ceil(pointCount / maxShown));
}

/**
 * Points temporels réellement dessinés, bornés à maxShown au total.
 * Un marqueur nul par suite de valeurs exclues est gardé pour ne pas
 * transformer une liaison pointillée en trait plein ; si ces marqueurs
 * dépassent à eux seuls la borne, ils sont échantillonnés aussi.
 */
export function deterministicShownTimePoints(
  points: readonly ChartPoint[], maxShown = TIME_CHART_MAX_SHOWN,
): ChartPoint[] {
  if (points.length <= maxShown) return [...points];
  const step = timeChartStep(points.length, maxShown);
  const candidates = points.filter((point, index) => index % step === 0
    || (point.v === null && points[index - 1]?.v !== null));
  if (candidates.length <= maxShown) return candidates;
  return Array.from({ length: maxShown }, (_, index) =>
    candidates[Math.floor(index * candidates.length / maxShown)]!);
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


/** Instant le plus proche d'une abscisse parmi les points valides. */
export function nearestTime(times: readonly number[], target: number): number | null {
  if (times.length === 0) return null;
  let best = times[0]!;
  for (const t of times) if (Math.abs(t - target) < Math.abs(best - target)) best = t;
  return best;
}

export interface XTick { t: number; label: string }

/**
 * Graduations X lisibles : heures pleines (toutes les 3 h) sur <= 48 h,
 * sinon dates. C'est ce qui manquait pour lire une heure précise sur 24 h.
 */
export function xTicks(tMin: number, tMax: number): XTick[] {
  const span = tMax - tMin;
  if (span <= 48 * 3_600_000) {
    const ticks: XTick[] = [];
    const d = new Date(tMin);
    d.setMinutes(0, 0, 0);
    if (d.getTime() < tMin) d.setHours(d.getHours() + 1);
    const stepH = span <= 12 * 3_600_000 ? 2 : 3;
    while (d.getTime() <= tMax) {
      if (d.getHours() % stepH === 0) {
        ticks.push({ t: d.getTime(), label: `${d.getHours()} h` });
      }
      d.setHours(d.getHours() + 1);
    }
    return ticks;
  }
  return [0, 0.5, 1].map((f) => {
    const t = tMin + f * span;
    return { t, label: new Date(t).toLocaleDateString('fr-FR') };
  });
}

export function formatPreciseTime(t: number): string {
  return new Date(t).toLocaleString('fr-FR', {
    day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
  });
}

export function TimeChart({ title, unit, series, yMin, yMax, note }: Props): React.JSX.Element {
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [cursorT, setCursorT] = useState<number | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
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
      const pts = deterministicShownTimePoints(s.points);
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
    const times = [...new Set(all.map((p) => p.t))].sort((a, b) => a - b);
    return { tMin, tMax, lo, hi, paths, summary, x, y, times };
  }, [visible, yMin, yMax, unit]);

  const toggle = (label: string): void => {
    setHidden((prev) => {
      const next = new Set(prev);
      if (next.has(label)) next.delete(label);
      else next.add(label);
      return next;
    });
  };

  const cursor = model !== null && cursorT !== null
    ? nearestTime(model.times, cursorT) : null;
  const cursorValues = cursor === null ? [] : visible.map((s) => {
    const point = s.points.find((p) => p.t === cursor && p.v !== null);
    return { label: s.label, color: s.color, v: point?.v ?? null };
  });
  const onPointer = (e: React.PointerEvent<SVGSVGElement>): void => {
    if (model === null || !svgRef.current) return;
    const rect = svgRef.current.getBoundingClientRect();
    const px = ((e.clientX - rect.left) / rect.width) * W;
    const ratio = (px - PAD.left) / (W - PAD.left - PAD.right);
    setCursorT(model.tMin + Math.min(1, Math.max(0, ratio)) * (model.tMax - model.tMin));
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
          <svg ref={svgRef} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={title} className="chart-svg chart-touch"
            onPointerDown={onPointer} onPointerMove={(e) => { if (e.buttons > 0 || e.pointerType === 'touch') onPointer(e); }}>
            {[0, 0.5, 1].map((f) => {
              const value = model.lo + f * (model.hi - model.lo);
              const yy = PAD.top + (1 - f) * (H - PAD.top - PAD.bottom);
              return (
                <g key={f}>
                  <line x1={PAD.left} x2={W - PAD.right} y1={yy} y2={yy} className="grid-line" />
                  <text x={PAD.left - 4} y={yy + 4} textAnchor="end" className="axis-label">
                    {value.toFixed(Math.abs(value) < 10 ? 1 : 0).replace('.', ',')}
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
            {xTicks(model.tMin, model.tMax).map((tick) => (
              <g key={tick.t}>
                <line x1={model.x(tick.t)} x2={model.x(tick.t)}
                  y1={H - PAD.bottom} y2={H - PAD.bottom + 4} className="grid-line" />
                <text x={model.x(tick.t)} y={H - 6} textAnchor="middle" className="axis-label">
                  {tick.label}
                </text>
              </g>
            ))}
            {cursor !== null && (
              <g>
                <line x1={model.x(cursor)} x2={model.x(cursor)}
                  y1={PAD.top} y2={H - PAD.bottom} className="chart-cursor" />
                {cursorValues.filter((c) => c.v !== null).map((c) => (
                  <circle key={c.label} cx={model.x(cursor)} cy={model.y(c.v!)}
                    r="3.5" fill={c.color} stroke="var(--card)" strokeWidth="1.5" />
                ))}
              </g>
            )}
          </svg>
        )}
      {model !== null && (
        <>
          <p className="chart-readout" aria-live="polite">
            {cursor === null
              ? 'Touche le graphique ou déplace le curseur pour lire une heure précise.'
              : <><strong>{formatPreciseTime(cursor)}</strong>{' — '}
                {cursorValues.map((c) => `${c.label} : ${c.v === null ? '—' : `${c.v.toFixed(Math.abs(c.v) < 10 ? 1 : 0).replace('.', ',')} ${unit}`}`).join(' · ')}</>}
          </p>
          <label className="chart-slider-label">
            Heure précise
            <input type="range" className="chart-slider"
              min={0} max={Math.max(0, model.times.length - 1)} step={1}
              value={cursor === null ? Math.max(0, model.times.length - 1)
                : Math.max(0, model.times.indexOf(cursor))}
              aria-label={`Heure précise — ${title}`}
              onChange={(e) => setCursorT(model.times[Number(e.target.value)] ?? null)} />
          </label>
          <p className="muted small">{model.summary}</p>
        </>
      )}
      {note && <p className="muted small">{note}</p>}
    </figure>
  );
}

export interface ScatterPoint {
  x: number; y: number; label?: string; highlight?: boolean;
  /** Détail lisible du relevé, affiché quand le point est touché. */
  detail?: string;
}

export const SCATTER_MAX_SHOWN = 1500;
/** Rayon, en unités SVG, dans lequel des points affichés sont dits superposés. */
export const SCATTER_NEARBY_RADIUS = 8;

export interface ShownScatterPoint { point: ScatterPoint; index: number; step: number }

/**
 * Sous-échantillonnage déterministe : un point sur k, toujours les
 * mêmes indices. Jamais aléatoire, le nuage ne change pas à chaque
 * ouverture. Les compteurs métier restent calculés par l'appelant
 * sur l'ensemble complet.
 */
export function deterministicShownScatterPoints(
  points: readonly ScatterPoint[], maxShown = SCATTER_MAX_SHOWN,
): ShownScatterPoint[] {
  const step = Math.max(1, Math.ceil(points.length / maxShown));
  return points.flatMap((point, index) => index % step === 0
    ? [{ point, index, step }] : []);
}

export interface ScatterSelection {
  shown: ShownScatterPoint;
  /** Autres points affichés dans le rayon de superposition. */
  nearbyCount: number;
}

export interface ScatterSelectedPoint {
  index: number; x: number; y: number; detail?: string | undefined;
}

/**
 * Une sélection ne survit que si le même relevé est toujours au même
 * indice. Changer de période ou de seuils remplace les points : garder
 * l'ancien indice désignerait un autre relevé, ou aucun.
 */
export function scatterSelectionStillValid(
  selected: ScatterSelectedPoint | null,
  points: readonly ScatterPoint[],
): boolean {
  if (selected === null) return false;
  const point = points[selected.index];
  return point !== undefined && point.x === selected.x && point.y === selected.y
    && point.detail === selected.detail;
}

/** Point affiché le plus proche du toucher, et superposition locale. */
export function selectScatterPoint(
  shown: readonly ShownScatterPoint[], px: number, py: number,
  project: (point: ScatterPoint) => { cx: number; cy: number },
  nearbyRadius = SCATTER_NEARBY_RADIUS,
): ScatterSelection | null {
  if (shown.length === 0) return null;
  let best = shown[0]!;
  let bestDistance = Infinity;
  for (const candidate of shown) {
    const { cx, cy } = project(candidate.point);
    const distance = Math.hypot(cx - px, cy - py);
    if (distance < bestDistance) { best = candidate; bestDistance = distance; }
  }
  const center = project(best.point);
  const nearbyCount = shown.filter((candidate) => {
    if (candidate.index === best.index) return false;
    const { cx, cy } = project(candidate.point);
    return Math.hypot(cx - center.cx, cy - center.cy) <= nearbyRadius;
  }).length;
  return { shown: best, nearbyCount };
}

export function ScatterChart({ title, xLabel, yLabel, points, note, diagonal, vLine, vLines, hLine }: {
  title: string; xLabel: string; yLabel: string;
  points: ScatterPoint[]; note?: string; diagonal?: boolean;
  vLine?: number;
  vLines?: { value: number; secondary?: boolean }[];
  hLine?: number;
}): React.JSX.Element {
  const [selected, setSelected] = useState<ScatterSelectedPoint | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const model = useMemo(() => {
    if (points.length === 0) return null;
    let xMin = Infinity; let xMax = -Infinity; let yMin = Infinity; let yMax = -Infinity;
    for (const p of points) {
      xMin = Math.min(xMin, p.x); xMax = Math.max(xMax, p.x);
      yMin = Math.min(yMin, p.y); yMax = Math.max(yMax, p.y);
    }
    if (diagonal) {
      const lo = Math.min(xMin, yMin); const hi = Math.max(xMax, yMax);
      xMin = lo; yMin = lo; xMax = hi; yMax = hi;
    }
    const xPad = (xMax - xMin || 1) * 0.08; const yPad = (yMax - yMin || 1) * 0.08;
    xMin -= xPad; xMax += xPad; yMin -= yPad; yMax += yPad;
    const x = (v: number): number => PAD.left + ((v - xMin) / (xMax - xMin)) * (W - PAD.left - PAD.right);
    const y = (v: number): number => PAD.top + (1 - (v - yMin) / (yMax - yMin)) * (H - PAD.top - PAD.bottom);
    const shown = deterministicShownScatterPoints(points);
    return { xMin, xMax, yMin, yMax, x, y, shown, step: shown[0]?.step ?? 1 };
  }, [points, diagonal]);
  const fmtAxis = (v: number): string => v.toFixed(Math.abs(v) < 10 ? 1 : 0).replace('.', ',');
  const selectedIndex = scatterSelectionStillValid(selected, points)
    ? selected!.index : null;
  const selection = model !== null && selectedIndex !== null
    ? selectScatterPoint(model.shown,
      model.x(points[selectedIndex]!.x),
      model.y(points[selectedIndex]!.y),
      (point) => ({ cx: model.x(point.x), cy: model.y(point.y) }))
    : null;
  const onPointer = (e: React.PointerEvent<SVGSVGElement>): void => {
    if (model === null || !svgRef.current) return;
    const rect = svgRef.current.getBoundingClientRect();
    const px = ((e.clientX - rect.left) / rect.width) * W;
    const py = ((e.clientY - rect.top) / rect.height) * H;
    const picked = selectScatterPoint(model.shown, px, py,
      (point) => ({ cx: model.x(point.x), cy: model.y(point.y) }));
    setSelected(picked ? {
      index: picked.shown.index, x: picked.shown.point.x,
      y: picked.shown.point.y, detail: picked.shown.point.detail,
    } : null);
  };
  return (
    <figure className="chart">
      <figcaption>{title}</figcaption>
      {model === null ? <p className="muted small">Pas de données sur la période.</p> : (
        <svg ref={svgRef} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={title} className="chart-svg chart-touch" onPointerDown={onPointer}>
          {[0, 0.5, 1].map((f) => {
            const yy = PAD.top + (1 - f) * (H - PAD.top - PAD.bottom);
            const xx = PAD.left + f * (W - PAD.left - PAD.right);
            return (
              <g key={f}>
                <line x1={PAD.left} x2={W - PAD.right} y1={yy} y2={yy} className="grid-line" />
                <text x={PAD.left - 4} y={yy + 4} textAnchor="end" className="axis-label">{fmtAxis(model.yMin + f * (model.yMax - model.yMin))}</text>
                <text x={xx} y={H - 6} textAnchor="middle" className="axis-label">{fmtAxis(model.xMin + f * (model.xMax - model.xMin))}</text>
              </g>
            );
          })}
          {vLine !== undefined && <line x1={model.x(vLine)} y1={PAD.top} x2={model.x(vLine)} y2={H - PAD.bottom} stroke="var(--warn)" strokeDasharray="4 4" />}
          {vLines?.map((line) => (
            <line key={line.value} x1={model.x(line.value)} y1={PAD.top} x2={model.x(line.value)} y2={H - PAD.bottom} stroke="var(--warn)" strokeDasharray={line.secondary ? '2 5' : '4 4'} opacity={line.secondary ? 0.65 : 1} />
          ))}
          {hLine !== undefined && <line x1={PAD.left} y1={model.y(hLine)} x2={W - PAD.right} y2={model.y(hLine)} stroke="var(--warn)" strokeDasharray="4 4" />}
          {diagonal && <>
            <line x1={model.x(model.xMin)} y1={model.y(model.yMin)} x2={model.x(model.xMax)} y2={model.y(model.yMax)} className="grid-line" strokeDasharray="4 4" />
            <line x1={model.x(model.xMin)} y1={model.y(model.yMin + 1)} x2={model.x(model.xMax - 1)} y2={model.y(model.yMax)} stroke="var(--warn)" strokeDasharray="2 4" opacity="0.7" />
            <line x1={model.x(model.xMin + 1)} y1={model.y(model.yMin)} x2={model.x(model.xMax)} y2={model.y(model.yMax - 1)} stroke="var(--warn)" strokeDasharray="2 4" opacity="0.7" />
          </>}
          {model.shown.map(({ point: p, index }) => (
            <circle key={index} cx={model.x(p.x)} cy={model.y(p.y)}
              r={index === selectedIndex ? 4 : 2}
              fill={p.highlight ? "var(--series-3)" : "var(--series-1)"}
              opacity={p.highlight ? 0.85 : 0.45}
              stroke={index === selectedIndex ? 'var(--text)' : 'none'}
              strokeWidth={index === selectedIndex ? 1.5 : 0} />
          ))}
        </svg>
      )}
      {model !== null && (
        <p className="chart-readout" aria-live="polite">
          {selection === null
            ? 'Touche un point pour identifier le relevé.'
            : <><strong>Point touché :</strong>{' '}
              {selection.shown.point.detail
                ?? `${xLabel} ${fmtAxis(selection.shown.point.x)} · ${yLabel} ${fmtAxis(selection.shown.point.y)}`}
              {selection.nearbyCount > 0
                ? ` Plus ${selection.nearbyCount} autre(s) presque au même endroit.`
                : ''}</>}
        </p>
      )}
      <p className="muted small">Horizontal : {xLabel} · Vertical : {yLabel} · {model?.shown.length ?? 0} points affichés sur {points.length} relevé(s), valeurs suspectes exclues.{model !== null && model.step > 1 ? ` Sous-échantillonnage déterministe : un point sur ${model.step}, toujours les mêmes.` : ''} Corrélation descriptive, pas une cause.</p>
      {note && <p className="muted small">{note}</p>}
    </figure>
  );
}
