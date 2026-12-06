import { useCallback, useRef, useState } from "react";
import type { RotationChartBridge } from "./ActivitySensorRotation";

export function useActivityChartInteraction() {
  const rotationBridge = useRef<RotationChartBridge>({
    timestamp: null,
    listener: null,
    select: null,
  });
  const rotationHover = useRef<((timestamp: number | null) => void) | null>(null);
  const onPreview = useCallback((timestamp: number | null) => {
    rotationHover.current?.(timestamp);
  }, []);
  const [scrollEnabled, setScrollEnabled] = useState(true);
  const onScrubStart = useCallback(() => setScrollEnabled(false), []);
  const onScrubEnd = useCallback(() => setScrollEnabled(true), []);

  return { rotationBridge, rotationHover, onPreview, scrollEnabled, onScrubStart, onScrubEnd };
}
