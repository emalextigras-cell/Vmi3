import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { bufferToBase64 } from '../domain/storage';

/** Pont vers le plugin Android local Vmi3Native (voir android/.../Vmi3NativePlugin.java). */
export interface Vmi3NativePlugin {
  getAppInfo(): Promise<{ versionCode: number; versionName: string }>;
  downloadAndInstall(options: { url: string; expectedVersionCode: number }): Promise<{ launched: true }>;
  startHistoryService(): Promise<{ running: true; notificationPermission: boolean }>;
  stopHistoryService(): Promise<{ running: false }>;
  shareFile(options: { fileName: string; base64: string; mimeType: string }):
    Promise<{ shared: true; fileName: string }>;
  saveFile(options: { fileName: string; base64: string; mimeType: string }):
    Promise<{ saved: boolean; cancelled?: boolean; fileName: string }>;
  addListener(
    eventName: 'updateProgress',
    listener: (event: { percent: number; bytesDownloaded: number; totalBytes: number }) => void,
  ): Promise<PluginListenerHandle>;
}

const plugin = registerPlugin<Vmi3NativePlugin>('Vmi3Native');

export const isNative = (): boolean => Capacitor.isNativePlatform();

export async function nativeAppInfo(): Promise<{ versionCode: number; versionName: string } | null> {
  if (!isNative()) return null;
  try { return await plugin.getAppInfo(); } catch { return null; }
}

export async function nativeDownloadAndInstall(
  url: string,
  expectedVersionCode: number,
  onProgress: (percent: number) => void,
): Promise<void> {
  const handle = await plugin.addListener('updateProgress', (event) => {
    if (event.percent >= 0) onProgress(event.percent);
  });
  try {
    await plugin.downloadAndInstall({ url, expectedVersionCode });
  } finally {
    await handle.remove().catch(() => undefined);
  }
}

export async function nativeHistoryService(start: boolean): Promise<void> {
  if (!isNative()) return;
  try {
    if (start) await plugin.startHistoryService();
    else await plugin.stopHistoryService();
  } catch { /* le transfert continue sans service : l'avertissement UI reste affiché */ }
}

/** Message visible quand le partage Android échoue (jamais silencieux). */
export function shareErrorMessage(name: string, error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error);
  return `Export de ${name} échoué : le partage Android n’a pas abouti`
    + `${detail ? ` (${detail})` : ''}. Rien n’a été enregistré : réessaie, `
    + 'ou choisis une autre application de destination.';
}

/**
 * Export via le sélecteur de partage Android ; false = pas en natif,
 * repli téléchargement web. En natif, un échec du plugin est PROPAGÉ
 * (pas de repli blob, inopérant dans la WebView) : l'appelant doit le
 * montrer à l'utilisateur.
 */
export async function nativeShareFile(
  name: string,
  content: string | ArrayBuffer,
  mimeType: string,
): Promise<boolean> {
  if (!isNative()) return false;
  const buffer = typeof content === 'string'
    ? new TextEncoder().encode(content).buffer as ArrayBuffer
    : content;
  await plugin.shareFile({ fileName: name, base64: bufferToBase64(buffer), mimeType });
  return true;
}


export type NativeSaveResult = 'saved' | 'cancelled';

/** Message visible quand l'enregistrement Android échoue (jamais silencieux). */
export function saveErrorMessage(name: string, error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error);
  return `Enregistrement de ${name} échoué`
    + `${detail ? ` (${detail})` : ''}. Rien n’a été enregistré : réessaie, `
    + 'ou choisis un autre dossier.';
}

/**
 * Enregistrement via le sélecteur de fichiers Android (SAF) ; false = pas
 * en natif. L'annulation dans le sélecteur est un résultat normal, distinct
 * d'un échec. Les autres erreurs sont propagées à l'appelant.
 */
export async function nativeSaveFile(
  name: string,
  content: string | ArrayBuffer,
  mimeType: string,
): Promise<NativeSaveResult | false> {
  if (!isNative()) return false;
  const buffer = typeof content === 'string'
    ? new TextEncoder().encode(content).buffer as ArrayBuffer
    : content;
  const result = await plugin.saveFile({
    fileName: name, base64: bufferToBase64(buffer), mimeType,
  });
  return result.saved ? 'saved' : 'cancelled';
}
