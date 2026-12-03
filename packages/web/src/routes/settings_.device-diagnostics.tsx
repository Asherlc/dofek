import { createFileRoute } from "@tanstack/react-router";
import { DeviceDiagnosticsPage } from "../pages/DeviceDiagnosticsPage.tsx";

export const Route = createFileRoute("/settings_/device-diagnostics")({
  component: DeviceDiagnosticsPage,
});
