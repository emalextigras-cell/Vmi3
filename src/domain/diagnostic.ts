import { STATUS_LABELS, type SessionSnapshot } from '../ble/types';

/** Diagnostic structuré copiable, à coller dans un rapport de bug. */
export function formatDiagnostic(snap: SessionSnapshot, now = new Date()): string {
  const lines = [
    `VMI3 — diagnostic ${now.toLocaleString('fr-FR')}`,
    `Navigateur : ${typeof navigator !== 'undefined' ? navigator.userAgent : 'inconnu'}`,
    `État : ${STATUS_LABELS[snap.status]} (${snap.status})`,
    `Appareil : ${snap.deviceName ?? '—'}`,
    `Connecté depuis : ${snap.connectedAt ? new Date(snap.connectedAt).toLocaleTimeString('fr-FR') : '—'}`,
    `Mode dégradé : ${snap.degradedReasons.length ? snap.degradedReasons.join(' ; ') : 'non'}`,
    `Dernière erreur : ${snap.lastError ?? '—'}`,
    `Dernière donnée : ${snap.data.updatedAt ? new Date(snap.data.updatedAt).toLocaleTimeString('fr-FR') : 'aucune'}`,
    '',
    'Journal des étapes :',
  ];
  const start = snap.diagnostic[0]?.at ?? now.getTime();
  for (const entry of snap.diagnostic) {
    const offset = ((entry.at - start) / 1000).toFixed(1);
    const duration = entry.durationMs !== undefined ? ` (${entry.durationMs} ms)` : '';
    const error = entry.errorName ? ` [${entry.errorName}]` : '';
    lines.push(`+${offset}s ${entry.step} — ${entry.message}${duration}${error}`);
  }
  return lines.join('\n');
}
