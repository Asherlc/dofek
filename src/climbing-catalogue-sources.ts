import { InterruptedSearch } from "@dofek/climbing-catalogue";
import type { ClimbingCatalogueAdapter } from "@dofek/climbing-catalogue/contracts";
import { KayaCatalogueAdapter } from "@dofek/climbing-catalogue/kaya";
import { MountainProjectCatalogueAdapter } from "@dofek/climbing-catalogue/mountain-project";
import { OpenBetaCatalogueAdapter } from "@dofek/climbing-catalogue/openbeta";
import {
  TheCragApiCatalogueAdapter,
  TheCragCatalogueAdapter,
  TheCragCatalogueError,
} from "@dofek/climbing-catalogue/thecrag";
import { VerticalLifeCatalogueAdapter } from "@dofek/climbing-catalogue/vertical-life";
import { context, metrics } from "@opentelemetry/api";
import { suppressTracing } from "@opentelemetry/core";
import type { Database } from "./db/index.ts";
import { loadTokens } from "./db/tokens.ts";
import { captureException } from "./lib/error-reporting.ts";
import { createProviderRateLimitFetch } from "./lib/provider-rate-limit-fetch.ts";
import { parseTheCragCatalogueConfig } from "./thecrag-catalogue-config.ts";

function isolateTheCrag(
  adapter: TheCragCatalogueAdapter,
  mode: "browser" | "api",
): ClimbingCatalogueAdapter {
  return {
    providerId: "thecrag",
    async search(seed) {
      try {
        return await adapter.search(seed);
      } catch (failure) {
        const error = failure instanceof InterruptedSearch ? failure.cause : failure;
        const meter = metrics.getMeter("dofek-climbing-catalogue", "1.0.0");
        const reason = error instanceof TheCragCatalogueError ? error.reason : "unexpected";
        const rawStatus = error instanceof TheCragCatalogueError ? error.status : null;
        const status =
          rawStatus !== null && Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599
            ? rawStatus
            : null;
        meter.createCounter("climbing.catalogue.search_failures").add(1, {
          provider: "thecrag",
          mode,
          reason,
          ...(status === null ? {} : { status }),
        });
        if (reason === "unexpected") {
          captureException(new Error("Unexpected theCrag catalogue failure."));
        }
        const sanitized = new Error("theCrag catalogue lookup failed.");
        if (failure instanceof InterruptedSearch)
          throw new InterruptedSearch(sanitized, failure.partial);
        throw sanitized;
      }
    },
  };
}

export function createClimbingCatalogueAdapters(
  userId: string,
  db: Pick<Database, "execute" | "select">,
): ClimbingCatalogueAdapter[] {
  const adapters: ClimbingCatalogueAdapter[] = [
    new KayaCatalogueAdapter(
      createProviderRateLimitFetch("kaya", globalThis.fetch, { userId }),
      async () => (await loadTokens(db, "kaya", userId))?.accessToken ?? null,
    ),
    new MountainProjectCatalogueAdapter(
      createProviderRateLimitFetch("mountain-project", globalThis.fetch, { userId }),
    ),
    new OpenBetaCatalogueAdapter(
      createProviderRateLimitFetch("openbeta", globalThis.fetch, { userId }),
    ),
    new VerticalLifeCatalogueAdapter(
      createProviderRateLimitFetch("eight-a", globalThis.fetch, { userId }),
    ),
  ];
  const config = parseTheCragCatalogueConfig(process.env.THECRAG_CATALOGUE);
  if (config.mode !== "disabled") {
    // Keep catalogue 429s out of theCrag logbook's provider-level fallback cooldown.
    const request = createProviderRateLimitFetch("thecrag-catalogue", globalThis.fetch, { userId });
    const configuredRequest: typeof fetch = (input, init = {}) => {
      const headers = new Headers(init.headers);
      if (config.mode === "api") headers.set("X-CData-Key", `key=${config.applicationKey}`);
      return context.with(suppressTracing(context.active()), () =>
        request(input, { ...init, headers }),
      );
    };
    const mode = config.mode;
    const adapter =
      mode === "api"
        ? new TheCragApiCatalogueAdapter({ request: configuredRequest, environment: "production" })
        : new TheCragCatalogueAdapter({ request: configuredRequest, environment: "production" });
    adapters.push(isolateTheCrag(adapter, mode));
  }
  return adapters;
}
