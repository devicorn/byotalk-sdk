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
};
