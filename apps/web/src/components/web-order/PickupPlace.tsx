"use client";

import { useLocale } from "@/i18n/locale-context";

export function MapPinIcon({ size = 16 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M12 21s-7-6.2-7-11.5a7 7 0 0 1 14 0C19 14.8 12 21 12 21Z" />
      <circle cx="12" cy="9.5" r="2.5" />
    </svg>
  );
}

/**
 * "Pick up from: {branch}", its address, and "Open in Google Maps" (new tab).
 * Used in the checkout sheet (Pickup chosen) and on the order status page.
 */
export function PickupPlace({
  name,
  address,
  mapsUrl,
  testId,
}: {
  name: string;
  address?: string;
  mapsUrl?: string | null;
  testId: string;
}) {
  const { t } = useLocale();
  if (!name && !address) return null;
  return (
    <div className="wo-place" data-testid={testId}>
      <span className="wo-place-icon">
        <MapPinIcon size={18} />
      </span>
      <div className="wo-place-text">
        <p className="wo-place-line">
          <span className="wo-place-label">{t("woPickupFrom")}:</span> <bdi className="wo-place-name">{name}</bdi>
        </p>
        {/* Own line: branch names often carry a dash already ("Brovo Bites — Main"). */}
        {address ? <p className="wo-place-addr">{address}</p> : null}
        {mapsUrl ? (
          <a href={mapsUrl} target="_blank" rel="noopener noreferrer" className="wo-place-maps" data-testid={`${testId}-maps`}>
            {t("woOpenInMaps")}
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" />
            </svg>
          </a>
        ) : null}
      </div>
    </div>
  );
}
