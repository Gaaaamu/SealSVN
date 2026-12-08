import { useCallback, useEffect, useMemo, useState } from "preact/hooks";
import type { ApiClient } from "../api";
import type { AboutUpdateProps } from "../components/AboutPage";
import type { DesktopInstallState, DesktopUpdateBridge, DesktopUpdateResult, UpdateStatus } from "../types";

/** Present only in the desktop App when it can replace its own installation. */
function desktopUpdateBridge(): DesktopUpdateBridge | undefined {
  return (window as { sealsvnDesktop?: { update?: DesktopUpdateBridge } }).sealsvnDesktop?.update;
}

function settled(result: DesktopUpdateResult): DesktopInstallState {
  if (result.ok) return { phase: "ready", version: result.version };
  return result.code === "cancelled" ? { phase: "idle" } : { phase: "failed", code: result.code };
}

/**
 * Release status for Help → About. The workbench asks once when it opens; the
 * server skips the request when automatic checks are off or the last result is
 * less than a day old. Opening About acknowledges the version it shows. In the
 * installed desktop App a newer version downloads and installs in place;
 * elsewhere About links to the release page.
 */
export function useUpdateCheck(
  api: ApiClient,
  aboutOpen: boolean,
  automatic: boolean,
  setPreference: (key: "updateCheckEnabled", value: boolean) => void,
  noticeLabel: string,
) {
  const [status, setStatus] = useState<UpdateStatus>();
  const [checking, setChecking] = useState(false);
  const [openFailed, setOpenFailed] = useState(false);
  const bridge = useMemo(desktopUpdateBridge, []);
  const [installState, setInstallState] = useState<DesktopInstallState>({ phase: "idle" });

  useEffect(() => {
    let current = true;
    void api.checkForUpdate(false)
      .then((next) => { if (current) setStatus(next); })
      .catch(() => undefined);
    return () => { current = false; };
  }, [api]);

  useEffect(() => {
    if (!aboutOpen || !status?.unseen) return;
    void api.markUpdateSeen().then(setStatus).catch(() => undefined);
  }, [aboutOpen, status?.unseen, api]);

  useEffect(() => {
    if (!aboutOpen) setOpenFailed(false);
  }, [aboutOpen]);

  useEffect(() => bridge?.onProgress((progress) => {
    setInstallState((current) => current.phase === "downloading" ? { phase: "downloading", ...progress } : current);
  }), [bridge]);

  const checkNow = useCallback(() => {
    setChecking(true);
    setOpenFailed(false);
    void api.checkForUpdate(true)
      .then(setStatus)
      .catch(() => setStatus((previous) => previous ? { ...previous, failed: true } : previous))
      .finally(() => setChecking(false));
  }, [api]);

  const openDownload = useCallback(() => {
    setOpenFailed(false);
    void api.openReleasePage().catch(() => setOpenFailed(true));
  }, [api]);

  const download = useCallback(() => {
    if (!bridge) return;
    setInstallState({ phase: "downloading", received: 0, total: 0 });
    void bridge.download().then(settled, () => settled({ ok: false, code: "network" })).then(setInstallState);
  }, [bridge]);

  const cancelDownload = useCallback(() => { void bridge?.cancel().catch(() => undefined); }, [bridge]);

  const restart = useCallback(() => {
    if (!bridge || installState.phase !== "ready") return;
    const { version } = installState;
    setInstallState({ phase: "installing", version });
    // On success the App is closing; if the close is cancelled (an unsaved
    // draft), the downloaded version stays ready for another try.
    void bridge.install().then(settled, () => settled({ ok: false, code: "network" })).then(setInstallState);
  }, [bridge, installState]);

  const about: AboutUpdateProps = {
    status, checking, automatic, openFailed, onCheck: checkNow, onOpenDownload: openDownload, onAutomaticChange: (enabled) => setPreference("updateCheckEnabled", enabled),
    install: bridge ? { state: installState, onDownload: download, onCancel: cancelDownload, onRestart: restart } : undefined,
  };
  /** Label for the Help and About notice dots, while a found version is unseen. */
  const notice = status?.unseen ? noticeLabel : undefined;
  return { notice, about };
}
