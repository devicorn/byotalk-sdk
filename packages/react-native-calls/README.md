# byotalk-react-native-calls

Voice and video calls for React Native apps that use [ByoTalk](https://byotalk.com). It adds the native WebRTC code, the camera and microphone permissions, a video view and hooks to [`byotalk`](https://www.npmjs.com/package/byotalk).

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
| `useCall(call)` | `{ state, info, participants, localMedia }`; renders again on every change |
| `<CallVideo participant source objectFit mirror zOrder />` | Shows the camera (default) or `source="screen"` of a participant |
| Everything in `byotalk/calls` | `Call`, `CallClient`, `Participant` and the other types |

The complete call API is in the [calls guide](https://byotalk.com/docs/calls).

## Options (Expo)

```json
["byotalk-react-native-calls", {
  "cameraPermission": "Used for video calls with our team",
  "microphonePermission": "Used for calls with our team",
  "backgroundAudio": true
}]
```

`backgroundAudio` lets the sound of a running call continue on iOS while the app is in the background.

## Limits

- There is no CallKit, ConnectionService or VoIP push. A closed app shows a normal notification, not the native incoming call screen.
- There is no switch between speaker and earpiece.
