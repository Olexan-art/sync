# Changelog

## 0.2.0 - 2026-11-29

An engine preview: the format and the engine core, tested in simulation. No disk and no network yet; not on npm.

- **Format 1** ([SPEC.md](SPEC.md)): canonical binary records (`put`, `delete`, `resolve`, `prune`, `acl`, `cutoff`,
  `close`), RFC 9162 Merkle batches signed with ed25519 over a domain string with the mesh and folder ids, inclusion
  proofs, stubs that keep a compacted record provable. Limits on time, list and record sizes.
- **Engine**: the state of a folder as a pure function of the set of records - folder-wide access with owners managed
  by the first owner, revocation by cutoffs with causal closure, contiguity per actor, chained epochs (a new one at
  every start), fork versions for clones, deterministic conflict copies that fit a file system, resolve records,
  snapshots, invariants. `until` is applied by an owner replica on its own clock, never inside the state.
- **Tests**: 45, with golden vectors from Certificate Transparency and RFC 8032, four runnable examples, and a
  simulation fuzz - 5 000 worlds of 3-5 replicas with partial out-of-order delivery, restarts, restores from old
  backups, VM clones and revocations converge with no accepted version lost.
