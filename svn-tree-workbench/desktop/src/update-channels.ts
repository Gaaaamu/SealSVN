/** Renderer ↔ main channels for in-app updates; the preload exposes exactly these. */
export const UPDATE_CHANNELS = {
  download: "sealsvn:update-download",
  cancel: "sealsvn:update-cancel",
  install: "sealsvn:update-install",
  progress: "sealsvn:update-progress",
} as const;

/** Passed to the renderer only when this copy can replace itself. */
export const IN_APP_UPDATE_ARGUMENT = "--sealsvn-in-app-update";
