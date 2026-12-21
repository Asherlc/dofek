import type { ClimbingCatalogueAdapter } from "@dofek/climbing-catalogue/contracts";
import { KayaCatalogueAdapter } from "@dofek/climbing-catalogue/kaya";
import { MountainProjectCatalogueAdapter } from "@dofek/climbing-catalogue/mountain-project";
import { OpenBetaCatalogueAdapter } from "@dofek/climbing-catalogue/openbeta";
import { TheCragCatalogueAdapter, TheCragCatalogueError } from "@dofek/climbing-catalogue/thecrag";
import { VerticalLifeCatalogueAdapter } from "@dofek/climbing-catalogue/vertical-life";
import { context, metrics } from "@opentelemetry/api";
import { suppressTracing } from "@opentelemetry/core";
import type { Database } from "./db/index.ts";
import { loadTokens } from "./db/tokens.ts";
import { captureException } from "./lib/error-reporting.ts";
import { createProviderRateLimitFetch } from "./lib/provider-rate-limit-fetch.ts";
import { parseTheCragCatalogueConfig } from "./thecrag-catalogue-config.ts";

function isolateTheCrag(adapter: TheCragCatalogueAdapter): ClimbingCatalogueAdapter {
  return {
    providerId: "thecrag",
    async search(seed) {
      try {
        return await adapter.search(seed);
      } catch (error) {
        const meter = metrics.getMeter("dofek-climbing-catalogue", "1.0.0");
        const reason = error instanceof TheCragCatalogueError ? error.reason : "unexpected";
        const rawStatus = error instanceof TheCragCatalogueError ? error.status : null;
        const status =
          rawStatus !== null && Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599
            ? rawStatus
            : null;
        meter.createCounter("climbing.catalogue.search_failures").add(1, {
          provider: "thecrag",
          reason,
          ...(status === null ? {} : { status }),
        });
        if (reason === "unexpected") {
          captureException(new Error("Unexpected theCrag catalogue failure."));
        }
        return { candidates: [], complete: false };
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
  if (config) {
    const request = createProviderRateLimitFetch("thecrag", globalThis.fetch, { userId });
    const authenticated: typeof fetch = (input, init = {}) => {
      const headers = new Headers(init.headers);
      headers.set("X-CData-Key", `key=${config.applicationKey}`);
      return context.with(suppressTracing(context.active()), () =>
        request(input, { ...init, headers }),
      );
    };
    adapters.push(
      isolateTheCrag(
        new TheCragCatalogueAdapter({ request: authenticated, environment: config.environment }),
      ),
    );
  }
  return adapters;
}
