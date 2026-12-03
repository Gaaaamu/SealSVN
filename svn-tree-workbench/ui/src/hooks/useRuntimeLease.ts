import { useEffect } from "preact/hooks";
import type { ApiClient } from "../api";

export function useRuntimeLease(api: ApiClient): void {
  useEffect(() => {
    let controller: AbortController | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const connect = () => {
      if (stopped) return;
      controller = new AbortController();
      const active = controller;
      void api.holdRuntimeLease(active.signal).catch(() => undefined).finally(() => {
        if (!stopped && controller === active) retry = setTimeout(connect, 2_000);
      });
    };
    const suspend = () => {
      stopped = true;
      clearTimeout(retry);
      controller?.abort();
    };
    const resume = () => { if (stopped) { stopped = false; connect(); } };
    connect();
    window.addEventListener("pagehide", suspend);
    window.addEventListener("pageshow", resume);
    return () => {
      suspend();
      window.removeEventListener("pagehide", suspend);
      window.removeEventListener("pageshow", resume);
    };
  }, [api]);
}
