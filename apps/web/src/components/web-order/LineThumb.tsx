"use client";

import { BrandLogo } from "@/components/Brand";
import { MenuMediaImage } from "@/components/MenuMediaImage";

/** The logo path resolveProductImage gives a product with no photo. */
const LOGO_SRC = "/logo.png";

/**
 * A small rounded photo of a basket line (cart sheet). Served and resized by
 * ImageKit through MenuMediaImage; no photo → our BB mark on a brand tile.
 * Decorative: the product name sits right beside it.
 */
export function LineThumb({ src }: { src: string }) {
  const photo = src.trim() && src.trim() !== LOGO_SRC ? src.trim() : "";
  return (
    <span className={`wo-thumb${photo ? "" : " is-brand"}`} aria-hidden>
      {photo ? (
        <MenuMediaImage src={photo} alt="" sizes="64px" quality={75} />
      ) : (
        <BrandLogo size="sm" className="wo-thumb-logo" />
      )}
    </span>
  );
}
