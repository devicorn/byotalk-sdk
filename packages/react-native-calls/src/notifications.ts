// Android 13 and newer hide the "Call in progress" notification until the user allows notifications.
import { PermissionsAndroid, Platform } from "react-native";
import type { CallClient } from "byotalk/calls";
import { refreshCall } from "./audio.js";

/** Internal: asks once per app start, when a call is connected, so it does not cover the question for the microphone. */
export function manageNotifications(calls: CallClient) {
  if (Platform.OS !== "android" || Number(Platform.Version) < 33) return;
  let asked = false;
  calls.on("call", (call) => {
    call.on("state", (state) => {
      if (state !== "connected" || asked) return;
      asked = true;
      void ask();
    });
  });
}

async function ask() {
  const permission = PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS;
  try {
    if (!permission || (await PermissionsAndroid.check(permission))) return;
    if ((await PermissionsAndroid.request(permission)) === "granted") refreshCall();
  } catch {
    // The app is in the background. The call works without the notification.
  }
}
