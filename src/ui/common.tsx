/** Éléments UI partagés entre onglets (audit 13/12/2026 : découpage App). */
import {
  isNative, nativeSaveFile, nativeShareFile, saveErrorMessage, shareErrorMessage,
} from './native-services';

// Période : définie dans le domaine pur (src/domain/period.ts),
// réexportée ici pour ne pas casser les imports existants
// (App, HistoriqueTab, AnalysesTab, DonneesTab).
export {
  PERIOD_IDS, PERIOD_MS, type PeriodId, type PeriodSelection,
} from '../domain/period';

export type ExportAction = 'save' | 'share';
export type ExportResult = 'saved' | 'shared' | 'downloaded' | 'cancelled' | false;

/**
 * Export d'un fichier avec geste explicite. En natif, Enregistrer ouvre le
 * sélecteur de fichiers Android et ne réussit qu'après écriture ; Partager
 * ouvre le sélecteur de partage et réussit dès son lancement. En web, les
 * deux retombent honnêtement sur le téléchargement du navigateur.
 * L'annulation du sélecteur Android retourne 'cancelled', sans alerte.
 * Tout échec est montré à l'utilisateur.
 */
export async function exportFile(
  name: string,
  content: string | ArrayBuffer,
  type = 'text/plain;charset=utf-8',
  action: ExportAction = 'share',
): Promise<ExportResult> {
  if (isNative()) {
    try {
      const mimeType = type.split(';')[0] ?? 'text/plain';
      if (action === 'save') {
        const result = await nativeSaveFile(name, content, mimeType);
        return result === false ? false : result;
      }
      await nativeShareFile(name, content, mimeType);
      return 'shared';
    } catch (error) {
      window.alert(action === 'save'
        ? saveErrorMessage(name, error)
        : shareErrorMessage(name, error));
      return false;
    }
  }
  try {
    const blob = new Blob([content], { type });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
    URL.revokeObjectURL(url);
    return 'downloaded';
  } catch (error) {
    window.alert(shareErrorMessage(name, error));
    return false;
  }
}

/** Compatibilité des anciens exports : partage natif ou téléchargement web. */
export async function download(
  name: string, content: string | ArrayBuffer, type = 'text/plain;charset=utf-8',
): Promise<boolean> {
  const result = await exportFile(name, content, type, 'share');
  return result !== false && result !== 'cancelled';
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

/** Icônes SVG sobres dessinées maison (aucun asset externe). */
export type IconName = 'home' | 'drop' | 'thermo' | 'wind' | 'check' | 'alert' | 'info';
const ICON_PATHS: Record<IconName, string> = {
  home: 'M3 11 12 3l9 8M5 10v10h5v-6h4v6h5V10',
  drop: 'M12 3c3 4.5 6 8 6 11a6 6 0 1 1-12 0c0-3 3-6.5 6-11Z',
  thermo: 'M10 4a2 2 0 0 1 4 0v9.3a4.5 4.5 0 1 1-4 0Z',
  wind: 'M3 8h10a3 3 0 1 0-3-3M2 12h14a3 3 0 1 1-3 3M3 16h7',
  check: 'M4 12.5 9.5 18 20 6.5',
  alert: 'M12 4 2.5 20h19Z M12 10v4 M12 17.2v.3',
  info: 'M12 11v6 M12 7.5v.3',
};
export function Icon({ name }: { name: IconName }): React.JSX.Element {
  return (
    <svg className="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={ICON_PATHS[name]} />
      {name === 'info' && <circle cx="12" cy="12" r="9.5" />}
    </svg>
  );
}

export interface StripItem { key: string; top: string; main: string; sub: string; icon?: IconName }
/** Bande défilante horizontale façon prévisions par heure. */
export function HourStrip({ label, items }: { label: string; items: StripItem[] }): React.JSX.Element {
  return (
    <ul className="strip" aria-label={label}>
      {items.map((item) => (
        <li key={item.key} className="strip-item">
          <div className="strip-hour">{item.top}</div>
          {item.icon && <Icon name={item.icon} />}
          <div className="strip-main">{item.main}</div>
          <div className="strip-sub">{item.sub}</div>
        </li>
      ))}
    </ul>
  );
}

export interface DayPill { key: string; name: string; date: string; main: string; sub: string }
/** Pastilles par jour façon prévisions quotidiennes. */
export function DayPills({ label, days }: { label: string; days: DayPill[] }): React.JSX.Element {
  return (
    <ul className="day-pills" aria-label={label}>
      {days.map((day) => (
        <li key={day.key} className="day-pill">
          <div className="day-name">{day.name}</div>
          <div className="day-date">{day.date}</div>
          <div className="day-main">{day.main}</div>
          <div className="day-sub">{day.sub}</div>
        </li>
      ))}
    </ul>
  );
}

import type { CodeAlert } from '../domain/surveillance';

/** Alertes codes inhabituels : seulement si elles comptent, code brut. */
export function CodeAlerts({ alerts }: { alerts?: CodeAlert[] | undefined }): React.JSX.Element | null {
  if (!alerts || alerts.length === 0) return null;
  return (
    <div className="warning-box" role="alert">
      <strong>À vérifier sur la VMI</strong>
      {alerts.map((a) => (
        <p key={a.field}>
          {a.severity === 'failure'
            ? `${a.label} = ${a.current} (habituellement 0)`
            : `${a.label} = ${a.current}, alors qu'il vaut habituellement ${a.usual}`}
          {' '}depuis le {new Date(a.since).toLocaleString('fr-FR')}.
          Signification non documentée : code rapporté tel quel, sans interprétation.
        </p>
      ))}
    </div>
  );
}
