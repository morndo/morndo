// keys.transport and keys.accept (ADR-0052). The fleet already checked the arguments. This node answers them.
// keys.accept is not a keyed op: a fleet key would keep the sealed transfer in the done-keys store. Once-only is the
// module's own replay file, the transfer id inside the seal. The queue is one name so two accepts cannot interleave
// that file. A refusal is the module's words, with executed "no", so they reach the caller as the node's answer. A key that
// may have been stored is "uncertain" (executed "maybe"): the fleet's record must not say that nothing happened.
// Neither handler logs. The transfer, the key text, and the seed stay out of the op layer's logger.
import type { OpArgs } from "@morndo/protocol";
import { acceptApiKey, KEY_UNCERTAIN, transportKey, type KeysIo, type SealedTransfer } from "../keys/api-keys.ts";
import { effect, fail, ok, read, type EffectContext, type OpTable } from "./executor.ts";

const step = (ctx: EffectContext) => {
  const err = ctx.ready();
  return err ? fail(err.code, err.message) : null;
};

function sealed(a: OpArgs["keys.accept"]): SealedTransfer {
  return {
    enc: a.enc, ciphertext: a.ciphertext, context: a.context,
    mldsaPublic: a.mldsaPublic, p256Public: a.p256Public,
    mldsaSignature: a.mldsaSignature, p256Signature: a.p256Signature,
  };
}

export function keysOps(io: { home: string; now: () => number } & Pick<KeysIo, "spawnConnections">): OpTable {
  const at = (): KeysIo => ({ ...io, now: io.now() });
  return {
    "keys.transport": read(async (a) => {
      const material = await transportKey(at(), {
        mldsaPublic: a.mldsaPublic, p256Public: a.p256Public,
        mldsaSignature: a.mldsaSignature, p256Signature: a.p256Signature,
      });
      if (!material.ok) return fail("rejected", material.words);
      return ok<"keys.transport">({ publicKey: material.publicKey, fingerprint: material.fingerprint, macTrusted: material.macTrusted });
    }),
    "keys.accept": effect(
      () => "api-keys",
      async (a, ctx) => {
        const refused = step(ctx);
        if (refused) return refused;
        const outcome = await acceptApiKey({ ...at(), remainingMs: () => ctx.remainingMs() }, sealed(a), a.id);
        if (!outcome.ok) return fail(outcome.words === KEY_UNCERTAIN ? "uncertain" : "rejected", outcome.words);
        return ok<"keys.accept">({ lastFour: outcome.lastFour });
      },
    ),
  };
}
