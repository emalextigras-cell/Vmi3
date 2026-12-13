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
import androidx.core.app.NotificationCompat;

/**
 * Service de premier plan maintenu pendant le transfert d'historique VMI.
 *
 * <p>Il ne fait que maintenir le processus et afficher une notification
 * persistante : la connexion BLE et la réception des données restent côté
 * WebView/plugin Bluetooth existant. Aucune commande VMI n'est émise ici.</p>
 *
 * <p>Type déclaré au manifest : dataSync (permissions FOREGROUND_SERVICE et
 * FOREGROUND_SERVICE_DATA_SYNC). À démarrer application au premier plan,
 * à arrêter dès la fin (ou l'échec) du transfert. Démarrage et arrêt sont
 * idempotents.</p>
 */
public class HistoryForegroundService extends Service {

    public static final String ACTION_START = "fr.ethiqueettaille.vmi3.action.START_HISTORY_SERVICE";
    public static final String ACTION_STOP = "fr.ethiqueettaille.vmi3.action.STOP_HISTORY_SERVICE";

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
     * Appelé par le système quand la limite de durée du type dataSync est
     * atteinte (Android 15 : 6 h par 24 h ; signature API 35, sans
     * {@code @Override} pour rester compatible avec les API antérieures).
     * On s'arrête proprement plutôt que de laisser le système tuer l'app.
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
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        } else {
            startForeground(NOTIFICATION_ID, notification);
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
