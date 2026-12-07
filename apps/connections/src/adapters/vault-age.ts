// One age file per secret (design section 5). Ordinary secrets are encrypted to the X25519 identity
// at identityPath. An API key is encrypted only to the hybrid post-quantum identity in the sibling
// file, so a node rolled back to a version that reads the X25519 identity still opens every other
// secret. A file opens with whichever of those identities fits.
// age-encryption 0.3.1 exposes only promises: generateX25519Identity, generateHybridIdentity,
// identityToRecipient, Encrypter.encrypt and Decrypter.decrypt. The readme's example awaits every
// one of them. https://www.npmjs.com/package/age-encryption and https://github.com/FiloSottile/typage#readme
// checked 2026-10-10. There is no synchronous call, so this awaits the library. Each call is
// its own promise: a failure cannot wake or stall the next one, and no worker is left behind.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { Decrypter, Encrypter, generateHybridIdentity, generateX25519Identity, identityToRecipient } from "age-encryption";
import { VALUE_MAX_BYTES } from "@morndo/node-ops";
import { assertPrivate, FileRefused, readPrivate, refuseBareHome, writeNew, writePrivate, writePrivatePair } from "./file-mode.ts";
import { NodeKeys, ONLY_EXISTING_KEYS } from "./node-keys.ts";
import { MARK_SUFFIX, SEALED_SUFFIX, fingerprintOf, refsIn, removeRef, secretPath } from "./secret-ref.ts";
import { SecretMaterial } from "./secret-material.ts";
import type { SealedProblem, SealedStore } from "../application/ports.ts";
import type { Vault } from "./vault.ts";

// Beside `identity`. API keys are sealed only to this one. Nothing else writes either identity file.
export const HYBRID_IDENTITY_FILE = "identity-pq";

// A loose or foreign hybrid file is the original refusal, so the CLI exits 70. Any other hybrid
// failure names the file. An ordinary secret never reaches this: it opens with the X25519 identity.
function hybridFailure(problem: unknown): Error {
  if (problem instanceof FileRefused) return problem;
  if (problem == null) return new Error("age failed");
  const message = problem instanceof Error ? problem.message : "";
  return new Error(message.includes(HYBRID_IDENTITY_FILE) ? message : `${HYBRID_IDENTITY_FILE} could not be read`);
}
const HYBRID_PREFIX = "AGE-SECRET-KEY-PQ-1";
const X25519_PREFIX = "AGE-SECRET-KEY-1";

// The node's path for an API key: the connections vault, and only its hybrid recipient.
export async function sealApiKey(dir: string, ref: string, key: Uint8Array, uid?: number): Promise<void> {
  const vault = new AgeVault(join(dir, "vault"), join(dir, "identity"), new NodeKeys(dir, ONLY_EXISTING_KEYS), uid);
  await vault.sealHybrid(ref, new SecretMaterial(key));
}

// Drops a sealed API key when the store that was meant to record it did not. A ref that was never sealed is already gone.
export function discardApiKey(dir: string, ref: string, uid?: number): void {
  const vault = new AgeVault(join(dir, "vault"), join(dir, "identity"), new NodeKeys(dir, ONLY_EXISTING_KEYS), uid);
  try { vault.remove(ref); } catch { /* the seal was not written */ }
}

export class AgeVault implements Vault, SealedStore {
  readonly #dir: string;
  readonly #identityPath: string;
  readonly #hybridPath: string;
  readonly #uid: number;
  #cached: { secret: string; ino: bigint; mtimeNs: bigint; mode: number; uid: number } | null = null;
  #hybridCached: { secret: string; ino: bigint; mtimeNs: bigint; mode: number; uid: number } | null = null;
  #recipient: string | null = null;
  #recipientFor: string | null = null;
  #hybridRecipient: string | null = null;
  #hybridRecipientFor: string | null = null;
  readonly #keys: NodeKeys;
  // The node keys are the root's, built with its records (round 3, points 2 and 9).
  constructor(dir: string, identityPath: string, keys: NodeKeys, uid?: number) {
    if (!(keys instanceof NodeKeys)) throw new TypeError("AgeVault needs the node keys its root built");
    this.#dir = dir;
    this.#identityPath = identityPath;
    this.#hybridPath = join(dirname(identityPath), HYBRID_IDENTITY_FILE);
    this.#keys = keys;
    this.#uid = uid ?? process.getuid?.() ?? -1;
  }

  async seal(ref: string, material: SecretMaterial): Promise<void> {
    const encrypter = new Encrypter();
    encrypter.addRecipient(await this.#recipientOf());
    const plain = material.bytes();
    const cipher = await encrypter.encrypt(plain);
    writePrivatePair(this.#file(ref), cipher, this.#mark(ref), markOf(plain, cipher), this.#uid);
  }

  // An API key, sealed only to the hybrid identity. The X25519 identity is not created and not written.
  async sealHybrid(ref: string, material: SecretMaterial): Promise<void> {
    const encrypter = new Encrypter();
    encrypter.addRecipient(await this.#hybridRecipientOf());
    const plain = material.bytes();
    const cipher = await encrypter.encrypt(plain);
    writePrivatePair(this.#file(ref), cipher, this.#mark(ref), markOf(plain, cipher), this.#uid);
  }

  async open(ref: string): Promise<SecretMaterial> {
    const plain = await this.#decrypt(readPrivate(this.#file(ref), this.#uid));
    // The library's output is zeroed once copied: the caller zeroes the copy it gets (round 2, point 4).
    try { return new SecretMaterial(new Uint8Array(plain)); } finally { plain.fill(0); }
  }

  has(ref: string): boolean {
    const path = this.#file(ref);
    if (!existsSync(path)) return false;
    assertPrivate(this.#dir, "dir", this.#uid);
    assertPrivate(path, "file", this.#uid);
    return true;
  }

  async fingerprint(ref: string): Promise<string | null> {
    if (!this.has(ref)) return null;
    const cipher = readPrivate(this.#file(ref), this.#uid);
    const bound = boundFingerprint(cipher, this.#mark(ref), this.#uid);
    if (bound) return bound;
    if (existsSync(this.#mark(ref))) return null;
    const plain = (await this.open(ref)).bytes();
    writePrivate(this.#mark(ref), markOf(plain, cipher), this.#uid);
    return fingerprintOf(plain);
  }

  // Every file of the ref, a plaintext one the plaintext vault wrote included, by the rule both vaults share (round 3,
  // points 5 and 6; secret-ref.ts removeRef).
  remove(ref: string): void {
    removeRef(this.#dir, ref, this.#uid);
  }

  // The node's age recipient (age1…), from its identity, made on first use.
  async recipient(): Promise<string> {
    return this.#recipientOf();
  }

  // A Secret's value as the Endpoint sealed it (design §6): the header must hold exactly one recipient stanza, and the file
  // must open with this node's identity. Then the ciphertext is written as received, by temp file and rename, so a crash
  // leaves the old one. The plaintext lives only to compute the keyed fingerprint, and is zeroed after.
  async storeSealed(ref: string, sealed: Uint8Array): Promise<{ ok: true; fingerprint: string } | { ok: false; problem: SealedProblem }> {
    const stanzas = recipientStanzas(sealed);
    if (stanzas === null) return { ok: false, problem: "not_age" };
    if (stanzas !== 1) return { ok: false, problem: "stanzas" };
    let plain: Uint8Array;
    try { plain = await this.#decrypt(sealed); } catch { return { ok: false, problem: "foreign" }; }
    try {
      // The index couldn't hold every form of a larger value, so it is refused before anything is written (review 2).
      if (plain.length > VALUE_MAX_BYTES) return { ok: false, problem: "too_large" };
      const fingerprint = this.#keys.fingerprint(plain);
      writePrivate(this.#file(ref), sealed, this.#uid);
      return { ok: true, fingerprint };
    } finally {
      plain.fill(0);
    }
  }

  // The refs of the files in the vault directory that start with `prefix`, for the startup sweep.
  refs(prefix: string, writtenBefore: number): readonly string[] {
    if (!existsSync(this.#dir)) return [];
    assertPrivate(this.#dir, "dir", this.#uid);
    return refsIn(readdirSync(this.#dir), prefix, SEALED_SUFFIX).filter(ref => writtenAt(this.#file(ref)) < writtenBefore);
  }

  async keyedFingerprint(ref: string): Promise<string | null> {
    if (!this.has(ref)) return null;
    const plain = (await this.open(ref)).bytes();
    try { return this.#keys.fingerprint(plain); } finally { plain.fill(0); }
  }

  async #decrypt(bytes: Uint8Array): Promise<Uint8Array> {
    const opened = await this.#openIdentities();
    if (opened.identities.length === 0) throw hybridFailure(opened.hybridProblem);
    try {
      const decrypter = new Decrypter();
      for (const identity of opened.identities) decrypter.addIdentity(identity);
      return await decrypter.decrypt(bytes, "uint8array");
    } catch (error) {
      // An ordinary secret is sealed to the X25519 identity, so a hybrid file that will not load is irrelevant
      // until a ciphertext needs it. A loose or foreign hybrid file is the original refusal, so the CLI exits 70.
      if (opened.hybridProblem) throw hybridFailure(opened.hybridProblem);
      throw error;
    }
  }

  // The identities that already exist. When neither file is there, the X25519 identity is made, which is what
  // opening or sealing an ordinary secret has always done. The hybrid identity is made only by sealHybrid.
  // A hybrid file that is loose or not an identity is skipped: an ordinary secret still opens with the X25519
  // identity. The problem is reported, naming identity-pq, only when the ciphertext does not open.
  async #openIdentities(): Promise<{ identities: string[]; hybridProblem: unknown }> {
    const identities: string[] = [];
    if (existsSync(this.#identityPath)) identities.push(await this.#identity());
    let hybridProblem: unknown = null;
    if (existsSync(this.#hybridPath)) {
      try {
        identities.push(await this.#hybridIdentity());
      } catch (error) {
        hybridProblem = error;
      }
    }
    if (identities.length === 0 && hybridProblem === null) identities.push(await this.#identity());
    return { identities, hybridProblem };
  }

  async #hybridRecipientOf(): Promise<string> {
    const identity = await this.#hybridIdentity();
    if (this.#hybridRecipientFor !== identity || !this.#hybridRecipient) {
      this.#hybridRecipient = await identityToRecipient(identity);
      this.#hybridRecipientFor = identity;
    }
    return this.#hybridRecipient;
  }

  async #hybridIdentity(): Promise<string> {
    return this.#readIdentity(this.#hybridPath, HYBRID_PREFIX, () => generateHybridIdentity(), "hybrid");
  }

  async #recipientOf(): Promise<string> {
    const identity = await this.#identity();
    if (this.#recipientFor !== identity || !this.#recipient) {
      this.#recipient = await identityToRecipient(identity);
      this.#recipientFor = identity;
    }
    return this.#recipient;
  }

  async #identity(): Promise<string> {
    return this.#readIdentity(this.#identityPath, X25519_PREFIX, () => generateX25519Identity(), "x25519");
  }

  // `which` keeps the two caches apart: a hybrid identity does not start with the X25519 prefix, so it can never
  // be read as the other file, and a rolled-back node still opens every secret sealed to the X25519 one.
  async #readIdentity(path: string, prefix: string, generate: () => Promise<string>, which: "x25519" | "hybrid"): Promise<string> {
    refuseBareHome(path);
    if (!existsSync(path)) {
      const created = await generate();
      if (!created.startsWith(prefix)) throw new Error("age failed");
      const text = created.endsWith("\n") ? created : `${created}\n`;
      writeNew(path, new TextEncoder().encode(text), this.#uid);
    }
    assertPrivate(dirname(path), "dir", this.#uid);
    assertPrivate(path, "file", this.#uid);
    const st = statSync(path, { bigint: true });
    const mode = Number(st.mode & 0o777n);
    const owner = Number(st.uid);
    const cached = which === "hybrid" ? this.#hybridCached : this.#cached;
    if (cached && cached.ino === st.ino && cached.mtimeNs === st.mtimeNs && cached.mode === mode && cached.uid === owner) {
      return cached.secret;
    }
    const text = new TextDecoder().decode(readPrivate(path, this.#uid)).trim();
    if (!text.startsWith(prefix)) throw new Error("age failed");
    const next = { secret: text, ino: st.ino, mtimeNs: st.mtimeNs, mode, uid: owner };
    if (which === "hybrid") this.#hybridCached = next;
    else this.#cached = next;
    return text;
  }

  #file(ref: string): string {
    return secretPath(this.#dir, ref, SEALED_SUFFIX);
  }

  #mark(ref: string): string {
    return secretPath(this.#dir, ref, MARK_SUFFIX);
  }
}

// The recipient stanzas in an age file's header, or null when it isn't a binary age v1 file. The header is the version
// line, then stanzas that each start with "-> ", then the "--- " MAC line; a stanza's body lines are base64, so none starts
// with "-" (C2SP age.md, https://github.com/C2SP/C2SP/blob/main/age.md, read 2026-10-12). Exactly one is Morndo's rule,
// not age's: each copy is then readable by one node only (design §6).
const VERSION_LINE = new TextEncoder().encode("age-encryption.org/v1\n");
// A grease stanza is no recipient: rage adds one to every header without scrypt, typed "<1 to 8 printable characters>-grease"
// (grease_the_joint in age-core/src/format.rs, https://github.com/str4d/rage/blob/b5b68c4f4f7ea5c368bc060f6fe0237549c3a13f/age-core/src/format.rs#L122-L158, main of 2026-07-14), and identities "MUST ignore unrecognized
// stanzas" (C2SP age.md, above); both read 2026-10-12 (review 10; round 2, point 14). The spec defines no grease form, so
// the type is all there is to go by. Any other second stanza counts, a type this code doesn't know included.
const GREASE = /^[!-~]{1,8}-grease$/;
export function recipientStanzas(file: Uint8Array): number | null {
  if (file.length < VERSION_LINE.length || !VERSION_LINE.every((b, i) => file[i] === b)) return null;
  const text = new TextDecoder("latin1");
  let count = 0;
  for (let at = VERSION_LINE.length; at < file.length;) {
    const end = file.indexOf(0x0a, at);
    if (end < 0) return null;
    const line = text.decode(file.subarray(at, end));
    if (line.startsWith("--- ")) return count;
    if (line.startsWith("-> ") && !GREASE.test(line.slice(3).split(" ")[0] ?? "")) count++;
    at = end + 1;
  }
  return null;
}

// A file's last write, or +Infinity when it is gone already: a file being replaced or removed is not the sweep's.
function writtenAt(path: string): number {
  try { return statSync(path).mtimeMs; } catch { return Number.POSITIVE_INFINITY; }
}

function markOf(plain: Uint8Array, cipher: Uint8Array): Uint8Array {
  const digest = createHash("sha256").update(cipher).digest("hex");
  return new TextEncoder().encode(`${fingerprintOf(plain)} ${digest}\n`);
}

function boundFingerprint(cipher: Uint8Array, mark: string, uid: number): string | null {
  if (!existsSync(mark)) return null;
  const text = new TextDecoder().decode(readPrivate(mark, uid)).trim();
  const [fingerprint, digest] = text.split(" ");
  if (!fingerprint || !/^[0-9a-f]{12}$/.test(fingerprint) || !digest) return null;
  const actual = createHash("sha256").update(cipher).digest("hex");
  return digest === actual ? fingerprint : null;
}
