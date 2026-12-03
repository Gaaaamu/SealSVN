export interface FilterableIncomingRow {
  groupId: string;
  searchText: string;
}

export interface IncomingRowPlan<T> {
  visibleRows: T[];
  rowsByGroup: ReadonlyMap<string, readonly T[]>;
}

export type IncomingProjectedRow<Group, Row> =
  | {
      kind: "group";
      id: string;
      groupId: string;
      group: Group;
      rows: readonly Row[];
      collapsed: boolean;
    }
  | {
      kind: "item";
      id: string;
      groupId: string;
      group: Group;
      row: Row;
    };

/**
 * Produces the one logical order used for virtualization, roving focus, and
 * Shift selection. Group headers remain visible after filtering or collapse;
 * collapsed items never enter the visual window.
 */
export function projectIncomingRows<Group, Row extends FilterableIncomingRow & { id: string }>(
  groups: readonly { id: string; group: Group }[],
  plan: IncomingRowPlan<Row>,
  collapsedGroups: ReadonlySet<string>,
): IncomingProjectedRow<Group, Row>[] {
  const projected: IncomingProjectedRow<Group, Row>[] = [];
  for (const { id, group } of groups) {
    const rows = plan.rowsByGroup.get(id);
    if (!rows || rows.length === 0) continue;
    const collapsed = collapsedGroups.has(id);
    projected.push({ kind: "group", id: `group:${id}`, groupId: id, group, rows, collapsed });
    if (!collapsed) {
      for (const row of rows) {
        projected.push({ kind: "item", id: row.id, groupId: id, group, row });
      }
    }
  }
  return projected;
}

export function planIncomingRows<T extends FilterableIncomingRow>(
  rows: readonly T[],
  query: string,
  collapsedGroups: ReadonlySet<string>,
): IncomingRowPlan<T> {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const filteredRows = normalizedQuery
    ? rows.filter((row) => row.searchText.includes(normalizedQuery))
    : [...rows];
  const rowsByGroup = new Map<string, T[]>();
  for (const row of filteredRows) {
    const groupRows = rowsByGroup.get(row.groupId) ?? [];
    groupRows.push(row);
    rowsByGroup.set(row.groupId, groupRows);
  }
  return {
    visibleRows: filteredRows.filter((row) => !collapsedGroups.has(row.groupId)),
    rowsByGroup,
  };
}
