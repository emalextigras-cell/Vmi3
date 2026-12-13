import type { RefObject } from 'react';
import type { VmiBleSession } from '../../ble/session';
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
import { aiDiagnostic, analyticCsv, makeBackup, textReport } from '../../domain/reports';
import {
  base64ToBuffer, getArchive, saveImportedRecords, type SourceArchive,
} from '../../domain/storage';
import { Card, download } from '../common';

const formatDate = (t: number): string => new Date(t).toLocaleDateString('fr-FR');
const formatSize = (bytes: number): string => (bytes >= 1024 * 1024
  ? `${(bytes / (1024 * 1024)).toFixed(1).replace('.', ',')} Mo`
  : `${Math.round(bytes / 1024)} Ko`);

export function DonneesTab({
  session, history, storedRows, imported, setImported, archives, importReport,
  dataMessage, setDataMessage, period, periodRows, periodAnalysis, weekly,
  fileRef, backupRef, onImport, onRestore, importing, overview, periodSelection,
}: {
  session: VmiBleSession; history: HistorySnapshot;
  storedRows: HistorySnapshot['store']['rows']; imported: VmiRecord[];
  setImported: (records: VmiRecord[]) => void;
  archives: Omit<SourceArchive, 'base64'>[]; importReport: ImportReport | null;
  dataMessage: string | null; setDataMessage: (m: string | null) => void;
  period: PeriodId; periodRows: { rows: PreparedRow[]; quality: QualityReport };
  periodAnalysis: PeriodAnalysis; weekly: WeeklyDiagnostic;
  fileRef: RefObject<HTMLInputElement | null>;
  backupRef: RefObject<HTMLInputElement | null>;
  onImport: (file: File) => Promise<void>; onRestore: (file: File) => Promise<void>;
  importing: boolean;
  /**
   * Vue d'ensemble globale (`buildDataOverview` dans App, sur les
   * relevés éligibles fusionnés). Sans elle, la section affiche ce que
   * les props actuelles permettent, étiqueté comme partiel/période.
   */
  overview?: DataOverview | undefined;
  /** Période complète pour le libellé des exports ; repli sur `period`. */
  periodSelection?: PeriodSelection | undefined;
}): React.JSX.Element {
  const quality = overview?.quality ?? periodRows.quality;
  const qualityScope = overview?.quality
    ? 'toutes données éligibles' : 'période sélectionnée';
  const coverage = quality.total > 0 ? coverageEntries(quality) : [];
  const importedRange = recordsTimeRange(imported);
  const archivesSize = archives.reduce((sum, archive) => sum + archive.size, 0);
  const lastArchiveAt = archives.length
    ? Math.max(...archives.map((archive) => archive.importedAt)) : null;
  const noLocalData = !overview && storedRows.length === 0
    && imported.length === 0 && archives.length === 0;

  return (
    <section role="tabpanel" aria-label="Données">
      <h3>Vue d’ensemble des données</h3>
      {noLocalData && (
        <p className="muted">
          Aucune donnée locale pour le moment : télécharge l’historique BLE
          ou importe un export VMI+.
        </p>
      )}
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
        <p className="muted">Aucun relevé dans ce périmètre : qualité indisponible.</p>
      ) : (
        <>
          <p className="muted">
            {quality.total} relevés · {quality.usablePairs} paires exploitables ·{' '}
            {quality.placeholders} placeholder(s) suspect(s) · {quality.spikes} pic(s)
            isolé(s) · {quality.implausible} valeur(s) implausible(s) exclue(s) par champ.
          </p>
          {coverage.length > 0 && (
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
          )}
          <p className="muted small">
            Couverture : part des relevés où le champ est présent et non
            exclu (placeholder/pic/implausible) ; les valeurs brutes ne
            sont jamais réécrites.
          </p>
        </>
      )}

      <h3>Importer un export VMI+</h3>
      <p className="muted small">
        CSV ou XLSX. Le fichier original est archivé tel quel (SHA-256)
        avant parsing ; les doublons contradictoires sont exclus, jamais
        tranchés arbitrairement.
      </p>
      <input ref={fileRef} type="file" accept=".csv,.xlsx" hidden
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) void onImport(file);
          e.target.value = '';
        }} />
      <div className="actions">
        <button type="button" className="primary" disabled={importing} onClick={() => fileRef.current?.click()}>
          {importing ? 'Import en cours…' : 'Importer CSV / XLSX'}
        </button>
      </div>
      {importReport && (
        <p aria-live="polite">
          {importReport.fileName} : {importReport.imported} relevé(s) importé(s)
          sur {importReport.totalRows} ligne(s), {importReport.invalid} invalide(s).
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
                <button type="button" className="chip" onClick={() => {
                  void getArchive(archive.sha256).then((full) => {
                    if (full) void download(full.fileName, base64ToBuffer(full.base64),
                      'application/octet-stream');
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
      <div className="actions">
        <button type="button" disabled={periodRows.rows.length === 0}
          onClick={() => void download('vmi-analytique.csv', analyticCsv(periodRows.rows),
            'text/csv;charset=utf-8')}>
          CSV analytique
        </button>
        <button type="button" disabled={periodRows.rows.length === 0}
          onClick={() => void download('vmi-rapport.md',
            textReport(periodRows.rows, periodRows.quality, periodAnalysis, weekly.statement),
            'text/markdown;charset=utf-8')}>
          Rapport texte
        </button>
        <button type="button" disabled={periodRows.rows.length === 0}
          onClick={() => void download('vmi-diagnostic-ia.json',
            aiDiagnostic(periodRows.rows, periodRows.quality, periodAnalysis),
            'application/json;charset=utf-8')}>
          Diagnostic IA (JSON assaini)
        </button>
      </div>

      <h3>Sauvegarde</h3>
      <p className="muted small">
        La VMI ne garde que ~800 relevés : sauvegarde régulièrement.
        Restauration compatible Vmi3 v4 et Vmi2 v1-v3.
      </p>
      <input ref={backupRef} type="file" accept=".json" hidden
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) void onRestore(file);
          e.target.value = '';
        }} />
      <div className="actions">
        <button type="button" onClick={() => void download(
          `vmi3-sauvegarde-${new Date().toISOString().slice(0, 10)}.json`,
          JSON.stringify(makeBackup(
            imported, storedRows.map((r) => r.line), history.store.header), null, 2),
          'application/json;charset=utf-8')}>
          Télécharger la sauvegarde
        </button>
        <button type="button" onClick={() => backupRef.current?.click()}>
          Restaurer une sauvegarde
        </button>
      </div>
      {dataMessage && <p aria-live="polite">{dataMessage}</p>}

      <h3>Effacement</h3>
      <div className="actions">
        <button type="button" disabled={storedRows.length === 0} onClick={() => {
          if (window.confirm('Effacer l’historique BLE local ? Les archives sources sont conservées.')) {
            session.clearHistory();
          }
        }}>
          Effacer l’historique BLE local
        </button>
        <button type="button" disabled={imported.length === 0} onClick={() => {
          if (window.confirm('Effacer les relevés importés ? Les archives sources sont conservées.')) {
            setImported([]);
            void saveImportedRecords([]).then((ok) => {
              if (!ok) setDataMessage('Effacement non enregistré localement : les imports peuvent réapparaître au redémarrage.');
            });
          }
        }}>
          Effacer les imports
        </button>
      </div>
    </section>
  );
}
