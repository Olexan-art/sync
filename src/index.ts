// @hromada/sync - stage 0.1: the format (SPEC.md) and the engine core. The file system adapter and the transport follow.
export { SyncFormatError, compareBytes, equalBytes, fromHex, hex } from "./enc.js";
export { KINDS, MAX_CHUNK, MAX_ITEMS, MAX_PATH_BYTES, MAX_RECORD_BYTES, MAX_TIME, RIGHTS, checkPath, checkRecord, decodeRecord, encodeRecord, resolutionId, sameVRef, sortRefs, sortVRefs, sortVector, type Chunk, type Copy, type Kind, type Ref, type SyncRecord, type VRef } from "./record.js";
export { inclusionPath, leafHash, merkleRoot, nodeHash, verifyInclusion, verifyLeafHash } from "./merkle.js";
export { ENC, MAX_BATCH, MAX_BATCH_BYTES, decodeHeader, encodeHeader, proveRecord, replicaKey, signBatch, verifyBatch, verifyRecord, verifyStub, type BatchHeader, type RecordProof, type ReplicaKey, type SignedBatch, type Stub } from "./batch.js";
export { bump, compare, merge, actorKey, refKey, type Order } from "./vector.js";
export { computePolicy, computeState, compareHeads, contentKey, COPY_NAME_BYTES, copyPath, exactKey, viewDigest, type Conflict, type Content, type Entry, type Folder, type Head, type Held, type Policy, type State } from "./state.js";
export { MAX_AHEAD, Replica, SyncError, type NewContent, type ReplicaEvent, type ReplicaOptions, type Snapshot, type Stored } from "./replica.js";
export { checkInvariants } from "./invariants.js";
export { CHUNKING, SyncFolder, normalizePath, type ApplyPlan, type FolderMode, type DiskEntry, type FolderOptions, type SyncReport } from "./disk/folder.js";
export { cleanLimits, verifyLimits, type FolderLimits, type SignedLimits } from "./disk/limits.js";
export { nodeFs, type DiskFs } from "./disk/fs.js";
export { Ignore } from "./disk/ignore.js";
export { PART_SUFFIX, STATE_DIR, TRASH_DIR, cannotCreate } from "./disk/paths.js";
export { watchFolder, narrow, type WatchOptions, type FolderWatcher } from "./disk/watch.js";
export { SyncLink, accept, linkFolder, onOffer, syncFolder, type LinkOptions, type MeshLike, type Offer, type ShareOptions, type WithPolicy } from "./net/transport.js";
