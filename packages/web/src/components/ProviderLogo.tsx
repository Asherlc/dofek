/**
 * Brand logos for data providers and identity providers.
 * SVGs from Simple Icons (MIT license), PNGs from Apple App Store / provider websites.
 * Files live in public/logos/ and are served by Vite as static assets.
 */

import { garminDeviceThumbnail } from "@dofek/providers/garmin-devices";
import {
  BRAND_COLORS,
  PROVIDER_LABELS,
  providerLabel,
  providerLogoId,
  providerLogoType,
  providerSourceLogo,
} from "@dofek/providers/providers";
import { createLogoLoadTimer } from "@dofek/telemetry/display-wait";
import { type SyntheticEvent, useCallback, useLayoutEffect, useMemo, useState } from "react";
import { captureDisplayWait } from "../lib/posthog";
import { captureException } from "../lib/telemetry";

export { providerLabel };

interface ProviderLogoProps {
  /** Provider ID (e.g. "strava", "ride-with-gps") */
  provider: string;
  sourceName?: string | null;
  /** Width & height in px (default 20) */
  size?: number;
  className?: string;
}

function logoUrl(provider: string): string | null {
  const type = providerLogoType(provider);
  if (type) return `/logos/${providerLogoId(provider)}.${type}`;
  return null;
}

function isLogoVisible(event: SyntheticEvent<HTMLImageElement>): boolean {
  if (document.visibilityState !== "visible") return false;
  const rect = event.currentTarget.getBoundingClientRect();
  return (
    rect.bottom > 0 &&
    rect.right > 0 &&
    rect.top < window.innerHeight &&
    rect.left < window.innerWidth
  );
}

function GarminThumbnail({
  imageUrl,
  sourceName,
  size,
  className,
}: {
  imageUrl: string;
  sourceName?: string | null;
  size: number;
  className: string;
}) {
  const [failed, setFailed] = useState(false);
  if (failed) return <ProviderLogo provider="garmin" size={size} className={className} />;
  return (
    <img
      src={imageUrl}
      alt=""
      width={size}
      height={size}
      style={{ objectFit: "contain" }}
      className={`shrink-0 ${className}`}
      aria-hidden="true"
      onError={() => {
        setFailed(true);
        captureException(new Error("Unable to load Garmin device thumbnail"), {
          provider: "garmin",
          sourceName,
          imageUrl,
        });
      }}
    />
  );
}

export function ProviderLogo({
  provider,
  sourceName,
  size = 20,
  className = "",
}: ProviderLogoProps) {
  const source = providerSourceLogo(provider, sourceName);
  const resolvedProvider = source.provider;
  const thumbnail =
    !source.viaAppleHealth && resolvedProvider === "garmin"
      ? garminDeviceThumbnail(sourceName)
      : null;
  const url = logoUrl(resolvedProvider);
  // This instance loads at most one first-party image: the Apple Health badge
  // (the recursive child tracks the main logo) or the provider logo itself.
  // Third-party thumbnails and the letter fallback are never timed.
  const imageUrl = source.viaAppleHealth ? "/logos/apple_health.png" : thumbnail ? null : url;
  const timer = useMemo(
    () => (imageUrl ? createLogoLoadTimer(captureDisplayWait) : null),
    [imageUrl],
  );
  useLayoutEffect(() => timer?.start(), [timer]);
  const onLogoLoad = useCallback(
    (event: SyntheticEvent<HTMLImageElement>) => {
      timer?.finish(() => isLogoVisible(event));
    },
    [timer],
  );

  if (source.viaAppleHealth) {
    const badgeSize = Math.round(size * 0.45);
    return (
      <span
        className={`relative inline-flex shrink-0 ${className}`}
        style={{ width: size, height: size }}
        aria-hidden="true"
      >
        <ProviderLogo provider={resolvedProvider} size={size} />
        <img
          key={imageUrl}
          src="/logos/apple_health.png"
          alt=""
          onLoad={onLogoLoad}
          style={{
            position: "absolute",
            bottom: 0,
            right: 0,
            width: badgeSize,
            height: badgeSize,
            borderRadius: badgeSize * 0.2,
          }}
        />
      </span>
    );
  }
  if (thumbnail) {
    return (
      <GarminThumbnail
        key={thumbnail}
        imageUrl={thumbnail}
        sourceName={sourceName}
        size={size}
        className={className}
      />
    );
  }

  if (url) {
    return (
      <img
        key={url}
        src={url}
        alt=""
        width={size}
        height={size}
        onLoad={onLogoLoad}
        style={{ borderRadius: size * 0.2 }}
        className={`shrink-0 ${className}`}
        aria-hidden="true"
      />
    );
  }

  // Styled letter fallback for providers without a logo file
  const label = PROVIDER_LABELS[resolvedProvider] ?? resolvedProvider;
  const letter = label[0]?.toUpperCase() ?? "?";
  const color = BRAND_COLORS[resolvedProvider] ?? "#6b8a6b";
  const fontSize = Math.round(size * 0.55);

  return (
    <span
      className={`inline-flex items-center justify-center shrink-0 ${className}`}
      style={{
        width: size,
        height: size,
        borderRadius: size * 0.2,
        backgroundColor: color,
        color: "#fff",
        fontSize,
        fontWeight: 600,
        lineHeight: 1,
      }}
      aria-hidden="true"
    >
      {letter}
    </span>
  );
}
