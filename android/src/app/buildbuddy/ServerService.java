package app.buildbuddy;

// Keeps Build Buddy's server running on the tablet while the app is open or briefly left (a
// foreground service, so Android doesn't stop it to save memory in the middle of a build).

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;

public class ServerService extends Service {
    private static OnTablet tablet;
    private PowerManager.WakeLock wake;

    static synchronized OnTablet tablet(Context c) {
        if (tablet == null) tablet = new OnTablet(c);
        return tablet;
    }

    static void start(Context c, String token) {
        if (token != null) tablet(c).setToken(token);
        Intent i = new Intent(c, ServerService.class);
        if (Build.VERSION.SDK_INT >= 26) c.startForegroundService(i); else c.startService(i);
    }

    static void restart(Context c) {
        OnTablet t = tablet(c);
        t.stop();
        start(c, null);
    }

    static void stop(Context c) {
        c.stopService(new Intent(c, ServerService.class));
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int id) {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        Notification.Builder b;
        if (Build.VERSION.SDK_INT >= 26) {
            nm.createNotificationChannel(new NotificationChannel("bb", "Build Buddy", NotificationManager.IMPORTANCE_LOW));
            b = new Notification.Builder(this, "bb");
        } else {
            b = new Notification.Builder(this);
        }
        Notification n = b.setContentTitle("Build Buddy is running")
            .setSmallIcon(getApplicationInfo().icon)
            .setOngoing(true)
            .build();
        startForeground(1, n);
        if (wake == null) {
            wake = ((PowerManager) getSystemService(POWER_SERVICE)).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "buildbuddy:server");
            wake.setReferenceCounted(false);
        }
        wake.acquire(6 * 60 * 60 * 1000L);
        tablet(this).start();
        watchNetwork();
        return START_STICKY;
    }

    // When the Wi-Fi changes, the Linux side gets the new DNS servers (each new Claude run reads them).
    private android.net.ConnectivityManager.NetworkCallback netWatch;

    private void watchNetwork() {
        if (netWatch != null) return;
        android.net.ConnectivityManager cm = (android.net.ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE);
        netWatch = new android.net.ConnectivityManager.NetworkCallback() {
            @Override public void onAvailable(android.net.Network n) { tablet(ServerService.this).writeResolvConf(); }
            @Override public void onLinkPropertiesChanged(android.net.Network n, android.net.LinkProperties lp) { tablet(ServerService.this).writeResolvConf(); }
        };
        try { cm.registerDefaultNetworkCallback(netWatch); } catch (Exception e) { netWatch = null; }
    }

    @Override
    public void onDestroy() {
        if (netWatch != null) {
            try { ((android.net.ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE)).unregisterNetworkCallback(netWatch); } catch (Exception ignored) {}
            netWatch = null;
        }
        tablet(this).stop();
        if (wake != null && wake.isHeld()) wake.release();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent i) { return null; }
}
