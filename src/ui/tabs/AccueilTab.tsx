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
import { Card, DayPills, fmt, HourStrip, Icon } from '../common';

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
  const settingCards: { label: string; value: string }[] = [];
  if (settings) {
    const num = (label: string, value: number | null, unit: string, digits = 0): void => {
      if (value !== null) settingCards.push({ label, value: `${fmt(value, digits)} ${unit}`.trim() });
    };
    const bool = (label: string, value: boolean | null, on: string, off: string): void => {
      if (value !== null) settingCards.push({ label, value: value ? on : off });
    };
    num('Débit théorique', settings.airflowM3h, 'm³/h');
    num('Renouvellement', settings.airChangesPerHour, 'vol/h', 2);
    num('Code mode brut (pas la vitesse manuelle)', settings.modeCode, '');
    num('Code vitesse brut', settings.speedCode, '');
    num('Volume logement', settings.volumeM3, 'm³');
    num('Filtre (compteur, jours)', settings.filterDays, 'j');
    num('Indice encrassement filtre (brut, sans verdict)', settings.filterIndexPct, '%');
    num('Jours de fonctionnement', settings.operatingDays, 'j');
    bool('Boost', settings.boost, 'Oui', 'Non');
    bool('Surventilation', settings.surventilation, 'Active', 'Inactive');
    if (settings.holiday !== null) {
      settingCards.push({
        label: 'Vacances',
        value: settings.holiday ? `${settings.vacationDays ?? '—'} j restants` : 'Non',
      });
    }
    bool('Débit fixe', settings.fixedAirflow, 'Oui', 'Non');
    num(settings.source === 'live' ? 'Limite été' : 'Cons TMax (limite été)',
      settings.summerLimitC, '°C');
    if (settings.preheatOn !== null) {
      settingCards.push({
        label: 'Préchauffage',
        value: settings.preheatOn
          ? `Oui (consigne ${settings.preheatSetpointC ?? '—'} °C)` : 'Non',
      });
    }
    num('Cons Res (brut, signification non documentée)', settings.consRes, '');
    num('Cons HydroR (brut, signification non documentée)', settings.consHydroR, '');
    num('Code Saison (brut, signification non documentée)', settings.seasonCode, '');
    num('Code État système (brut, signification non documentée)', settings.systemStateCode, '');
    num('Code Panne (brut, signification non documentée)', settings.failureCode, '');
    num('Pression moteur', settings.motorPressure, '', 1);
    num('Régime moteur', settings.rpm, 'rpm');
    num('PWM moteur', settings.pwmPerMille, '/1000');
  }
  return (
    <section role="tabpanel" aria-labelledby="accueil-title">
      <h2 id="accueil-title">Accueil</h2>
      <div className="hero">
        <p className="hero-headline">{summary.headline}</p>
        <p className="muted small">
          {STATE_LABEL[summary.state]} · confiance {summary.confidence}
          {' '}(selon la couverture et la qualité des données)
        </p>
        {conditions && (
          <>
            <div className="conditions-grid">
              <div className="conditions-side">
                <div className="hero-label"><Icon name="home" /> Intérieur (salon supposé)</div>
                <div className="hero-value">{fmt(conditions.indoor.temp)}<small> °C</small></div>
                <p className="conditions-line">
                  <Icon name="drop" /> HR {fmt(conditions.indoor.rh, 0)} %
                  {' · '}HA {fmt(conditions.indoor.ha, 2)} g/m³
                </p>
              </div>
              <div className="conditions-side">
                <div className="hero-label"><Icon name="wind" /> Extérieur / air entrant (sonde supposée)</div>
                <div className="hero-value">{fmt(conditions.incoming.temp)}<small> °C</small></div>
                <p className="conditions-line">
                  <Icon name="drop" /> HR {fmt(conditions.incoming.rh, 0)} %
                  {' · '}HA {fmt(conditions.incoming.ha, 2)} g/m³
                </p>
              </div>
              <div className="conditions-side">
                <div className="hero-label">Différence intérieur − entrant</div>
                <p className="conditions-delta">
                  ΔT {fmt(conditions.deltaTemp)} °C
                  {' · '}ΔHR {fmt(conditions.deltaRh, 0)} pts
                  {' · '}ΔHA {fmt(conditions.deltaHa, 2)} g/m³
                </p>
                <p className="muted small">
                  ΔHA positif = air entrant plus sec que l’air intérieur.
                </p>
              </div>
            </div>
            <p className="muted small">
              {conditions.source === 'live'
                ? 'Valeurs en direct'
                : 'Dernier relevé historique valide (non connecté)'}
              {' : '}{new Date(conditions.at).toLocaleString('fr-FR')}.
              Humidité absolue calculée (Magnus) ; étiquettes de sondes
              supposées, non prouvées par le constructeur.
            </p>
          </>
        )}
      </div>

      {settings && settingCards.length > 0 && (
        <section aria-labelledby="reglages-title">
          <h3 id="reglages-title">Réglages / état VMI</h3>
          <div className="grid">
            {settingCards.map((card) => (
              <Card key={card.label} label={card.label} value={card.value} />
            ))}
          </div>
          <p className="muted small">
            {settings.source === 'live'
              ? 'Trame d’état en direct'
              : 'Dernier relevé historique porteur de l’état (non connecté)'}
            {' : '}{new Date(settings.at).toLocaleString('fr-FR')}.
            Codes et consignes rapportés bruts : le code mode n’est pas la
            vitesse manuelle, l’indice d’encrassement est sans verdict, et
            les champs « signification non documentée » ne sont pas interprétés.
            Aucun réglage n’est modifié par l’application.
          </p>
        </section>
      )}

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
