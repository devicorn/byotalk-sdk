package com.byotalk.calls;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import android.util.Log;

/**
 * Keeps the microphone on while the app is in the background. Opt-in: it runs only in apps whose manifest declares it
 * (the config plugin does with backgroundAudio), because Google Play asks every app that does to explain why.
 */
public class CallService extends Service {
    private static final String CHANNEL = "byotalk_call";
    private static final int ID = 0x62796f; // any number the app does not use

    /** False if the app does not declare the service, or Android refuses it. */
    static boolean start(Context context) {
        try {
            context.getPackageManager().getServiceInfo(new ComponentName(context, CallService.class), 0);
        } catch (PackageManager.NameNotFoundException e) {
            return false; // not declared
        }
        try {
            // Not startForegroundService(): that one crashes the app if startForeground() is then refused.
            context.startService(new Intent(context, CallService.class));
            return true;
        } catch (RuntimeException e) {
            Log.w("ByotalkCalls", "The call stops in the background", e); // the app is already there
            return false;
        }
    }

    static void stop(Context context) {
        context.stopService(new Intent(context, CallService.class));
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        try {
            if (Build.VERSION.SDK_INT >= 30) startForeground(ID, notification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE);
            else startForeground(ID, notification());
        } catch (RuntimeException e) {
            Log.w("ByotalkCalls", "The call stops in the background", e); // no microphone permission, or not allowed now
            stopSelf();
        }
        return START_NOT_STICKY;
    }

    @SuppressWarnings("deprecation") // the builder for Android 7
    private Notification notification() {
        PackageManager pm = getPackageManager();
        CharSequence text;
        try {
            text = pm.getServiceInfo(new ComponentName(this, CallService.class), 0).loadLabel(pm);
        } catch (PackageManager.NameNotFoundException e) {
            text = "";
        }
        Notification.Builder b;
        if (Build.VERSION.SDK_INT >= 26) {
            getSystemService(NotificationManager.class).createNotificationChannel(new NotificationChannel(CHANNEL, text, NotificationManager.IMPORTANCE_LOW));
            b = new Notification.Builder(this, CHANNEL);
        } else {
            b = new Notification.Builder(this);
        }
        Intent open = pm.getLaunchIntentForPackage(getPackageName());
        if (open != null) b.setContentIntent(PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE));
        if (Build.VERSION.SDK_INT >= 31) b.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE);
        return b.setSmallIcon(android.R.drawable.stat_sys_phone_call)
                .setContentTitle(getApplicationInfo().loadLabel(pm))
                .setContentText(text)
                .setCategory(Notification.CATEGORY_CALL)
                .setOngoing(true)
                .build();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
