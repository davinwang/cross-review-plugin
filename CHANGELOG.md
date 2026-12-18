# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- Reviewer timeouts and turn cancellation now dispose published reviewer activations instead of relying on a pre-publication abort signal, so a hung reviewer cannot keep the main turn open.
- Verdicts returned through the text JSON fallback are validated against the reviewer schema; partial or malformed JSON can no longer become an approval.

### Added

- Unit coverage for verdict schema validation and activation abort/disposal, plus `hang` and `malformed` integration-harness scenarios.

## [0.1.0] - 2026-12-18

### Added

- Cross-Review agent mode for DeepSeek Harness, with a Host plugin and a `cross-review` agent preset.
- Independent read-only reviewer subagents that examine the final answer of the main agent, in parallel, using configured auxiliary models.
- Structured review protocol: verdicts, per-finding ids and severities, and follow-up responses (`resolved`, `withdrawn`, `modified`, `unresolved`).
- Code-decided convergence, multi-round cross-examination, and an explicit summary of unresolved disagreements at the round limit.
- `/cross-review` command for status, model discovery, reviewer routes, round limits, and enabling/disabling review.
- Reviewer isolation through per-agent tool restrictions, a read-only guard, and a reviewer persona.
- Graceful handling of reviewer failures, timeouts, partial availability, and turn cancellation.
- End-to-end integration harness with scripted fake models against an installed DSH runtime.
- Initial public repository under the Mozilla Public License 2.0.
