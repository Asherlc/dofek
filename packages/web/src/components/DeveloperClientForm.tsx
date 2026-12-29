import {
  DEVELOPER_CLIENT_SCOPES,
  type DeveloperClientInput,
  DeveloperClientInputSchema,
  type DeveloperClientScope,
} from "@dofek/auth/developer-clients";
import { userFacingErrorMessage } from "@dofek/format/user-facing-error";
import { type FormEvent, useRef, useState } from "react";
import type { z } from "zod";

interface DeveloperClientFormProps {
  disabled?: boolean;
  error?: string | null;
  initialValue?: { scope?: DeveloperClientScope; name: string; redirectUris: string[] };
  isSubmitting?: boolean;
  onSubmit: (input: DeveloperClientInput) => Promise<void> | void;
  submitLabel?: string;
}

export function DeveloperClientForm({
  disabled = false,
  error,
  initialValue,
  isSubmitting = false,
  onSubmit,
  submitLabel = "Create integration",
}: DeveloperClientFormProps) {
  const [scope, setScope] = useState<DeveloperClientScope>(
    initialValue?.scope ?? "nutrition:write",
  );
  const [name, setName] = useState(initialValue?.name ?? "");
  const nextRedirectId = useRef(initialValue?.redirectUris.length ?? 1);
  const [redirects, setRedirects] = useState(() =>
    (initialValue?.redirectUris ?? [""]).map((value, id) => ({ id, value })),
  );
  const [validationIssues, setValidationIssues] = useState<z.core.$ZodIssue[]>([]);

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const parsed = DeveloperClientInputSchema.safeParse({
      name,
      redirectUris: redirects.map((redirect) => redirect.value),
      scopes: [scope],
    });
    if (!parsed.success) {
      setValidationIssues(parsed.error.issues);
      return;
    }
    setValidationIssues([]);
    void onSubmit(parsed.data);
  }

  function updateRedirect(index: number, value: string): void {
    setRedirects((current) =>
      current.map((redirect, currentIndex) =>
        currentIndex === index ? { ...redirect, value } : redirect,
      ),
    );
    setValidationIssues([]);
  }

  function removeRedirect(index: number): void {
    setRedirects((current) =>
      current.length === 1 ? current : current.filter((_, currentIndex) => currentIndex !== index),
    );
    setValidationIssues([]);
  }

  return (
    <form aria-label="Developer integration" onSubmit={submit} className="space-y-5">
      <label className="block space-y-1.5">
        <span className="text-sm font-medium text-foreground">Integration name</span>
        <input
          type="text"
          disabled={disabled}
          value={name}
          onChange={(event) => {
            setName(event.target.value);
            setValidationIssues([]);
          }}
          aria-label="Integration name"
          className="w-full rounded-lg border border-border bg-surface-solid px-3 py-2 text-sm text-foreground"
        />
      </label>

      <fieldset className="space-y-3">
        <legend className="text-sm font-medium text-foreground">HTTPS redirect URIs</legend>
        {redirects.map((redirect, index) => (
          <div key={redirect.id} className="flex items-start gap-2">
            <label className="min-w-0 flex-1 space-y-1">
              <span className="sr-only">Redirect URI {index + 1}</span>
              <input
                type="url"
                disabled={disabled}
                value={redirect.value}
                onChange={(event) => updateRedirect(index, event.target.value)}
                aria-label={`Redirect URI ${index + 1}`}
                placeholder="https://integration.example/callback"
                className="w-full rounded-lg border border-border bg-surface-solid px-3 py-2 text-sm text-foreground"
              />
            </label>
            <button
              type="button"
              disabled={disabled || redirects.length === 1}
              onClick={() => removeRedirect(index)}
              aria-label={`Remove redirect URI ${index + 1}`}
              className="rounded border border-border px-3 py-2 text-sm text-muted disabled:opacity-40"
            >
              Remove
            </button>
          </div>
        ))}
        <button
          type="button"
          disabled={disabled}
          onClick={() => {
            const id = nextRedirectId.current;
            nextRedirectId.current += 1;
            setRedirects((current) => [...current, { id, value: "" }]);
          }}
          className="rounded border border-border px-3 py-2 text-sm text-foreground"
        >
          Add redirect URI
        </button>
      </fieldset>

      {!initialValue && (
        <fieldset className="space-y-2">
          <legend className="text-sm font-medium text-foreground">Permission</legend>
          {DEVELOPER_CLIENT_SCOPES.map((option) => (
            <label key={option} className="flex items-center gap-2 text-sm text-foreground">
              <input
                type="radio"
                name="scope"
                value={option}
                disabled={disabled}
                checked={scope === option}
                onChange={() => setScope(option)}
              />
              {option === "activity:write" ? "Upload activities" : "Log nutrition"}
            </label>
          ))}
        </fieldset>
      )}

      {validationIssues.length > 0 ? (
        <div role="alert" className="space-y-1 text-sm text-red-400">
          {validationIssues.map((issue) => (
            <p key={`${issue.code}-${issue.path.join(".")}-${issue.message}`}>
              {userFacingErrorMessage(issue.message, "Check this value and try again.")}
            </p>
          ))}
        </div>
      ) : null}
      {error ? <p className="text-sm text-red-400">{error}</p> : null}

      <button
        type="submit"
        disabled={disabled || isSubmitting}
        className="rounded bg-accent px-4 py-2 text-sm font-medium text-on-accent disabled:opacity-50"
      >
        {isSubmitting ? "Saving…" : submitLabel}
      </button>
    </form>
  );
}
