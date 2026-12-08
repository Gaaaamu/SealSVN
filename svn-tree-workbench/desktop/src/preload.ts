// Sandboxed preload, bundled to CommonJS. It exposes in-app update controls,
// and only when the main process said this copy can update itself.
import { contextBridge, ipcRenderer } from "electron";
import { IN_APP_UPDATE_ARGUMENT, UPDATE_CHANNELS as CHANNELS } from "./update-channels.js";

if (process.argv.includes(IN_APP_UPDATE_ARGUMENT)) {
  contextBridge.exposeInMainWorld("sealsvnDesktop", {
    update: {
      download: () => ipcRenderer.invoke(CHANNELS.download),
      cancel: () => ipcRenderer.invoke(CHANNELS.cancel),
      install: () => ipcRenderer.invoke(CHANNELS.install),
      onProgress: (listener: (progress: { received: number; total: number }) => void) => {
        const handler = (_event: unknown, progress: { received: number; total: number }) => listener(progress);
        ipcRenderer.on(CHANNELS.progress, handler);
        return () => { ipcRenderer.removeListener(CHANNELS.progress, handler); };
      },
    },
  });
}
