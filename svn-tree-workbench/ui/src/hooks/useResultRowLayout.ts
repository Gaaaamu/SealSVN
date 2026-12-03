import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { OperationResultRow } from "../lib/operation-diagnostics";

export const RESULT_ROW_HEIGHT = 28;

/** Fixed compact output rows plus measured, wrapping diagnostic groups. */
export function useResultRowLayout(rows: readonly OperationResultRow[]) {
  const heights = useRef(new Map<string, { text: string; height: number }>());
  const elements = useRef(new Map<string, HTMLDivElement>());
  const observer = useRef<ResizeObserver>();
  const [revision, setRevision] = useState(0);
  const measure = useCallback((element: HTMLDivElement) => {
    const id = element.dataset.resultRowId;
    const text = element.dataset.resultRowText;
    const height = Math.ceil(element.getBoundingClientRect().height);
    if (!id || text === undefined || height <= 0) return;
    const previous = heights.current.get(id);
    if (previous?.height === height && previous.text === text) return;
    heights.current.set(id, { text, height });
    setRevision((value) => value + 1);
  }, []);
  const register = useCallback((id: string, element: HTMLDivElement | null) => {
    const previous = elements.current.get(id);
    if (previous === element) return;
    if (previous) observer.current?.unobserve(previous);
    if (!element) { elements.current.delete(id); return; }
    elements.current.set(id, element);
    observer.current?.observe(element);
    measure(element);
  }, [measure]);

  useLayoutEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const next = new ResizeObserver((entries) => {
      for (const entry of entries) measure(entry.target as HTMLDivElement);
    });
    observer.current = next;
    for (const element of elements.current.values()) { next.observe(element); measure(element); }
    return () => { next.disconnect(); observer.current = undefined; };
  }, [measure]);

  useLayoutEffect(() => {
    const ids = new Set(rows.map((row) => row.id));
    for (const id of heights.current.keys()) if (!ids.has(id)) heights.current.delete(id);
    for (const element of elements.current.values()) measure(element);
  }, [rows, measure]);

  return useMemo(() => {
    const offsets = [0];
    for (const row of rows) {
      const measured = heights.current.get(row.id);
      const height = row.diagnostic
        ? measured?.text === row.raw ? measured.height : RESULT_ROW_HEIGHT * 2
        : RESULT_ROW_HEIGHT;
      offsets.push(offsets.at(-1)! + height);
    }
    const indexAt = (offset: number) => {
      let low = 0;
      let high = rows.length;
      while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (offsets[middle + 1]! <= offset) low = middle + 1;
        else high = middle;
      }
      return low;
    };
    return { offsets, totalHeight: offsets.at(-1)!, indexAt, register };
  }, [rows, revision, register]);
}
