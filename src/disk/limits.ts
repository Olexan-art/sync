// 0.6.4: limits a folder's owner sets for every replica of it (PLAN.md 9.4), signed with the genesis owner's replica
// key so a replica that joins takes them from the invitation without trusting the device that passed it on. They
// apply on disk: a file larger than maxFileBytes is neither recorded by a writer nor fetched or written by a receiver
// (the records stay as they are: the engine and the format do not change). Older replicas do not know them - an app
// that relies on a limit lets only replicas from 0.6.4 on into the folder.
import { createPublicKey, sign as edSign, verify as edVerify, type KeyObject } from "node:crypto";
import { fromHex } from "../enc.js";

export interface FolderLimits {
  /** The largest file synced (bytes); larger ones stay where they are, on the disk they were made on. */
  maxFileBytes?: number;
}
export interface SignedLimits extends FolderLimits {
  /** The genesis owner's ed25519 signature (hex) over the folder id and the limits. */
  sig: string;
}

const SPKI = Buffer.from("302a300506032b6570032100", "hex");

function message(folderId: Uint8Array, l: FolderLimits): Buffer {
  return Buffer.concat([Buffer.from("hromada-sync/1 limits\0"), Buffer.from(folderId), Buffer.from(JSON.stringify({ maxFileBytes: l.maxFileBytes ?? 0 }))]);
}

/** Checks the shape of limits as given by an app or received (a whole number of bytes, 1 or more). */
export function cleanLimits(l: unknown): FolderLimits {
  if (typeof l !== "object" || l === null) throw new RangeError("limits: an object");
  const m = (l as { maxFileBytes?: unknown }).maxFileBytes;
  if (m === undefined) return {};
  if (!Number.isSafeInteger(m) || (m as number) < 1) throw new RangeError("maxFileBytes: a whole number of bytes, 1 or more");
  return { maxFileBytes: m as number };
}

export function signLimits(folderId: Uint8Array, l: FolderLimits, priv: KeyObject): SignedLimits {
  const c = cleanLimits(l);
  return { ...c, sig: edSign(null, message(folderId, c), priv).toString("hex") };
}

/** True when `s` was signed by `owner` (the genesis owner's principal: its replica id, hex) for this folder. */
export function verifyLimits(folderId: Uint8Array, owner: string, s: unknown): s is SignedLimits {
  try {
    if (typeof s !== "object" || s === null || typeof (s as SignedLimits).sig !== "string" || !/^[0-9a-f]{128}$/.test((s as SignedLimits).sig)) return false;
    if (!/^[0-9a-f]{64}$/.test(owner)) return false;
    const c = cleanLimits(s);
    const key = createPublicKey({ key: Buffer.concat([SPKI, fromHex(owner)]), format: "der", type: "spki" });
    return edVerify(null, message(folderId, c), key, Buffer.from((s as SignedLimits).sig, "hex"));
  } catch {
    return false;
  }
}
