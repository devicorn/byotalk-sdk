import { defineConfig } from "tsup";

// esbuild rewrites require("x") to __require("x"), which Metro does not see: the package would be missing from the
// app bundle. Turn the calls for React Native packages back into plain require().
const metroRequire = {
  name: "metro-require",
  renderChunk: (code: string) => ({ code: code.replace(/\b__require\(("(?:@react-native|react-native)[^"]*")\)/g, "require($1)") }),
};

export default defineConfig([
  {
    entry: { index: "src/core/index.ts", server: "src/server/index.ts", "react-native": "src/react-native/index.ts", calls: "src/calls/index.ts", react: "src/react/index.ts", ai: "src/ai/index.ts" },
    format: ["esm", "cjs"],
    dts: true,
    sourcemap: true,
    clean: true,
    treeshake: true,
    target: "es2022",
    external: ["ai", "react", "react-native", "@react-native-community/netinfo", "react-native-mmkv", "@react-native-async-storage/async-storage"],
    plugins: [metroRequire],
  },
  {
    // The byotalk-react-native-calls package.
    entry: { index: "packages/react-native-calls/src/index.ts" },
    outDir: "packages/react-native-calls/dist",
    format: ["esm", "cjs"],
    outExtension: ({ format }) => ({ js: format === "esm" ? ".mjs" : ".js" }),
    dts: true,
    sourcemap: true,
    clean: true,
    treeshake: true,
    target: "es2022",
    external: [/^byotalk/, "react", "react-native", "react-native-webrtc"],
    plugins: [metroRequire],
  },
  {
    entry: { cli: "src/cli/index.ts" },
    format: ["esm"],
    platform: "node",
    target: "node22",
    banner: { js: "#!/usr/bin/env node" },
    external: ["pg", "mysql2", "mysql2/promise", "mongodb"],
  },
]);
