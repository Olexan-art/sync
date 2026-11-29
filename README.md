# @hromada/sync

Peer-to-peer folder sync as a Node.js library, over the [hromada](https://github.com/Olexan-art/hromada) encrypted
mesh: no server, no cloud, no account, no open port. Three folder modes (`both`, `send`, `receive`), conflict copies
that never lose a secured version, a `.hromada-trash`, a watcher, and `explain()` for every decision.

**Status: in development, not published.** Stage 0.1: the signed log format and the engine core (state as a pure function of the record set, conflicts, access, cutoffs, epochs, snapshots) are in; the simulation fuzz of 0.2 is next.

- [PLAN.md](PLAN.md) - what v1 does, the guarantees, the stages.
- [SPEC.md](SPEC.md) - format 1: canonical encoding, records, RFC 9162 Merkle batches, ed25519 signatures.

```sh
npm ci
npm test        # unit tests and golden vectors
npm run typecheck
```

Node.js 22.15+. Apache-2.0.
