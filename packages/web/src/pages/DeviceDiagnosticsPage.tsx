import { shiftDateYmd } from "@dofek/format/format";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import type { DeviceDiagnosticsCoverage } from "../../../server/src/contracts/device-diagnostics.ts";
import { DeviceDiagnosticsTimeline } from "../components/DeviceDiagnosticsTimeline.tsx";
import { PageLayout } from "../components/PageLayout.tsx";
import { useTodayQueryDate } from "../hooks/useTodayQueryDate.ts";
import { trpc } from "../lib/trpc.ts";

const dateControlClass =
  "min-h-11 rounded-md border border-border bg-surface px-3 text-sm text-foreground hover:bg-surface-secondary disabled:cursor-not-allowed disabled:opacity-50";

export function DeviceDiagnosticsPage() {
  const today = useTodayQueryDate();
  const [selectedDate, setSelectedDate] = useState<string>();
  const date = selectedDate ?? today;
  const query = trpc.deviceDiagnostics.dailyCoverage.useQuery({ date });
  const [lastCoverage, setLastCoverage] = useState<DeviceDiagnosticsCoverage>();
  if (query.data && query.data !== lastCoverage) setLastCoverage(query.data);

  return (
    <PageLayout
      title="Device Diagnostics"
      headerChildren={
        <Link
          to="/settings"
          search={{ tab: "data-sources" }}
          className="inline-flex min-h-11 items-center text-sm font-medium text-accent hover:underline"
        >
          Back to Data Sources
        </Link>
      }
    >
      <fieldset className="flex flex-wrap items-center gap-2">
        <legend className="sr-only">Day navigation</legend>
        <button
          type="button"
          aria-label="Previous day"
          onClick={() => setSelectedDate(shiftDateYmd(date, -1))}
          className={dateControlClass}
        >
          Previous
        </button>
        <input
          type="date"
          aria-label="Date"
          value={date}
          max={today}
          onChange={(event) => {
            const value = event.currentTarget.value;
            if (value && value <= today) setSelectedDate(value);
          }}
          className={dateControlClass}
        />
        <button
          type="button"
          aria-label="Next day"
          disabled={date >= today}
          onClick={() => setSelectedDate(shiftDateYmd(date, 1))}
          className={dateControlClass}
        >
          Next
        </button>
        <button
          type="button"
          disabled={date === today}
          onClick={() => setSelectedDate(undefined)}
          className={dateControlClass}
        >
          Today
        </button>
      </fieldset>
      <DeviceDiagnosticsTimeline
        date={date}
        data={query.error ? query.data : (query.data ?? lastCoverage)}
        error={query.error}
        loading={query.isPending}
        refreshing={query.isFetching}
        onRetry={() => void query.refetch()}
      />
    </PageLayout>
  );
}
