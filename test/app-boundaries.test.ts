import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..");
const APPS = join(ROOT, "apps");

function importsOf(file: string, text: string): string[] {
  const embedded = /\.(?:svelte|html)$/.test(file);
  const scripts = embedded
    ? [...text.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/g)].map(match => match[1] ?? "")
    : [text];
  const imports: string[] = [];
  function visit(node: ts.Node): void {
    let specifier: ts.Node | undefined;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      specifier = node.moduleSpecifier;
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      specifier = node.moduleReference.expression;
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      specifier = node.argument.literal;
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
      || (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
      specifier = node.arguments[0];
    }
    if (specifier && ts.isStringLiteralLike(specifier)) imports.push(specifier.text);
    ts.forEachChild(node, visit);
  }
  for (const script of scripts) {
    visit(ts.createSourceFile(embedded ? `${file}.ts` : file, script, ts.ScriptTarget.Latest, true));
  }
  return imports;
}

function boundaryImports(app: string, file: string, text: string, packages: ReadonlyMap<string, string | null>): string[] {
  return importsOf(file, text).filter(specifier => {
    if (/^\.{1,2}(?:\/|$)/.test(specifier)) {
      const [target] = relative(APPS, resolve(dirname(file), specifier)).split(sep);
      return target !== undefined && target !== app && packages.has(target);
    }
    return [...packages].some(([target, name]) =>
      target !== app && name !== null && (specifier === name || specifier.startsWith(`${name}/`)));
  });
}

it("no app imports another app's source, by package name or by relative path", () => {
  const plantedApps = new Map([["sample-app", "@sample/one"], ["other-app", "@sample/two"]]);
  const plantedFile = join(APPS, "sample-app", "src", "nested", "sample.ts");
  expect(boundaryImports("sample-app", plantedFile, `
    import { one } from "../../../other-app/src/one.ts";
    export { two } from '../../../other-app/src/two.ts';
    const three = import(\`../../../other-app/src/three.ts\`);
    const four = require('../../../other-app/src/four.ts');
    import "@sample/two";
    export * from "@sample/two/subpath";
    import { local } from "../other-app/src/local.ts";
    import { shared } from "../../../../packages/shared/src/main.ts";
    const program = "../../../other-app/src/main.ts";
    // import { ignored } from "@sample/two";
  `, plantedApps)).toEqual([
    "../../../other-app/src/one.ts", "../../../other-app/src/two.ts",
    "../../../other-app/src/three.ts", "../../../other-app/src/four.ts",
    "@sample/two", "@sample/two/subpath",
  ]);
  expect(boundaryImports("sample-app", plantedFile.replace(/\.ts$/, ".svelte"), `
    <script lang="ts">import { one } from "@sample/two";</script>
    <p>import "@sample/two/markup"</p>
  `, plantedApps)).toEqual(["@sample/two"]);

  const apps = readdirSync(APPS, { withFileTypes: true }).filter(entry => entry.isDirectory());
  const packages = new Map(apps.map(({ name }) => {
    const manifest = join(APPS, name, "package.json");
    const pkg = existsSync(manifest) ? JSON.parse(readFileSync(manifest, "utf8")) as { name: string } : null;
    return [name, pkg?.name ?? null];
  }));
  const violations = apps.flatMap(({ name }) => {
    const src = join(APPS, name, "src");
    if (!existsSync(src)) return [];
    return readdirSync(src, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile() && /\.(?:[cm]?[jt]sx?|svelte|html)$/.test(entry.name))
      .flatMap(entry => {
        const file = join(entry.parentPath, entry.name);
        return boundaryImports(name, file, readFileSync(file, "utf8"), packages)
          .map(specifier => `${relative(ROOT, file)} -> ${specifier}`);
      });
  });
  expect(violations.sort()).toEqual([]);
});
