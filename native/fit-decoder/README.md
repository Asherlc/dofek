# Native FIT decoder

This directory is a self-contained C++ project that streams Garmin FIT messages to the Node
application over newline-delimited JSON. Its
[decoder implementation](src/fit-decoder.cpp) performs two constant-memory passes: the first emits
file metadata and a field-occurrence table capped at 4,096 unique message/field pairs, and the
second emits record or weight messages, raw `device_info` observations and, for structured
activities, raw workout structure in batches of at most
250 messages and 512 KiB. Every
protocol message is capped at 512 KiB, as enforced by the
[native protocol test](tests/VerifyProtocol.cmake). The decoder waits for a `continue`
acknowledgement after metadata and each batch, so persistence can apply
backpressure without waiting after the final `end` message.

The project builds against Garmin's official
[FIT C++ SDK](https://github.com/garmin/fit-cpp-sdk). Manifest-mode
[vcpkg](https://learn.microsoft.com/vcpkg/concepts/manifest-mode) installs the dependency from the
repository-owned `garmin-fit-sdk` overlay port. That port pins release `21.223.0` to its exact
upstream Git commit, builds it as a static library, and exposes a standard CMake package target.
Garmin's SDK remains subject to its own
[FIT SDK license](https://github.com/garmin/fit-cpp-sdk/blob/main/LICENSE.txt).

## Build

Install CMake 3.24 or newer, Ninja, and vcpkg. Set `VCPKG_ROOT` to the vcpkg checkout, then run:

```sh
cmake --preset release
cmake --build --preset release
```

The executable is written to `.build/fit-decoder/bin/dofek-fit-decoder` at the repository root.
[`CMakePresets.json`](https://cmake.org/cmake/help/latest/manual/cmake-presets.7.html) is the canonical
shared build configuration for local development, CI, and editor integrations. The preset selects
the [vcpkg CMake toolchain](https://learn.microsoft.com/vcpkg/users/buildsystems/cmake-integration),
and `vcpkg-configuration.json` registers the local overlay port and pins the upstream registry
baseline.

## Protocol

The executable accepts one FIT file path. It emits a `metadata` message, zero or more `records`,
`weights`, `devices`, or `workout-structure` batches, and one `end` message. Metadata includes
`fileId`, the first raw
`file_id` message or `null` when absent. `devices` batches contain unmodified decoded
`device_info` fields, including repeated and partial observations. Fields retain SDK names such
as `device_index` and `serial_number` and numeric enum values. FIT describes file creation and
device observations separately; see Garmin's [activity file documentation](https://developer.garmin.com/fit/articles/file-types/activity.html).

A FIT activity with Workout messages emits workout structure, including raw laps, steps, workouts,
zone targets and splits. Split messages also stream from activity files without a Workout, without
enabling lap streaming for those files. Each entry has its `messageType` (`workout`, `workout_step`,
`lap`, `zones_target`, or `split`) and `raw` fields. FIT `start_time` and `end_time` fields are
formatted as ISO timestamps.
These retain Garmin's main field names and units. For a time-based step, `duration_value`
uses milliseconds. A lap's `total_elapsed_time` uses seconds. The workout-step index on a
lap links the recorded lap to its prescribed step. See Garmin's
[workout file documentation](https://developer.garmin.com/fit/file-types/workout/).

Metadata always includes `recoveryError`, which is `null` for a clean decode. A Garmin SDK decode
failure is recoverable only when the file declares activity type, contains no weight messages, the
metadata pass decoded at least one timestamped record, and the physical file does not extend beyond
the first segment's declared end. Intact chained files continue through normal SDK decoding; damaged
chained files remain fatal. In a recoverable single-segment file, the decoder streams only fully
decoded messages, flushes and acknowledges the final batch as usual, and includes the SDK error text
in `recoveryError`. Invalid headers, unsupported files, weight files, empty records, protocol, I/O,
and resource-bound failures remain fatal. The metadata and streaming passes must agree on the decode
result and complete timestamped record count.

The second pass preserves the relative order of streamed messages, flushing the current batch when
its type changes. `end.messageCount` counts all entries in those batches. The caller must write
`continue` followed by a newline to standard input after metadata and each batch. Any unrecovered malformed file, oversized individual
message, missing acknowledgement, or write failure terminates the process with a nonzero exit status.
The process returns 2 for incorrect arguments, 3 for malformed or over-limit FIT input and 1 for
operational failures such as an unreadable or missing file. Recoverable single-segment activity errors still
return 0 with the recovery warning in metadata.
The [decoder source](src/fit-decoder.cpp), [protocol test](tests/VerifyProtocol.cmake),
[recovery test](tests/VerifyRecovery.cmake), [hardware protocol test](tests/VerifyHardware.cmake), and
[integer-fidelity test](tests/FieldJsonTest.cpp) are the authoritative contract and validation
sources.
