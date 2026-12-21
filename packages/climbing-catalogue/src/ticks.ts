import type { CatalogueProviderId } from "./contracts.ts";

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
}
