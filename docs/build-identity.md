# Build identity

## Manifest contract

Each configured endpoint returns a small JSON document:

```json
{
  "schemaVersion": 1,
  "project": "my-app",
  "commit": "0123456789abcdef0123456789abcdef01234567",
  "sourceDirty": false,
  "builtAt": "2026-12-02T10:00:00.000Z",
  "version": "1.4.0"
}
```

The hash and timestamp above are illustrative. Generate real values with `zippo manifest` during your build. Required fields are `schemaVersion`, `project`, a full 40- or 64-character commit hash, `sourceDirty`, and a valid `builtAt` timestamp. `version` is optional. The manifest may also include `artifactSha256`, a 64-character SHA-256 digest of a specific build file.

The `project` must exactly match the configured project ID. An endpoint returning HTML, a partial commit hash, another project's manifest, an oversized response, or an implausibly future build timestamp does not supply usable release evidence.

## Generate after building from clean source

1. Commit or otherwise preserve your source work and use the intended clean release checkout.
2. Build the application normally into a generated, Git-ignored output directory.
3. Run `manifest` before packaging or deploying that output.
4. Serve those manifest bytes from the deployed artifact.

```sh
node /path/to/zippo-release-guard/bin/zippo.mjs manifest \
  --config /path/to/zippo.json --project my-app \
  --output /path/to/my-app/dist/release.json \
  --version 1.4.0 --artifact /path/to/my-app/dist/app.js
```

`--artifact` hashes one regular file; it does not hash an entire directory or attest every file in a container. Do not use the manifest itself as the artifact file. To pin a reviewed file digest, set `expectedArtifactSha256` on the corresponding surface in the configuration. A matching self-reported digest is still a report from the application, not an independent download and verification of that file.

## Serving patterns

For a static site, deploy `release.json` beside the built site and route `/release.json` directly to it. Exclude that path from SPA fallbacks and avoid stale CDN caching.

For a Node, Python or other server, load the generated file from the deployed application directory and return it through a read-only route. Do not reconstruct the commit by running Git on every request: the server's source checkout may differ from the process or artifact currently serving traffic. For a container, copy the file into the image alongside the built application and serve that copy.

For separate web and API deployments, each should serve its own manifest. Their commits can be compared against the same configured release target when they come from one repository. If they have separate repositories and release cycles, configure separate projects.

## Observation policy

HTTP requests use a timeout, request JSON, ask caches to revalidate, reject redirects, and limit response bodies to 64 KiB. HTTPS is the default. Loopback HTTP is permitted for testing; other HTTP requires an explicit `allowInsecureHttp: true` surface setting.

`maxCacheAgeSeconds` limits the accepted HTTP `Age` header; its default is 60 seconds. A stable release can have an old `builtAt`: build age alone is not evidence that the running application is stale. Cache headers and endpoint metadata remain self-reported and do not establish independent authenticity.

You can instead configure `"file": "./saved-release.json"` for a saved manifest. Paths are relative to the configuration file. The source must be a regular file no larger than 64 KiB. Saved files are useful evidence to inspect, but always leave live alignment unknown. Each surface needs exactly one URL or file, and sources must be distinct within a project.

## CI use

Run the check after deployment with `--online`. Exit code `0` permits a downstream verification gate to proceed; code `2` means drift or a policy violation, and `3` means evidence is incomplete. Record the JSON or HTML report as a CI artifact. Your CI system decides whether to block a release; Zippo does not change branch rules or deploy anything.

Version metadata can disclose project names and commit identities. Publish only fields you intend to expose, and place sensitive internal endpoints behind your own access controls. This initial version has no custom authentication-header adapter; do not put credentials in endpoint URLs.
