import { defineConfig } from "vitest/config";
import preact from "@preact/preset-vite";

// Node 25+ ships its own Web Storage global. Without a backing file its
// `localStorage` is undefined and shadows jsdom's, so DOM tests disable the
// built-in one and use jsdom's storage. Node 22.21 accepts the same flag.
const JSDOM_STORAGE_EXEC_ARGV = process.allowedNodeEnvironmentFlags.has("--no-experimental-webstorage")
  ? ["--no-experimental-webstorage"]
  : [];

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "node",
          environment: "node",
          globalSetup: ["./tests/setup/build-server.ts"],
          setupFiles: ["./tests/setup/isolated-state.ts"],
          include: ["tests/**/*.test.{ts,mjs}"],
          exclude: ["tests/ui-dom/**"],
          testTimeout: 30_000,
          hookTimeout: 30_000,
          sequence: { concurrent: false },
        },
      },
      {
        root: "./ui",
        plugins: [preact()],
        test: {
          name: "ui-dom",
          environment: "jsdom",
          execArgv: JSDOM_STORAGE_EXEC_ARGV,
          setupFiles: ["./tests/setup.ts"],
          include: ["tests/**/*.test.tsx"],
          testTimeout: 30_000,
          hookTimeout: 30_000,
          sequence: { concurrent: false },
        },
      },
    ],
  },
});
