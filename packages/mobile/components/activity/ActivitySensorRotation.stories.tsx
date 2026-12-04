import type { Meta, StoryObj } from "@storybook/react-native";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { type OperationResultObservable, TRPCClientError, type TRPCLink } from "@trpc/client";
import type { AppRouter } from "dofek-server/router";
import { useMemo } from "react";
import { View } from "react-native";
import { z } from "zod";
import { trpc } from "../../lib/trpc";
import { ActivitySensorRotation } from "./ActivitySensorRotation";
import {
  processingRotationDevices,
  rotationActivityId,
  rotationDevices,
  rotationReplay,
} from "./ActivitySensorRotation.fixtures";

type Scenario =
  | "devices"
  | "processing"
  | "loading"
  | "replayLoading"
  | "error"
  | "empty"
  | "estimated";
const replayInput = z.object({ sourceId: z.string() });

function Preview({ scenario }: { scenario: Scenario }) {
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
          <ActivitySensorRotation key={scenario} activityId={rotationActivityId} />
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
export const Processing: Story = { args: { scenario: "processing" } };
export const EstimatedRotation: Story = {
  args: { scenario: "estimated" },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Load rotation" }));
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
