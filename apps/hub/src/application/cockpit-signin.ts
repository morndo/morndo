import type { Command, ErrorCode, SignInState } from "@morndo/cockpit-api";
import { checkTarget } from "@morndo/domain";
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
    id, node, runtime, account, phase, needsCode, recipient, expiresAt: new Date(expiresAt).toISOString(), problem,
    link: waiting ? view.link : null, userCode: waiting ? view.userCode : null,
  };
}

export async function readSignIn(service: SignInService | null | undefined, id: string): Promise<SignInState | null> {
  if (!service || !SIGNIN_ID.test(id)) return null;
  const result = await service.view(id);
  return result.ok ? signInState(result.view) : null;
}

function signInProblem(detail: string): SignInProblem {
  switch (detail) {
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
