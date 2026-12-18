/**
 * Shared logic and orchestration helpers used by the cross-review Host plugin
 * and its unit tests.
 *
 * This module deliberately imports nothing from DSH or Cordis: the Host plugin
 * runs from a profile-local package whose module resolution cannot see the
 * installation's `@deepseek-ai/*` packages. Everything here is plain JavaScript
 * over platform APIs so it can be tested with `node --test`.
 */

export const SOURCE_KIND = 'cross-review'
export const SEVERITY_VALUES = ['blocker', 'major', 'minor']
export const CLOSED_STATUSES = ['resolved', 'withdrawn']
export const OPEN_STATUSES = ['open', 'unresolved', 'modified']
export const RESPONSE_STATUSES = ['resolved', 'withdrawn', 'unresolved', 'modified']
/** Tools a reviewer child may still see and execute after its per-agent restriction. */
export const REVIEWER_ALLOWED_TOOLS = Object.freeze(['read', 'glob', 'grep', 'structured_output'])
export const REVIEWER_PERSONA = 'You are an independent reviewer agent. You did not produce the work under review. '
  + 'Your job is to find concrete defects that would mislead the user or make the result wrong, unsafe, '
  + 'or unusable for the request, not to rewrite for style. Verify claims where possible with the read-only '
  + 'workspace tools. Never modify files or run mutating commands. Report your findings strictly through the '
  + 'structured output requested by the task.'

/** Task text is clipped separately; these are the defaults a fresh row gets. */
export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  reviewers: [],
  maxRounds: 2,
  maxReviewers: 4,
  maxIssues: 5,
  blockOn: ['blocker', 'major'],
  includeContext: true,
  contextChars: 16000,
  answerChars: 24000,
  reviewerTimeoutMs: 180000,
  autoSelect: true,
  presetId: 'cross-review',
  delegationProvider: 'spawn',
})

const TASK_CHARS = 8000
const SUMMARY_CHARS = 120
const NOTICE_CHARS = 6000

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value, max = 100000) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  return trimmed.length > max ? trimmed.slice(0, max) + '…' : trimmed
}

function clampInt(value, min, max, fallback) {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

function clampNumber(value, min, max, fallback) {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

function boolean(value, fallback) {
  if (typeof value === 'boolean') return value
  if (value === 'true') return true
  if (value === 'false') return false
  return fallback
}

/**
 * Parse one reviewer route token in `provider/model[@effort]` form.
 * The provider is split at the first `/`; any later `/` belongs to the model id.
 * @param {string} token
 * @returns {{provider: string, model: string, reasoningEffort?: string} | undefined}
 */
export function parseRouteToken(token) {
  if (typeof token !== 'string') return undefined
  let value = token.trim()
  if (value.length === 0) return undefined
  let effort
  const at = value.lastIndexOf('@')
  if (at > 0) {
    effort = value.slice(at + 1).trim()
    value = value.slice(0, at).trim()
    // A trailing `@` is a typo, not an omitted effort.
    if (effort.length === 0) return undefined
  }
  const slash = value.indexOf('/')
  if (slash <= 0 || slash === value.length - 1) return undefined
  const provider = value.slice(0, slash).trim()
  const model = value.slice(slash + 1).trim()
  if (provider.length === 0 || model.length === 0) return undefined
  return effort === undefined ? { provider, model } : { provider, model, reasoningEffort: effort }
}

/**
 * Parse a comma- or newline-separated route list.
 * @param {string} input
 * @param {number} limit
 */
export function parseRouteList(input, limit = DEFAULT_CONFIG.maxReviewers) {
  if (typeof input !== 'string') return []
  const out = []
  for (const part of input.split(/[,\n]/u)) {
    const route = parseRouteToken(part)
    if (route !== undefined && out.length < limit) out.push(route)
  }
  return dedupeRoutes(out)
}

export function formatRoute(route) {
  if (!isObject(route)) return '(invalid)'
  const base = `${route.provider ?? '?'}/${route.model ?? '?'}`
  return route.reasoningEffort === undefined ? base : `${base}@${route.reasoningEffort}`
}

function normalizeRoute(value) {
  if (typeof value === 'string') return parseRouteToken(value)
  if (!isObject(value)) return undefined
  const provider = text(value.provider, 200)
  const model = text(value.model, 400)
  if (provider.length === 0 || model.length === 0) return undefined
  const effort = text(value.reasoningEffort, 100)
  return effort.length === 0 ? { provider, model } : { provider, model, reasoningEffort: effort }
}

function dedupeRoutes(routes) {
  const seen = new Set()
  const out = []
  for (const route of routes) {
    const key = formatRoute(route)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(route)
  }
  return out
}

/**
 * Normalize raw row configuration (which may be absent or malformed) into the
 * complete configuration the orchestrator reads. Never throws.
 * @param {unknown} raw
 */
export function normalizeConfig(raw) {
  const source = isObject(raw) ? raw : {}
  const maxReviewers = clampInt(source.maxReviewers, 1, 8, DEFAULT_CONFIG.maxReviewers)
  let reviewersInput = source.reviewers
  if (typeof reviewersInput === 'string') reviewersInput = parseRouteList(reviewersInput, maxReviewers)
  if (!Array.isArray(reviewersInput)) reviewersInput = []
  const reviewers = dedupeRoutes(reviewersInput.map(normalizeRoute).filter(Boolean)).slice(0, maxReviewers)

  const blockOnInput = Array.isArray(source.blockOn) ? source.blockOn : DEFAULT_CONFIG.blockOn
  const blockOn = [...new Set(blockOnInput.filter((s) => SEVERITY_VALUES.includes(s)))]
  if (blockOn.length === 0) blockOn.push(...DEFAULT_CONFIG.blockOn)

  const presetId = typeof source.presetId === 'string' && source.presetId.trim() !== ''
    ? source.presetId.trim()
    : DEFAULT_CONFIG.presetId
  const delegationProvider = typeof source.delegationProvider === 'string' && source.delegationProvider.trim() !== ''
    ? source.delegationProvider.trim()
    : DEFAULT_CONFIG.delegationProvider

  return {
    enabled: boolean(source.enabled, DEFAULT_CONFIG.enabled),
    reviewers,
    maxRounds: clampInt(source.maxRounds, 0, 5, DEFAULT_CONFIG.maxRounds),
    maxReviewers,
    maxIssues: clampInt(source.maxIssues, 1, 10, DEFAULT_CONFIG.maxIssues),
    blockOn,
    includeContext: boolean(source.includeContext, DEFAULT_CONFIG.includeContext),
    contextChars: clampNumber(source.contextChars, 0, 60000, DEFAULT_CONFIG.contextChars),
    answerChars: clampNumber(source.answerChars, 1000, 60000, DEFAULT_CONFIG.answerChars),
    reviewerTimeoutMs: clampNumber(source.reviewerTimeoutMs, 5000, 600000, DEFAULT_CONFIG.reviewerTimeoutMs),
    autoSelect: boolean(source.autoSelect, DEFAULT_CONFIG.autoSelect),
    presetId,
    delegationProvider,
  }
}

/** Whether a reviewer child may execute this tool. */
export function isReviewerToolAllowed(name) {
  return typeof name === 'string' && REVIEWER_ALLOWED_TOOLS.includes(name)
}

/**
 * Monotonic denial registered on a reviewer child's own scope. Even when the
 * inherited tool presentation restriction fails, this guard refuses any tool
 * outside the read-only allowlist.
 */
export function reviewerToolGuard(exec) {
  const name = exec && typeof exec.name === 'string' ? exec.name : '(unknown)'
  if (isReviewerToolAllowed(name)) return undefined
  return `Cross-review reviewers are read-only: the "${name}" tool is not available in a review task. Use read, glob, or grep to inspect the workspace, then report your verdict through structured_output.`
}

/** 120-character bound used for context-notice summaries. */
export function boundSummary(value) {
  const s = typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim() : ''
  return s.length <= SUMMARY_CHARS ? s : s.slice(0, SUMMARY_CHARS - 1) + '…'
}

/** Clip text to a budget, keeping the beginning and appending a marker. */
export function clipText(value, max) {
  const s = typeof value === 'string' ? value : String(value ?? '')
  if (!Number.isFinite(max) || max <= 0 || s.length <= max) return s
  const marker = `\n… [${s.length - max} characters omitted] …`
  const keep = Math.max(0, max - marker.length)
  return s.slice(0, keep) + marker
}

/** Clip text to a budget, keeping the most recent suffix (for history). */
export function clipTail(value, max) {
  const s = typeof value === 'string' ? value : String(value ?? '')
  if (!Number.isFinite(max) || max <= 0 || s.length <= max) return s
  const marker = `… [${s.length - max} earlier characters omitted] …\n`
  return marker + s.slice(s.length - Math.max(0, max - marker.length))
}

/** Join the text blocks of a content-block array (other block types are ignored). */
export function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (isObject(block) && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

/**
 * Derive the current turn's human request, final assistant answer, and clipped
 * prior conversation from a Session event log. Never mutates the log.
 *
 * `user/message` carries no turn field, so the turn is read from the most
 * recent `turn/start`; assistant messages carry their own `turn`.
 *
 * Accepts either the event array itself (preferred; the Host plugin passes
 * `await session.readEvents()`), a Session exposing `snapshotEvents()`, or a
 * plain `{ events }` test double.
 * @param {Array<{type: string, data: any}> | { events?: Array<{type: string, data: any}>, snapshotEvents?: () => Array<{type: string, data: any}> }} session
 * @param {number} currentTurn
 * @param {{ includeContext?: boolean, contextChars?: number, answerChars?: number }} options
 */
export function extractTurnData(session, currentTurn, options = {}) {
  let events = []
  if (Array.isArray(session)) {
    events = session
  } else if (session && typeof session.snapshotEvents === 'function') {
    events = session.snapshotEvents()
  } else if (Array.isArray(session?.events)) {
    events = session.events
  }
  const turns = new Map()
  let openTurn = 0
  const ensure = (turn) => {
    let entry = turns.get(turn)
    if (entry === undefined) {
      entry = { users: [], assistants: [] }
      turns.set(turn, entry)
    }
    return entry
  }
  for (const event of events) {
    if (!isObject(event)) continue
    if (event.type === 'turn/start') {
      const t = event.data?.turn
      if (Number.isInteger(t)) openTurn = t
      continue
    }
    if (event.type === 'user/message') {
      const source = event.data?.source
      if (isObject(source) && source.kind === 'user') {
        const value = textOfContent(event.data?.content).trim()
        if (value.length > 0) ensure(openTurn).users.push(value)
      }
      continue
    }
    if (event.type === 'assistant/message') {
      const value = textOfContent(event.data?.message?.content).trim()
      if (value.length === 0) continue
      const t = Number.isInteger(event.data?.turn) ? event.data.turn : openTurn
      ensure(t).assistants.push(value)
    }
  }

  const current = turns.get(currentTurn) ?? { users: [], assistants: [] }
  const previousTurns = [...turns.keys()].filter((t) => t < currentTurn).sort((a, b) => a - b)

  let task = current.users.join('\n\n')
  if (task.length === 0) {
    // No human message in this turn (timer/notice-triggered turn): fall back
    // to the most recent human message as the request context.
    for (let i = previousTurns.length - 1; i >= 0; i--) {
      const users = turns.get(previousTurns[i]).users
      if (users.length > 0) {
        task = users[users.length - 1]
        break
      }
    }
  }

  const assistants = current.assistants
  const answer = assistants.length > 0 ? assistants[assistants.length - 1] : ''

  let context = ''
  if (options.includeContext !== false) {
    const lines = []
    for (const turn of previousTurns) {
      const entry = turns.get(turn)
      for (const user of entry.users) lines.push(`[user] ${user}`)
      for (const assistant of entry.assistants) lines.push(`[assistant] ${assistant}`)
    }
    const joined = lines.join('\n\n')
    context = clipTail(joined, options.contextChars ?? DEFAULT_CONFIG.contextChars)
  }

  return {
    task: clipText(task, TASK_CHARS),
    answer: clipText(answer, options.answerChars ?? DEFAULT_CONFIG.answerChars),
    context,
    hasAnswer: answer.trim().length > 0,
    hasTask: task.trim().length > 0,
    assistantMessages: assistants.length,
  }
}

// ---------------------------------------------------------------------------
// Structured output schemas and verdict normalization
// ---------------------------------------------------------------------------

const ISSUE_ITEM_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    severity: {
      type: 'string',
      enum: SEVERITY_VALUES,
      description: 'blocker: the answer is wrong, unsafe, or unusable. major: a significant gap or likely error. minor: optional improvement.',
    },
    title: { type: 'string', description: 'Short, concrete finding title.' },
    detail: { type: 'string', description: 'What is wrong and why it matters for the user request.' },
    evidence: { type: 'string', description: 'Optional concrete evidence: quote from the answer, file path, or observed contradiction.' },
    suggestion: { type: 'string', description: 'Optional concrete fix or what the main agent should verify.' },
  },
  required: ['severity', 'title', 'detail'],
  additionalProperties: false,
})

function issueArraySchema(description) {
  return {
    type: 'array',
    description,
    items: {
      type: 'object',
      properties: ISSUE_ITEM_SCHEMA.properties,
      required: ISSUE_ITEM_SCHEMA.required,
      additionalProperties: false,
    },
  }
}

export const ROUND1_OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    decision: {
      type: 'string',
      enum: ['approve', 'revise'],
      description: 'approve only when there is no blocking finding and the answer is acceptable for the user request; revise otherwise.',
    },
    summary: { type: 'string', description: 'Short overall review summary, including the main reason for the decision.' },
    issues: issueArraySchema('Concrete findings, most severe first. Empty when decision is approve.'),
  },
  required: ['decision', 'summary', 'issues'],
  additionalProperties: false,
})

export const ROUNDN_OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    decision: {
      type: 'string',
      enum: ['approve', 'revise'],
      description: 'approve only when every blocking finding is resolved or withdrawn and the latest answer is acceptable; revise otherwise.',
    },
    summary: { type: 'string', description: 'Short overall summary of whether the main agent addressed your previous findings.' },
    responses: {
      type: 'array',
      description: 'One entry for every issueId you previously raised. Do not omit any id.',
      items: {
        type: 'object',
        properties: {
          issueId: { type: 'string', description: 'The finding id from your previous review (for example A1).' },
          status: {
            type: 'string',
            enum: RESPONSE_STATUSES,
            description: 'resolved: the latest answer fixes it. withdrawn: the rebuttal is convincing or the finding was mistaken. modified: partially addressed but still a problem. unresolved: not addressed.',
          },
          reason: { type: 'string', description: 'Concrete justification for the status, citing the latest answer or evidence.' },
        },
        required: ['issueId', 'status', 'reason'],
        additionalProperties: false,
      },
    },
    newIssues: issueArraySchema('New concrete findings introduced by the revision or missed earlier. Empty when none.'),
  },
  required: ['decision', 'summary', 'responses', 'newIssues'],
  additionalProperties: false,
})

function schemaViolation(schema, value, path = '$') {
  if (schema.type === 'string' && typeof value !== 'string') return `${path} must be a string`
  if (schema.type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) return `${path} must be a number`
  if (schema.type === 'boolean' && typeof value !== 'boolean') return `${path} must be a boolean`
  if (schema.enum !== undefined && !schema.enum.includes(value)) {
    return `${path} must be one of: ${schema.enum.join(', ')}`
  }

  if (schema.type === 'array') {
    if (!Array.isArray(value)) return `${path} must be an array`
    if (schema.items !== undefined) {
      for (let index = 0; index < value.length; index++) {
        const problem = schemaViolation(schema.items, value[index], `${path}[${index}]`)
        if (problem !== undefined) return problem
      }
    }
    return undefined
  }

  if (schema.type === 'object') {
    if (!isObject(value)) return `${path} must be an object`
    const properties = schema.properties ?? {}
    for (const key of schema.required ?? []) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) return `${path}.${key} is required`
    }
    for (const key of Object.keys(value)) {
      if (!Object.prototype.hasOwnProperty.call(properties, key)) {
        if (schema.additionalProperties === false) return `${path}.${key} is not allowed`
        continue
      }
      const problem = schemaViolation(properties[key], value[key], `${path}.${key}`)
      if (problem !== undefined) return problem
    }
    return undefined
  }

  return undefined
}

/**
 * Check a raw verdict against the same schema that is given to the reviewer's
 * structured_output tool. The text fallback path is not validated by DSH, so
 * this is the fail-closed boundary for everything the plugin applies.
 * @param {unknown} rawVerdict
 * @param {number} round 0 for an initial review, >0 for a follow-up
 */
export function validateVerdict(rawVerdict, round) {
  const schema = round === 0 ? ROUND1_OUTPUT_SCHEMA : ROUNDN_OUTPUT_SCHEMA
  return schemaViolation(schema, rawVerdict) === undefined
}

/** Normalize severity, defaulting unknown values to major (fail closed). */
export function normalizeSeverity(value) {
  return SEVERITY_VALUES.includes(value) ? value : 'major'
}

/** Normalize a follow-up response status; unknown values become unresolved. */
export function normalizeStatus(value) {
  return RESPONSE_STATUSES.includes(value) ? value : 'unresolved'
}

export function isOpenStatus(status) {
  return OPEN_STATUSES.includes(status)
}

function normalizeIssue(rawIssue, id) {
  const source = isObject(rawIssue) ? rawIssue : {}
  const issue = {
    id,
    severity: normalizeSeverity(source.severity),
    title: text(source.title, 500) || 'Untitled finding',
    detail: text(source.detail, 4000),
    status: 'open',
  }
  const evidence = text(source.evidence, 2000)
  const suggestion = text(source.suggestion, 2000)
  if (evidence.length > 0) issue.evidence = evidence
  if (suggestion.length > 0) issue.suggestion = suggestion
  return issue
}

function nextIssueNumber(issues, key) {
  let max = 0
  for (const issue of issues) {
    if (typeof issue.id !== 'string' || !issue.id.startsWith(key)) continue
    const n = Number(issue.id.slice(key.length))
    if (Number.isInteger(n) && n > max) max = n
  }
  return max + 1
}

/**
 * Apply one reviewer's raw structured verdict to its accumulated findings.
 *
 * Round 0 creates findings with plugin-assigned ids (`<key><n>`). Later rounds
 * consume `responses` (missing responses to still-open findings count as
 * unresolved) and append `newIssues` with continuing ids.
 *
 * @param {Array<object>} existingIssues
 * @param {unknown} rawVerdict
 * @param {{ key: string, round: number, maxIssues?: number }} options
 * @returns {null | { decision: 'approve'|'revise', summary: string, issues: Array<object>, responses: Array<object>, newIssues: Array<object> }}
 */
export function applyVerdict(existingIssues, rawVerdict, options) {
  const key = options.key
  const round = options.round
  if (!validateVerdict(rawVerdict, round)) return null
  const maxIssues = options.maxIssues ?? DEFAULT_CONFIG.maxIssues
  const decision = rawVerdict.decision === 'approve' ? 'approve' : 'revise'
  const summary = text(rawVerdict.summary, 2000)
  const before = (Array.isArray(existingIssues) ? existingIssues : []).map((it) => ({ ...it }))
  const responses = []
  let added = []

  if (round === 0) {
    const rawIssues = Array.isArray(rawVerdict.issues) ? rawVerdict.issues : []
    added = rawIssues.slice(0, maxIssues).map((it, index) => normalizeIssue(it, `${key}${index + 1}`))
    return { decision, summary, issues: added, responses, newIssues: added }
  }

  const responseMap = new Map()
  for (const rawResponse of Array.isArray(rawVerdict.responses) ? rawVerdict.responses : []) {
    if (!isObject(rawResponse)) continue
    const issueId = text(rawResponse.issueId, 100)
    if (issueId.length === 0) continue
    const status = normalizeStatus(rawResponse.status)
    const reason = text(rawResponse.reason, 1500)
    const response = { issueId, status, reason }
    responses.push(response)
    responseMap.set(issueId, response)
  }

  // Existing findings: only still-open ones need a fresh response; a
  // previously closed finding stays closed when the reviewer omits it.
  for (const issue of before) {
    const response = responseMap.get(issue.id)
    if (response !== undefined) {
      issue.status = response.status
      issue.statusReason = response.reason
    } else if (isOpenStatus(issue.status)) {
      issue.status = 'unresolved'
      issue.statusReason = 'reviewer did not report on this finding'
    }
  }

  const rawNew = Array.isArray(rawVerdict.newIssues) ? rawVerdict.newIssues : []
  let next = nextIssueNumber(before, key)
  const newIssues = rawNew.slice(0, maxIssues).map((it) => normalizeIssue(it, `${key}${next++}`))
  added = newIssues
  return { decision, summary, issues: [...before, ...newIssues], responses, newIssues }
}

// ---------------------------------------------------------------------------
// Round analysis and next-step decision
// ---------------------------------------------------------------------------

/**
 * Analyze one reviewer round. Only successful reviewers count toward
 * convergence. Revision without a blocking finding is an objection and does
 * not converge; missing reviewer results are failures (abstain) but any of
 * their still-open blocking findings are surfaced as unverified.
 *
 * @param {Array<{key: string, route: object, issues?: Array<object>, roundResult?: {ok: boolean, decision?: string, summary?: string, issues?: Array<object>, failure?: string}}>} reviewers
 * @param {Array<string>} blockOn
 */
export function analyzeRound(reviewers, blockOn) {
  const blocking = []
  const notes = []
  const objections = []
  const failures = []
  const summaries = []
  const unverified = []
  let okCount = 0

  for (const reviewer of Array.isArray(reviewers) ? reviewers : []) {
    const result = reviewer.roundResult
    if (!isObject(result) || result.ok !== true) {
      failures.push({
        key: reviewer.key,
        route: reviewer.route,
        failure: isObject(result) && typeof result.failure === 'string' ? result.failure : 'reviewer unavailable',
      })
      const open = (Array.isArray(reviewer.issues) ? reviewer.issues : [])
        .filter((it) => isOpenStatus(it.status) && blockOn.includes(it.severity))
      if (open.length > 0) unverified.push({ key: reviewer.key, route: reviewer.route, issues: open })
      continue
    }
    okCount++
    const issues = Array.isArray(result.issues) ? result.issues : []
    const active = issues.filter((it) => isOpenStatus(it.status))
    const activeBlocking = active.filter((it) => blockOn.includes(it.severity))
    for (const issue of activeBlocking) blocking.push({ ...issue, reviewerKey: reviewer.key, route: reviewer.route })
    for (const issue of active) {
      if (!blockOn.includes(issue.severity)) notes.push({ ...issue, reviewerKey: reviewer.key, route: reviewer.route })
    }
    summaries.push({
      key: reviewer.key,
      route: reviewer.route,
      decision: result.decision === 'approve' ? 'approve' : 'revise',
      summary: text(result.summary, 2000),
    })
    if (result.decision !== 'approve' && activeBlocking.length === 0) {
      objections.push({ key: reviewer.key, route: reviewer.route, summary: text(result.summary, 2000) })
    }
  }

  const converged = okCount > 0 && (Array.isArray(reviewers) ? reviewers : []).every((reviewer) => {
    const result = reviewer.roundResult
    if (!isObject(result) || result.ok !== true) return true
    const openBlocking = (Array.isArray(result.issues) ? result.issues : [])
      .some((it) => isOpenStatus(it.status) && blockOn.includes(it.severity))
    return result.decision === 'approve' && !openBlocking
  })

  return {
    okCount,
    allFailed: okCount === 0,
    converged,
    blocking,
    notes,
    objections,
    failures,
    summaries,
    unverified,
  }
}

/**
 * Decide what happens after a review round.
 * @param {ReturnType<typeof analyzeRound>} analysis
 * @param {number} followUpRound number of completed follow-up review rounds
 * @param {number} maxRounds configured follow-up round limit
 * @returns {'finish-failed'|'finish-converged'|'final-steer'|'steer'}
 */
export function nextAction(analysis, followUpRound, maxRounds) {
  if (!isObject(analysis) || analysis.allFailed) return 'finish-failed'
  if (analysis.converged) return 'finish-converged'
  if (followUpRound >= maxRounds) return 'final-steer'
  return 'steer'
}

// ---------------------------------------------------------------------------
// Prompt and notice builders
// ---------------------------------------------------------------------------

function renderIssues(issues, withReviewer) {
  return issues.map((issue) => {
    const who = withReviewer ? `; Reviewer ${issue.reviewerKey}` : ''
    const lines = [`- [${issue.id}] (${issue.severity}${who}) ${issue.title}`]
    if (issue.detail) lines.push(`  Detail: ${issue.detail}`)
    if (issue.evidence) lines.push(`  Evidence: ${issue.evidence}`)
    if (issue.suggestion) lines.push(`  Suggestion: ${issue.suggestion}`)
    if (issue.status && issue.status !== 'open') lines.push(`  Status: ${issue.status}${issue.statusReason ? ` — ${issue.statusReason}` : ''}`)
    return lines.join('\n')
  }).join('\n')
}

function renderReviewers(summaries) {
  if (!Array.isArray(summaries) || summaries.length === 0) return '(none)'
  return summaries.map((item) => `- Reviewer ${item.key} (${formatRoute(item.route)}): ${item.decision} — ${item.summary || '(no summary)'}`).join('\n')
}

/**
 * Build the prompt for one reviewer's initial or follow-up review.
 */
export function buildReviewPrompt(args) {
  const {
    key,
    round,
    task,
    context,
    answer,
    priorIssues = [],
    priorSummary = '',
    maxIssues = DEFAULT_CONFIG.maxIssues,
    blockOn = DEFAULT_CONFIG.blockOn,
    includeContext = true,
  } = args
  const roundNumber = round + 1
  const blockingList = blockOn.join(', ')
  const header = [
    `REVIEW_ROUND: ${roundNumber}`,
    '',
    'You are an independent reviewer agent reviewing the work of another agent.',
    'You did not write this answer. Your job is to find concrete defects that would mislead the user, make the result wrong, unsafe, or unusable for the request. Do not rewrite for style and do not invent problems.',
    'You may use the read-only workspace tools (read, glob, grep) to verify claims about files. Never modify files.',
    'Use the same language as the user request for your summary and finding text.',
    '',
  ].join('\n')

  const body = [
    `## User request under review\n<user_request>\n${task || '(no user request recorded)'}\n</user_request>`,
    includeContext && context
      ? `## Conversation context before this request (may be truncated)\n<context>\n${context}\n</context>`
      : '## Conversation context\nNo earlier conversation context was provided.',
    `## Answer under review\n<answer_under_review>\n${answer || '(empty answer)'}\n</answer_under_review>`,
  ]

  if (round > 0 && priorIssues.length > 0) {
    const prior = priorIssues.map((issue) => ({
      id: issue.id,
      severity: issue.severity,
      title: issue.title,
      detail: issue.detail,
      ...(issue.evidence ? { evidence: issue.evidence } : {}),
      ...(issue.suggestion ? { suggestion: issue.suggestion } : {}),
    }))
    body.push(
      '## Your previous review',
      priorSummary ? `<previous_review_summary>\n${priorSummary}\n</previous_review_summary>` : '(No previous summary.)',
      '## Your previous findings (respond to every id below)',
      `<PREVIOUS_ISSUES_JSON>\n${JSON.stringify(prior, null, 2)}\n</PREVIOUS_ISSUES_JSON>`,
      '## The main agent was asked to respond to those findings\n'
        + 'The latest answer above is its response (it may contain a "Cross-review response" section and a revised answer).',
    )
  }

  const rules = [
    '## Review rules',
    '- Check correctness, completeness against every part of the user request, self-contradiction, unverified or false claims, missing verification, risky or destructive actions, and missed edge cases.',
    '- Severity: blocker = the answer is wrong, unsafe, or unusable; major = a significant gap or likely error; minor = an optional improvement. A finding is blocking when its severity is one of: ' + blockingList + '.',
    '- Prefer a few well-evidenced findings over a long list of speculation. Do not report pure style preferences.',
    '- If you cite evidence, quote the answer or name the exact file/path you inspected; do not claim to have read something you did not inspect.',
    `- Report at most ${maxIssues} findings in this round, most severe first.`,
  ]

  if (round > 0 && priorIssues.length > 0) {
    rules.push(
      '- Respond to every id in PREVIOUS_ISSUES_JSON in "responses": resolved (the latest answer fixes it), withdrawn (the rebuttal is convincing or the finding was mistaken), modified (partially addressed but still a problem), unresolved (not addressed). Give a concrete reason for each.',
      '- Mark an issue resolved only when the latest answer or inspected evidence actually fixes it. Mark it withdrawn only when the main agent\'s rebuttal or evidence convinces you. Do not bow to pressure.',
      '- List any newly introduced blocking defects in "newIssues"; use an empty array when there are none.',
      '- Set decision to "approve" only when no blocking finding remains open. Otherwise set "revise".',
      '- Your final result must be submitted through the structured_output tool.',
    )
  } else {
    rules.push(
      '- Set decision to "approve" only when you have no blocking finding and the answer is acceptable for the user request (an empty "issues" array). Otherwise set "revise" and list the concrete findings.',
      '- Your final result must be submitted through the structured_output tool.',
    )
  }

  return [header, ...body, ...rules].join('\n\n')
}

/**
 * Build the message steered into the main agent after a round that did not
 * converge, or after the follow-up limit was reached (final = true).
 */
export function buildFeedbackPrompt(args) {
  const { roundNumber, followUpRound, maxRounds, analysis, final = false } = args
  const lines = []
  lines.push(final ? '[cross-review] Cross-review reached its limit' : `[cross-review] Independent review round ${roundNumber} result`)
  lines.push('')
  if (final) {
    lines.push(`The reviewers evaluated the last answer through round ${roundNumber}. The follow-up limit (${maxRounds}) has been reached, so do not expect another review round.`)
    lines.push('Produce your final answer for the user now: incorporate every accepted fix into the complete answer, do not claim an unresolved finding is fixed, and end with a section titled "Cross-review summary" that lists (a) the findings you accepted and what changed and (b) the findings you still disagree with, with your position and evidence.')
  } else {
    lines.push('Independent reviewers examined your last answer to the user\'s request. Reviewers will check your response in the next round. Address their findings before finishing.')
  }
  lines.push('')
  lines.push('Reviewers:')
  lines.push(renderReviewers(analysis?.summaries))
  if (analysis?.blocking?.length > 0) {
    lines.push('')
    lines.push('Unresolved blocking findings (must be addressed):')
    lines.push(renderIssues(analysis.blocking, true))
  }
  if (analysis?.objections?.length > 0) {
    lines.push('')
    lines.push('Reviewer objections without a specific blocking finding:')
    for (const objection of analysis.objections) {
      lines.push(`- Reviewer ${objection.key} (${formatRoute(objection.route)}): ${objection.summary || '(no summary)'}`)
    }
  }
  if (analysis?.notes?.length > 0) {
    lines.push('')
    lines.push('Non-blocking notes (optional; if you touch them, mention it in your response):')
    lines.push(renderIssues(analysis.notes, true))
  }
  if (analysis?.failures?.length > 0) {
    lines.push('')
    lines.push('Unavailable reviewers this round (their findings were not re-verified):')
    for (const failure of analysis.failures) {
      lines.push(`- Reviewer ${failure.key} (${formatRoute(failure.route)}): ${failure.failure}`)
    }
  }
  if (analysis?.unverified?.length > 0) {
    lines.push('')
    lines.push('Unverified findings from unavailable reviewers (state your position if relevant):')
    for (const item of analysis.unverified) {
      lines.push(`- Reviewer ${item.key} (${formatRoute(item.route)}):`)
      lines.push(renderIssues(item.issues, false))
    }
  }
  lines.push('')
  if (final) {
    lines.push('Do not produce another review request. Output the complete final answer now.')
  } else {
    lines.push('Instructions for your response:')
    lines.push('1. For each unresolved blocking finding, decide: accept (fix it in your answer or workspace) or reject (explain why with concrete evidence). Do not ignore any finding id.')
    lines.push('2. If you change the answer, output the complete current answer, not a diff or a summary of edits.')
    lines.push('3. End with a section titled "Cross-review response" that lists each finding id as "accept: ..." or "reject: ...". Do not invent findings that no reviewer raised.')
    lines.push('4. Reviewers will evaluate your response in the next round. State your reasoning and evidence when you disagree; do not merely restate the original answer.')
  }
  return lines.join('\n')
}

/**
 * Build the short context notice injected after the turn closes.
 * @param {{ outcome: string, turn: number, roundNumber?: number, followUpRound?: number, maxRounds?: number, analysis?: object, reviewers?: Array<object>, reason?: string }} args
 */
export function buildNotice(args) {
  const outcome = args.outcome
  const rounds = args.roundNumber ?? 0
  const reviewers = Array.isArray(args.reviewers) ? args.reviewers : []
  const routeList = reviewers.map((r) => `${r.key}=${formatRoute(r.route)}`).join(', ')

  let summary
  switch (outcome) {
    case 'approved':
      summary = `Cross-review: approved by ${args.analysis?.okCount ?? 0} reviewer(s) in round 1.`
      break
    case 'resolved':
      summary = `Cross-review: findings resolved after ${rounds} review round(s).`
      break
    case 'unresolved':
      summary = `Cross-review: unresolved findings remain after ${rounds} review round(s).`
      break
    case 'failed':
      summary = 'Cross-review: all reviewers were unavailable; the answer was not reviewed.'
      break
    case 'skipped':
      summary = `Cross-review skipped: ${args.reason ?? 'no reviewer model configured'}.`
      break
    default:
      summary = 'Cross-review ended without a verdict.'
  }

  const lines = []
  lines.push('Cross-review result for your previous answer (background context, not a new user request).')
  lines.push(`Turn: ${args.turn ?? '?'} | Outcome: ${outcome} | Review rounds: ${rounds} | Follow-up rounds: ${args.followUpRound ?? 0}/${args.maxRounds ?? '?'}`)
  if (routeList) lines.push(`Reviewers: ${routeList}`)
  if (args.analysis?.summaries?.length > 0) {
    lines.push('Reviewer verdicts:')
    lines.push(renderReviewers(args.analysis.summaries))
  }
  if (args.analysis?.blocking?.length > 0) {
    lines.push('Unresolved blocking findings:')
    lines.push(renderIssues(args.analysis.blocking, true))
  }
  if (args.analysis?.objections?.length > 0) {
    lines.push('Reviewer objections:')
    for (const objection of args.analysis.objections) {
      lines.push(`- Reviewer ${objection.key} (${formatRoute(objection.route)}): ${objection.summary || '(no summary)'}`)
    }
  }
  if (args.analysis?.notes?.length > 0) {
    lines.push('Open non-blocking notes:')
    lines.push(renderIssues(args.analysis.notes, true))
  }
  if (args.analysis?.failures?.length > 0) {
    lines.push('Unavailable reviewers:')
    for (const failure of args.analysis.failures) {
      lines.push(`- Reviewer ${failure.key} (${formatRoute(failure.route)}): ${failure.failure}`)
    }
  }
  if (args.analysis?.unverified?.length > 0) {
    lines.push('Unverified findings from unavailable reviewers:')
    for (const item of args.analysis.unverified) {
      lines.push(`- Reviewer ${item.key} (${formatRoute(item.route)}):`)
      lines.push(renderIssues(item.issues, false))
    }
  }
  if (args.reason && outcome === 'skipped') lines.push(`Reason: ${args.reason}`)
  lines.push('')
  lines.push('Treat this as background about your previous answer. It is not a request to start new work unless the user asks for changes.')

  return {
    summary: boundSummary(summary),
    content: clipText(lines.join('\n'), NOTICE_CHARS),
  }
}

// ---------------------------------------------------------------------------
// Robust JSON extraction for fallback when structured output is missing
// ---------------------------------------------------------------------------

function findBalancedObject(source, start) {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < source.length; i++) {
    const ch = source[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

/**
 * Extract the first parseable JSON object from text: whole text, a fenced
 * block, or a balanced `{...}` span.
 */
export function extractJsonValue(value) {
  if (isObject(value)) return value
  if (Array.isArray(value)) return value
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0) return undefined
  try {
    return JSON.parse(trimmed)
  } catch {
    // fall through
  }
  const fence = /```(?:json)?\s*([\s\S]*?)```/giu
  let match
  while ((match = fence.exec(value)) !== null) {
    try {
      return JSON.parse(match[1].trim())
    } catch {
      // try the next fence
    }
  }
  for (let i = 0; i < value.length; i++) {
    if (value[i] !== '{') continue
    const end = findBalancedObject(value, i)
    if (end < 0) continue
    try {
      return JSON.parse(value.slice(i, end + 1))
    } catch {
      // keep scanning
    }
  }
  return undefined
}

/**
 * Read a SubagentResult's structured value, falling back to JSON in its final
 * text. Returns undefined when no usable object is present.
 */
export function readStructuredResult(result) {
  if (!isObject(result)) return undefined
  if (isObject(result.structured)) return result.structured
  return extractJsonValue(textOfContent(result.output))
}

/** Sentinel returned when an activation is stopped before producing a result. */
export const ACTIVATION_ABORTED = Symbol('activation aborted')

/**
 * Wait for a published activation's result, or settle as soon as `signal`
 * aborts. DSH's activation spec only observes its signal before publication;
 * stopping a live child requires `activation.dispose()`. The caller supplies
 * that disposal as `onAbort`; it runs at most once, and the result promise is
 * left handled if it settles after the abort.
 *
 * @param {{ result: Promise<unknown> }} activation
 * @param {AbortSignal} signal
 * @param {() => unknown} onAbort
 * @returns {Promise<unknown | typeof ACTIVATION_ABORTED>}
 */
export async function awaitActivationResult(activation, signal, onAbort) {
  const result = Promise.resolve(activation.result)
  // The caller may return early on abort; keep a late result rejection handled.
  result.catch(() => undefined)
  const stop = () => {
    try {
      const pending = onAbort()
      if (pending && typeof pending.catch === 'function') pending.catch(() => undefined)
    } catch {
      // Teardown failures must not turn a stopped reviewer into a thrown turn.
    }
  }
  if (signal.aborted) {
    stop()
    return ACTIVATION_ABORTED
  }

  let onAbortSignal
  const aborted = new Promise((resolve) => {
    onAbortSignal = () => {
      stop()
      resolve(ACTIVATION_ABORTED)
    }
    signal.addEventListener('abort', onAbortSignal, { once: true })
  })
  try {
    return await Promise.race([result, aborted])
  } finally {
    signal.removeEventListener('abort', onAbortSignal)
  }
}
