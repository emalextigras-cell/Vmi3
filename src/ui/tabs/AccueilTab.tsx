/**
 * Onglet Accueil : présentation du résumé décisionnel de l'assistant
 * (src/domain/assistant.ts). Composant purement présentationnel : il reçoit
 * le résumé en prop, ne calcule rien et ne pilote pas la VMI.
 */
import type {
  AssistantFindingLevel, AssistantState, AssistantSummary,
} from '../../domain/assistant';
import type { DailyMedian, HourlyProfile } from '../../domain/analysis';
import type { ConditionsSnapshot } from '../../domain/conditions';
import type { SettingsSnapshot } from '../../domain/settings';
import { Card, DayPills, fmt, HourStrip } from '../common';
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
  summary, counters, conditions, settings, hourly, daily,
}: {
  summary: AssistantSummary;
  /** Compteurs optionnels déjà formatés (relevés, dernier relevé, …). */
  counters?: readonly { label: string; value: string }[];
  conditions?: ConditionsSnapshot | null;
  /** Réglages / état VMI, section séparée des conditions int/ext. */
  settings?: SettingsSnapshot | null;
  hourly?: HourlyProfile[];
  daily?: DailyMedian[];
}): React.JSX.Element {
  return (
    <section role="tabpanel" aria-labelledby="accueil-title">
      <h2 id="accueil-title">Accueil</h2>
      <div className="hero">
        <p className="hero-headline">{summary.headline}</p>
        <p className="muted small">
          {STATE_LABEL[summary.state]} · confiance {summary.confidence}
          {' '}(selon la couverture et la qualité des données)
        </p>
        {conditions && <ConditionsBlock conditions={conditions} />}
      </div>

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

      {counters && counters.length > 0 && (
        <div className="grid">
          {counters.map((counter) => (
            <Card key={counter.label} label={counter.label} value={counter.value} />
          ))}
        </div>
      )}

      <h3>Constats</h3>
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

      <h3>À surveiller</h3>
      <ul className="watch-list">
        {summary.watch.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>

      <p className="muted small">{summary.method}</p>
    </section>
  );
}
