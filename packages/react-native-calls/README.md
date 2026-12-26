# byotalk-react-native-calls

Voice and video calls for React Native apps that use [ByoTalk](https://byotalk.com). It adds the native WebRTC code, the camera and microphone permissions, the switch between speaker, earpiece and headset, a video view and hooks to [`byotalk`](https://www.npmjs.com/package/byotalk).

## Install

### Expo SDK 54 or later

```bash
npx expo install byotalk byotalk-react-native-calls
npx expo run:ios   # or: npx expo run:android, or an EAS build
```

The install command also adds the config plugin to `app.json`. Calls contain native code, so they do not work in Expo Go.

### Expo SDK 52 and 53

These versions find native code only in packages that your app lists itself, so add `react-native-webrtc` too:

```bash
npx expo install byotalk byotalk-react-native-calls react-native-webrtc
npx expo run:ios   # or: npx expo run:android
```

### React Native CLI

```bash
npm i byotalk byotalk-react-native-calls react-native-webrtc
npx byotalk-react-native-calls   # adds the permissions to Info.plist and AndroidManifest.xml
cd ios && pod install
```

You can run the setup command again at any time: it only adds what is missing.

## Use

```tsx
import { useEffect, useState } from "react";
import { Button, View } from "react-native";
import { createChat } from "byotalk/react-native";
import { CallVideo, createCalls, useCall, useCurrentCall } from "byotalk-react-native-calls";

const chat = createChat({ env: "env_…", token: getToken });

export function CallScreen() {
  const [calls] = useState(() => createCalls(chat));
  useEffect(() => void chat.connect(), []);

  const call = useCurrentCall(calls); // incoming, outgoing or active
  const view = useCall(call);
  if (!call || !view) return null;

  return (
    <View style={{ flex: 1 }}>
      {view.participants.map((p) => (
        <CallVideo key={p.userId} participant={p} style={{ flex: 1 }} />
      ))}
      {view.state === "incoming" && <Button title="Accept" onPress={() => call.accept()} />}
      <Button title="End" onPress={() => (view.state === "incoming" ? call.decline() : call.leave())} />
    </View>
  );
}
```

Start a call with `await calls.start(conversationId, { video: true })`. The app asks for the camera and microphone at that moment.

| Export | What it does |
|---|---|
| `createCalls(chat, options?)` | Makes the call client. Create one per signed-in chat, right after `createChat()` |
| `useCurrentCall(calls)` | The call to show on screen, or `null` |
| `useCall(call)` | `{ state, presence, info, participants, localMedia }`; renders again on every change. `presence` is `"waiting"` (nobody else yet), `"together"` or `"alone"` (the others left) |
| `<CallVideo participant source objectFit mirror zOrder />` | Shows the camera (default) or `source="screen"` of a participant |
| `useCallAudio()` | `{ route, routes, setRoute }`: where the sound plays, and the outputs to choose from |
| `setAudioRoute(route)` | The same choice outside React. `null` goes back to automatic |
| Everything in `byotalk/calls` | `Call`, `CallClient`, `Participant` and the other types |

The complete call API is in the [calls guide](https://byotalk.com/docs/calls).

## Sound

The package starts the phone's call audio with each call and gives it back at the end. You do not need `react-native-incall-manager`; remove it, or set `audio: "off"`.

- A connected headset (Bluetooth, wired or USB) is used first. Without one, sound plays on the loudspeaker while somebody shows video, and in the earpiece in a voice call.
- When a headset connects during a call, sound moves to it. When it disconnects, sound goes back to the automatic output.
- The screen goes dark at the ear, and stays on during video.

For an app whose voice calls are hands-free, such as calls with an AI agent, make the loudspeaker the default:

```ts
createCalls(chat, { audio: "speaker" }); // "auto" (default), "speaker", "earpiece" or "off"
```

A speaker button:

```tsx
const { route, routes, setRoute } = useCallAudio();
// route: "speaker", "earpiece", "wired", "bluetooth", or null without a call
<Button title={`Sound: ${route}`} onPress={() => setRoute(routes[(routes.indexOf(route!) + 1) % routes.length])} />
```

With `"off"`, your app controls the audio itself, for example together with CallKit.

## When the others are gone

A group call goes on for a person who is alone in it. Set a time in milliseconds after which this device leaves by itself. It counts only after somebody else was in the call, stops when they come back, and does not count while this device reconnects:

```ts
createCalls(chat, { leaveWhenAlone: 40_000 }); // off by default
```

## Options (Expo)

```json
["byotalk-react-native-calls", {
  "cameraPermission": "Used for video calls with our team",
  "microphonePermission": "Used for calls with our team",
  "backgroundAudio": true,
  "backgroundAudioText": "Call in progress"
}]
```

`backgroundAudio` keeps a running call alive while the app is in the background. On iOS it adds the `audio` background mode. On Android it adds a foreground service with a notification, whose text is `backgroundAudioText`. JavaScript timers keep running during the call, so the connection stays up with the screen off. Google Play then asks you to declare the microphone foreground service in the Play Console. On Android 13 and later the notification shows only if the app may send notifications; the call continues without it. If your app does not ask for that permission itself, let the package ask once per app start, when a call connects:

```ts
createCalls(chat, { askForNotifications: true }); // off by default
```

React Native CLI: add `audio` to `UIBackgroundModes` in `Info.plist`, and this to `AndroidManifest.xml`:

```xml
<uses-permission android:name="android.permission.FOREGROUND_SERVICE" />
<uses-permission android:name="android.permission.FOREGROUND_SERVICE_MICROPHONE" />
<uses-permission android:name="android.permission.POST_NOTIFICATIONS" />

<application>
  <service
    android:name="com.byotalk.calls.CallService"
    android:exported="false"
    android:foregroundServiceType="microphone"
    android:stopWithTask="true"
    android:label="Call in progress" />
</application>
```

## Limits

- There is no CallKit, ConnectionService or VoIP push. A closed app shows a normal notification, not the native incoming call screen.
