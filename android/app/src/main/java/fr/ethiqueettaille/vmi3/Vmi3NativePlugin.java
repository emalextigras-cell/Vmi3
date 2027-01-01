package fr.ethiqueettaille.vmi3;

import android.Manifest;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.content.pm.SigningInfo;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.util.Base64;
import android.util.Log;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URISyntaxException;
import java.net.URL;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import java.security.MessageDigest;
import java.util.Comparator;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Plugin Capacitor local de Vmi3 (Android uniquement).
 *
 * <p>API JavaScript (registerPlugin('Vmi3Native') ou Capacitor.Plugins.Vmi3Native) :</p>
 * <ul>
 *   <li>getAppInfo() -&gt; Promise&lt;{versionCode: number, versionName: string}&gt;</li>
 *   <li>downloadAndInstall({url: string, expectedVersionCode: number}) -&gt; Promise&lt;{launched: true}&gt; ;
 *       événements 'updateProgress' {percent: number, bytesDownloaded: number,
 *       totalBytes: number} (percent et totalBytes valent -1 si la taille est inconnue)</li>
 *   <li>startHistoryService() -&gt; Promise&lt;{running: true, notificationPermission: boolean}&gt;</li>
 *   <li>stopHistoryService() -&gt; Promise&lt;{running: false}&gt;</li>
 *   <li>shareFile({fileName: string, base64: string, mimeType: string})
 *       -&gt; Promise&lt;{shared: true, fileName: string}&gt;</li>
 *   <li>saveFile({fileName: string, base64: string, mimeType: string})
 *       -&gt; Promise&lt;{saved: boolean, cancelled?: boolean, fileName: string}&gt;
 *       via le sélecteur de fichiers Android (SAF), sans permission de stockage</li>
 * </ul>
 *
 * <p>Aucune commande VMI n'est émise ici : ce plugin ne fait que de la mise à
 * jour applicative, du maintien de processus pendant un transfert
 * d'historique (le BLE reste côté WebView/plugin existant) et du partage
 * d'exports.</p>
 */
@CapacitorPlugin(name = "Vmi3Native")
public class Vmi3NativePlugin extends Plugin {

    /** Taille maximale acceptée pour un APK de mise à jour (100 Mio). */
    private static final long MAX_APK_BYTES = 100L * 1024L * 1024L;
    /** Taille maximale acceptée pour un fichier partagé (32 Mio décodés). */
    private static final long MAX_SHARE_BYTES = 32L * 1024L * 1024L;
    private static final int MAX_REDIRECTS = 5;
    private static final int NOTIFICATION_PERMISSION_REQUEST = 4711;

    /**
     * Seuls hôtes autorisés pour le téléchargement de mise à jour : les
     * releases GitHub et leurs CDN de redirection. Toute autre URL (et tout
     * http en clair) est refusée, y compris après redirection.
     */
    private static final Set<String> ALLOWED_UPDATE_HOSTS = new HashSet<>(
        Arrays.asList("github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com")
    );

    private final ExecutorService downloadExecutor = Executors.newSingleThreadExecutor();
    private final ExecutorService shareExecutor = Executors.newSingleThreadExecutor();
    private final AtomicBoolean downloadInProgress = new AtomicBoolean(false);
    private final AtomicBoolean saveInProgress = new AtomicBoolean(false);
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    // ------------------------------------------------------------------ info

    @PluginMethod
    public void getAppInfo(PluginCall call) {
        try {
            Context context = getContext();
            PackageInfo info = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
            long versionCode = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
                ? info.getLongVersionCode()
                : info.versionCode;
            JSObject result = new JSObject();
            result.put("versionCode", versionCode);
            result.put("versionName", info.versionName != null ? info.versionName : "");
            call.resolve(result);
        } catch (PackageManager.NameNotFoundException e) {
            call.reject("Impossible de lire la version de l'application.", "APP_INFO_FAILED", e);
        }
    }

    // ------------------------------------------------- mise à jour (APK)

    @PluginMethod
    public void downloadAndInstall(PluginCall call) {
        final String url = call.getString("url");
        // Pas call.getLong : Capacitor livre 163 comme Integer et getLong
        // rend alors null. ExpectedVersionCode accepte Integer et Long,
        // refuse tout le reste (voir son test).
        final Long expectedVersionCode = ExpectedVersionCode.parse(
            call.getData().opt("expectedVersionCode")
        );
        if (expectedVersionCode == null) {
            call.reject("Version attendue de la mise à jour manquante, installation annulée.", "INVALID_APK");
            return;
        }
        try {
            validateUpdateUrl(url);
        } catch (NativeException e) {
            call.reject(e.getMessage(), e.code);
            return;
        }

        // Échouer avant de télécharger si l'installation depuis cette app
        // n'est pas autorisée : on ouvre directement le bon écran de réglages.
        if (!canInstallPackages()) {
            openUnknownSourcesSettings();
            call.reject(
                "Autorisez Vmi3 à installer des applications dans l'écran de réglages qui vient de s'ouvrir, puis relancez la mise à jour.",
                "INSTALL_PERMISSION"
            );
            return;
        }

        if (!downloadInProgress.compareAndSet(false, true)) {
            call.reject("Un téléchargement de mise à jour est déjà en cours.", "ALREADY_IN_PROGRESS");
            return;
        }

        downloadExecutor.execute(() -> {
            boolean installerLaunched = false;
            try {
                File apk = downloadApk(url);
                verifyApkIdentity(apk, expectedVersionCode);
                // Le verrou reste posé pendant que l'installeur système
                // est ouvert : il n'est libéré qu'au retour de son
                // activité (installerResult), donc aucun second
                // téléchargement ni second installeur en séquence, et
                // un nouvel essai reste possible après annulation.
                launchInstaller(call, apk);
                installerLaunched = true;
            } catch (NativeException e) {
                call.reject(e.getMessage(), e.code);
            } catch (Exception e) {
                call.reject("Échec de la mise à jour : " + safeMessage(e), "DOWNLOAD_FAILED", e);
            } finally {
                if (!installerLaunched) downloadInProgress.set(false);
            }
        });
    }

    private boolean canInstallPackages() {
        return Build.VERSION.SDK_INT < Build.VERSION_CODES.O
            || getContext().getPackageManager().canRequestPackageInstalls();
    }

    private void openUnknownSourcesSettings() {
        Context context = getContext();
        Intent intent = new Intent(
            Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
            Uri.parse("package:" + context.getPackageName())
        );
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            context.startActivity(intent);
        } catch (ActivityNotFoundException e) {
            Intent fallback = new Intent(Settings.ACTION_SETTINGS);
            fallback.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            try {
                context.startActivity(fallback);
            } catch (ActivityNotFoundException ignored) {
                // Le message de rejet explique déjà quoi autoriser.
            }
        }
    }

    /**
     * Valide une URL de mise à jour : HTTPS uniquement, hôte GitHub autorisé,
     * pas d'identifiants embarqués, port standard. Renvoie l'URL parsée.
     */
    private URL validateUpdateUrl(String raw) throws NativeException {
        if (raw == null || raw.trim().isEmpty()) {
            throw new NativeException("URL de mise à jour manquante.", "INVALID_URL");
        }
        final URI uri;
        try {
            uri = new URI(raw.trim());
        } catch (URISyntaxException e) {
            throw new NativeException("URL de mise à jour invalide.", "INVALID_URL");
        }
        return validateUpdateUri(uri);
    }

    private URL validateUpdateUri(URI uri) throws NativeException {
        String scheme = uri.getScheme();
        if (scheme == null || !"https".equalsIgnoreCase(scheme)) {
            throw new NativeException(
                "URL de mise à jour refusée : seul HTTPS est autorisé.",
                "INVALID_URL"
            );
        }
        if (uri.getUserInfo() != null) {
            throw new NativeException("URL de mise à jour refusée : identifiants embarqués interdits.", "INVALID_URL");
        }
        int port = uri.getPort();
        if (port != -1 && port != 443) {
            throw new NativeException("URL de mise à jour refusée : port non standard.", "INVALID_URL");
        }
        String host = uri.getHost();
        if (host == null || !ALLOWED_UPDATE_HOSTS.contains(host.toLowerCase(Locale.ROOT))) {
            throw new NativeException(
                "URL de mise à jour refusée : seuls les téléchargements GitHub sont autorisés.",
                "HOST_NOT_ALLOWED"
            );
        }
        try {
            return uri.toURL();
        } catch (Exception e) {
            throw new NativeException("URL de mise à jour invalide.", "INVALID_URL");
        }
    }

    private File downloadApk(String initialUrl) throws IOException, NativeException {
        URL current = validateUpdateUrl(initialUrl);
        for (int redirect = 0; redirect <= MAX_REDIRECTS; redirect++) {
            HttpURLConnection connection = (HttpURLConnection) current.openConnection();
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(15000);
            connection.setReadTimeout(30000);
            connection.setRequestProperty("User-Agent", "Vmi3-Android-Updater");
            connection.setRequestProperty("Accept", "application/vnd.android.package-archive, application/octet-stream");
            try {
                int status = connection.getResponseCode();
                if (status == HttpURLConnection.HTTP_MOVED_PERM
                    || status == HttpURLConnection.HTTP_MOVED_TEMP
                    || status == HttpURLConnection.HTTP_SEE_OTHER
                    || status == 307
                    || status == 308) {
                    String location = connection.getHeaderField("Location");
                    if (location == null || location.trim().isEmpty()) {
                        throw new NativeException(
                            "Redirection de téléchargement sans destination.",
                            "DOWNLOAD_FAILED"
                        );
                    }
                    // Chaque redirection est revalidée (HTTPS + hôte GitHub).
                    final URI next;
                    try {
                        next = new URI(current.toString()).resolve(location.trim());
                    } catch (URISyntaxException e) {
                        throw new NativeException("Redirection de téléchargement invalide.", "INVALID_URL");
                    }
                    current = validateUpdateUri(next);
                    continue;
                }
                if (status != HttpURLConnection.HTTP_OK) {
                    throw new NativeException(
                        "Le serveur de mise à jour a répondu HTTP " + status + ".",
                        "DOWNLOAD_FAILED"
                    );
                }
                long totalBytes = connection.getContentLength();
                if (totalBytes > MAX_APK_BYTES) {
                    throw new NativeException(
                        "Mise à jour refusée : fichier trop volumineux (plus de 100 Mio).",
                        "TOO_LARGE"
                    );
                }
                try (InputStream input = connection.getInputStream()) {
                    return writeApkToCache(input, totalBytes);
                }
            } finally {
                connection.disconnect();
            }
        }
        throw new NativeException("Trop de redirections pendant le téléchargement.", "DOWNLOAD_FAILED");
    }

    private File writeApkToCache(InputStream input, long totalBytes) throws IOException, NativeException {
        File dir = new File(getContext().getCacheDir(), "updates");
        if (!dir.exists() && !dir.mkdirs()) {
            throw new IOException("Impossible de créer le dossier de cache des mises à jour.");
        }
        File part = new File(dir, "vmi3-update.apk.part");
        File apk = new File(dir, "vmi3-update.apk");
        if (part.exists() && !part.delete()) {
            throw new IOException("Impossible de nettoyer l'ancien téléchargement partiel.");
        }

        long downloaded = 0;
        int lastPercent = -2;
        byte[] magic = new byte[4];
        int magicLength = 0;
        byte[] buffer = new byte[64 * 1024];
        try (FileOutputStream output = new FileOutputStream(part)) {
            int read;
            while ((read = input.read(buffer)) != -1) {
                if (magicLength < magic.length) {
                    int toCopy = Math.min(magic.length - magicLength, read);
                    System.arraycopy(buffer, 0, magic, magicLength, toCopy);
                    magicLength += toCopy;
                }
                downloaded += read;
                if (downloaded > MAX_APK_BYTES) {
                    throw new NativeException(
                        "Mise à jour refusée : fichier trop volumineux (plus de 100 Mio).",
                        "TOO_LARGE"
                    );
                }
                output.write(buffer, 0, read);
                int percent = totalBytes > 0 ? (int) Math.min(100, downloaded * 100 / totalBytes) : -1;
                if (percent != lastPercent) {
                    lastPercent = percent;
                    emitUpdateProgress(percent, downloaded, totalBytes);
                }
            }
            output.flush();
        } catch (IOException | NativeException e) {
            // Ne jamais laisser un .part susceptible d'être confondu avec un APK.
            if (part.exists() && !part.delete()) {
                // Nettoyage best effort : le prochain téléchargement réessaiera.
            }
            throw e;
        }

        // Un APK est une archive ZIP : vérifier la signature PK\x03\x04.
        if (magicLength < 4 || magic[0] != 0x50 || magic[1] != 0x4B || magic[2] != 0x03 || magic[3] != 0x04) {
            if (part.exists() && !part.delete()) {
                // Nettoyage best effort.
            }
            throw new NativeException(
                "Le fichier téléchargé n'est pas un APK valide, installation annulée.",
                "INVALID_APK"
            );
        }

        if (apk.exists() && !apk.delete()) {
            throw new IOException("Impossible de remplacer l'ancien APK en cache.");
        }
        if (!part.renameTo(apk)) {
            throw new IOException("Impossible de finaliser l'APK téléchargé.");
        }
        emitUpdateProgress(100, downloaded, totalBytes > 0 ? totalBytes : downloaded);
        return apk;
    }

    private void emitUpdateProgress(int percent, long bytesDownloaded, long totalBytes) {
        mainHandler.post(() -> {
            JSObject data = new JSObject();
            data.put("percent", percent);
            data.put("bytesDownloaded", bytesDownloaded);
            data.put("totalBytes", totalBytes);
            notifyListeners("updateProgress", data);
        });
    }


    /**
     * Refuse avant l'installeur tout APK qui n'est pas exactement la mise
     * à jour attendue : même paquet que l'application installée,
     * versionCode attendu et supérieur, mêmes certificats de signature.
     */
    private void verifyApkIdentity(File apk, long expectedVersionCode) throws NativeException {
        Context context = getContext();
        PackageManager pm = context.getPackageManager();
        int flags = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
            ? PackageManager.GET_SIGNING_CERTIFICATES
            : PackageManager.GET_SIGNATURES;
        PackageInfo archive = pm.getPackageArchiveInfo(apk.getAbsolutePath(), flags);
        if (archive == null || archive.packageName == null) {
            throw new NativeException(
                "Le fichier téléchargé n'est pas un APK lisible, installation annulée.",
                "INVALID_APK"
            );
        }
        if (!context.getPackageName().equals(archive.packageName)) {
            throw new NativeException(
                "Mise à jour refusée : le paquet téléchargé (" + archive.packageName
                    + ") n'est pas Vmi3 (" + context.getPackageName() + ").",
                "INVALID_APK"
            );
        }
        long archiveVersion = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
            ? archive.getLongVersionCode() : archive.versionCode;
        if (archiveVersion != expectedVersionCode) {
            throw new NativeException(
                "Mise à jour refusée : version téléchargée " + archiveVersion
                    + ", version attendue " + expectedVersionCode + ".",
                "INVALID_APK"
            );
        }
        try {
            PackageInfo installed = pm.getPackageInfo(context.getPackageName(), flags);
            long installedVersion = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
                ? installed.getLongVersionCode() : installed.versionCode;
            if (archiveVersion <= installedVersion) {
                throw new NativeException(
                    "Mise à jour refusée : la version téléchargée n'est pas plus récente que la version installée.",
                    "INVALID_APK"
                );
            }
            Set<String> installedSigners = signerDigests(installed);
            Set<String> archiveSigners = signerDigests(archive);
            if (installedSigners.isEmpty() || !installedSigners.equals(archiveSigners)) {
                throw new NativeException(
                    "Mise à jour refusée : la signature de l'APK ne correspond pas à l'application installée.",
                    "INVALID_APK"
                );
            }
        } catch (PackageManager.NameNotFoundException e) {
            throw new NativeException(
                "Impossible de vérifier l'identité de l'application installée, installation annulée.",
                "INVALID_APK"
            );
        }
    }

    private Set<String> signerDigests(PackageInfo info) throws NativeException {
        Signature[] signatures;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            SigningInfo signingInfo = info.signingInfo;
            signatures = signingInfo == null ? null
                : signingInfo.hasMultipleSigners()
                    ? signingInfo.getApkContentsSigners()
                    : signingInfo.getSigningCertificateHistory();
        } else {
            signatures = info.signatures;
        }
        Set<String> digests = new HashSet<>();
        if (signatures == null) return digests;
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            for (Signature signature : signatures) {
                if (signature == null) continue;
                byte[] hash = digest.digest(signature.toByteArray());
                StringBuilder hex = new StringBuilder(hash.length * 2);
                for (byte b : hash) hex.append(String.format(Locale.ROOT, "%02x", b));
                digests.add(hex.toString());
            }
        } catch (Exception e) {
            throw new NativeException(
                "Impossible de vérifier la signature de la mise à jour, installation annulée.",
                "INVALID_APK"
            );
        }
        return digests;
    }

    private void launchInstaller(PluginCall call, File apk) throws NativeException {
        // Revérifier : l'autorisation a pu être retirée pendant le téléchargement.
        if (!canInstallPackages()) {
            openUnknownSourcesSettings();
            throw new NativeException(
                "Autorisez Vmi3 à installer des applications dans l'écran de réglages qui vient de s'ouvrir, puis relancez la mise à jour.",
                "INSTALL_PERMISSION"
            );
        }
        Context context = getContext();
        Uri uri = FileProvider.getUriForFile(context, context.getPackageName() + ".fileprovider", apk);
        Intent intent = new Intent(Intent.ACTION_VIEW);
        intent.setDataAndType(uri, "application/vnd.android.package-archive");
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        // ClipData assure la propagation du droit de lecture à l'installeur.
        intent.setClipData(ClipData.newRawUri("", uri));
        try {
            // startActivityForResult : le résultat revient quand
            // l'installeur se ferme (annulation comprise), ce qui
            // libère le verrou dans installerResult.
            mainHandler.post(() -> {
                try {
                    startActivityForResult(call, intent, "installerResult");
                } catch (Exception e) {
                    downloadInProgress.set(false);
                    call.reject(
                        "Aucun installeur de paquets disponible sur cet appareil.",
                        "NO_INSTALLER", e);
                }
            });
        } catch (ActivityNotFoundException e) {
            throw new NativeException(
                "Aucun installeur de paquets disponible sur cet appareil.",
                "NO_INSTALLER"
            );
        }
    }

    @ActivityCallback
    private void installerResult(PluginCall call, ActivityResult result) {
        downloadInProgress.set(false);
        if (call == null) return;
        JSObject launched = new JSObject();
        launched.put("launched", true);
        call.resolve(launched);
    }

    // --------------------------------------- service de transfert historique

    @PluginMethod
    public void startHistoryService(PluginCall call) {
        Context context = getContext();
        // Android 14+ : le type connectedDevice du service exige, au moment
        // du démarrage, BLUETOOTH_CONNECT (ou BLUETOOTH_SCAN) accordée. Le
        // flux normal le garantit (transfert lancé VMI connectée), mais si
        // la permission a été révoquée, échouer proprement et le
        // journaliser plutôt que laisser startForeground() lever une
        // SecurityException dans le service. Le transfert continue alors
        // sans maintien de processus (le JS avale ce rejet).
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE
            && ContextCompat.checkSelfPermission(context, Manifest.permission.BLUETOOTH_CONNECT)
                != PackageManager.PERMISSION_GRANTED
            && ContextCompat.checkSelfPermission(context, Manifest.permission.BLUETOOTH_SCAN)
                != PackageManager.PERMISSION_GRANTED) {
            Log.w(
                "Vmi3HistoryService",
                "Service de transfert non démarré : permission Bluetooth non accordée."
            );
            call.reject(
                "Service de transfert non démarré : permission Bluetooth non accordée.",
                "BLUETOOTH_PERMISSION"
            );
            return;
        }
        boolean notificationPermission = Build.VERSION.SDK_INT < 33
            || ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS)
                == PackageManager.PERMISSION_GRANTED;
        if (!notificationPermission) {
            Activity activity = getActivity();
            // Demande non bloquante, une seule fois : le service démarre dans
            // tous les cas, seule la visibilité de la notification en dépend,
            // et un refus ne doit pas faire réapparaître le dialogue à chaque
            // transfert.
            android.content.SharedPreferences prefs =
                context.getSharedPreferences("vmi3_native", Context.MODE_PRIVATE);
            if (activity != null && !prefs.getBoolean("notification_permission_requested", false)) {
                prefs.edit().putBoolean("notification_permission_requested", true).apply();
                ActivityCompat.requestPermissions(
                    activity,
                    new String[] { Manifest.permission.POST_NOTIFICATIONS },
                    NOTIFICATION_PERMISSION_REQUEST
                );
            }
        }
        Intent intent = new Intent(context, HistoryForegroundService.class);
        intent.setAction(HistoryForegroundService.ACTION_START);
        try {
            ContextCompat.startForegroundService(context, intent);
        } catch (RuntimeException e) {
            // Inclut ForegroundServiceStartNotAllowedException (API 31+) si
            // l'app n'est pas au premier plan au moment de l'appel.
            call.reject(
                "Impossible de démarrer le service de transfert : lancez le transfert avec l'application au premier plan.",
                "SERVICE_START_FAILED",
                e
            );
            return;
        }
        JSObject result = new JSObject();
        result.put("running", true);
        result.put("notificationPermission", notificationPermission);
        call.resolve(result);
    }

    @PluginMethod
    public void stopHistoryService(PluginCall call) {
        // Idempotent : arrêter un service non démarré est sans effet.
        Intent intent = new Intent(getContext(), HistoryForegroundService.class);
        getContext().stopService(intent);
        JSObject result = new JSObject();
        result.put("running", false);
        call.resolve(result);
    }

    // ------------------------------------------------------- partage export

    @PluginMethod
    public void shareFile(PluginCall call) {
        final String fileName = sanitizeFileName(call.getString("fileName"));
        final String mimeType = sanitizeMimeType(call.getString("mimeType"));
        String base64 = call.getString("base64");
        if (base64 == null || base64.trim().isEmpty()) {
            call.reject("Aucune donnée à partager.", "INVALID_DATA");
            return;
        }
        base64 = stripDataUriPrefix(base64.trim());
        // Borner avant décodage pour éviter une allocation démesurée.
        long maxBase64Length = ((MAX_SHARE_BYTES + 2) / 3) * 4 + 4096;
        if (base64.length() > maxBase64Length) {
            call.reject("Fichier trop volumineux pour le partage (plus de 32 Mio).", "TOO_LARGE");
            return;
        }
        final String payload = base64;
        shareExecutor.execute(() -> {
            try {
                final byte[] bytes;
                try {
                    bytes = Base64.decode(payload, Base64.DEFAULT);
                } catch (IllegalArgumentException e) {
                    call.reject("Données de partage illisibles (base64 invalide).", "INVALID_DATA", e);
                    return;
                }
                if (bytes.length == 0) {
                    call.reject("Aucune donnée à partager.", "INVALID_DATA");
                    return;
                }
                if (bytes.length > MAX_SHARE_BYTES) {
                    call.reject("Fichier trop volumineux pour le partage (plus de 32 Mio).", "TOO_LARGE");
                    return;
                }
                File dir = new File(getContext().getCacheDir(), "shared");
                if (!dir.exists() && !dir.mkdirs()) {
                    throw new IOException("Impossible de créer le dossier de cache de partage.");
                }
                cleanupSharedCache(dir, fileName);
                // Le nom est sanitisé (basename sans séparateur) : aucun
                // chemin fourni par le JS ne peut sortir de ce dossier.
                File file = new File(dir, fileName);
                try (FileOutputStream output = new FileOutputStream(file)) {
                    output.write(bytes);
                }
                openShareSheet(file, fileName, mimeType, call);
            } catch (IOException e) {
                call.reject("Échec de la préparation du partage : " + safeMessage(e), "SHARE_FAILED", e);
            }
        });
    }

    /**
     * Enregistrement choisi par l'utilisateur via Storage Access Framework.
     * Aucune permission de stockage : Android donne accès uniquement au
     * document créé dans le sélecteur. L'annulation résout saved=false.
     */
    @PluginMethod
    public void saveFile(PluginCall call) {
        final String fileName = sanitizeFileName(call.getString("fileName"));
        final String mimeType = sanitizeMimeType(call.getString("mimeType"));
        String base64 = call.getString("base64");
        if (base64 == null || base64.trim().isEmpty()) {
            call.reject("Aucune donnée à enregistrer.", "INVALID_DATA");
            return;
        }
        base64 = stripDataUriPrefix(base64.trim());
        long maxBase64Length = ((MAX_SHARE_BYTES + 2) / 3) * 4 + 4096;
        if (base64.length() > maxBase64Length) {
            call.reject("Fichier trop volumineux pour l'enregistrement (plus de 32 Mio).", "TOO_LARGE");
            return;
        }
        if (!saveInProgress.compareAndSet(false, true)) {
            call.reject("Un enregistrement est déjà en cours.", "ALREADY_IN_PROGRESS");
            return;
        }
        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType(mimeType);
        intent.putExtra(Intent.EXTRA_TITLE, fileName);
        try {
            startActivityForResult(call, intent, "saveFileResult");
        } catch (ActivityNotFoundException e) {
            saveInProgress.set(false);
            call.reject("Aucun sélecteur de fichiers disponible sur cet appareil.", "NO_FILE_PICKER", e);
        } catch (Exception e) {
            saveInProgress.set(false);
            call.reject("Impossible d'ouvrir le sélecteur de fichiers : " + safeMessage(e), "SAVE_FAILED", e);
        }
    }

    @ActivityCallback
    private void saveFileResult(PluginCall call, ActivityResult result) {
        if (call == null) {
            saveInProgress.set(false);
            return;
        }
        final String fileName = sanitizeFileName(call.getString("fileName"));
        try {
            Intent data = result.getData();
            Uri uri = data != null ? data.getData() : null;
            if (result.getResultCode() != Activity.RESULT_OK || uri == null) {
                JSObject cancelled = new JSObject();
                cancelled.put("saved", false);
                cancelled.put("cancelled", true);
                cancelled.put("fileName", fileName);
                saveInProgress.set(false);
                call.resolve(cancelled);
                return;
            }
            String base64 = call.getString("base64");
            if (base64 == null || base64.trim().isEmpty()) {
                saveInProgress.set(false);
                call.reject("Aucune donnée à enregistrer.", "INVALID_DATA");
                return;
            }
            final byte[] bytes;
            try {
                bytes = Base64.decode(stripDataUriPrefix(base64.trim()), Base64.DEFAULT);
            } catch (IllegalArgumentException e) {
                saveInProgress.set(false);
                call.reject("Données à enregistrer illisibles (base64 invalide).", "INVALID_DATA", e);
                return;
            }
            if (bytes.length == 0) {
                saveInProgress.set(false);
                call.reject("Aucune donnée à enregistrer.", "INVALID_DATA");
                return;
            }
            if (bytes.length > MAX_SHARE_BYTES) {
                saveInProgress.set(false);
                call.reject("Fichier trop volumineux pour l'enregistrement (plus de 32 Mio).", "TOO_LARGE");
                return;
            }
            // Écriture hors thread principal : un dossier lent ne doit pas
            // figer l'interface. "wt" tronque un document existant choisi.
            shareExecutor.execute(() -> {
                try (OutputStream output = getContext().getContentResolver().openOutputStream(uri, "wt")) {
                    if (output == null) {
                        throw new IOException("Android n'a pas ouvert le fichier choisi en écriture.");
                    }
                    output.write(bytes);
                    output.flush();
                    JSObject saved = new JSObject();
                    saved.put("saved", true);
                    saved.put("fileName", fileName);
                    call.resolve(saved);
                } catch (IOException | SecurityException e) {
                    call.reject("Échec de l'écriture du fichier choisi : " + safeMessage(e), "SAVE_FAILED", e);
                } finally {
                    saveInProgress.set(false);
                }
            });
        } catch (Exception e) {
            saveInProgress.set(false);
            call.reject("Échec de l'enregistrement : " + safeMessage(e), "SAVE_FAILED", e);
        }
    }


    /**
     * Nettoyage borné du cache de partage : exports de plus de 7 jours
     * supprimés, au plus 20 fichiers conservés au total, fichier en
     * cours de préparation compris. Le fichier courant n'est jamais
     * supprimé ici.
     */
    private void cleanupSharedCache(File dir, String currentFileName) {
        File[] files = dir.listFiles();
        if (files == null) return;
        long cutoff = System.currentTimeMillis() - 7L * 24L * 60L * 60L * 1000L;
        // Tri décroissant par date, sans Comparator.comparingLong
        // (API 24) : minSdk 23, lint CI en erreur le 1er janv. 2027.
        Arrays.sort(files, new Comparator<File>() {
            @Override
            public int compare(File a, File b) {
                return Long.compare(b.lastModified(), a.lastModified());
            }
        });
        // Le fichier courant compte dans les 20 : sinon on gardait
        // 20 autres fichiers plus le courant, soit 21 au total.
        int kept = 0;
        for (File file : files) {
            if (!file.isFile()) continue;
            if (file.getName().equals(currentFileName)) { kept++; continue; }
            kept++;
            if ((file.lastModified() < cutoff || kept > 20) && !file.delete()) {
                Log.w("Vmi3Native", "Ancien export partagé non nettoyé : " + file.getName());
            }
        }
    }

    private void openShareSheet(File file, String fileName, String mimeType, PluginCall call) {
        Context context = getContext();
        Uri uri = FileProvider.getUriForFile(context, context.getPackageName() + ".fileprovider", file);
        Intent send = new Intent(Intent.ACTION_SEND);
        send.setType(mimeType);
        send.putExtra(Intent.EXTRA_STREAM, uri);
        send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        send.setClipData(ClipData.newRawUri("", uri));
        final Intent chooser = Intent.createChooser(send, "Partager l'export");
        chooser.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);

        Runnable launch = () -> {
            try {
                Activity activity = getActivity();
                if (activity != null && !activity.isFinishing()) {
                    activity.startActivity(chooser);
                } else {
                    chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    context.startActivity(chooser);
                }
                JSObject result = new JSObject();
                result.put("shared", true);
                result.put("fileName", fileName);
                call.resolve(result);
            } catch (ActivityNotFoundException e) {
                call.reject("Aucune application disponible pour partager ce fichier.", "NO_SHARE_TARGET", e);
            }
        };
        if (Looper.myLooper() == Looper.getMainLooper()) {
            launch.run();
        } else {
            mainHandler.post(launch);
        }
    }

    private String stripDataUriPrefix(String value) {
        if (value.startsWith("data:")) {
            int comma = value.indexOf(',');
            if (comma >= 0 && value.substring(0, comma).contains(";base64")) {
                return value.substring(comma + 1);
            }
        }
        return value;
    }

    private String sanitizeFileName(String raw) {
        if (raw == null || raw.trim().isEmpty()) {
            return "export";
        }
        String name = raw.trim();
        int separator = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
        if (separator >= 0) {
            name = name.substring(separator + 1);
        }
        name = name.replaceAll("[^A-Za-z0-9._-]", "_");
        while (name.startsWith(".")) {
            name = name.substring(1);
        }
        while (name.endsWith(".")) {
            name = name.substring(0, name.length() - 1);
        }
        if (name.isEmpty()) {
            return "export";
        }
        if (name.length() > 128) {
            int dot = name.lastIndexOf('.');
            String extension = dot > 0 && name.length() - dot <= 11 ? name.substring(dot) : "";
            name = name.substring(0, 128 - extension.length()) + extension;
        }
        return name;
    }

    private String sanitizeMimeType(String raw) {
        if (raw == null) {
            return "application/octet-stream";
        }
        String mime = raw.trim().toLowerCase(Locale.ROOT);
        int semicolon = mime.indexOf(';');
        if (semicolon >= 0) {
            mime = mime.substring(0, semicolon).trim();
        }
        if (mime.matches("[a-z0-9!#$&^_.+-]+/[a-z0-9!#$&^_.+-]+")) {
            return mime;
        }
        return "application/octet-stream";
    }

    private String safeMessage(Exception e) {
        String message = e.getMessage();
        return message != null && !message.trim().isEmpty() ? message : e.getClass().getSimpleName();
    }

    /** Erreur métier avec code stable exposé au JavaScript. */
    private static class NativeException extends Exception {
        private static final long serialVersionUID = 1L;

        final String code;

        NativeException(String message, String code) {
            super(message);
            this.code = code;
        }
    }
}
