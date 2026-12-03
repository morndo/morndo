// The sentences for every problem the sign-in service can give a cockpit command (shared by the web and the hub).
import { describe, expect, it } from "vitest";
import { problemWords } from "../src/signin.ts";

describe("problemWords", () => {
  it("keeps the web's sentences", () => {
    expect(problemWords("node_lost", "failed")).toBe("The node lost this sign-in (it restarted). Try again.");
    expect(problemWords("node_offline", "failed")).toBe("The node can't be reached right now.");
    expect(problemWords("code_refused", "failed")).toBe("The sign-in page's code was not accepted.");
    expect(problemWords("credentials_mode", "failed")).toBe("The login file's permissions are wrong on the node.");
    expect(problemWords(null, "expired")).toBe("This sign-in timed out.");
    expect(problemWords("anything_else", "failed")).toBe("The sign-in did not finish.");
  });

  it.each(["not_waiting", "not_found", "bad_node", "bad_runtime", "bad_account", "cursor_main_only", "too_many_cards", "timeout", "uncertain", "internal", "updating", "unavailable"])(
    "has a sentence for %s",
    code => {
      const words = problemWords(code, "failed");
      expect(words).not.toBe("The sign-in did not finish.");
      expect(words).not.toContain("_");
    },
  );
});
