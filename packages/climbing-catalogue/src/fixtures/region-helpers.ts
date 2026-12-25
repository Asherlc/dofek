export function must<T>(value: T | undefined, message: string): T {
  if (value === undefined) throw new Error(message);
  return value;
}

export function sourceIds(
  items: { sources: readonly { area: { externalId: string } }[] }[],
): string[] {
  return items.flatMap((item) => item.sources.map((source) => source.area.externalId)).sort();
}

export function onlyRegion<T>(result: { regions: readonly T[] }): T {
  const [region] = result.regions;
  if (!region) throw new Error("Expected a region.");
  return region;
}

export function areaById(
  items: { sources: readonly { area: { externalId: string } }[] }[],
  externalId: string,
) {
  return must(
    items.find((item) => sourceIds([item]).includes(externalId)),
    externalId,
  );
}
