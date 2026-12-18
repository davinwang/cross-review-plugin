# Security policy

## Supported versions

| Version | Supported |
| --- | --- |
| 0.1.x | Yes |

## Reporting a vulnerability

Please do not open a public issue for a security problem. Use GitHub's private vulnerability reporting:

<https://github.com/davinwang/cross-review-plugin/security/advisories/new>

Include a description of the issue, its impact, the affected version, and the steps or configuration needed to reproduce it. If a proof of concept is safe to share, include it. Remove API keys, tokens, and private user content from logs and screenshots.

Reports are handled on a best-effort basis. We will acknowledge the report and may ask for clarification while investigating.

## Scope

In scope: the plugin code in `index.js` and `lib/`, and the bundle configuration in `cordis.patch.yml`.

Out of scope: DeepSeek Harness itself, model providers, and the correctness or safety of model output. Report vulnerabilities in the harness to the [DeepSeek Harness repository](https://github.com/deepseek-ai/deepseek-harness).

Reviewers are read-only and cannot write files or run shells, but they receive the user request, recent context, and the final answer, and they can read the workspace. Treat the configured reviewer providers and the workspace contents as part of your trust boundary.
