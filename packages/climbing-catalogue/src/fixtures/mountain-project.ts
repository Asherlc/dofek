export const route = {
  id: "routes.105734660",
  type: "Route",
  title: "Cragmont Crack",
  url: "https://www.mountainproject.com/route/105734660/cragmont-crack",
  breadcrumbs: "California > Northeast Face",
  difficulty: { string: "5.6" },
  location: [-122.26333, 37.89205],
  tags: ["Trad", "TR"],
};
export const response = (rows: unknown[], total = rows.length) =>
  Response.json({
    total: { value: total, relation: "eq" },
    hits: rows.map((row) => ({ _source: row })),
  });
