import {
  type ActivityChartSeries,
  nearestActivityChartSample,
} from "@dofek/training/activity-chart-series";
import { useCallback, useMemo, useRef, useState } from "react";
import {
  type GestureResponderEvent,
  PanResponder,
  type PanResponderGestureState,
} from "react-native";

const CHART_PADDING_LEFT = 44;

function isHorizontalScrub({ dx, dy }: PanResponderGestureState): boolean {
  return Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy);
}

interface ChartScrubOptions {
  plotWidth: number;
  series: ActivityChartSeries;
  onHoverIndex?: (index: number | null) => void;
  onHoverTime?: (timestamp: number | null) => void;
  onSelectTime?: (timestamp: number) => void;
  onScrubStart?: () => void;
  onScrubEnd?: () => void;
}

export function useChartScrub({
  plotWidth,
  series,
  onHoverIndex,
  onHoverTime,
  onSelectTime,
  onScrubStart,
  onScrubEnd,
}: ChartScrubOptions) {
  const [touchIndex, setTouchIndex] = useState<number | null>(null);
  const scrubStarted = useRef(false);

  const fromX = useCallback(
    (touchX: number) => {
      const relativeX = touchX - CHART_PADDING_LEFT;
      const normalizedX = Math.max(0, Math.min(1, relativeX / plotWidth));
      const timestamp = series.startedAt + normalizedX * (series.endedAt - series.startedAt);
      return timestamp;
    },
    [plotWidth, series],
  );

  const handleTouch = useCallback(
    (event: GestureResponderEvent) => {
      const timestamp = fromX(event.nativeEvent.locationX);
      const index = nearestActivityChartSample(series.samples, timestamp)?.index ?? null;
      setTouchIndex(index);
      onHoverIndex?.(index);
      onHoverTime?.(timestamp);
    },
    [fromX, onHoverIndex, onHoverTime, series.samples],
  );

  const handleTouchEnd = useCallback(
    (event: GestureResponderEvent, commit: boolean) => {
      // A tap selects an exact time; a horizontal scrub and a scroll takeover stay previews.
      if (commit && !scrubStarted.current) onSelectTime?.(fromX(event.nativeEvent.locationX));
      scrubStarted.current = false;
      setTouchIndex(null);
      onHoverIndex?.(null);
      onHoverTime?.(null);
      onScrubEnd?.();
    },
    [fromX, onHoverIndex, onHoverTime, onSelectTime, onScrubEnd],
  );

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => series.samples.length > 0,
        onMoveShouldSetPanResponder: (_, gestureState) =>
          series.samples.length > 0 && isHorizontalScrub(gestureState),
        onPanResponderGrant: handleTouch,
        onPanResponderMove: (event, gestureState) => {
          if (!scrubStarted.current && isHorizontalScrub(gestureState)) {
            scrubStarted.current = true;
            onScrubStart?.();
          }
          handleTouch(event);
        },
        onPanResponderRelease: (event, { dx, dy }) =>
          handleTouchEnd(event, Math.abs(dx) <= 10 && Math.abs(dy) <= 10),
        onPanResponderTerminate: (event) => handleTouchEnd(event, false),
      }),
    [series, onScrubStart, handleTouch, handleTouchEnd],
  );

  return { touchIndex, panResponder };
}
