import { createHash } from "node:crypto";
import type { TokenStreams } from "../lang/index.js";

/**
 * Structural fingerprints per function (spec section 7), the shared half. A language module (`lang/`) walks the
 * code of a symbol and supplies the token streams (`exact`, `shape`, `selfRefs`); this file is the only producer
 * of the five hash values:
 * - `exactHash`: sha256 of the exact stream;
 * - `renamedHash`: the exact stream with the symbol's own name as `$0`, so two functions of the same shape that differ only in
 *   their own name match;
 * - `shapeHash`: sha256 of the shape stream;
 * - `minhash`: 64-slot MinHash over 5-shingles of the shape stream;
 * - `nearMinhash`: the same over the `$0` stream (the near tier's literal-aware gate).
 */

const EMPTY_SLOT = 0xffffffff;
export const MINHASH_PERMUTATIONS = 64;
const SHINGLE_SIZE = 5;
const FNV_PRIME = 0x01000193;
const FNV_BASIS = 0x811c9dc5;

function sha32(tokens: string[]): string {
  return createHash("sha256").update(tokens.join("\n")).digest("hex").slice(0, 32);
}

function fmix32(h: number): number {
  let x = h >>> 0;
  x ^= x >>> 16;
  x = Math.imul(x, 0x85ebca6b) >>> 0;
  x ^= x >>> 13;
  x = Math.imul(x, 0xc2b2ae35) >>> 0;
  x ^= x >>> 16;
  return x >>> 0;
}

/** Per-permutation FNV-1a offset bases; seeds are 1…64 and fixed. */
const BASES: number[] = Array.from(
  { length: MINHASH_PERMUTATIONS },
  (_, i) => (FNV_BASIS ^ Math.imul(i + 1, 0x9e3779b1)) >>> 0,
);

/** The near tier's literal-aware stream: the exact stream with the symbol's own name as `$0` (a renamed copy matches). */
function nearTokens(s: TokenStreams): string[] {
  if (s.selfRefs.length === 0) return s.exact;
  const out = s.exact.slice();
  for (const i of s.selfRefs) out[i] = "$0";
  return out;
}

const te = new TextEncoder();
const TOKEN_BYTES_LIMIT = 8192;
const tokenBytesCache = new Map<string, Uint8Array>();

function encodeToken(tok: string): Uint8Array {
  let b = tokenBytesCache.get(tok);
  if (b !== undefined) return b;
  b = te.encode(tok);
  if (tokenBytesCache.size < TOKEN_BYTES_LIMIT) tokenBytesCache.set(tok, b);
  return b;
}

function computeMinhash(shape: string[]): Uint32Array {
  const sig = new Uint32Array(MINHASH_PERMUTATIONS).fill(EMPTY_SLOT);
  const n = shape.length;
  if (n === 0) return sig;
  // Pre-encode each token once into a flat byte buffer separated by 0x1f (matching `slice().join("\u001f")`).
  const enc = new Array<Uint8Array>(n);
  let total = n;
  for (let i = 0; i < n; i++) {
    const b = encodeToken(shape[i] as string);
    enc[i] = b;
    total += b.length;
  }
  const flat = new Uint8Array(total);
  const offs = new Int32Array(n + 1);
  let pos = 0;
  for (let i = 0; i < n; i++) {
    offs[i] = pos;
    const b = enc[i] as Uint8Array;
    flat.set(b, pos);
    pos += b.length;
    flat[pos++] = 0x1f;
  }
  offs[n] = pos;
  const count = Math.max(1, n - SHINGLE_SIZE + 1);
  const width = Math.min(SHINGLE_SIZE, n);
  // Deduplicate identical shingles (min over a set ignores duplicates) and run 16 FNV-1a lanes per pass.
  const seen = new Set<string>();
  for (let s = 0; s < count; s++) {
    let k = shape[s] as string;
    for (let t = 1; t < width; t++) k += `\u001f${shape[s + t] as string}`;
    if (seen.has(k)) continue;
    seen.add(k);
    const start = offs[s] as number;
    const end = (offs[s + width] as number) - 1;
    for (let i = 0; i < MINHASH_PERMUTATIONS; i += 16) {
      let h0 = BASES[i] as number;
      let h1 = BASES[i + 1] as number;
      let h2 = BASES[i + 2] as number;
      let h3 = BASES[i + 3] as number;
      let h4 = BASES[i + 4] as number;
      let h5 = BASES[i + 5] as number;
      let h6 = BASES[i + 6] as number;
      let h7 = BASES[i + 7] as number;
      let h8 = BASES[i + 8] as number;
      let h9 = BASES[i + 9] as number;
      let ha = BASES[i + 10] as number;
      let hb = BASES[i + 11] as number;
      let hc = BASES[i + 12] as number;
      let hd = BASES[i + 13] as number;
      let he = BASES[i + 14] as number;
      let hf = BASES[i + 15] as number;
      for (let j = start; j < end; j++) {
        const b = flat[j] as number;
        h0 = Math.imul(h0 ^ b, FNV_PRIME);
        h1 = Math.imul(h1 ^ b, FNV_PRIME);
        h2 = Math.imul(h2 ^ b, FNV_PRIME);
        h3 = Math.imul(h3 ^ b, FNV_PRIME);
        h4 = Math.imul(h4 ^ b, FNV_PRIME);
        h5 = Math.imul(h5 ^ b, FNV_PRIME);
        h6 = Math.imul(h6 ^ b, FNV_PRIME);
        h7 = Math.imul(h7 ^ b, FNV_PRIME);
        h8 = Math.imul(h8 ^ b, FNV_PRIME);
        h9 = Math.imul(h9 ^ b, FNV_PRIME);
        ha = Math.imul(ha ^ b, FNV_PRIME);
        hb = Math.imul(hb ^ b, FNV_PRIME);
        hc = Math.imul(hc ^ b, FNV_PRIME);
        hd = Math.imul(hd ^ b, FNV_PRIME);
        he = Math.imul(he ^ b, FNV_PRIME);
        hf = Math.imul(hf ^ b, FNV_PRIME);
      }
      let m = fmix32(h0);
      if (m < (sig[i] as number)) sig[i] = m;
      m = fmix32(h1);
      if (m < (sig[i + 1] as number)) sig[i + 1] = m;
      m = fmix32(h2);
      if (m < (sig[i + 2] as number)) sig[i + 2] = m;
      m = fmix32(h3);
      if (m < (sig[i + 3] as number)) sig[i + 3] = m;
      m = fmix32(h4);
      if (m < (sig[i + 4] as number)) sig[i + 4] = m;
      m = fmix32(h5);
      if (m < (sig[i + 5] as number)) sig[i + 5] = m;
      m = fmix32(h6);
      if (m < (sig[i + 6] as number)) sig[i + 6] = m;
      m = fmix32(h7);
      if (m < (sig[i + 7] as number)) sig[i + 7] = m;
      m = fmix32(h8);
      if (m < (sig[i + 8] as number)) sig[i + 8] = m;
      m = fmix32(h9);
      if (m < (sig[i + 9] as number)) sig[i + 9] = m;
      m = fmix32(ha);
      if (m < (sig[i + 10] as number)) sig[i + 10] = m;
      m = fmix32(hb);
      if (m < (sig[i + 11] as number)) sig[i + 11] = m;
      m = fmix32(hc);
      if (m < (sig[i + 12] as number)) sig[i + 12] = m;
      m = fmix32(hd);
      if (m < (sig[i + 13] as number)) sig[i + 13] = m;
      m = fmix32(he);
      if (m < (sig[i + 14] as number)) sig[i + 14] = m;
      m = fmix32(hf);
      if (m < (sig[i + 15] as number)) sig[i + 15] = m;
    }
  }
  return sig;
}

export interface SymbolHashes {
  exactHash: string;
  renamedHash: string;
  shapeHash: string;
  minhash: Uint32Array;
  nearMinhash: Uint32Array;
}

/** The five hash values of a symbol's token streams. */
export function hashStreams(streams: TokenStreams): SymbolHashes {
  const exactHash = sha32(streams.exact);
  const near = nearTokens(streams);
  const renamedHash = streams.selfRefs.length === 0 ? exactHash : sha32(near);
  return {
    exactHash,
    renamedHash,
    shapeHash: sha32(streams.shape),
    minhash: computeMinhash(streams.shape),
    nearMinhash: computeMinhash(near),
  };
}

/** Fraction of equal MinHash slots: an estimate of the Jaccard similarity of the shingle sets. */
export function minhashJaccard(a: Uint32Array, b: Uint32Array): number {
  if (a.length !== b.length) throw new RangeError(`minhash length mismatch: ${a.length} vs ${b.length}`);
  if (a.length === 0) return 0;
  let eq = 0;
  for (let i = 0; i < a.length; i++) if (a[i] === b[i]) eq++;
  return eq / a.length;
}
