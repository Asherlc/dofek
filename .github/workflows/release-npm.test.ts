import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, run, workflowStep } from "./npm-release.test-helpers.ts";

const planStep = workflowStep(".github/workflows/release-npm.yml", "plan", "matrix");

function planRepo(packages: Array<{ name: string; path: string; tag?: boolean; private?: boolean }>) {
  const directory = mkdtempSync(join(tmpdir(), "npm-plan-"));
  git(directory, "init", "--initial-branch=main");
  git(directory, "config", "user.name", "Test");
  git(directory, "config", "user.email", "test@example.com");
  writeFileSync(join(directory, "lerna.json"), JSON.stringify({ packages: packages.map((pkg) => pkg.path) }));
  for (const pkg of packages) {
    mkdirSync(join(directory, pkg.path), { recursive: true });
    writeFileSync(join(directory, pkg.path, "package.json"), JSON.stringify({ name: pkg.name, version: "1.0.0", private: pkg.private }));
  }
  git(directory, "add", ".");
  git(directory, "commit", "-m", "packages");
  for (const pkg of packages.filter((item) => item.tag)) git(directory, "tag", `${pkg.name}@1.0.0`);
  return directory;
}

describe("npm release selection", () => {
  it("selects only missing tags and omits native lanes when already published", () => {
    const directory = planRepo([
      { name: "example", path: "packages/example" },
      { name: "@dofek/oura-ble", path: "packages/oura-ble", tag: true },
      { name: "@dofek/whoop-ble", path: "packages/mobile/modules/whoop-ble", tag: true },
    ]);
    try {
      const result = run(planStep, "unset -f git", directory);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain('"lane":"typescript","packages":"example"');
      expect(result.stdout).not.toContain('"lane":"oura"');
      expect(result.stdout).not.toContain('"lane":"whoop"');
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("does not create an empty native lane", () => {
    const directory = planRepo([{ name: "example", path: "packages/example", tag: true }]);
    try {
      const result = run(planStep, "unset -f git", directory);
      expect(result.stdout).toContain('{"include":[]}');
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("ignores private manifests and fails malformed package inventories", () => {
    const directory = planRepo([{ name: "internal", path: "packages/internal", private: true }]);
    const malformed = mkdtempSync(join(tmpdir(), "npm-plan-invalid-"));
    try {
      const privateResult = run(planStep, "unset -f git", directory);
      expect(privateResult.status, privateResult.stdout + privateResult.stderr).toBe(0);
      expect(privateResult.stdout).toContain('{"include":[]}');
      writeFileSync(join(malformed, "lerna.json"), "not-json");
      expect(run(planStep, "unset -f git", malformed).status).not.toBe(0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
      rmSync(malformed, { recursive: true, force: true });
    }
  });

  it("selects only a missing Oura package for the Oura native lane", () => {
    const directory = planRepo([
      { name: "example", path: "packages/example", tag: true },
      { name: "@dofek/oura-ble", path: "packages/oura-ble" },
      { name: "@dofek/whoop-ble", path: "packages/mobile/modules/whoop-ble", tag: true },
    ]);
    try {
      const result = run(planStep, "unset -f git", directory);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain('"lane":"oura","packages":"@dofek/oura-ble"');
      expect(result.stdout).not.toContain('"lane":"typescript"');
      expect(result.stdout).not.toContain('"lane":"whoop"');
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
});
