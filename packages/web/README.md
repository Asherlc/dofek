# Dofek Web

The web dashboard for Dofek. A modern React SPA built with Vite, TypeScript, and Tailwind CSS.

The [dashboard](src/pages/Dashboard.tsx) presents processing status, recorded
health measurements, personal-baseline comparisons, and insights. The
[Recovery view](src/routes/training/recovery.tsx) presents HRV, sleep analytics,
and existing daily skin-temperature measurements with the selected date range and units;
custom recovery, 0–21 strain, and sleep-performance scores and their daily
recommendations have been retired as described in the
[removal scope](../../docs/superpowers/specs/2026-11-03-remove-daily-scores-design.md).

## Architecture

- **React + TypeScript**: Functional components with hooks.
- **TanStack Router**: Type-safe routing defined in `src/routes/` and generated in `src/routeTree.gen.ts`.
- **tRPC + TanStack Query**: Data fetching layer (`src/lib/trpc.ts`) with built-in caching and invalidation.
- **Storybook**: Component library development and documentation (`.stories.tsx` files).
- **PostHog**: Product analytics and session recording.

## Key Implementation Details

- **tRPC Client**: Configured with `httpBatchStreamLink` in `src/lib/trpc.ts` to support streamed responses from the server. Automatically redirects to `/login` on 401 errors.
- **Layout Management**: Uses `DashboardLayoutProvider` to manage dashboard widget placement and persistent grid states.
- **Admin tables**: Use TanStack Table v9's `useTable` with core features and render all rows in each server-provided page. Keep pagination in the admin query, following the [v9 migration guide](https://tanstack.com/table/latest/docs/framework/react/guide/migrating).
- **Nutrition history**: The Nutrition page renders read-only nutrition history, totals, source resolution, and analytics.
- **Sets and performance.** The selected exercise and equipment show an estimated single-rep strength trend from the existing server history. Inspect a chart point to see its logged load and reps. Recorded sessions starts closed and contains the rep-count comparison and source details. [Strength comparison](src/components/StrengthLoggedSetComparison.tsx) · [Estimate eligibility](../server/src/repositories/strength-set-estimate.ts).
- **Strength exercise order.** The Strength page pairs estimated strength with one searchable Exercise selector fed by `strength.exerciseHistory`. The chart shows the observed estimate for the selected lift. A closed set-details table shows Crimpd order evidence aligned by set number, with loads in their recorded units and missing cells marked "Not recorded". Guidance is conditional on the lift being a priority. The disclosure links the ACSM position stand. Sources: [chart component](src/components/EstimatedMaxChart.tsx), [server contract](../server/src/contracts/strength-exercise-history.ts), [Crimpd set export](https://crimpd.com/docs/data-export/#setscsv), [ACSM position stand](https://pmc.ncbi.nlm.nih.gov/articles/PMC12965823/#T6).
- **Sleep stages**: The [Sleep page](src/pages/SleepPage.tsx) keeps its stage timeline date independent of the trend range and uses the server's latest available sleep date for its initial selection.
  The [stage chart](src/components/Hypnogram.tsx) uses four labeled lanes with
  solid start/end interval blocks and blank gaps. Hover, tap, or select an exact
  value in the data disclosure to inspect the stage, times, and server-computed
  duration. When the server marks every asleep interval `stage_unspecified`
  (timings recorded without stage detail), the chart shows Awake and Asleep
  lanes instead of four stage lanes, explains that stages were unavailable, and
  labels those intervals Asleep in the data disclosure and selection detail. The
  recorded interval times and duration are unchanged. It uses ECharts' [custom interval rendering](https://github.com/apache/echarts-doc/blob/master/en/tutorial/custom-series.md).
- **Late workouts & sleep**: Sleep Insights follows the selected trend range and
  shows the effective dates, matched nights, and measured-load count. Open **View
  nights** to compare workout finish and sleep onset with usual onset, and to
  inspect why load may be unavailable. Source records and reference nights have
  their own disclosure. The study suggestion appears below the observed evidence.
  While the server rechecks the account’s history access, the card shows refresh
  status and keeps the selected night ready for the new result.
  [Leota et al., 2025](https://doi.org/10.1038/s41467-025-58271-x)
- **Current findings.** The dashboard shows qualifying findings from the
  shared Insights API. Sleep and Climbing show findings for their category.
  The dashboard highlights overnight readings and body-trend changes. Open
  **View comparison** to see the two body-trend periods and measurement counts.
  Selecting a chart range affects chart data. Each current finding uses its
  own comparison window. [Findings API](../server/README.md#current-insights-findings) ·
  [Disclosure pattern](https://www.w3.org/WAI/ARIA/apg/patterns/disclosure/)
- **Unit System**: A global `UnitProvider` handles conversion between metric and imperial units across the application.
- **Charts**: Custom visualization components (e.g., `TimeSeriesChart`, `PmcChart`, `Hypnogram`) built on top of ECharts and `react-native-svg` (shared patterns).
- **Route comparison**: The hiking page's [route picker](src/components/ActivityComparisonChart.tsx) shows one GPS-matched route at a time, with dated pace dots and faster pace higher on the axis. Route choices include distance, the server's attempt count, and dates to distinguish repeated generic names. The attempts disclosure includes start times, exact formatted metrics, unavailable values, and activity links. Route IDs, timestamps, counts, and nullable pace come from the [shared server-computed contract](../training/src/route-comparison.ts); the chart uses an ECharts [time axis](https://echarts.apache.org/handbook/en/concepts/axis/).
- **Resting heart rate trend**: The dashboard renders the server's trailing seven-calendar-day average as a line without visible point markers. The card and hover labels identify the average; daily readings remain on the heart-rate detail page. See [`Dashboard`](src/pages/Dashboard.tsx) and the [server window calculation](../server/src/repositories/daily-metrics-repository.ts).
- **Climbing strengths**: The climbing page shows a compact type/setting summary and one Filters popover above all charts. Every filter uses independent checkboxes; each All checkbox selects or clears its group and exposes a mixed state for a partial selection, following the [WAI checkbox pattern](https://www.w3.org/WAI/ARIA/apg/patterns/checkbox/). Type includes Bouldering, Lead, Top rope, Follow, and Unroped; overlapping kind/method selectors and the broader Discipline selector are omitted. Attempt scope, Solo status, Protection used, and Route protection stay under More filters with the same checkboxes. Choices match any selected value within a group and intersect across groups, as implemented by the [shared server projection](../server/src/repositories/climbing-rock-observations.ts). Whole climb remains the default scope; selecting both scopes explicitly includes pitch observations. Its [strengths section](src/components/ClimbingStrengths.tsx) offers Styles with a grade-adjusted radar and Progress with a monthly send-rate chart. Wall angle, Hold type, and observed source tag categories apply to every tab; there is no grade picker or format menu. The existing page filters define one selected view; the [server aggregation](../server/src/services/climbing-strengths.ts) supplies one panel per breakdown dimension. The radar compares observed sends with expected sends from context-specific same-grade baselines, computed by the [server](../server/src/services/climbing-strength-profile.ts). Zero on the radar is the usual same-grade result; outside the dashed baseline is stronger and inside weaker. Progress explicitly combines grades, so its changes can reflect difficulty mix. Point and exact-value selection retain source-climb details; climbing contexts, zeros, missing data and unknown results stay distinct. Values come from the [shared server-computed contract](../training/src/climbing-strengths.ts). See the [data exploration guidance](../../docs/data-exploration.md) for the research and interaction rules, including [ONS guidance](https://service-manual.ons.gov.uk/data-visualisation/guidance/interactive-charts-and-animations).
- **Climbing progression**: One grade-colored stack per period combines all types and settings selected in the page filters. The [server projection](../server/src/repositories/climbing-grade-progression.ts) counts distinct recorded climbing dates across that selection before calculating sends per day, so a mixed climbing day counts once. Grades follow the [saved display preferences](../server/src/repositories/climbing-repository.ts); the [shared contract and labels](../training/src/climbing-progression.ts) keep boulder, route, and retained source scales distinct and qualify label collisions. Both clients render the supplied totals and rates; the [web chart](src/components/ClimbingGradeProgressionChart.tsx) stacks the segment rates in ECharts, while the [mobile chart](../mobile/components/ClimbingGradeProgressionChart.tsx) positions segments using the server's stack bounds. The current web page calls `climbing.gradeProgressionV2`; the [router](../server/src/routers/climbing.ts) preserves the complete V1 lane-array response on `climbing.gradeProgression` for older clients.
- **Climbing locations**: The training page renders server-sized circles that split into smaller groups and individual climb locations as the map zooms in. Selecting a location lists its recorded climbs, source-location scope, and attached activities. The [shared response contract](../training/src/climbing-location-map.ts) supplies the zoom bands, counts, and radii; [ClimbingLocationMap](src/components/ClimbingLocationMap.tsx) renders them with [MapLibre markers](https://maplibre.org/maplibre-gl-js/docs/API/classes/Marker/).
  Unattached logs offer **Attach to activity**, which opens the
  [activity picker](src/components/ClimbingLogAttachment.tsx) for that log's
  date. It lists eligible same-day activities with source and local start
  time, preserves the source date, and refreshes the affected queries after
  attachment. Loading, lookup errors, attachment errors, and no eligible
  activity are distinct states. The picker reuses the
  [modal dialog](src/components/ModalDialog.tsx), following the
  [WAI modal-dialog pattern](https://www.w3.org/WAI/ARIA/apg/patterns/dialog-modal/).
- **Error Boundaries**: Granular error handling using `QueryErrorBoundary` and a top-level `ErrorBoundary` in `App.tsx`.


Recorded climbing tags retain source/category attribution in the strengths
breakdown and grouped climb details through the
[shared presentation helpers](../training/src/climbing-tag-presentation.ts).
Catalogue tags stay inside their reference disclosure and do not affect
strengths; see the [source coverage contract](../../docs/climbing-trait-coverage.md).

## Offline behavior

Production builds precache the application shell and hashed static assets with
`vite-plugin-pwa` and Workbox. The service worker does not cache API, auth, or
callback responses. This follows the plugin's
[generated service worker](https://vite-pwa-org.netlify.app/workbox/generate-sw.html)
model without adding runtime caching for health data.

Already-rendered query data remains in memory for five minutes after a route
unmounts, so route-away/back navigation can render the last available value
while TanStack Query checks for fresher data. TanStack documents this
stale-while-revalidate cache lifecycle in its
[caching guide](https://tanstack.com/query/latest/docs/framework/react/guides/caching).
The cache is intentionally not persisted to browser storage and is cleared
when the authenticated user changes.

## Development

**Sensor rotation** appears below Performance in activity details when motion data is
playable or processing. It shows each device's name and type, such as
"Left strap · WHOOP strap", and refreshes the status while raw data is processing.
Select a ready device and choose **Load rotation** to fetch its complete replay.
The load can be cancelled or retried, and scrubbing and playback use the
frames in memory once it finishes. Hover over the Performance chart to preview
the rotation at its clock time. Click the plot to pause rotation at that time
and keep the cursor in place after the pointer leaves. **Play rotation**
continues from the selected time before or during the recording. Orientation
appears when playback reaches a frame with orientation data. At the end of the
replay, **Play rotation** starts it again. The cursor also follows the rotation
timeline slider.
The player draws WHOOP straps as a band with a sensor pod and other devices in
gray. The panel labels recorded orientation and tilt-only data.
See the [server replay contract](../server/src/contracts/activity-sensor-rotation.ts)
and the [metrics chart](src/pages/activity-detail/components/ActivityDetailCharts.tsx).

Activity details show attached climbing logs and same-day attachment suggestions
for climbing activities. Cards group under Area headings and show the
published display grade, concise attempt counts, pitch labels, and server-derived
rock labels through the [shared grouping helper](../training/src/climbing-log-groups.ts)
and [card](src/pages/activity-detail/components/ClimbingLogEntryCard.tsx). Each
Area heading renders the complete recorded root-to-leaf lineage, emphasizing the
final area, and keeps long paths on one focusable line with
[CSS horizontal overflow](https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/Properties/overflow-x).
The activity panel and breakdown use named, focusable scroll sections, following
[MDN's keyboard-scrolling guidance](https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/Properties/overflow#accessibility).
Those two files have an approved exception for Biome's
[`noNoninteractiveTabindex`](https://biomejs.dev/linter/rules/no-noninteractive-tabindex/javascript/)
rule; all other rules remain enabled.
The activity detail page loads attached and suggested climbs through its
[climbing hook](src/pages/activity-detail/useActivityClimbing.ts). The activity
[climbing panel](src/pages/activity-detail/components/ActivityClimbingPanel.tsx)
uses a single-column list grouped by Area beside its shared map; other log
collections retain the responsive [breakdown](src/pages/activity-detail/components/ClimbingLogEntryBreakdown.tsx).
Hovering or keyboard focusing a climb also emphasizes its existing HR chart
line or time range, preserving the current zoom. The
[metrics chart](src/pages/activity-detail/components/ActivityDetailCharts.tsx)
matches the server-supplied annotation ID. Selecting a chart line, time range,
or exact-value climb selects that occurrence in the list and scrolls only the
list to reveal it. Selections expand the chart's zoom only when the selected
climb is outside the visible window. The chart merges updates and disables marker
animation to retain existing elements, following the ECharts
[data update guidance](https://echarts.apache.org/handbook/en/how-to/animation/transition/).
Climbs without recorded timing do not acquire an inferred position.
The provider data viewer's
[record details](src/components/ClimbingLogEntryDetails.tsx) show source links,
published and reported grade collections, known attempt facts, and notes.
Coordinates, internal references, and raw provider payloads are omitted from this
viewer. Missing totals retain one recorded occurrence. Provider
records fetch the selected log's complete graph and retain cached rows during
refresh errors. See the [canonical response contract](../server/src/contracts/climbing-log-contracts.ts).


Training → Cycling shows a demonstrated power profile below the Power Duration Curve.
It follows the Training date range and links each eligible effort and its supporting
body-weight observations to the underlying records. Configured FTP carries its
effective date. See [server profile semantics](../server/README.md#architecture).

Activity-list cards use the stored cycling modality for indoor and virtual
rides, which display duration on the list. The ride detail summary displays
Training Stress Score when available. See
[the card](src/components/ActivityCardContent.tsx) and the
[shared cycling classification](../training/src/endurance-types.ts).

On Activities, choose **Location** and submit a gym or crag name to search
recorded climbing areas. **Look up a place** offers public place choices for
finding nearby GPS activities. The sport filter applies to both. Select
**Clear search** to return to the dated activity list.
[Activities search controls](src/pages/ActivitySearchControls.tsx)

The [activity detail header](src/pages/activity-detail/components/ActivityDetailHeader.tsx) also omits distance
for indoor and virtual cycling. Rides show **Energy Output** in kJ from the
server's full recorded power samples, following the selected power source.
Incomplete coverage carries a **Partial power data** qualifier. This is mechanical
work: a watt is a joule per second ([NIST](https://www.nist.gov/glossary-term/34606)).
The [server query](../server/src/routers/activity.ts) reuses the
[cycling workout calculation](../training/src/cycling-workout-metrics.ts).

The [Activities calendar](src/pages/ActivitiesPage.tsx) groups workouts by
calendar day. Completed opens to the last four weeks, including today. Choose
**This week** for the current Monday–Sunday week. Upcoming shows imported
workout plans for the next 90 days, including today. Planned cards show their
source and any available workout steps. A disconnected provider's retained
plans display their last import date. Training totals use completed activities.

The [Activities cards](src/components/ActivityCardContent.tsx) show an inset map
panel beside activity details on wider screens and below them on narrow screens.
The [mobile Activities list](<../mobile/app/(tabs)/activities.tsx>) shows the same
server-projected preview in a full-width 16:9 panel below each activity's details.
The [map tile](src/components/ActivityMapTile.tsx) also displays climbing-source
locations when an activity has no recorded GPS track. Source points retain
Climb/Area and provider attribution; they are not connected into a route and do
not imply recorded distance or elevation. The
[calendar repository](../server/src/repositories/activities-calendar-repository.ts)
projects map geometry on the server, and recorded GPS takes precedence.

Cards without a map show one downloaded activity image when available; processing
maps keep their panel. The activity detail's
[Photos gallery](src/components/ActivityPhotos.tsx) opens images with captions and
source attribution in the existing accessible modal, following the
[WAI dialog pattern](https://www.w3.org/WAI/ARIA/apg/patterns/dialog-modal/).
The [shared query policy](../training/src/activity-images.ts) renews private signed
links; see [activity image storage and display](../../docs/activity-images.md).

Expected maps retain their space and show a processing status while location data
or initial map tiles are pending. List queries refresh while the server reports a
pending map, and ready maps remain visible during background refreshes. The shared
[map tile](src/components/ActivityMapTile.tsx) and
[route map](src/components/ActivityRouteMap.tsx), and training
[location map](src/components/ClimbingLocationMap.tsx) expose the status to assistive
technology using the [WAI status-message pattern](https://www.w3.org/WAI/WCAG22/Techniques/aria/ARIA22.html).
Interactive maps and thumbnail snapshots use the [shared light/dark style](../training/src/map-style.ts)
with [OpenFreeMap vector tiles](https://openfreemap.org/quick_start/). Interactive maps wait for
MapLibre's [load event](https://maplibre.org/maplibre-gl-js/docs/API/classes/Map/#load);
resource errors retain their connection message and usable route/source points.
Thumbnails render near the viewport through one snapshot queue, capture the map on
[idle](https://maplibre.org/maplibre-gl-js/docs/API/classes/Map/#idle), and release the WebGL
context. Their server-authored center/zoom and SVG overlays share an aspect-preserved frame.

Activity-detail climbing logs and same-day attachment suggestions share
[ActivityClimbingPanel](src/pages/activity-detail/components/ActivityClimbingPanel.tsx):
a grouped list on the left of one interactive map in wide containers, and the
map above the list on narrow screens. Row hover/focus highlights its point;
selecting either a row or marker selects the same occurrence. Numbered list rows
keep repeated names at coincident coordinates individually selectable using
[MapLibre HTML markers](https://maplibre.org/maplibre-gl-js/docs/API/classes/Marker/)
and the [shared grouping model](../training/src/climbing-map.ts).
Area locations are explicitly approximate and retain their provider attribution.
Missing GPS retains the row and its Log details control. Log details opens the existing
[record dialog](src/pages/RecordDetailModal.tsx); closing restores focus to that
control. Source links, status labels, photos and independent Attach states remain
available. The [activity tests](src/pages/ActivityDetailPage.test.tsx) cover route
refresh states, attachment actions and source details. The full
[layout story](src/pages/activity-detail/components/ActivityClimbingPanel.stories.tsx)
exercises hover, focus, selection and repeated coordinate selection on a real map.

```bash
cd packages/web && pnpm dev      # Start Vite dev server (proxies /api to server)
cd packages/web && pnpm build    # Build for production (outputs to dist/)
cd packages/web && pnpm storybook # Start Storybook
pnpm test                        # Run repo-wide Vitest suites from the repo root
```

Activity cards lead with the shared rounded-outline activity icon. A Lineage control
below the content and map opens an anchored flyout to show explicitly
labeled Original and Shared to branches. Separate copies from the same provider remain distinct, while
unconnected records appear as other matching sources. Dofek remains implicit.
See [ActivityCardContent](src/components/ActivityCardContent.tsx) and
[ActivitySourceDisclosure](src/components/ActivitySourceDisclosure.tsx).

The [activity detail header](src/pages/activity-detail/components/ActivityDetailHeader.tsx) places Lineage
beside the title and opens its tree in an anchored flyout. It reuses
[Radix Popover](https://www.radix-ui.com/primitives/docs/components/popover)
for positioning, outside-click dismissal, Escape, and focus restoration. Its required `sourceTree` comes from
the [detail model](../server/src/models/activity.ts); removed records retain
their removal information without an actionable source URL. Empty trees omit
the source row, while unresolved trees with matching records remain expandable.

Both clients render the [shared source-tree contract](../providers-meta/src/activity-source-tree.ts)
from the [server projection](../server/src/models/activity-source-tree.ts).
Retained origin evidence establishes links between source records; membership
and metric priorities do not. Recording-app/device metadata can identify an
earlier source without claiming its record is available. The card button reuses
the same [Radix Popover](https://www.radix-ui.com/primitives/docs/components/popover)
as the detail header and stays independent of activity navigation and selection.

## Activity metric sources

The [source chooser](src/components/ActivityMetricSourcePicker.tsx) displays provider
and attribution icons. The selected source button also shows readable device
names where needed and omits raw UUIDs. Complete source descriptions remain in
hover text and accessible names, following the [WAI accessible-name guidance](https://www.w3.org/WAI/ARIA/apg/practices/names-and-descriptions/).
Both clients consume the same
[structured presentation](../providers-meta/src/activity-metric-source.ts).

Activity views offer independent source controls for heart rate, power, speed,
cadence, elevation, and skin temperature. Each control preselects its existing priority winner
without an Auto option. Choices distinguish providers and devices and apply
only to the current view; saved priorities are unchanged. Heart-rate and power
zones follow their respective selected sources.

`activity.metricSources` lists available sources in the owned activity window,
including standalone recordings and canonical member activities. `activity.stream`
accepts a `sources` map; zone endpoints accept their metric's source ID.
The [source repository](../server/src/repositories/activity-metric-sources-repository.ts) retains zero power, speed, and cadence samples
and negative elevations, excludes invalid heart-rate samples, and preserves
activity ownership and stream downsampling.

The [metric chart](src/pages/activity-detail/components/ActivityDetailCharts.tsx) and
[elevation chart](src/pages/activity-detail/components/ElevationChart.tsx)
position observations by elapsed time and evaluate continuity independently for
each metric. Skin temperature uses selected-device decoded samples and its own
measurement timestamps, so downsampled heart-rate times do not shift its
observations. Other metrics' timestamps do not interrupt a recording. Sparse
observations retain markers; dense recordings show lines with markers on hover.
The [shared presentation policy](../training/src/activity-chart-series.ts) defines
the cadence-based gap rule used by both clients. This follows the distinction
between [differing reporting intervals and missing observations](https://www.datawrapper.de/academy/patchy-data).
The `IndependentMetricTimelines` and `SparseReadings` stories show both cases.

Activity details use one [Lineage disclosure](src/components/ActivitySourceDisclosure.tsx)
with an explicit Original heading, labeled Shared to branches, and, when an Original is known, one divider
and Other heading for additional recordings. Unresolved origins show Original
unknown above the available recordings. The [shared projection](../providers-meta/src/activity-source-hardware.ts)
uses reported recording hardware to name entries without turning device inventory
into sharing steps. Metadata rows are omitted. Errors and retry actions remain
visible while collapsed, following the
[WAI disclosure pattern](https://www.w3.org/WAI/ARIA/apg/patterns/disclosure/).
