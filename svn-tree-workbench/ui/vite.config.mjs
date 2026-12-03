import { defineConfig } from "vite";
import preact from "@preact/preset-vite";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const uiRoot = dirname(fileURLToPath(import.meta.url));
const pluginRoot = resolve(uiRoot, "..");

export default defineConfig({
  optimizeDeps: {
    include: ["preact", "preact/hooks"],
  },
  server: {
    host: "127.0.0.1",
    allowedHosts: ["terminal.local"],
    fs: {
      allow: [
        uiRoot,
        resolve(pluginRoot, "locales"),
        resolve(pluginRoot, "brand", "sealsvn"),
        resolve(pluginRoot, "shared"),
        resolve(pluginRoot, "package.json"),
      ],
    },
    warmup: {
      clientFiles: ["./src/main.tsx"],
    },
  },
  plugins: [preact()],
});
