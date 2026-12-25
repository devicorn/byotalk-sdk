#!/usr/bin/env node
// Bare React Native: adds the iOS usage texts and Android permissions that calls need. Run it in the app folder:
//   npx byotalk-react-native-calls
// It only adds what is missing, so running it again changes nothing. Expo apps use the config plugin instead.
const fs = require("node:fs");
const path = require("node:path");
const native = require("./native-config.js");

const root = process.cwd();
const read = (f) => fs.readFileSync(f, "utf8");
const rel = (f) => path.relative(root, f);
let failed = false;
const problem = (text) => {
  failed = true;
  console.error(`! ${text}`);
};

if (!fs.existsSync(path.join(root, "package.json"))) {
  console.error("! No package.json here. Run this command in your app's folder.");
  process.exit(1);
}
const app = JSON.parse(read(path.join(root, "package.json")));
const hasIos = fs.existsSync(path.join(root, "ios"));
const hasAndroid = fs.existsSync(path.join(root, "android"));

if (app.dependencies?.expo) {
  console.log('Expo app: add "byotalk-react-native-calls" to "plugins" in app.json (npx expo install does it), then run npx expo prebuild.');
  process.exit(0);
}
if (!hasIos && !hasAndroid) {
  console.error("! No ios or android folder here. Run this command in your app's folder.");
  process.exit(1);
}

// The React Native CLI links native code only from the app's own dependencies.
if (!app.dependencies?.["react-native-webrtc"]) problem("Install the native module in your app: npm i react-native-webrtc");

if (hasIos) {
  const plists = fs
    .readdirSync(path.join(root, "ios"), { withFileTypes: true })
    .filter((d) => d.isDirectory() && !/^(Pods|build)$|Tests$/.test(d.name))
    .map((d) => path.join(root, "ios", d.name, "Info.plist"))
    // Only the app itself: extensions have an Info.plist too.
    .filter((f) => fs.existsSync(f) && !read(f).includes("<key>NSExtension</key>"));
  if (!plists.length) problem(`No Info.plist found in ios/. Add ${Object.keys(native.ios).join(" and ")} yourself.`);
  for (const f of plists) {
    const xml = read(f);
    const missing = Object.entries(native.ios).filter(([key]) => !xml.includes(`<key>${key}</key>`));
    const end = /<\/dict>\s*<\/plist>\s*$/.exec(xml);
    if (missing.length && !end) problem(`Could not read ${rel(f)}. Add ${missing.map(([k]) => k).join(" and ")} yourself.`);
    else if (missing.length) {
      const add = missing.map(([k, v]) => `\t<key>${k}</key>\n\t<string>${v}</string>\n`).join("");
      fs.writeFileSync(f, xml.slice(0, end.index) + add + xml.slice(end.index));
    }
    if (end || !missing.length) console.log(`${rel(f)}: ${missing.length ? `added ${missing.map(([k]) => k).join(", ")}` : "already set"}`);
  }
}

if (hasAndroid) {
  const f = path.join(root, "android/app/src/main/AndroidManifest.xml");
  const xml = fs.existsSync(f) ? read(f) : "";
  const missing = native.android.filter((p) => !new RegExp(`<uses-permission\\s[^>]*"${p.replaceAll(".", "\\.")}"`).test(xml));
  const open = /<manifest\b[^>]*>/.exec(xml);
  if (!open) problem(`Could not read ${rel(f)}. Add these permissions yourself: ${missing.join(", ")}`);
  else {
    if (missing.length) {
      const at = open.index + open[0].length;
      fs.writeFileSync(f, xml.slice(0, at) + missing.map((p) => `\n    <uses-permission android:name="${p}" />`).join("") + xml.slice(at));
    }
    console.log(`${rel(f)}: ${missing.length ? `added ${missing.map((p) => p.split(".").pop()).join(", ")}` : "already set"}`);
  }
}

if (hasIos) console.log("Next: cd ios && pod install, then rebuild the app.");
process.exit(failed ? 1 : 0);
