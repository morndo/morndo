// Where the built session daemon is. Unset is a failure, never a skip: the sessions CI job
// (`cargo build --locked --release -p sessions`) is what produces the binaries and what runs this project.
import { existsSync } from "node:fs";
import { join } from "node:path";

const BUILD = "cargo build --locked --release -p sessions";

export function sessionsBin(): string {
  const bin = process.env.MORNDO_SESSIONS_BIN;
  if (!bin) {
    throw new Error(
      `MORNDO_SESSIONS_BIN is unset: set it to a folder that contains morndo-sessiond and morndo-keeper. The sessions job builds them with \`${BUILD}\` and runs this project with MORNDO_SESSIONS_BIN=target/release.`,
    );
  }
  if (!existsSync(join(bin, "morndo-sessiond"))) {
    throw new Error(`MORNDO_SESSIONS_BIN has no morndo-sessiond. The sessions job builds it with \`${BUILD}\`.`);
  }
  if (!existsSync(join(bin, "morndo-keeper"))) {
    throw new Error(`MORNDO_SESSIONS_BIN has no morndo-keeper. The sessions job builds it with \`${BUILD}\`.`);
  }
  return bin;
}
