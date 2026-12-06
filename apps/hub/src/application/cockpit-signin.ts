import type { Command, ErrorCode, SignInState } from "@morndo/cockpit-api";
import { checkTarget, knownProblemWords, problemWords } from "@morndo/domain";
import { SIGNIN_ID, type SignInView } from "@morndo/protocol";
import type { Authenticated } from "./access-service.ts";
import type { SignInService } from "./signin-service.ts";

export type SignInCommand = Extract<Command, { type: "account.signIn.start" | "account.signIn.code" | "account.signIn.cancel" }>;
type SignInProblem = { ok: false; status: number; code: ErrorCode; detail: string };

export function isSignInCommand(command: Command): command is SignInCommand {
  return command.type === "account.signIn.start" || command.type === "account.signIn.code" || command.type === "account.signIn.cancel";
}

function signInState(view: SignInView): SignInState {
  const { id, node, runtime, account, phase, needsCode, recipient, expiresAt, problem } = view;
  const waiting = phase === "waiting";
  return {
    id, node, runtime, account, phase, needsCode, recipient, expiresAt: new Date(expiresAt).toISOString(),
    problem: problem === null ? null : problemWords(problem, phase),
    link: waiting ? view.link : null, userCode: waiting ? view.userCode : null,
  };
}

export async function readSignIn(service: SignInService | null | undefined, id: string): Promise<SignInState | null> {
  if (!service || !SIGNIN_ID.test(id)) return null;
  const result = await service.view(id);
  return result.ok ? signInState(result.view) : null;
}

// A node's own refusal is already a sentence; a bare code with no sentence reads as the general one.
function wordsOf(detail: string): string {
  return knownProblemWords(detail) ?? (/^[a-z][a-z_]*$/.test(detail) ? problemWords(detail, "failed") : detail);
}

function signInProblem(problem: string): SignInProblem {
  const detail = wordsOf(problem);
  switch (problem) {
    case "not_found":
      return { ok: false, status: 404, code: "notFound", detail };
    case "bad_node":
    case "bad_runtime":
    case "bad_account":
    case "cursor_main_only":
      return { ok: false, status: 400, code: "badRequest", detail };
    case "step_up":
      return { ok: false, status: 403, code: "step_up_required", detail: "This command needs a fresh passkey." };
    default:
      return { ok: false, status: 409, code: "conflict", detail };
  }
}

export async function runSignIn(
  service: SignInService | null | undefined, who: Authenticated, command: SignInCommand,
): Promise<{ ok: true; state: SignInState } | SignInProblem> {
  if (!service) return { ok: false, status: 404, code: "notFound", detail: "This hub has no sign-in service." };
  let result: Awaited<ReturnType<SignInService["start"]>>;
  switch (command.type) {
    case "account.signIn.start": {
      // Codex is not a card runtime, so checkTarget refuses it. The passkey check stays inside start, ahead of the node.
      // The command has no create field. Claude and Codex ask the node which names it reports and create a home only
      // for a name that is not among them. Cursor keeps its one login, so it never creates a home.
      if (command.runtime === "codex" || command.runtime === "claude") {
        result = await service.start(who, {
          node: command.node, runtime: command.runtime, account: command.account, create: "unreported",
        });
        break;
      }
      const target = checkTarget(command);
      if (!target.ok) return signInProblem(target.problem);
      result = await service.start(who, { ...target.target, create: false });
      break;
    }
    case "account.signIn.code":
      result = await service.code(who, command.signInId, { sealed: command.sealed });
      break;
    case "account.signIn.cancel":
      result = await service.cancel(who, command.signInId);
      break;
  }
  return result.ok ? { ok: true, state: signInState(result.view) } : signInProblem(result.problem);
}
