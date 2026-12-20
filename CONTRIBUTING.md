# Contributing

Thanks for helping. A few rules keep the project safe and maintainable.

## Before you start

- Open an issue to discuss anything larger than a small fix.
- Security issues go through [SECURITY.md](SECURITY.md), not public issues.

## Development

```bash
npm install
npm run typecheck
npm test
```

- TypeScript, strict mode. No `any` in adapter or policy code.
- Every adapter change needs a test; provider behaviour is pinned with contract tests.
- Never log message bodies, attachment contents, tokens or passwords.
- New dependencies must be OSI-licensed and compatible with AGPL-3.0; CI rejects others.

## Commits and sign-off

Use clear commit messages. Every commit must be signed off under the [Developer Certificate of Origin](https://developercertificate.org/):

```bash
git commit -s -m "adapter(gmail): handle threads with missing In-Reply-To"
```

## License

By contributing you agree your contributions are licensed under AGPL-3.0, the license of this project.
