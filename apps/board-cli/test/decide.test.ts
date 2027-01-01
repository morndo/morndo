// morndo-decide against a hub in this process: lint refuses the blank, the example files, a lane's brief is a draft
// the manager forwards, and the exit codes match the board CLI (0 done, 1 refused, 2 usage, 3 unreachable).
import { mkdirSync, symlinkSync, writeFileSync, readFileSync, statSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startInProcessHub, type InProcessHub } from "../../hub/test/inprocess-hub.ts";
import { join } from "node:path";
import { run, type Io } from "../src/decide.ts";

const NOW = new Date(2026, 9, 1, 12).getTime();
const doc = readFileSync(new URL("../../../docs/agents/decision-requests.md", import.meta.url), "utf8");
const example = () => {
  const at = doc.indexOf("## An example");
  const open = doc.indexOf("```markdown\n", at);
  const close = doc.indexOf("\n```", open + 12);
  return doc.slice(open + "```markdown\n".length, close + 1);
};

let hub: InProcessHub;
let manager: string;
let workers: string;
beforeEach(async () => {
  hub = await startInProcessHub({ now: () => NOW, ledger: () => ({ ok: true, items: [], at: NOW }) });
  manager = hub.agents.issue("manager", "manager").secret;
  workers = hub.agents.issue("lanes", "worker").secret;
});
afterEach(async () => { await hub.close(); });

async function cli(argv: string[], token: string | null, o: { lane?: string; files?: Record<string, string> } = {}) {
  const out: string[] = [], err: string[] = [];
  const io: Io = {
    fetch, lane: async () => o.lane ?? null, now: () => NOW,
    read: async path => {
      if (path === "-") return example();
      const text = o.files?.[path];
      if (text === undefined) throw new Error(`no such file ${path}`);
      return text;
    },
    out: l => out.push(l), err: l => err.push(l),
  };
  const env = token ? { MORNDO_HUB: hub.base, MORNDO_AGENT_TOKEN: token, ...(o.lane ? { MORNDO_LANE: o.lane } : {}) } : {};
  const code = await run(argv, env, io);
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("lint and usage", () => {
  it("explains which commands read JSON and which print it", async () => {
    const { out } = await cli(["help"], null);
    for (const cmd of ["lint", "card", "new", "restate", "show", "list"]) {
      expect(out.split("\n").find(line => line.startsWith("  " + cmd + " "))).toContain("[--json]");
    }
    expect(out).toMatch(/lint.*card.*new.*restate.*--json reads the file as JSON/);
    expect(out).toMatch(/show.*list.*--json prints.*JSON/);
  });

  it("tells a Markdown filer how to undo --json", async () => {
    expect(await cli(["new", "ask.md", "--json"], manager, { files: { "ask.md": example() } }))
      .toMatchObject({ code: 2, err: "--json reads the file as JSON; leave it out for a Markdown brief" });
  });

  it("the blank is refused, one problem a line, and the example is clean", async () => {
    const blank = await cli(["lint", "blank.md"], null, { files: { "blank.md": (await cli(["template"], null)).out + "\n" } });
    expect(blank.code).toBe(1);
    expect(blank.err.split("\n").every(l => l.startsWith("error "))).toBe(true);
    expect(blank.out).toBe("");
    const clean = await cli(["lint", "-"], null);
    expect(clean).toMatchObject({ code: 0, err: "", out: "" });
  });
  it("a missing command is usage, a dead hub is unreachable, and a bad token is refused", async () => {
    expect((await cli(["new"], manager)).code).toBe(2);
    expect((await cli(["sideways"], manager)).code).toBe(2);
    const dead = await run(["list"], { MORNDO_HUB: "http://127.0.0.1:1", MORNDO_AGENT_TOKEN: "not-a-token" }, {
      fetch, lane: async () => null, read: async () => "", out: () => {}, err: () => {}, now: () => NOW,
    });
    expect(dead).toBe(3);
    expect((await cli(["list"], "not-a-token")).code).toBe(1);
  });
});

describe("filing", () => {
  it("checks the optional reference locally before sending a brief", async () => {
    const withRef = (ref: string) => example().replace("project: support", "project: support\nref: " + ref);
    for (const ref of ["other", "ny-", "ny-a.b", "ny-" + "a".repeat(30)]) {
      for (const argv of [["lint", "ask.md"], ["new", "ask.md", "--dry"], ["new", "ask.md"]]) {
        const err: string[] = [];
        const code = await run(argv, { MORNDO_HUB: hub.base, MORNDO_AGENT_TOKEN: manager }, {
          fetch: async () => { throw new Error("sent an invalid reference"); },
          lane: async () => null, now: () => NOW, read: async () => withRef(ref),
          out: () => {}, err: line => err.push(line),
        });
        expect(code).toBe(1);
        expect(err).toEqual(["error bad_ref (ref): use the id of an item already on the manager's list, such as ny-742, or leave out the ref line"]);
      }
    }
    for (const ref of ["ny-1", "ny-A_-" + "b".repeat(26)]) {
      expect((await cli(["lint", "ask.md"], null, { files: { "ask.md": withRef(ref) } })).code).toBe(0);
    }
  });

  for (const [command, ...args] of [["lint"], ["new"], ["new", "--dry"], ["restate", "d-1"]] as const) {
    it(`${[command, ...args].join(" ")} reports the bad reference alongside the other blank fields`, async () => {
      const blank = (await cli(["template"], null)).out;
      const result = await cli([command, ...args, "blank.md"], manager, { files: { "blank.md": blank } });
      expect(result.code).toBe(1);
      const other = await cli(["lint", "blank.md"], null, { files: { "blank.md": blank.replace(/^ref: .*$/m, "") } });
      expect(other.err).toContain("bad_due");
      expect(other.err).toContain("empty_cell");
      expect(result.err).toContain("error bad_ref (ref)");
      expect(result.err.split("\n").filter(line => !line.includes("bad_ref")).join("\n")).toBe(other.err);
    });
  }

  it("a malformed reference on restate keeps the earlier reference", async () => {
    const filed = await cli(["new", "-"], manager);
    const files = { "ask.md": example().replace("project: support", "project: support\nref: other") };
    const result = await cli(["restate", filed.out, "ask.md"], manager, { files });
    expect(result.code).toBe(1);
    expect(result.err).toContain("earlier version");
    expect(result.err).not.toContain("leave out");
  });

  it("explains not_open for each command against the hub", async () => {
    const open = await cli(["new", "-"], manager);
    const draft = await cli(["new", "-"], workers, { lane: "sprout" });
    expect(open.code).toBe(0);
    expect(draft.code).toBe(0);
    const check = async (argv: string[], hint: string, token = manager) => {
      const result = await cli(argv, token, { lane: "sprout" });
      expect(result.code).toBe(1);
      expect.soft(result.err, argv[0]).toContain(hint);
    };
    await check(["forward", open.out], "only forward a draft");
    await check(["decline", open.out, "--why", "later"], "only decline a draft");
    await check(["settle", draft.out], "an open request", workers);
    expect((await cli(["withdraw", open.out, "--why", "cancelled"], manager)).code).toBe(0);
    await check(["restate", open.out, "-"], "open request or a draft");
    await check(["withdraw", open.out, "--why", "cancelled"], "open request or a draft");
    await check(["settle", open.out], "an open request");
  });

  it("explains not_allowed for each command before and after forwarding", async () => {
    const lane = { lane: "sprout" };
    const draft = await cli(["new", "-"], workers, lane);
    expect(draft.code).toBe(0);
    const check = async (argv: string[], token: string, hint: string) => {
      const result = await cli(argv, token, lane);
      expect(result.code).toBe(1);
      expect.soft(result.err, argv[0]).toContain(hint);
    };
    await check(["forward", draft.out], workers, "only the manager may forward");
    await check(["decline", draft.out, "--why", "later"], workers, "only the manager may decline");
    const actions = [["restate", draft.out, "-"], ["withdraw", draft.out, "--why", "later"], ["settle", draft.out]];
    for (const args of actions) {
      await check(args, manager, "only the lane that filed");
    }
    expect((await cli(["forward", draft.out], manager)).code).toBe(0);
    for (const args of actions) {
      await check(args, workers, "manager after forwarding");
    }
  });

  it("prints the missing list warning on filing and forwarding", async () => {
    const files = { "ask.md": example().replace("project: support", "project: support\nref: ny-742") };
    const draft = await cli(["new", "ask.md"], workers, { lane: "sprout", files });
    expect(draft.code).toBe(0);
    const forwarded = await cli(["forward", draft.out], manager);
    expect(forwarded.code).toBe(0);
    expect(draft.err).toMatch(/warning .*ny-742.*manager's list.*draft.*ten minutes after forwarding.*unless.*withdraw the (draft|request).*without the ref/i);
    expect(forwarded.err).toMatch(/warning .*ny-742.*manager's list.*ten minutes.*unless.*withdraw the (draft|request).*without the ref/i);
  });

  it("explains a changed reference on restate", async () => {
    const filed = await cli(["new", "-"], manager);
    const shown = await cli(["show", filed.out, "--json"], manager);
    const brief = JSON.parse(shown.out).brief;
    const files = { "ask.json": JSON.stringify({ ...brief, ref: "ny-742" }) };
    const changed = await cli(["restate", filed.out, "ask.json", "--json"], manager, { files });
    expect(changed.code).toBe(1);
    expect(changed.err).toContain("earlier version");
  });

  it("the manager files the example, and a lane's draft is forwarded or declined", async () => {
    const filed = await cli(["new", "brief.md"], manager, { files: { "brief.md": example() } });
    expect(filed.code).toBe(0);
    expect(filed.out).toBe("d-1");
    const shown = await cli(["show", "d-1"], manager);
    expect(shown.code).toBe(0);
    expect(shown.out).toContain("Support inbox triage");
    expect(shown.out).toContain("Answer: no answer yet");
    const draft = await cli(["new", "brief.md"], workers, { lane: "builder", files: { "brief.md": example() } });
    expect(draft.out).toBe("d-2");
    expect((await cli(["list"], manager)).out).not.toContain("d-2");
    const drafts = await cli(["list", "--drafts"], manager);
    expect(drafts.out).toContain("d-2");
    expect(drafts.out).toContain("draft");
    expect((await cli(["forward", "d-2"], workers, { lane: "builder" })).code).toBe(1);
    expect((await cli(["forward", "d-2"], manager)).out).toBe("d-2 forwarded");
    const listed = await cli(["list", "--json"], manager);
    const rows = JSON.parse(listed.out) as { id: string; draftedBy: string | null; status: string }[];
    expect(rows.find(r => r.id === "d-2")).toMatchObject({ status: "open", draftedBy: "builder" });
    const another = await cli(["new", "brief.md"], workers, { lane: "builder", files: { "brief.md": example() } });
    expect((await cli(["decline", another.out, "--why", "not this week"], manager)).out).toBe(`${another.out} declined`);
    expect((await cli(["withdraw", "d-1", "--why", "the slot was cancelled"], manager)).out).toBe("d-1 withdrawn");
    const settled = await cli(["new", "brief.md"], manager, { files: { "brief.md": example() } });
    expect((await cli(["settle", settled.out, "--note", "bought the script time"], manager)).out).toBe(`${settled.out} settled`);
  });
});

it("lints, files, restates and shows literal words through the CLI", async () => {
  const source = example() + "\n## Examples\nCopy: Pickup\n```\n  **Use**\tthis  \n```\n";
  const files = { "notice.md": source };
  expect((await cli(["lint", "notice.md"], null, { files })).code).toBe(0);
  const filed = await cli(["new", "notice.md"], manager, { files });
  expect(filed.code).toBe(0);
  const changed = { "notice.md": source.replace("**Use**", "**Keep**") };
  expect((await cli(["restate", filed.out, "notice.md"], manager, { files: changed })).code).toBe(0);
  expect((await cli(["show", filed.out], manager)).out).toContain("Copy: Pickup\n```\n  **Keep**\tthis  \n```");
  const unsafe = { "notice.md": source.replace("**Use**", "sk-ant-" + "z".repeat(30)) };
  expect((await cli(["lint", "notice.md"], null, { files: unsafe })).err).toContain("blocks[0]");
  expect((await cli(["new", "notice.md"], manager, { files: unsafe })).code).toBe(1);
});

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const line = "Picture: sample.jpg | Why \\| now | One dot";
const illustrated = (blocks = line) => example() + "\n## Examples\n" + blocks + "\n";
const type = "application/vnd.morndo.brief+json";
function post(pictures: unknown, markdown = illustrated(), token = manager, path = "", method = path.startsWith("/") ? "PUT" : "POST") {
  return fetch(hub.base + "/api/agent/decisions" + path, {
    method, headers: { authorization: "Bearer " + token, "content-type": type },
    body: JSON.stringify({ brief: { markdown }, pictures }),
  });
}
const files = () => ({ "sample.jpg": png.toString("base64") });
const rows = () => hub.store.db.prepare("SELECT * FROM brief_pictures").all();

it("lint checks each field, count, folder boundary and image header offline", async () => {
  const dir = join(hub.dir, "draft");
  mkdirSync(dir);
  writeFileSync(join(dir, "case.md"), "");
  const lint = (block: string) => cli(["lint", join(dir, "case.md")], null, { files: { [join(dir, "case.md")]: illustrated(block) } });
  writeFileSync(join(hub.dir, "outside"), png);
  symlinkSync("../outside", join(dir, "link"));
  symlinkSync("/dev/null", join(dir, "device"));
  for (const name of ["", ".", "../outside", "link", "device", "missing", "/dev/null"]) {
    expect((await lint(line.replace("sample.jpg", name))).err).toContain("blocks[0]");
  }
  writeFileSync(join(dir, "sample.jpg"), png);
  for (const bad of ["Picture: sample.jpg | | alt", "Picture: sample.jpg | cap |", line + " | more",
    line.replace("Why", "a".repeat(121)), line.replace("One", "a".repeat(301)), Array(5).fill(line).join("\n")]) {
    expect((await lint(bad)).code).toBe(1);
  }
  expect((await lint("Today: Sample\n" + line + "\nAfter:\n```\nDone\n```")).code).toBe(0);
  const wide = Buffer.from(png), large = Buffer.from(png);
  wide.writeUInt32BE(8193, 16);
  large.writeUInt32BE(5000, 16);
  large.writeUInt32BE(3400, 20);
  for (const bad of [Buffer.from("GIF89a"), png.subarray(0, -1), Buffer.from(png.toString("latin1").replace("IDAT", "acTL"), "latin1"), wide, large, Buffer.alloc(4194305)]) {
    writeFileSync(join(dir, "sample.jpg"), bad);
    expect((await lint(line)).err).toContain("blocks[0]");
    expect((await post({ "sample.jpg": bad.toString("base64") })).status).toBe(422);
  }
});

it("keeps the plain request and explains 415 without a fallback", async () => {
  const sent: RequestInit[] = [];
  writeFileSync(join(hub.dir, "sample.jpg"), png);
  writeFileSync(join(hub.dir, "case"), "");
  const errors: string[] = [];
  for (const raw of [example(), illustrated()]) {
    await run(["new", join(hub.dir, "case")], { MORNDO_HUB: hub.base, MORNDO_AGENT_TOKEN: manager }, {
      fetch: async (_, init) => { sent.push(init!); return new Response("", { status: 415 }); },
      lane: async () => null, now: () => NOW, read: async () => raw, out: () => {}, err: e => errors.push(e),
    });
  }
  expect(sent.map(s => s.body)).toEqual([example(), JSON.stringify({ brief: { markdown: illustrated() }, pictures: files() })]);
  expect(errors.at(-1)).toBe("This hub cannot take pictures yet. Update it, or file the decision without them.");
});

it("checks authorization, size and exact canonical attachments before filing", async () => {
  const huge = { x: "a".repeat(12 * 1024 * 1024) };
  expect((await post(huge, example(), "unknown")).status).toBe(401);
  expect((await post(huge)).status).toBe(413);
  for (const bad of [{}, { ...files(), other: "AA==" }, { other: files()["sample.jpg"] }, { "sample.jpg": files()["sample.jpg"] + "!" }]) {
    expect((await post(bad)).status).toBe(422);
  }
  expect((await post(files(), illustrated(), manager, "?dry=1")).status).toBe(200);
  expect(rows()).toHaveLength(0);
  const chunk = Buffer.alloc(3 * 1024 * 1024);
  chunk.writeUInt32BE(chunk.length - 12);
  chunk.write("tEXt", 4);
  const bulky = Buffer.concat([png.subarray(0, 33), chunk, png.subarray(33)]);
  writeFileSync(join(hub.dir, "sample.jpg"), bulky);
  const three = illustrated([line, line, line].join("\n"));
  expect((await post({ "sample.jpg": bulky.toString("base64") }, three)).status).toBe(422);
  const path = join(hub.dir, "case");
  writeFileSync(path, three);
  expect((await cli(["lint", path], null, { files: { [path]: three } })).err).toContain("8 MiB");
  hub.store.db.exec("CREATE TRIGGER stop_picture BEFORE INSERT ON brief_pictures BEGIN SELECT RAISE(ABORT, 'stop'); END");
  expect((await post(files())).status).toBe(500);
  expect(hub.store.currentBriefs()).toHaveLength(0);
  expect(rows()).toHaveLength(0);
});

function draftWithPicture(source = illustrated(), lane = "violet", id?: string) {
  const path = join(hub.dir, "case");
  writeFileSync(path, source);
  writeFileSync(join(hub.dir, "sample.jpg"), png);
  return cli(id ? ["restate", id, path] : ["new", path], workers, { lane, files: { [path]: source } });
}

it("drops replaced draft bytes at once and closes both paths through forward", async () => {
  for (const ref of ["", "ref: ny-410\n"]) {
    const source = illustrated().replace("project: support\n", "project: support\n" + ref);
    const draft = await draftWithPicture(source);
    expect(draft.code).toBe(0);
    expect((await draftWithPicture(source, "violet", draft.out)).code).toBe(0);
    expect(rows()).toHaveLength(1);
    expect((await cli(["forward", draft.out], manager)).code).toBe(0);
    const id = ref ? "ny-410" : draft.out;
    expect((await cli(["withdraw", id, "--why", "Done"], manager)).code).toBe(0);
    expect(hub.store.pruneBriefPictures(NOW)).toBe(1);
    expect(rows()).toHaveLength(0);
  }
});

it("expires abandoned and legacy stranded pictures while keeping the draft", async () => {
  const draft = await draftWithPicture();
  expect(draft.code).toBe(0);
  expect(hub.store.pruneBriefPictures(NOW - 1)).toBe(0);
  expect(hub.store.pruneBriefPictures(NOW)).toBe(1);
  expect((await cli(["show", draft.out, "--pictures", hub.dir], manager)).err).toContain("picture no longer stored");
  const show = await cli(["show", draft.out], manager);
  expect(show.out).toContain("picture no longer stored");
  expect(show.out).toContain("One dot");
  expect((await draftWithPicture()).code).toBe(0);
  hub.store.db.exec("UPDATE brief_pictures SET brief_id='former'");
  expect(hub.store.pruneBriefPictures(NOW + 31 * 86400000)).toBe(1);
});

it("limits illustrated drafts by lane and counts stored lengths across versions", async () => {
  for (let i = 0; i < 5; i++) expect((await draftWithPicture()).code).toBe(0);
  expect((await draftWithPicture()).err).toContain("five");
  expect((await draftWithPicture(illustrated(), "lilac")).code).toBe(0);
  expect((await draftWithPicture(example())).code).toBe(0);
  expect((await draftWithPicture(illustrated(), "violet", "d-1")).code).toBe(0);
  const lengths = hub.store.db.prepare("SELECT size, length(bytes) AS length FROM brief_pictures").all() as { size: number; length: number }[];
  expect(lengths.every(row => row.size === row.length && row.size === hub.store.seals.sealedSize(png.length))).toBe(true);
  hub.store.db.exec("UPDATE brief_pictures SET size = 536870912 WHERE brief_id='d-1'");
  expect((await post(files(), illustrated(), manager, "?dry=1")).status).toBe(422);
  expect((await post(files())).status).toBe(422);
  expect((await post({}, example())).status).toBe(201);
  expect(rows()).toHaveLength(6);
  expect((await draftWithPicture(example(), "violet", "d-1")).code).toBe(0);
  expect((await draftWithPicture()).code).toBe(0);
});

it("refuses a turned JPEG before removing EXIF, on the command and on the hub", async () => {
  const path = join(hub.dir, "case");
  writeFileSync(path, illustrated());
  for (const endian of ["49492a00080000000100120103000100000006000000", "4d4d002a000000080001011200030000000100060000"]) {
    const jpeg = Buffer.from("ffd8ffe10022457869660000" + endian + "00000000ffc0000b080001000101011100ffda0008010100003f0001ffd9", "hex");
    writeFileSync(join(hub.dir, "sample.jpg"), jpeg);
    const why = "blocks[0]: this photo is stored turned; save it upright and file it again";
    expect((await cli(["lint", path], null, { files: { [path]: illustrated() } })).err).toContain(why);
    const result = await post({ "sample.jpg": jpeg.toString("base64") });
    expect(result.status).toBe(422);
    expect(await result.text()).toContain(why);
    const upright = Buffer.from(jpeg);
    if (endian.startsWith("49")) upright.writeUInt16LE(1, 30);
    else upright.writeUInt16BE(1, 30);
    expect((await post({ "sample.jpg": upright.toString("base64") })).status).toBe(201);
  }
});

it("leaves date-only deadlines to the hub on both new and restate", async () => {
  hub.store.saveSetting("time_zone", "America/Los_Angeles");
  const source = illustrated().replace("due: 2026-10-14", "due: 2026-10-01");
  const path = join(hub.dir, "case");
  writeFileSync(path, source);
  writeFileSync(join(hub.dir, "sample.jpg"), png);
  const log: string[] = [];
  for (const args of [["new", path], ["restate", "d-1", path]]) {
    const code = await run(args, { MORNDO_HUB: hub.base, MORNDO_AGENT_TOKEN: manager }, {
      fetch: async (url, init) => { log.push(init!.method!); return fetch(url, init); },
      lane: async () => null, now: () => Date.UTC(2026, 9, 2, 1), read: async () => source, out: () => {}, err: () => {},
    });
    expect(code).toBe(0);
  }
  expect(log).toEqual(["POST", "PUT"]);
});

it("keeps sealed bytes through forward, refuses incomplete replacement, prunes versions after 30 days", async () => {
  writeFileSync(join(hub.dir, "sample.jpg"), png);
  writeFileSync(join(hub.dir, "case"), "");
  for (const ref of ["", "ref: ny-410\n"]) {
    const source = illustrated("Today:\n" + line + "\nAfter:\n" + line).replace("project: support\n", "project: support\n" + ref);
    const path = join(hub.dir, "case");
    const draft = await cli(["new", path], workers, { lane: "violet", files: { [path]: source } });
    expect(draft.code, draft.err).toBe(0);
    expect((await cli(["forward", draft.out], manager)).code).toBe(0);
    const id = ref ? "ny-410" : draft.out;
    const folder = join(hub.dir, id);
    mkdirSync(folder);
    const show = await cli(["show", id, "--pictures", folder], manager);
    expect(show.out).toContain("Picture: picture-1.png | Why \\| now | One dot");
    expect(readFileSync(join(folder, "picture-1.png"))).toEqual(png);
    expect(statSync(join(folder, "picture-1.png")).mode & 0o777).toBe(0o600);
    expect((await cli(["show", id, "--pictures", folder], manager)).code).toBe(1);
    expect(JSON.stringify(hub.store.brief(id))).not.toContain("sample.jpg");
    expect((await post({}, source, manager, "/" + id, "PUT")).status).toBe(422);
    expect(hub.store.brief(id)?.version).toBe(1);
    expect((await post(files(), source, manager, "/" + id, "PUT")).status).toBe(201);
    expect((await cli(["withdraw", id, "--why", "Done"], manager)).code).toBe(0);
    expect(hub.store.pruneBriefPictures(NOW - 86400000)).toBe(0);
    expect(hub.store.pruneBriefPictures(hub.store.brief(id)!.filedAt)).toBe(4);
  }
});

it("removes JPEG location and binds bytes to the picture row", async () => {
  const jpeg = Buffer.from("ffd8ffe1000947505320686572ffc0000b080001000101011100ffda0008010100003f0001ffd9", "hex");
  const response = await post({ "sample.jpg": jpeg.toString("base64") }, illustrated(line + "\n" + line));
  expect(response.status).toBe(201);
  const { id } = await response.json() as { id: string };
  const read = () => fetch(hub.base + "/api/agent/decisions/" + id + "/pictures/1", { headers: { authorization: "Bearer " + manager } });
  const other = await fetch(hub.base + "/api/agent/decisions/" + id + "/pictures/1", {
    headers: { authorization: "Bearer " + workers, "x-morndo-lane": "fern" },
  });
  expect(other.status).toBe(404);
  const clean = await read();
  expect(clean.status).toBe(200);
  expect(clean.headers.get("content-type")).toBe("image/jpeg");
  expect(Buffer.from(await clean.arrayBuffer()).toString("latin1")).not.toContain("GPS");
  hub.store.db.exec("UPDATE brief_pictures SET bytes = (SELECT bytes FROM brief_pictures WHERE position=2) WHERE position=1");
  expect((await read()).status).toBe(404);
});

const ownerTask = () => `---
kind: task
topic: Sample cover pickup
due: 2026-10-02T18:00:00Z
minutes: 3
---
# Call the print shop

## Why only you
The shop needs to hear from the person who placed the order.

## Steps
1. Call the shop.
2. Read the pickup note.

## If you do nothing
The shop gives the slot away.

## Examples
Copy: Pickup note
\`\`\`
Please hold the sample cover.
\`\`\`
`;

it("prints a task template and forwards a worker task with its default done word", async () => {
  expect((await cli(["template", "--task"], null)).out).toContain("## Why only you");
  const source = ownerTask();
  expect(await cli(["new", "task.md", "--dry"], manager, { files: { "task.md": source } }))
    .toMatchObject({ code: 0, out: "Would file" });
  expect(hub.store.currentBriefs()).toEqual([]);
  const draft = await cli(["new", "task.md"], workers, { lane: "builder", files: { "task.md": source } });
  expect(draft).toMatchObject({ code: 0, out: "d-1" });
  expect((await cli(["list"], manager)).out).not.toContain("d-1");
  expect((await cli(["forward", "d-1"], manager)).code).toBe(0);
  const shown = await cli(["show", "d-1"], manager);
  const printed = source.trimEnd().replace("18:00:00Z", "18:00:00.000Z").replace("minutes: 3\n---\n", "minutes: 3\ndone: Done\n---\n\n");
  expect(shown).toEqual({ code: 0, err: "", out: [
    "d-1  v1  open  drafted by builder",
    "Sample cover pickup",
    "Call the print shop",
    "",
    printed,
    "",
    "Answer: no answer yet",
  ].join("\n") });
  const lint = await cli(["lint", "task.md"], null, { files: { "task.md": ownerTask().replace("Call the shop.", "Send the password.") } });
  expect(lint.code).toBe(0);
  expect(lint.err).toContain("secret request");
});

it.each([
  ["kind: task", "kind: other", /task.*decision/],
  ["topic: Sample cover pickup\n", "", /topic/],
  ["due: 2026-10-02T18:00:00Z\n", "", /due/],
  ["minutes: 3", "minutes: 0", /minutes/],
  ["minutes: 3", "minutes: 241", /minutes/],
  ["minutes: 3", "minutes: 3\ndone: ", /done/],
  ["minutes: 3", "minutes: 3\ndone: A word that is much too long", /done/],
  ["minutes: 3", "minutes: 3\nrecommend: a", /recommend/],
  ["# Call the print shop", "", /headline/],
  ["# Call the print shop", "# Call the print shop\n\n## Options compared\nChoose one.", /Options compared/],
  ["# Call the print shop", "# Call the print shop\n\n## Options\nChoose one.", /Options/],
  ["## Why only you", "## Notes", /Notes/],
  ["The shop needs to hear from the person who placed the order.", "", /why/i],
  ["The shop needs to hear from the person who placed the order.", "a".repeat(1201), /why/i],
  ["## Steps", "## Instructions", /Steps/],
  ["1. Call the shop.\n2. Read the pickup note.", "", /Steps/i],
  ["1. Call the shop.", "- Call the shop.", /numbered/],
  ["2. Read the pickup note.", Array.from({ length: 10 }, (_, n) => `${n + 2}. Check the sample.`).join("\n"), /steps/i],
  ["## If you do nothing", "## Fallback", /If you do nothing/],
  ["The shop gives the slot away.", "", /if you do nothing/i],
  ["The shop gives the slot away.", "a".repeat(301), /if you do nothing/i],
  [ownerTask().split("## Examples")[1]!, "\n", /Examples/],
])("refuses malformed task content at %j", async (from, to, message) => {
  const result = await cli(["lint", "task.md"], null, { files: { "task.md": ownerTask().replace(from, to) } });
  expect(result.code).toBe(1);
  expect(result.err).toMatch(message);
});

it("warns when the owner has less time than the task needs", async () => {
  const due = new Date(NOW + 60_000).toISOString();
  const lint = await cli(["lint", "task.md"], null, {
    files: { "task.md": ownerTask().replace("2026-10-02T18:00:00Z", due) },
  });
  expect(lint).toMatchObject({ code: 0, err: expect.stringMatching(/warning .*minutes/i) });
});

it("leaves decision filing bytes unchanged and shows an older hub's task refusal", async () => {
  const err: string[] = [];
  let body: RequestInit["body"];
  const io: Io = {
    fetch: async (_url, init) => {
      body = init?.body;
      return body === example() ? Response.json({ id: "d-1" }) : Response.json({
        problems: [{ level: "error", code: "unknown_section", where: "kind", text: "the template has no section by that name; check its spelling" }],
      }, { status: 422 });
    },
    lane: async () => null, read: async path => path === "task.md" ? ownerTask() : example(),
    now: () => NOW, out: () => {}, err: line => err.push(line),
  };
  const env = { MORNDO_HUB: hub.base, MORNDO_AGENT_TOKEN: manager };
  expect(await run(["new", "decision.md"], env, io)).toBe(0);
  expect(body).toBe(example());
  expect(await run(["new", "task.md"], env, io)).toBe(1);
  expect(body).toBe(ownerTask());
  expect(err).toEqual(["This hub does not support owner tasks yet. Update it before filing."]);
});

it("files task prose with honorifics in both sections", async () => {
  const prose = "Mr. Hale cancels the order. The slot goes to Ms. Reed.";
  const markdown = ownerTask().replace("The shop needs to hear from the person who placed the order.", prose)
    .replace("The shop gives the slot away.", prose);
  expect(await cli(["new", "task.md"], manager, { files: { "task.md": markdown } })).toMatchObject({ code: 0 });
});

it("restates the JSON brief from show and refuses conflicting done words", async () => {
  const filed = await cli(["new", "task.md"], manager, { files: { "task.md": ownerTask().replace("minutes: 3", "minutes: 3\ndone: I called") } });
  expect(filed.code, filed.err).toBe(0);
  const shown = await cli(["show", filed.out, "--json"], manager);
  const shownTask = JSON.parse(shown.out);
  const draft = shownTask.brief;
  expect(draft.doneLabel).toBe("I called");
  draft.steps[1] = "Read the revised pickup note.";
  const restated = await cli(["restate", filed.out, "task.json", "--json"], manager, { files: { "task.json": JSON.stringify(shownTask) } });
  expect(restated).toMatchObject({ code: 0, out: "d-1  v2" });
  expect((await cli(["show", filed.out], manager)).out).toContain("2. Read the revised pickup note.");
  draft.done = "Called again";
  const conflict = await cli(["lint", "task.json", "--json"], null, { files: { "task.json": JSON.stringify(draft) } });
  expect(conflict.code).toBe(1);
  expect(conflict.err).toMatch(/done.*doneLabel|doneLabel.*done/);
});

it("refuses stored picture descriptors in task JSON as in decision JSON", async () => {
  const doc = await post(files());
  expect(doc.status).toBe(201);
  const task = await post(files(), ownerTask() + "\n" + line + "\n");
  expect(task.status).toBe(201);
  for (const id of ["d-1", "d-2"]) {
    const shown = JSON.parse((await cli(["show", id, "--json"], manager)).out);
    const restated = await cli(["restate", id, "shown.json", "--json"], manager, { files: { "shown.json": JSON.stringify(shown.brief) } });
    expect(restated).toMatchObject({ code: 1, err: expect.stringContaining("give only a file, caption and alt") });
  }
});

it("warns about omitted Numbers on dry run and still files", async () => {
  const source = example().replace(/## Numbers\n[\s\S]*?(?=## Options compared)/, "");
  const files = { "brief.md": source };
  const warning = "warning ask_no_numbers (numbers): the ask has a number in bold; use Numbers to say who checked it and where";
  expect(await cli(["new", "brief.md", "--dry"], manager, { files })).toEqual({ code: 0, out: "Would file", err: warning });
  expect(hub.store.currentBriefs()).toEqual([]);
  expect(await cli(["new", "brief.md"], manager, { files })).toEqual({ code: 0, out: "d-1", err: warning });
});

it("shows the example's Numbers table as display markdown", async () => {
  const filed = await cli(["new", "-"], manager);
  expect(filed.code, filed.err).toBe(0);
  const shown = await cli(["show", filed.out], manager);
  expect(shown.code, shown.err).toBe(0);
  expect(shown.out).toContain("## Numbers\n| Number | Value | Checked by | Where |");
  expect(shown.out).not.toMatch(/^---$/m);
});
