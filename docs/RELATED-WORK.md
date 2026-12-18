# 同类方案调研（Related work）

调研时间：2026-12-18。运行环境：DeepSeek Harness `0.3.0-rc.2`（Desktop / profile `desktop`）。

本调研分三类：DSH 生态内已有插件、DSH 之外的通用多模型审查工具、支撑该设计的公开研究。结论见文末。

## 1. DSH 生态内已有方案

### 1.1 `dsh-model-jury`（最接近的同类项目）

- 仓库：<https://github.com/gjjkbssg/dsh-model-jury>
- npm：<https://www.npmjs.com/package/dsh-model-jury>
- 定位：**Structured cross-model peer review for DeepSeek Harness**。MIT 许可，声明兼容 DSH `0.1.2-alpha.2`（仓库 README 标注）。
- 形态：一个 DSH 插件 bundle，注册 `/jury` 命令，**独立于主对话**运行一次多模型"陪审团"：

  1. 所有席位（示例：GPT/Codex、GLM、DeepSeek）并行、盲答同一个问题；
  2. 每轮随机匿名映射为 P1/P2/P3，模型互相批评（不暴露供应商/模型身份）；
  3. 每个席位可修订、合并、保留异议或 undecided；
  4. **由代码**做确定性聚合（quorum、vote state），保留 dissent 与 critical risk；
  5. 每次运行把 prompts、结构化响应、聚合结果、报告写入 `.dsh-model-jury/runs/<run-id>/`；
  6. `/jury doctor` 对每个席位做一次最小真实请求，检查可用性。

- 优点：匿名化降低身份/权威偏差；盲答避免锚定；结构化输出 + 代码聚合；产物可审计；明确区分"两席可判定 / 一席降级 / 零席失败"。
- 与本项目的关键差异：

  | 维度 | dsh-model-jury | cross-review-plugin |
  |---|---|---|
  | 触发方式 | 用户显式输入 `/jury <问题的文本>` | 选择 Cross-Review 模式后，**每个最终回答自动**进入审查 |
  | 被审查对象 | 用户粘贴进命令的问题/文本 | 主 Agent 在当前用户回合中实际生成的最终结果 |
  | 参与者 | 多个对等"陪审员"，没有主 Agent 参与 | 主 Agent（保留作者身份）+ 一个或多个独立审阅子 Agent |
  | 反驳/质证 | 各席位修订自己的答案、互相匿名批评 | 主 Agent 对每条 finding 逐条 accept/reject 并给出证据；审阅者下一轮逐条判定 resolved/withdrawn/modified/unresolved；未收敛则继续 |
  | 结果作用点 | 生成一份独立报告，不改变主 Agent 行为 | 反馈进入主 Agent 的上下文，由主 Agent 修改答案并在最终回答中说明；达到上限时把分歧交给用户 |
  | 模型配置 | 每人一个席位，支持 Codex/GLM/DeepSeek 等 provider | 主模型沿用会话模型选择；`reviewers` 可配置 1..N 个辅助模型（工具层限制最多 4 个），支持 provider/model/effort |
  | 角色隔离 | 独立命令、工具被禁用 | 审阅者是独立子 Agent（独立会话、只读 persona、per-agent 工具限制 read/glob/grep + 白名单 guard）；与主 Agent 共享同一个可见模式 |

- 可借鉴的设计：结构化 verdict、按严重度统计、确定性收敛判断、保留未解决分歧、doctor/status 可见性、不把"共识"当成必然正确的信号。

### 1.2 `dsh-review`（DeepSeek Harness Discussion #3319）

- 讨论：<https://github.com/deepseek-ai/deepseek-harness/discussions/3319>
- 把 DSH 的 headless profile 封装成 Codex 技能：收集 diff → 用另一模型族（V4 Flash）跑一轮独立审查 → 返回结构化结论。
- 优点：真正做到**跨模型族 + 跨 harness**的独立审查，明确引用 self-review bias 作为动机；使用成本低（一次性命令行）。
- 差异：单向审查，没有主 Agent 的反驳权、没有多轮交叉质证、需要用户显式调用；不是模式级的持续能力。

### 1.3 Awesome DSH Plugin 列表

- <https://github.com/awesome-dsh-plugin/awesome-dsh-plugin>
- 列表中多为模型切换/轮换/容错类插件（如 `dsh-model-rotator`、`dsh-model-rotation`），解决的是"模型失败时切换/轮换"，**不是**答案质量的对抗式审查。调研时未发现第二个以"主 Agent 与审阅者交叉质证"为核心的 DSH 模式插件。

## 2. DSH 之外的通用多模型审查/辩论工具

| 项目 | 形态 | 核心流程 | 与本项目的关系 |
|---|---|---|---|
| [ai-jury](https://pypi.org/project/ai-jury/) | Python CLI / 多 agent provider | 多厂商并行独立审查 → 互相看 finding → consolidate → debate + verification → chair 裁决或 panel 投票；支持 PR/repo review、只读沙箱 | 同属"跨厂商审查陪审团"；独立 CLI，不接管主 Agent 回合，不提供主 Agent 的原作者反驳通道 |
| [verd](https://pypi.org/project/verd/) | CLI / MCP | 多模型按角色并行 → 多轮辩论，支持 Claude/Gemini/GPT/DeepSeek（通常经 OpenRouter） | 偏"让模型就问题辩论"；不审查某个 Agent 的工作产物 |
| [contrarian](https://pypi.org/project/contrarian/) | MCP server（Claude Code 内） | 同一 rubric 下引入第二个模型（Judge B），一次工具调用得到第二意见 | 最小化的"第二意见"；无多轮质证、无主 Agent 回合拦截 |
| [xfire](https://pypi.org/project/xfire/) | 多 Agent 安全审查工具 | Claude/Codex/Gemini 盲审 → 结构化对抗式交叉质证 → 只有经得起辩论的漏洞进入报告 | 流程与本项目最像，但聚焦安全漏洞扫描，非通用答案审查 |
| [model-council-mcp](https://pypi.org/project/model-council-mcp/) | MCP server | 同时问多个模型，`rounds=2` 进入讨论，支持 steelman 常驻反对席 | 偏讨论/审议；不嵌入主 Agent 的生成-反馈闭环 |
| [dvad-agent-native](https://pypi.org/project/dvad-agent-native/) | MCP + Claude Code skill | 在计划阶段和"完成前"触发多模型对抗式 review | 阶段触发的 pre/post 审查；聚焦 Claude Code 工作流，非 DSH 模式系统 |

## 3. 公开研究依据

- Panickssery, Bowman, Feng. **LLM Evaluators Recognize and Favor Their Own Generations** (NeurIPS 2024). <https://arxiv.org/abs/2404.13076> / <https://papers.nips.cc/paper_files/paper/2024/hash/7f1f0218e45f5414c79c0679633e47bc-Abstract-Conference.html>
  说明 LLM 评审存在自我偏好（self-preference）并能识别自己的输出；这是"让不同模型、独立上下文的审阅者来评审"的直接动机。
- Du et al. **Improving Factuality and Reasoning in Language Models through Multiagent Debate** (2023). <https://arxiv.org/abs/2305.14325>
  多 agent 多轮辩论可以提升事实性与推理表现，为本项目"暴露分歧 → 反驳 → 修订"的多轮协议提供依据，同时提示轮数要有上限。
- Huang et al. **Large Language Models Cannot Self-Correct Reasoning Yet** (ICLR 2024). <https://arxiv.org/abs/2310.01798>
  没有外部反馈时，模型仅凭自身难以可靠纠错。主 Agent 自我复查不足以替代独立审阅者的外部反馈。

## 4. 结论与差异化定位

1. **DSH 生态内最接近的是 `dsh-model-jury`**，但它是"显式调用的一次性多模型陪审团命令"，与主 Agent 的生成过程解耦；本项目是**模式（Agent preset）级、自动、嵌入主循环**的审查。
2. **核心差异化**：主 Agent 保留作者身份与反驳权，审阅者用更强的辅助模型和独立只读子 Agent 设置；两者就每条 finding 做**多轮、逐条、带证据的交叉质证**，由代码按严重度判定是否收敛，未收敛时在最终回答中明确保留分歧，而不是强行"达成一致"。
3. **可借鉴**：结构化 verdict schema、代码侧确定性聚合、保留 dissent、provider/model 显式配置、状态/诊断命令、只读审阅沙箱。
4. 调研范围内**没有发现**与"DSH 模式级 + 主 Agent 与审阅者交叉质证 + 每回合自动触发"完全相同的插件；`dsh-model-jury` 与本项目互补：前者适合对任意问题做独立专家会审，后者适合让当前主 Agent 的交付物在到达用户前接受异源审查并承担责任。

> 说明：以上外部项目信息来自其公开 README/包页面与搜索结果，版本和兼容性声明以各自仓库为准；本项目不复制其代码。
