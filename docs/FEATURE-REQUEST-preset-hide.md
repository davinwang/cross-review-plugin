# Feature request: hide internal agent presets from the mode picker

> **Status:** draft, not submitted. The environment that prepared this document has no
> authenticated GitHub session (no `gh` CLI, no token). Post the section below as a new
> Discussion in <https://github.com/deepseek-ai/deepseek-harness/discussions>.
> DSH currently routes external proposals to Discussions rather than issues/PRs
> (see <https://github.com/deepseek-ai/deepseek-harness/discussions/341>).
> Prepared against DSH `0.3.0-rc.2`.

## Title

Add a `hidden` option to agent preset declarations so a bundle can keep an internal preset out of the mode picker while subagents can still select it by id.

## Summary

Agent presets are the right place to declare an internal, least-privilege composition for a subagent (different persona, fewer tools, smaller prompt). A Host plugin can start such a child with `ctx.subagents.startActivation({ agentPreset: '<id>' })`, but there is currently no way to keep that preset out of the user-facing mode roster. Every registered definition appears in the mode picker, so internal presets show up as extra modes users can select.

Proposal: add an optional `hidden: true` flag to an `@deepseek-ai/dsh-agent-preset` declaration. Hidden presets remain resolvable and mountable by id for programmatic consumers and for restoring sessions, but are omitted from the mode roster/mode picker.

## Concrete use case: cross-review-plugin

`cross-review-plugin` adds one user-facing mode, **Cross-Review**. In that mode, after the main Agent finishes a turn, the Host plugin starts reviewer subagents using configured auxiliary models. Each reviewer must be a strictly read-only, independent composition:

- independent reviewer persona;
- only `read`, `glob`, `grep`, and the `structured_output` reporting tool;
- no write/edit/shell tools, no delegation, no skills, no plugin-management tools;
- as few prompt sections and tool schemas as possible, since every reviewer call pays for them.

This is naturally expressed as a second preset (`<id>: cross-reviewer`) that the Host plugin passes as `agentPreset`. With the current registry it also appears as a second mode card next to Cross-Review. That card is not a useful user mode: selecting it gives an intentionally incomplete composition and does not start the review workflow.

To keep the picker to one card, the plugin currently works around the limitation: reviewer children inherit the main Cross-Review preset and the Host plugin applies per-agent restrictions at runtime (tool restriction, guard, and an agent-scoped persona override) before the reviewer's first task. This works, but it is weaker than a dedicated composition:

- the reviewer loads the full main preset's prompt and tool catalog before the runtime restriction;
- read-only enforcement becomes an agent-scoped runtime guard instead of least-privilege composition;
- the workaround has to be duplicated by every plugin that needs an internal child preset.

Native hidden presets would remove the workaround.

## Proposed declaration

```yaml
- id: preset-cross-reviewer
  name: '@deepseek-ai/dsh-agent-preset'
  config:
    id: cross-reviewer
    name: Cross-Review Reviewer
    description: Internal read-only reviewer composition.
    hidden: true
    plugins:
      - id: persona
        name: '@deepseek-ai/dsh-persona'
        config:
          prefix: You are an independent reviewer agent...
      - id: tool-fs
        name: '@deepseek-ai/dsh-tool-fs'
      - id: tool-fs-search
        name: '@deepseek-ai/dsh-tool-fs-search'
        config:
          sampleOverCapGlobResults: false
```

## Expected semantics

- `hidden` is optional and defaults to `false`; existing declarations are unchanged.
- A hidden preset is **omitted from the user-facing roster** (`agentPresets/list` and the mode picker). It may still appear in an explicit preset management/details view (for example with a "hidden" badge) so users can inspect or debug bundles that declare it, but it is not offered as a mode to pick.
- `resolve(id)`, `mount`, `composeFrom`, and `startActivation({ agentPreset: id })` still resolve hidden presets by id.
- Sessions that already recorded the hidden preset id still restore normally.
- `hidden` is a visibility/UX control, **not a security boundary**: a caller that knows the id can still mount it, and its plugins can still execute host code.
- The same flag should be legal on built-in and custom declarations, so a bundle can also hide a shipped preset if it replaces it with an internal one.
- Naming is flexible (`hidden`, `internal`, or `visibility: 'hidden'`); a boolean is enough for the use case.

## Workarounds today

1. Keep the second preset visible (confusing, as above).
2. Let reviewer children inherit the main preset and apply per-agent restrictions at runtime (current workaround; loses composition-level isolation and increases reviewer context).
3. A third-party browser plugin, [`dsh-presets-hidden`](https://www.npmjs.com/package/dsh-presets-hidden), filters/reorders the new-session preset picker client-side. This confirms demand, but it is UI-only and Web-only: the Host roster still includes the preset, non-Web surfaces still see it, and other plugins cannot rely on it.

Dynamically registering/unregistering the reviewer preset around subagent launches was also considered, but it is racy (a launch can overlap another) and would make the mode roster flicker.

## Compatibility

- Adding an optional field to the preset declaration schema is backward compatible.
- The mode roster already comes from the registry; hiding a definition from roster reads while retaining id resolution is the main behavior change to decide.
- If a hidden preset is removed later, existing sessions referencing it should keep the current "missing preset" diagnostic; hiding is not deletion.

---

## 中文摘要

给 Agent preset 声明增加可选的 `hidden: true`：仍可按 id 解析、挂载、作为 `agentPreset` 启动子 Agent、恢复历史会话，但不出现在用户可见的模式选择器/roster 中。用例：`cross-review-plugin` 只需要一个用户可选模式 Cross-Review；它自动启动的审阅子 Agent 需要一份只读、精简的独立 preset（只含 read/glob/grep + structured_output）。目前所有 preset 都会显示，导致内部审阅者 preset 也变成一张模式卡片；为了只显示一张卡片，插件只能让审阅者继承主 preset 再在运行时按 Agent 收紧工具与 persona，隔离性和上下文成本都不如有独立隐藏 preset。隐藏只是展示控制，不是安全边界。
