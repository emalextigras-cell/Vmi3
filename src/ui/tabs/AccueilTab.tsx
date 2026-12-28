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
  periodText, floorExcluded, hasData, dataLoading,
  onOpenAnalyses, onGoHistorique, alerts,
}: {
  summary: AssistantSummary;
  conditions?: ConditionsSnapshot | null;
  /** Réglages / état VMI, section séparée des conditions int/ext. */
  settings?: SettingsSnapshot | null;
  hourly?: HourlyProfile[];
  daily?: DailyMedian[];
  /** Période qui gouverne le verdict (réglable dans Analyses). */
  periodText?: string;
  /** Relevés écartés par le plancher d'analyse, affichés si non nul. */
  floorExcluded?: number | undefined;
  /** Chargement local initial : aucun état vide ne doit être affirmé. */
  dataLoading?: boolean | undefined;
  /** false au premier lancement : chemin guidé au lieu d'un verdict vide. */
  hasData?: boolean;
  onOpenAnalyses?: () => void;
  onGoHistorique?: () => void;
  alerts?: CodeAlert[] | undefined;
}): React.JSX.Element {
  return (
    <section aria-labelledby="accueil-title">
      <h2 id="accueil-title">Accueil</h2>
      <CodeAlerts alerts={alerts} />
      <div className="hero">
        <p className="hero-headline">{dataLoading
          ? 'Chargement des données locales…'
          : summary.headline}</p>
        {!dataLoading && (
          <p className="muted small">
            {STATE_LABEL[summary.state]} · confiance {summary.confidence}
          </p>
        )}
        {conditions && <ConditionsBlock conditions={conditions} />}
        {/* Pendant le chargement local, la période et ses compteurs
            vaudraient zéro : ne pas les afficher comme un état réel.
            Conditions et réglages restent, ils peuvent venir du direct
            et portent leur source et leur date. */}
        {periodText && !dataLoading && (
          <p className="period-line muted small">
            <span>Période analysée : {periodText}
              {(floorExcluded ?? 0) > 0
                ? ` · ${floorExcluded} relevé(s) antérieur(s) au plancher d’analyse exclu(s) des constats, conservé(s) dans les données`
                : ''}</span>
            {onOpenAnalyses && (
              <button type="button" className="chip" onClick={onOpenAnalyses}>
                Changer dans Analyses
              </button>
            )}
          </p>
        )}
      </div>

      {hasData === false && !dataLoading && (
        <>
          <h3>Pour commencer</h3>
          <p className="muted">
            Aucune donnée pour le moment. Trois chemins, dans l’ordre :
          </p>
          <div className="guide-actions">
            <p><strong>1. Se connecter à la VMI</strong> avec le bouton en haut de la page, les mesures directes arrivent ; l’historique se télécharge à part, manuellement.</p>
            {onGoHistorique && (
              <button type="button" onClick={onGoHistorique}>
                2. Télécharger l’historique à part (onglet Historique et Données, manuel)
              </button>
            )}
            {onGoHistorique && (
              <button type="button" onClick={onGoHistorique}>
                Ou importer un export VMI+ CSV / XLSX (onglet Historique et Données)
              </button>
            )}
          </div>
        </>
      )}

      {settings && <SettingsSection settings={settings} />}

      {!dataLoading && hourly?.some((h) => h.count > 0) && (
        <>
          <h3>Par heure — journée typique (médianes de la période choisie)</h3>
          <HourStrip label="Journée typique : humidité, température et écart hygrométrique par heure"
            items={hourly.filter((h) => h.count > 0).map((h) => ({
              key: String(h.hour), top: `${h.hour} h`, icon: 'drop' as const,
              main: h.salonRh === null ? '—' : `${fmt(h.salonRh, 0)} %`,
              sub: `${h.salonTemp === null ? '—°' : `${fmt(h.salonTemp)}°`} · ΔHA ${fmt(h.deltaHa, 1)}`,
            }))} />
        </>
      )}

      {!dataLoading && daily && daily.length > 0 && (
        <>
          <h3>Par jour — jours réels de la période choisie (médianes, 14 derniers jours affichés)</h3>
          <DayPills label="Résumés quotidiens"
            days={daily.slice(-14).map((d) => {
              const date = new Date(`${d.day}T12:00:00`);
              return {
                key: d.day,
                name: date.toLocaleDateString('fr-FR', { weekday: 'short' }),
                date: date.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' }),
                main: d.salonTemp === null ? '—' : `${fmt(d.salonTemp)}°`,
                sub: `${d.salonRh === null ? 'HR —' : `HR ${fmt(d.salonRh, 0)} %`} · HA ${fmt(d.haIn, 1)}`,
              };
            })} />
        </>
      )}

      {!dataLoading && (
      <details className="fold">
        <summary>Constats et points à surveiller (période choisie, diagnostic hebdomadaire et historique exploitable selon le constat)</summary>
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
      )}
    </section>
  );
}
