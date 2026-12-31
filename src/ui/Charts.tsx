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
  /**
   * Posés par l'échantillonnage temporel sur chaque point dessiné :
   * rupture (vrai trou) ou liaison pointillée (valeurs exclues entre
   * les deux mesures) avant ce point, les deux à false dans un même
   * segment d'origine. Sans eux, l'écart entre points échantillonnés
   * serait relu comme un trou, ou une liaison pointillée deviendrait
   * un trait plein.
   */
  breakBefore?: boolean;
  bridgeBefore?: boolean;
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
 *
 * L'échantillonnage se fait par segments d'origine (voir
 * buildSegments), pas par pas d'indice sur la série brute : un pas
 * d'indice perdait le dernier point, les mesures isolées (marqueurs),
 * transformait les liaisons pointillées en trait plein quand les
 * marqueurs nuls dépassaient la borne, et créait de fausses ruptures
 * quand l'écart entre points échantillonnés dépassait le seuil de
 * trou. Ici, le premier et le dernier point de chaque segment sont
 * gardés en priorité (donc le dernier point de la série et chaque
 * mesure isolée), le reste du budget remplit l'intérieur des segments
 * de façon déterministe, et la nature de la liaison avant chaque point
 * dessiné (rupture ou pointillés) est portée par breakBefore /
 * bridgeBefore plutôt que par des marqueurs nuls échantillonnés.
 * Si les extrémités de segments dépassent à elles seules la borne,
 * elles sont échantillonnées régulièrement, première et dernière
 * comprises ; une liaison dont une extrémité a été écartée devient
 * une rupture, jamais un trait plein inventé.
 */
export function deterministicShownTimePoints(
  points: readonly ChartPoint[], maxShown = TIME_CHART_MAX_SHOWN,
  breakMs?: number,
): ChartPoint[] {
  if (maxShown <= 0) return [];
  if (points.length <= maxShown) return [...points];
  const threshold = breakMs
    ?? breakThresholdMs([{ label: '', color: '', points: [...points] }]);
  const { segments, bridges } = segmentIndices(points, threshold);
  const segmentOf = new Map<number, number>();
  segments.forEach((segment, id) => {
    for (const index of segment) segmentOf.set(index, id);
  });
  const bridgePairs = new Set(bridges.map(([a, b]) => `${a}:${b}`));
  const mandatory: number[] = [];
  const interior: number[] = [];
  for (const segment of segments) {
    mandatory.push(segment[0]!);
    if (segment.length > 1) mandatory.push(segment[segment.length - 1]!);
    interior.push(...segment.slice(1, -1));
  }
  if (mandatory.length === 0) return [];
  const selected = new Set<number>();
  if (mandatory.length > maxShown) {
    if (maxShown === 1) {
      selected.add(mandatory[mandatory.length - 1]!);
    } else {
      for (let i = 0; i < maxShown; i++) {
        selected.add(mandatory[
          Math.floor(i * (mandatory.length - 1) / (maxShown - 1))]!);
      }
    }
  } else {
    for (const index of mandatory) selected.add(index);
    const fill = Math.min(maxShown - selected.size, interior.length);
    for (let i = 0; i < fill; i++) {
      selected.add(interior[Math.floor((i + 0.5) * interior.length / fill)]!);
    }
  }
  const ordered = [...selected].sort((a, b) => a - b);
  return ordered.map((index, position) => {
    // Les deux drapeaux sont toujours posés, même à false : leur
    // présence dit à buildSegments que la liaison a déjà été décidée
    // sur la série d'origine et que l'écart entre points dessinés
    // (qui peut dépasser le seuil de trou) ne doit pas être relu.
    const point: ChartPoint = {
      ...points[index]!, breakBefore: false, bridgeBefore: false,
    };
    if (position > 0) {
      const previous = ordered[position - 1]!;
      if (segmentOf.get(previous) !== segmentOf.get(index)) {
        if (bridgePairs.has(`${previous}:${index}`)) point.bridgeBefore = true;
        else point.breakBefore = true;
      }
    }
    return point;
  });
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
 * Découpe une série en segments, par indices. Entre deux mesures
 * valides :
 * - écart > breakMs : vrai trou, rupture, aucune liaison ;
 * - valeurs exclues/absentes entre elles : liaison pointillée (ce n'est
 *   pas une mesure, juste un repère visuel) ;
 * - sinon : trait plein.
 * Sur une série échantillonnée, breakBefore / bridgeBefore portent la
 * décision prise sur la série d'origine : l'écart entre points
 * dessinés n'est alors plus relu comme un trou.
 */
function segmentIndices(
  points: readonly ChartPoint[], breakMs: number,
): { segments: number[][]; bridges: [number, number][] } {
  const segments: number[][] = [];
  const bridges: [number, number][] = [];
  let current: number[] = [];
  let prev: number | null = null;
  let gapBetween = false;
  points.forEach((p, index) => {
    if (p.v === null) { gapBetween = true; return; }
    const decided = p.breakBefore !== undefined || p.bridgeBefore !== undefined;
    if (prev !== null && (p.breakBefore
      || (!decided && p.t - points[prev]!.t > breakMs))) {
      if (current.length) segments.push(current);
      current = [index];
    } else if (prev !== null && (p.bridgeBefore || (!decided && gapBetween))) {
      if (current.length) segments.push(current);
      bridges.push([prev, index]);
      current = [index];
    } else {
      current.push(index);
    }
    prev = index;
    gapBetween = false;
  });
  if (current.length) segments.push(current);
  return { segments, bridges };
}

export function buildSegments(points: ChartPoint[], breakMs: number): ChartSegments {
  const { segments, bridges } = segmentIndices(points, breakMs);
  const at = (index: number): { t: number; v: number } =>
    ({ t: points[index]!.t, v: points[index]!.v! });
  return {
    solid: segments.map((segment) => segment.map(at)),
    bridges: bridges.map(([a, b]): [{ t: number; v: number }, { t: number; v: number }] =>
      [at(a), at(b)]),
  };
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
      // Échantillonnage par segments au-delà de 2 000 points : dernier
      // point, mesures isolées et nature des liaisons conservés.
      const pts = deterministicShownTimePoints(s.points, TIME_CHART_MAX_SHOWN, breakMs);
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
        .map((seg) => ({
          t: seg[0]!.t, v: seg[0]!.v, cx: x(seg[0]!.t), cy: y(seg[0]!.v),
        }));
      // Marqueur du dernier point dessiné de la série : sans lui, la
      // fin de courbe échantillonnée ne se distingue pas d'un arrêt
      // plus ancien. C'est le point de t maximal parmi les dessinés,
      // qui est aussi le dernier relevé valide de la série.
      const drawn = pts.filter((p) => p.v !== null);
      const lastDrawn = drawn.reduce<ChartPoint | null>(
        (best, p) => (best === null || p.t >= best.t ? p : best), null);
      const lastDot = lastDrawn === null ? null
        : { cx: x(lastDrawn.t), cy: y(lastDrawn.v!) };
      return {
        label: s.label, color: s.color, d, bridgeD, dots, lastDot,
        drawnCount: drawn.length,
        validCount: s.points.filter((p) => p.v !== null).length,
      };
    });
    const summary = visible.map((s) => {
      const values = s.points.filter((p) => p.v !== null);
      if (values.length === 0) return `${s.label} : aucune donnée`;
      let min = Infinity; let max = -Infinity;
      let lastPoint = values[0]!;
      for (const p of values) {
        if (p.v! < min) min = p.v!;
        if (p.v! > max) max = p.v!;
        if (p.t >= lastPoint.t) lastPoint = p;
      }
      const fmtV = (v: number): string => v.toFixed(Math.abs(v) < 10 ? 1 : 0).replace('.', ',');
      return `${s.label} : de ${fmtV(min)} à ${fmtV(max)} ${unit}, dernier ${fmtV(lastPoint.v!)} ${unit}`;
    }).join(' · ');
    // Compteur d'échantillonnage : dit seulement quand une série est
    // réellement réduite, avec les deux nombres (dessinés / valides).
    const sampled = paths.filter((p) => p.drawnCount < p.validCount);
    const sampleNote = sampled.length === 0 ? null
      : `Courbe échantillonnée pour l'affichage (${sampled
        .map((p) => `${p.label} : ${p.drawnCount} points dessinés sur ${p.validCount} relevés valides`)
        .join(' · ')}) ; dernier point de chaque série cerclé, résumé calculé sur tous les relevés.`;
    const times = [...new Set(all.map((p) => p.t))].sort((a, b) => a - b);
    return { tMin, tMax, lo, hi, paths, summary, sampleNote, x, y, times };
  }, [visible, yMin, yMax, unit]);

  const toggle = (label: string): void => {
    setHidden((prev) => {
      const next = new Set(prev);
      if (next.has(label)) next.delete(label);
      else next.add(label);
      return next;
    });
  };

  // Le curseur désigne un instant précis choisi par l'utilisateur :
  // il ne survit que si cet instant existe encore dans les séries
  // visibles. Après un changement de période, le recaler sur
  // l'instant le plus proche présenterait un autre relevé comme
  // celui qui avait été touché.
  const cursor = model !== null && cursorT !== null
    && model.times.includes(cursorT) ? cursorT : null;
  const cursorValues = cursor === null ? [] : visible.map((s) => {
    const point = s.points.find((p) => p.t === cursor && p.v !== null);
    return { label: s.label, color: s.color, v: point?.v ?? null };
  });
  const onPointer = (e: React.PointerEvent<SVGSVGElement>): void => {
    if (model === null || !svgRef.current) return;
    const rect = svgRef.current.getBoundingClientRect();
    const px = ((e.clientX - rect.left) / rect.width) * W;
    const ratio = (px - PAD.left) / (W - PAD.left - PAD.right);
    const target = model.tMin
      + Math.min(1, Math.max(0, ratio)) * (model.tMax - model.tMin);
    setCursorT(nearestTime(model.times, target));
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
                  <circle key={`${dot.t}-${dot.v}`} cx={dot.cx} cy={dot.cy} r="2.2" fill={p.color} />
                ))}
                {p.lastDot && (
                  <circle cx={p.lastDot.cx} cy={p.lastDot.cy} r="3.2"
                    fill="none" stroke={p.color} strokeWidth="1.6" />
                )}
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
          {model.sampleNote && <p className="muted small">{model.sampleNote}</p>}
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
/** Rayon, en unités SVG, dans lequel des points sont dits superposés. */
export const SCATTER_NEARBY_RADIUS = 8;
/**
 * Distance maximale, en unités SVG, entre le toucher et le point
 * identifié : au-delà, toucher une zone vide ne doit pas désigner le
 * point le plus proche comme s'il avait été touché.
 */
export const SCATTER_TOUCH_RADIUS = 28;

export interface ShownScatterPoint { point: ScatterPoint; index: number; step: number }

/**
 * Sous-échantillonnage déterministe : environ un point sur k,
 * toujours les mêmes indices, et toujours le dernier relevé (le pas
 * seul le perdait dès que le compte n'était pas un multiple). Les
 * points verts (highlight) sont tous gardés quand ils tiennent dans
 * la borne avec le dernier relevé : un petit groupe vert rare aux
 * indices non multiples du pas restait sinon invisible dans le
 * nuage alors que le compteur métier l'annonçait. Pour tenir la
 * borne, des points non verts du pas sont retirés à intervalles
 * réguliers. Si les verts seuls dépassent la borne, ils sont
 * échantillonnés eux aussi, régulièrement, dernier relevé gardé.
 * Jamais aléatoire, le nuage ne change pas à chaque ouverture. Les
 * compteurs métier restent calculés par l'appelant sur l'ensemble
 * complet, et le compteur d'affichage dit le nombre réellement
 * dessiné, verts forcés compris.
 */
export function deterministicShownScatterPoints(
  points: readonly ScatterPoint[], maxShown = SCATTER_MAX_SHOWN,
): ShownScatterPoint[] {
  if (maxShown <= 0 || points.length === 0) return [];
  const step = Math.max(1, Math.ceil(points.length / maxShown));
  const lastIndex = points.length - 1;
  const highlightIndices = points.flatMap((point, index) =>
    point.highlight ? [index] : []);
  const mandatoryCount = highlightIndices.length
    + (points[lastIndex]!.highlight ? 0 : 1);
  let selected: Set<number>;
  if (mandatoryCount > maxShown) {
    // Trop de verts pour tous les dessiner : échantillon régulier
    // parmi eux, plus le dernier relevé, sans dépasser la borne.
    selected = new Set([lastIndex]);
    const slots = maxShown - 1;
    for (let i = 0; i < slots; i++) {
      selected.add(highlightIndices[
        Math.floor((i * highlightIndices.length) / slots)]!);
    }
  } else {
    selected = new Set(points.flatMap((_, index) =>
      index % step === 0 ? [index] : []));
    if (!selected.has(lastIndex)) {
      if (selected.size < maxShown) selected.add(lastIndex);
      else {
        // Remplace le dernier point du pas, comme avant, sauf si
        // c'est un vert à garder : on retire alors le plus grand
        // indice non vert et non dernier.
        const removable = [...selected].filter((index) =>
          index !== lastIndex && !points[index]!.highlight);
        const victim = removable[removable.length - 1];
        if (victim !== undefined) selected.delete(victim);
        selected.add(lastIndex);
      }
    }
    const missing = highlightIndices.filter((index) => !selected.has(index));
    if (missing.length > 0) {
      const overflow = selected.size + missing.length - maxShown;
      if (overflow > 0) {
        // Retire des points non verts du pas, répartis régulièrement
        // pour ne pas creuser un trou d'un seul côté du nuage.
        const removable = [...selected]
          .filter((index) => index !== lastIndex && !points[index]!.highlight)
          .sort((a, b) => a - b);
        for (let i = 0; i < overflow; i++) {
          selected.delete(removable[
            Math.floor(((i + 0.5) * removable.length) / overflow)]!);
        }
      }
      for (const index of missing) selected.add(index);
    }
  }
  return [...selected].sort((a, b) => a - b)
    .map((index) => ({ point: points[index]!, index, step }));
}

export interface ScatterSelection {
  shown: ShownScatterPoint;
  /** Autres relevés dans le rayon de superposition, échantillon ou non. */
  nearbyCount: number;
}

export interface ScatterSelectedPoint {
  index: number; x: number; y: number;
  detail?: string | undefined;
  label?: string | undefined;
  highlight?: boolean | undefined;
}

/**
 * Une sélection ne survit que si le même relevé est toujours au même
 * indice, avec les mêmes valeurs, le même détail et la même mise en
 * évidence. Changer de période ou de seuils remplace les points :
 * garder l'ancien indice désignerait un autre relevé, ou aucun.
 */
export function scatterSelectionStillValid(
  selected: ScatterSelectedPoint | null,
  points: readonly ScatterPoint[],
): boolean {
  if (selected === null) return false;
  const point = points[selected.index];
  return point !== undefined && point.x === selected.x && point.y === selected.y
    && point.detail === selected.detail
    && point.label === selected.label
    && (point.highlight ?? false) === (selected.highlight ?? false);
}

/**
 * Superposition locale comptée sur tous les points éligibles, pas
 * seulement sur l'échantillon dessiné : sinon le compteur annonçait
 * « plus N autres » en sous-comptant dès que le nuage était réduit.
 */
export function scatterNearbyCount(
  points: readonly ScatterPoint[], index: number,
  project: (point: ScatterPoint) => { cx: number; cy: number },
  nearbyRadius = SCATTER_NEARBY_RADIUS,
): number {
  const centerPoint = points[index];
  if (centerPoint === undefined) return 0;
  const center = project(centerPoint);
  return points.filter((candidate, candidateIndex) => {
    if (candidateIndex === index) return false;
    const { cx, cy } = project(candidate);
    return Math.hypot(cx - center.cx, cy - center.cy) <= nearbyRadius;
  }).length;
}

/** Point affiché le plus proche du toucher, et superposition locale. */
export function selectScatterPoint(
  shown: readonly ShownScatterPoint[], px: number, py: number,
  project: (point: ScatterPoint) => { cx: number; cy: number },
  nearbyRadius = SCATTER_NEARBY_RADIUS,
  allPoints?: readonly ScatterPoint[],
  maxDistance = Infinity,
): ScatterSelection | null {
  if (shown.length === 0) return null;
  let best = shown[0]!;
  let bestDistance = Infinity;
  for (const candidate of shown) {
    const { cx, cy } = project(candidate.point);
    const distance = Math.hypot(cx - px, cy - py);
    if (distance < bestDistance) { best = candidate; bestDistance = distance; }
  }
  if (bestDistance > maxDistance) return null;
  const nearbyCount = allPoints !== undefined
    ? scatterNearbyCount(allPoints, best.index, project, nearbyRadius)
    : shown.filter((candidate) => {
      if (candidate.index === best.index) return false;
      const { cx, cy } = project(candidate.point);
      const center = project(best.point);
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
    const highlightTotal = points.filter((p) => p.highlight).length;
    const highlightShown = shown.filter((s) => s.point.highlight).length;
    return {
      xMin, xMax, yMin, yMax, x, y, shown,
      step: shown[0]?.step ?? 1, highlightTotal, highlightShown,
    };
  }, [points, diagonal]);
  const fmtAxis = (v: number): string => v.toFixed(Math.abs(v) < 10 ? 1 : 0).replace('.', ',');
  const selectedIndex = scatterSelectionStillValid(selected, points)
    ? selected!.index : null;
  // La sélection ne désigne que le point exact qui a été touché, et
  // seulement s'il est encore dessiné : si l'échantillonnage a changé
  // (période plus longue, pas plus grand), retrouver le point affiché
  // le plus proche présenterait un autre relevé sous le nom du sien.
  const selectedShown = model !== null && selectedIndex !== null
    ? model.shown.find((candidate) => candidate.index === selectedIndex)
    : undefined;
  const selection: ScatterSelection | null = model !== null
    && selectedShown !== undefined
    ? {
      shown: selectedShown,
      nearbyCount: scatterNearbyCount(points, selectedShown.index,
        (point) => ({ cx: model.x(point.x), cy: model.y(point.y) })),
    }
    : null;
  const lastShown = model?.shown.find(
    (candidate) => candidate.index === points.length - 1);
  const onPointer = (e: React.PointerEvent<SVGSVGElement>): void => {
    if (model === null || !svgRef.current) return;
    const rect = svgRef.current.getBoundingClientRect();
    const px = ((e.clientX - rect.left) / rect.width) * W;
    const py = ((e.clientY - rect.top) / rect.height) * H;
    const picked = selectScatterPoint(model.shown, px, py,
      (point) => ({ cx: model.x(point.x), cy: model.y(point.y) }),
      SCATTER_NEARBY_RADIUS, points, SCATTER_TOUCH_RADIUS);
    setSelected(picked ? {
      index: picked.shown.index, x: picked.shown.point.x,
      y: picked.shown.point.y, detail: picked.shown.point.detail,
      label: picked.shown.point.label,
      highlight: picked.shown.point.highlight,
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
              r="2"
              fill={p.highlight ? "var(--series-3)" : "var(--series-1)"}
              opacity={p.highlight ? 0.85 : 0.45} />
          ))}
          {lastShown && (
            <circle cx={model.x(lastShown.point.x)} cy={model.y(lastShown.point.y)}
              r="4.5" fill="none" stroke="var(--text)" strokeWidth="1.2"
              opacity="0.75" />
          )}
          {selectedShown && (
            <circle cx={model.x(selectedShown.point.x)}
              cy={model.y(selectedShown.point.y)}
              r="4" fill={selectedShown.point.highlight
                ? 'var(--series-3)' : 'var(--series-1)'}
              stroke="var(--text)" strokeWidth="1.5" />
          )}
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
                ? ` Plus ${selection.nearbyCount} autre(s) relevé(s) presque au même endroit`
                  + `${model !== null && model.step > 1 ? ', comptés sur tous les points éligibles et pas seulement sur les affichés' : ''}.`
                : ''}</>}
        </p>
      )}
      <p className="muted small">Horizontal : {xLabel} · Vertical : {yLabel} · {model?.shown.length ?? 0} points affichés sur {points.length} point(s) éligible(s), valeurs suspectes déjà exclues avant ce comptage{model !== null ? ', dernier relevé cerclé' : ''}.{model !== null && model.step > 1 ? ` Échantillonnage déterministe : environ un point sur ${model.step}, toujours les mêmes, dernier relevé inclus.` : ''}{model !== null && model.step > 1 && model.highlightTotal > 0 ? (model.highlightShown === model.highlightTotal
        ? ` Points verts tous affichés (${model.highlightShown} sur ${model.highlightTotal}), même hors pas d’échantillonnage.`
        : ` Points verts aussi échantillonnés (${model.highlightShown} affichés sur ${model.highlightTotal}).`) : ''} Corrélation descriptive, pas une cause.</p>
      {note && <p className="muted small">{note}</p>}
    </figure>
  );
}
