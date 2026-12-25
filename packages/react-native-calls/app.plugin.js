// Expo config plugin: `npx expo install byotalk-react-native-calls` adds it to app.json.
// Options: { cameraPermission?: string, microphonePermission?: string, backgroundAudio?: boolean }
const { AndroidConfig, createRunOncePlugin, withInfoPlist } = require("expo/config-plugins");
const pkg = require("./package.json");
const native = require("./native-config.js");

function withByotalkCalls(config, options) {
  const { cameraPermission, microphonePermission, backgroundAudio } = options || {};
  config = withInfoPlist(config, (c) => {
    const p = c.modResults;
    p.NSCameraUsageDescription = cameraPermission || p.NSCameraUsageDescription || native.ios.NSCameraUsageDescription;
    p.NSMicrophoneUsageDescription = microphonePermission || p.NSMicrophoneUsageDescription || native.ios.NSMicrophoneUsageDescription;
    if (backgroundAudio) p.UIBackgroundModes = [...new Set([...(p.UIBackgroundModes || []), "audio"])];
    return c;
  });
  return AndroidConfig.Permissions.withPermissions(config, native.android);
}

module.exports = createRunOncePlugin(withByotalkCalls, pkg.name, pkg.version);
