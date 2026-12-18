# cross-review-plugin 设计文档

> 版本：0.1.0（设计基线）
> 目标运行环境：DeepSeek Harness（DSH）`0.3.0-rc.2`，Desktop / Web profile
> 同类方案调研见 [RELATED-WORK.md](./RELATED-WORK.md)

## 1. 背景与目标

### 1.1 问题

目前 Agent 的 review 环节（包括模型自查、单个 reviewer agent）通常仍由**一个模型**完成。存在两个结构性问题：

1. **自我偏好 / 同源盲区**：同一模型（甚至同一上下文）既生成又评审，容易确认自己原来的判断，难以发现系统性错误。公开研究显示 LLM 评审会偏好自己的输出（self-preference bias），而缺乏外部反馈时的自我纠错能力有限。
2. **审阅者没有"被质证"的义务**：普通 subagent 只是执行一次分派任务，给出意见就结束，主 Agent 没有结构化的反驳机会，审阅者也不会检验主 Agent 的反驳，结论要么被盲从、要么被忽略。

### 1.2 目标

做一个名为 **Cross-Review** 的 DSH Agent 模式（Agent preset），出现在标准模式 / 创造模式所在的模式选择列表中。启用后：

1. 主 Agent 照常生成结果（沿用会话当前模型与原有工具）；
2. 每个用户回合的最终回答产生后，由**使用辅助模型**的独立审阅子 Agent 审查；
3. 审阅结论反馈给主 Agent；若存在需要处理的分歧，主 Agent 逐条采纳或反驳（给出证据/修改结果），审阅者在下一轮逐条检验；
4. 双方就"是否采纳"执行**多轮交叉质证**，直到收敛或达到轮数上限；未收敛的分歧必须明确保留，而不是伪造一致；
5. 可同时配置 **2 个以上模型**：主模型沿用会话模型选择，辅助模型为 1..N 个可配置的审阅模型（不同 provider / model / reasoning effort）；
6. 审阅者使用独立子 Agent：不继承主 Agent 的对话历史，并在创建时被施加只读 persona 与工具限制；审阅者与主 Agent 共享可见模式，但每个审阅者 Agent 仍是只读、独立上下文；
7. 用户可通过 `/cross-review` 命令查看状态、列出可用模型、持久化配置审阅模型与轮数。

### 1.3 非目标（v1）

- 不替换 DSH 已有的 `subagent` / `subagent_fork` 普通委派；不改变非 Cross-Review 模式会话的行为。
- 不做"多模型投票选出一个更好答案"的独立陪审团命令（DSH 已有 `dsh-model-jury` 可做类似事情，见调研文档）。
- 不自动修改代码以外的文件、不自动 commit/push。
- 不做审阅报告的独立 UI 卡片（v1 的报告以审阅者子会话、主 Agent 回答、`/cross-review` 状态和回合结束后的上下文通知呈现）。
- 不审阅图片/附件内容（只审阅文本）。

## 2. 核心概念

| 名称 | 含义 |
|---|---|
| 主 Agent | 当前会话中负责回答用户、使用用户所选模型的 Agent |
| 审阅者（reviewer） | 由 Host 插件通过 `ctx.subagents.startActivation()` 启动的独立子 Agent；使用辅助模型；继承 `cross-review` preset，并在 `agent/created` 时被施加只读限制与审阅者 persona；`delivery: 'caller'`，结果由插件直接读取 |
| 模式（mode） | 一个 `@deepseek-ai/dsh-agent-preset` 声明；`cross-review` 作为新的模式出现在模式选择器（标准 / 创造 / … 所在列表）中 |
| 审阅者 per-agent 限制 | Host 插件在审阅者 Agent 的 scope 上注册：工具 restriction（只留 read/glob/grep 可见）+ 只读 guard（允许 read/glob/grep/structured_output）+ 审阅者 persona 覆盖；随 Agent 销毁释放 |
| 回合（turn） | DSH 的 `turn`；一个用户请求及其后续 step/steering 属于同一个 turn |
| 交叉质证轮 | 主 Agent 看到 finding 并反驳/修订后，审阅者逐条复核这一轮"回应" |

## 3. 总体架构

```
                    Desktop / Web profile
┌──────────────────────────────────────────────────────────────────────┐
│ Host Plane                                                           │
│                                                                      │
│  agent-preset-registry   subagents (spawn)   llm   agents   commands │
│           │                    │              │      │        │       │
│           │           ┌────────┴──────────────┴──────┴────────┘       │
│           │           │                                              │
│           │      ┌────▼─────────────────────────────────────────┐    │
│           │      │  cross-review Host plugin (cross-review-plugin)│   │
│           │      │  · 监听 agent/turn-stopping（仅 cross-review   │   │
│           │      │    preset 的主 Agent、且是 subagent 树根）      │   │
│           │      │  · 读取回合的 user request / 最终回答 / 上下文   │   │
│           │      │  · 并行启动审阅者（继承 Cross-Review preset）   │   │
│           │      │  · agent/created：为审阅者注册只读工具限制、    │   │
│           │      │    guard、审阅者 persona                     │   │
│           │      │  · 读取结构化 verdict；确定性收敛判断；steer    │   │
│           │      │  · agent idle 后 agent.inject 结果通知        │   │
│           │      │  · /cross-review 命令 + configEditor 持久化   │   │
│           │      └───────────────┬──────────────────────────────┘   │
│           │                      │ startActivation(childId, agentOptions=...) │
│           ▼                      ▼                                   │
│   preset-cross-review（唯一可见模式：标准工具集 + Cross-Review persona）│
│                                                                      │
└──────────────────────────────────────────────────────────────────────┘
```

### 3.1 为什么 Host 插件 + 单一可见 preset

- **模式切换由 preset 承担**：只有 `cross-review` 一个 `@deepseek-ai/dsh-agent-preset` 行；Agent Preset Registry 只向模式选择器暴露这一张卡片。
- **编排放在 Host 插件**：
  - 需要订阅全局 `agent/turn-stopping`、`agent/status` 事件，并读取 `agentPresets`、`subagents`、`llm` 等 Host 服务；
  - Host 行可以单独在 profile patch 中按 id 覆盖配置，用户无需重写整个 preset 的 `plugins` 列表；
  - `/cross-review` 命令是全局的，通过 `ctx.fiber.entry` + `configEditor` 持久化到 profile patch。
- **审阅者继承同一个 preset + 每 Agent 运行时限制**（当前折中）：
  - 审阅者启动前，Host 插件预分配 `childId` 并加入 reviewer 集合，随后 `startActivation({ childId, ... })`；`agent/created` 时按精确 id 识别该子 Agent；
  - 在该 Agent 的 scope 上注册工具 restriction（`allow: ['read','glob','grep']`，隐藏所有其他继承工具；子 Agent 自己 scope 的 `structured_output` 不受 restriction 影响）；
  - 注册单调 guard（只允许 `read`/`glob`/`grep`/`structured_output`），即使工具展示限制失效也能在运行时拒绝；
  - 注册 agent-scoped persona 覆盖（`deployment:persona-prefix`），让审阅者使用"独立审阅者"人设而非主 Agent 的"我的回答会被审查"人设；
  - 主 Agent 自己通过 `subagent` 委派的普通子 Agent 不在 reviewer 集合中，不会被误限制；审阅者也不会被递归审查（turn-stopping 只处理 subagent 树根）。
- **代价与回归路径**：审阅者加载的是主 Cross-Review preset 的完整工具 schema 与系统提示，再在运行时收窄；隔离性不如"专用只读 preset 只在组合层挂载只读工具"。DSH 目前没有 preset 隐藏能力，这样做的收益是模式选择器只保留一张卡片。已准备 [FEATURE-REQUEST-preset-hide.md](./FEATURE-REQUEST-preset-hide.md)，等 DSH 支持 `hidden` 后改回独立的隐藏审阅者 preset。

### 3.2 与普通 subagent 的区别

| 维度 | 普通 `subagent` 委派 | Cross-Review |
|---|---|---|
| 目的 | 执行被分派的工作 | 审查主 Agent 已经生成的结果，并对抗式校验 |
| 模型 | 通常继承主模型，或由模型临时选择 | 由用户/配置显式指定辅助模型；可使用更强模型 |
| 上下文 | 新建或 fork，按任务描述 | 新建、只拿到被审查的回合数据（请求、上下文摘要、最终回答） |
| 交互方式 | 主 Agent 通过工具调用发起，结果以完成通知回来 | 插件在主 Agent 回合关闭前自动拦截（`turn-stopping`），结果直接 steer 回主 Agent |
| 是否多轮 | 一次委派，或主 Agent 自行再次 send_message | 内置多轮逐条质证、确定性收敛判断与轮数上限 |
| 审阅者权限 | 继承父层面的权限模型 | per-agent 工具 restriction + 只读 guard（仅 read/glob/grep/structured_output） |
| 失败语义 | 委派失败作为工具结果/通知 | 某个审阅者失败视为该审阅者弃权；全部失败则跳过审查并记录，不阻塞主回答 |

## 4. 触发时机与状态机

### 4.1 触发点：`agent/turn-stopping`

DSH 的 `agent/turn-stopping` 是 **serial（串行、await）** 事件：主 Agent 的回合即将关闭、模型不再欠回答时触发。若监听者调用 `agent.steer()` 提交新的 next-step 输入，Agent loop 会重新读取 inbox 并继续执行 step，回合不会关闭。

这正好提供了"主 Agent 输出结果之后、交付给用户之前"的拦截窗口，并且能保证：

- 用户看到的最终回答发生在审查之后；
- 主 Agent 的修订仍在**同一个 turn**内（同一用户请求的连续 step），不产生冒名的"用户消息"；
- 所有审查反馈都通过 `agent.steer` 持久化为 user-role 的上下文消息（source `{kind:'cross-review', form:'notice', summary}`），可重放。

插件在监听器中只处理：

1. 当前 Agent 的 composed/recorded preset 是 `cross-review`；
2. 当前 Agent 是 subagent 树的根（`ctx.subagents.rootOf(agent) === agent`），避免主 Agent 自己委派的普通子 Agent 也被审查；
3. 当前回合存在可审查的 assistant 文本回答；
4. 该 Agent 当前没有正在进行的 review run；否则按状态继续。

### 4.2 状态机

每个 session 在插件内存中维护一个 run（会话结束时清理；这是进程内派生状态，不是事实来源）：

```
                 turn-stopping (首轮)
                        │
                  ┌─────▼──────┐
                  │ initial    │ 并行调用所有 reviewer（round 0）
                  │ review     │ 输出：逐条 finding
                  └─────┬──────┘
        all failed ─────┤
                        ├──── converged ──► finish('approved')
                        │
                        └──── not converged
                                 │
                         maxRounds === 0 ? ──是──► final steer ──► finish 等待主 Agent 最终回答
                                 │
                                否
                                 ▼
                     steer(主 Agent: 逐条回应 + 必要时修订)
                                 │
                        phase = awaiting-main
                                 ▼
                  turn-stopping (主 Agent 已回应)
                        │
                  ┌─────▼──────┐
                  │ follow-up  │ reviewer 逐条复核（round k）
                  │ review     │ 输出 responses + newIssues
                  └─────┬──────┘
        all failed ─────┤
                        ├──── converged ──► finish('resolved')
                        │
                        └──── not converged
                                 │
                     k >= maxRounds ? ──是──► final steer（保留未解决分歧）
                                 │                   │
                                 否                  ▼
                                 │             phase = finishing
                                 ▼                   │
                     steer(主 Agent: 继续质证)       ▼
                                 │         turn-stopping 到达：不再审查，清理 run
                                 └──► 等待主 Agent 回应
```

### 4.3 收敛判定（由代码决定，而非模型自称）

每条 finding 有 `severity`：`blocker` / `major` / `minor`，以及生命周期状态：`open` / `resolved` / `withdrawn` / `unresolved` / `modified`。

- 默认 `blockOn = ['blocker', 'major']`（可配置）。只有**未解决的 blocking finding** 会强制继续质证；`minor` 作为非阻塞备注呈现。
- 某个 reviewer 本轮判定为 `approve` 且没有未解决 blocking finding，才视为该审阅者通过；
- 若某 reviewer 给出 `revise` 但没有 blocking finding，则记为**objection**（仍不算通过，防止模型用含糊的"再改改"跳过明确 finding）；
- 任一成功返回的 reviewer 未通过 → 本轮不收敛；
- 全部 reviewer 失败 → 不阻塞主回答，记录失败通知；
- 部分 reviewer 失败 → 以成功者判定收敛；失败者此前未解决的 blocking finding 列为 `unverified`，在最终通知中明确说明"未复核"；
- **缺失的逐条回应**：follow-up 轮中若 reviewer 没有对某条既有 finding 给出 status，则按 `unresolved` 处理（严格模式）。

### 4.4 主 Agent 的反馈（steer）

非最终轮：

```
[cross-review] Independent review round N result

Reviewers: A (provider/model): revise — ...
Unresolved blocking findings (you must address): ...
Other non-blocking notes: ...
Reviewer objections without a specific finding: ...

Instructions:
1. For each blocking finding: accept (fix it) or reject (explain with concrete evidence).
2. If you change the answer, output the complete current answer, not a diff.
3. End with a section "Cross-review response" listing each finding ID as accept/reject.
4. Reviewers will evaluate your response in the next round.
```

最终轮（达到 `maxRounds` 后）：

```
Cross-review reached its limit (maxRounds follow-up rounds). ...
Do not expect another review. Produce your final answer now:
- incorporate accepted fixes;
- do not claim unresolved findings are fixed;
- end with "Cross-review summary" listing accepted changes and unresolved disagreements.
```

steer 消息的 source 为 `{ kind: 'cross-review', form: 'notice', summary }`，在主对话 UI 中作为上下文通知呈现，不会被误认为人类用户输入。

### 4.5 结果通知

每次审查结束（通过 / 解决 / 未解决 / 失败 / 未配置审阅模型）都会生成一条上下文通知。为了避免在 `turn-stopping` 中 `inject` 又触发一个额外 step，通知**不**在 turn-stopping 内注入，而是：

1. 登记到 `pendingNotices`；
2. 监听 `agent/status`，当该 Agent 进入 `idle`（回合已关闭、driver 已退出）后调用 `agent.inject(message)`；
3. `inject` 不唤醒 Agent，通知进入 next-step inbox，在下一次用户消息唤醒后的第一个 step 中作为背景上下文进入主 Agent 的消息历史；
4. 若 Agent 已被销毁，丢弃通知。

这样即使本轮审阅者直接通过，主 Agent 也能在后续对话中看到"上一轮审查结论"（满足"结论反馈给主 Agent"），且不会产生额外模型调用。

### 4.6 回合内数据提取

插件从 `agent.session.events` 派生（不修改日志）：

- **user request**：当前 turn 内 `source.kind === 'user'` 的 `user/message` 文本（排除系统注入、plan-mode notice、上一次 cross-review 反馈等）；
- **answer under review**：当前 turn 内最后一条 assistant 文本消息（取 text blocks；不含 tool-call/reasoning）；
- **context**：当前 turn 之前的历史中人类与助手文本的摘要，按 `contextChars` 截断（只保留最近部分）；
- 审阅者拿不到工具调用输出原文；需要核对代码时可以自行用只读工具检查工作区。这既是限制也是隐私/成本考量。

## 5. 审阅协议

### 5.1 审阅者启动

通过 `ctx.subagents.startActivation()`：

```js
{
  provider: 'spawn',                  // 可配置
  childId,                            // 预分配：agent/created 时按此 id 识别并施加只读限制
  prompt: [{ type: 'text', text }],
  parent: mainAgent,
  signal: abortedSignal,              // 继承 turn signal + timeout
  delivery: 'caller',                 // 结果由插件 await，不产生额外完成通知
  agentOptions: { provider, model, reasoningEffort? },
  outputSchema: ROUND1_SCHEMA | ROUNDN_SCHEMA,
}
```

- 不传 `agentPreset`：审阅者继承父 Agent 当前的 `cross-review` preset revision；这样模式选择器只出现一张卡片。审阅者在 `agent/created` 时由 `childId` 精确识别并即时收窄为只读。
- 审阅者名称形如 `xr-<8位随机>-r<round>-<A|B|...>`，符合 DSH 的 agent 名称规则并保证同父下唯一；
- 并行启动所有审阅者（受 `maxActiveSubagents` 槽位与 `maxReviewers` 限制）；
- 超时：`reviewerTimeoutMs`（默认 180s）；超时会中止启动阶段，并对已发布的审阅者调用 `activation.dispose()` 终止运行（DSH 的 activation `signal` 只负责发布前取消）；
- 返回 `SubagentResult`：优先读取 `result.structured`；缺失时尝试从 `result.output` 文本中解析 JSON；仍失败则视为该审阅者本轮失败；
- 审阅子会话保留在 subagent catalog 中，用户可在 Subagent 树/会话中查看其完整推理与工具使用（透明可审计）。

### 5.2 Verdict schema（结构化输出）

首轮（`ROUND1_SCHEMA`）：

```json
{
  "type": "object",
  "properties": {
    "decision": { "type": "string", "enum": ["approve", "revise"] },
    "summary": { "type": "string" },
    "issues": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "severity": { "type": "string", "enum": ["blocker", "major", "minor"] },
          "title": { "type": "string" },
          "detail": { "type": "string" },
          "evidence": { "type": "string" },
          "suggestion": { "type": "string" }
        },
        "required": ["severity", "title", "detail"],
        "additionalProperties": false
      }
    }
  },
  "required": ["decision", "summary", "issues"],
  "additionalProperties": false
}
```

后续轮（`ROUNDN_SCHEMA`）：

```json
{
  "type": "object",
  "properties": {
    "decision": { "type": "string", "enum": ["approve", "revise"] },
    "summary": { "type": "string" },
    "responses": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "issueId": { "type": "string" },
          "status": { "type": "string", "enum": ["resolved", "withdrawn", "unresolved", "modified"] },
          "reason": { "type": "string" }
        },
        "required": ["issueId", "status", "reason"],
        "additionalProperties": false
      }
    },
    "newIssues": { "type": "array", "items": "同首轮 issue 对象" }
  },
  "required": ["decision", "summary", "responses", "newIssues"],
  "additionalProperties": false
}
```

- 首轮 finding 的 id 由插件分配：`<审阅者字母><序号>`（`A1`、`A2`、`B1`…），不受模型输出文本影响；
- follow-up 轮中，新引入的 finding 继续分配递增 id；response 的 `issueId` 必须匹配已有 id，未知 id 忽略；
- `modified` 表示部分改观但仍存在问题，按未解决处理；`resolved`/`withdrawn` 表示关闭；
- "采纳"的主语是主 Agent：主 Agent 的 accept/reject 体现在它对每条 finding 的回应文本和实际修订中；审阅者的下一轮 response 是对"是否接受其反驳/修改"的判定。代码只根据状态与严重度决定是否收敛。

### 5.3 审阅者提示词要点

- 明确角色：独立审阅者，非作者；只找会导致用户被误导、结果错误或不安全的**具体缺陷**，不做纯风格改写；
- 检查项：事实/技术错误、与用户需求不符、自相矛盾、缺少关键验证、遗漏必要步骤、高风险操作、未验证的断言等；
- 不得凭空捏造文件内容；可用只读工具核对工作区；
- 每条 finding 必须给出 severity、标题、细节，尽量给出证据和建议；
- 最多 `maxIssues`（默认 5）条，按严重度排序；
- 必须通过 `structured_output` 工具提交（由 DSH 的 structured output 机制自动注入工具与系统提示）；
- follow-up 轮必须对每条既有 id 逐一回应 status，并考虑主 Agent 的反驳证据；只有全部 blocking finding 关闭且答案可接受才可 `approve`。

### 5.4 轮次上限语义

- `maxRounds` = 初始审查之后允许的**交叉质证（follow-up）轮数**，默认 2，范围 0..5；
- 总审阅调用轮数 = `1 + maxRounds`（上限 6 轮）；
- `maxRounds = 0`：审阅者提意见后直接把意见交给主 Agent，并要求它给出最终回答，不再复核；
- 达到上限且未收敛：主 Agent 被要求输出最终回答并明确列出未解决分歧；这些分歧也会出现在最终通知中；
- 每次模型调用都消耗 token 与时间；这是 Cross-Review 模式的核心成本，应在文档与 UI 描述中明示。

## 6. 配置

### 6.1 Host 插件 Config（可被 profile patch 按 id 覆盖）

```yaml
- id: cross-review
  name: cross-review-plugin
  config:
    enabled: true
    reviewers: []            # [{provider, model, reasoningEffort?}]；为空时走自动选择
    maxRounds: 2             # follow-up 轮数上限；总审阅轮数 = 1 + maxRounds
    maxReviewers: 4          # 同时使用的审阅者上限
    maxIssues: 5             # 每个审阅者每轮最多 finding 数
    blockOn: [blocker, major]
    includeContext: true     # 是否附带历史对话摘要
    contextChars: 16000
    answerChars: 24000
    reviewerTimeoutMs: 180000
    autoSelect: true         # reviewers 为空时是否自动选择审阅模型
    presetId: cross-review
    delegationProvider: spawn
```

审阅模型选择顺序（`reviewers` 为空时）：

1. Host 的 Subagent 默认模型设置（`subagentModelSelection.defaultRoute()`，即 Plugins → Subagent 中配置的 default model）；
2. 若不可用：从当前 LLM 模型目录中选择一个与主模型**不同 model id** 的模型（优先满足不同模型），其次选择不同 provider；
3. 都不可用：跳过审查并给出通知（`/cross-review` 可查看原因）。

> 建议显式配置 `reviewers`，避免自动选择到非预期的、可能更昂贵的模型。

### 6.2 `/cross-review` 命令

| 用法 | 作用 |
|---|---|
| `/cross-review` 或 `/cross-review status` | 查看开关、审阅模型、轮数、当前会话最近一次审查结果；与主模型同模型时给出提示 |
| `/cross-review models` | 列出当前 LLM provider 及其模型（供配置参考） |
| `/cross-review set <provider>/<model>[@effort][, ...]` | 设置审阅模型列表（如 `example-provider/[cloud]glm-5.3-flash, deepseek-account/deepseek-flash`）；provider 按第一个 `/` 切分，模型 id 中的 `/` 保留；`@effort` 可选 |
| `/cross-review maxrounds <0..5>` | 设置 follow-up 轮数上限 |
| `/cross-review on` / `off` | 开启/关闭自动审查 |
| `/cross-review clear` | 清空显式审阅模型（回到自动选择） |

配置通过 `ctx.get('configEditor').edit(ctx.fiber.entry, current => ({...current, ...patch}))` 持久化到 profile 的 patch 文件（不直接改写 YAML）。若 profile 不支持持久化（例如缺少 `configEditor`/`fiber.entry`），命令返回明确错误，不谎称保存成功。

## 7. 失败、安全与边界

### 7.1 失败处理

- **模型路由不可用 / 审阅者超时 / 结构化输出缺失**：该审阅者本轮记为失败；不阻塞主回答。
- **全部审阅者失败**：跳过本轮审查，给出通知；主回答保持原样。
- **部分失败**：以成功者决定收敛；失败者未关闭的 blocking finding 在通知中列为 `unverified`。
- **用户中断**：`turn-stopping` 的 `signal` 会被转发；运行中的审阅者通过 `activation.dispose()` 停止；abort 后不 steer、不注入通知，清理 run。
- **配置错误**（非法 reviewers 被丢弃、maxRounds 越界被 clamp）：`normalizeConfig` 容错；非法条目忽略并可通过 `/cross-review status` 发现实际生效配置。
- **主 Agent 在质证中途调用工具/切换模型/被取消**：steer 进入同一 turn 的下一个 step；turn 结束时由状态机按 turn 号与 phase 判断；新 turn 到达时旧 run 被清理。
- **子 Agent 嵌套**：只审查 subagent 树根；主 Agent 自己委派的普通子 Agent（继承 cross-review preset）不会被递归审查，也不会被误施加审阅者限制（它们不在 reviewer 集合中）。审阅者自身继承 cross-review preset，但它的 `turn-stopping` 因不是树根而被跳过。

### 7.2 安全

- 审阅者的只读性由 Host 插件在 `agent/created` 时针对该 reviewer `childId` 注册：工具 restriction 隐藏所有除 `read`/`glob`/`grep` 外的继承工具；单调 guard 只允许 `read`/`glob`/`grep`/`structured_output`（即使 restriction 失败，guard 仍会在执行前拒绝其他工具）；并在 agent scope 上覆盖 `deployment:persona-prefix` 为审阅者 persona。主 Agent 自己通过 `subagent` 委派的普通子 Agent 不在 reviewer 集合内，不受这些限制影响。
- 审阅者以 `delivery: 'caller'` 运行，不向主 Agent 注入额外完成通知；其工具调用与输出可在 subagent 会话中审计。
- 发送给审阅者的内容包含用户请求、历史摘要、主 Agent 最终回答；可能包含敏感信息。用户选择 Cross-Review 模式即表示同意把本轮内容发送给配置的辅助模型 provider。
- 审阅输出作为**不可信输入**进入主 Agent 上下文（模型间提示注入风险）：插件只把它包装为用户可见的审查意见并明确要求主 Agent 核实证据；不把 finding 自动当成指令去执行。代码侧只解析严格的 JSON schema，不执行审阅者给出的任何命令。
- 审阅者数量上限、超时和轮数上限可防止资源失控；审阅者共享主树的 `maxActiveSubagents` 容量限制。

### 7.3 已知限制

- 审阅者只看文本 + 可用只读工具核对工作区；看不到主 Agent 的图片附件、隐藏的推理链（reasoning）或工具输出原文。
- 审阅者不能运行 shell、测试或任何写工具（工具 restriction + guard 只允许 read/glob/grep/structured_output）；运行行为验证仍由主 Agent 负责。这是用执行能力换取审查隔离的刻意取舍。
- 为了模式选择器只保留一张卡片，审阅者继承 Cross-Review preset，再在 Agent scope 上收窄工具与 persona。审阅者的系统提示和请求工具 schema 在收窄前来自主 preset，上下文成本高于专用只读 preset；隔离性是"每个 Agent 的运行时限制"而不是"组合层面只有只读工具"。DSH 支持隐藏 preset 后应改回独立的隐藏审阅者 composition（见 [FEATURE-REQUEST-preset-hide.md](./FEATURE-REQUEST-preset-hide.md)）。
- 自动选择审阅模型可能选到用户不熟悉/更贵的模型；建议显式配置。
- 审查只在 `turn-stopping` 触发；若主 Agent 的回合被取消或异常终止，不会审查半成品回答。
- 通知在下一次用户消息时进入主 Agent 上下文；若用户再也不发消息，通知停在 inbox 中（不影响本轮最终回答）。
- 审阅结论不直接改动主 Agent 的回答；最终内容仍由主 Agent 生成并负责。审阅者与主 Agent 可能达成错误的一致，或主 Agent 表面接受但未实际修改——代码只验证流程收敛，不验证语义真值。
- 在 `turn-stopping` 中等待审阅会延长该回合处于 running 的时间；用户可随时中断。
- 每次开始审查/复核都会读取完整 Session 日志（`session.readEvents()`）来提取当前回合与历史上下文，长会话下有 O(n) 读取开销；后续可改为基于 `sessionProjections` 的增量派生。
- Host 插件与 `subagents`/`agentPresets` 服务绑定；在不含这些服务的 profile（例如极简/headless 且未挂载 preset）中不会激活。
- 不提供独立 UI 卡片；v1 的可见性来自：主 Agent 回答中的 "Cross-review response/summary"、审阅子会话、`/cross-review` 状态、回合结束后的上下文通知。
- Cross-Review preset 复刻标准模式工具集，但没有附带标准模式中打包的 `dsh-doc` 自定义 skill 目录；Host 级、项目级与用户级 skills 仍可用。
- 兼容性声明：`engines.dsh: ^0.3.0-rc.2`，需要重新在目标 DSH 版本上验证。

## 8. 实现文件

```
cross-review-plugin/
├── package.json            # bundle 清单：dsh.bundle.patch、dsh.client 无、exports、engines
├── cordis.patch.yml        # Host 插件行 + 一个 Cross-Review agent preset 声明
├── index.js                # Host 插件：事件订阅、审阅编排、/cross-review 命令
├── lib/cross-review.js     # 无 DSH 依赖的共享逻辑：配置归一化、数据提取、schema 校验、prompt、verdict 解析、收敛判定、activation abort/dispose 辅助
├── locale/en.json, zh.json # Plugin Manager 显示标题/描述
├── icon.svg                # 原创图标
├── README.md               # 安装与使用
├── docs/DESIGN.md          # 本文档
├── docs/RELATED-WORK.md    # 同类方案调研
├── docs/FEATURE-REQUEST-preset-hide.md # 给 DSH 的 preset 隐藏能力提案草稿
├── test/*.test.mjs         # 纯逻辑单元测试
└── test/integration/harness.mjs # 隔离 profile + 假 LLM 端到端验证
```

## 9. 验证计划

1. **静态**：`node --check` 检查 `index.js`、`lib/cross-review.js`；校验 icon 可解码、locale JSON 合法、`files` 清单覆盖运行时资源。
2. **单元测试**（`node --test`）：
   - 配置归一化与 `/cross-review set` 的 route 解析（含 `@effort`、模型 id 内 `/`）；
   - 回合数据提取（排除非人类来源与 cross-review 自身反馈；取最后一条 assistant 文本）；
   - verdict 归一化、issue id 分配、缺失 response → unresolved、新 issue 递增 id；
   - 收敛判定：approve + blocking ≠ 收敛；revise 无 blocking → objection ≠ 收敛；部分失败/全部失败；
   - next-step 决策（steer / final-steer / finish）在各 `maxRounds` 边界上的行为；
   - prompt/notice 构造与截断。
3. **安装与运行态验证**：用 `plugin_manager install_bundle` 安装到当前 profile，确认：
   - bundle 安装结果 `application`/`warnings`；
   - `cordis_inspect` 的 Config 目录出现 `preset-cross-review` 且 schema 状态正常；
   - 插件清单中 `cross-review` 行激活（无 failed）；
   - 模式 roster 只包含 `cross-review`，不再有内部审阅者 preset；
   - 审阅者子会话的请求工具 schema 只含 read/glob/grep/structured_output，且系统提示中的 persona 已切换为审阅者 persona。
4. **流程验证**：尽量用隔离 profile / 脚本化假 LLM 驱动一个 cross-review 会话，验证：
   - 主 Agent 首答 → 审阅者返回 revise + finding → 主 Agent 被 steer 并修订 → 审阅者复核 approve → 回合关闭 → 通知注入；
   - 达到上限的分支保留未解决分歧；
   - 审阅者失败时主回答不被阻塞。
5. **UI/UX**：模式卡片与 Plugin Manager 详情的实际渲染尚未自动化验证，需在 GUI 中确认；插件内不依赖任何客户端包，无需构建前端。

### 9.1 验证记录（2026-12-18，DSH 0.3.0-rc.2 / Desktop）

已执行并通过：

- **单元测试**：`node test/cross-review.test.mjs`（24 项）全部通过，覆盖配置解析、回合数据提取、verdict schema 校验与 issue 生命周期、收敛判定、轮次决策、prompt/notice 构造、JSON 回退解析、activation abort/dispose、审阅者只读工具白名单。
- **安装**：`plugin_manager install_bundle` 返回 `application: applied`、`warnings: []`；单 preset 改造后经 `plugin_manager set_bundle` 重新组合复核：`list_plugins` 中只有 `cross-review`、`preset-cross-review` 两行（均 `active`），原 `preset-cross-reviewer` 行已从运行 profile 移除；Config 目录中 Agent preset 行从 7 个降为 6 个，只新增 `preset-cross-review`。
- **隔离 profile 端到端**（`test/integration/harness.mjs`，`dsh-base` + 本 bundle + 完整 Cross-Review preset 组合 + 脚本化假 LLM；不修改 Desktop profile）：
  - 通过路径：审阅者首轮 `revise` + blocker → 主 Agent 收到 steer 并修订 → 复核 `approve` → 回合正常关闭；审阅者 2 次调用、主 Agent 2 次调用，通知 Summary 为 `resolved`；
  - 不收敛路径（`maxRounds=1`、审阅者持续 `unresolved`）：主 Agent 被要求输出 `Cross-review summary`，最终通知 `unresolved`，共 3 次主调用、2 次审阅调用；
  - `maxRounds=0`：首轮意见直接交主 Agent 定稿，不再复核；通知 `unresolved`；
  - 首轮直接通过：主 Agent 1 次调用、审阅者 1 次调用、不产生 steer，通知 `approved`；
  - 双审阅者：同一轮并行 2 个审阅子 Agent，四条 `subagent/catalog` 记录（2 轮 × 2 人），两个 finding id 均被主 Agent 逐条回应；
  - 审阅者挂起（`XR_TEST_REVIEWER=hang`、`reviewerTimeoutMs=5000`）：超时后已发布的审阅激活被 `dispose()`，其模型流收到 abort，主回合正常结束，通知为 `failed`；
  - 畸形 verdict（`XR_TEST_REVIEWER=malformed`，审阅者文本中只有 `{"decision":"approve"}`）：schema 校验拒绝，审阅者记为不可用，不产生通过或 steer，通知为 `failed`；
  - 自动选择：`reviewers: []` 时从模型目录中选中与主模型不同 model id 的备份模型并完成审查/质证；
  - 单模式：roster 只有 `cross-review`，没有内部 `cross-reviewer` 卡片；审阅者子会话请求的工具只有 `glob`、`grep`、`read`、`structured_output`，且系统提示使用审阅者 persona、不再包含主 Agent 的“回答会被审查”persona；
  - `/cross-review`、`/cross-review models` 可用；`/cross-review set ...` 经 configEditor 成功写入 profile patch（验证了 `reasoningEffort` 的持久化）。
- **只读审阅者**：审查轮次正常完成 `structured_output` 调用；每 Agent 的 restriction、guard、persona 覆盖均在隔离 profile 的完整 Cross-Review preset 下验证通过；guard 的允许/拒绝规则由单元测试覆盖。

尚未覆盖的验证项：

- 真实辅助模型 provider（需要用户密钥/账号）下的回答质量与延迟；测试使用脚本化模型，仅验证编排与协议。
- Desktop GUI 中模式选择卡片、Plugin Manager 详情页、`/cross-review` 提示的实际渲染与交互；需在 GUI 中新开会话选择 Cross-Review 后确认。
- 安装后 Desktop profile 的宿主进程运行态（隔离 profile 已验证完整 preset 组合可挂载；Desktop 新会话的实际体验待确认）。
- Feature Request 草稿见 [FEATURE-REQUEST-preset-hide.md](./FEATURE-REQUEST-preset-hide.md)；如需提交到 DSH Discussions，可在该草稿基础上发布。

## 10. 后续演进方向

- **等 DSH 支持隐藏 preset**：把审阅者从"继承主 preset + 每 Agent 运行时限制"改回独立的隐藏只读 reviewer preset（组合层面只挂载 read/glob/grep；更低的上下文成本与更强的隔离）；跟踪 [FEATURE-REQUEST-preset-hide.md](./FEATURE-REQUEST-preset-hide.md)。
- 在 Web 对话中为 review 提供专用 Chat 行/卡片（需 Client 插件与 Host Remote 投影），减少仅靠 steering 文本与通知的可见性不足。
- 让审阅者能拿到主 Agent 的工具调用摘要/附件（可配置、带脱敏）。
- 支持按严重度阈值、按任务类型（code / docs / research）选择审阅模型或是否强制审查。
- 记录每次审查到插件自有存储或在 Session 中投影，支持跨重启的 `/cross-review history`。
- 与 `dsh-model-jury` 的陪审团模式互补：对高价值回答同时运行多个审阅者并给出独立 dissent 面板。
- 审阅者只读工具集增加 `lsp` / 测试运行（需更细的沙箱策略）。
