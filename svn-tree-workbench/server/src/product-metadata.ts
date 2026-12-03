import brand from "../../brand/sealsvn/brand.json" with { type: "json" };

function requireBrandString(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`SealSVN brand metadata ${field} is invalid.`);
  return value;
}

export const PRODUCT_DISPLAY_NAME = requireBrandString(brand.displayName, "displayName");
export const PRODUCT_BRAND_COLOR = requireBrandString(brand.brandColor, "brandColor");
