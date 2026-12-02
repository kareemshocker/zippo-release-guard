# Zippo Release Guard

**Know which release is actually running—and which local work still needs preserving.**

Zippo compares an intended Git commit with the selected local checkout, a freshly observed remote branch, and build identities reported by running websites and services. It also checks registered worktree locations against a project-owned directory and inventories tracked, untracked and ignored work.

The result is **aligned**, **drift**, or **unknown**, with the evidence and next steps behind that verdict. Missing runtime metadata or an offline remote observation stays unknown.

This is the standalone **0.1.0 CLI**, distributed under the [MIT license](LICENSE). It has no runtime npm dependencies or AI-service requirement. It is not the existing Zippo desktop application, and it does not claim that desktop integration is complete.

## Try a real, isolated demonstration

You need Git and Node.js 22.13 or newer. From this source directory:

```sh
node examples/demo.mjs --output-dir ./demo-output
```

Open `demo-output/zippo-demo.html`. The demo creates temporary local Git repositories and loopback HTTP endpoints, then checks an intentionally inconsistent release: local, remote and website match, the server reports an older commit, and a worktree outside the allowed directory contains work to preserve. All data is synthetic. The fixture repositories and servers are removed after the check; the HTML and JSON reports remain.

No npm registry release is assumed by these instructions. Run the CLI directly from the downloaded or cloned source:

```sh
git clone https://github.com/kareemshocker/zippo-release-guard.git
cd zippo-release-guard
node bin/zippo.mjs --help
npm test
```

## Configure your project

Copy [examples/zippo.example.json](examples/zippo.example.json) to a location outside the checkout you are checking, or commit it as part of your project. Paths are resolved relative to the configuration file; `worktreeRoot` is relative to the project root.

```json
{
  "schemaVersion": 1,
  "projects": [
    {
      "id": "my-app",
      "root": "./my-app",
      "remote": "origin",
      "branch": "main",
      "worktreeRoot": ".zippo/worktrees",
      "surfaces": [
        {"name": "Website", "role": "web", "url": "https://app.example.com/release.json"},
        {"name": "API", "role": "server", "url": "https://api.example.com/release.json"}
      ]
    }
  ]
}
```

The remote and branch are explicit: use the names your project actually has. `root` must be the canonical checkout root, not a child directory that happens to inherit a parent's Git repository. Each runtime surface needs its own evidence source. One or more surfaces are supported; a static site need not invent a separate server.

## Check without changing Git state

```sh
node bin/zippo.mjs check --config zippo.json
node bin/zippo.mjs check --config zippo.json --online
node bin/zippo.mjs check --config zippo.json --online --json
node bin/zippo.mjs check --config zippo.json --online --html release-report.html
```

The default check is offline. It inspects local state and labels cached remote information as such. `--online` additionally reads the configured remote branch and HTTP build identities. It does not fetch, pull, merge, switch branches, move worktrees, or clean files.

Remote checks are noninteractive. Credential helpers and prompts are disabled; private SSH remotes can use an existing SSH agent and a previously trusted host. An unauthenticated HTTPS remote, an unknown SSH host, or otherwise inaccessible remote leaves the observation unknown. Because the check never fetches, a newly observed remote commit can also leave ancestry unknown when its Git object is unavailable locally.

Reports hide local paths, endpoint URLs and branch names by default. `--details` includes diagnostic details for your own investigation. Project identifiers, commit hashes and counts remain in the default report; review them before sharing. HTML is self-contained and has no external assets or tracking.

| Exit code | Meaning |
| --- | --- |
| `0` | All configured release observations align, with no blocking policy violation or unknown evidence. |
| `2` | A release mismatch or blocking policy violation was found. |
| `3` | The evidence is incomplete; alignment could not be established. |
| `1` | Invalid input or a command-level failure. |

If both a mismatch and missing evidence exist, the result is `drift` and code `2`; the unknown findings remain visible. Warnings about preserved data do not by themselves imply a release mismatch.

The selected root is the checkout you expect to represent the release. Feature worktrees can legitimately contain different commits and unfinished work. Zippo reports those separately; it does not demand that every feature branch equal the release.

## Put build identity in the deployed artifact

A source checkout on a server does not establish the version of an already running process. Generate a manifest during the build and ship it with that artifact:

```sh
node bin/zippo.mjs manifest --config zippo.json --project my-app \
  --output ./my-app/dist/release.json --version 1.4.0
```

Keep generated output ignored by Git. Run the command from a clean source checkout; `--allow-dirty` explicitly labels a development build as dirty, which cannot pass an aligned release check. An optional `--artifact` file adds a SHA-256 digest for a specific build file.

Serve the generated file through the running application, then check its URL. The manifest contract and deployment examples are in [Build identity](docs/build-identity.md).

## Retain a release receipt

```sh
node bin/zippo.mjs check --config zippo.json --online \
  --record .zippo/receipts.jsonl --request-id issue-42
node bin/zippo.mjs receipts .zippo/receipts.jsonl
node bin/zippo.mjs receipts .zippo/receipts.jsonl --json
```

Recording is explicit. Each receipt keeps the report's original observations and timestamp, a receipt identifier, and a content digest. `--request-id` links the observation to your existing issue or request tracker; it does not mark that request complete. Receipts use the same default redaction as reports unless `--details` is supplied.

When reading receipts, `--json` redacts the report again and omits the stored request reference by default, including for receipts originally recorded with details. `receipts --json --details` returns the original stored data for private investigation. The default JSON exposes `storedSha256`: the digest of the original record, verified before redaction, rather than a digest of the displayed projection.

The digest detects accidental modification. It is not a signature, a trusted timestamp, or protection against a person who can rewrite the file and recompute the digest. Historical receipts do not prove the current deployment state.

## Why another tool?

[Git worktree](https://git-scm.com/docs/git-worktree) supplies the underlying worktree operations. [Worktrunk](https://worktrunk.dev/list/) already offers detailed worktree, divergence and CI views. [GitButler](https://docs.gitbutler.com/ai-agents/parallel-agents) addresses parallel agent work, and [Argo CD](https://argo-cd.readthedocs.io/en/stable/) reconciles Kubernetes applications with Git.

Zippo's focus is a compact check across a normal checkout, its configured remote branch, and application-reported production build identities, with a project-boundary policy and a portable evidence report. It can be used before a release or cleanup workflow without adopting a new branch manager or deployment controller.

## What a green result does—and does not—mean

An aligned report means the observations collected during this check agree about the intended commit, and the configured checks have no blocking or unknown findings. It does not prove application correctness, full artifact equivalence, availability between observations, or the honesty of a version endpoint. An endpoint behind a load balancer does not independently prove that every replica has that version. Observations happen over time rather than in one atomic transaction.

Containment is checked for registered worktrees and configured project roots. Zippo does not prevent independent shell commands from creating other directories, recursively discover every unregistered checkout, or automatically reconcile production. See [Evidence model](docs/evidence-model.md) and [Security](SECURITY.md) for the exact boundaries.

## Contribute

See [CONTRIBUTING.md](CONTRIBUTING.md), [CHANGELOG.md](CHANGELOG.md), and the tests. Useful contributions include reproducible bug reports, platform testing, build-identity adapters, and improvements to evidence clarity.
