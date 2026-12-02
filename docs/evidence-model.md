# Evidence model

Zippo keeps the intended release, observations, and verdict separate.

## Target

The target is the configured remote branch's observed commit. `expectedCommit` can pin a full commit hash; if the remote branch has moved, that becomes a mismatch to review rather than an automatic target update. Configure a release branch if your release intentionally lags ongoing development on another branch.

## Observations

| Source | What it establishes | What it does not establish |
| --- | --- | --- |
| Local Git | Checkout identity, local status and registered worktree observations | Running application identity or completion of a deployment |
| Remote branch observed online | The ref returned by the remote during this check | That local cached refs were fetched, or that production uses this ref |
| Cached tracking ref | Locally available historical remote information | Current remote state |
| Live release endpoint | What the application reports about its build | A signed attestation, functional correctness or complete artifact equivalence |
| Saved manifest | The contents of a local evidence file | The current state of a running deployment |
| Receipt | The report recorded at a specific observation time | Current alignment or cryptographic authenticity |

## Verdicts

- **Aligned:** the configured sources agree, with no blocking policy or unknown-evidence findings.
- **Drift:** at least one observed mismatch or blocking policy violation exists. Other unknown findings remain visible.
- **Unknown:** no blocking mismatch was found, but required evidence is missing, cached, unavailable or saved rather than live.

Warnings about preserved data remain visible without automatically invalidating a correctly deployed release. A feature worktree can legitimately be ahead, behind or different. An ancestry comparison is a Git relationship; squash merges and cherry-picks mean it is not proof that work was lost or never shipped.

Online observation reads the remote ref without fetching its objects. If that commit is not already available locally, ancestry cannot be established and remains unknown. The tool does not fetch behind the scenes to turn an unknown into a green result. Remote access is noninteractive, so missing authentication or an untrusted SSH host also remains unknown.

## Preservation policy

The main configured root is the release checkout. Additional registered worktrees must resolve beneath `worktreeRoot`, whose default is `.zippo/worktrees` inside that project. Real paths are used to catch symlink escapes. Missing or uninspectable worktrees remain visible as unresolved evidence.

Tracked changes, untracked files and ignored entries are counted. Ignored build output, local notes, credentials or caches may still be valuable. Nothing is removed. The counts describe what Git reports and are not a recursive backup inventory or a claim that every ignored entry is one individual file.

Overlapping configured project roots are rejected as ambiguous policy. This first version does not recursively discover arbitrary nested repositories or provide a full submodule policy engine. Configure independent canonical release roots; treat intentional submodules within the parent's workflow.

## Receipts and privacy

Receipts are append-only JSONL records serialized with a local SQLite coordination lock. They retain the report's original observation timestamps and include a UUID and content digest. The digest can identify accidental changes, but anyone who can rewrite the file can recompute it. Use your existing trusted artifact store or signing process when stronger guarantees are needed.

Default redaction removes local paths, endpoint URLs, private branch names and diagnostic detail. It retains project IDs, full hashes, counts, statuses and timestamps. `--details` opts into a more revealing local report. A caller-provided `--request-id` is recorded as supplied, so use an identifier suitable for the receipt's intended audience.

`receipts --json` produces a redacted display even when the original receipt contains a detailed report, and omits the stored request reference. Its `storedSha256` identifies the original stored record, whose digest was checked before redaction; it is not a hash of the displayed JSON. `receipts --json --details` explicitly returns the original stored data, including any request reference and private details.

## Time and race conditions

Local, remote and runtime observations are collected during a check, not in an atomic cross-system transaction. Any source may change immediately afterwards. A version response from a load balancer may describe only one replica; checking one endpoint does not prove all instances run the same release. A fresh report is useful release evidence, not an enduring guarantee. Rerun checks after a deployment or repair, and retain both results when investigating a change.
