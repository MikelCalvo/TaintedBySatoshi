# Experimental window scanner

`legacy` remains the default. `window-v2` is a storage and configuration identifier, not the application version. This is an isolated experiment, not an in-place migration. Do not copy a live LevelDB or point the pilot at the existing store. The engines share schema number 4, not a compatible set of records.

## What the scanner counts

A transaction with marked inputs passes the smallest input degree plus one to its spendable outputs. It keeps the first input in a tie. A transaction without marked inputs can still create a degree-zero output by paying a seed; this does not mark its other outputs. Seeds include the configured Patoshi heights plus heights 0, 1 and 2. This is a rule for tracing outgoing payments, not proof of identity, control or an unbroken chain of original mining rewards. A wallet is an address, not a person. Absence means not found through the saved height.

The pilot retains spendable outputs even when Core supplies no address. It omits scripts beginning with OP_RETURN or longer than 10,000 bytes, preserving the original output numbers. It otherwise keeps legacy counting conventions, not a replica of Core's UTXO set. `MAX_DEGREE=0` means no scan depth limit.

## Isolation and restart

- Use a separate checkout with its own `backend/data` for the generated seed module. Do not share the production environment file or PM2 entry. Use a distinct port, a private, synchronized mainnet Bitcoin Core endpoint and `txindex=1` for spend verification. The pilot binds IPv4 loopback and disables analytics.
- Set `SYNC_ENGINE=window-v2`, keep `DB_PATH` and `ANALYTICS_DB_PATH` pointing to their protected locations, and specify a new absolute `TBS_V2_PATH` ending in `/window-v2` outside both. Avoid aliases, bind mounts and shared writers. Confirm the intended filesystem is mounted before starting: a path check cannot detect a missing mount or prove two exports are physically distinct.
- The first open creates `TBS-V2` only in an empty directory. Never create it by hand. The pilot checks the seed list and its height coverage, policy (engine, seed addresses and degree cap), index marker, counts, checkpoint height and hash. An incompatible store or noncanonical checkpoint must be investigated, not automatically erased or skipped. There is no automatic reorg rollback. On graceful shutdown the service drains startup and the current sync cycle before closing the database. The process still has a 20-minute shutdown limit.
- Retryable startup failures such as a temporary mount outage, Core warmup (`-28`) or initial download schedule another start after 30 seconds. ClassicLevel can lose the underlying errno on open. A `LEVEL_DATABASE_NOT_OPEN` caused by `LEVEL_IO_ERROR` gets one additional attempt after 30 seconds. Policy, lock and corruption errors do not trigger this startup retry. During scanning, a failed window stays at the previous checkpoint and the loop retries from persisted progress. A sync write requests LevelDB durability, not a guarantee against every filesystem or power failure.
- To discontinue a pilot, stop only its own process. Retain its directory separately. The legacy instance does not consume any pilot output.

## Storage and queries

Core still sends `getblock` verbosity 2. The scanner projects replies in memory in groups of at most four. The window ends at `CHUNK_SIZE`, 16 MiB of projected transaction JSON or 200,000 transactions plus inputs plus outputs, whichever binds first. One whole block is always allowed. These are not limits on wire bytes or process RSS. Lookahead beyond a boundary can be fetched again.

Propagation uses outpoints, never the wallet minimum. The overlay spans the whole window. The address pass reduces candidates to the first lowest-degree payment, looks up only possible existing addresses and updates the hop index. A 32 MiB membership filter is rebuilt from the full address key range on cold scan startup. A positive always requires an exact lookup or cached degree. Filter construction is sequential work and the filter can saturate as the database grows.

One synchronous batch stores live marked `u:` additions and deletions, wallet `a:` records (including the selected output), ordered `h:` markers, the index and seed metadata, input selectors and `scan_progress`. `i:<txid>` stores a winning input number for marked multi-input transactions with retained outputs. These selectors can accumulate even after outputs are spent. No complete paths or spent output records are stored. Measure this index separately on a long run.

Full-address checks validate Bech32 and Bech32m before folding uniformly uppercase text to the lowercase key used by Core. Mixed case is invalid. Base58 keys and wallet list prefixes remain case-sensitive.

For connected, non-seed addresses, `GET /api/check/:address` distinguishes:

- `verified`: the stored output and input choices can be followed through confirmed Core transactions back to the recorded seed. Each edge includes `prevTxHash`, `prevVout`, `vin`, `txHash` and `vout`. A self-payment counts. An addressless intermediate may have a null address.
- `summary`: legacy address pointers with consistent depths and origin, not verified spends.
- `unavailable`: no complete result inside the available evidence or budget. The degree is retained, with an empty path. Optional path reconstruction gets eight seconds after the primary address read. A failed, cancelled or timed-out path cannot erase the degree. A native selector read may finish later; the pilot caps outstanding selector reads at four. Pilot verification is limited to 48 hops and two active checks. The legacy summary limit is 128. Neither limit truncates the scan.

Pilot wallet and address reads return 503 until the first validated checkpoint and index are available, or while the scanner reports an error. A path-only RPC failure can still return a degree without a path. See `durableCheckpoint` and `metrics.pipeline.window` in `/api/sync-status`. The window rate excludes idle time between windows. Health, catch-up readiness and a committed checkpoint are distinct observations.

## Offline comparison

Use Node 24.19.0 with the backend dependencies installed. From the repository root, with `SAMPLE` set to a trusted local gzip fixture:

```sh
node --max-old-space-size=2000 backend/src/scripts/benchSync.js "$SAMPLE"
node --max-old-space-size=2000 backend/src/scripts/benchSync.js "$SAMPLE" --mixed --reverse
```

The input is gzipped NDJSON. Each block contains `height`, `hash`, `prev` and `tx`. A transaction is `[txid, [[previousTxid, vout], ...], [[addressOrNull, btc, unspendable, pubkeyOrNull], ...]]`; coinbases have an empty input list. End each consecutive range with `{"start":7,"checked":7,"count":2}` using its own first height, last height and transaction count. See [the executable fixture](../backend/test/bench-sync.test.js). Use positive starting heights, at most 500 blocks per range, unique transaction IDs, less than 100 MiB compressed and at most 256 MiB decompressed. Temporary databases live under the OS temporary directory, not `DB_PATH`.

The dense case marks all external inputs, the mixed case a deterministic subset. Both preload synthetic address history. The harness forces synchronous writes for both engines, closes, reopens, checks the checkpoint and compacts. It compares common wallet fields, hop markers and live outpoint degree, address and origin, excluding separately counted burns. The digest does not check new output indices or winning inputs; use the path tests for these. This replay is not a full historical scan.

### Native ZFS observation (2026-12-30, revision `5141d3cd`)

The two ranges 286600–286699 and 982190–982199 contained 63,305 distinct transactions. Two input scenarios and both execution orders gave eight matched comparisons. Aggregated across these repeats:

| Measurement | Legacy | Pilot |
| --- | ---: | ---: |
| Wallet keys requested via getMany | 370,348 | 184,908 |
| Input keys requested via getMany | 408,788 | 367,406 |
| Logical key and value bytes | 161,105,256 | 132,546,222 |
| Compacted .ldb file bytes | 98,415,787 | 95,409,187 |
| Transactions/s including close and reopen | 11,917 | 11,161 |
| Transactions/s also charging forced compaction | 8,945 | 8,898 |

These rates divide total transactions by total measured seconds, not the mean of per-run rates. They exclude live RPC, fixture construction, initial seeding and the final digest scan. Neither cache state nor production-scale compaction was reproduced. File lengths do not measure physical ZFS allocation. The historical benchmark predates later startup and validation guards. The final candidate was also replayed locally against the original scanner, not retimed on the NAS.

The reduction in point reads is useful; the small-store test does **not** show a speedup or justify a native rewrite. Before any cutover, compare both engines on native storage with a representative state, real RPC, sustained commits, cold and warm reads, peak memory, index growth, query latency, restart time and temporary space through compaction. Check the same heights and hashes and account for unspendable outputs explicitly. Prefer the simpler scanner if it already sustains the required rate. No benchmark here authorizes a cutover.
