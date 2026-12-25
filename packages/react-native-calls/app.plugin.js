// Expo config plugin: `npx expo install byotalk-react-native-calls` adds it to app.json.
// Options: { cameraPermission?: string, microphonePermission?: string, backgroundAudio?: boolean, backgroundAudioText?: string }
const { AndroidConfig, createRunOncePlugin, withAndroidManifest, withInfoPlist } = require("expo/config-plugins");
const pkg = require("./package.json");
const native = require("./native-config.js");

function withByotalkCalls(config, options) {
  const { cameraPermission, microphonePermission, backgroundAudio, backgroundAudioText } = options || {};
  config = withInfoPlist(config, (c) => {
    const p = c.modResults;
    p.NSCameraUsageDescription = cameraPermission || p.NSCameraUsageDescription || native.ios.NSCameraUsageDescription;
    p.NSMicrophoneUsageDescription = microphonePermission || p.NSMicrophoneUsageDescription || native.ios.NSMicrophoneUsageDescription;
    if (backgroundAudio) p.UIBackgroundModes = [...new Set([...(p.UIBackgroundModes || []), "audio"])];
    return c;
  });
  if (!backgroundAudio) return AndroidConfig.Permissions.withPermissions(config, native.android);
  const { permissions, service } = native.androidBackground;
  config = withAndroidManifest(config, (c) => {
    const app = AndroidConfig.Manifest.getMainApplicationOrThrow(c.modResults);
    const others = (app.service || []).filter((s) => s.$["android:name"] !== service["android:name"]);
    app.service = [...others, { $: { ...service, "android:label": backgroundAudioText || service["android:label"] } }];
    return c;
  });
  return AndroidConfig.Permissions.withPermissions(config, [...native.android, ...permissions]);
}

module.exports = createRunOncePlugin(withByotalkCalls, pkg.name, pkg.version);
