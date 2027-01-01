import { useCallback, useEffect, useMemo, useState, type RefObject } from 'react';
import type { HistorySnapshot } from '../../ble/types';
import type { PeriodAnalysis, WeeklyDiagnostic } from '../../domain/analysis';
import type { ImportReport } from '../../domain/import';
import { coverageEntries, type DataOverview } from '../../domain/overview';
import {
  periodLabel, presetPeriod, recordsTimeRange,
  type PeriodId, type PeriodSelection,
} from '../../domain/period';
import type { PreparedRow, QualityReport } from '../../domain/quality';
import type { VmiRecord } from '../../domain/records';
import { aiDiagnostic, analyticCsvBundle, textReport } from '../../domain/reports';
import type { TrialThresholds } from '../../domain/regulation';
import {
  base64ToBuffer, getArchive, requestPersistentStorage,
  type PersistentStorageStatus, type SourceArchive,
} from '../../domain/storage';
import {
  historyRetentionLevel, HISTORY_MAX_ROWS, HISTORY_WARN_ROWS,
} from '../../domain/history';
import { Card, download, exportFile, type ExportAction } from '../common';
import {
  decisionJournalExportFiles, type DecisionJournal,
} from '../../domain/decision-journal';
import { isNative, nativeAppInfo } from '../native-services';

const formatDate = (t: number): string => new Date(t).toLocaleDateString('fr-FR');
const formatSize = (bytes: number): string => (bytes >= 1024 * 1024
  ? `${(bytes / (1024 * 1024)).toFixed(1).replace('.', ',')} Mo`
  : `${Math.round(bytes / 1024)} Ko`);

export function DonneesTab({
  history, storedRows, imported, archives, importReport,
  dataMessage, setDataMessage, period, periodRows, periodAnalysis, weekly,
  fileRef, backupRef, onImport, onRestore, onBackupExport, onEraseHistory,
  onEraseImports, dataOperationLabel, dataReady, lastBackupExportAt, backupReady, thresholds,
  overview, periodSelection, dataLoading,
  decisionJournal, journalOk, journalDiscarded,
}: {
  history: HistorySnapshot;
  storedRows: HistorySnapshot['store']['rows']; imported: VmiRecord[];
  archives: Omit<SourceArchive, 'base64'>[]; importReport: ImportReport | null;
  dataMessage: string | null; setDataMessage: (m: string | null) => void;
  period: PeriodId; periodRows: { rows: PreparedRow[]; quality: QualityReport };
  periodAnalysis: PeriodAnalysis; weekly: WeeklyDiagnostic;
  fileRef: RefObject<HTMLInputElement | null>;
  backupRef: RefObject<HTMLInputElement | null>;
  onImport: (file: File) => Promise<void>; onRestore: (file: File) => Promise<void>;
  onBackupExport: (action: ExportAction) => Promise<void>;
  onEraseHistory: () => Promise<void>; onEraseImports: () => Promise<void>;
  dataOperationLabel: string | null; dataReady: boolean; backupReady?: boolean; thresholds: TrialThresholds;
  lastBackupExportAt: number | null;
  overview?: DataOverview | undefined;
  periodSelection?: PeriodSelection | undefined;
  dataLoading?: boolean | undefined;
  decisionJournal?: DecisionJournal | undefined;
  journalOk?: boolean | null | undefined;
  journalDiscarded?: number | undefined;
}): React.JSX.Element {
  const dataBusy = dataOperationLabel !== null;
  // Pendant le chargement local initial, compteurs et listes sont
  // partiels : aucune action sur les données (import, sauvegarde,
  // effacement) ne doit partir sur cet état incomplet.
  const dataDisabled = dataBusy || !dataReady || dataLoading === true;
  const backupDisabled = dataBusy || !(backupReady ?? dataReady)
    || dataLoading === true;
  const quality = overview?.quality ?? periodRows.quality;
  const qualityScope = overview?.quality
    ? 'toutes données éligibles' : 'période sélectionnée';
  const coverage = quality.total > 0 ? coverageEntries(quality) : [];
  const importedRange = recordsTimeRange(imported);
  const archivesSize = archives.reduce((sum, archive) => sum + archive.size, 0);
  const lastArchiveAt = archives.length
    ? Math.max(...archives.map((archive) => archive.importedAt)) : null;
  const [persistentStorage, setPersistentStorage] =
    useState<PersistentStorageStatus | null>(null);
  useEffect(() => {
    let cancelled = false;
    void requestPersistentStorage().then((status) => {
      if (!cancelled) setPersistentStorage(status);
    });
    return () => { cancelled = true; };
  }, []);
  const noLocalData = !dataLoading && !overview && storedRows.length === 0
    && imported.length === 0 && archives.length === 0;
  // L'âge imprimé dans le rapport est recalculé au moment de l'export,
  // pas figé à l'ouverture de l'onglet Données.
  const makeHumanReport = useCallback((now: number): string =>
    (periodRows.rows.length === 0 ? ''
      : textReport(periodRows.rows, periodRows.quality, periodAnalysis,
        weekly.statement, now, { thresholds })),
  [periodRows, periodAnalysis, weekly.statement, thresholds]);
  const humanReport = useMemo(
    () => makeHumanReport(Date.now()), [makeHumanReport]);
  const diagnosticJson = useMemo(() => (periodRows.rows.length === 0 ? ''
    : aiDiagnostic(periodRows.rows, periodRows.quality, periodAnalysis)),
  [periodRows, periodAnalysis]);
  const native = isNative();
  const exportButtons = (
    label: string,
    make: () => Promise<{ name: string; content: string | ArrayBuffer; type: string }>,
  ) => native ? (
    <>
      <button type="button" disabled={dataDisabled || periodRows.rows.length === 0}
        onClick={() => void make().then((f) => exportFile(f.name, f.content, f.type, 'save'))}>
        Enregistrer {label}
      </button>
      <button type="button" disabled={dataDisabled || periodRows.rows.length === 0}
        onClick={() => void make().then((f) => exportFile(f.name, f.content, f.type, 'share'))}>
        Partager {label}
      </button>
    </>
  ) : (
    <button type="button" disabled={dataDisabled || periodRows.rows.length === 0}
      onClick={() => void make().then((f) => exportFile(f.name, f.content, f.type, 'share'))}>
      Télécharger {label}
    </button>
  );

  return (
    <section aria-label="Données">
      <h3>Vue d’ensemble des données</h3>
      {noLocalData && (
        <p className="muted">
          Aucune donnée locale pour le moment : télécharge l’historique BLE
          ou importe un export VMI+.
        </p>
      )}
      {dataLoading ? (
        <p className="muted" aria-live="polite">
          Chargement des données locales… Les compteurs, la provenance
          et la qualité s’afficheront une fois le chargement terminé,
          plutôt que des zéros provisoires.
        </p>
      ) : (<>
      {overview && overview.count !== null ? (
        <>
          <div className="grid">
            <Card label="Relevés éligibles" value={String(overview.count)} />
            {overview.from !== null && overview.to !== null && (
              <Card label="Plage couverte"
                value={`${formatDate(overview.from)} → ${formatDate(overview.to)}`} />
            )}
            {overview.bySource && (
              <>
                <Card label="Source BLE" value={String(overview.bySource.ble)} />
                <Card label="Source import" value={String(overview.bySource.import)} />
              </>
            )}
            {overview.reconstructed !== null && (
              <Card label="Dates reconstruites" value={String(overview.reconstructed)} />
            )}
            <Card label="Archives sources" value={String(archives.length)} />
          </div>
          <p className="muted small">
            Sources comptées après fusion des doublons par horodatage (une
            seule source retenue par relevé fusionné).
            {overview.conflicts !== null && overview.duplicates !== null
              ? ` Fusion : ${overview.duplicates} doublon(s) fusionné(s), `
                + `${overview.conflicts} groupe(s) contradictoire(s) exclu(s).`
              : ''}
          </p>
        </>
      ) : (
        <>
          <div className="grid">
            <Card label="Lignes BLE stockées" value={String(storedRows.length)} />
            <Card label="Relevés importés" value={String(imported.length)} />
            <Card label="Archives sources" value={String(archives.length)} />
            <Card label="Relevés sur la période" value={String(periodRows.rows.length)} />
          </div>
          <p className="muted small">
            Vue partielle, avant fusion et éligibilité : les lignes BLE
            brutes et les relevés importés ne s’additionnent pas tels quels
            (doublons et dates implausibles possibles).
            {importedRange
              ? ` Plage importée : ${formatDate(importedRange.from)}`
                + ` → ${formatDate(importedRange.to)}.`
              : ''}
          </p>
        </>
      )}
      <p className="muted small">
        Provenance : {archives.length === 0
          ? 'aucune archive source (l’historique BLE n’a pas de fichier original).'
          : `${archives.length} fichier(s) original(aux) archivé(s), `
            + `${formatSize(archivesSize)} au total`
            + `${lastArchiveAt !== null ? `, dernier import le ${formatDate(lastArchiveAt)}` : ''} ; `
            + 'détail et retéléchargement ci-dessous.'}
      </p>
      <p><strong>Qualité ({qualityScope})</strong></p>
      {quality.total === 0 ? (
        <p className="muted">{dataLoading
          ? 'Chargement des données locales…'
          : 'Aucun relevé dans ce périmètre : qualité indisponible.'}</p>
      ) : (
        <>
          <p className="muted">
            {quality.total} relevés · {quality.usablePairs} paires exploitables ·{' '}
            {quality.placeholders} placeholder(s) suspect(s) · {quality.spikes} pic(s)
            isolé(s) · {quality.implausible} valeur(s) implausible(s) exclue(s) par champ.
          </p>
          {coverage.length > 0 && (
            <details className="fold">
              <summary>Couverture par champ</summary>
            <div className="table-wrap">
              <table>
                <thead><tr><th>Champ</th><th>Couverture</th></tr></thead>
                <tbody>
                  {coverage.map((entry) => (
                    <tr key={entry.field}>
                      <td>{entry.label}</td>
                      <td>{Math.round(entry.ratio * 100)} %</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            </details>
          )}
          <p className="muted small">
            Couverture : part des relevés où le champ est présent et non
            exclu (placeholder/pic/implausible) ; les valeurs brutes ne
            sont jamais réécrites.
          </p>
        </>
      )}
      </>)}

      <h3>Importer un export VMI+</h3>
      <input ref={fileRef} type="file" accept=".csv,.xlsx" hidden
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) void onImport(file);
          e.target.value = '';
        }} />
      <div className="actions">
        <button type="button" className="primary" disabled={dataDisabled} onClick={() => fileRef.current?.click()}>
          {dataBusy ? `${dataOperationLabel} en cours…` : 'Importer CSV / XLSX'}
        </button>
      </div>
      <p className="muted small">
        CSV ou XLSX. Le fichier original est archivé tel quel (SHA-256)
        avant parsing ; les doublons contradictoires sont exclus, jamais
        tranchés arbitrairement.
      </p>
      {importReport && (
        <p aria-live="polite">
          {importReport.fileName} : {importReport.imported} relevé(s) importé(s)
          sur {importReport.totalRows} ligne(s), {importReport.invalid} invalide(s)
          {importReport.ambiguousDates > 0
            ? `, ${importReport.ambiguousDates} heure(s) ambiguë(s) signalée(s)` : ''}.
          {importReport.warnings.map((w) => <span key={w} className="warning"> {w}</span>)}
        </p>
      )}
      {archives.length > 0 && (
        <>
          <h3>Archives sources</h3>
          <ul className="journal">
            {archives.map((archive) => (
              <li key={archive.sha256}>
                {archive.fileName} · {Math.round(archive.size / 1024)} Ko ·{' '}
                {new Date(archive.importedAt).toLocaleDateString('fr-FR')}{' '}
                <button type="button" className="chip" disabled={dataBusy || dataLoading} onClick={() => {
                  void getArchive(archive.sha256).then((full) => {
                    if (full) void download(full.fileName, base64ToBuffer(full.base64),
                      'application/octet-stream');
                    else setDataMessage(`Archive ${archive.fileName} introuvable dans le stockage local : retéléchargement impossible.`);
                  });
                }}>
                  Retélécharger l’original
                </button>
              </li>
            ))}
          </ul>
        </>
      )}

      <h3>Rapports et exports (période : {periodLabel(periodSelection ?? presetPeriod(period))}, réglable dans Analyses)</h3>
      <p className="muted small">
        {native
          ? 'Enregistrer ouvre le sélecteur de fichiers Android, où tu choisis le dossier et le nom. Partager envoie le fichier à une autre application. Le rapport et le diagnostic se lisent aussi directement ci-dessous.'
          : 'Sur le web, ces boutons téléchargent le fichier dans le navigateur. Le rapport et le diagnostic se lisent aussi directement ci-dessous.'}
      </p>
      <div className="actions">
        {exportButtons('le ZIP analytique', async () => {
          const info = await nativeAppInfo();
          return {
            name: 'vmi-analytique.zip',
            content: analyticCsvBundle(periodRows.rows, {
              exportedAt: new Date(),
              appVersion: info?.versionName ?? null,
              appBuild: info?.versionCode ?? null,
              timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            }),
            type: 'application/zip',
          };
        })}
        {exportButtons('le rapport', async () => ({
          name: 'vmi-rapport.txt', content: makeHumanReport(Date.now()),
          type: 'text/plain;charset=utf-8',
        }))}
        {exportButtons('le diagnostic IA', async () => ({
          name: 'vmi-diagnostic-ia.json', content: diagnosticJson,
          type: 'application/json;charset=utf-8',
        }))}
      </div>
      {humanReport && (
        <details className="fold">
          <summary>Lire le rapport dans Vmi3</summary>
          <pre className="report-preview">{humanReport}</pre>
          <p className="muted small">
            Même contenu que l’export .txt, âge recalculé à l’export : aucun programme du jour ni verdict
            sur mesures fraîches n’y est fabriqué.
          </p>
        </details>
      )}
      {diagnosticJson && (
        <details className="fold">
          <summary>Lire le diagnostic IA dans Vmi3</summary>
          <pre className="report-preview">{diagnosticJson}</pre>
          <p className="muted small">
            Même JSON assaini que l’export, sans payload brut ni archive source.
          </p>
        </details>
      )}

      <h3>Journal des décisions</h3>
      {journalOk === false ? (
        <p className="warning" aria-live="polite">
          Journal des décisions illisible ou non enregistré : export du
          journal et sauvegarde complète bloqués pour ne pas produire
          un fichier présenté complet alors qu’il omettrait le journal.
          Redémarre l’application ; si le message persiste, ne rien
          effacer avant d’avoir exporté le reste.
        </p>
      ) : journalOk === null || !decisionJournal ? (
        <p className="muted small">Chargement du journal des décisions…</p>
      ) : (
        <>
          <p className="muted small">
            {decisionJournal
              ? `${decisionJournal.executions.length} annonce(s) de programme, `
                + `${decisionJournal.lines.length} ligne(s) de créneau, dont `
                + `${decisionJournal.lines.filter((l) => l.reference).length} `
                + 'annonce(s) de référence (calculées au moins 3 h avant le '
                + 'début). Résultats a posteriori : '
                + `${decisionJournal.lines.filter((l) => l.outcome === 'confirme').length} `
                + 'confirmée(s), '
                + `${decisionJournal.lines.filter((l) => l.outcome === 'non_confirme').length} `
                + 'non confirmée(s), '
                + `${decisionJournal.lines.filter((l) => l.outcome === 'absent').length} `
                + 'absente(s) (aucun relevé complet à ±30 min du début, '
                + 'réparable par un téléchargement ultérieur), '
                + `${decisionJournal.lines.filter((l) => l.outcome === 'en_attente').length} `
                + 'en attente.'
              : 'Chargement du journal des décisions…'}
            {(journalDiscarded ?? 0) > 0
              ? ` ${journalDiscarded} entrée(s) invalide(s) écartée(s) à la relecture et comptée(s).`
              : ''}
          </p>
          <div className="actions">
            {decisionJournal && decisionJournalExportFiles(
              decisionJournal, Date.now()).map((file) => (
              native ? (
                <span key={file.name}>
                  <button type="button" disabled={dataBusy || dataLoading}
                    onClick={() => void exportFile(file.name, file.content, file.mime, 'save')}>
                    Enregistrer {file.name.endsWith('.json') ? 'le journal JSON' : 'le journal CSV'}
                  </button>
                  <button type="button" disabled={dataBusy || dataLoading}
                    onClick={() => void exportFile(file.name, file.content, file.mime, 'share')}>
                    Partager {file.name.endsWith('.json') ? 'le journal JSON' : 'le journal CSV'}
                  </button>
                </span>
              ) : (
                <button key={file.name} type="button"
                  disabled={dataBusy || dataLoading}
                  onClick={() => void exportFile(file.name, file.content, file.mime, 'share')}>
                  Télécharger {file.name.endsWith('.json') ? 'le journal JSON' : 'le journal CSV'}
                </button>
              )
            ))}
          </div>
        </>
      )}

      <h3>Sauvegarde</h3>
      <input ref={backupRef} type="file" accept=".json" hidden
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) void onRestore(file);
          e.target.value = '';
        }} />
      <div className="actions">
        {native ? (
          <>
            <button type="button" disabled={backupDisabled}
              onClick={() => void onBackupExport('save')}>
              {dataBusy ? `${dataOperationLabel} en cours…` : 'Enregistrer la sauvegarde'}
            </button>
            <button type="button" disabled={backupDisabled}
              onClick={() => void onBackupExport('share')}>
              Partager la sauvegarde
            </button>
          </>
        ) : (
          <button type="button" disabled={backupDisabled}
            onClick={() => void onBackupExport('share')}>
            {dataBusy ? `${dataOperationLabel} en cours…` : 'Télécharger la sauvegarde'}
          </button>
        )}
        <button type="button" disabled={dataDisabled} onClick={() => backupRef.current?.click()}>
          Restaurer une sauvegarde
        </button>
      </div>
      <p className="muted small">
        Dernier export de sauvegarde abouti ou lancé : {lastBackupExportAt === null
          ? 'aucun export lancé depuis cette installation.'
          : `${new Date(lastBackupExportAt).toLocaleString('fr-FR')} `
            + '(enregistrement confirmé après écriture, partage ou téléchargement seulement lancé : vérifie que le fichier est conservé hors du téléphone).'}
      </p>
      <p className="muted small">
        Stockage local persistant : {persistentStorage === null
          ? 'demande en cours…'
          : persistentStorage === 'persistent' || persistentStorage === 'granted'
            ? 'accordé par le navigateur/WebView.'
            : persistentStorage === 'denied'
              ? 'refusé par le navigateur/WebView.'
              : persistentStorage === 'unsupported'
                ? 'non disponible dans ce navigateur/WebView.'
                : 'demande en échec.'}{' '}
        Même accordé, il ne remplace pas une sauvegarde exportée hors du
        téléphone.
      </p>
      <p className="muted small">
        La VMI ne garde que ~800 relevés : sauvegarde régulièrement.
        Sauvegarde v7 : relevés importés, historique BLE, réglages,
        journal des décisions et fichiers originaux importés inclus
        partiellement si nécessaire pour garder le JSON partageable ;
        toute exclusion d’archive est chiffrée dans le manifeste et le
        message d’export. Restauration compatible Vmi3 v4-v7 et Vmi2
        v1-v3 ; les réglages ne sont restaurés qu’après confirmation,
        le journal des décisions est fusionné sans jamais remplacer
        le journal local.
      </p>
      {dataMessage && <p aria-live="polite">{dataMessage}</p>}

      <h3>Conservation de l’historique BLE</h3>
      <p className="muted small">
        {dataLoading
          ? 'Chargement des données locales… nombre de relevés dans IndexedDB pas encore connu, plafond '
          : `${storedRows.length} relevé(s) dans IndexedDB, plafond `}
        {HISTORY_MAX_ROWS.toLocaleString('fr-FR')} (alerte dès{' '}
        {HISTORY_WARN_ROWS.toLocaleString('fr-FR')}, soit plus de 4 ans au
        rythme actuel). Aucune purge automatique : au plafond, l’app continue
        d’enregistrer et te prévient à chaque transfert. Exporte alors la
        sauvegarde ci-dessus, puis efface manuellement ci-dessous.
      </p>
      {!dataLoading && historyRetentionLevel(storedRows.length) !== 'ok' && (
        <p className="warning" aria-live="polite">
          {historyRetentionLevel(storedRows.length) === 'full'
            ? 'Plafond atteint : télécharge la sauvegarde, puis efface l’historique BLE local.'
            : 'Historique presque plein : télécharge une sauvegarde par prudence.'}
        </p>
      )}
      {history.storageError && (
        <p className="warning" aria-live="polite">{history.storageError}</p>
      )}

      <h3>Effacement</h3>
      <div className="actions">
        <button type="button" className="danger" disabled={dataDisabled || (storedRows.length === 0 && !history.storageError)} onClick={() => {
          // Exactitude (audit) : l'historique BLE n'a PAS d'archive source,
          // contrairement aux imports — ne pas rassurer à tort. La copie
          // locale est la seule ; seuls les ~800 derniers relevés encore
          // dans la VMI sont retéléchargeables.
          if (window.confirm(
            `Effacer définitivement les ${storedRows.length} relevé(s) BLE stockés localement ?\n\n`
            + 'L’historique Bluetooth n’a pas d’archive source : cette copie locale '
            + 'est la seule. Les relevés importés et leurs archives ne sont pas '
            + 'touchés, mais ils ne contiennent pas cet historique. Sans sauvegarde '
            + 'exportée, seuls les ~800 derniers relevés encore dans la VMI '
            + 'pourront être retéléchargés.\n\n'
            + 'Pense à télécharger la sauvegarde ci-dessus avant. Continuer ?')) {
            void onEraseHistory();
          }
        }}>
          Effacer l’historique BLE local
        </button>
        <button type="button" className="danger" disabled={dataDisabled || imported.length === 0} onClick={() => {
          if (window.confirm(
            `Effacer les ${imported.length} relevé(s) importés ? `
            + 'Les fichiers originaux archivés sont conservés : tu pourras les '
            + 'retélécharger puis les réimporter. L’historique BLE n’est pas touché.')) {
            void onEraseImports();
          }
        }}>
          Effacer les imports
        </button>
      </div>
    </section>
  );
}
