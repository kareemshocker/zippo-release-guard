# Contributing

Zippo is a focused release inspector. Changes should improve the accuracy of release evidence, preservation policy, or integration with ordinary Git and application deployments.

## Development

Use Node.js 22.13 or newer and Git. There are no runtime npm packages to install.

```sh
npm test
node examples/demo.mjs --output-dir ./demo-output
node bin/zippo.mjs --help
```

Use temporary repositories, synthetic manifests and loopback HTTP fixtures in tests. Never use a developer's real project, credentials or production endpoint as a test fixture. Tests must clean only the temporary directories they create.

Preserve these behaviors:

- The default check does not mutate Git refs, branches, files or worktrees.
- Missing evidence is unknown rather than clean or aligned.
- Paths use platform-aware realpath containment; do not lowercase paths universally.
- Runtime reports are distinguished from signed attestations and functional tests.
- Human text escapes terminal controls; HTML escapes untrusted content.
- Redacted reports are built from allowed fields and do not leak diagnostic strings.
- An explicit output or recording operation does not imply a merge, deployment or task completion.

Add a regression test for each observable bug fix. Include the Git/Node versions and operating system in reports. When proposing an adapter, document exactly what it observes and what remains unknown. Keep provider-specific authentication and deployment actions outside the generic check unless their boundaries are explicit.

Once this repository is publicly released, use its issue tracker for nonsensitive reports and pull requests for proposed changes. Follow [SECURITY.md](SECURITY.md) for sensitive findings. Contributions are made under the project's MIT license.
