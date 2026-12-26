"use client";

import { colorHex, type Product } from "@/data/products";

/**
 * Card-level color switcher. Mirrors the product-detail design exactly:
 * 48x14 rectangular bars + uppercase "COLOR: X" label + sliding 20x2 marker.
 */
export function ProductColorSwatches({
  product,
  color,
  onChange,
  className = "",
  max = 4,
  showLabel = false,
}: {
  product: Product;
  color: string;
  onChange: (color: string) => void;
  className?: string;
  max?: number;
  showLabel?: boolean;
}) {
  const colors = product.colors;
  if (colors.length < 2) return null;

  return (
    <div className={`pcsw pcsw--inline ${className}`.trim()}>
      {showLabel && <span className="pcsw__label">COLOR: {color.toUpperCase()}</span>}
      <div className="pcsw__wrap">
        {colors.slice(0, max).map((c) => {
          const isActive = c === color;
          return (
            <button
              key={c}
              type="button"
              className="pcsw__bar"
              aria-label={`Show ${product.name} in ${c}`}
              aria-pressed={isActive}
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                onChange(c);
              }}
              style={{ background: colorHex[c] || "#ddd" }}
            >
              <span className="pcsw__fill" aria-hidden="true" style={{ background: colorHex[c] || "#ddd" }} />
            </button>
          );
        })}
      </div>
    </div>
  );
}
