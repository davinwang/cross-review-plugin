# Contributing

Thanks for helping improve Cross-Review.

## Before you start

- For bugs and feature ideas, use the issue templates. Security issues belong in the private channel described in [SECURITY.md](./SECURITY.md).
- For larger changes, open an issue first so the approach can be discussed before code is written.
- Keep pull requests focused. A change that modifies the review protocol, the public configuration, or the reviewer tool policy should update the docs and tests.

## Development

Cross-Review is plain JavaScript with no runtime dependencies and no build step. Node.js 24+ is required.

```sh
npm run check   # syntax-check source and test files
npm test        # unit tests
```

The unit tests cover the pure logic in `lib/cross-review.js` and the repository's DSH bundle manifest. The integration harness under `test/integration/` boots a disposable DSH profile with scripted fake models; see [README.md](./README.md#development) for how to run it against an installed DSH runtime.

## Making a change

1. Fork the repository and create a branch from `main`.
2. Add or update tests for behavior changes.
3. Update `README.md` and `README.zh-CN.md` when user-visible behavior, commands, or configuration change. Add a note under `Unreleased` in [CHANGELOG.md](./CHANGELOG.md) when the change is user-visible.
4. Run `npm run check` and `npm test`, then open a pull request using the template.

## Review the constraints

- Do not import `@deepseek-ai/*` packages from `index.js` or `lib/`. Plugins installed into a DSH profile cannot resolve the host installation's packages; use the services exposed through `ctx`.
- Reviewer children must stay read-only: `read`, `glob`, `grep`, and `structured_output` only. Do not add a file-writing, shell, or delegation tool to the reviewer allowlist.
- Fail safe. A review plugin error must never fail the main agent's turn.
- Keep the review protocol deterministic. Convergence is decided by code in `lib/cross-review.js`, not by parsing free-form model prose.

## Style

- ES modules with single quotes, no semicolons, and two-space indentation.
- Put pure, testable logic in `lib/cross-review.js` and keep host integration in `index.js`.
- Use concise commit messages in the imperative mood.

## License

By contributing, you agree that your contributions are licensed under the [Mozilla Public License 2.0](./LICENSE) (MPL-2.0).
