import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

const exec = promisify(execFile);
const cwd = process.cwd();
export async function post(program: string, home: string, args: string[], prefix: string[] = []) {
  try {
    const { stdout } = await exec(program, [...prefix, ...args], {
      cwd, env: { PATH: process.env.PATH, MORNDO_POST_HOME: home },
      timeout: 5000, maxBuffer: 1024 * 1024,
    });
    return { code: 0, stdout: stdout.trimEnd() };
  } catch (error) {
    const { code } = error as { code: number };
    if (!Number.isInteger(code)) throw new Error("post child failed");
    return { code, stdout: "" };
  }
}

type PostPair = {
  home: string;
  theirLine: string;
  ours: (args: string[]) => ReturnType<typeof post>;
  theirs: (args: string[]) => ReturnType<typeof post>;
  close: () => Promise<void>;
};

export async function startPostPair(bin: string): Promise<PostPair> {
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
    const ours = (args: string[]) => post(bin, home, args);
    const theirs = (args: string[]) => post(bin, other, args);
    const checked = async (result: ReturnType<typeof post>) => {
      const { code, stdout } = await result;
      if (code !== 0) throw new Error("post setup exit " + code);
      return stdout;
    };
    const ourLine = await checked(ours(["key", "reed@cove", "--drafts"]));
    const theirLine = await checked(theirs(["key", "larch@fern"]));
    await checked(post(bin, home, ["mailbox", "allow", ourLine, "--store", store]));
    await checked(post(bin, home, ["mailbox", "allow", theirLine, "--store", store]));
    await checked(ours(["add", theirLine]));
    await checked(theirs(["add", ourLine]));
    await checked(ours(["join", "--mailbox", address]));
    await checked(theirs(["join", "--mailbox", address]));
    return { home, theirLine, ours, theirs, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function withPostPair<T>(bin: string, use: (pair: PostPair) => Promise<T>): Promise<T> {
  const pair = await startPostPair(bin);
  try { return await use(pair); }
  finally { await pair.close(); }
}
