# TaintedBySatoshi v1.2.0: wallet explorer and reliable sync

Search the full address index by prefix, filter by hop count and follow the evidence behind each result. The status page separates the block being processed from the last checkpoint saved to disk.

## Before upgrading

**Check the database format, not just the package version.** Some builds after the v1.1.0 tag still report 1.1.0 but already use schema 4.

- **From the v1.1.0 tag or any pre-schema-4 database:** keep the existing database intact. Use a separate checkout and an empty, persistent `DB_PATH` outside the old directory. Start a new scan from genesis. The tagged release stored addresses and scan progress separately; copying its checkpoint would skip the construction of the live output set. There is no in-place conversion.
- **From a working schema 4 default scanner:** keep the existing paths, seed set and hop policy. Leave `SYNC_ENGINE` unset. After a clean shutdown and a verified recovery point, start one writer only. A missing hop index can be rebuilt in the background without replaying the chain. Never open a live LevelDB in a second process.
- **If unsure:** check `config.schemaVersion` in `/api/sync-status` on the running build, the scanner in use and its last successful checkpoint. If you cannot confirm compatibility, keep the old instance and use fresh storage. Do not share the analytics database between running instances.

Use Node.js 24.19.0 or a later Node 24 patch, a private, synchronized Bitcoin Core mainnet node with `txindex=1`, and the committed lockfiles. Review the [configuration](CONFIGURATION.md) and [deployment guide](DEPLOYMENT.md) before switching services. Preserve your previous checkout, configuration and a consistent recovery point. For rollback, stop the new writer and restore the previous application with its matching data, not a database advanced by a different version.

## What changed since v1.1.0

- **Wallet explorer:** filters and sorting apply before pagination. Use the returned cursor with the same query. [Query examples and index behavior](WALLETS.md).
- **Address checks:** connected non-seed results report `pathStatus`. A `summary` follows address records, not individual spends. `verified` requires confirmed transactions and matching output references. `unavailable` preserves the known degree without inventing missing steps. Do not infer the hop count from the length of `connectionPath` or `transactions`. Full uppercase Bech32 and Bech32m addresses resolve to the same keys as lowercase addresses.
- **Historical scan:** live marked outputs, address changes, hop keys and progress are committed together. A failed block does not advance the checkpoint. A tracked address is a starting point for the scan, not proof of ownership. A negative result covers only the scanned history.
- **Recovery:** the backend can retry transient storage and Core startup failures. A completed wallet index on the default scanner remains usable during a Core outage. `/api/health` reports liveness, not catch-up. Check `/api/readiness`, `durableCheckpoint` and `walletIndex.ready` separately.

## Experimental window scanner

The [window scanner](WINDOW_SCANNER.md) is off by default. It needs a separate database, records the winning input for later spend verification and reduces repeated address reads. Verification has a request budget; the default historical scan has no hop limit. Offline comparisons are not a production speed guarantee. No engine switch is required for this release.
