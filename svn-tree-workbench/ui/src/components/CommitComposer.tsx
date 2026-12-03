import type { Ref } from "preact";
import { useId } from "preact/hooks";
import { documentTranslator } from "../i18n";
import { Button } from "./primitives";

export function CommitComposer({
  message, onMessageChange, includedCount, hiddenCount, unversionedCount,
  addDisabled, addTitle, onAddUnversioned, reviewDisabled, reviewTitle, onReview,
  height, composerRef, messageDisabled,
}: {
  message: string;
  onMessageChange: (value: string) => void;
  includedCount: number;
  hiddenCount: number;
  unversionedCount: number;
  addDisabled: boolean;
  addTitle?: string;
  onAddUnversioned: () => void;
  reviewDisabled: boolean;
  reviewTitle?: string;
  onReview: () => void;
  height: number;
  composerRef: Ref<HTMLDivElement>;
  messageDisabled?: boolean;
}) {
  const t = documentTranslator();
  const reviewHintId = useId();
  return (
    <div ref={composerRef} class="commit-composer commit-composer--single" style={{ height: `${height}px` }}>
      <div class="commit-composer__row">
        <label>
          <span>{t("changes.commitMessage")}</span>
          <textarea value={message} disabled={messageDisabled} onInput={(event) => onMessageChange(event.currentTarget.value)} placeholder={t("changes.commitPlaceholder")} rows={5} />
        </label>
      </div>
      <div class="commit-composer__actions">
        <Button data-commit-review tone="primary" icon="commit-upload" disabled={reviewDisabled} title={reviewTitle} aria-describedby={reviewTitle ? reviewHintId : undefined} onClick={onReview}>
          {t(unversionedCount > 0 ? "changes.reviewAddCommitCount" : "changes.reviewCommitCount", { count: includedCount })}
        </Button>
        {unversionedCount > 0 ? <Button compact icon="diff-added" disabled={addDisabled} title={addTitle} onClick={onAddUnversioned}>{t("changes.addToSvnCount", { count: unversionedCount })}</Button> : null}
        {hiddenCount > 0 ? <span class="count-badge" title={t("changes.includedBadgeHidden", { included: includedCount, hidden: hiddenCount })}>{t("changes.includedBadgeHidden", { included: includedCount, hidden: hiddenCount })}</span> : null}
        {/* One line that never wraps, so typing cannot shift the Changes layout. */}
        <span id={reviewHintId} class="commit-composer__hint" data-testid="commit-review-hint" title={reviewTitle}>{reviewTitle}</span>
      </div>
    </div>
  );
}
