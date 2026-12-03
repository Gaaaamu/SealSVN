import { useCallback, useRef, useState } from "preact/hooks";

type ValueOrUpdater<T> = T | ((current: T) => T);

function resolveValue<T>(candidate: ValueOrUpdater<T>, current: T): T {
  return typeof candidate === "function"
    ? (candidate as (value: T) => T)(current)
    : candidate;
}

// State that persists synchronously with every write, so a view unmount or a
// same-tick snapshot refresh never loses the latest value. `reconcilePersist`
// is the persistence used when a snapshot reconciliation rewrites the value.
export function useSynchronousStoredValue<T>(
  initialValue: () => T,
  persist: (value: T) => void,
  reconcilePersist: (value: T) => void = persist,
) {
  const [value, setStateValue] = useState<T>(initialValue);
  const valueReference = useRef(value);
  valueReference.current = value;
  const setValue = useCallback((candidate: ValueOrUpdater<T>) => {
    const next = resolveValue(candidate, valueReference.current);
    if (Object.is(next, valueReference.current)) return;
    valueReference.current = next;
    setStateValue(next);
    persist(next);
  }, [persist]);
  const reconcileValue = useCallback((candidate: ValueOrUpdater<T>) => {
    const next = resolveValue(candidate, valueReference.current);
    if (Object.is(next, valueReference.current)) return;
    valueReference.current = next;
    setStateValue(next);
    reconcilePersist(next);
  }, [reconcilePersist]);
  return [value, setValue, reconcileValue] as const;
}
