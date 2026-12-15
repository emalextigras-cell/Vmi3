/**
 * Onglet Accueil : coup d'œil de 10 secondes (décision Alexis).
 * Premier écran : verdict en une phrase, conditions intérieur/extérieur
 * et différences. Réglages à part (essentiels visibles, détails repliés),
 * bandes et constats en dessous ou repliés. Composant présentationnel.
 */
import type {
  AssistantFindingLevel, AssistantState, AssistantSummary,
} from '../../domain/assistant';
import type { DailyMedian, HourlyProfile } from '../../domain/analysis';
import type { ConditionsSnapshot } from '../../domain/conditions';
import type { SettingsSnapshot } from '../../domain/settings';
import { CodeAlerts, DayPills, fmt, HourStrip } from '../common';
import type { CodeAlert } from '../../domain/surveillance';
import { ConditionsBlock, SettingsSection } from '../ConditionsSettings';

const STATE_LABEL: Record<AssistantState, string> = {
  ok: 'Aucun signal prioritaire',
  watch: 'À surveiller',
  insufficient: 'Données insuffisantes',
};

const LEVEL_LABEL: Record<AssistantFindingLevel, string> = {
  ok: 'Favorable',
  info: 'Information',
  watch: 'À surveiller',
};

export function AccueilTab({
  summary, conditions, settings, hourly, daily,
  periodText, hasData, onOpenAnalyses, onGoDirect, onGoHistorique, onGoDonnees, alerts,
}: {
  summary: AssistantSummary;
  conditions?: ConditionsSnapshot | null;
  /** Réglages / état VMI, section séparée des conditions int/ext. */
  settings?: SettingsSnapshot | null;
  hourly?: HourlyProfile[];
  daily?: DailyMedian[];
  /** Période qui gouverne le verdict (réglable dans Analyses). */
  periodText?: string;
  /** false au premier lancement : chemin guidé au lieu d'un verdict vide. */
  hasData?: boolean;
  onOpenAnalyses?: () => void;
  onGoDirect?: () => void;
  onGoHistorique?: () => void;
  onGoDonnees?: () => void;
  alerts?: CodeAlert[] | undefined;
}): React.JSX.Element {
  return (
    <section role="tabpanel" aria-labelledby="accueil-title">
      <h2 id="accueil-title">Accueil</h2>
      <CodeAlerts alerts={alerts} />
      <div className="hero">
        <p className="hero-headline">{summary.headline}</p>
        <p className="muted small">
          {STATE_LABEL[summary.state]} · confiance {summary.confidence}
        </p>
        {conditions && <ConditionsBlock conditions={conditions} />}
        {periodText && (
          <p className="period-line muted small">
            <span>Période analysée : {periodText}</span>
            {onOpenAnalyses && (
              <button type="button" className="chip" onClick={onOpenAnalyses}>
                Changer dans Analyses
              </button>
            )}
          </p>
        )}
      </div>

      {hasData === false && (
        <>
          <h3>Pour commencer</h3>
          <p className="muted">
            Aucune donnée pour le moment. Trois chemins, dans l’ordre :
          </p>
          <div className="guide-actions">
            {onGoDirect ? (
              <button type="button" className="primary" onClick={onGoDirect}>
                1. Se connecter à la VMI (section Direct ci-dessous)
              </button>
            ) : (
              <p><strong>1. Se connecter à la VMI</strong> dans la section Direct et connexion ci-dessous, l’historique se téléchargera automatiquement.</p>
            )}
            {onGoHistorique && (
              <button type="button" onClick={onGoHistorique}>
                2. Télécharger l’historique (onglet Historique et Données, automatique à la connexion)
              </button>
            )}
            {onGoDonnees && (
              <button type="button" onClick={onGoDonnees}>
                Ou importer un export VMI+ CSV / XLSX (onglet Historique et Données)
              </button>
            )}
          </div>
        </>
      )}

      {settings && <SettingsSection settings={settings} />}

      {hourly?.some((h) => h.count > 0) && (
        <>
          <h3>Par heure (médianes de la période)</h3>
          <HourStrip label="Humidité et écart hygrométrique par heure"
            items={hourly.filter((h) => h.count > 0).map((h) => ({
              key: String(h.hour), top: `${h.hour} h`, icon: 'drop' as const,
              main: h.salonRh === null ? '—' : `${fmt(h.salonRh, 0)} %`,
              sub: `ΔHA ${fmt(h.deltaHa, 1)}`,
            }))} />
        </>
      )}

      {daily && daily.length > 0 && (
        <>
          <h3>Par jour (médianes)</h3>
          <DayPills label="Résumés quotidiens"
            days={daily.slice(-14).map((d) => {
              const date = new Date(`${d.day}T12:00:00`);
              return {
                key: d.day,
                name: date.toLocaleDateString('fr-FR', { weekday: 'short' }),
                date: date.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' }),
                main: d.salonTemp === null ? '—' : `${fmt(d.salonTemp)}°`,
                sub: d.salonRh === null ? 'HR —' : `HR ${fmt(d.salonRh, 0)} %`,
              };
            })} />
        </>
      )}

      <details className="fold">
        <summary>Constats et points à surveiller</summary>
        <div className="grid">
          {summary.findings.map((finding) => (
            <article key={finding.title} className="card">
              <p className={finding.level === 'watch' ? 'card-label warning' : 'card-label'}>
                {LEVEL_LABEL[finding.level]}
              </p>
              <h4>{finding.title}</h4>
              <p className="small">{finding.detail}</p>
            </article>
          ))}
        </div>
        <ul className="watch-list">
          {summary.watch.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
        <p className="muted small">{summary.method}</p>
      </details>
    </section>
  );
}
