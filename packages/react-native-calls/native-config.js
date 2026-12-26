// The native settings calls need. Used by the Expo config plugin (app.plugin.js) and by setup.js for bare apps.
module.exports = {
  ios: {
    NSCameraUsageDescription: "Allow $(PRODUCT_NAME) to use your camera for video calls",
    NSMicrophoneUsageDescription: "Allow $(PRODUCT_NAME) to use your microphone for calls",
  },
  android: [
    "android.permission.INTERNET",
    "android.permission.ACCESS_NETWORK_STATE",
    "android.permission.CAMERA",
    "android.permission.RECORD_AUDIO",
    "android.permission.MODIFY_AUDIO_SETTINGS",
    "android.permission.BLUETOOTH_CONNECT",
  ],
  // Only with backgroundAudio: Google Play asks each app that has these to explain why.
  androidBackground: {
    permissions: [
      "android.permission.FOREGROUND_SERVICE",
      "android.permission.FOREGROUND_SERVICE_MICROPHONE",
      "android.permission.POST_NOTIFICATIONS", // the user is only asked with askForNotifications
    ],
    service: {
      "android:name": "com.byotalk.calls.CallService",
      "android:exported": "false",
      "android:foregroundServiceType": "microphone",
      "android:stopWithTask": "true",
      "android:label": "Call in progress",
    },
  },
};
