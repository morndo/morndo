// A released hub runs its own TypeScript from app/apps/hub, and the compiled copies of the packages from
// app/node_modules/@morndo. The catalog of providers ships in app/packages/protocol only, so a package that looks for it beside
// itself finds nothing, in a release and nowhere else. This lays out that much of a release and asks the hub for its rules.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";
import { apiKeyRules } from "../../apps/hub/src/application/api-keys.ts";
import { compilePackage } from "./compile.ts";

const repo = join(import.meta.dirname, "../..");
const HUB_RULES = "apps/hub/src/application/api-keys.ts";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function releasedApp(): string {
  const app = realpathSync(mkdtempSync(join(tmpdir(), "morndo-release-app-")));
  roots.push(app);
  const modules = join(app, "node_modules");
  mkdirSync(join(modules, "@morndo"), { recursive: true });
  for (const name of readdirSync(join(repo, "node_modules"))) {
    if (name !== "@morndo" && !name.startsWith(".")) symlinkSync(join(repo, "node_modules", name), join(modules, name));
  }
  for (const name of ["domain", "protocol", "cockpit-api"]) {
    compilePackage(repo, join(repo, "packages", name), join(modules, "@morndo", name), join(app, `${name}.tsconfig.json`));
  }
  for (const path of ["packages/protocol/catalog", HUB_RULES]) {
    mkdirSync(dirname(join(app, path)), { recursive: true });
    cpSync(join(repo, path), join(app, path), { recursive: true });
  }
  return app;
}

it("a released hub answers with the providers an API key can be added for", () => {
  const app = releasedApp();
  const ask = `const { apiKeyRules } = await import(${JSON.stringify(pathToFileURL(join(app, HUB_RULES)).href)}); console.log(JSON.stringify(apiKeyRules()));`;
  const answer = execFileSync(process.execPath, ["--input-type=module", "-e", ask], { cwd: app, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  expect(JSON.parse(answer)).toEqual(apiKeyRules());
}, 90_000);
