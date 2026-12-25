// Compare the current contract to its immutable major baseline and, when supplied, the base revision.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

interface Shape {
  $ref?: string;
  $comment?: string;
  type?: string | string[];
  format?: string;
  const?: unknown;
  enum?: unknown[];
  properties?: Record<string, Shape>;
  required?: string[];
  oneOf?: Shape[];
  anyOf?: Shape[];
  allOf?: Shape[];
  items?: Shape;
  additionalProperties?: boolean | Shape;
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  minimum?: number;
  maximum?: number;
}

interface Contract {
  $id: string;
  $defs: Record<string, Shape>;
  "x-contract-version": string;
}

const defaultSchema = new URL("../schema/cockpit.schema.json", import.meta.url);
const minimums = ["minLength", "minItems", "minimum"] as const;
const maximums = ["maxLength", "maxItems", "maximum"] as const;

function read(path: string | URL): Contract {
  return JSON.parse(readFileSync(path, "utf8")) as Contract;
}

function typeKey(type: Shape["type"]): string {
  return JSON.stringify(Array.isArray(type) ? [...type].sort() : type) ?? "";
}

function branchKey(shape: Shape): string {
  const tag = shape.properties?.type?.const ?? shape.properties?.kind?.const;
  if (tag !== undefined) return `tag:${JSON.stringify(tag)}`;
  if (shape.const !== undefined) return `const:${JSON.stringify(shape.const)}`;
  if (shape.enum) return `enum:${typeKey(shape.type)}`;
  if (shape.$ref) return `ref:${shape.$ref}`;
  return `type:${typeKey(shape.type)}`;
}

// Response fields that earlier minors (1.1 to 1.6) added as required, before this check looked at older writers. A
// 1.0 writer sends none of them. They are frozen as they are: a field added in a minor from now on may not join this
// list, it must be optional (with a decoding default where a reader needs one).
const addedRequiredBeforeTheCheck = new Set([
  "BriefDecision.canDecide", "DecisionView.canDecide", "QueueItem.canDecide",
  'Event/tag:"guardrail.breached".guardrailId', 'FeedEvent/tag:"guardrail.breached".guardrailId',
  "MadeRecordView.checks", "ManagerView.schedules", "Receipt.groupLaneIds",
  "SharedResource.laneIds", "SharedResource.order", "SharedResource.writers", "SharedResource.readers",
]);

/** A property that may be null: a `Present` field. Not held to this rule: the readers (Rust, src/reader.ts, Swift) read an absent one as null. Rust alone refuses a lane without `session`. */
function nullable(shape: Shape | undefined): boolean {
  return Boolean(shape?.anyOf?.some(item => item.type === "null")) || (Array.isArray(shape?.type) && shape.type.includes("null"));
}

function reachable(defs: Contract["$defs"], root: string): Set<string> {
  const seen = new Set<string>();
  function visit(name: string) {
    if (seen.has(name) || !defs[name]) return;
    seen.add(name);
    for (const match of JSON.stringify(defs[name]).matchAll(/"#\/\$defs\/([^"]+)"/g)) visit(match[1] ?? "");
  }
  visit(root);
  return seen;
}

interface Operation {
  parameters?: { name: string; in: string; required?: boolean; schema: Shape }[];
  requestBody?: { required?: boolean; content: Record<string, { schema?: Shape }> };
  responses: Record<string, { content?: Record<string, { schema?: Shape }>; headers?: Record<string, Header> }>;
}
interface Header {
  required?: boolean;
  schema?: Shape;
}

// A response header may keep its schema, or replace a const by a pattern that the old const matches.
function headerCompatible(before: Header, after: Header | undefined): boolean {
  if (!after || Boolean(before.required) !== Boolean(after.required)) return false;
  if (JSON.stringify(before.schema) === JSON.stringify(after.schema)) return true;
  const old = before.schema;
  const next = after.schema;
  if (old?.const === undefined || typeof old.const !== "string" || !next?.pattern || next.const !== undefined) return false;
  const { const: _const, ...oldRest } = old;
  const { pattern, ...nextRest } = next;
  return JSON.stringify(oldRest) === JSON.stringify(nextRest) && new RegExp(pattern).test(old.const);
}
interface OpenApi {
  paths: Record<string, Record<string, Operation>>;
}

function compareRoutes(released: OpenApi, current: OpenApi): string[] {
  const failures: string[] = [];
  for (const [path, operations] of Object.entries(released.paths)) {
    for (const [method, before] of Object.entries(operations)) {
      const label = `${method.toUpperCase()} ${path}`;
      const after = current.paths[path]?.[method];
      if (!after) {
        failures.push(`${label}: removed operation`);
        continue;
      }
      const params = after.parameters ?? [];
      for (const prior of before.parameters ?? []) {
        const next = params.find(item => item.name === prior.name && item.in === prior.in);
        if (!next || JSON.stringify(next.schema) !== JSON.stringify(prior.schema)) {
          failures.push(`${label}: removed or changed parameter ${prior.name}`);
        }
      }
      for (const next of params) {
        if (next.required && !before.parameters?.some(item => item.name === next.name && item.in === next.in && item.required)) {
          failures.push(`${label}: new required parameter ${next.name}`);
        }
      }
      if (after.requestBody?.required && !before.requestBody?.required) {
        failures.push(`${label}: new required request body`);
      }
      for (const [media, body] of Object.entries(before.requestBody?.content ?? {})) {
        const candidate = after.requestBody?.content[media];
        if (!candidate || JSON.stringify(candidate.schema) !== JSON.stringify(body.schema)) {
          failures.push(`${label}: removed or changed request body ${media}`);
        }
      }
      for (const [status, response] of Object.entries(before.responses)) {
        const actual = after.responses[status];
        if (!actual || Object.entries(response.content ?? {}).some(([media, body]) =>
          !actual.content?.[media] || body.schema?.$ref !== actual.content[media]?.schema?.$ref)) {
          failures.push(`${label}: removed or changed response ${status}`);
        } else {
          for (const [name, header] of Object.entries(response.headers ?? {})) {
            if (!headerCompatible(header, actual.headers?.[name])) {
              failures.push(`${label}: removed or changed header ${name} on response ${status}`);
            }
          }
        }
      }
    }
  }
  return failures;
}

function baseRevision(ref: string): string {
  const revision = spawnSync("git", ["rev-parse", "--verify", "--end-of-options", ref + "^{commit}"], { encoding: "utf8" });
  if (revision.status !== 0) throw new Error("Could not read baseline revision");
  return revision.stdout.trim();
}

function fileAt(revision: string, path: string): string | undefined {
  const tracked = spawnSync("git", ["ls-tree", "--name-only", revision, "--", path], { encoding: "utf8" });
  if (tracked.status !== 0) throw new Error("Could not inspect baseline revision");
  if (!tracked.stdout.trim()) return undefined;
  const file = spawnSync("git", ["show", `${revision}:${path}`], { encoding: "utf8" });
  if (file.status !== 0) throw new Error(`Could not read ${path} at the baseline revision`);
  return file.stdout;
}

function checkBaseline(revision: string, path: string, current: URL): void {
  // A baseline is immutable once the base revision holds it.
  const previous = fileAt(revision, path);
  if (previous !== undefined && previous !== readFileSync(current, "utf8")) {
    throw new Error(`${path} changed within its major version`);
  }
}

function compare(released: Contract, current: Contract, routes: OpenApi): string[] {
  const issues: string[] = [];
  const fail = (path: string, detail: string) => issues.push(`${path}: ${detail}`);
  const requestRoots = Object.values(routes.paths).flatMap(operations => Object.values(operations)).flatMap(operation => {
    const body = JSON.stringify(operation.requestBody ?? {});
    return Array.from(body.matchAll(/"#\/components\/schemas\/([^"]+)"/g), match => match[1] ?? "");
  });
  const inputs = new Set(["Command", ...requestRoots].flatMap(name => [...reachable(released.$defs, name)]));
  const outputRoots = Object.keys(released.$defs).filter(name => !inputs.has(name) || name.endsWith("View"));
  const outputs = new Set(outputRoots.flatMap(root => [...reachable(released.$defs, root)]));
  if (released.$id !== current.$id) fail("$id", "changed within a major version");

  function check(old: Shape, next: Shape, path: string, input: boolean) {
    if (typeKey(old.type) !== typeKey(next.type) || old.$ref !== next.$ref || old.format !== next.format) {
      fail(path, "type changed");
    }
    if (JSON.stringify(old.const) !== JSON.stringify(next.const)) fail(path, "constant changed");
    if (next.enum && !old.enum) fail(path, "values restricted");
    if (next.enum && old.enum) {
      for (const value of old.enum) {
        if (!next.enum.some(candidate => JSON.stringify(candidate) === JSON.stringify(value))) {
          fail(path, `removed value ${JSON.stringify(value)}`);
        }
      }
      if (!input && old.$comment !== "cockpit-reader:enum") {
        for (const value of next.enum) {
          if (!old.enum.some(candidate => JSON.stringify(candidate) === JSON.stringify(value))) {
            fail(path, `added value ${JSON.stringify(value)} without a reader fallback`);
          }
        }
      }
    }
    if (next.additionalProperties === false && old.additionalProperties !== false) fail(path, "additional properties disallowed");
    if (old.pattern !== next.pattern && (old.pattern !== undefined || input)) fail(path, "pattern changed");
    if (input) {
      for (const key of minimums) if ((next[key] ?? -Infinity) > (old[key] ?? -Infinity)) fail(path, `${key} increased`);
      for (const key of maximums) if ((next[key] ?? Infinity) < (old[key] ?? Infinity)) fail(path, `${key} decreased`);
      for (const field of next.required ?? []) if (!old.required?.includes(field)) fail(`${path}.${field}`, "new required input");
    } else {
      for (const field of old.required ?? []) if (!next.required?.includes(field)) fail(`${path}.${field}`, "response field became optional");
      // The other direction: a reader of this version decodes what an older 1.x writer sent, which has no such field.
      // A field added in a minor is optional (a decoding default may stand for it), never required.
      for (const field of next.required ?? []) {
        const shape = next.properties?.[field];
        if (!old.required?.includes(field) && !nullable(shape) && !addedRequiredBeforeTheCheck.has(`${path}.${field}`)) fail(`${path}.${field}`, "new required response field (an older writer does not send it)");
      }
    }
    for (const [field, shape] of Object.entries(old.properties ?? {})) {
      const replacement = next.properties?.[field];
      if (!replacement) fail(`${path}.${field}`, "removed property");
      else check(shape, replacement, `${path}.${field}`, input);
    }
    if (old.items && next.items) check(old.items, next.items, `${path}[]`, input);
    else if (Boolean(old.items) !== Boolean(next.items)) fail(path, "array item type changed");
    for (const name of ["oneOf", "anyOf", "allOf"] as const) {
      const previous = old[name] ?? [];
      const parts = next[name] ?? [];
      for (const added of parts.filter(part => !previous.some(branch => branchKey(branch) === branchKey(part)))) {
        const tag = branchKey(added).startsWith("tag:");
        const enumValue = added.const !== undefined && previous.length > 0 && previous.every(part =>
          part.const !== undefined ? typeof part.const === typeof added.const
            : Boolean(part.enum?.length && part.enum.every(value => typeof value === typeof added.const)));
        const taggedFallback = old.$comment?.startsWith("cockpit-reader:tag:") ?? false;
        const allowed = (name === "oneOf" || name === "anyOf")
          && ((tag && (input || taggedFallback) && previous.some(part => branchKey(part).startsWith("tag:")))
            || (enumValue && (input || old.$comment === "cockpit-reader:enum")));
        if (!allowed) fail(path, `added ${name} member ${branchKey(added)} changes the type`);
      }
      for (const branch of previous) {
        const key = branchKey(branch);
        const replacement = parts.find(part => branchKey(part) === key);
        if (!replacement) fail(path, `removed ${name} member ${key}`);
        else check(branch, replacement, `${path}/${key}`, input);
      }
    }
  }

  for (const [name, old] of Object.entries(released.$defs)) {
    const next = current.$defs[name];
    if (!next) {
      fail(name, "removed definition");
      continue;
    }
    if (inputs.has(name)) check(old, next, name, true);
    if (outputs.has(name) || !inputs.has(name)) check(old, next, name, false);
  }
  return [...new Set(issues)];
}

try {
  const args = process.argv.slice(2);
  const options = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i] ?? "";
    const value = args[i + 1];
    if (!["--current", "--current-openapi", "--base-ref"].includes(flag) || !value || options.has(flag)) {
      throw new Error("usage: compat.ts [--current <schema>] [--current-openapi <document>] [--base-ref <revision>]");
    }
    options.set(flag, value);
  }
  const current = read(options.get("--current") ?? defaultSchema);
  const major = /^([1-9]\d*)\.\d+\.\d+$/.exec(current["x-contract-version"])?.[1];
  if (!major || current.$id !== `urn:morndo:cockpit-api:${major}`) throw new Error("invalid contract version or schema identifier");
  const baselineUrl = new URL(`../schema/released/${major}.json`, import.meta.url);
  const baselineRoutes = new URL(`../schema/released/${major}.openapi.json`, import.meta.url);
  const ref = options.get("--base-ref");
  const revision = ref ? baseRevision(ref) : undefined;
  if (revision) {
    checkBaseline(revision, `packages/cockpit-api/schema/released/${major}.json`, baselineUrl);
    checkBaseline(revision, `packages/cockpit-api/schema/released/${major}.openapi.json`, baselineRoutes);
  }

  const baseline = read(baselineUrl);
  const routeDocument = options.get("--current-openapi") ?? new URL("../schema/cockpit.openapi.json", import.meta.url);
  const currentRoutes = JSON.parse(readFileSync(routeDocument, "utf8")) as OpenApi;
  const releasedRoutes = JSON.parse(readFileSync(baselineRoutes, "utf8")) as OpenApi;
  const issues = [...compare(baseline, current, releasedRoutes), ...compareRoutes(releasedRoutes, currentRoutes)];
  let comparedVersion = baseline["x-contract-version"];
  if (revision) {
    const previousSchema = fileAt(revision, "packages/cockpit-api/schema/cockpit.schema.json");
    const previous = previousSchema ? JSON.parse(previousSchema) as Contract : undefined;
    if (previous?.$id === current.$id) {
      const previousOpenApi = fileAt(revision, "packages/cockpit-api/schema/cockpit.openapi.json");
      if (!previousOpenApi) throw new Error("Missing cockpit.openapi.json at the baseline revision");
      const previousRoutes = JSON.parse(previousOpenApi) as OpenApi;
      issues.push(...compare(previous, current, previousRoutes), ...compareRoutes(previousRoutes, currentRoutes));
      comparedVersion = previous["x-contract-version"];
    }
  }

  if (issues.length) {
    console.error([...new Set(issues)].join("\n"));
    process.exitCode = 1;
  } else {
    console.log(`Cockpit schema ${current["x-contract-version"]} is compatible with ${comparedVersion}.`);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
