import { TRPCClientError } from "@trpc/client";
import { describe, expect, it } from "vitest";
import { syncLogDiagnostics } from "./sync-log-diagnostics";

describe("syncLogDiagnostics", () => {
  const tlsFailures = new Map([
    ["DOFEK_TLS_1200", "secure_connection_failed"],
    ["DOFEK_TLS_1201", "server_certificate_bad_date"],
    ["DOFEK_TLS_1202", "server_certificate_untrusted"],
    ["DOFEK_TLS_1203", "server_certificate_unknown_root"],
    ["DOFEK_TLS_1204", "server_certificate_not_yet_valid"],
    ["DOFEK_TLS_1205", "client_certificate_rejected"],
    ["DOFEK_TLS_1206", "client_certificate_required"],
  ]);

  it.each([...tlsFailures])("recognizes wrapped %s", (code, expected) => {
    const result = syncLogDiagnostics(
      TRPCClientError.from(Object.assign(new Error("private"), { code })),
      "success",
    );
    expect(result.tags).toEqual({ syncLogOutcome: "success", tlsFailure: expected });
    expect(result.error.message).not.toContain("private");
    expect(result.error.cause).toBeUndefined();
  });

  it("returns proper error and tags for untrusted trpc errors", () => {
    const trpcError = TRPCClientError.from(
      Object.assign(new Error("private"), { code: "DOFEK_TLS_1202_extra" }),
    );
    const result = syncLogDiagnostics(trpcError, "degraded");

    expect(result.error.message).toBe("Failed to save sync history (unknown)");
    expect(result.tags.tlsFailure).toBe("unknown");
    expect(result.tags.syncLogOutcome).toBe("degraded");
  });

  it("returns proper error and tags for non-trpc errors", () => {
    const error = new Error("some error");
    const result = syncLogDiagnostics(error, "error");

    expect(result.error.message).toBe("Failed to save sync history (unknown)");
    expect(result.tags.tlsFailure).toBe("unknown");
    expect(result.tags.syncLogOutcome).toBe("error");
  });

  it("handles non-Error objects", () => {
    const result = syncLogDiagnostics("not an error", "success");
    expect(result.error.message).toBe("Failed to save sync history (unknown)");
    expect(result.tags.tlsFailure).toBe("unknown");
    expect(result.tags.syncLogOutcome).toBe("success");
  });

  it("rejects a structured server response even with a native-looking cause", () => {
    const cause = Object.assign(new Error("private"), { code: "DOFEK_TLS_1202" });
    const response = Object.assign(new Error("private", { cause }), {
      name: "TRPCClientError",
      shape: {},
    });
    expect(syncLogDiagnostics(response, "private").tags).toEqual({
      syncLogOutcome: "unknown",
      tlsFailure: "unknown",
    });
  });

  it("handles undefined outcome", () => {
    const trpcError = TRPCClientError.from(
      Object.assign(new Error("private"), { code: "DOFEK_TLS_1202" }),
    );
    const result = syncLogDiagnostics(trpcError, undefined);

    expect(result.error.message).toBe("Failed to save sync history (server_certificate_untrusted)");
    expect(result.tags.tlsFailure).toBe("server_certificate_untrusted");
    expect(result.tags.syncLogOutcome).toBe("unknown");
  });
});
