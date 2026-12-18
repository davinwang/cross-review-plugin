# cross-review-plugin

Cross-Review mode for DeepSeek Harness (DSH): the main Agent answers normally, then independent **read-only reviewer subagents** using configured auxiliary models review the final answer. The main Agent responds point by point (accept and revise, or rebut with evidence) and the reviewers re-check that response. The exchange continues until findings are resolved or the round limit is reached.

- Design: [docs/DESIGN.md](./docs/DESIGN.md)
- Related plugins and research: [docs/RELATED-WORK.md](./docs/RELATED-WORK.md)
- Requires DSH `^0.3.0-rc.2` (bundled for `0.3.0-rc.2`; re-verify after upgrading DSH).

## Install

In DSH: **Plugins → Add plugin → local directory**, then choose this directory and enable **Cross-Review**. Or, from an agent session in Full access:

```
plugin_manager install_bundle target=<absolute path to this directory>
```

The bundle adds:

- a Host plugin row `cross-review` (orchestration, `/cross-review` command),
- the **Cross-Review** mode (`cross-review` agent preset).

After installation, start a **new session** and select **Cross-Review** in the mode picker (the same list as Standard and Creator).

## Configure reviewer models

Reviewers need at least one auxiliary model. Either configure explicit routes (recommended) or let the plugin choose a fallback.

```
/cross-review models
/cross-review set example-provider/[cloud]glm-5.3-flash, deepseek-account/deepseek-flash
/cross-review set example-provider/[cloud]glm-5.3-flash@high
/cross-review maxrounds 2
/cross-review on
/cross-review off
/cross-review clear
/cross-review
```

- Format: `provider/model[@reasoningEffort]`; the provider is split at the first `/`, so model ids may contain `/`.
- `/cross-review set` persists the routes to the profile patch through the config editor. The plugin reloads with the new row.
- When `reviewers` is empty and `autoSelect` is on, the plugin first uses the Host's default subagent model (Plugins → Subagent), then falls back to a catalog model whose model id differs from the main model.
- Avoid picking the same model id as the main model: cross-review works because the reviewers are independent, not because they repeat the same prior.

The main model is **not** configured here: the session's normal model picker selects it. Cross-Review therefore has at least two active models: the session model and the reviewer model(s).

## Behaviour

1. The main Agent works as usual in the Cross-Review preset.
2. When its turn is about to close (`agent/turn-stopping`), the Host plugin sends the user request, a clipped conversation context, and the final answer to every configured reviewer **in parallel**.
3. Each reviewer runs in its own fresh session under the configured model with a structured `outputSchema`. Reviewer children inherit the Cross-Review preset, but before their first task the Host plugin applies a per-agent restriction (only `read`, `glob`, and `grep` stay visible), a monotonic read-only guard, and the independent reviewer persona:
   - `decision`: `approve` or `revise`;
   - `severity`: `blocker`, `major`, `minor`;
   - follow-up rounds reply per finding id with `resolved` / `withdrawn` / `modified` / `unresolved` and may add `newIssues`.
4. The **code** decides convergence: a reviewer passes only when its decision is `approve` and no open finding with a severity in `blockOn` (default `blocker`, `major`) remains. `revise` without a blocking finding is still an objection.
5. If not converged, the main Agent is steered with the findings and asked to accept/reject each finding id, revise the complete answer, and end with a **Cross-review response** section. The next `turn-stopping` starts the reviewers' follow-up round.
6. At the limit (`maxRounds` follow-up rounds, default 2), the main Agent is asked for its final answer with a **Cross-review summary** that keeps unresolved disagreements explicit. The turn is not reviewed again after that final answer.
7. After the turn is closed and the Agent is idle, a context notice with the review outcome is injected for the next user request. It uses the `cross-review` message source (`form: 'notice'`) and does not wake the Agent.

`maxRounds` counts follow-up rounds after the initial review: total reviewer evaluation rounds ≤ `1 + maxRounds`. Each round is one call to every reviewer. Reviewing therefore costs extra tokens and time; use `/cross-review off` or lower `maxRounds` when needed.

Reviewer sessions stay in the subagent tree/catalog, so their findings and read-only inspection are auditable. The reviewers cannot modify files or run shells: the per-agent guard only allows `read`, `glob`, `grep`, and the `structured_output` reporting tool, and the tool restriction removes every other inherited tool from the reviewer's schema.

Only one mode card is shown. Reviewer children inherit the Cross-Review preset instead of using a separate reviewer preset. DSH's preset registry currently has no "hidden" flag; a dedicated hidden read-only reviewer composition would give stronger composition-level isolation, so a feature request draft is prepared in [docs/FEATURE-REQUEST-preset-hide.md](./docs/FEATURE-REQUEST-preset-hide.md) (not submitted yet; the environment has no authenticated GitHub session). This plugin can then switch back to a hidden reviewer preset once the option exists.

## Configuration reference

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

## Failure handling

- A reviewer that times out, fails to start, stops with an error, or returns no valid structured verdict is treated as unavailable for that round. Partial availability and all-unavailable are distinguished: an all-failed round never blocks the main answer; a partial failure leaves that reviewer's open blocking findings in the notice as **unverified**.
- A missing follow-up response for a still-open finding counts as `unresolved`.
- Cancelling the turn aborts the reviewer subagents and stops steering. A failure inside the review plugin is logged and never fails the main turn.
- Review failures and skipped reviews are reported in the `/cross-review` status and in the post-turn context notice.

## Limits

- Only final answers of turns under the Cross-Review preset are reviewed; ordinary subagents (including the main agent's own) inherit the preset but are not reviewed because only the subagent-tree root is eligible.
- Reviewers receive text only (request, clipped prior context, final answer). Images/attachments and raw tool outputs are not forwarded; reviewers can inspect the workspace with read-only tools.
- Reviewers cannot run shells, tests, or mutating tools (only `read`, `glob`, `grep`, and structured reporting). The main Agent remains responsible for runtime verification; the read-only reviewer setup trades execution power for safety.
- A short approval needs no extra main-agent step; the outcome reaches the main Agent's context with the next user request. Disagreements always reach the main Agent immediately through steering.
- The plugin does not verify semantic truth; a reviewer and the main Agent can agree on something wrong, and the plugin cannot prove the main Agent actually changed the result. The flow, finding lifecycle, and dissent are made visible instead of silently forcing consensus.
- No standalone UI card/panel in this version. Visibility comes from the main answer's review sections, reviewer sub-sessions, `/cross-review`, and the context notice.
- The Cross-Review preset mirrors the standard tool set but does not add the standard preset's packaged `dsh-doc` custom skill directory; Host, project, and user skills remain available.
- Because reviewer children now inherit the full Cross-Review preset and are narrowed per agent, they also inherit its full system prompt and tool catalog before the per-agent restriction; this costs more reviewer-side context than a lean standalone reviewer preset and is the price of showing one mode card until DSH can hide a preset.
- No client bundle, build step, or runtime dependency beyond Node built-ins. Do not add `@deepseek-ai/*` imports to `index.js`/`lib`: profile-installed plugins cannot resolve them.

## Development

Pure logic lives in `lib/cross-review.js` and can be tested without DSH:

```
node test/cross-review.test.mjs
```

`test/integration/harness.mjs` boots a disposable DSH profile under `.xr-test/` from the installed runtime (`dsh-base` + this bundle, a scripted fake LLM adapter for the main and reviewer models, and the real Cross-Review preset composition), drives one turn, and asserts the review loop and `/cross-review` command:

```
$env:ELECTRON_RUN_AS_NODE='1'
& $env:DSH_NODE_EXECUTABLE test/integration/harness.mjs
```

Scenario switches: `XR_TEST_REVIEWER=accept|never|approve`, `XR_TEST_MAX_ROUNDS=0..5`, `XR_TEST_REVIEWERS=2`, `XR_TEST_AUTO=1` (empty `reviewers`, automatic choice), `XR_TEST_PERSIST=1`. The harness only touches `.xr-test/` and does not change the desktop profile.

Files:

```
cordis.patch.yml   Host row + Cross-Review preset
index.js           orchestration, event listeners, /cross-review command
lib/cross-review.js config, transcript extraction, schemas, verdicts, prompts, notices
```
