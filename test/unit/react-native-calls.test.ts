// The byotalk-react-native-calls package: setup script, WebRTC loading, and what Metro sees in the built files.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import Module from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const { NativeModules } = vi.hoisted(() => ({ NativeModules: {} as Record<string, unknown> }));
vi.mock("react-native", () => ({ NativeModules }));

const root = join(import.meta.dirname, "../..");
const pkg = join(root, "packages/react-native-calls");

describe("createCalls", () => {
  const registerGlobals = vi.fn();
  const mediaDevices = {};
  const M = Module as unknown as { _load: (id: string, ...rest: unknown[]) => unknown };
  const load = M._load;
  M._load = (id, ...rest) => (id === "react-native-webrtc" ? { registerGlobals, mediaDevices } : load(id, ...rest));
  afterAll(() => void (M._load = load));
  const chat = { userId: "u1", transport: { on: () => () => {}, isOpen: false } } as never;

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
