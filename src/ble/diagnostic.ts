import { STATUS_LABELS, type SessionSnapshot } from './types';

/** Diagnostic structuré copiable, à coller dans un rapport de bug. */
export function formatDiagnostic(
  snap: SessionSnapshot, now = new Date(), version = 'dev',
  buildAndroid: number | null = null,
): string {
  const lines = [
    `VMI3 ${version} — diagnostic ${now.toLocaleString('fr-FR')}`,
    `Build Android installé : ${buildAndroid ?? 'inconnu (web ou lecture native impossible)'}`,
    `Environnement : ${typeof navigator !== 'undefined' ? navigator.userAgent : 'inconnu'}`,
    `État : ${STATUS_LABELS[snap.status]} (${snap.status})`,
    `Appareil : ${snap.deviceName ?? '—'}`,
    `Connecté depuis : ${snap.connectedAt ? new Date(snap.connectedAt).toLocaleTimeString('fr-FR') : '—'}`,
    `Mode dégradé : ${snap.degradedReasons.length ? snap.degradedReasons.join(' ; ') : 'non'}`,
    `Dernière erreur : ${snap.lastError ?? '—'}`,
    `Dernière donnée : ${snap.data.updatedAt ? new Date(snap.data.updatedAt).toLocaleTimeString('fr-FR') : 'aucune'}`,
    `Horloge VMI : ${snap.clockSynced === true ? 'mise à l’heure confirmée' : snap.clockSynced === false ? 'mise à l’heure sans ack' : '—'}`,
    `Historique : ${snap.history.status} · ${snap.history.receivedRows}${snap.history.announced !== null ? `/${snap.history.announced}` : ''} lignes reçues · ${snap.history.store.rows.length} en local · incidents de réception ${snap.history.gaps}`,
    `Stockage historique : IndexedDB ${snap.history.storageState}${snap.history.storageError ? ` · erreur : ${snap.history.storageError}` : ''}`, 
    `Verrou d’écran : ${snap.wakeLockHeld ? 'tenu (écran maintenu allumé)' : snap.wakeLockSupported ? 'non tenu' : 'non supporté ici'}`,
    ...(snap.data.state
      ? [`Trame état live brute (${snap.data.state.rawFrame.length} octets, débit ${snap.data.state.airflowM3h} m³/h, rawSpeed octet 34 = ${snap.data.state.rawSpeed}) :`,
        snap.data.state.rawFrame.map((b, i) => `${i}:${b.toString(16).padStart(2, '0')}`).join(' ')]
      : []),
    ...(snap.history.clockJournal.length
      ? ['Journal décalage horloge historique (réception réelle → date brute, écart d’heure du jour, aucune correction appliquée) :',
        ...snap.history.clockJournal.map((e) => `- ${new Date(e.receivedAt).toLocaleString('fr-FR')} → ${e.rawDate} : ${e.timeOfDayAdvanceMinutes >= 0 ? '+' : ''}${e.timeOfDayAdvanceMinutes} min`)]
      : []),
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
