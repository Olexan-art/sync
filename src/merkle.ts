// The Merkle tree of RFC 9162 section 2.1: leaf hash H(0x00 || d), node hash H(0x01 || left || right), split at the
// largest power of two below n; audit paths (2.1.3.1) and their verification (2.1.3.2). SHA-256 throughout.
import { createHash } from "node:crypto";
import { equalBytes } from "./enc.js";

const LEAF = new Uint8Array([0]);
const NODE = new Uint8Array([1]);
const sha = (...parts: Uint8Array[]): Uint8Array => {
  const h = createHash("sha256");
  for (const p of parts) h.update(p);
  return new Uint8Array(h.digest());
};

export const leafHash = (d: Uint8Array): Uint8Array => sha(LEAF, d);
export const nodeHash = (l: Uint8Array, r: Uint8Array): Uint8Array => sha(NODE, l, r);

/** The largest power of two smaller than n (n >= 2). */
const split = (n: number): number => {
  let k = 1;
  while (k * 2 < n) k *= 2;
  return k;
};

/** MTH over leaf hashes (RFC 9162 2.1.1). */
function rootOf(hashes: readonly Uint8Array[]): Uint8Array {
  if (hashes.length === 0) return sha();
  if (hashes.length === 1) return hashes[0]!;
  const k = split(hashes.length);
  return nodeHash(rootOf(hashes.slice(0, k)), rootOf(hashes.slice(k)));
}

/** The root of the tree over `leaves` (the raw entries, hashed here as leaves). */
export function merkleRoot(leaves: readonly Uint8Array[]): Uint8Array {
  return rootOf(leaves.map(leafHash));
}

/** The audit path of leaf `m` (RFC 9162 2.1.3.1), from the leaf upwards. */
export function inclusionPath(leaves: readonly Uint8Array[], m: number): Uint8Array[] {
  if (!Number.isSafeInteger(m) || m < 0 || m >= leaves.length) throw new RangeError("leaf index out of range");
  const path = (hs: readonly Uint8Array[], i: number): Uint8Array[] => {
    if (hs.length === 1) return [];
    const k = split(hs.length);
    return i < k ? [...path(hs.slice(0, k), i), rootOf(hs.slice(k))] : [...path(hs.slice(k), i - k), rootOf(hs.slice(0, k))];
  };
  return path(leaves.map(leafHash), m);
}

/** Every leaf's audit path at once - the same as `inclusionPath(leaves, m)` for each m, in O(n log n) instead of
 * O(n) per leaf (a batch of n records signed at once). */
export function inclusionPaths(leaves: readonly Uint8Array[]): Uint8Array[][] {
  const hs = leaves.map(leafHash);
  const paths: Uint8Array[][] = hs.map(() => []);
  // the root of hs[lo, hi); on the way, each leaf gets its sibling subtree's root at every level, from the leaf upwards
  const build = (lo: number, hi: number): Uint8Array => {
    if (hi - lo === 1) return hs[lo]!;
    const k = split(hi - lo);
    const l = build(lo, lo + k);
    const r = build(lo + k, hi);
    for (let i = lo; i < lo + k; i++) paths[i]!.push(r);
    for (let i = lo + k; i < hi; i++) paths[i]!.push(l);
    return nodeHash(l, r);
  };
  if (hs.length) build(0, hs.length);
  return paths;
}

/** Checks that `leaf` is entry `index` of a tree of `size` entries with root `root` (RFC 9162 2.1.3.2). */
export function verifyInclusion(leaf: Uint8Array, index: number, size: number, path: readonly Uint8Array[], root: Uint8Array): boolean {
  return verifyLeafHash(leafHash(leaf), index, size, path, root);
}

/** verifyInclusion for a leaf known only by its hash (a compacted record's stub). */
export function verifyLeafHash(leafH: Uint8Array, index: number, size: number, path: readonly Uint8Array[], root: Uint8Array): boolean {
  if (leafH.length !== 32 || !Number.isSafeInteger(index) || !Number.isSafeInteger(size) || index < 0 || index >= size) return false;
  let fn = index;
  let sn = size - 1;
  let r = leafH;
  for (const p of path) {
    if (p.length !== 32 || sn === 0) return false;
    if (fn % 2 === 1 || fn === sn) {
      r = nodeHash(p, r);
      if (fn % 2 === 0) {
        while (fn % 2 === 0 && fn !== 0) {
          fn = Math.floor(fn / 2);
          sn = Math.floor(sn / 2);
        }
      }
    } else {
      r = nodeHash(r, p);
    }
    fn = Math.floor(fn / 2);
    sn = Math.floor(sn / 2);
  }
  return sn === 0 && equalBytes(r, root);
}
