// Writes apps/mac/Morndo/Generated/CockpitAPI.swift from schema/cockpit.schema.json: the Mac app's contract types.
// `generate-swift.ts --check` exits 1 when the file differs from a fresh generation. `--out <file>` writes (or checks) another file.
//
// The mapping, where the web's generator (generate.ts) and the readers' fallbacks (src/reader.ts) already set the rules:
//   - every definition becomes a Swift type inside `enum Cockpit {}`; ids (a string with a pattern) are typed;
//   - a property the schema lists as required and nullable is `@Present var x: T?`, an Optional that is always written
//     (as null), as the hub's readers require, and that reads as nil when an older writer left it out; a property that
//     is not required is a plain Optional, left out when nil;
//     in a patch (a definition named ...Patch: "every field may be omitted") a property that is not required and
//     allows null is a double Optional, `T??`: nil leaves the field alone, `.some(nil)` writes null to clear it;
//   - a boolean property marked `cockpit-reader:default` that is not required and defaults to true (a field a later minor added) is a plain Bool,
//     `@DefaultTrue var x: Bool`: it reads as true when an older writer sent none, and is always written;
//   - every enum the schema marks `cockpit-reader:enum` preserves values it does not know in a fallback case;
//   - every union tagged by `type` or `kind` decodes by its tag; a reader union keeps `.unknown(String)` for a tag it
//     does not know, with its envelope intact.

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const schemaPath = join(root, "packages/cockpit-api/schema/cockpit.schema.json");
const defaultOut = join(root, "apps/mac/Morndo/Generated/CockpitAPI.swift");
const header = "// Generated from packages/cockpit-api/schema/cockpit.schema.json by packages/cockpit-api/scripts/generate-swift.ts. Do not edit.\n";

interface Shape {
  $ref?: string;
  $comment?: string;
  description?: string;
  type?: string | string[];
  format?: string;
  pattern?: string;
  const?: string;
  enum?: (string | number)[];
  properties?: Record<string, Shape>;
  required?: string[];
  items?: Shape;
  oneOf?: Shape[];
  anyOf?: Shape[];
  default?: unknown;
}

const enumMarker = "cockpit-reader:enum";
const defaultMarker = "cockpit-reader:default";
const tagMarker = "cockpit-reader:tag:";

const keywords = new Set(("associatedtype class deinit enum extension fileprivate func import init inout internal let operator private precedencegroup protocol public rethrows static struct subscript typealias var break case catch continue default defer do else fallthrough for guard if in repeat return throw switch where while Any as await false is nil self Self super throws true try").split(" "));
// `none` and `some` would be read as Optional's cases when a value is compared with `.none`.
const escape = (name: string): string => (name === "none" || name === "some" ? `${name}_` : keywords.has(name) ? `\`${name}\`` : name);

function words(value: string): string[] {
  return value.split(/[^A-Za-z0-9]+/).filter(Boolean);
}
function camel(value: string): string {
  const parts = words(value);
  const joined = parts.map((part, index) => (index === 0 ? part[0]!.toLowerCase() + part.slice(1) : part[0]!.toUpperCase() + part.slice(1))).join("");
  return /^[0-9]/.test(joined) ? `_${joined}` : joined;
}
function pascal(value: string): string {
  const parts = words(value);
  return parts.map(part => part[0]!.toUpperCase() + part.slice(1)).join("");
}
function doc(text: string | undefined, indent: string): string {
  if (!text) return "";
  return text.split("\n").map(line => `${indent}/// ${line}`.trimEnd()).join("\n") + "\n";
}

function refName(ref: string): string {
  return ref.slice("#/$defs/".length);
}

const nullShape = (shape: Shape): boolean => shape.type === "null";

/** The Swift type of a property, and whether the schema lets it be null. */
function typeOf(shape: Shape, where: string): { type: string; nullable: boolean } {
  if (shape.$ref) return { type: refName(shape.$ref), nullable: false };
  if (shape.anyOf) {
    const rest = shape.anyOf.filter(item => !nullShape(item));
    if (rest.length === 1 && rest.length !== shape.anyOf.length) return { type: typeOf(rest[0]!, where).type, nullable: true };
    throw new Error(`${where}: anyOf that is not "T or null"`);
  }
  if (Array.isArray(shape.type)) {
    const rest = shape.type.filter(item => item !== "null");
    if (rest.length === 1) return { type: typeOf({ ...shape, type: rest[0]! }, where).type, nullable: true };
    throw new Error(`${where}: type list ${JSON.stringify(shape.type)}`);
  }
  if (shape.type === "array") {
    if (!shape.items) throw new Error(`${where}: array without items`);
    const item = typeOf(shape.items, where);
    return { type: `[${item.type}${item.nullable ? "?" : ""}]`, nullable: false };
  }
  return { type: scalar(shape, where), nullable: false };
}

function scalar(shape: Shape, where: string): string {
  switch (shape.type) {
    case "string": return shape.format === "date-time" ? "Timestamp" : "String";
    case "boolean": return "Bool";
    case "number": return "Double";
    case "integer":
      switch (shape.format) {
        case "int64": return "Int64";
        case "uint64": return "UInt64";
        case "uint32": return "UInt32";
        case "uint16": return "UInt16";
        case "uint8": return "UInt8";
        case undefined: return "Int";
        default: throw new Error(`${where}: integer format ${shape.format}`);
      }
    case undefined: throw new Error(`${where}: a property without a type`);
    default: throw new Error(`${where}: unsupported type ${JSON.stringify(shape.type)}`);
  }
}

/** What a record is first (`type`, `kind`), then which one (`id`), then the rest as the schema lists them. */
const lead = ["type", "kind", "id"];
function ordered(properties: Record<string, Shape>): [string, Shape][] {
  const keys = Object.keys(properties);
  return [...lead.filter(key => keys.includes(key)), ...keys.filter(key => !lead.includes(key))].map(key => [key, properties[key]!]);
}

/** The members of a struct from an object shape (without the tag property, when given). */
function members(shape: Shape, where: string, skip?: string, patch = false): string {
  const required = new Set(shape.required ?? []);
  let out = "";
  for (const [key, prop] of ordered(shape.properties ?? {})) {
    if (key === skip) continue;
    const { type, nullable } = typeOf(prop, `${where}.${key}`);
    out += doc(prop.description, "        ");
    const name = escape(key);
    if (!required.has(key) && !nullable && prop.default === true && prop.$comment === defaultMarker) out += `        @DefaultTrue var ${name}: ${type}\n`;
    else if (required.has(key)) out += nullable ? `        @Present var ${name}: ${type}?\n` : `        var ${name}: ${type}\n`;
    else if (patch && nullable) out += `        var ${name}: ${type}?? = nil\n`;
    else out += `        var ${name}: ${type}? = nil\n`;
  }
  return out;
}

function struct(name: string, shape: Shape, skip?: string): string {
  const body = members(shape, name, skip, name.endsWith("Patch"));
  return `${doc(shape.description, "    ")}    struct ${name}: Codable, Hashable, Sendable {\n${body}    }\n`;
}

function enumCases(shape: Shape): string[] {
  const values: string[] = [];
  const collect = (item: Shape): void => {
    if (item.const !== undefined) values.push(item.const);
    if (item.enum) values.push(...item.enum.map(String));
    for (const branch of item.oneOf ?? []) collect(branch);
  };
  collect(shape);
  return [...new Set(values)];
}

function readerEnum(name: string, shape: Shape): string {
  const values = enumCases(shape);
  const cases = values.map(value => ({ value, name: escape(camel(value)) }));
  const names = new Set(cases.map(item => item.name));
  if (names.size !== cases.length) throw new Error(`${name}: two values share a Swift name`);
  const fallback = names.has("unknown") ? "unrecognized" : "unknown";
  if (names.has(fallback)) throw new Error(`${name}: a value shares the Swift fallback name`);
  const lines = [`${doc(shape.description, "    ")}    enum ${name}: Codable, Hashable, Sendable {`];
  for (const item of cases) lines.push(`        case ${item.name}`);
  lines.push("        /// A value a newer hub sends that this reader does not know.", `        case ${fallback}(String)`, "");
  lines.push("        init(from decoder: any Decoder) throws {");
  lines.push("            let value = try decoder.singleValueContainer().decode(String.self)");
  lines.push("            switch value {");
  for (const item of cases) lines.push(`            case ${JSON.stringify(item.value)}: self = .${item.name}`);
  lines.push(`            default: self = .${fallback}(value)`, "            }", "        }", "");
  lines.push("        func encode(to encoder: any Encoder) throws {");
  lines.push("            var container = encoder.singleValueContainer()");
  lines.push("            switch self {");
  for (const item of cases) lines.push(`            case .${item.name}: try container.encode(${JSON.stringify(item.value)})`);
  lines.push(`            case .${fallback}(let value): try container.encode(value)`, "            }", "        }", "    }", "");
  return lines.join("\n");
}

/** A closed set of integers (a daily allowance): an Int-backed enum. */
function integerEnum(name: string, shape: Shape): string {
  const values = (shape.enum as number[]).map(Number);
  const lines = [`${doc(shape.description, "    ")}    enum ${name}: Int, Codable, Hashable, Sendable {`];
  for (const value of values) lines.push(`        case n${value} = ${value}`);
  lines.push("    }", "");
  return lines.join("\n");
}

function idType(name: string, shape: Shape): string {
  return `${doc(shape.description, "    ")}    struct ${name}: RawRepresentable, Codable, Hashable, Sendable, Comparable, ExpressibleByStringLiteral, CustomStringConvertible {
        var rawValue: String
        init(rawValue: String) { self.rawValue = rawValue }
        init(_ rawValue: String) { self.rawValue = rawValue }
        init(stringLiteral value: String) { self.rawValue = value }
        init(from decoder: any Decoder) throws { rawValue = try decoder.singleValueContainer().decode(String.self) }
        func encode(to encoder: any Encoder) throws { var container = encoder.singleValueContainer(); try container.encode(rawValue) }
        var description: String { rawValue }
        static func < (left: ${name}, right: ${name}) -> Bool { left.rawValue < right.rawValue }
    }
`;
}

interface Branch {
  tag: string;
  caseName: string;
  struct: string;
  shape: Shape;
}

/** The discriminating property of a union: the reader marker's, else the one every branch fixes to a constant. */
function tagKey(name: string, shape: Shape): string {
  if (shape.$comment?.startsWith(tagMarker)) return shape.$comment.slice(tagMarker.length);
  const first = shape.oneOf![0]!;
  for (const [key, prop] of Object.entries(first.properties ?? {})) {
    if (prop.const !== undefined && shape.oneOf!.every(branch => branch.properties?.[key]?.const !== undefined)) return key;
  }
  throw new Error(`${name}: no tag property`);
}

function union(name: string, shape: Shape): string {
  const key = tagKey(name, shape);
  const reader = Boolean(shape.$comment?.startsWith(tagMarker));
  const keepUnknownText = name === "DecisionBlock" || name === "DecisionSide";
  const envelope = shape.properties ? Object.keys(shape.properties) : [];
  const enumName = envelope.length ? `${name}Body` : name;
  const branches: Branch[] = shape.oneOf!.map(branch => {
    const tag = branch.properties?.[key]?.const;
    if (tag === undefined) throw new Error(`${name}: a branch without ${key}`);
    const caseName = escape(camel(tag));
    return { tag, caseName, struct: `${enumName}${pascal(tag)}`, shape: branch };
  });
  const seen = new Set<string>();
  for (const branch of branches) {
    if (seen.has(branch.caseName)) throw new Error(`${name}: two tags share the case ${branch.caseName}`);
    seen.add(branch.caseName);
  }
  let out = "";
  for (const branch of branches) out += struct(branch.struct, branch.shape, key);
  const lines = [`${doc(envelope.length ? undefined : shape.description, "    ")}    enum ${enumName}: Codable, Hashable, Sendable {`];
  for (const branch of branches) lines.push(`        case ${branch.caseName}(${branch.struct})`);
  if (reader) {
    lines.push("        /// A tag a newer hub sends that this reader does not know.",
      keepUnknownText ? "        case unknown(String, text: String? = nil)" : "        case unknown(String)");
  }
  const fallbackKey = keepUnknownText ? '; case text' : '';
  lines.push("", `        private enum TagKey: String, CodingKey { case tag = ${JSON.stringify(key)}${fallbackKey} }`, "");
  lines.push("        init(from decoder: any Decoder) throws {");
  lines.push("            let tag = try decoder.container(keyedBy: TagKey.self).decode(String.self, forKey: .tag)");
  lines.push("            switch tag {");
  for (const branch of branches) lines.push(`            case ${JSON.stringify(branch.tag)}: self = .${branch.caseName}(try ${branch.struct}(from: decoder))`);
  if (keepUnknownText) {
    lines.push("            default:",
      "                let container = try decoder.container(keyedBy: TagKey.self)",
      "                self = .unknown(tag, text: try? container.decode(String.self, forKey: .text))");
  } else if (reader) lines.push("            default: self = .unknown(tag)");
  else lines.push(`            default: throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "unknown ${name} \\(tag)"))`);
  lines.push("            }", "        }", "");
  lines.push("        func encode(to encoder: any Encoder) throws {");
  lines.push("            var container = encoder.container(keyedBy: TagKey.self)");
  lines.push("            switch self {");
  for (const branch of branches) {
    lines.push(`            case .${branch.caseName}(let value):`, `                try container.encode(${JSON.stringify(branch.tag)}, forKey: .tag)`, "                try value.encode(to: encoder)");
  }
  if (keepUnknownText) {
    lines.push("            case .unknown(let tag, let text):",
      "                try container.encode(tag, forKey: .tag)",
      "                try container.encodeIfPresent(text, forKey: .text)");
  } else if (reader) lines.push("            case .unknown(let tag): try container.encode(tag, forKey: .tag)");
  lines.push("            }", "        }", "    }", "");
  out += lines.join("\n");
  if (envelope.length) {
    const required = new Set(shape.required ?? []);
    const props = Object.entries(shape.properties!).map(([prop, value]) => {
      const { type, nullable } = typeOf(value, `${name}.${prop}`);
      return { prop, type, nullable, required: required.has(prop) };
    });
    out += `${doc(shape.description, "    ")}    struct ${name}: Codable, Hashable, Sendable {\n`;
    for (const item of props) out += item.required && !item.nullable ? `        var ${escape(item.prop)}: ${item.type}\n` : `        var ${escape(item.prop)}: ${item.type}?\n`;
    out += `        var body: ${enumName}\n\n`;
    out += `        private enum Keys: String, CodingKey { case ${props.map(item => escape(item.prop)).join(", ")} }\n\n`;
    out += "        init(from decoder: any Decoder) throws {\n            let container = try decoder.container(keyedBy: Keys.self)\n";
    for (const item of props) out += `            ${escape(item.prop)} = try container.${item.required && !item.nullable ? "decode" : "decodeIfPresent"}(${item.type}.self, forKey: .${escape(item.prop)})\n`;
    out += `            body = try ${enumName}(from: decoder)\n        }\n\n`;
    out += "        func encode(to encoder: any Encoder) throws {\n            var container = encoder.container(keyedBy: Keys.self)\n";
    for (const item of props) out += `            try container.${item.required && !item.nullable ? "encode" : "encodeIfPresent"}(${escape(item.prop)}, forKey: .${escape(item.prop)})\n`;
    out += "            try body.encode(to: encoder)\n        }\n    }\n";
  }
  return out;
}

/** An anyOf of references: tried in order, as the readers do (a feed frame is an event, else a reset signal). */
function refUnion(name: string, shape: Shape): string {
  const refs = shape.anyOf!.map(item => {
    if (!item.$ref) throw new Error(`${name}: anyOf of something other than references`);
    const target = refName(item.$ref);
    const rest = target.startsWith(name.replace(/Frame$/, "")) ? target.slice(name.replace(/Frame$/, "").length) : target;
    return { target, caseName: camel(rest) };
  });
  const lines = [`${doc(shape.description, "    ")}    enum ${name}: Codable, Hashable, Sendable {`];
  for (const ref of refs) lines.push(`        case ${ref.caseName}(${ref.target})`);
  lines.push("", "        init(from decoder: any Decoder) throws {", "            var failures: [any Error] = []");
  for (const ref of refs) lines.push(`            do { self = .${ref.caseName}(try ${ref.target}(from: decoder)); return } catch { failures.append(error) }`);
  lines.push(`            throw failures.first ?? DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "no ${name}"))`, "        }", "");
  lines.push("        func encode(to encoder: any Encoder) throws {", "            switch self {");
  for (const ref of refs) lines.push(`            case .${ref.caseName}(let value): try value.encode(to: encoder)`);
  lines.push("            }", "        }", "    }", "");
  return lines.join("\n");
}

const prelude = `
import Foundation

enum Cockpit {}

extension Cockpit {
    /// A value the schema lists as required but allows to be null: an Optional that is always written, as null when nil.
    /// It reads as nil when an older writer left it out.
    @propertyWrapper
    struct Present<Value: Sendable>: Sendable {
        var wrappedValue: Value?
        init(wrappedValue: Value?) { self.wrappedValue = wrappedValue }
    }
}

extension Cockpit {
    /// A plain Bool the schema does not require and defaults to true: it reads as true when an older writer left it
    /// out, and is always written.
    @propertyWrapper
    struct DefaultTrue: Codable, Hashable, Sendable {
        var wrappedValue: Bool
        init(wrappedValue: Bool) { self.wrappedValue = wrappedValue }
        init(from decoder: any Decoder) throws { wrappedValue = try decoder.singleValueContainer().decode(Bool.self) }
        func encode(to encoder: any Encoder) throws { var container = encoder.singleValueContainer(); try container.encode(wrappedValue) }
    }
}

extension KeyedDecodingContainer {
    func decode(_ type: Cockpit.DefaultTrue.Type, forKey key: Key) throws -> Cockpit.DefaultTrue {
        // Absent reads as true. A key that is there must be a boolean, as in Rust: null is refused.
        contains(key) ? Cockpit.DefaultTrue(wrappedValue: try decode(Bool.self, forKey: key)) : Cockpit.DefaultTrue(wrappedValue: true)
    }
}

extension KeyedDecodingContainer {
    func decode<Value: Codable & Sendable>(_ type: Cockpit.Present<Value>.Type, forKey key: Key) throws -> Cockpit.Present<Value> {
        // Absent reads as null, as in Rust. A key that is there must hold a value of the type, or null.
        Cockpit.Present(wrappedValue: try decodeIfPresent(Value.self, forKey: key))
    }
}

extension Cockpit.Present: Equatable where Value: Equatable {}
extension Cockpit.Present: Hashable where Value: Hashable {}

extension Cockpit.Present: Codable where Value: Codable {
    init(from decoder: any Decoder) throws {
        let container = try decoder.singleValueContainer()
        wrappedValue = container.decodeNil() ? nil : try container.decode(Value.self)
    }

    func encode(to encoder: any Encoder) throws {
        var container = encoder.singleValueContainer()
        if let wrappedValue { try container.encode(wrappedValue) } else { try container.encodeNil() }
    }
}

extension Cockpit {
    /// A point in time with an RFC 3339 offset, kept as the hub wrote it.
    struct Timestamp: RawRepresentable, Codable, Hashable, Sendable, Comparable, ExpressibleByStringLiteral, CustomStringConvertible {
        var rawValue: String
        init(rawValue: String) { self.rawValue = rawValue }
        init(_ rawValue: String) { self.rawValue = rawValue }
        init(stringLiteral value: String) { self.rawValue = value }
        init(from decoder: any Decoder) throws { rawValue = try decoder.singleValueContainer().decode(String.self) }
        func encode(to encoder: any Encoder) throws { var container = encoder.singleValueContainer(); try container.encode(rawValue) }
        var description: String { rawValue }

        /// The instant, or nil when the text is not RFC 3339.
        var date: Date? {
            if let date = try? Date(rawValue, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true)) { return date }
            return try? Date(rawValue, strategy: Date.ISO8601FormatStyle())
        }

        static func < (left: Timestamp, right: Timestamp) -> Bool {
            if let a = left.date, let b = right.date { return a < b }
            return left.rawValue < right.rawValue
        }
    }
}
`;

export function generate(): string {
  const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as { $defs: Record<string, Shape> };
  const names = Object.keys(schema.$defs).sort();
  const types: string[] = [];
  for (const name of names) {
    const shape = schema.$defs[name]!;
    if (name === "Timestamp") continue; // written by hand, above
    if (shape.type === "string" && shape.pattern) types.push(idType(name, shape));
    else if (shape.type === "integer" && shape.enum) types.push(integerEnum(name, shape));
    else if (shape.$comment === enumMarker || (shape.type === "string" && shape.enum)) types.push(readerEnum(name, shape));
    else if (shape.oneOf && shape.oneOf.every(item => item.properties)) types.push(union(name, shape));
    else if (shape.anyOf) types.push(refUnion(name, shape));
    else if (shape.type === "object" && shape.properties) types.push(struct(name, shape));
    else throw new Error(`${name}: a shape this generator does not know`);
  }
  return `${header}${prelude}\nextension Cockpit {\n${types.join("\n")}}\n`;
}

const outIndex = process.argv.indexOf("--out");
const outPath = outIndex >= 0 ? process.argv[outIndex + 1]! : defaultOut;
const fresh = generate();
if (process.argv.includes("--check")) {
  let current = "";
  try {
    current = readFileSync(outPath, "utf8");
  } catch {
    current = "";
  }
  if (current !== fresh) {
    console.error(`${outPath} is out of date. Run node packages/cockpit-api/scripts/generate-swift.ts`);
    process.exit(1);
  }
} else {
  writeFileSync(outPath, fresh);
}
