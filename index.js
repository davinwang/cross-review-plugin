/**
 * Cross-review Host plugin.
 *
 * Mounted once per profile. It watches final answers of Agents composed under
 * the `cross-review` preset, asks independent reviewer Agents (configured model
 * routes; they inherit the same preset and receive a per-agent read-only tool
 * restriction, guard, and reviewer persona) to review each answer, steers the
 * main Agent with findings, and requires the reviewers to evaluate the main
 * Agent's point-by-point response before the turn is allowed to close.
 *
 * All tunables live in the plugin row's config, so a profile patch can override
 * them by row id (`cross-review`) without restating any preset composition.
 * `/cross-review` reads and persists that row through the config editor.
 *
 * This module intentionally imports only Node built-ins and local files: a
 * profile-local plugin cannot resolve the installation's `@deepseek-ai/*`
 * packages, so it talks to DSH services through `ctx`.
 */
import { randomUUID } from 'node:crypto'
import {
  ACTIVATION_ABORTED,
  REVIEWER_PERSONA,
  ROUND1_OUTPUT_SCHEMA,
  ROUNDN_OUTPUT_SCHEMA,
  SOURCE_KIND,
  analyzeRound,
  applyVerdict,
  awaitActivationResult,
  boundSummary,
  buildFeedbackPrompt,
  buildNotice,
  buildReviewPrompt,
  clipText,
  extractTurnData,
  formatRoute,
  nextAction,
  normalizeConfig,
  parseRouteList,
  readStructuredResult,
  reviewerToolGuard,
} from './lib/cross-review.js'

export const inject = ['agents', 'subagents', 'agentPresets']

const COMMAND_USAGE = [
  '用法:',
  '  /cross-review                 查看状态与当前会话最近一次审查结果',
  '  /cross-review models          列出可用 provider/model',
  '  /cross-review set provider/model[@effort][, ...]  设置审阅模型',
  '  /cross-review maxrounds <0..5> 设置交叉质证（follow-up）轮数上限',
  '  /cross-review on | off        开启/关闭自动审查',
  '  /cross-review clear           清空显式审阅模型（恢复自动选择）',
].join('\n')

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function makeNoticeMessage(text, summary) {
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text })]),
    source: Object.freeze({ kind: SOURCE_KIND, form: 'notice', summary: boundSummary(summary) }),
  })
}

async function readSessionEvents(session) {
  if (session && typeof session.readEvents === 'function') return await session.readEvents()
  if (session && typeof session.snapshotEvents === 'function') return session.snapshotEvents()
  return Array.isArray(session?.events) ? session.events : []
}

function createWarn(logger) {
  return (message) => {
    try {
      if (logger && typeof logger.warn === 'function') logger.warn(`[cross-review] ${message}`)
      else console.warn(`[cross-review] ${message}`)
    } catch {
      // Logging must never break a turn.
    }
  }
}

export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  const warn = createWarn(ctx.logger)

  /** @type {Map<string, object>} */
  const runs = new Map()
  /** @type {Map<string, {message: object}>} */
  const pendingNotices = new Map()
  /** @type {Map<string, object>} */
  const lastResults = new Map()
  /** Reviewer child identities whose per-agent restrictions are being prepared. */
  const reviewerAgentIds = new Set()
  /** Per-agent restriction disposers, keyed by the reviewer child's id. */
  const reviewerCleanups = new Map()

  // --- Agent selection -----------------------------------------------------

  function composedPresetOf(agent) {
    try {
      const presets = ctx.get('agentPresets')
      if (presets === undefined) return undefined
      const composed = typeof presets.composedPreset === 'function' ? presets.composedPreset(agent.ctx) : undefined
      if (composed !== undefined) return composed
      if (typeof presets.presetForSession === 'function') return presets.presetForSession(agent.session) ?? undefined
    } catch (error) {
      warn(`could not read the agent preset: ${messageOf(error)}`)
    }
    return undefined
  }

  function isCrossReviewAgent(agent) {
    return composedPresetOf(agent) === config.presetId
  }

  function isTreeRoot(agent) {
    try {
      return ctx.subagents.rootOf(agent) === agent
    } catch {
      // Fall back to durable origin metadata when the subagent manager cannot
      // resolve the caller. Never treat a delegated child as the main agent.
      try {
        return agent?.session?.header?.origin !== 'subagent'
      } catch {
        return false
      }
    }
  }

  // --- Reviewer child restrictions ----------------------------------------
  //
  // Reviewer children inherit the Cross-Review preset so users see only one
  // mode card. Each reviewer gets its own read-only tool restriction, a
  // monotonic guard, and the independent reviewer persona on its agent scope.
  // A dedicated hidden preset would be cleaner; DSH has no preset visibility
  // option yet, so this local equivalent is registered before the reviewer's
  // first task and is torn down with the child.

  function applyReviewerRestrictions(agent) {
    if (reviewerCleanups.has(agent.id)) return
    try {
      const dispose = agent.ctx.effect(function* () {
        yield agent.ctx.tools.guard(reviewerToolGuard)
        try {
          // Hide every inherited tool except the read-only set. The child's
          // own-scope `structured_output` tool is exempt from this restriction
          // and is still checked by the guard above.
          yield agent.ctx.tools.restrict({ allow: ['read', 'glob', 'grep'] })
        } catch (error) {
          warn(`could not hide non-reviewer tools for ${agent.id}: ${messageOf(error)}`)
        }
        try {
          yield agent.ctx.systemPrompt.section({
            name: 'deployment:persona-prefix',
            order: agent.ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'),
            text: REVIEWER_PERSONA,
          })
          yield agent.ctx.systemPrompt.section({
            name: 'deployment:persona-suffix',
            order: agent.ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_SUFFIX'),
            text: '',
          })
        } catch (error) {
          warn(`could not apply the reviewer persona for ${agent.id}: ${messageOf(error)}`)
        }
      }, 'cross-review reviewer restrictions')
      reviewerCleanups.set(agent.id, dispose)
    } catch (error) {
      // The read-only guard is the safety net; a failed restriction must not
      // turn a review into a failed main turn.
      warn(`could not prepare reviewer restrictions for ${agent.id}: ${messageOf(error)}`)
    }
  }

  ctx.on('agent/created', (payload) => {
    const agent = payload?.agent
    if (agent === undefined || !reviewerAgentIds.has(agent.id)) return
    applyReviewerRestrictions(agent)
  })

  // Remove per-agent registrations if this plugin unloads before the reviewer
  // child is disposed. The agent-scoped effect remains the primary owner.
  ctx.effect(() => () => {
    for (const dispose of reviewerCleanups.values()) {
      try {
        dispose()
      } catch {
        // Teardown failures must not block plugin unloading.
      }
    }
    reviewerCleanups.clear()
    reviewerAgentIds.clear()
  }, 'cross-review reviewer cleanup')

  // --- Reviewer selection --------------------------------------------------

  async function resolveReviewers(agent) {
    if (config.reviewers.length > 0) {
      return { routes: config.reviewers.slice(0, config.maxReviewers), source: 'config' }
    }
    if (!config.autoSelect) {
      return { routes: [], source: 'none', reason: '没有配置审阅模型，且 autoSelect 已关闭' }
    }

    // 1. The Host's configured default subagent model is the least surprising
    //    automatic choice: users who configured a stronger subagent model have
    //    already expressed the intent this mode relies on.
    try {
      const selection = ctx.get('subagentModelSelection')
      const route = selection && typeof selection.defaultRoute === 'function' ? selection.defaultRoute() : undefined
      if (route && typeof route.provider === 'string' && typeof route.model === 'string') {
        return {
          routes: [{
            provider: route.provider,
            model: route.model,
            ...(typeof route.reasoningEffort === 'string' ? { reasoningEffort: route.reasoningEffort } : {}),
          }],
          source: 'subagent-default',
        }
      }
    } catch (error) {
      warn(`could not read the subagent default model: ${messageOf(error)}`)
    }

    // 2. Otherwise pick a catalog model that differs from the main model
    //    (different model id first, then different provider). Heterogeneity is
    //    the point of cross-review; the same model id would be a poor default.
    try {
      const llm = ctx.get('llm')
      if (llm !== undefined) {
        const main = typeof agent.model?.current === 'function' ? agent.model.current() : undefined
        const providers = await llm.listProviders()
        const providerIds = (Array.isArray(providers) ? providers : [])
          .map((provider) => (typeof provider === 'string' ? provider : provider?.id))
          .filter((id) => typeof id === 'string' && id.length > 0)
          .slice(0, 8)
        const nested = await Promise.all(providerIds.map(async (providerId) => {
          try {
            const models = await llm.listModels(providerId)
            return (Array.isArray(models) ? models : [])
              .filter((model) => model && typeof model.id === 'string')
              .map((model) => ({ provider: providerId, model: model.id }))
          } catch {
            return []
          }
        }))
        const pairs = nested.flat()
        const pick = pairs.find((pair) => pair.model !== main?.model)
          ?? pairs.find((pair) => pair.provider !== main?.provider)
          ?? (pairs.length > 0 ? pairs[0] : undefined)
        if (pick !== undefined) return { routes: [pick], source: 'catalog' }
      }
    } catch (error) {
      warn(`could not choose a fallback reviewer model: ${messageOf(error)}`)
    }

    return { routes: [], source: 'none', reason: '没有可用的审阅模型（reviewers 为空，自动选择也找不到可用模型）' }
  }

  // --- Reviewer execution --------------------------------------------------

  function reviewerKey(index) {
    return String.fromCharCode(65 + (index % 26))
  }

  function describeFailure(result) {
    const reason = typeof result?.stopReason === 'string' ? result.stopReason : 'unknown'
    const diagnostic = typeof result?.diagnostic === 'string' && result.diagnostic.trim().length > 0
      ? `: ${result.diagnostic.trim()}`
      : ''
    if (reason === 'completed') return 'reviewer returned no structured verdict'
    return clipText(`reviewer stopped (${reason})${diagnostic}`, 300)
  }

  async function runOneReviewer(run, agent, round, reviewer, index, signal) {
    const followUp = round > 0 && reviewer.issues.length > 0
    const promptText = buildReviewPrompt({
      key: reviewer.key,
      round: followUp ? round : 0,
      task: run.task,
      context: run.context,
      answer: run.answer,
      priorIssues: reviewer.issues,
      priorSummary: reviewer.lastSummary,
      maxIssues: config.maxIssues,
      blockOn: config.blockOn,
      includeContext: config.includeContext,
    })
    const outputSchema = followUp ? ROUNDN_OUTPUT_SCHEMA : ROUND1_OUTPUT_SCHEMA

    const controller = new AbortController()
    const forwardAbort = () => {
      try {
        controller.abort(signal.reason)
      } catch {
        controller.abort()
      }
    }
    if (signal.aborted) forwardAbort()
    else signal.addEventListener('abort', forwardAbort, { once: true })
    const timer = setTimeout(() => {
      try {
        controller.abort(new Error('reviewer timeout'))
      } catch {
        controller.abort()
      }
    }, config.reviewerTimeoutMs)
    if (typeof timer.unref === 'function') timer.unref()

    let activation
    let disposePromise
    const disposeActivation = () => {
      if (activation === undefined) return Promise.resolve()
      if (disposePromise === undefined) {
        disposePromise = Promise.resolve()
          .then(() => activation.dispose())
          .catch(() => undefined)
      }
      return disposePromise
    }
    const childId = randomUUID()
    reviewerAgentIds.add(childId)
    try {
      const name = `xr-${run.randomId}-r${round + 1}-${reviewer.key.toLowerCase()}-${index}`
      activation = await ctx.subagents.startActivation({
        provider: config.delegationProvider,
        childId,
        label: `Cross-review ${reviewer.key} round ${round + 1}`,
        name,
        prompt: [{ type: 'text', text: promptText }],
        parent: agent,
        signal: controller.signal,
        delivery: 'caller',
        agentOptions: reviewer.route.reasoningEffort === undefined
          ? { provider: reviewer.route.provider, model: reviewer.route.model }
          : { provider: reviewer.route.provider, model: reviewer.route.model, reasoningEffort: reviewer.route.reasoningEffort },
        outputSchema,
      })
      const result = await awaitActivationResult(activation, controller.signal, disposeActivation)
      if (result === ACTIVATION_ABORTED) return { ok: false, failure: 'reviewer cancelled or timed out' }
      if (controller.signal.aborted) return { ok: false, failure: 'reviewer cancelled or timed out' }
      const raw = readStructuredResult(result)
      if (raw === undefined) return { ok: false, failure: describeFailure(result) }
      const applied = applyVerdict(reviewer.issues, raw, {
        key: reviewer.key,
        round: followUp ? round : 0,
        maxIssues: config.maxIssues,
      })
      if (applied === null) return { ok: false, failure: 'reviewer returned a verdict that does not match the required schema' }
      return { ok: true, applied }
    } catch (error) {
      if (controller.signal.aborted || signal.aborted) return { ok: false, failure: 'reviewer cancelled or timed out' }
      return { ok: false, failure: clipText(messageOf(error), 300) }
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', forwardAbort)
      reviewerAgentIds.delete(childId)
      await disposeActivation()
    }
  }

  async function runReviewRound(run, agent, round, signal) {
    const results = await Promise.all(run.reviewers.map((reviewer, index) => (
      runOneReviewer(run, agent, round, reviewer, index, signal)
    )))
    for (let index = 0; index < run.reviewers.length; index++) {
      const reviewer = run.reviewers[index]
      const result = results[index]
      if (result.ok) {
        reviewer.issues = result.applied.issues
        reviewer.lastSummary = result.applied.summary
        reviewer.roundResult = {
          ok: true,
          decision: result.applied.decision,
          summary: result.applied.summary,
          issues: result.applied.issues,
        }
      } else {
        reviewer.roundResult = { ok: false, failure: result.failure }
      }
    }
    return results
  }

  // --- Notice and result bookkeeping --------------------------------------

  function queueNotice(sessionId, notice) {
    pendingNotices.set(sessionId, { message: makeNoticeMessage(notice.content, notice.summary) })
  }

  function recordLastResult(sessionId, run, outcome, analysis, extra = {}) {
    lastResults.set(sessionId, {
      turn: run.turn,
      outcome,
      rounds: run.roundsDone,
      followUpRound: run.followUpRound,
      at: Date.now(),
      reason: extra.reason,
    })
  }

  function finishRun(run, outcome, analysis, extra = {}) {
    const notice = buildNotice({
      outcome,
      turn: run.turn,
      roundNumber: run.roundsDone,
      followUpRound: run.followUpRound,
      maxRounds: config.maxRounds,
      analysis,
      reviewers: run.reviewers.map((reviewer) => ({ key: reviewer.key, route: reviewer.route })),
      reason: extra.reason,
    })
    queueNotice(run.sessionId, notice)
    recordLastResult(run.sessionId, run, outcome, analysis, extra)
    runs.delete(run.sessionId)
  }

  // --- Orchestration -------------------------------------------------------

  function sendFeedback(run, agent, analysis, final, signal) {
    if (signal.aborted) {
      runs.delete(run.sessionId)
      return
    }
    const text = buildFeedbackPrompt({
      roundNumber: run.roundsDone,
      followUpRound: run.followUpRound,
      maxRounds: config.maxRounds,
      analysis,
      final,
    })
    const blockingCount = analysis?.blocking?.length ?? 0
    const summary = final
      ? 'Cross-review reached its limit; unresolved findings are listed.'
      : `Cross-review round ${run.roundsDone}: ${blockingCount} blocking finding(s) to address.`
    const message = makeNoticeMessage(text, summary)
    try {
      agent.steer(message)
    } catch (error) {
      warn(`could not deliver review feedback: ${messageOf(error)}`)
      finishRun(run, final ? 'unresolved' : 'failed', analysis, { reason: `无法把审查意见送回主 Agent: ${messageOf(error)}` })
      return
    }
    if (final) {
      run.phase = 'finishing'
      run.pendingFinal = { analysis }
    } else {
      run.phase = 'awaiting-main'
    }
  }

  async function startReview(agent, turn, signal) {
    const sessionId = agent.session.id
    // A leftover run from an aborted earlier turn must not leak into this one.
    if (runs.has(sessionId)) runs.delete(sessionId)

    const data = extractTurnData(await readSessionEvents(agent.session), turn, {
      includeContext: config.includeContext,
      contextChars: config.contextChars,
      answerChars: config.answerChars,
    })
    if (!data.hasAnswer) return // nothing to review (e.g. tool-only or empty final step)

    const resolved = await resolveReviewers(agent)
    if (signal.aborted) return
    if (resolved.routes.length === 0) {
      const notice = buildNotice({
        outcome: 'skipped',
        turn,
        roundNumber: 0,
        followUpRound: 0,
        maxRounds: config.maxRounds,
        analysis: null,
        reviewers: [],
        reason: resolved.reason,
      })
      queueNotice(sessionId, notice)
      lastResults.set(sessionId, { turn, outcome: 'skipped', rounds: 0, at: Date.now(), reason: resolved.reason })
      return
    }

    const run = {
      sessionId,
      turn,
      randomId: randomUUID().replace(/-/gu, '').slice(0, 8),
      task: data.task,
      context: data.context,
      answer: data.answer,
      reviewers: resolved.routes.map((route, index) => ({
        key: reviewerKey(index),
        route,
        issues: [],
        lastSummary: '',
        roundResult: undefined,
      })),
      followUpRound: 0,
      roundsDone: 0,
      phase: 'reviewing',
      source: resolved.source,
    }
    runs.set(sessionId, run)

    await runReviewRound(run, agent, 0, signal)
    run.roundsDone = 1
    if (signal.aborted) {
      runs.delete(sessionId)
      return
    }
    const analysis = analyzeRound(run.reviewers, config.blockOn)
    const action = nextAction(analysis, run.followUpRound, config.maxRounds)
    if (action === 'finish-failed') {
      finishRun(run, 'failed', analysis)
      return
    }
    if (action === 'finish-converged') {
      finishRun(run, 'approved', analysis)
      return
    }
    sendFeedback(run, agent, analysis, action === 'final-steer', signal)
  }

  async function runFollowUp(run, agent, signal) {
    if (signal.aborted) {
      runs.delete(run.sessionId)
      return
    }
    // The main agent's latest steered step is its point-by-point response and
    // (when it changed the result) the complete revised answer.
    const data = extractTurnData(await readSessionEvents(agent.session), run.turn, {
      includeContext: false,
      answerChars: config.answerChars,
    })
    if (data.hasAnswer) run.answer = data.answer
    run.followUpRound += 1
    run.phase = 'reviewing'

    await runReviewRound(run, agent, run.followUpRound, signal)
    run.roundsDone += 1
    if (signal.aborted) {
      runs.delete(run.sessionId)
      return
    }
    const analysis = analyzeRound(run.reviewers, config.blockOn)
    const action = nextAction(analysis, run.followUpRound, config.maxRounds)
    if (action === 'finish-failed') {
      finishRun(run, 'failed', analysis)
      return
    }
    if (action === 'finish-converged') {
      finishRun(run, 'resolved', analysis)
      return
    }
    sendFeedback(run, agent, analysis, action === 'final-steer', signal)
  }

  ctx.on('agent/turn-stopping', async (payload) => {
    const { agent, turn, signal } = payload ?? {}
    try {
      if (!config.enabled || agent === undefined || typeof turn !== 'number' || signal === undefined) return
      if (!isCrossReviewAgent(agent)) return
      if (!isTreeRoot(agent)) return

      const sessionId = agent.session.id
      let run = runs.get(sessionId)
      if (run !== undefined && run.turn !== turn) {
        // The previous reviewed turn was interrupted or closed differently.
        runs.delete(sessionId)
        run = undefined
      }
      if (run !== undefined) {
        if (run.phase === 'finishing') {
          // The main agent has produced its final answer after the last steer;
          // close the review now and let the turn end without another review.
          const analysis = run.pendingFinal?.analysis
          finishRun(run, 'unresolved', analysis)
          return
        }
        if (run.phase === 'awaiting-main') {
          await runFollowUp(run, agent, signal)
          return
        }
        // phase 'reviewing' cannot be observed while the serial listener is
        // awaiting itself; ignore defensively.
        return
      }
      await startReview(agent, turn, signal)
    } catch (error) {
      // A review failure must never abort or corrupt the user's main turn.
      warn(`turn-stopping handler failed: ${messageOf(error)}`)
      try {
        const sessionId = payload?.agent?.session?.id
        if (typeof sessionId === 'string') runs.delete(sessionId)
      } catch {
        // ignore
      }
    }
  })

  // Inject pending notices only after the turn's driver has left `running`,
  // so an injection can never start an extra model step in the same turn.
  ctx.on('agent/status', (payload) => {
    const { agent, status } = payload ?? {}
    if (status !== 'idle' || agent === undefined) return
    const sessionId = agent.session.id
    const pending = pendingNotices.get(sessionId)
    if (pending === undefined) return
    pendingNotices.delete(sessionId)
    try {
      agent.inject(pending.message)
    } catch (error) {
      warn(`could not inject the review notice: ${messageOf(error)}`)
    }
  })

  ctx.on('agent/disposed', (payload) => {
    const agent = payload?.agent
    const sessionId = agent?.session?.id
    if (typeof sessionId === 'string') {
      runs.delete(sessionId)
      pendingNotices.delete(sessionId)
      lastResults.delete(sessionId)
    }
    if (typeof agent?.id === 'string') {
      reviewerAgentIds.delete(agent.id)
      // The agent-scoped effect unwinds with this Agent; only release our
      // reference so a later plugin unload does not dispose it again.
      reviewerCleanups.delete(agent.id)
    }
  })

  // --- /cross-review command ----------------------------------------------

  async function persistConfig(patch) {
    const entry = ctx.fiber?.entry
    const editor = ctx.get('configEditor')
    if (entry === undefined || editor === undefined) {
      throw new Error('当前 profile 不支持持久化插件配置（缺少 configEditor 或插件 entry）')
    }
    await editor.edit(entry, (current) => ({
      ...(current && typeof current === 'object' ? current : {}),
      ...patch,
    }))
  }

  function statusText(agent) {
    const lines = []
    lines.push(`Cross-Review: ${config.enabled ? '开启' : '关闭'}`)
    lines.push(`模式 preset: ${config.presetId}；委派 provider: ${config.delegationProvider}`)
    if (config.reviewers.length > 0) {
      lines.push(`审阅模型（显式配置）: ${config.reviewers.map(formatRoute).join(', ')}`)
    } else {
      lines.push(`审阅模型: 自动选择（${config.autoSelect ? '开' : '关'}）；建议用 /cross-review set 显式配置`)
    }
    lines.push(`交叉质证轮数上限: ${config.maxRounds}（总审阅轮数 ≤ ${config.maxRounds + 1}）；blockOn: ${config.blockOn.join('/')}；审阅者上限: ${config.maxReviewers}`)
    const main = typeof agent?.model?.current === 'function' ? agent.model.current() : undefined
    if (main !== undefined) lines.push(`主模型: ${formatRoute(main)}`)
    if (main !== undefined && config.reviewers.some((route) => route.provider === main.provider && route.model === main.model)) {
      lines.push('警告: 至少一个审阅模型与主模型相同，交叉审查的独立性会下降。')
    }
    const last = lastResults.get(agent?.session?.id)
    if (last !== undefined) {
      lines.push(`本会话最近一次审查: 回合 ${last.turn} / ${last.outcome} / ${last.rounds} 轮${last.reason ? ` / ${last.reason}` : ''} / ${new Date(last.at).toISOString()}`)
    } else {
      lines.push('本会话尚无审查记录。')
    }
    return lines.join('\n')
  }

  async function modelsText() {
    const llm = ctx.get('llm')
    if (llm === undefined) return { kind: 'error', text: 'LLM 服务不可用，无法列出模型。' }
    const providers = await llm.listProviders()
    const lines = ['可用模型（provider/model）:']
    let total = 0
    let truncated = false
    for (const provider of Array.isArray(providers) ? providers : []) {
      const id = typeof provider === 'string' ? provider : provider?.id
      if (typeof id !== 'string' || id.length === 0) continue
      let models = []
      try {
        models = await llm.listModels(id)
      } catch (error) {
        lines.push(`- ${id}: (模型目录不可用: ${clipText(messageOf(error), 120)})`)
        continue
      }
      const ids = (Array.isArray(models) ? models : []).map((model) => model?.id).filter((v) => typeof v === 'string')
      total += ids.length
      lines.push(`- ${id}: ${ids.length > 0 ? ids.join(', ') : '(没有公布的模型)'}`)
      if (total > 100) {
        lines.push('… (模型列表已截断)')
        truncated = true
        break
      }
    }
    if (!truncated) lines.push('')
    lines.push('用法: /cross-review set provider/model[@effort][, provider/model...]')
    return { kind: 'success', text: lines.join('\n') }
  }

  async function handleCommand(invocation) {
    const agent = invocation.agent
    const raw = typeof invocation.rawInput === 'string' ? invocation.rawInput.trim() : ''
    const head = raw.split(/\s+/u)[0] ?? ''
    const sub = head.toLowerCase()
    const rest = raw.slice(head.length).trim()

    if (sub === '' || sub === 'status') return { kind: 'success', text: statusText(agent) }
    if (sub === 'models') return await modelsText()

    try {
      if (sub === 'set') {
        const routes = parseRouteList(rest, 8)
        if (routes.length === 0) {
          return { kind: 'error', text: `没有解析出合法的 provider/model。\n${COMMAND_USAGE}` }
        }
        await persistConfig({ reviewers: routes })
        return { kind: 'success', text: `已保存审阅模型: ${routes.map(formatRoute).join(', ')}（插件将按新配置重新加载）` }
      }
      if (sub === 'clear') {
        await persistConfig({ reviewers: [] })
        return { kind: 'success', text: '已清空显式审阅模型，后续将按自动选择规则选模型（插件将按新配置重新加载）。' }
      }
      if (sub === 'maxrounds') {
        const n = Number(rest)
        if (!Number.isInteger(n) || n < 0 || n > 5) {
          return { kind: 'error', text: 'maxrounds 需要 0..5 的整数。' }
        }
        await persistConfig({ maxRounds: n })
        return { kind: 'success', text: `已保存交叉质证轮数上限: ${n}（总审阅轮数 ≤ ${n + 1}）` }
      }
      if (sub === 'on' || sub === 'off') {
        const enabled = sub === 'on'
        await persistConfig({ enabled })
        return { kind: 'success', text: `已${enabled ? '开启' : '关闭'} Cross-Review 自动审查。` }
      }
    } catch (error) {
      return { kind: 'error', text: `保存失败: ${messageOf(error)}` }
    }
    return { kind: 'error', text: COMMAND_USAGE }
  }

  ctx.inject(['commands'], (scope) => {
    try {
      scope.effect(() => scope.commands.register({
        name: 'cross-review',
        description: '交叉审查：查看状态，或配置审阅模型与质证轮数',
        input: { hint: '[status|models|set provider/model[,...]|maxrounds N|on|off|clear]' },
        handler: handleCommand,
      }), 'cross-review command')
    } catch (error) {
      warn(`could not register /cross-review command: ${messageOf(error)}`)
    }
  })
}
