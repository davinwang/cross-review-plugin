<div align="center">
  <img src="./icon.svg" width="72" height="72" alt="Cross-Review 图标" />
  <h1>Cross-Review：DeepSeek Harness 的交叉审查模式</h1>
  <p><strong>由独立只读审阅子 Agent 对主 Agent 的最终回答进行交叉质证，直到问题解决或达到轮数上限。</strong></p>
  <p>
    <a href="https://github.com/davinwang/cross-review-plugin/actions/workflows/ci.yml"><img src="https://github.com/davinwang/cross-review-plugin/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI" /></a>
    <a href="https://github.com/davinwang/cross-review-plugin/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MPL--2.0-blue.svg" alt="许可证：MPL-2.0" /></a>
    <a href="https://github.com/deepseek-ai/deepseek-harness"><img src="https://img.shields.io/badge/DSH-0.3.x-4D6BFE.svg" alt="DeepSeek Harness 0.3.x" /></a>
    <a href="https://nodejs.org"><img src="https://img.shields.io/badge/node-24%2B-339933.svg?logo=nodedotjs&logoColor=white" alt="Node.js 24+" /></a>
    <a href="https://github.com/davinwang/cross-review-plugin/stargazers"><img src="https://img.shields.io/github/stars/davinwang/cross-review-plugin.svg" alt="GitHub stars" /></a>
  </p>
  <p><a href="./README.md">English</a> · <a href="./README.zh-CN.md">简体中文</a></p>
</div>

**Cross-Review** 是 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）的一个插件，为 DSH 增加一个审查模式。在该模式下，主 Agent 照常回答；回答完成后，由使用已配置辅助模型的**独立只读审阅子 Agent** 审查最终回答。主 Agent 逐条回应每个审阅意见——采纳并修改，或给出证据反驳——审阅者再逐条复核该回应。双方持续交换意见，直到问题解决或达到轮数上限。

与让同一个模型“自查”不同，审阅者运行在独立的 Agent 会话中，拥有各自的上下文，通常使用不同的模型，并且不能修改文件或运行 shell。

<p align="center">
  <a href="#为什么选-cross-review">为什么选 Cross-Review</a> ·
  <a href="#工作原理">工作原理</a> ·
  <a href="#安装">安装</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#命令">命令</a> ·
  <a href="#配置">配置</a> ·
  <a href="#安全与限制">安全与限制</a> ·
  <a href="#开发">开发</a>
</p>

## 为什么选 Cross-Review

- **独立的审阅者。** 每个审阅者都是独立的子 Agent 会话，拥有全新的上下文和只读工具集。主模型仍是会话原本选择的模型；审阅者使用你配置的模型路由，因此可以来自不同的 provider 或模型系列。
- **结构化意见。** 每条意见都有 id 和严重级别（`blocker`、`major`、`minor`）。主 Agent 必须逐条采纳或反驳，审阅者会复核该回应，而不是给出一次意见就结束。
- **显式收敛。** 由插件——而不是模型——决定审查何时结束。只有当审阅者的 decision 为 `approve`，且 `blockOn` 级别没有未关闭的意见时，该审阅者才算通过。未解决的分歧会保持可见，而不是被悄悄抹平。
- **可审计。** 审阅者会话保留在子 Agent 树和目录中，审查结果通过 `/cross-review` 和回合结束后的上下文通知呈现。

## 工作原理

```mermaid
flowchart TD
    A[用户请求] --> B[主 Agent 工作并回答]
    B --> C[独立只读审阅者]
    C --> D{仍有阻塞性意见？}
    D -->|否| E[输出结果通知]
    D -->|是，且还有轮次| F[主 Agent 逐条采纳或反驳并修订回答]
    F --> C
    D -->|是，已达轮数上限| G[最终回答明确保留未解决分歧]
    G --> E
```

每一轮中，审阅者并行运行。每位审阅者返回结构化的 verdict（`approve` 或 `revise`）和意见；后续轮次中还会对每条意见逐条回应（`resolved`、`withdrawn`、`modified` 或 `unresolved`）。随后由代码判断本轮是否收敛。

### 审查流程

1. 主 Agent 在 Cross-Review preset 下照常工作。当它的回合即将结束时（`agent/turn-stopping`），Host 插件会把用户请求、裁剪后的对话上下文和最终回答并行发送给每个已配置的审阅者。
2. 每个审阅者在自己的全新会话中、使用其配置的模型运行，并带有结构化的输出 schema。审阅者会继承 Cross-Review preset，但在其首个任务开始前，Host 插件会为它施加按 Agent 生效的只读工具限制、只读 guard 和审阅者 persona。
3. 由代码评估 verdict：只有当审阅者的 decision 为 `approve`，且没有留下 `blockOn` 级别的未关闭意见时，它才算通过。即使没有阻塞性意见，`revise` 仍然是一次异议。
4. 如果本轮未收敛，主 Agent 会收到带有这些意见的 steer 消息，被要求逐条采纳或驳回每个意见 id、修订完整回答，并在末尾附上 **Cross-review response** 段落。下一次 `turn-stopping` 会启动审阅者的后续复核轮。
5. 达到上限时（`maxRounds` 个后续轮次，默认 2），主 Agent 会被要求给出最终回答，并附上 **Cross-review summary**，明确保留未解决的分歧。该最终回答之后不会再被审阅。
6. 回合关闭且 Agent 空闲后，审查结果会以一条上下文通知的形式注入，供下一次用户请求时参考。该通知使用 `cross-review` 消息来源（`form: 'notice'`），不会唤醒 Agent。

`maxRounds` 计的是首次审查之后的后续轮数：审阅者评估总轮数 ≤ `1 + maxRounds`。每轮都会对每个审阅者发起一次调用。因此审查会额外消耗 token 和时间；不需要时可用 `/cross-review off` 关闭，或调低 `maxRounds`。

## 安装

需要 **DSH `^0.3.0-rc.2`**（当前版本已在 `0.3.0-rc.2` 上验证；升级 DSH 后请重新验证）和 **Node.js 24+**。

### 从 GitHub 安装

```sh
# Web profile
dsh plugin --profile web add github:davinwang/cross-review-plugin

# Desktop profile
dsh plugin --profile desktop add github:davinwang/cross-review-plugin
```

### 从本地源码安装

```sh
git clone https://github.com/davinwang/cross-review-plugin.git
dsh plugin --profile web add ./cross-review-plugin
```

也可以在 DSH 中使用 **Plugins → Add plugin → Local directory**。

该 bundle 会加入一个 Host 插件行 `cross-review`（负责编排和 `/cross-review` 命令）以及 **Cross-Review** 模式（`cross-review` Agent preset）。安装后，请开始一个**新会话**，在模式选择器中选择 **Cross-Review**。如果新模式尚未出现，请重启 DSH 后重试。

## 快速开始

1. 以 **Cross-Review** 模式开始一个新会话。会话原本的模型选择器决定主回答使用的模型。
2. 列出可用模型，并至少配置一条审阅者路由：

   ```sh
   /cross-review models
   /cross-review set provider-a/model-a, provider-b/model-b
   ```

3. 可选：设置后续轮次上限：

   ```sh
   /cross-review maxrounds 2
   ```

4. 发送请求。当主 Agent 的回合即将结束时，审阅者会审查回答，审查循环会自动运行。

路由格式为 `provider/model[@reasoningEffort]`；provider 按第一个 `/` 切分，因此模型 id 本身可以包含 `/`。`/cross-review set` 会通过配置编辑器把路由持久化到 profile patch 中，插件会按新配置重新加载。当 `reviewers` 为空且 `autoSelect` 开启时，插件会先尝试 Host 的默认子 Agent 模型（Plugins → Subagent），再回退到模型目录中与主模型 model id 不同的模型。

审阅者的价值来自独立性。请避免选择与主模型相同的模型 id；当某个已配置的审阅者与主模型使用相同的 provider 和模型时，`/cross-review` 会给出警告。

## 命令

| 命令 | 作用 |
| --- | --- |
| `/cross-review` | 显示状态和生效中的配置（也可以写 `/cross-review status`）。 |
| `/cross-review models` | 列出可用的 `provider/model` 路由。 |
| `/cross-review set <routes>` | 持久化逗号分隔的审阅模型路由，例如 `/cross-review set provider-a/model-a, provider-b/model-b@high`。 |
| `/cross-review clear` | 清空显式审阅路由，回到自动选择。 |
| `/cross-review maxrounds <0..5>` | 设置首次审查之后的后续轮数。 |
| `/cross-review on` / `off` | 开启或关闭自动审查。 |

## 配置

Host 行由该 bundle 插入，可以通过 id 在 profile patch 中覆盖，也可以通过 `/cross-review` 编辑：

```yaml
- id: cross-review
  config:
    enabled: true
    reviewers: []            # [{ provider, model, reasoningEffort? }]
    maxRounds: 2             # 首次审查后的后续轮数（0..5）
    maxReviewers: 4          # 1..8；超出配置数量的路由会被忽略
    maxIssues: 5             # 每位审阅者每轮的意见数（1..10）
    blockOn: [blocker, major]
    includeContext: true
    contextChars: 16000
    answerChars: 24000
    reviewerTimeoutMs: 180000
    autoSelect: true
    presetId: cross-review
    delegationProvider: spawn
```

不合法的值会被钳制或忽略；`/cross-review` 会显示实际生效的配置。

## 安全与限制

### 审阅者隔离

审阅者无法修改文件或运行 shell。按 Agent 施加的工具限制只向审阅者保留 `read`、`glob`、`grep` 和 `structured_output` 上报工具，只读 guard 也强制同样的白名单。审阅者会话保留在子 Agent 树和目录中，其意见和只读检查过程可以被审计。

模式选择器只显示一张模式卡片。审阅子 Agent 继承 Cross-Review preset，而不是使用独立的审阅者 preset。DSH 的 preset registry 目前没有“隐藏”标志；专用的隐藏只读审阅者组合会提供更强的组合级隔离，因此我们准备了功能请求草稿：[docs/FEATURE-REQUEST-preset-hide.md](./docs/FEATURE-REQUEST-preset-hide.md)。等该选项可用后，插件可以切回隐藏的审阅者 preset。

审阅者只接收文本（用户请求、裁剪后的上下文和最终回答）。图片、附件和原始工具输出不会被转发；审阅者可以用只读工具自行查看工作区。审查会把用户请求、近期上下文和最终回答发送给每个已配置的审阅模型 provider，因此请只配置你愿意接收这些内容的模型。

### 失败处理

- 超时、启动失败、异常结束或未返回有效结构化 verdict 的审阅者，在本轮中视为不可用。插件会区分部分不可用与全部不可用：全部失败的轮次不会阻塞主回答；部分失败时，该审阅者尚未关闭的阻塞性意见会在通知中标记为 **未验证**。
- 对仍未关闭的意见缺少后续回应时，按 `unresolved` 处理。
- 取消回合会中止审阅子 Agent 并停止 steer。审查插件内部出错会记录日志，不会导致主回合失败。
- 审查失败和跳过的审查会体现在 `/cross-review` 状态和回合后的上下文通知中。

### 已知限制

- 只有 Cross-Review preset 下回合的最终回答会被审查。普通子 Agent（包括主 Agent 自己启动的）虽然继承该 preset，但不会被审查，因为只有子 Agent 树的根节点符合条件。
- 审阅者不能运行 shell、测试或修改工具。运行时验证仍由主 Agent 负责；只读审阅者用执行能力换取了安全性。
- 插件不验证语义正确性。审阅者和主 Agent 可能在一个错误结论上达成一致，插件也无法证明主 Agent 确实改变了结果。它做的是把流程、意见生命周期和分歧明确展示出来，而不是悄悄强制达成一致。
- 没有独立的 UI 卡片或面板。可见性来自主回答中的审查段落、审阅者子会话、`/cross-review` 和上下文通知。
- Cross-Review preset 镜像了标准工具集，但不包含标准 preset 自带的 `dsh-doc` 自定义 skill 目录。Host、项目和用户 skill 仍然可用。
- 由于审阅子 Agent 继承 Cross-Review preset 后再按 Agent 收窄，它们在限制生效前仍会继承完整的系统提示和工具目录。相比精简的独立审阅者 preset，这会增加审阅侧的上下文成本，是在 DSH 支持隐藏 preset 之前只显示一张模式卡片的代价。
- 没有客户端 bundle、构建步骤或 Node 内置模块之外的运行时依赖。不要在 `index.js` 或 `lib` 中引入 `@deepseek-ai/*`：安装到 profile 的插件无法解析它们。

## 开发

没有依赖，也没有构建步骤——纯 JavaScript，仅使用 Node 内置模块。

```sh
npm run check       # 检查源码和测试文件语法
npm test            # 单元测试
```

纯逻辑位于 `lib/cross-review.js`，无需 DSH 即可测试。`test/manifest.test.mjs` 检查 DSH bundle manifest、许可证和打包入口。

针对已安装 DSH 运行时的端到端检查（在 `.xr-test/` 下创建一次性 profile，并使用脚本化的假模型）：

```sh
# PowerShell
$env:ELECTRON_RUN_AS_NODE='1'
& $env:DSH_NODE_EXECUTABLE test/integration/harness.mjs

# bash
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" test/integration/harness.mjs
```

场景开关：`XR_TEST_REVIEWER=accept|never|approve|hang|malformed`、`XR_TEST_MAX_ROUNDS=0..5`、`XR_TEST_REVIEWERS=2`、`XR_TEST_AUTO=1`、`XR_TEST_PERSIST=1`。`hang` 覆盖审阅者超时与释放，`malformed` 覆盖拒绝 schema 不合法的文本回退 verdict。该 harness 只会改动 `.xr-test/`，不会修改你的 DSH profile。

贡献指南见 [CONTRIBUTING.md](./CONTRIBUTING.md)，设计与内部实现见 [docs/DESIGN.md](./docs/DESIGN.md)。相关插件与研究见 [docs/RELATED-WORK.md](./docs/RELATED-WORK.md)。

## 许可证

[Mozilla Public License 2.0](./LICENSE)（MPL-2.0）。允许商用。
