// Where the sound of a call plays: starts and stops the native audio session with the call, and switches between
// loudspeaker, earpiece and headsets. Without the native module (an older app build) everything here does nothing.
import { useEffect, useReducer } from "react";
import { AppRegistry, DeviceEventEmitter, NativeModules, Platform } from "react-native";
import type { Call, CallClient } from "byotalk/calls";

export type AudioRoute = "speaker" | "earpiece" | "wired" | "bluetooth";
/** Where sound plays when no headset is connected. "auto": loudspeaker while there is video, else the earpiece. "off": your app does it. */
export type CallAudio = "auto" | "speaker" | "earpiece" | "off";

export interface AudioState {
  /** Where the sound plays now. Null without a call. */
  route: AudioRoute | null;
  /** What the user can choose from now. */
  routes: AudioRoute[];
}

interface Native {
  /** Starts the audio session, or changes the running one. */
  update(speaker: boolean, video: boolean, microphone: boolean): void;
  setRoute(route: AudioRoute | null): void;
  stop(): void;
}
const native = () => NativeModules.ByotalkCalls as Native | undefined;

const NONE: AudioState = { route: null, routes: [] };
let state = NONE;
let running = "";
let listening = false;
const live = new Map<Call, CallAudio>();
const listeners = new Set<() => void>();

function set(next: AudioState) {
  state = next;
  listeners.forEach((f) => f());
}

function sync() {
  const entry = [...live].find(([c]) => c.state !== "incoming" && c.state !== "ended");
  if (!entry) {
    if (!running) return;
    running = "";
    native()?.stop();
    return set(NONE);
  }
  const [call, audio] = entry;
  const video = call.participants.some((p) => p.videoTrack || p.screenTrack);
  const args = [audio === "speaker" || (audio === "auto" && video), video, !!call.localMedia.audioTrack] as const;
  if (running === String(args)) return; // called on every change of who is speaking
  running = String(args);
  native()?.update(...args);
}

/** Internal: starts the call's notification again, which Android dropped while it was not allowed. */
export function refreshCall() {
  running = "";
  sync();
}

/** Internal: the calls of this client control the audio session. */
export function manageAudio(calls: CallClient, audio: CallAudio) {
  if (audio === "off" || !native()) return;
  if (!listening) {
    listening = true;
    // Android stops JavaScript timers in the background, and with them the connection. The native module runs this task
    // while a call may continue there, and ends it with the call.
    if (Platform.OS === "android") AppRegistry.registerHeadlessTask("ByotalkCall", () => () => new Promise(() => {}));
    DeviceEventEmitter.addListener("ByotalkCallAudio", (s: AudioState) => running && set(s));
  }
  calls.on("call", (call) => {
    live.set(call, audio);
    call.on("participants", sync); // also sent after every change of state
    call.on("ended", () => {
      live.delete(call);
      sync();
    });
    sync();
  });
}

/** Plays the call through this output. Null: back to automatic. The choice ends with the call, or when a headset is connected. */
export function setAudioRoute(route: AudioRoute | null): void {
  if (running) native()?.setRoute(route);
}

/** The current output and the ones to choose from, for a speaker button. Renders again when a headset comes or goes. */
export function useCallAudio(): AudioState & { setRoute: typeof setAudioRoute } {
  const [, render] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    listeners.add(render);
    render(); // changes between render and this effect
    return () => void listeners.delete(render);
  }, []);
  return { ...state, setRoute: setAudioRoute };
}
