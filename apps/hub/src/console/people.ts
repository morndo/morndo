import { OWNER_ID } from "@morndo/domain";
import type { Store } from "../adapters/store.ts";
import type { AccessService, InvitationRequest } from "../application/access-service.ts";

export const PEOPLE_USAGE = `usage: morndo people invite <name> [--email <email>] [--role <role>] [--topic <id>]
       morndo people list
       morndo people remove <id>`;

const DOOR_NOTE = "Until teammates' door (ADR-0051) is set up, this link opens only from a network login this hub already admits.";

type Args =
  | { kind: "help" }
  | { kind: "invalid"; detail: string }
  | { kind: "invite"; input: InvitationRequest }
  | { kind: "list" }
  | { kind: "remove"; id: string };

export function parsePeopleArgs(argv: readonly string[]): Args {
  if (argv.includes("--help") || argv.includes("-h")) return { kind: "help" };
  const [command, label, ...options] = argv;
  if (command === "list" && label === undefined) return { kind: "list" };
  if (command === "remove" && label && /^p-[0-9a-f]{12}$/.test(label) && options.length === 0) return { kind: "remove", id: label };
  const name = label?.trim();
  if (command !== "invite" || !name || name.startsWith("-") || name.length > 100 || /\p{Cc}/u.test(name)) {
    return { kind: "invalid", detail: "Choose invite, list or remove with its arguments." };
  }
  const flags = new Map<string, string>();
  for (let i = 0; i < options.length; i += 2) {
    const key = options[i] ?? "";
    const value = options[i + 1]?.trim();
    if (!["--email", "--role", "--topic"].includes(key) || flags.has(key) || !value || value.startsWith("--") || /\p{Cc}/u.test(value)) {
      return { kind: "invalid", detail: "Use each option once with a value." };
    }
    flags.set(key, value);
  }
  const email = flags.get("--email")?.toLowerCase() ?? null;
  const role = flags.get("--role") ?? null;
  const topicId = flags.get("--topic") ?? null;
  if (email && (email.length > 254 || !/^[^\s@]+@[^\s@]+$/u.test(email))) return { kind: "invalid", detail: "Use an email address." };
  if (role && role.length > 100) return { kind: "invalid", detail: "Use a role of 100 characters or fewer." };
  if (topicId && !/^[a-z0-9][a-z0-9-]{0,199}$/.test(topicId)) return { kind: "invalid", detail: "Use a topic id." };
  return { kind: "invite", input: { name, email, role, topicId } };
}

export function runPeople(args: Exclude<Args, { kind: "help" | "invalid" }>, p: {
  access: AccessService; store: Store; ownerName: string; origin: string; fingerprint: string; topicExists: (id: string) => boolean;
}): number {
  const refused = (detail: string) => {
    process.stderr.write(`morndo people: ${detail}\n`);
    return 2;
  };
  if (args.kind === "list") {
    const rows = [`${OWNER_ID}  ${p.ownerName}  owner`, ...p.store.people().map(person =>
      [person.id, person.name, person.state, person.email, person.role].filter(Boolean).join("  "))];
    process.stdout.write(`${rows.join("\n")}\n`);
    return 0;
  }
  if (args.kind === "remove") {
    if (!p.access.removePerson(args.id)) {
      // The start applies the removal journal first, so a removal an earlier run began is already done: that is success.
      if (p.store.person(args.id)?.state === "removed") {
        process.stdout.write(`Removed ${args.id}\n`);
        return 0;
      }
      return refused("No person to remove with that id.");
    }
    process.stdout.write(`Removed ${args.id}\n`);
    return 0;
  }
  if (args.input.topicId && !p.topicExists(args.input.topicId)) return refused("No topic with that id.");
  const result = p.access.invitePerson(args.input);
  if ("refused" in result) return refused(result.refused === "passkey"
    ? "Verify the owner's passkey on a signed-in device, then try again within five minutes."
    : "This person is already active.");
  // ADR-0051: until teammates' door is set up, no teammate's network reaches the hub, so say so once, under the link.
  process.stdout.write(`Person ${result.personId}\n${p.origin}/pair#t=${result.secret}&f=${p.fingerprint}&i=1\n${DOOR_NOTE}\nCode ${result.code}\n`);
  return 0;
}
