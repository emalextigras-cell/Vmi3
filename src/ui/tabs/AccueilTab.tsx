/**
 * Onglet Accueil : présentation du résumé décisionnel de l'assistant
 * (src/domain/assistant.ts). Composant purement présentationnel : il reçoit
 * le résumé en prop, ne calcule rien et ne pilote pas la VMI.
 */
import type {
  AssistantFindingLevel, AssistantState, AssistantSummary,
} from '../../domain/assistant';
import { Card } from '../common';

const STATE_CLASS: Record<AssistantState, string> = {
  ok: 'status status-connected',
  watch: 'status status-degraded',
  insufficient: 'status',
};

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
  summary, counters,
}: {
  summary: AssistantSummary;
  /** Compteurs optionnels déjà formatés (relevés, dernier relevé, …). */
  counters?: readonly { label: string; value: string }[];
}): React.JSX.Element {
  return (
    <section role="tabpanel" aria-labelledby="accueil-title">
      <h2 id="accueil-title">Accueil</h2>
      <div className={STATE_CLASS[summary.state]}>
        <span className="dot" aria-hidden="true" />
        <div>
          <p>
            <strong>{summary.headline}</strong>
          </p>
          <p className="muted small">
            {STATE_LABEL[summary.state]} · confiance {summary.confidence}
            {' '}(selon la couverture et la qualité des données)
          </p>
        </div>
      </div>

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
      <ul>
        {summary.watch.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>

      <p className="muted small">{summary.method}</p>
    </section>
  );
}
