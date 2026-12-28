import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";

const workflow = z.object({
  jobs: z.object({
    "web-stack": z.object({ if: z.string() }),
    terraform: z.object({ if: z.string() }),
  }),
}).parse(parse(readFileSync(".github/workflows/deploy.yml", "utf8")));

const evaluate = (expression: string, target: string, imageTag: string, serverResult = "success", dockerResult = "success") =>
  runInNewContext(expression.replace(/needs\.([\w-]+)/g, "needs['$1']"), {
    always: () => true,
    inputs: { target, image_tag: imageTag },
    vars: { ORACLE_SERVER_HOST: "fixture-host" },
    needs: Object.fromEntries(["resolve-source", "check-repository", "check-shared", "check-server", "docker"]
      .map((name) => [name, { result: name === "check-server" ? serverResult : name === "docker" ? dockerResult : "success" }])),
  });

describe("manual deploy target selection", () => {
  it.each([
    { target: "web", tag: "", docker: "success", stack: true, terraform: false },
    { target: "web-stack", tag: "", docker: "success", stack: true, terraform: false },
    { target: "all", tag: "", docker: "success", stack: true, terraform: false },
    { target: "web", tag: "sha-fixture", docker: "skipped", stack: true, terraform: false },
    { target: "infra", tag: "", docker: "skipped", stack: false, terraform: true },
  ])("routes target=$target image_tag=$tag to the selected job gates", ({ target, tag, docker, stack, terraform }) => {
    expect(evaluate(workflow.jobs["web-stack"].if, target, tag, "success", docker)).toBe(stack);
    expect(evaluate(workflow.jobs.terraform.if, target, tag, "success", docker)).toBe(terraform);
  });

  it("blocks application publication when the server check fails", () => {
    expect(evaluate(workflow.jobs["web-stack"].if, "all", "", "failure", "success")).toBe(false);
  });
});
