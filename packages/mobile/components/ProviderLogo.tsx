import { garminDeviceThumbnail } from "@dofek/providers/garmin-devices";
import {
  BRAND_COLORS,
  PROVIDER_LABELS,
  providerLogoId,
  providerLogoType,
  providerSourceLogo,
} from "@dofek/providers/providers";
import { createLogoLoadTimer } from "@dofek/telemetry/display-wait";
import { useCallback, useLayoutEffect, useMemo, useState } from "react";
import { AppState, Image, StyleSheet, Text, View } from "react-native";
import { SvgUri } from "react-native-svg";
import { captureDisplayWait, captureException } from "../lib/telemetry";

interface ProviderLogoProps {
  /** Provider ID (e.g. "strava", "wahoo") */
  provider: string;
  sourceName?: string | null;
  /** Server base URL for loading logo assets */
  serverUrl: string;
  /** Width & height in px (default 20) */
  size?: number;
}

function logoUrl(serverUrl: string, provider: string): string | null {
  const type = providerLogoType(provider);
  if (type) return `${serverUrl}/logos/${providerLogoId(provider)}.${type}`;
  return null;
}

function GarminThumbnail({
  imageUrl,
  sourceName,
  serverUrl,
  size,
}: {
  imageUrl: string;
  sourceName?: string | null;
  serverUrl: string;
  size: number;
}) {
  const [failed, setFailed] = useState(false);
  if (failed) return <ProviderLogo provider="garmin" serverUrl={serverUrl} size={size} />;
  return (
    <Image
      source={{ uri: imageUrl }}
      style={{ width: size, height: size }}
      resizeMode="contain"
      accessibilityElementsHidden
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

export function ProviderLogo({ provider, sourceName, serverUrl, size = 20 }: ProviderLogoProps) {
  const source = providerSourceLogo(provider, sourceName);
  const resolvedProvider = source.provider;
  const thumbnail =
    !source.viaAppleHealth && resolvedProvider === "garmin"
      ? garminDeviceThumbnail(sourceName)
      : null;
  const url = logoUrl(serverUrl, resolvedProvider);
  // This instance loads at most one first-party image: the Apple Health badge
  // (the recursive child tracks the main logo) or the provider logo itself.
  // Third-party thumbnails and the letter fallback are never timed. The onLoad
  // handler is memoized per source so SvgUri never refetches on rerender.
  const imageUrl = source.viaAppleHealth
    ? `${serverUrl}/logos/apple_health.png`
    : thumbnail
      ? null
      : url;
  const timer = useMemo(
    () => (imageUrl ? createLogoLoadTimer(captureDisplayWait) : null),
    [imageUrl],
  );
  useLayoutEffect(() => timer?.start(), [timer]);
  const onLogoLoad = useCallback(() => {
    timer?.finish(() => AppState.currentState === "active");
  }, [timer]);

  if (source.viaAppleHealth) {
    const badgeSize = Math.round(size * 0.45);
    return (
      <View style={{ position: "relative", width: size, height: size }} accessibilityElementsHidden>
        <ProviderLogo provider={resolvedProvider} size={size} serverUrl={serverUrl} />
        <Image
          source={{ uri: `${serverUrl}/logos/apple_health.png` }}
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
      </View>
    );
  }
  if (thumbnail) {
    return (
      <GarminThumbnail
        key={thumbnail}
        imageUrl={thumbnail}
        sourceName={sourceName}
        serverUrl={serverUrl}
        size={size}
      />
    );
  }

  if (url) {
    return (
      <View
        style={[styles.logoContainer, { width: size, height: size, borderRadius: size * 0.2 }]}
        accessibilityElementsHidden
      >
        {providerLogoType(resolvedProvider) === "svg" ? (
          <SvgUri
            uri={url}
            width={size}
            height={size}
            accessibilityElementsHidden
            onLoad={onLogoLoad}
            onError={captureException}
          />
        ) : (
          <Image
            source={{ uri: url }}
            onLoad={onLogoLoad}
            style={{ width: size, height: size }}
            accessibilityElementsHidden
          />
        )}
      </View>
    );
  }

  // Styled letter fallback for providers without a logo file
  const label = PROVIDER_LABELS[resolvedProvider] ?? resolvedProvider;
  const letter = label[0]?.toUpperCase() ?? "?";
  const color = BRAND_COLORS[resolvedProvider] ?? "#6b8a6b";
  const fontSize = Math.round(size * 0.55);

  return (
    <View
      style={[
        styles.letterContainer,
        { width: size, height: size, backgroundColor: color, borderRadius: size * 0.2 },
      ]}
      accessibilityElementsHidden
    >
      <Text style={[styles.letter, { fontSize }]}>{letter}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  logoContainer: {
    backgroundColor: "transparent",
    overflow: "hidden",
  },
  letterContainer: {
    alignItems: "center",
    justifyContent: "center",
  },
  letter: {
    color: "#fff",
    fontWeight: "600",
  },
});
