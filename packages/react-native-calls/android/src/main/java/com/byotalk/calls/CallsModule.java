package com.byotalk.calls;

import android.app.Activity;
import android.content.Context;
import android.media.AudioDeviceCallback;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.util.Log;
import android.view.WindowManager;
import com.facebook.react.bridge.Arguments;
import com.facebook.react.bridge.LifecycleEventListener;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.bridge.ReactContextBaseJavaModule;
import com.facebook.react.bridge.ReactMethod;
import com.facebook.react.bridge.WritableArray;
import com.facebook.react.bridge.WritableMap;
import com.facebook.react.modules.core.DeviceEventManagerModule;
import com.facebook.react.jstasks.HeadlessJsTaskConfig;
import com.facebook.react.jstasks.HeadlessJsTaskContext;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** The sound of a call: audio mode and focus, output routing, the screen. Everything runs on the main thread. */
public class CallsModule extends ReactContextBaseJavaModule implements LifecycleEventListener {
    private static final String SPEAKER = "speaker", EARPIECE = "earpiece", WIRED = "wired", BLUETOOTH = "bluetooth";

    private final ReactApplicationContext context;
    private final AudioManager audio;
    private final Handler main = new Handler(Looper.getMainLooper());

    private boolean running, speaker, video, microphone;
    private int modeBefore;
    /** The user's choice; null: automatic. */
    private int jsTask; // 0: none
    private String chosen;
    /** What was asked for last (before Android 12 the system does not tell). */
    private String current;
    private Map<String, AudioDeviceInfo> routes = new LinkedHashMap<>();
    private PowerManager.WakeLock proximity;
    private Object routeListener; // AudioManager.OnCommunicationDeviceChangedListener, Android 12+

    private final AudioDeviceCallback devices = new AudioDeviceCallback() {
        @Override
        public void onAudioDevicesAdded(AudioDeviceInfo[] added) {
            devicesChanged();
        }

        @Override
        public void onAudioDevicesRemoved(AudioDeviceInfo[] removed) {
            devicesChanged();
        }
    };

    private final AudioManager.OnAudioFocusChangeListener focus = change -> {
        // Back from a phone call, which changed the mode and the output.
        if (change == AudioManager.AUDIOFOCUS_GAIN && running) apply();
    };

    CallsModule(ReactApplicationContext context) {
        super(context);
        this.context = context;
        audio = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
        context.addLifecycleEventListener(this);
    }

    @Override
    public String getName() {
        return "ByotalkCalls";
    }

    @ReactMethod
    public void update(boolean speaker, boolean video, boolean microphone) {
        main.post(() -> {
            boolean apply = !running || speaker != this.speaker;
            this.speaker = speaker;
            this.video = video;
            this.microphone = microphone;
            if (!running) start();
            if (apply) apply();
            keepScreenOn(video);
            startService();
        });
    }

    @ReactMethod
    public void setRoute(String route) {
        main.post(() -> {
            if (!running) return;
            chosen = route;
            apply();
        });
    }

    @ReactMethod
    public void stop() {
        main.post(this::end);
    }

    @SuppressWarnings("deprecation") // one call for all Android versions
    private void start() {
        running = true;
        chosen = null;
        modeBefore = audio.getMode();
        routes = findRoutes();
        audio.requestAudioFocus(focus, AudioManager.STREAM_VOICE_CALL, AudioManager.AUDIOFOCUS_GAIN_TRANSIENT);
        audio.registerAudioDeviceCallback(devices, main);
        if (Build.VERSION.SDK_INT >= 31) {
            AudioManager.OnCommunicationDeviceChangedListener l = device -> {
                if (running) report();
            };
            audio.addOnCommunicationDeviceChangedListener(main::post, l);
            routeListener = l;
        }
    }

    @SuppressWarnings("deprecation")
    private void end() {
        if (!running) return;
        running = false;
        audio.unregisterAudioDeviceCallback(devices);
        if (Build.VERSION.SDK_INT >= 31) {
            audio.removeOnCommunicationDeviceChangedListener((AudioManager.OnCommunicationDeviceChangedListener) routeListener);
            audio.clearCommunicationDevice();
        } else {
            sco(false);
            audio.setSpeakerphoneOn(false);
        }
        audio.setMode(modeBefore);
        audio.abandonAudioFocus(focus);
        current = null;
        screenOffAtEar(false);
        keepScreenOn(false);
        CallService.stop(context);
        if (jsTask != 0) HeadlessJsTaskContext.getInstance(context).finishTask(jsTask);
        jsTask = 0;
    }

    /** Keeps the call going in the background: the microphone, and the timers of JavaScript, which React Native stops there. */
    private void startService() {
        if (!microphone || !CallService.start(context) || jsTask != 0 || !context.hasActiveReactInstance()) return;
        jsTask = HeadlessJsTaskContext.getInstance(context).startTask(new HeadlessJsTaskConfig("ByotalkCall", Arguments.createMap(), 0, true));
    }

    private void devicesChanged() {
        if (!running) return;
        Map<String, AudioDeviceInfo> before = routes;
        routes = findRoutes();
        for (String r : Arrays.asList(WIRED, BLUETOOTH)) {
            if (routes.containsKey(r) && !before.containsKey(r)) chosen = r; // just connected: the user wants to use it
        }
        if (chosen != null && !routes.containsKey(chosen)) chosen = null;
        apply();
    }

    @SuppressWarnings("deprecation")
    private void apply() {
        audio.setMode(AudioManager.MODE_IN_COMMUNICATION);
        String route = null;
        for (String r : Arrays.asList(chosen, BLUETOOTH, WIRED, speaker ? SPEAKER : EARPIECE, SPEAKER)) {
            if (r != null && routes.containsKey(r)) {
                route = r;
                break;
            }
        }
        current = route;
        if (Build.VERSION.SDK_INT >= 31) {
            AudioDeviceInfo device = routes.get(route);
            try {
                if (device == null || !audio.setCommunicationDevice(device)) audio.clearCommunicationDevice();
            } catch (IllegalArgumentException e) {
                audio.clearCommunicationDevice(); // disconnected a moment ago
            }
        } else {
            sco(BLUETOOTH.equals(route));
            audio.setSpeakerphoneOn(SPEAKER.equals(route));
        }
        report();
    }

    @SuppressWarnings("deprecation")
    private void sco(boolean on) {
        if (on == audio.isBluetoothScoOn()) return;
        try {
            if (on) audio.startBluetoothSco();
            else audio.stopBluetoothSco();
            audio.setBluetoothScoOn(on);
        } catch (RuntimeException e) {
            Log.w("ByotalkCalls", "Bluetooth", e); // some phones throw when Bluetooth is off
        }
    }

    private Map<String, AudioDeviceInfo> findRoutes() {
        List<AudioDeviceInfo> all = Build.VERSION.SDK_INT >= 31
                ? audio.getAvailableCommunicationDevices()
                : Arrays.asList(audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS));
        Map<String, AudioDeviceInfo> found = new LinkedHashMap<>();
        for (AudioDeviceInfo d : all) {
            String r = routeOf(d);
            if (r != null && !found.containsKey(r)) found.put(r, d);
        }
        if (found.containsKey(WIRED)) found.remove(EARPIECE); // the plug replaces it
        return found;
    }

    private static String routeOf(AudioDeviceInfo device) {
        switch (device.getType()) {
            case AudioDeviceInfo.TYPE_BUILTIN_SPEAKER:
                return SPEAKER;
            case AudioDeviceInfo.TYPE_BUILTIN_EARPIECE:
                return EARPIECE;
            case AudioDeviceInfo.TYPE_WIRED_HEADSET:
            case AudioDeviceInfo.TYPE_WIRED_HEADPHONES:
            case AudioDeviceInfo.TYPE_USB_HEADSET:
            case AudioDeviceInfo.TYPE_USB_DEVICE:
                return WIRED;
            case AudioDeviceInfo.TYPE_BLUETOOTH_SCO:
            case AudioDeviceInfo.TYPE_HEARING_AID:
            case AudioDeviceInfo.TYPE_BLE_HEADSET:
                return BLUETOOTH;
            default:
                return null;
        }
    }

    /** Tells JavaScript where the sound plays. Connecting Bluetooth takes a while and can fail, so ask the system. */
    private void report() {
        String route = current;
        if (Build.VERSION.SDK_INT >= 31) {
            AudioDeviceInfo device = audio.getCommunicationDevice();
            String actual = device == null ? null : routeOf(device);
            if (actual != null) route = actual;
        }
        screenOffAtEar(EARPIECE.equals(route));
        WritableArray list = Arguments.createArray();
        for (String r : routes.keySet()) list.pushString(r);
        WritableMap state = Arguments.createMap();
        state.putString("route", route);
        state.putArray("routes", list);
        if (context.hasActiveReactInstance()) {
            context.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter.class).emit("ByotalkCallAudio", state);
        }
    }

    private void screenOffAtEar(boolean on) {
        if (proximity == null) {
            PowerManager pm = (PowerManager) context.getSystemService(Context.POWER_SERVICE);
            if (!on || !pm.isWakeLockLevelSupported(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK)) return;
            proximity = pm.newWakeLock(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK, "byotalk:call");
            proximity.setReferenceCounted(false);
        }
        if (on) proximity.acquire();
        else if (proximity.isHeld()) proximity.release(PowerManager.RELEASE_FLAG_WAIT_FOR_NO_PROXIMITY);
    }

    private boolean screenOn;

    private void keepScreenOn(boolean on) {
        Activity activity = context.getCurrentActivity();
        if (activity == null || (!on && !screenOn)) return; // never clear a flag that the app set itself
        screenOn = on;
        if (on) activity.getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        else activity.getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
    }

    @Override
    public void onHostResume() {
        main.post(() -> {
            if (!running) return;
            keepScreenOn(video); // the activity can be a new one
            startService(); // refused before if the call began in the background
        });
    }

    @Override
    public void onHostPause() {}

    @Override
    public void onHostDestroy() {}

    /** The app reloads or closes: no JavaScript is left to end the call. */
    @Override
    public void invalidate() {
        context.removeLifecycleEventListener(this);
        main.post(this::end);
        super.invalidate();
    }
}
