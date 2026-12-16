import { isStructuredTrpcError } from "@dofek/telemetry/handled-failure";

const tlsFailures = new Map([
  ["DOFEK_TLS_1200", "secure_connection_failed"],
  ["DOFEK_TLS_1201", "server_certificate_bad_date"],
  ["DOFEK_TLS_1202", "server_certificate_untrusted"],
  ["DOFEK_TLS_1203", "server_certificate_unknown_root"],
  ["DOFEK_TLS_1204", "server_certificate_not_yet_valid"],
  ["DOFEK_TLS_1205", "client_certificate_rejected"],
  ["DOFEK_TLS_1206", "client_certificate_required"],
]);

function tlsFailureClass(error: unknown): string {
  if (!(error instanceof Error) || isStructuredTrpcError(error)) return "unknown";
  const failure = error.cause instanceof Error ? error.cause : error;
  if (isStructuredTrpcError(failure) || !("code" in failure) || typeof failure.code !== "string")
    return "unknown";
  return tlsFailures.get(failure.code) ?? "unknown";
}

export function syncLogDiagnostics(error: unknown, outcome: unknown) {
  const tlsFailure = tlsFailureClass(error);
  const syncLogOutcome =
    typeof outcome === "string" && ["success", "degraded", "error"].includes(outcome)
      ? outcome
      : "unknown";

  return {
    error: new Error(`Failed to save sync history (${tlsFailure})`),
    tags: {
      tlsFailure,
      syncLogOutcome,
    },
  };
}
