import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { check } from "@morndo/relay";

function origin(input: string | undefined) {
  check(input);
  const url = new URL(input);
  const local = /^127\.\d+\.\d+\.\d+$/.test(url.hostname) || url.hostname === "[::1]";
  check(url.protocol === "https:" || (url.protocol === "http:" && local));
  check(!url.username && !url.password && url.href === url.origin + "/");
  return url.origin;
}

function secret(file: string, credentialDirectory: string | undefined) {
  const path = resolve(file);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    // systemd's named-user ACL is reflected as group read in the mode.
    const systemdCopy = stat.uid === 0 && dirname(path) === credentialDirectory;
    const shared = stat.mode & 0o077;
    check(stat.isFile() && (shared === 0 || (systemdCopy && shared === 0o040)));
    check(stat.size > 0 && stat.size <= 4096);
    const bytes = Buffer.alloc(4097);
    let length = 0;
    while (length < bytes.length) {
      const received = readSync(fd, bytes, length, bytes.length - length, null);
      if (!received) break;
      length += received;
    }
    const value = bytes.subarray(0, length).toString("utf8").replace(/\r?\n$/, "");
    check(length < bytes.length && /^[!-~]+$/.test(value));
    return value;
  } finally {
    closeSync(fd);
  }
}

export function settings(env: NodeJS.ProcessEnv) {
  const directory = env.CREDENTIALS_DIRECTORY;
  const credentialDirectory = directory && isAbsolute(directory) ? resolve(directory) : undefined;
  const file = (explicit: string | undefined, name: string) => {
    if (explicit !== undefined) return explicit;
    check(env.CREDENTIALS_DIRECTORY);
    return join(env.CREDENTIALS_DIRECTORY, name);
  };
  return {
    hub: origin(env.MORNDO_RELAY_ASKER_HUB),
    relay: origin(env.MORNDO_RELAY_ASKER_RELAY),
    hubToken: secret(file(env.MORNDO_RELAY_ASKER_HUB_TOKEN_FILE, "hub-token"), credentialDirectory),
    relayKey: secret(file(env.MORNDO_RELAY_ASKER_RELAY_KEY_FILE, "relay-key"), credentialDirectory),
    modelKey: secret(file(env.MORNDO_RELAY_ASKER_MODEL_KEY_FILE, "model-key"), credentialDirectory),
  };
}
