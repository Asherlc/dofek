import { formatTimeOnly } from "@dofek/format/format";
import { UnitConverter } from "@dofek/format/units";
import type { Meta, StoryObj } from "@storybook/react-native";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { type OperationResultObservable, TRPCClientError, type TRPCLink } from "@trpc/client";
import type { AppRouter } from "dofek-server/router";
import { useMemo } from "react";
import { Pressable, Text, View } from "react-native";
import { z } from "zod";
import { trpc } from "../../lib/trpc";
import { ActivityMetricsCharts } from "./ActivityDetailCharts";
import { ActivitySensorRotation } from "./ActivitySensorRotation";
import {
  processingRotationDevices,
  rotationActivityId,
  rotationDevices,
  rotationReplay,
} from "./ActivitySensorRotation.fixtures";
import { useActivityChartInteraction } from "./useActivityChartInteraction";

type Scenario =
  | "devices"
  | "processing"
  | "loading"
  | "replayLoading"
  | "error"
  | "empty"
  | "estimated"
  | "performance";
const replayInput = z.object({ sourceId: z.string() });
const activityStartedAt = "2026-03-18T07:00:00Z";
const activityEndedAt = "2026-03-18T07:01:00Z";
const metricUnits = new UnitConverter("metric");
const performancePoints = [128, 141, 137, 152, 145].map((heartRate, index) => ({
  recordedAt: new Date(Date.parse(activityStartedAt) + index * 15_000).toISOString(),
  heartRate,
  power: null,
  speed: null,
  cadence: null,
  altitude: null,
  lat: null,
  lng: null,
}));
const ignore = () => {};

function Preview({ scenario }: { scenario: Scenario }) {
  const chart = useActivityChartInteraction();
  const { client, queryClient } = useMemo(() => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const link: TRPCLink<AppRouter> =
      () =>
      ({ op }) => {
        const result: OperationResultObservable<AppRouter, unknown> = {
          subscribe(observer) {
            if (
              scenario === "loading" ||
              (scenario === "replayLoading" && op.path === "activitySensorRotation.timelinePage")
            ) {
              return { unsubscribe() {} };
            }
            if (scenario === "error")
              observer.error?.(new TRPCClientError("Motion data is unavailable."));
            else {
              if (op.path === "activitySensorRotation.devices") {
                const data =
                  scenario === "empty"
                    ? { ...rotationDevices, devices: [], motionDevices: [] }
                    : scenario === "processing"
                      ? processingRotationDevices
                      : rotationDevices;
                observer.next?.({ result: { data: { ...data, continuousReplay: true } } });
              } else {
                const input = replayInput.parse(op.input);
                const data = {
                  sourceId: input.sourceId,
                  frames: [
                    ...rotationReplay(input.sourceId, 0).frames,
                    ...rotationReplay(input.sourceId, 30).frames,
                  ],
                  nextCursor: null,
                };
                if (scenario === "estimated") {
                  for (const frame of data.frames) {
                    if (frame.pose?.method === "recorded") frame.pose.method = "estimated";
                  }
                }
                observer.next?.({ result: { data } });
              }
              observer.complete?.();
            }
            return { unsubscribe() {} };
          },
          pipe() {
            return result;
          },
        };
        return result;
      };
    return { client: trpc.createClient({ links: [link] }), queryClient };
  }, [scenario]);
  return (
    <trpc.Provider client={client} queryClient={queryClient}>
      <QueryClientProvider client={queryClient}>
        <View style={{ width: "100%", maxWidth: 420 }}>
          {scenario === "performance" && (
            <ActivityMetricsCharts
              points={performancePoints}
              sourceControls={[]}
              serverUrl=""
              activityWindow={{ startedAt: activityStartedAt, endedAt: activityEndedAt }}
              cadenceLabel="rpm"
              isClimbingActivity={false}
              highlightedClimbId={null}
              onSelectClimb={ignore}
              hasHr
              hasPower={false}
              hasAltitude={false}
              units={metricUnits}
              hasGps={false}
              onHoverTime={ignore}
              onHoverIndex={ignore}
              onChartTime={chart.onPreview}
              onScrubStart={chart.onScrubStart}
              onScrubEnd={chart.onScrubEnd}
              rotationBridge={chart.rotationBridge}
            />
          )}
          {scenario === "estimated" && (
            <View style={{ flexDirection: "row", gap: 16, marginBottom: 12 }}>
              <Pressable
                accessibilityRole="button"
                onPress={() => chart.onPreview(Date.parse(activityStartedAt) + 30_000)}
              >
                <Text>Preview chart time</Text>
              </Pressable>
              <Pressable accessibilityRole="button" onPress={() => chart.onPreview(null)}>
                <Text>Clear chart time</Text>
              </Pressable>
            </View>
          )}
          <ActivitySensorRotation
            key={scenario}
            activityId={rotationActivityId}
            activityStartedAt={activityStartedAt}
            onRegisterChartTime={chart.rotationHover}
            rotationBridge={scenario === "performance" ? chart.rotationBridge : undefined}
          />
        </View>
      </QueryClientProvider>
    </trpc.Provider>
  );
}

const meta = {
  title: "Activity/Sensor Rotation",
  component: Preview,
  args: { scenario: "devices" },
} satisfies Meta<typeof Preview>;
export default meta;
type Story = StoryObj<typeof meta>;

export const WhoopAndGenericSensor: Story = {};
export const PerformanceCursor: Story = { args: { scenario: "performance" } };
export const Processing: Story = { args: { scenario: "processing" } };
export const EstimatedRotation: Story = {
  args: { scenario: "estimated" },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Load rotation" }));
    await canvas.findByRole("slider", { name: "Rotation timeline" });
    await userEvent.click(canvas.getByRole("button", { name: "Preview chart time" }));
    await canvas.findByText(
      formatTimeOnly(new Date(Date.parse(activityStartedAt) + 30_000), { seconds: true }),
    );
  },
};
export const Loading: Story = { args: { scenario: "loading" } };
export const LoadingReplay: Story = {
  args: { scenario: "replayLoading" },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Load rotation" }));
  },
};
export const Empty: Story = { args: { scenario: "empty" } };
export const LoadError: Story = { args: { scenario: "error" } };
