/** Éléments UI partagés entre onglets (audit 13/12/2026 : découpage App). */
import { nativeShareFile } from './native-services';

export type PeriodId = '24h' | '7j' | '30j' | '90j' | 'tout';
export const PERIOD_MS: Record<PeriodId, number | null> = {
  '24h': 86_400_000, '7j': 7 * 86_400_000, '30j': 30 * 86_400_000,
  '90j': 90 * 86_400_000, tout: null,
};

export async function download(
  name: string, content: string | ArrayBuffer, type = 'text/plain;charset=utf-8',
): Promise<void> {
  // En natif, le blob + <a download> ne fait rien dans la WebView :
  // passer par le sélecteur de partage Android.
  try {
    if (await nativeShareFile(name, content, type.split(';')[0] ?? 'text/plain')) return;
  } catch { /* repli web ci-dessous */ }
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

export const fmt = (value: number | null, digits = 1): string =>
  value === null ? '—' : value.toFixed(digits).replace('.', ',');

export function Card({ label, value }: { label: string; value: string }): React.JSX.Element {
  return (
    <div className="card">
      <div className="card-label">{label}</div>
      <div className="card-value">{value}</div>
    </div>
  );
}
