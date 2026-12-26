import type { Meta, StoryObj } from "@storybook/react-vite";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { httpLink } from "@trpc/client";
import { expect, within } from "storybook/test";
import { withStoryRouter } from "../../.storybook/story-router.tsx";
import { trpc } from "../lib/trpc.ts";
import { FileImportZone } from "./FileImportZone.tsx";

const meta = {
  title: "Providers/FileImportZone",
  component: FileImportZone,
  decorators: [
    withStoryRouter,
    (Story, { args }) => {
      const queryClient = new QueryClient();
      const client = trpc.createClient({
        links: [
          httpLink({
            url: "/api/trpc",
            fetch: async (url) => {
              const path = new URL(String(url), window.location.origin).pathname;
              if (path === "/api/trpc/fileUpload.abort")
                return Response.json({ result: { data: { success: true } } });
              if (path !== "/api/trpc/fileUpload.resume" || !args.activeImport) {
                throw new Error(`Unexpected file import preview request: ${path}`);
              }
              const upload = { state: "processing", progressPercent: args.activeImport.percentage };
              return Response.json({ result: { data: { upload } } });
            },
          }),
        ],
      });
      return (
        <trpc.Provider client={client} queryClient={queryClient}>
          <QueryClientProvider client={queryClient}>
            <Story />
          </QueryClientProvider>
        </trpc.Provider>
      );
    },
  ],
  args: {
    providerId: "garmin-dump",
    importType: "garmin-dump",
    title: "Garmin Dump",
    description: ".zip account export from Garmin",
    accept: ".zip",
  },
} satisfies Meta<typeof FileImportZone>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const Empty: Story = {
  args: {
    activeImport: undefined,
    recentLogs: [],
  },
};

export const ActiveImport: Story = {
  play: async ({ canvasElement }) => {
    const progress = await within(canvasElement).findByRole("progressbar");
    await expect(progress).toHaveAttribute("aria-valuenow", "42");
  },
  args: {
    activeImport: {
      jobId: "file-import-00000000-0000-4000-8000-0000000000f7",
      status: "running",
      percentage: 42,
      message: "Processing import...",
    },
  },
};

export const WithRecentImport: Story = {
  args: {
    recentLogs: [
      {
        id: "garmin-dump-sync-1",
        status: "success",
        syncedAt: "2026-07-19T12:00:00.000Z",
        dataType: "garmin-dump",
        recordCount: 120,
        durationMs: 4_200,
        errorMessage: null,
        authFailureReason: null,
      },
    ],
  },
};
