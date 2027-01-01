/** Checks on Rekor evidence: Merkle inclusion (RFC 6962), the log's signed timestamp, and artifact signatures. */
import { createHash, createPublicKey, verify } from "node:crypto";

const sha = (...p: Buffer[]) => createHash("sha256").update(Buffer.concat(p)).digest();
const leaf = (b: Buffer) => sha(Buffer.from([0]), b);
const pair = (a: Buffer, b: Buffer) => sha(Buffer.from([1]), a, b);

export function verifyInclusion(bodyB64: string, p: { logIndex: number; treeSize: number; rootHash: string; hashes: string[] }): boolean {
  if (p.logIndex < 0 || p.logIndex >= p.treeSize) return false;
  let fn = BigInt(p.logIndex), sn = BigInt(p.treeSize) - 1n, r = leaf(Buffer.from(bodyB64, "base64"));
  for (const h of p.hashes.map((x) => Buffer.from(x, "hex"))) {
    if (sn === 0n) return false;
    if (fn & 1n || fn === sn) {
      r = pair(h, r);
      while (!(fn & 1n) && fn !== 0n) { fn >>= 1n; sn >>= 1n; }
    } else r = pair(r, h);
    fn >>= 1n; sn >>= 1n;
  }
  return sn === 0n && r.toString("hex") === p.rootHash;
}

/** Rekor signs canonical JSON of these four fields; this is the evidence of when the entry was accepted. */
export function verifySet(e: { body: string; integratedTime: number; logID: string; logIndex: number }, setB64: string, publicKeyPem: string): boolean {
  const canonical = JSON.stringify({ body: e.body, integratedTime: e.integratedTime, logID: e.logID, logIndex: e.logIndex });
  try { return verify("sha256", Buffer.from(canonical), createPublicKey(publicKeyPem), Buffer.from(setB64, "base64")); } catch { return false; }
}

/** Signature of a `hashedrekord` entry over the artifact itself. Null when the entry is another type. */
export function verifyArtifact(bodyB64: string, artifact: Buffer) {
  try {
    const b = JSON.parse(Buffer.from(bodyB64, "base64").toString("utf8"));
    if (b.kind !== "hashedrekord") return null;
    const digestMatches = createHash("sha256").update(artifact).digest("hex") === b.spec.data.hash.value;
    const key = createPublicKey(Buffer.from(b.spec.signature.publicKey.content, "base64").toString("utf8"));
    return { digestMatches, signatureValid: verify("sha256", artifact, key, Buffer.from(b.spec.signature.content, "base64")) };
  } catch { return null; }
}
