// The byotalk-react-native-calls package: setup script, WebRTC loading, and what Metro sees in the built files.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import Module from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const { NativeModules, device, render, registerHeadlessTask, PermissionsAndroid, Platform } = vi.hoisted(() => ({
  PermissionsAndroid: { PERMISSIONS: { POST_NOTIFICATIONS: "notify" }, check: vi.fn(), request: vi.fn() },
  Platform: { OS: "android", Version: 34 },
  registerHeadlessTask: vi.fn(),
  render: vi.fn(),
  NativeModules: {} as Record<string, unknown>,
  device: { emit: (_state: unknown) => {} },
}));
vi.mock("react-native", () => ({
  NativeModules,
  PermissionsAndroid,
  Platform,
  AppRegistry: { registerHeadlessTask },
  DeviceEventEmitter: { addListener: (_name: string, f: (state: unknown) => void) => void (device.emit = f) },
}));
// Hooks outside a component: enough to see that a change asks for a new render.
vi.mock("react", async (original) => ({
  ...(await original<object>()),
  useReducer: () => [0, render],
  useEffect: (f: () => void) => void f(),
}));

const root = join(import.meta.dirname, "../..");
const pkg = join(root, "packages/react-native-calls");

describe("createCalls", () => {
  const registerGlobals = vi.fn();
  const mediaDevices = {};
  const M = Module as unknown as { _load: (id: string, ...rest: unknown[]) => unknown };
  const load = M._load;
  M._load = (id, ...rest) => (id === "react-native-webrtc" ? { registerGlobals, mediaDevices } : load(id, ...rest));
  afterAll(() => void (M._load = load));
  const chat = { userId: "u1", closers: new Set(), transport: { on: () => () => {}, isOpen: false } } as never;

  it("explains what to do when the native module is missing (Expo Go), then works once it is there", async () => {
    const { createCalls } = await import("../../packages/react-native-calls/src/index.js");
    expect(() => createCalls(chat)).toThrow(/Expo Go.*development build/);
    expect(registerGlobals).not.toHaveBeenCalled();

    NativeModules.WebRTCModule = {};
    const calls = createCalls(chat, { WebSocket: class {} as never });
    createCalls(chat, { WebSocket: class {} as never });
    expect(calls.devices()).toBe(mediaDevices);
    expect(registerGlobals).toHaveBeenCalledTimes(1);
  });
});

describe("sound output", () => {
  const native = { update: vi.fn(), setRoute: vi.fn(), stop: vi.fn() };
  type Handler = (arg?: unknown) => void;
  const emitter = () => {
    const handlers: Record<string, Handler[]> = {};
    return {
      on: (event: string, f: Handler) => void (handlers[event] ??= []).push(f),
      emit: (event: string, arg?: unknown) => handlers[event]?.forEach((f) => f(arg)),
    };
  };
  const fakeCall = (state = "connecting") => {
    const call = { ...emitter(), state, participants: [] as object[], localMedia: { audioTrack: {} as object | null } };
    const change = (next: Partial<typeof call>) => {
      Object.assign(call, next);
      call.emit("participants");
      if (call.state === "ended") call.emit("ended");
    };
    return { call, change };
  };
  const setup = async (audio: "auto" | "speaker" | "earpiece" | "off" = "auto") => {
    const lib = await import("../../packages/react-native-calls/src/audio.js");
    const calls = emitter();
    lib.manageAudio(calls as never, audio);
    return { ...lib, add: (c: ReturnType<typeof fakeCall>) => (calls.emit("call", c.call), c) };
  };

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    NativeModules.ByotalkCalls = native;
  });

  it("starts with the call, follows video, ignores other changes, and stops once", async () => {
    const { change } = (await setup()).add(fakeCall());
    expect(native.update.mock.lastCall).toEqual([false, false, true]);
    change({ state: "connected" });
    change({});
    expect(native.update).toHaveBeenCalledTimes(1);
    change({ participants: [{ videoTrack: {} }] });
    expect(native.update.mock.lastCall).toEqual([true, true, true]);
    change({ participants: [{ screenTrack: {} }] });
    change({ participants: [{}] });
    expect(native.update.mock.lastCall).toEqual([false, false, true]);
    expect(native.update).toHaveBeenCalledTimes(3);
    change({ state: "ended" });
    expect(native.stop).toHaveBeenCalledTimes(1);
  });

  it("registers the task that keeps JavaScript timers alive in the background: once, and it does not end by itself", async () => {
    const lib = await setup();
    lib.manageAudio(emitter() as never, "auto");
    expect(registerHeadlessTask).toHaveBeenCalledTimes(1);
    const [name, provider] = registerHeadlessTask.mock.calls[0]!;
    expect(name).toBe("ByotalkCall");
    expect(readFileSync(join(pkg, "android/src/main/java/com/byotalk/calls/CallsModule.java"), "utf8")).toContain(`"${name}"`);
    const ended = await Promise.race([provider()().then(() => true), new Promise((r) => setTimeout(() => r(false), 20))]);
    expect(ended).toBe(false);
  });

  it("leaves the sound alone while a call rings, also when it is never answered", async () => {
    const t = await setup();
    const missed = t.add(fakeCall("incoming"));
    missed.change({ state: "ended" });
    const answered = t.add(fakeCall("incoming"));
    expect(native.update).not.toHaveBeenCalled();
    expect(native.stop).not.toHaveBeenCalled();
    answered.change({ state: "connecting", localMedia: { audioTrack: null } });
    expect(native.update.mock.lastCall).toEqual([false, false, false]);
    answered.change({ state: "incoming" }); // the microphone was refused
    expect(native.stop).toHaveBeenCalledTimes(1);
  });

  it("keeps the sound of the running call when another call rings and ends", async () => {
    const t = await setup();
    t.add(fakeCall());
    t.add(fakeCall("incoming")).change({ state: "ended" });
    expect(native.update).toHaveBeenCalledTimes(1);
    expect(native.stop).not.toHaveBeenCalled();
  });

  it.each([
    ["speaker", [], true],
    ["earpiece", [{ videoTrack: {} }], false],
  ] as const)("audio: %s decides the output, not the video", async (audio, participants, speaker) => {
    (await setup(audio)).add(fakeCall()).change({ participants: [...participants] });
    expect(native.update.mock.lastCall![0]).toBe(speaker);
  });

  it("takes a choice only during a call, and forgets the output afterwards", async () => {
    const t = await setup();
    t.setAudioRoute("speaker");
    expect(native.setRoute).not.toHaveBeenCalled();
    const { change } = t.add(fakeCall());
    t.setAudioRoute("speaker");
    t.setAudioRoute(null);
    expect(native.setRoute.mock.calls).toEqual([["speaker"], [null]]);

    const shown = () => {
      const { route, routes } = t.useCallAudio();
      return { route, routes };
    };
    shown();
    render.mockClear();
    device.emit({ route: "speaker", routes: ["speaker", "earpiece"] });
    expect(render).toHaveBeenCalled();
    expect(shown()).toEqual({ route: "speaker", routes: ["speaker", "earpiece"] });
    change({ state: "ended" });
    device.emit({ route: "earpiece", routes: ["earpiece"] }); // late
    expect(shown()).toEqual({ route: null, routes: [] });
  });

  it("asks for notifications once, when a call is connected, and shows the notification after a yes", async () => {
    const { add } = await setup();
    const { manageNotifications } = await import("../../packages/react-native-calls/src/notifications.js");
    const calls = emitter();
    manageNotifications(calls as never);
    PermissionsAndroid.check.mockResolvedValue(false);
    PermissionsAndroid.request.mockResolvedValue("granted");
    const c = add(fakeCall());
    calls.emit("call", c.call);
    c.call.emit("state", "connecting");
    expect(PermissionsAndroid.check).not.toHaveBeenCalled();
    c.call.emit("state", "connected");
    await vi.waitFor(() => expect(native.update).toHaveBeenCalledTimes(2));
    c.call.emit("state", "connected");
    expect(PermissionsAndroid.request).toHaveBeenCalledTimes(1);
    expect(PermissionsAndroid.request).toHaveBeenCalledWith("notify");
  });

  it("does not ask before Android 13", async () => {
    const { manageNotifications } = await import("../../packages/react-native-calls/src/notifications.js");
    const calls = { on: vi.fn() };
    Platform.Version = 32;
    manageNotifications(calls as never);
    Platform.Version = 34;
    expect(calls.on).not.toHaveBeenCalled();
  });

  it('does nothing with "off", or in an app build without the native module', async () => {
    (await setup("off")).add(fakeCall());
    delete NativeModules.ByotalkCalls;
    const t = await setup();
    t.add(fakeCall()).change({ state: "ended" });
    t.setAudioRoute("speaker");
    expect(native.update).not.toHaveBeenCalled();
  });
});

describe("setup script", () => {
  let app: string;
  const manifest = () => readFileSync(join(app, "android/app/src/main/AndroidManifest.xml"), "utf8");
  const plist = () => readFileSync(join(app, "ios/Demo/Info.plist"), "utf8");
  const run = () => spawnSync(process.execPath, [join(pkg, "setup.js")], { cwd: app, encoding: "utf8" });

  beforeEach(() => {
    app = mkdtempSync(join(tmpdir(), "byotalk-setup-"));
    mkdirSync(join(app, "ios/Demo"), { recursive: true });
    mkdirSync(join(app, "ios/Share"), { recursive: true });
    mkdirSync(join(app, "android/app/src/main"), { recursive: true });
    writeFileSync(join(app, "package.json"), JSON.stringify({ dependencies: { "react-native-webrtc": "*" } }));
    writeFileSync(
      join(app, "ios/Demo/Info.plist"),
      `<?xml version="1.0"?>\n<plist version="1.0">\n<dict>\n\t<key>NSCameraUsageDescription</key>\n\t<string>Mine</string>\n\t<key>X</key>\n\t<dict>\n\t</dict>\n</dict>\n</plist>\n`,
    );
    writeFileSync(join(app, "ios/Share/Info.plist"), `<plist><dict><key>NSExtension</key><dict></dict></dict></plist>`);
    writeFileSync(
      join(app, "android/app/src/main/AndroidManifest.xml"),
      `<manifest xmlns:android="http://schemas.android.com/apk/res/android">\n\n    <uses-permission android:name="android.permission.INTERNET" />\n    <application />\n</manifest>\n`,
    );
    return () => rmSync(app, { recursive: true, force: true });
  });

  it("adds only what is missing and changes nothing the second time", () => {
    expect(run().status).toBe(0);
    const [m, p] = [manifest(), plist()];
    expect(m.match(/android\.permission\.INTERNET/g)).toHaveLength(1);
    expect(m).toContain(`<uses-permission android:name="android.permission.RECORD_AUDIO" />`);
    expect(p).toContain("<string>Mine</string>");
    expect(p).toMatch(/<\/dict>\n\t<key>NSMicrophoneUsageDescription<\/key>\n\t<string>.+<\/string>\n<\/dict>\n<\/plist>\n$/);
    expect(readFileSync(join(app, "ios/Share/Info.plist"), "utf8")).not.toContain("Microphone");
    expect(run().status).toBe(0);
    expect([manifest(), plist()]).toEqual([m, p]);
    if (process.platform === "darwin") execFileSync("plutil", ["-lint", join(app, "ios/Demo/Info.plist")]);
  });

  it("fails and names the missing native module", () => {
    writeFileSync(join(app, "package.json"), "{}");
    const r = run();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("npm i react-native-webrtc");
  });
});

// Metro only bundles packages it finds in a literal require().
describe.skipIf(!existsSync(join(root, "dist")) || !existsSync(join(pkg, "dist")))("built files", () => {
  it.each([
    ["dist/react-native.js", ["@react-native-community/netinfo", "react-native-mmkv", "@react-native-async-storage/async-storage"]],
    ["dist/react-native.cjs", ["@react-native-community/netinfo", "react-native-mmkv", "@react-native-async-storage/async-storage"]],
    ["packages/react-native-calls/dist/index.mjs", ["react-native-webrtc"]],
    ["packages/react-native-calls/dist/index.js", ["react-native-webrtc"]],
  ])("%s keeps literal require() calls", (file, ids) => {
    const code = readFileSync(join(root, file), "utf8");
    for (const id of ids) expect(code).toContain(`= require("${id}")`);
    expect(code).not.toContain("__require(");
  });
});
