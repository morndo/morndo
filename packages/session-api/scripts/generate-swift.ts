// Generates the Mac app's session protocol types. Use --check to detect drift and --out to use another file.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const schemaPath = new URL("../../../crates/session-api/schema/session.schema.json", import.meta.url);
const defaultOut = fileURLToPath(new URL("../../../apps/mac/Morndo/Generated/SessionAPI.swift", import.meta.url));
const header = "// Generated from crates/session-api/schema/session.schema.json by packages/session-api/scripts/generate-swift.ts. Do not edit.\n";

interface Shape {
  $ref?: string;
  description?: string;
  type?: string | string[];
  format?: string;
  const?: string;
  enum?: string[];
  properties?: Record<string, Shape>;
  additionalProperties?: Shape;
  required?: string[];
  items?: Shape;
  oneOf?: Shape[];
  anyOf?: Shape[];
}

const keywords = new Set("actor Any as associatedtype await break case catch class continue default defer deinit do else enum extension fallthrough false fileprivate for func guard if import in init inout internal is let nil operator private protocol public repeat rethrows return self Self some super switch throw throws true try typealias var where while".split(" "));
const escape = (name: string): string => keywords.has(name) ? `\`${name}\`` : name;
const literal = (value: string): string => JSON.stringify(value);
const upperFirst = (value: string): string => value[0]!.toUpperCase() + value.slice(1);

function caseName(tag: string): string {
  return tag.replace(/[^A-Za-z0-9]+([A-Za-z0-9])/g, (_match, letter: string) => letter.toUpperCase());
}

function declarationDoc(description: string | undefined, indent: string): string {
  return description?.split("\n").map(line => `${indent}/// ${line}`.trimEnd() + "\n").join("") ?? "";
}

function typeOf(shape: Shape, context: string): { type: string; nullable: boolean } {
  if (shape.$ref?.startsWith("#/$defs/")) return { type: shape.$ref.slice("#/$defs/".length), nullable: false };
  if (shape.anyOf?.length === 2 && shape.anyOf.some(item => item.type === "null")) {
    return { type: typeOf(shape.anyOf.find(item => item.type !== "null")!, context).type, nullable: true };
  }
  if (Array.isArray(shape.type) && shape.type.length === 2 && shape.type.includes("null")) {
    return { type: typeOf({ ...shape, type: shape.type.find(item => item !== "null")! }, context).type, nullable: true };
  }
  switch (shape.type) {
    case "array": {
      if (!shape.items) break;
      const item = typeOf(shape.items, context);
      return { type: `[${item.type}${item.nullable ? "?" : ""}]`, nullable: false };
    }
    case "object": {
      if (!shape.additionalProperties) break;
      const item = typeOf(shape.additionalProperties, context);
      return { type: `[String: ${item.type}${item.nullable ? "?" : ""}]`, nullable: false };
    }
    case "boolean": return { type: "Bool", nullable: false };
    case "number": return { type: "Double", nullable: false };
    case "string": return { type: shape.format === "date-time" ? "Timestamp" : "String", nullable: false };
    case "integer": {
      if (shape.format === undefined) return { type: "Int", nullable: false };
      const match = /^(u?)int(8|16|32|64)$/.exec(shape.format);
      if (match) return { type: `${match[1] ? "UInt" : "Int"}${match[2]}`, nullable: false };
      break;
    }
    case undefined:
      if (!shape.$ref && !shape.anyOf && !shape.oneOf) return { type: "JSONValue", nullable: true };
  }
  throw new Error(`${context}: unsupported property shape ${JSON.stringify(shape)}`);
}

function record(name: string, shape: Shape, tagKey?: string): string {
  const required = new Set(shape.required);
  const fields = Object.entries(shape.properties ?? {}).filter(([key]) => key !== tagKey);
  if (fields.length === 0) {
    return `${declarationDoc(shape.description, "    ")}    struct ${name}: Codable, Hashable, Sendable {}\n`;
  }
  let output = `${declarationDoc(shape.description, "    ")}    struct ${name}: Codable, Hashable, Sendable {\n`;
  for (const [key, value] of fields) {
    const { type, nullable } = typeOf(value, `${name}.${key}`);
    output += declarationDoc(value.description, "        ");
    if (!required.has(key)) output += `        var ${escape(key)}: ${type}? = nil\n`;
    else if (type === "JSONValue") output += `        var ${escape(key)}: JSONValue\n`;
    else output += `        ${nullable ? "@Present " : ""}var ${escape(key)}: ${type}${nullable ? "?" : ""}\n`;
  }
  return output + "    }\n";
}

function tagged(name: string, shape: Shape, tagKey?: string): string {
  const branches = shape.oneOf!.map(branch => {
    const tag = tagKey ? branch.properties?.[tagKey]?.const : branch.const;
    if (tag === undefined) throw new Error(`${name}: branch has no tag`);
    const label = caseName(tag);
    return { tag, label, payload: tagKey ? name + upperFirst(label) : undefined, branch };
  });
  const labels = new Set(["unknown"]);
  for (const { label } of branches) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(label) || labels.has(label)) throw new Error(`${name}: invalid or duplicate case ${label}`);
    labels.add(label);
  }
  const records = branches.map(({ payload, branch }) => payload ? record(payload, branch, tagKey) + "\n" : "");
  const lines = [`${declarationDoc(shape.description, "    ")}    enum ${name}: Codable, Hashable, Sendable {`];
  for (const { label, payload } of branches) lines.push(`        case ${escape(label)}${payload ? `(${payload})` : ""}`);
  lines.push("        case unknown(String)", "");
  if (tagKey) lines.push(`        private enum TagKey: String, CodingKey { case tag = ${literal(tagKey)} }`, "");
  lines.push(
    "        init(from decoder: any Decoder) throws {",
    tagKey
      ? "            let tag = try decoder.container(keyedBy: TagKey.self).decode(String.self, forKey: .tag)"
      : "            let tag = try decoder.singleValueContainer().decode(String.self)",
    "            switch tag {",
  );
  for (const { tag, label, payload } of branches) {
    lines.push(`            case ${literal(tag)}: self = .${escape(label)}${payload ? `(try ${payload}(from: decoder))` : ""}`);
  }
  lines.push("            default: self = .unknown(tag)", "            }", "        }", "");
  lines.push(
    "        func encode(to encoder: any Encoder) throws {",
    tagKey
      ? "            var container = encoder.container(keyedBy: TagKey.self)"
      : "            var container = encoder.singleValueContainer()",
    "            switch self {",
  );
  const key = tagKey ? ", forKey: .tag" : "";
  for (const { tag, label, payload, branch } of branches) {
    const hasFields = payload && Object.keys(branch.properties!).length > 1;
    lines.push(`            case .${escape(label)}${hasFields ? "(let value)" : ""}:`);
    lines.push(`                try container.encode(${literal(tag)}${key})`);
    if (hasFields) lines.push("                try value.encode(to: encoder)");
  }
  lines.push(`            case .unknown(let tag): try container.encode(tag${key})`, "            }", "        }", "    }", "");
  return records.join("") + lines.join("\n");
}

function untagged(name: string, shape: Shape): string {
  const labels: Record<string, string> = { string: "text", integer: "number", array: "choices" };
  const branches = shape.anyOf!.map(branch => {
    const label = typeof branch.type === "string" ? labels[branch.type] : undefined;
    if (!label) throw new Error(`${name}: unsupported untagged branch`);
    return { label, type: typeOf(branch, name).type };
  });
  const lines = [`${declarationDoc(shape.description, "    ")}    enum ${name}: Codable, Hashable, Sendable {`];
  for (const { label, type } of branches) lines.push(`        case ${label}(${type})`);
  lines.push("", "        init(from decoder: any Decoder) throws {", "            let container = try decoder.singleValueContainer()");
  for (const { label, type } of branches.slice(0, -1)) {
    lines.push(`            if let value = try? container.decode(${type}.self) { self = .${label}(value); return }`);
  }
  const { label, type } = branches.at(-1)!;
  lines.push(`            self = .${label}(try container.decode(${type}.self))`, "        }", "");
  lines.push("        func encode(to encoder: any Encoder) throws {", "            var container = encoder.singleValueContainer()", "            switch self {");
  for (const { label } of branches) lines.push(`            case .${label}(let value): try container.encode(value)`);
  lines.push("            }", "        }", "    }", "");
  return lines.join("\n");
}

const presentWrapper = `
    /// Writes an explicit null for a required nullable field.
    @propertyWrapper
    struct Present<Value: Codable & Hashable & Sendable>: Codable, Hashable, Sendable {
        var wrappedValue: Value?
        init(wrappedValue: Value?) { self.wrappedValue = wrappedValue }
        init(from decoder: any Decoder) throws {
            let container = try decoder.singleValueContainer()
            wrappedValue = container.decodeNil() ? nil : try container.decode(Value.self)
        }
        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            if let wrappedValue { try container.encode(wrappedValue) } else { try container.encodeNil() }
        }
    }
`;

const jsonValue = `
    /// An arbitrary JSON value carried by the protocol.
    enum JSONValue: Codable, Hashable, Sendable {
        case null
        case bool(Bool)
        case integer(Int64)
        case unsigned(UInt64)
        case number(Double)
        case string(String)
        case array([JSONValue])
        case object([String: JSONValue])

        init(from decoder: any Decoder) throws {
            let container = try decoder.singleValueContainer()
            if container.decodeNil() { self = .null }
            else if let value = try? container.decode(Bool.self) { self = .bool(value) }
            else if let value = try? container.decode(Int64.self) { self = .integer(value) }
            else if let value = try? container.decode(UInt64.self) { self = .unsigned(value) }
            else if let value = try? container.decode(Double.self) { self = .number(value) }
            else if let value = try? container.decode(String.self) { self = .string(value) }
            else if let value = try? container.decode([JSONValue].self) { self = .array(value) }
            else { self = .object(try container.decode([String: JSONValue].self)) }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .null: try container.encodeNil()
            case .bool(let value): try container.encode(value)
            case .integer(let value): try container.encode(value)
            case .unsigned(let value): try container.encode(value)
            case .number(let value): try container.encode(value)
            case .string(let value): try container.encode(value)
            case .array(let value): try container.encode(value)
            case .object(let value): try container.encode(value)
            }
        }
    }
`;

function render(name: string, shape: Shape): string {
  if (shape.type === "string" && shape.enum?.length) {
    const labels = new Set<string>();
    const cases = shape.enum.map(value => {
      const label = caseName(value);
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(label) || labels.has(label)) throw new Error(`${name}: invalid or duplicate case ${label}`);
      labels.add(label);
      return `        case ${escape(label)} = ${literal(value)}`;
    });
    return `${declarationDoc(shape.description, "    ")}    enum ${name}: String, Codable, Hashable, Sendable {\n${cases.join("\n")}\n    }\n`;
  }
  if (shape.oneOf?.every(branch => branch.type === "string" && branch.const !== undefined)) return tagged(name, shape);
  if (shape.oneOf) {
    const tag = ["type", "kind"].find(key => shape.oneOf!.every(branch => branch.properties?.[key]?.const !== undefined));
    if (tag) return tagged(name, shape, tag);
  }
  if (shape.anyOf) return untagged(name, shape);
  if (shape.type === "object" && shape.properties) return record(name, shape);
  if (shape.type === "string" && shape.format === "date-time") {
    return `${declarationDoc(shape.description, "    ")}    struct ${name}: RawRepresentable, Codable, Hashable, Sendable, ExpressibleByStringLiteral {
        var rawValue: String
        init(rawValue: String) { self.rawValue = rawValue }
        init(stringLiteral value: String) { self.rawValue = value }
        init(from decoder: any Decoder) throws { rawValue = try decoder.singleValueContainer().decode(String.self) }
        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            try container.encode(rawValue)
        }
    }
`;
  }
  throw new Error(`${name}: unsupported definition`);
}

const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as { $defs: Record<string, Shape> };
const types = Object.keys(schema.$defs).sort().map(name => render(name, schema.$defs[name]!).trimEnd()).join("\n\n");
const present = types.includes("@Present var ") ? presentWrapper : "";
const fresh = `${header}\nimport Foundation\n\nenum SessionAPI {}\n\nextension SessionAPI {${present}${jsonValue}\n${types}\n}\n`;
const outIndex = process.argv.indexOf("--out");
const output = outIndex < 0 ? defaultOut : process.argv[outIndex + 1];
if (!output) throw new Error("--out needs a file path");
if (process.argv.includes("--check")) {
  let current: string | undefined;
  try { current = readFileSync(output, "utf8"); } catch { /* A missing file is stale. */ }
  if (current !== fresh) {
    console.error("SessionAPI.swift is out of date. Run node packages/session-api/scripts/generate-swift.ts");
    process.exitCode = 1;
  }
} else {
  writeFileSync(output, fresh);
}
