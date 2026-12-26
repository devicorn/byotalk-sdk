// byotalk-react-native-calls: byotalk/calls with WebRTC wired up, a video view and hooks.
import { createElement, useEffect, useReducer, useState, type ReactElement } from "react";
import { NativeModules, type ViewProps } from "react-native";
import type { Chat } from "byotalk";
import { CallClient, type Call, type CallInfo, type CallOptions, type CallPresence, type CallState, type Participant } from "byotalk/calls";
import { manageAudio, type CallAudio } from "./audio.js";
import { manageNotifications } from "./notifications.js";

export { setAudioRoute, useCallAudio, type AudioRoute, type AudioState, type CallAudio } from "./audio.js";

interface NativeStream {
  toURL(): string;
  release(releaseTracks?: boolean): void;
}
interface WebRTC {
  registerGlobals(): void;
  mediaDevices: NonNullable<CallOptions["mediaDevices"]>;
  MediaStream: new (tracks: MediaStreamTrack[]) => NativeStream;
  RTCView: Parameters<typeof createElement>[0];
}

declare const require: (id: string) => unknown;

let webrtc: WebRTC | null = null;

/** Loaded on first use, so an app without the native module (Expo Go) still starts and gets a clear error here. */
function loadWebRTC(): WebRTC {
  if (webrtc) return webrtc;
  if (!NativeModules.WebRTCModule) {
    throw new Error(
      "Calls need native code that is not in this app build. Expo: calls do not work in Expo Go, make a development build " +
        "(npx expo run:ios or npx expo run:android). React Native CLI: npm i react-native-webrtc, run pod install in ios/, and rebuild the app.",
    );
  }
  const m = require("react-native-webrtc") as WebRTC;
  m.registerGlobals();
  return (webrtc = m);
}

export interface NativeCallOptions extends CallOptions {
  /** Where sound plays when no headset is connected. Default "auto": loudspeaker while there is video, else the earpiece. */
  audio?: CallAudio;
  /**
   * Android 13 and newer: ask for permission to show the "Call in progress" notification, once the first call is
   * connected. For apps with the plugin option `backgroundAudio`. Default false: the app asks by itself, or not at all.
   */
  askForNotifications?: boolean;
}

/**
 * Calls for a signed-in chat. Make one per chat, right after createChat(): it receives incoming calls.
 * Same API as `CallClient` from `byotalk/calls`; WebRTC, permission prompts and sound output are handled.
 */
export function createCalls(chat: Chat, { audio = "auto", askForNotifications = false, ...options }: NativeCallOptions = {}): CallClient {
  const { mediaDevices } = loadWebRTC();
  const calls = new CallClient(chat, { mediaDevices, ...options });
  manageAudio(calls, audio);
  if (askForNotifications && audio !== "off") manageNotifications(calls);
  return calls;
}

export interface CallVideoProps extends ViewProps {
  /** Whose video to show. */
  participant: Participant | null | undefined;
  /** Default "camera". */
  source?: "camera" | "screen";
  /** Default "cover". */
  objectFit?: "cover" | "contain";
  /** Default: only your own front camera is mirrored. */
  mirror?: boolean;
  /** Stacking order of overlapping videos: 0 behind, 1 in front (your own small preview). */
  zOrder?: number;
}

/** Shows a participant's camera or screen. Renders nothing while there is no video. Sound plays without a view. */
export function CallVideo({ participant, source = "camera", mirror, objectFit = "cover", ...view }: CallVideoProps): ReactElement | null {
  const track = (source === "screen" ? participant?.screenTrack : participant?.videoTrack) ?? null;
  const [shown, setShown] = useState<{ track: MediaStreamTrack; url: string } | null>(null);
  useEffect(() => {
    if (!track) return;
    const stream = new (loadWebRTC().MediaStream)([track]);
    setShown({ track, url: stream.toURL() });
    return () => stream.release(false); // the call owns the track
  }, [track]);
  if (!track || shown?.track !== track) return null;
  const front = !!participant?.isLocal && source === "camera" && track.getSettings().facingMode !== "environment";
  return createElement(loadWebRTC().RTCView, { ...view, streamURL: shown.url, objectFit, mirror: mirror ?? front } as object);
}

export interface CallView {
  state: CallState;
  /** Whether somebody else is in the call: "waiting" (nobody yet), "together" or "alone" (all of them left). */
  presence: CallPresence;
  info: CallInfo;
  participants: Participant[];
  localMedia: Call["localMedia"];
}

/** Re-renders when the call changes. Returns null without a call. */
export function useCall(call: Call | null | undefined): CallView | null {
  const [, render] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (!call) return;
    const off = [call.on("state", render), call.on("participants", render), call.on("updated", render)];
    render(); // changes between render and this effect
    return () => off.forEach((f) => f());
  }, [call]);
  return call ? { state: call.state, presence: call.presence, info: call.info, participants: call.participants, localMedia: call.localMedia } : null;
}

/** The call to show on screen: ringing here, started here or answered here. Null when there is none. */
export function useCurrentCall(calls: CallClient | null | undefined): Call | null {
  const [call, setCall] = useState<Call | null>(null);
  useEffect(() => {
    if (!calls) return;
    let current: Call | null = null;
    const offs = new Set<() => void>();
    const live: Call[] = [];
    const pick = () => {
      const next = calls.active ?? live.at(-1) ?? null;
      if (next !== current) setCall((current = next));
    };
    const add = (c: Call) => {
      if (c.state === "ended" || live.includes(c)) return;
      live.push(c);
      offs.add(
        c.on("state", (s) => {
          if (s === "ended") live.splice(live.indexOf(c), 1);
          pick();
        }),
      );
      pick();
    };
    offs.add(calls.on("call", add));
    if (calls.active) add(calls.active);
    // Rang before this component was mounted.
    calls.live().then((all) => offs.size && all.forEach(add), () => {});
    return () => {
      offs.forEach((f) => f());
      offs.clear();
      setCall(null);
    };
  }, [calls]);
  return call;
}

export * from "byotalk/calls";
