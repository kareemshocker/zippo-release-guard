# Security and data handling

Run Zippo against repositories and configuration files you trust. Configuration names local directories and optional network endpoints. Online Git access uses the installed Git client. Zippo disables credential helpers, interactive prompts, filesystem-monitor hooks and configured Git hooks during inspection. SSH uses noninteractive mode and requires an already trusted host; an existing SSH agent can provide authentication. These controls do not make a configured repository an untrusted-code sandbox.

The default check is read-only and offline. `--online` reads a remote branch and the configured HTTP build identities. It does not fetch into the repository or execute a deployment plan. `--html`, `--record` and `manifest --output` explicitly write files. Use output locations controlled by the current user.

Default reports omit local paths, endpoint URLs, branch names and diagnostic messages that could contain private data. Project identifiers, full commit hashes, counts and timestamps remain. Detailed reports and caller-supplied request references can contain sensitive information; review them before sharing.

Reading with `receipts --json` redacts reports and omits stored request references by default. Adding `--details` exposes the original stored data. The displayed `storedSha256` identifies the original record that was verified before redaction, not the redacted display; keep that distinction when exporting or independently checking receipts.

Release manifests are application-reported metadata, not signed attestations. A matching manifest does not establish application correctness or independent verification of every artifact byte. Receipts have integrity digests but are not tamper-resistant against someone with write access.

Use local, trusted storage for receipts. Do not share the coordination database between independent machines or replace it while a writer is active. Symlink-resistant checks are intended for normal project-boundary mistakes; Zippo is not hardened against hostile users racing filesystem changes.

## Reporting a vulnerability

Do not post credentials, private repository URLs, personal records, or detailed production logs in a public issue. If the published repository offers GitHub's **Report a vulnerability** facility, use that private channel. If that facility is unavailable, ask the maintainer through an existing private contact channel to arrange a confidential report before sending details. Do not assume a private reporting feature is enabled simply because this file exists.
