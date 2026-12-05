import { formatTimeOnly } from "@dofek/format/format";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { type OperationResultObservable, TRPCClientError, type TRPCLink } from "@trpc/client";
import type { AppRouter } from "dofek-server/router";
import { useMemo, useRef } from "react";
import { z } from "zod";
import { trpc } from "../lib/trpc.ts";
import {
  activityId,
  devices,
  processingDevices,
  replay,
} from "./ActivitySensorRotation.fixtures.ts";
import { ActivitySensorRotation } from "./ActivitySensorRotation.tsx";

type Scenario =
  | "devices"
  | "processing"
  | "loading"
  | "replayLoading"
  | "error"
  | "empty"
  | "estimated";
const replayInput = z.object({ sourceId: z.string() });
const activityStartedAt = "2026-03-18T07:00:00Z";

function Preview({ scenario }: { scenario: Scenario }) {
  const chartTime = useRef<((timestamp: number | null) => void) | null>(null);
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
                    ? { ...devices, devices: [], motionDevices: [] }
                    : scenario === "processing"
                      ? processingDevices
                      : devices;
                observer.next?.({ result: { data: { ...data, continuousReplay: true } } });
              } else {
                const input = replayInput.parse(op.input);
                const data = {
                  sourceId: input.sourceId,
                  frames: [
                    ...replay(input.sourceId, 0).frames,
                    ...replay(input.sourceId, 30).frames,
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
        <div className="w-full max-w-lg">
          {scenario === "estimated" && (
            <div className="mb-3 flex gap-3">
              <button
                type="button"
                onClick={() => chartTime.current?.(Date.parse(activityStartedAt) + 30_000)}
              >
                Preview chart time
              </button>
              <button type="button" onClick={() => chartTime.current?.(null)}>
                Clear chart time
              </button>
            </div>
          )}
          <ActivitySensorRotation
            key={scenario}
            activityId={activityId}
            activityStartedAt={activityStartedAt}
            onRegisterChartTime={chartTime}
          />
        </div>
      </QueryClientProvider>
    </trpc.Provider>
  );
}

const meta = {
  title: "Activity/Sensor Rotation",
  component: ActivitySensorRotation,
  args: { activityId },
  render: () => <Preview scenario="devices" />,
} satisfies Meta<typeof ActivitySensorRotation>;
export default meta;
type Story = StoryObj<typeof meta>;

export const WhoopAndGenericSensor: Story = {};
export const Processing: Story = { render: () => <Preview scenario="processing" /> };
export const EstimatedRotation: Story = {
  render: () => <Preview scenario="estimated" />,
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Load rotation" }));
    await canvas.findByRole("slider", { name: "Rotation timeline" });
    await userEvent.click(canvas.getByRole("button", { name: "Preview chart time" }));
    await canvas.findByText(
      formatTimeOnly(new Date(Date.parse(activityStartedAt) + 30_000), { seconds: true }),
    );
  },
};
export const Loading: Story = { render: () => <Preview scenario="loading" /> };
export const LoadingReplay: Story = {
  render: () => <Preview scenario="replayLoading" />,
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Load rotation" }));
  },
};
export const Empty: Story = { render: () => <Preview scenario="empty" /> };
export const LoadError: Story = { render: () => <Preview scenario="error" /> };
