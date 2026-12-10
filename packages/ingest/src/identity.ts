import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";
import { mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { dirname } from "node:path";
import { canonicalize } from "@appport/protocol";

/**
 * Federation identity and signatures (Slice 10).
 *
 * Primitive: Ed25519 (RFC 8032) from node:crypto. Canonical form: RFC 8785 (JCS) via
 * @appport/protocol `canonicalize`. Every signed payload is domain-separated by a fixed prefix,
 * so a signature over one kind of statement can never be replayed as another.
 *
 * A signature proves only that the holder of a network's key signed these bytes. It does not
 * prove that a publisher is who it says, that a resource is real or safe, or that anything may
 * be invoked. No interface in this module returns private key material.
 */

export const SIGNATURE_ALGORITHMS = ["Ed25519"] as const;
export type SignatureAlgorithm = (typeof SIGNATURE_ALGORITHMS)[number];
export const RECORD_DOMAIN = "appport-search-federation/record/v1\n";
export const IDENTITY_DOMAIN = "appport-search-federation/identity/v1\n";
export const ROTATION_DOMAIN = "appport-search-federation/rotation/v1\n";
export const IDENTITY_TYPE = "appport-search-network-identity";
export const PROOF_VERSION = 1;

/**
 * active: signs new records. retired: replaced by a planned rotation; historical signatures stay
 * valid, new ones are refused. lost: the private key is gone (not known to be disclosed);
 * historical signatures stay valid. compromised: disclosed; nothing it signs after `compromisedAt`
 * is accepted, and what it signed before is flagged.
 */
export type KeyStatus = "active" | "retired" | "lost" | "compromised";

export interface IdentityKey {
  kid: string;
  alg: SignatureAlgorithm;
  /** Raw 32-byte Ed25519 public key, base64url. */
  publicKey: string;
  /** sha256:<hex> of the raw public key: what operators compare out of band. */
  fingerprint: string;
  status: KeyStatus;
  activatedAt: string;
  retiredAt?: string;
  lostAt?: string;
  compromisedAt?: string;
  /** Planned rotation: the predecessor's signature over the rotation statement. Absent for the first key, a recovery, or a replacement after compromise. */
  link?: { from: string; at: string; sig: string };
}

export interface IdentityDocument {
  type: typeof IDENTITY_TYPE;
  v: 1;
  networkId: string;
  name: string;
  /** Monotonic: a receiver ignores a document with a lower seq than one it accepted. */
  seq: number;
  issuedAt: string;
  algorithms: SignatureAlgorithm[];
  currentKid: string;
  keys: IdentityKey[];
  proof: { kid: string; alg: SignatureAlgorithm; sig: string };
}

export interface RecordProof {
  v: typeof PROOF_VERSION;
  alg: SignatureAlgorithm;
  kid: string;
  sig: string;
}

export class SignatureError extends Error {
  constructor(
    readonly code: "malformed" | "unsupported-algorithm" | "invalid-signature" | "unsigned" | "not-canonical",
    message: string,
  ) {
    super(message);
    this.name = "SignatureError";
  }
}

const b64u = (b: Buffer | Uint8Array) => Buffer.from(b).toString("base64url");
const sha256hex = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** JSON-clean, then RFC 8785: undefined fields drop out, non-finite numbers are refused. */
export function canonicalBytes(domain: string, value: unknown): Buffer {
  let clean: unknown;
  try {
    clean = JSON.parse(JSON.stringify(value));
    return Buffer.from(domain + canonicalize(clean as never), "utf8");
  } catch (e) {
    throw new SignatureError("not-canonical", `the content has no canonical form: ${(e as Error).message.slice(0, 200)}`);
  }
}

export function fingerprintOf(publicKey: string): string {
  return `sha256:${sha256hex(Buffer.from(publicKey, "base64url"))}`;
}

export function kidOf(publicKey: string): string {
  return `ed25519:${sha256hex(Buffer.from(publicKey, "base64url")).slice(0, 16)}`;
}

/** A new Ed25519 key pair. The private key object never leaves the custody that stores it. */
export function generateSigningKey(): { kid: string; publicKey: string; fingerprint: string; privateKey: KeyObject } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = (publicKey.export({ format: "jwk" }) as { x: string }).x;
  return { kid: kidOf(raw), publicKey: raw, fingerprint: fingerprintOf(raw), privateKey };
}

function publicKeyObject(publicKey: string): KeyObject {
  if (typeof publicKey !== "string" || Buffer.from(publicKey, "base64url").length !== 32) throw new SignatureError("malformed", "an Ed25519 public key is 32 bytes, base64url");
  return createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: publicKey }, format: "jwk" });
}

/** The public half of a private key, for checking custody against the identity document. */
export function publicKeyOf(privateKey: KeyObject): string {
  return (createPublicKey(privateKey).export({ format: "jwk" }) as { x: string }).x;
}

function signWith(privateKey: KeyObject, domain: string, value: unknown): string {
  return b64u(sign(null, canonicalBytes(domain, value), privateKey));
}

function verifyWith(publicKey: string, domain: string, value: unknown, sig: unknown): boolean {
  if (typeof sig !== "string" || Buffer.from(sig, "base64url").length !== 64) return false;
  try {
    return verify(null, canonicalBytes(domain, value), publicKeyObject(publicKey), Buffer.from(sig, "base64url"));
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------ records

/** What a record signature covers: everything except the feed position and the signature itself. */
function recordPayload(record: Record<string, unknown>, header: Omit<RecordProof, "sig">): Record<string, unknown> {
  const { sequence: _s, proof: _p, ...rest } = record;
  return { ...rest, proof: { v: header.v, alg: header.alg, kid: header.kid } };
}

export function signRecord<T extends Record<string, unknown>>(record: T, kid: string, privateKey: KeyObject): T & { proof: RecordProof } {
  const header = { v: PROOF_VERSION as typeof PROOF_VERSION, alg: "Ed25519" as const, kid };
  return { ...record, proof: { ...header, sig: signWith(privateKey, RECORD_DOMAIN, recordPayload(record, header)) } };
}

/** The proof of a received record, checked for shape and algorithm (not yet for the key). */
export function recordProof(record: unknown): RecordProof {
  const p = isObj(record) ? record["proof"] : undefined;
  if (p === undefined) throw new SignatureError("unsigned", "the record carries no proof");
  if (!isObj(p) || p["v"] !== PROOF_VERSION || typeof p["kid"] !== "string" || p["kid"].length > 100 || typeof p["sig"] !== "string" || p["sig"].length > 200) throw new SignatureError("malformed", "the proof is malformed");
  if (!SIGNATURE_ALGORITHMS.includes(p["alg"] as SignatureAlgorithm)) throw new SignatureError("unsupported-algorithm", `unsupported signature algorithm ${String(p["alg"]).slice(0, 40)}`);
  return p as unknown as RecordProof;
}

export function verifyRecord(record: Record<string, unknown>, publicKey: string): boolean {
  const proof = recordProof(record);
  return verifyWith(publicKey, RECORD_DOMAIN, recordPayload(record, proof), proof.sig);
}

/** Digest of exactly the bytes a record signature covers (recorded as evidence). */
export function signedDigest(record: Record<string, unknown>): string {
  const proof = recordProof(record);
  return `sha256:${sha256hex(canonicalBytes(RECORD_DOMAIN, recordPayload(record, proof)))}`;
}

// ------------------------------------------------------------------ identity document

function rotationStatement(networkId: string, from: string, key: Pick<IdentityKey, "kid" | "publicKey">, at: string) {
  return { type: "appport-search-key-rotation", networkId, from, to: key.kid, publicKey: key.publicKey, at };
}

/** The predecessor's signature that introduces a successor key (planned rotation only). */
export function linkKey(networkId: string, from: { kid: string; privateKey: KeyObject }, to: Pick<IdentityKey, "kid" | "publicKey">, at: string): NonNullable<IdentityKey["link"]> {
  return { from: from.kid, at, sig: signWith(from.privateKey, ROTATION_DOMAIN, rotationStatement(networkId, from.kid, to, at)) };
}

/** Whether `key.link` is a valid signature by `predecessor` over the rotation to `key`. */
export function verifyLink(networkId: string, key: IdentityKey, predecessor: Pick<IdentityKey, "kid" | "publicKey">): boolean {
  if (!key.link || key.link.from !== predecessor.kid) return false;
  return verifyWith(predecessor.publicKey, ROTATION_DOMAIN, rotationStatement(networkId, predecessor.kid, key, key.link.at), key.link.sig);
}

export function signIdentity(doc: Omit<IdentityDocument, "proof">, signer: { kid: string; privateKey: KeyObject }): IdentityDocument {
  const header = { kid: signer.kid, alg: "Ed25519" as const };
  return { ...doc, proof: { ...header, sig: signWith(signer.privateKey, IDENTITY_DOMAIN, { ...doc, proof: header }) } };
}

/**
 * Check an identity document's shape and that it is signed by one of the keys it lists. This
 * proves the document is internally consistent; whether that key is trusted is the receiver's
 * separate decision.
 */
export function checkIdentityDocument(raw: unknown, networkId: string, limits = { maxKeys: 50 }): { ok: true; doc: IdentityDocument; signer: IdentityKey } | { ok: false; reason: string } {
  if (!isObj(raw)) return { ok: false, reason: "the identity document is not an object" };
  const d = raw as Partial<IdentityDocument>;
  if (d.type !== IDENTITY_TYPE || d.v !== 1) return { ok: false, reason: "not an identity document of a supported version" };
  if (d.networkId !== networkId) return { ok: false, reason: `the identity document names network ${String(d.networkId).slice(0, 80)}, not ${networkId}` };
  if (!Number.isSafeInteger(d.seq) || (d.seq as number) < 1) return { ok: false, reason: "seq must be a positive integer" };
  if (!Array.isArray(d.keys) || !d.keys.length || d.keys.length > limits.maxKeys) return { ok: false, reason: "keys must list 1 to 50 keys" };
  for (const k of d.keys) {
    if (!isObj(k) || typeof k.kid !== "string" || typeof k.publicKey !== "string" || !["active", "retired", "lost", "compromised"].includes(k.status as string)) return { ok: false, reason: "a key entry is malformed" };
    if (!SIGNATURE_ALGORITHMS.includes(k.alg)) return { ok: false, reason: `unsupported key algorithm ${String(k.alg).slice(0, 40)}` };
    try {
      publicKeyObject(k.publicKey);
    } catch {
      return { ok: false, reason: "a public key is malformed" };
    }
    // The kid and fingerprint are derived, never asserted.
    if (k.kid !== kidOf(k.publicKey) || k.fingerprint !== fingerprintOf(k.publicKey)) return { ok: false, reason: `key ${k.kid.slice(0, 40)} does not match its public key` };
  }
  if (new Set(d.keys.map((k) => k.kid)).size !== d.keys.length) return { ok: false, reason: "duplicate key ids" };
  const current = d.keys.find((k) => k.kid === d.currentKid);
  if (!current || current.status !== "active") return { ok: false, reason: "currentKid must name an active key in the document" };
  const proof = d.proof;
  if (!isObj(proof) || typeof proof.sig !== "string" || typeof proof.kid !== "string") return { ok: false, reason: "the identity document is unsigned" };
  if (!SIGNATURE_ALGORITHMS.includes(proof.alg)) return { ok: false, reason: `unsupported signature algorithm ${String(proof.alg).slice(0, 40)}` };
  if (proof.kid !== d.currentKid) return { ok: false, reason: "the identity document must be signed by its current key" };
  const { proof: _p, ...body } = d as IdentityDocument;
  if (!verifyWith(current.publicKey, IDENTITY_DOMAIN, { ...body, proof: { kid: proof.kid, alg: proof.alg } }, proof.sig)) return { ok: false, reason: "the identity document's signature is invalid" };
  return { ok: true, doc: d as IdentityDocument, signer: current };
}

// ------------------------------------------------------------------ private key custody

/** Why custody cannot be used. Each maps to one operator action (docs/operations/keys.md). */
export type KeyCustodyProblem = "foreign" | "unreadable" | "insecure" | "corrupt";

export class KeyCustodyError extends Error {
  constructor(readonly problem: KeyCustodyProblem, message: string) {
    super(message);
    this.name = "KeyCustodyError";
  }
}

/**
 * Where private signing keys live. Host-implemented, like AppPort's SecretCustody: never a FeltDB
 * field, never a publication record, never returned by any API. `get` hands the key object to the
 * signer in-process only.
 *
 * Contract (any implementation, file, KMS or HSM, must keep it):
 * - custody belongs to exactly one network. `claim` binds unbound custody and refuses custody
 *   bound to another network (KeyCustodyError "foreign"); every other call may assume a claim;
 * - `get` returns null for a kid it does not hold and throws KeyCustodyError when it cannot tell;
 * - `put` is durable and atomic when it returns; `remove` deletes one kid it holds;
 * - nothing returns or logs private key material.
 */
export interface KeyCustody {
  readonly kind: "memory" | "file";
  /** Where the keys are, for diagnostics (a path, never key material). */
  readonly location: string;
  claim(networkId: string): Promise<void>;
  get(kid: string): Promise<KeyObject | null>;
  put(kid: string, privateKey: KeyObject): Promise<void>;
  /** Remove a key that was never published (a lost first-key race). */
  remove(kid: string): Promise<void>;
  /** Kids held (no key material). */
  list(): Promise<string[]>;
}

/** In-memory custody: keys are lost when the process exits (memory storage, tests). */
export class MemoryKeyCustody implements KeyCustody {
  readonly kind = "memory" as const;
  readonly location = "process memory";
  readonly #keys = new Map<string, KeyObject>();
  #network: string | null = null;
  async claim(networkId: string) {
    if (this.#network && this.#network !== networkId) throw new KeyCustodyError("foreign", `key custody belongs to network ${this.#network}, not ${networkId}`);
    this.#network = networkId;
  }
  async get(kid: string) {
    return this.#keys.get(kid) ?? null;
  }
  async put(kid: string, privateKey: KeyObject) {
    this.#keys.set(kid, privateKey);
  }
  async remove(kid: string) {
    this.#keys.delete(kid);
  }
  async list() {
    return [...this.#keys.keys()];
  }
  /** Test hook: simulate losing a key. */
  forget(kid: string) {
    this.#keys.delete(kid);
  }
}

interface KeyFile {
  note?: string;
  /** The network these keys belong to. Absent in files written before 0.1.0: bound on first claim. */
  networkId?: string;
  keys: Record<string, string>;
}

/**
 * File custody: one JSON file, mode 0600, written atomically (temp file, fsync, rename) under a
 * cross-process lock. Keys are PKCS#8 PEM. The file names the network it belongs to, so a key
 * file from another installation (or a backup restored over a different database) is refused
 * instead of used. A file readable by group or others is refused on read, not only set on write.
 *
 * File permissions do not encrypt anything: anyone who can read the file as this user, or as
 * root, holds the keys. Back it up like the verifier key, and keep backups as private.
 */
export class FileKeyCustody implements KeyCustody {
  readonly kind = "file" as const;
  #chain: Promise<unknown> = Promise.resolve();
  constructor(readonly path: string) {}
  get location() {
    return this.path;
  }

  async #read(): Promise<KeyFile> {
    let text: string;
    try {
      if (process.platform !== "win32") {
        const st = await stat(this.path);
        if (!st.isFile()) throw new KeyCustodyError("unreadable", `federation key file ${this.path} is unreadable (not a regular file); restore the file from backup`);
        if ((st.mode & 0o077) !== 0) throw new KeyCustodyError("insecure", `federation key file ${this.path} is readable by other users (mode ${(st.mode & 0o777).toString(8)}); run \`chmod 600 ${this.path}\` and check who could have read it`);
      }
      text = await readFile(this.path, "utf8");
    } catch (e) {
      if (e instanceof KeyCustodyError) throw e;
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return { keys: {} };
      throw new KeyCustodyError("unreadable", `federation key file ${this.path} is unreadable (${(e as NodeJS.ErrnoException).code ?? "error"}); restore access or the file from backup`);
    }
    let v: unknown;
    try {
      v = JSON.parse(text);
    } catch {
      throw new KeyCustodyError("corrupt", `federation key file ${this.path} is not valid JSON; restore it from backup (do not delete it: peers trust the keys it holds)`);
    }
    if (!isObj(v) || !isObj(v["keys"]) || (v["networkId"] !== undefined && typeof v["networkId"] !== "string")) throw new KeyCustodyError("corrupt", `federation key file ${this.path} has an unexpected shape; restore it from backup`);
    return v as unknown as KeyFile;
  }

  async claim(networkId: string) {
    const f = await this.#read();
    if (f.networkId === networkId) return;
    if (f.networkId) throw new KeyCustodyError("foreign", `federation key file ${this.path} belongs to network ${f.networkId}, but this database is network ${networkId}. Point APPPORT_SEARCH_FEDERATION_KEY_FILE at this network's key file, or restore the database that matches this key file. Nothing was changed.`);
    // Unbound: a new file, or one written before files named their network.
    await this.#write((cur) => {
      if (cur.networkId && cur.networkId !== networkId) throw new KeyCustodyError("foreign", `federation key file ${this.path} was just bound to network ${cur.networkId} by another process`);
      return { ...cur, networkId };
    });
  }

  async get(kid: string) {
    const pem = (await this.#read()).keys[kid];
    if (!pem) return null;
    try {
      return createPrivateKey(pem);
    } catch {
      throw new KeyCustodyError("corrupt", `key ${kid} in ${this.path} is corrupt; restore the file from backup`);
    }
  }

  /** Exclusive across processes (the API and the worker share the data directory). */
  async #locked<T>(fn: () => Promise<T>): Promise<T> {
    const lock = `${this.path}.lock`;
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    for (let i = 0; ; i++) {
      try {
        await (await open(lock, "wx", 0o600)).close();
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw new KeyCustodyError("unreadable", `cannot lock federation key file ${this.path} (${(e as NodeJS.ErrnoException).code ?? "error"})`);
        // A lock left by a crashed process is stale after 30 s.
        const st = await stat(lock).catch(() => null);
        if (st && Date.now() - st.mtimeMs > 30_000) await unlink(lock).catch(() => undefined);
        if (i > 200) throw new KeyCustodyError("unreadable", `federation key file ${this.path} is locked by another process`);
        await delay(25);
      }
    }
    try {
      return await fn();
    } finally {
      await unlink(lock).catch(() => undefined);
    }
  }

  /** Read, change and atomically replace the file, under the lock. */
  async #write(change: (cur: KeyFile) => KeyFile): Promise<void> {
    const run = this.#chain.then(() => this.#locked(async () => {
      const next = change(await this.#read());
      const tmp = `${this.path}.${process.pid}.${Date.now()}.tmp`;
      const fh = await open(tmp, "wx", 0o600);
      try {
        await fh.writeFile(JSON.stringify({ note: "AppPort Search federation signing keys. Private: never share, never commit. Back up with the data directory.", ...(next.networkId ? { networkId: next.networkId } : {}), keys: next.keys }, null, 2));
        await fh.sync();
      } finally {
        await fh.close();
      }
      await rename(tmp, this.path);
    }));
    this.#chain = run.catch(() => undefined);
    await run;
  }

  async put(kid: string, privateKey: KeyObject) {
    const pem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    await this.#write((cur) => ({ ...cur, keys: { ...cur.keys, [kid]: pem } }));
  }

  async remove(kid: string) {
    await this.#write((cur) => {
      const keys = { ...cur.keys };
      delete keys[kid];
      return { ...cur, keys };
    });
  }

  async list() {
    return Object.keys((await this.#read()).keys);
  }
}
