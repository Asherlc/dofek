import { type CatalogueProviderId, catalogueProviderSchema } from "./contracts.ts";

export interface ClimbTick {
  climbId: string;
  name: string;
  date: string;
  discipline: "lead" | "top-rope" | "boulder";
  outcome: "Attempt" | "Redpoint" | "Flash" | "Onsight" | "Repeat";
  grade?: string;
  notes?: string;
}

export interface TickProvider {
  readonly providerId: CatalogueProviderId;
  routeUrl(externalId: string): string | null;
  post?(tick: ClimbTick): Promise<string>;
}

type TickPostResult =
  | { providerId: CatalogueProviderId; status: "fulfilled"; value: string }
  | { providerId: CatalogueProviderId; status: "rejected"; reason: unknown };

export class MountainProjectTicks implements TickProvider {
  readonly providerId = "mountain-project";
  routeUrl(externalId: string) {
    return typeof externalId === "string" && /^[0-9]{1,16}$/.test(externalId)
      ? `https://www.mountainproject.com/route/${externalId}`
      : null;
  }
}

export class ClimbingTicks {
  readonly #providers: readonly TickProvider[];
  constructor(providers: readonly TickProvider[]) {
    this.#providers = [...providers];
  }

  routeUrl(providerId: CatalogueProviderId, externalId: string): string | null {
    return (
      this.#providers
        .find((provider) => provider.providerId === providerId)
        ?.routeUrl(externalId) ?? null
    );
  }

  async post(providerId: CatalogueProviderId, tick: ClimbTick): Promise<string> {
    const provider = this.#providers.find((item) => item.providerId === providerId);
    if (!provider) throw new Error("Tick provider is not configured.");
    if (!provider.post) throw new Error("This provider requires manual entry.");
    return provider.post(tick);
  }

  async postAll(
    tick: Omit<ClimbTick, "climbId">,
    climbIds: Partial<Record<CatalogueProviderId, string>>,
  ): Promise<TickPostResult[]> {
    const providerIds = [
      ...new Set([
        ...this.#providers.map((provider) => provider.providerId),
        ...catalogueProviderSchema.options.filter((providerId) =>
          Object.hasOwn(climbIds, providerId),
        ),
      ]),
    ];

    return Promise.all(
      providerIds.map(async (providerId): Promise<TickPostResult> => {
        try {
          const climbId = Object.hasOwn(climbIds, providerId) ? climbIds[providerId] : undefined;
          if (!climbId?.trim()) throw new Error("A provider-specific climb ID is required.");
          const value = await this.post(providerId, { ...tick, climbId });
          if (!value.trim()) throw new Error("Tick provider returned no saved tick ID.");
          return { providerId, status: "fulfilled", value };
        } catch (reason) {
          return { providerId, status: "rejected", reason };
        }
      }),
    );
  }
}
