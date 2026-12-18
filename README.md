<div align="center">
  <img src="./icon.svg" width="72" height="72" alt="Cross-Review icon" />
  <h1>Cross-Review for DeepSeek Harness</h1>
  <p><strong>Independent read-only reviewer subagents cross-examine the main agent's final answer until findings are resolved or the round limit is reached.</strong></p>
  <p>
    <a href="https://github.com/davinwang/cross-review-plugin/actions/workflows/ci.yml"><img src="https://github.com/davinwang/cross-review-plugin/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI" /></a>
    <a href="https://github.com/davinwang/cross-review-plugin/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MPL--2.0-blue.svg" alt="License: MPL-2.0" /></a>
    <a href="https://github.com/deepseek-ai/deepseek-harness"><img src="https://img.shields.io/badge/DSH-0.3.x-4D6BFE.svg" alt="DeepSeek Harness 0.3.x" /></a>
    <a href="https://nodejs.org"><img src="https://img.shields.io/badge/node-24%2B-339933.svg?logo=nodedotjs&logoColor=white" alt="Node.js 24+" /></a>
    <a href="https://github.com/davinwang/cross-review-plugin/stargazers"><img src="https://img.shields.io/github/stars/davinwang/cross-review-plugin.svg" alt="GitHub stars" /></a>
  </p>
  <p><a href="./README.md">English</a> · <a href="./README.zh-CN.md">简体中文</a></p>
</div>

**Cross-Review** is a [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) plugin that adds a review mode to DSH. In this mode the main agent answers normally, then independent **read-only reviewer subagents** on configured auxiliary models examine the final answer. The main agent responds to each finding — accepting and revising, or rebutting with evidence — and the reviewers re-check that response. The exchange continues until findings are resolved or the round limit is reached.

Unlike asking the same model to “double-check” its answer, reviewers run in separate agent sessions with their own context, typically on different models, and cannot modify files or run shells.

<p align="center">
  <a href="#why-cross-review">Why Cross-Review</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#install">Install</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#commands">Commands</a> ·
  <a href="#configuration">Configuration</a> ·
  <a href="#safety-and-limits">Safety and limits</a> ·
  <a href="#development">Development</a>
</p>

## Why Cross-Review

- **Independent reviewers.** Each reviewer is a separate subagent session with a fresh context and a read-only tool set. The main model is the session's normal model; reviewers use the routes you configure, so they can come from a different provider or model family.
- **Structured findings.** Every finding has an id and a severity (`blocker`, `major`, `minor`). The main agent must accept or rebut each finding, and the reviewers re-check that response instead of issuing one opinion and leaving.
- **Explicit convergence.** The plugin — not the models — decides when the review is done. A reviewer passes only when its decision is `approve` and no open finding in `blockOn` remains. Unresolved disagreements are kept visible rather than smoothed over.
- **Auditable by design.** Reviewer sessions remain in the subagent tree and catalog, and the outcome is reported through `/cross-review` and a post-turn context notice.

## How it works

```mermaid
flowchart TD
    A[User request] --> B[Main agent works and answers]
    B --> C[Independent read-only reviewers]
    C --> D{Open blocking findings?}
    D -->|No| E[Outcome notice]
    D -->|Yes, rounds remain| F[Main agent accepts or rebuts each finding, then revises]
    F --> C
    D -->|Yes, round limit reached| G[Final answer keeps unresolved disagreements explicit]
    G --> E
```

Reviewers run in parallel for each round. Each returns a structured verdict (`approve` or `revise`), findings, and — in follow-up rounds — a per-finding response (`resolved`, `withdrawn`, `modified`, or `unresolved`). The code then decides whether the round converged.

### Review lifecycle

1. The main agent works as usual in the Cross-Review preset. When its turn is about to close (`agent/turn-stopping`), the Host plugin sends the user request, a clipped conversation context, and the final answer to every configured reviewer in parallel.
2. Each reviewer runs in its own fresh session under its configured model with a structured output schema. Reviewers inherit the Cross-Review preset, but before their first task the Host plugin applies a per-agent read-only tool restriction, a monotonic read-only guard, and the reviewer persona.
3. The code evaluates the verdicts: a reviewer passes only when its decision is `approve` and it left no open finding with a severity in `blockOn`. A `revise` decision without a blocking finding is still an objection.
4. If the round has not converged, the main agent is steered with the findings and asked to accept or reject each finding id, revise the complete answer, and end with a **Cross-review response** section. The next `turn-stopping` starts the reviewers' follow-up round.
5. At the limit (`maxRounds` follow-up rounds, default 2), the main agent is asked for a final answer with a **Cross-review summary** that keeps unresolved disagreements explicit. The turn is not reviewed again after that final answer.
6. After the turn is closed and the agent is idle, a context notice with the review outcome is injected for the next user request. It uses the `cross-review` message source (`form: 'notice'`) and does not wake the agent.

`maxRounds` counts follow-up rounds after the initial review: total reviewer evaluation rounds ≤ `1 + maxRounds`. Each round is one call to every reviewer. Reviewing therefore costs extra tokens and time; use `/cross-review off` or lower `maxRounds` when needed.

## Install

Requires **DSH `^0.3.0-rc.2`** (this release is verified against `0.3.0-rc.2`; re-check after upgrading DSH) and **Node.js 24+**.

### From GitHub

```sh
# Web profile
dsh plugin --profile web add github:davinwang/cross-review-plugin

# Desktop profile
dsh plugin --profile desktop add github:davinwang/cross-review-plugin
```

### From a local checkout

```sh
git clone https://github.com/davinwang/cross-review-plugin.git
dsh plugin --profile web add ./cross-review-plugin
```

You can also use **Plugins → Add plugin → Local directory** inside DSH.

The bundle adds a Host plugin row `cross-review` (orchestration and the `/cross-review` command) and the **Cross-Review** mode (`cross-review` agent preset). After installation, start a **new session** and select **Cross-Review** in the mode picker. If the new mode is not listed yet, restart DSH and try again.

## Quick start

1. Start a new session in **Cross-Review** mode. The session's normal model picker selects the main model used for the answer.
2. List the available models and configure at least one reviewer route:

   ```sh
   /cross-review models
   /cross-review set provider-a/model-a, provider-b/model-b
   ```

3. Optionally set the follow-up round limit:

   ```sh
   /cross-review maxrounds 2
   ```

4. Send a request. When the main agent's turn is about to close, the reviewers examine the answer and the review loop runs automatically.

Routes use the form `provider/model[@reasoningEffort]`; the provider is split at the first `/`, so model ids may contain `/`. `/cross-review set` persists the routes to the profile patch through the config editor, and the plugin reloads with the new row. When `reviewers` is empty and `autoSelect` is on, the plugin first uses the Host's default subagent model (Plugins → Subagent), then falls back to a catalog model whose model id differs from the main model.

Reviewers are most valuable when they are independent of the main model. Avoid picking the same model id as the main model; `/cross-review` warns when a configured reviewer uses the same provider and model as the main model.

## Commands

| Command | What it does |
| --- | --- |
| `/cross-review` | Show status and the effective configuration (also `/cross-review status`). |
| `/cross-review models` | List available `provider/model` routes. |
| `/cross-review set <routes>` | Persist comma-separated reviewer routes, e.g. `/cross-review set provider-a/model-a, provider-b/model-b@high`. |
| `/cross-review clear` | Clear explicit reviewer routes and return to automatic selection. |
| `/cross-review maxrounds <0..5>` | Set the number of follow-up rounds after the initial review. |
| `/cross-review on` / `off` | Enable or disable automatic review. |

## Configuration

The Host row is inserted by this bundle and can be overridden in the profile patch by id, or edited through `/cross-review`:

```yaml
- id: cross-review
  config:
    enabled: true
    reviewers: []            # [{ provider, model, reasoningEffort? }]
    maxRounds: 2             # follow-up rounds after the initial review (0..5)
    maxReviewers: 4          # 1..8; extra configured routes are ignored
    maxIssues: 5             # findings per reviewer per round (1..10)
    blockOn: [blocker, major]
    includeContext: true
    contextChars: 16000
    answerChars: 24000
    reviewerTimeoutMs: 180000
    autoSelect: true
    presetId: cross-review
    delegationProvider: spawn
```

Malformed values are clamped or ignored; `/cross-review` shows what is effective.

## Safety and limits

### Reviewer isolation

Reviewers cannot modify files or run shells. Each reviewer's per-agent tool restriction leaves only `read`, `glob`, `grep`, and the `structured_output` reporting tool visible, and a read-only guard enforces the same allowlist. Reviewer sessions stay in the subagent tree and catalog, so their findings and read-only inspection are auditable.

Only one mode card is shown. Reviewer children inherit the Cross-Review preset instead of using a separate reviewer preset. DSH's preset registry currently has no “hidden” flag; a dedicated hidden read-only reviewer composition would give stronger composition-level isolation, so a feature request draft is prepared in [docs/FEATURE-REQUEST-preset-hide.md](./docs/FEATURE-REQUEST-preset-hide.md). The plugin can switch back to a hidden reviewer preset once the option exists.

Reviewers receive text only (the user request, clipped prior context, and the final answer). Images and attachments and raw tool outputs are not forwarded; reviewers can inspect the workspace with their read-only tools. Reviewing sends the user request, recent context, and final answer to each configured reviewer provider, so configure reviewer models you are comfortable sending that content to.

### Failure handling

- A reviewer that times out, fails to start, stops with an error, or returns no valid structured verdict is treated as unavailable for that round. Partial availability and all-unavailable are distinguished: an all-failed round never blocks the main answer; a partial failure leaves that reviewer's open blocking findings in the notice as **unverified**.
- A missing follow-up response for a still-open finding counts as `unresolved`.
- Cancelling a turn aborts the reviewer subagents and stops steering. A failure inside the review plugin is logged and never fails the main turn.
- Review failures and skipped reviews are reported in the `/cross-review` status and in the post-turn context notice.

### Known limits

- Only final answers of turns under the Cross-Review preset are reviewed. Ordinary subagents (including the main agent's own) inherit the preset but are not reviewed because only the subagent-tree root is eligible.
- Reviewers cannot run shells, tests, or mutating tools. The main agent remains responsible for runtime verification; the read-only reviewer setup trades execution power for safety.
- The plugin does not verify semantic truth. A reviewer and the main agent can agree on something wrong, and the plugin cannot prove the main agent actually changed the result. The flow, finding lifecycle, and dissent are made visible instead of silently forcing consensus.
- There is no standalone UI card or panel. Visibility comes from the main answer's review sections, reviewer sub-sessions, `/cross-review`, and the context notice.
- The Cross-Review preset mirrors the standard tool set but does not add the standard preset's packaged `dsh-doc` custom skill directory. Host, project, and user skills remain available.
- Because reviewer children inherit the Cross-Review preset and are narrowed per agent, they also inherit its full system prompt and tool catalog before the per-agent restriction. This costs more reviewer-side context than a lean standalone reviewer preset and is the price of showing one mode card until DSH can hide a preset.
- There is no client bundle, build step, or runtime dependency beyond Node built-ins. Do not add `@deepseek-ai/*` imports to `index.js` or `lib`: profile-installed plugins cannot resolve them.

## Development

No dependencies or build step — pure JavaScript on Node.js built-ins.

```sh
npm run check       # syntax-check the source and test files
npm test            # unit tests
```

Pure logic lives in `lib/cross-review.js` and is tested without DSH. `test/manifest.test.mjs` checks the DSH bundle manifest, license, and packaged entry points.

For an end-to-end check against an installed DSH runtime (a disposable profile under `.xr-test/` with scripted fake models):

```sh
# PowerShell
$env:ELECTRON_RUN_AS_NODE='1'
& $env:DSH_NODE_EXECUTABLE test/integration/harness.mjs

# bash
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" test/integration/harness.mjs
```

Scenario switches: `XR_TEST_REVIEWER=accept|never|approve|hang|malformed`, `XR_TEST_MAX_ROUNDS=0..5`, `XR_TEST_REVIEWERS=2`, `XR_TEST_AUTO=1`, `XR_TEST_PERSIST=1`. `hang` tests reviewer timeout/disposal, and `malformed` tests rejection of a schema-invalid text fallback verdict. The harness only touches `.xr-test/` and does not change your DSH profile.

See [CONTRIBUTING.md](./CONTRIBUTING.md) for contribution guidelines and [docs/DESIGN.md](./docs/DESIGN.md) for the design and internals. Related plugins and research are collected in [docs/RELATED-WORK.md](./docs/RELATED-WORK.md).

## License

[Mozilla Public License 2.0](./LICENSE) (MPL-2.0). Commercial use is allowed.
