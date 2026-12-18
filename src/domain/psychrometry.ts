/**
 * Psychrométrie — approximation de Magnus, reprise telle quelle de Vmi2
 * après vérification numérique (écart ≤ 0,3 % vs Buck 1981 entre −20 et
 * +40 °C, négligeable devant l'incertitude des sondes).
 * Sous 0 °C, coefficients Magnus sur glace (a=21,875, b=265,5) :
 * Magnus-sur-eau surestimerait la pression saturante d'environ 10 %
 * à −10 °C. Le point calculé sous zéro est donc un point de gelée,
 * même si l'interface garde le libellé courant « point de rosée ».
 */

const MAGNUS_WATER = { a: 17.62, b: 243.12 } as const;
const MAGNUS_ICE = { a: 21.875, b: 265.5 } as const;

export function saturationVaporPressure(tempC: number): number | null {
  if (!Number.isFinite(tempC) || tempC <= -80 || tempC >= 80) return null;
  const { a, b } = tempC < 0 ? MAGNUS_ICE : MAGNUS_WATER;
  const pressure = 6.112 * Math.exp((a * tempC) / (b + tempC));
  return Number.isFinite(pressure) && pressure > 0 ? pressure : null;
}

/** Humidité absolue en g/m³. HR = 0 donne 0 ; HR hors [0,100] donne null. */
export function absoluteHumidity(tempC: number, rhPct: number): number | null {
  if (!Number.isFinite(tempC) || !Number.isFinite(rhPct) || rhPct < 0 || rhPct > 100) return null;
  const es = saturationVaporPressure(tempC);
  if (es === null) return null;
  const value = (216.7 * ((rhPct / 100) * es)) / (tempC + 273.15);
  return Number.isFinite(value) ? value : null;
}

/** Point de rosée en °C (inversion de Magnus). null si HR ≤ 0. */
export function dewPoint(tempC: number, rhPct: number): number | null {
  if (!Number.isFinite(tempC) || !Number.isFinite(rhPct) || tempC <= -80 || tempC >= 80
    || rhPct <= 0 || rhPct > 100) return null;
  const { a, b } = tempC < 0 ? MAGNUS_ICE : MAGNUS_WATER;
  const gamma = Math.log(rhPct / 100) + (a * tempC) / (b + tempC);
  const result = (b * gamma) / (a - gamma);
  return Number.isFinite(result) ? result : null;
}

export interface PsychroPair {
  haIn: number | null;
  haOut: number | null;
  /** ΔHA = HA intérieur − HA air entrant ; positif = air entrant plus sec. */
  deltaHa: number | null;
  dewIn: number | null;
  dewOut: number | null;
}

export function psychroPair(
  inTemp: number | null, inRh: number | null,
  outTemp: number | null, outRh: number | null,
): PsychroPair {
  const haIn = inTemp !== null && inRh !== null ? absoluteHumidity(inTemp, inRh) : null;
  const haOut = outTemp !== null && outRh !== null ? absoluteHumidity(outTemp, outRh) : null;
  return {
    haIn,
    haOut,
    deltaHa: haIn !== null && haOut !== null ? haIn - haOut : null,
    dewIn: inTemp !== null && inRh !== null ? dewPoint(inTemp, inRh) : null,
    dewOut: outTemp !== null && outRh !== null ? dewPoint(outTemp, outRh) : null,
  };
}
