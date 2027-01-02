import { execFile, spawn } from "node:child_process";
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

const exec = promisify(execFile);
const cwd = process.cwd();
export async function post(program: string, home: string, args: string[], prefix: string[] = [], input?: string) {
  try {
    const running = exec(program, [...prefix, ...args], {
      cwd, env: { PATH: process.env.PATH, MORNDO_POST_HOME: home },
      timeout: 5000, maxBuffer: 1024 * 1024,
    });
    running.child.stdin?.on("error", () => {});
    running.child.stdin?.end(input);
    const { stdout } = await running;
    return { code: 0, stdout: stdout.trimEnd() };
  } catch (error) {
    const { code } = error as { code: number };
    if (!Number.isInteger(code)) throw new Error("post child failed");
    return { code, stdout: "" };
  }
}

type Snapshot = {
  purpose: string; version: number; sender_line: string; receiver_line: string;
  id: string; thread: string; subject: string; reply: string | null; body: string;
};
type Approval = { letter: Snapshot; nonce: string; expires_at: number; signature: string };

const utf8 = (text: string) => Buffer.from(text, "utf8");
const number = (value: number, size: 4 | 8) => {
  const bytes = Buffer.alloc(size);
  if (size === 4) bytes.writeUInt32BE(value);
  else bytes.writeBigUInt64BE(BigInt(value));
  return bytes;
};
const fields = (values: Buffer[]) =>
  Buffer.concat(values.flatMap(value => [number(value.length, 4), value]));

function signingBytes(letter: Snapshot, nonce: Buffer, expiry: number) {
  return fields([
    utf8(letter.purpose), number(letter.version, 4),
    ...[letter.sender_line, letter.receiver_line, letter.id, letter.thread, letter.subject].map(utf8),
    letter.reply === null ? Buffer.from([0]) : Buffer.concat([Buffer.from([1]), utf8(letter.reply)]),
    utf8(letter.body), nonce, number(expiry, 8),
  ]);
}

export function testOwner() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const point = publicKey.export({ format: "jwk" });
  const key = Buffer.concat([Buffer.from([4]), Buffer.from(point.x!, "base64url"), Buffer.from(point.y!, "base64url")]).toString("base64");
  return {
    key,
    approve(letter: Snapshot): Approval {
      const nonce = randomBytes(32);
      const expires_at = Math.floor(Date.now() / 1000) + 600;
      const signature = sign("sha256", signingBytes(letter, nonce, expires_at), privateKey).toString("base64");
      return { letter, nonce: nonce.toString("base64"), expires_at, signature };
    },
  };
}

export function verifyApproval(approval: Approval, owner: string) {
  const point = Buffer.from(owner, "base64");
  const nonce = Buffer.from(approval.nonce, "base64");
  const now = Math.floor(Date.now() / 1000);
  if (point.length !== 65 || point[0] !== 4 || nonce.length !== 32 ||
      approval.expires_at <= now || approval.expires_at > now + 86_400) return false;
  const key = createPublicKey({ format: "jwk", key: {
    kty: "EC", crv: "P-256", x: point.subarray(1, 33).toString("base64url"), y: point.subarray(33).toString("base64url"),
  } });
  return verify("sha256", signingBytes(approval.letter, nonce, approval.expires_at),
    key, Buffer.from(approval.signature, "base64"));
}

export function comparisonCode(own: [string, string], peer: [string, string]) {
  const pairs = own[0] < peer[0] ? [own, peer] : [peer, own];
  const hex = createHash("sha256").update(fields(["morndo-post owner-pair", ...pairs.flat()].map(utf8))).digest("hex");
  return hex.slice(0, 16).match(/.{4}/g)!.join("-");
}

type Program = (args: string[], input?: string) => ReturnType<typeof post>;
type Owner = ReturnType<typeof testOwner>;

export async function approvedSend(run: Program, owner: Owner, args: string[]) {
  const draft = await run(["send", ...args, "--json"]);
  if (draft.code !== 0) throw new Error("draft creation failed: " + draft.code);
  const { id } = JSON.parse(draft.stdout);
  const exported = await run(["approval", id, "--json"]);
  if (exported.code !== 0) throw new Error("approval export failed: " + exported.code);
  const released = await run(["release", id, "--json"], JSON.stringify(owner.approve(JSON.parse(exported.stdout))));
  if (released.code !== 0) throw new Error("signed release failed: " + released.code);
  return id as string;
}

type PostPair = {
  home: string;
  theirLine: string;
  ourLine: string;
  ourOwner: Owner;
  theirOwner: Owner;
  ours: Program;
  theirs: Program;
  close: () => Promise<void>;
};

export async function startPostPair(bin: string, ourOwner = testOwner(), theirOwner = testOwner()): Promise<PostPair> {
  const dir = mkdtempSync(join(tmpdir(), "fern-mailbox-"));
  const home = join(dir, "cove");
  const other = join(dir, "fern");
  const store = join(dir, "mailbox");
  const server = spawn(bin, ["mailbox", "serve", "--listen", "127.0.0.1:0", "--store", store], {
    env: { PATH: process.env.PATH }, stdio: ["ignore", "pipe", "ignore"],
  });
  const reader = createInterface({ input: server.stdout });
  const closed = new Promise(resolve => server.once("close", resolve));
  const timeout = setTimeout(() => server.kill("SIGKILL"), 5000);
  const close = async () => {
    clearTimeout(timeout);
    reader.close();
    server.kill("SIGKILL");
    await closed;
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    const line = await Promise.race([once(reader, "line").then(([line]) => String(line)), closed.then(() => "")]);
    clearTimeout(timeout);
    if (!/^listening on 127\.0\.0\.1:[1-9]\d*$/.test(line)) throw new Error("mailbox did not start");
    const address = "http://" + line.slice("listening on ".length);
    const ours: Program = (args, input) => post(bin, home, args, [], input);
    const theirs: Program = (args, input) => post(bin, other, args, [], input);
    const checked = async (result: ReturnType<typeof post>) => {
      const { code, stdout } = await result;
      if (code !== 0) throw new Error("post setup exit " + code);
      return stdout;
    };
    const ourLine = await checked(ours(["key", "reed@cove", "--drafts"]));
    const theirLine = await checked(theirs(["key", "larch@fern"]));
    await checked(post(bin, home, ["mailbox", "allow", ourLine, "--store", store]));
    await checked(post(bin, home, ["mailbox", "allow", theirLine, "--store", store]));
    await checked(ours(["owner", ourOwner.key]));
    await checked(theirs(["owner", theirOwner.key]));
    await checked(ours(["add", theirLine, "--owner", theirOwner.key]));
    await checked(theirs(["add", ourLine, "--owner", ourOwner.key]));
    await checked(ours(["join", "--mailbox", address]));
    await checked(theirs(["join", "--mailbox", address]));
    return { home, ourLine, theirLine, ourOwner, theirOwner, ours, theirs, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function withPostPair<T>(bin: string, use: (pair: PostPair) => Promise<T>, ourOwner?: Owner, theirOwner?: Owner): Promise<T> {
  const pair = await startPostPair(bin, ourOwner, theirOwner);
  try { return await use(pair); }
  finally { await pair.close(); }
}
