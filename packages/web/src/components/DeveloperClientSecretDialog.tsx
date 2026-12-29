import type { DeveloperClientSecret } from "@dofek/auth/developer-clients";
import { userFacingErrorMessage } from "@dofek/format/user-facing-error";
import { useEffect, useRef, useState } from "react";
import { captureException } from "../lib/telemetry.ts";
import { ModalDialog, ModalDialogDescription, ModalDialogTitle } from "./ModalDialog.tsx";

interface DeveloperClientSecretDialogProps {
  onDismiss: () => void;
  secret: DeveloperClientSecret | null;
}

export function DeveloperClientSecretDialog({
  onDismiss,
  secret,
}: DeveloperClientSecretDialogProps) {
  const activityApp = secret?.client.scopes.includes("activity:write");
  const credentialContext = secret
    ? `${secret.client.clientId}:${secret.client.lastRotatedAt}`
    : null;
  const copyGeneration = useRef(0);
  const [copyError, setCopyError] = useState<{
    credentialContext: string | null;
    generation: number;
    message: string;
  } | null>(null);

  useEffect(() => {
    copyGeneration.current += 1;
    setCopyError((currentError) =>
      currentError?.credentialContext === credentialContext ? currentError : null,
    );
  }, [credentialContext]);

  async function copy(value: string): Promise<void> {
    const generation = copyGeneration.current + 1;
    copyGeneration.current = generation;
    setCopyError(null);
    try {
      await navigator.clipboard.writeText(value);
    } catch (error: unknown) {
      captureException(error, { source: "developer-client-copy" });
      if (generation !== copyGeneration.current) return;
      setCopyError({
        credentialContext,
        generation,
        message: "Copy failed. Select and copy the value manually.",
      });
    }
  }

  function dismiss(): void {
    copyGeneration.current += 1;
    setCopyError(null);
    onDismiss();
  }

  return (
    <ModalDialog
      open={secret !== null}
      onClose={dismiss}
      contentClassName="w-[calc(100%-2rem)] max-w-lg rounded-xl border border-border bg-surface-solid p-6 shadow-2xl"
    >
      <ModalDialogTitle className="text-lg font-semibold text-foreground">
        {activityApp ? "Activity uploads enabled" : "Save your developer credential"}
      </ModalDialogTitle>
      <ModalDialogDescription className="mt-2 text-sm text-muted">
        {activityApp
          ? "Use this client ID with OAuth and PKCE. You can find it again in Developer integrations."
          : "This secret is shown only once and cannot be recovered. Store it securely before closing."}
      </ModalDialogDescription>

      {secret ? (
        <div className="mt-5 space-y-4">
          <div className="space-y-1">
            <div className="text-xs font-medium uppercase tracking-wide text-muted">Client ID</div>
            <div className="flex items-center gap-2">
              <code className="min-w-0 flex-1 select-all overflow-x-auto rounded bg-background p-2 text-sm text-foreground">
                {secret.client.clientId}
              </code>
              <button
                type="button"
                onClick={() => void copy(secret.client.clientId)}
                aria-label="Copy client ID"
                className="rounded border border-border px-3 py-2 text-sm text-foreground"
              >
                Copy
              </button>
            </div>
          </div>
          {!activityApp && (
            <div className="space-y-1">
              <div className="text-xs font-medium uppercase tracking-wide text-muted">
                Client secret
              </div>
              <div className="flex items-center gap-2">
                <code className="min-w-0 flex-1 select-all overflow-x-auto rounded bg-background p-2 text-sm text-foreground">
                  {secret.clientSecret}
                </code>
                <button
                  type="button"
                  onClick={() => void copy(secret.clientSecret)}
                  aria-label="Copy client secret"
                  className="rounded border border-border px-3 py-2 text-sm text-foreground"
                >
                  Copy
                </button>
              </div>
            </div>
          )}
          {copyError?.generation === copyGeneration.current &&
          copyError.credentialContext === credentialContext ? (
            <p role="alert" className="text-sm text-red-400">
              {userFacingErrorMessage(
                copyError,
                "The client secret could not be copied. Please try again.",
              )}
            </p>
          ) : null}
          <div className="flex justify-end">
            <button
              type="button"
              onClick={dismiss}
              className="rounded bg-accent px-4 py-2 text-sm font-medium text-on-accent"
            >
              {activityApp ? "Done" : "I saved the secret"}
            </button>
          </div>
        </div>
      ) : null}
    </ModalDialog>
  );
}
