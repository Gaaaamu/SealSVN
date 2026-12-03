import launchSealUrl from "../../../brand/sealsvn/ui/seal-512.png";
import { Spinner } from "./primitives";

export function LaunchState({ label }: { label: string }) {
  return (
    <main class="launch-state">
      <div class="launch-state__loading">
        <img class="launch-state__brand-mark" src={launchSealUrl} alt="" />
        <Spinner label={label} />
      </div>
    </main>
  );
}
