import { useCallback, useEffect, useState } from "preact/hooks";
import type { ApiClient } from "../api";
import type { AboutUpdateProps } from "../components/AboutPage";
import type { UpdateStatus } from "../types";

/**
 * Release status for Help → About. The workbench asks once when it opens; the
 * server skips the request when automatic checks are off or the last result is
 * less than a day old. Opening About acknowledges the version it shows.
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

  const about: AboutUpdateProps = {
    status, checking, automatic, openFailed, onCheck: checkNow, onOpenDownload: openDownload, onAutomaticChange: (enabled) => setPreference("updateCheckEnabled", enabled),
  };
  /** Label for the Help and About notice dots, while a found version is unseen. */
  const notice = status?.unseen ? noticeLabel : undefined;
  return { notice, about };
}
