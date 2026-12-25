import { defineConfig } from "vitest/config";

export default defineConfig({
  // packages/* import byotalk by name.
  resolve: { alias: [{ find: /^byotalk\/calls$/, replacement: `${import.meta.dirname}/src/calls/index.ts` }] },
  test: {
    testTimeout: 30_000,
    fileParallelism: false,
  },
});
