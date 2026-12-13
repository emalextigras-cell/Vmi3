package fr.ethiqueettaille.vmi3;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import android.util.Log;
import androidx.core.app.NotificationCompat;

/**
 * Service de premier plan maintenu pendant le transfert d'historique VMI.
 *
 * <p>Il ne fait que maintenir le processus et afficher une notification
 * persistante : la connexion BLE et la réception des données restent côté
 * WebView/plugin Bluetooth existant. Aucune commande VMI n'est émise ici.</p>
 *
 * <p>Type déclaré au manifest : connectedDevice (permissions
 * FOREGROUND_SERVICE et FOREGROUND_SERVICE_CONNECTED_DEVICE). Android 14+
 * (targetSdk 35) exige en plus, au moment de {@code startForeground()}, un
 * prérequis d'exécution : ici BLUETOOTH_CONNECT (ou BLUETOOTH_SCAN)
 * accordée. C'est garanti par le flux applicatif — le service n'est
 * démarré que lorsque le transfert d'historique est en cours, donc VMI
 * connectée en BLE, permission nécessairement accordée. Si la permission
 * a été révoquée entre-temps, {@code startForeground()} lève
 * {@link SecurityException} : elle est interceptée, journalisée, et le
 * service s'arrête proprement (le transfert continue sans maintien de
 * processus) au lieu de crasher l'application. À démarrer application au
 * premier plan, à arrêter dès la fin (ou l'échec) du transfert. Démarrage
 * et arrêt sont idempotents.</p>
 */
public class HistoryForegroundService extends Service {

    public static final String ACTION_START = "fr.ethiqueettaille.vmi3.action.START_HISTORY_SERVICE";
    public static final String ACTION_STOP = "fr.ethiqueettaille.vmi3.action.STOP_HISTORY_SERVICE";

    private static final String TAG = "Vmi3HistoryService";
    private static final String CHANNEL_ID = "vmi3_history_transfer";
    private static final int NOTIFICATION_ID = 1001;

    private static volatile boolean running = false;

    public static boolean isRunning() {
        return running;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        // startForeground au plus tôt : un service démarré via
        // startForegroundService doit l'appeler rapidement, même si un
        // arrêt arrive juste après.
        startForegroundWithNotification();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            stopForegroundAndSelf();
            return START_NOT_STICKY;
        }
        // Idempotent : un second démarrage réaffiche la même notification.
        startForegroundWithNotification();
        // Pas de redémarrage automatique : sans le processus/WebView, le
        // transfert BLE n'existe plus, la notification n'aurait plus de sens.
        return START_NOT_STICKY;
    }

    @Override
    public void onDestroy() {
        running = false;
        stopForegroundCompat();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    /**
     * Filet de sécurité : le type connectedDevice n'a pas de limite de
     * durée (contrairement à dataSync, 6 h/24 h sous Android 15), donc le
     * système ne devrait jamais appeler ceci. Si une future version
     * d'Android le faisait (signature API 35, sans {@code @Override} pour
     * rester compatible avec les API antérieures), on s'arrête proprement
     * plutôt que de laisser le système tuer l'app.
     */
    public void onTimeout(int startId, int fgsType) {
        stopForegroundAndSelf();
    }

    /** Variante de {@link #onTimeout(int, int)} des API intermédiaires. */
    public void onTimeout(int startId) {
        stopForegroundAndSelf();
    }

    private void startForegroundWithNotification() {
        createNotificationChannel();
        Notification notification = buildNotification();
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(
                    NOTIFICATION_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE
                );
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
        } catch (SecurityException e) {
            // Android 14+ : prérequis du type connectedDevice non rempli
            // (BLUETOOTH_CONNECT/BLUETOOTH_SCAN révoquée) ou permission de
            // type manquante. Échec propre journalisé, pas de crash : le
            // transfert continue sans maintien de processus.
            Log.w(TAG, "Service de transfert non démarré (permission Bluetooth ?)", e);
            running = false;
            stopSelf();
            return;
        }
        running = true;
    }

    private void stopForegroundAndSelf() {
        running = false;
        stopForegroundCompat();
        stopSelf();
    }

    private void stopForegroundCompat() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            stopForeground(STOP_FOREGROUND_REMOVE);
        } else {
            stopForeground(true);
        }
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return;
        }
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager == null || manager.getNotificationChannel(CHANNEL_ID) != null) {
            return;
        }
        NotificationChannel channel = new NotificationChannel(
            CHANNEL_ID,
            "Transfert d'historique VMI",
            NotificationManager.IMPORTANCE_LOW
        );
        channel.setDescription("Notification affichée pendant la réception de l'historique de la VMI.");
        channel.setShowBadge(false);
        manager.createNotificationChannel(channel);
    }

    private Notification buildNotification() {
        Intent openApp = new Intent(this, MainActivity.class);
        openApp.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent pendingIntent = PendingIntent.getActivity(
            this,
            0,
            openApp,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
        return new NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_launcher)
            .setContentTitle("Vmi3 — transfert d'historique")
            .setContentText("Réception de l'historique de la VMI en cours. Ne fermez pas l'application.")
            .setContentIntent(pendingIntent)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .build();
    }
}
