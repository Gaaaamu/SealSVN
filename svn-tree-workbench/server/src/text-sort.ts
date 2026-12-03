const textCollator = new Intl.Collator();
const caseInsensitiveCollator = new Intl.Collator(undefined, { sensitivity: "base" });
const naturalCaseInsensitiveCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export function compareText(left: string, right: string): number {
  return textCollator.compare(left, right);
}

export function compareCaseInsensitiveText(left: string, right: string): number {
  return caseInsensitiveCollator.compare(left, right);
}

export function compareNaturalCaseInsensitiveText(left: string, right: string): number {
  return naturalCaseInsensitiveCollator.compare(left, right);
}
