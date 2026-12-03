export interface VirtualWindow {
  scrollTop: number;
  start: number;
  end: number;
}

export function clampVirtualScrollTop(
  scrollTop: number,
  rowCount: number,
  rowHeight: number,
  viewportHeight: number,
): number {
  return Math.min(
    Math.max(scrollTop, 0),
    Math.max(rowCount * rowHeight - Math.max(viewportHeight, 0), 0),
  );
}

export function planVirtualWindow({
  scrollTop,
  viewportHeight,
  rowCount,
  rowHeight,
  overscan,
}: {
  scrollTop: number;
  viewportHeight: number;
  rowCount: number;
  rowHeight: number;
  overscan: number;
}): VirtualWindow {
  const clampedScrollTop = clampVirtualScrollTop(scrollTop, rowCount, rowHeight, viewportHeight);
  return {
    scrollTop: clampedScrollTop,
    start: Math.max(Math.floor(clampedScrollTop / rowHeight) - overscan, 0),
    end: Math.min(
      Math.ceil((clampedScrollTop + Math.max(viewportHeight, 0)) / rowHeight) + overscan,
      rowCount,
    ),
  };
}

export function scrollTopForVirtualIndex(
  index: number,
  rowCount: number,
  rowHeight: number,
  viewportHeight: number,
): number {
  const normalizedIndex = Math.min(Math.max(index, 0), Math.max(rowCount - 1, 0));
  return clampVirtualScrollTop(normalizedIndex * rowHeight, rowCount, rowHeight, viewportHeight);
}

export interface OffsetVirtualWindow {
  scrollTop: number;
  start: number;
  end: number;
  /** Y offset of the first rendered row inside the spacer. */
  offsetTop: number;
  /** Total content height backing the spacer. */
  totalHeight: number;
}

/**
 * Window planner for lists whose rows have individual heights. `offsets` is a
 * prefix-sum array of length rowCount + 1 where offsets[i] is the Y position
 * of row i and offsets[rowCount] the total height.
 */
export function planOffsetWindow({
  offsets,
  scrollTop,
  viewportHeight,
  overscan,
}: {
  offsets: readonly number[];
  scrollTop: number;
  viewportHeight: number;
  overscan: number;
}): OffsetVirtualWindow {
  const rowCount = Math.max(offsets.length - 1, 0);
  const totalHeight = offsets[rowCount] ?? 0;
  const clampedScrollTop = Math.min(
    Math.max(scrollTop, 0),
    Math.max(totalHeight - Math.max(viewportHeight, 0), 0),
  );
  // First row whose bottom edge is below the scroll position.
  let firstVisible = 0;
  let hi = rowCount;
  while (firstVisible < hi) {
    const mid = (firstVisible + hi) >> 1;
    if ((offsets[mid + 1] ?? 0) > clampedScrollTop) hi = mid;
    else firstVisible = mid + 1;
  }
  // First row that starts below the viewport bottom.
  const viewportBottom = clampedScrollTop + Math.max(viewportHeight, 0);
  let afterViewport = firstVisible;
  hi = rowCount;
  while (afterViewport < hi) {
    const mid = (afterViewport + hi) >> 1;
    if ((offsets[mid] ?? 0) >= viewportBottom) hi = mid;
    else afterViewport = mid + 1;
  }
  const start = Math.max(firstVisible - overscan, 0);
  const end = Math.min(Math.max(afterViewport, firstVisible + 1) + overscan, rowCount);
  return {
    scrollTop: clampedScrollTop,
    start,
    end,
    offsetTop: offsets[start] ?? 0,
    totalHeight,
  };
}
