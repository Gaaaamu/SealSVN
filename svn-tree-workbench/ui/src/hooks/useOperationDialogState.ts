import { useCallback, useRef, useState } from "preact/hooks";
import type { ApiErrorPresentation } from "../api";
import type { OperationDraft } from "../components/OperationDialogs";
import type { OperationPreview, OperationRequest } from "../types";
import type { WriteIntentLease } from "../lib/write-intent";

/** The operation form, preview and failure share the same task lifetime. */
export function useOperationDialogState() {
  const [operationDraft, setOperationDraft] = useState<OperationDraft>();
  const [operationPreview, setPreview] = useState<OperationPreview>();
  const [operationFailure, setOperationFailure] = useState<ApiErrorPresentation>();
  const [operationBusy, setOperationBusy] = useState(false);
  const operationWriteIntent = useRef<WriteIntentLease>();
  const pendingOperationRequest = useRef<OperationRequest>();
  const operationRequestGeneration = useRef(0);
  const operationPreviewInFlight = useRef<WriteIntentLease>();
  const operationExecuteInFlight = useRef<WriteIntentLease>();
  const setOperationPreview = useCallback((preview: OperationPreview | undefined) => {
    setOperationFailure(undefined);
    setPreview(preview);
  }, []);
  return {
    operationDraft, setOperationDraft, operationPreview, setOperationPreview,
    operationFailure, setOperationFailure, operationBusy, setOperationBusy,
    operationWriteIntent, pendingOperationRequest, operationRequestGeneration,
    operationPreviewInFlight, operationExecuteInFlight,
  };
}
