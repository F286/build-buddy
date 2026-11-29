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
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        tablet(this).stop();
        if (wake != null && wake.isHeld()) wake.release();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent i) { return null; }
}
