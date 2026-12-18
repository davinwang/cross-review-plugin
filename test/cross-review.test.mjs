import test from 'node:test'
import assert from 'node:assert/strict'

import {
  ACTIVATION_ABORTED,
  DEFAULT_CONFIG,
  REVIEWER_ALLOWED_TOOLS,
  ROUND1_OUTPUT_SCHEMA,
  ROUNDN_OUTPUT_SCHEMA,
  analyzeRound,
  applyVerdict,
  awaitActivationResult,
  boundSummary,
  buildFeedbackPrompt,
  buildNotice,
  buildReviewPrompt,
  extractJsonValue,
  extractTurnData,
  formatRoute,
  isReviewerToolAllowed,
  nextAction,
  normalizeConfig,
  parseRouteList,
  parseRouteToken,
  readStructuredResult,
  reviewerToolGuard,
  validateVerdict,
} from '../lib/cross-review.js'

test('parseRouteToken splits provider at the first slash and keeps model slashes', () => {
  assert.deepEqual(parseRouteToken('deepseek-account/deepseek-flash'), {
    provider: 'deepseek-account',
    model: 'deepseek-flash',
  })
  assert.deepEqual(parseRouteToken('example-provider/[cloud]glm-5.3-flash@high'), {
    provider: 'example-provider',
    model: '[cloud]glm-5.3-flash',
    reasoningEffort: 'high',
  })
  assert.deepEqual(parseRouteToken('openrouter/vendor/model-1'), {
    provider: 'openrouter',
    model: 'vendor/model-1',
  })
  assert.equal(parseRouteToken('no-slash'), undefined)
  assert.equal(parseRouteToken('/missing-provider'), undefined)
  assert.equal(parseRouteToken('missing-model/'), undefined)
  assert.equal(parseRouteToken('provider/model@'), undefined)
})

test('parseRouteList accepts comma lists, dedupes, and respects the limit', () => {
  const routes = parseRouteList('p1/m1, p2/m2, p1/m1, p3/m3@low', 2)
  assert.deepEqual(routes, [
    { provider: 'p1', model: 'm1' },
    { provider: 'p2', model: 'm2' },
  ])
})

test('normalizeConfig applies defaults and clamps malformed input', () => {
  const defaults = normalizeConfig(undefined)
  assert.equal(defaults.enabled, true)
  assert.equal(defaults.maxRounds, 2)
  assert.deepEqual(defaults.blockOn, ['blocker', 'major'])
  assert.equal(defaults.presetId, 'cross-review')
  assert.deepEqual(defaults.reviewers, [])

  const custom = normalizeConfig({
    enabled: false,
    reviewers: ['p1/m1@high', { provider: 'p2', model: 'm2' }, { provider: '', model: 'bad' }, 'p1/m1@high'],
    maxRounds: 99,
    maxReviewers: 99,
    maxIssues: 0,
    blockOn: ['major', 'bogus'],
    contextChars: -5,
    answerChars: 10,
    reviewerTimeoutMs: 1,
    autoSelect: false,
    presetId: ' my-preset ',
  })
  assert.equal(custom.enabled, false)
  assert.deepEqual(custom.reviewers, [
    { provider: 'p1', model: 'm1', reasoningEffort: 'high' },
    { provider: 'p2', model: 'm2' },
  ])
  assert.equal(custom.maxRounds, 5)
  assert.equal(custom.maxReviewers, 8)
  assert.equal(custom.maxIssues, 1)
  assert.deepEqual(custom.blockOn, ['major'])
  assert.equal(custom.contextChars, 0)
  assert.equal(custom.answerChars, 1000)
  assert.equal(custom.reviewerTimeoutMs, 5000)
  assert.equal(custom.autoSelect, false)
  assert.equal(custom.presetId, 'my-preset')

  const badBlockers = normalizeConfig({ blockOn: ['bogus'] })
  assert.deepEqual(badBlockers.blockOn, DEFAULT_CONFIG.blockOn)
})

test('extractTurnData takes the current human request and the last assistant text only', () => {
  const session = {
    events: [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'first question' }] } },
      { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'first answer' }] } } },
      { type: 'turn/end', data: { turn: 1 } },
      { type: 'turn/start', data: { turn: 2 } },
      { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'current question' }] } },
      { type: 'user/message', data: { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'system context' }] } },
      {
        type: 'assistant/message',
        data: {
          turn: 2,
          message: { content: [{ type: 'text', text: 'draft answer' }, { type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }] },
        },
      },
      {
        type: 'user/message',
        data: {
          source: { kind: 'cross-review', form: 'notice', summary: 'review feedback' },
          content: [{ type: 'text', text: 'review feedback that must not become the task' }],
        },
      },
      { type: 'assistant/message', data: { turn: 2, message: { content: [{ type: 'text', text: 'final answer' }] } } },
    ],
  }
  const data = extractTurnData(session, 2, { includeContext: true, contextChars: 5000, answerChars: 5000 })
  assert.equal(data.task, 'current question')
  assert.equal(data.answer, 'final answer')
  assert.equal(data.hasAnswer, true)
  assert.match(data.context, /\[user\] first question/)
  assert.match(data.context, /\[assistant\] first answer/)
  assert.doesNotMatch(data.context, /system context/)
  assert.doesNotMatch(data.task, /review feedback/)
  assert.doesNotMatch(data.answer, /review feedback/)
})

test('extractTurnData falls back to the previous human request when the turn has none', () => {
  const session = {
    events: [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'original request' }] } },
      { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'done' }] } } },
      { type: 'turn/start', data: { turn: 2 } },
      { type: 'assistant/message', data: { turn: 2, message: { content: [{ type: 'text', text: 'timer follow-up' }] } } },
    ],
  }
  const data = extractTurnData(session, 2, { includeContext: false })
  assert.equal(data.task, 'original request')
  assert.equal(data.answer, 'timer follow-up')
  assert.equal(data.context, '')
})

test('extractTurnData reports no answer for a tool-only turn and clips long text', () => {
  const long = 'x'.repeat(9000)
  const session = {
    events: [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: long }] } },
      { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'tool-call', id: 'c', name: 'read', arguments: '{}' }] } } },
    ],
  }
  const data = extractTurnData(session, 1, { answerChars: 1000 })
  assert.equal(data.hasAnswer, false)
  assert.equal(data.answer, '')
  assert.ok(data.answer.length <= 1000)
  assert.ok(data.task.length <= 8000 + 100)
  // The task keeps the beginning and carries an omission marker.
  assert.match(data.task, /characters omitted/)
})

test('applyVerdict assigns stable ids, tracks responses, and continues new ids', () => {
  const first = applyVerdict([], {
    decision: 'revise',
    summary: 'needs work',
    issues: [
      { severity: 'blocker', title: 'wrong total', detail: '2+2 is not 5', suggestion: 'fix it', evidence: 'answer says 5' },
      { severity: 'minor', title: 'style', detail: 'optional' },
    ],
  }, { key: 'A', round: 0, maxIssues: 5 })
  assert.ok(first)
  assert.deepEqual(first.issues.map((issue) => issue.id), ['A1', 'A2'])
  assert.equal(first.issues[0].status, 'open')
  assert.equal(first.issues[0].severity, 'blocker')

  const second = applyVerdict(first.issues, {
    decision: 'revise',
    summary: 'one fixed, one new',
    responses: [
      { issueId: 'A1', status: 'resolved', reason: 'changed to 4' },
    ],
    newIssues: [
      { severity: 'major', title: 'new regression', detail: 'something else broke' },
    ],
  }, { key: 'A', round: 1, maxIssues: 5 })
  const byId = Object.fromEntries(second.issues.map((issue) => [issue.id, issue]))
  assert.equal(byId.A1.status, 'resolved')
  // Missing response for a still-open finding is unresolved.
  assert.equal(byId.A2.status, 'unresolved')
  assert.equal(byId.A2.statusReason, 'reviewer did not report on this finding')
  assert.equal(byId.A3.severity, 'major')
  assert.equal(byId.A3.status, 'open')
  assert.deepEqual(second.newIssues.map((issue) => issue.id), ['A3'])

  // A closed finding stays closed when a later follow-up omits it.
  const third = applyVerdict(second.issues, {
    decision: 'approve',
    summary: 'all good',
    responses: [
      { issueId: 'A3', status: 'resolved', reason: 'fixed' },
      { issueId: 'A2', status: 'withdrawn', reason: 'not a real issue' },
    ],
    newIssues: [],
  }, { key: 'A', round: 2, maxIssues: 5 })
  const later = Object.fromEntries(third.issues.map((issue) => [issue.id, issue]))
  assert.equal(later.A1.status, 'resolved')
  assert.equal(later.A2.status, 'withdrawn')
  assert.equal(later.A3.status, 'resolved')
})

test('validateVerdict enforces the schema for the reviewer round', () => {
  const validRound1 = {
    decision: 'revise',
    summary: 'summary',
    issues: [{ severity: 'blocker', title: 'title', detail: 'detail', evidence: 'evidence', suggestion: 'suggestion' }],
  }
  const validRoundN = {
    decision: 'approve',
    summary: 'summary',
    responses: [{ issueId: 'A1', status: 'resolved', reason: 'fixed' }],
    newIssues: [],
  }

  assert.equal(validateVerdict(validRound1, 0), true)
  assert.equal(validateVerdict(validRoundN, 1), true)
  assert.equal(validateVerdict(validRound1, 1), false)
  assert.equal(validateVerdict(validRoundN, 0), false)

  for (const invalid of [
    null,
    [],
    'nope',
    { decision: 'approve' },
    { decision: 'approve', summary: '', issues: 'not-an-array' },
    { decision: 'approve', summary: '', issues: [{ severity: 'blocker', title: 'title' }] },
    { decision: 'approve', summary: '', issues: [{ severity: 'critical', title: 'title', detail: 'detail' }] },
    { decision: 'approve', summary: '', issues: [], extra: true },
  ]) {
    assert.equal(validateVerdict(invalid, 0), false, JSON.stringify(invalid))
  }
  assert.equal(validateVerdict({
    ...validRoundN,
    responses: [{ issueId: 'A1', status: 'maybe', reason: 'reason' }],
  }, 1), false)
  assert.equal(validateVerdict({
    ...validRoundN,
    newIssues: [{ severity: 'blocker', title: 'title', detail: 'detail', evidence: 5 }],
  }, 1), false)
})

test('applyVerdict rejects verdicts that do not match the round schema', () => {
  assert.equal(applyVerdict([], null, { key: 'A', round: 0 }), null)
  assert.equal(applyVerdict([], 'nope', { key: 'A', round: 0 }), null)

  const first = applyVerdict([], {
    decision: 'revise',
    summary: '',
    issues: [{ severity: 'major', title: '', detail: '' }],
  }, { key: 'B', round: 0 })
  assert.equal(first.decision, 'revise')
  assert.equal(first.issues[0].severity, 'major')
  assert.equal(first.issues[0].title, 'Untitled finding')
  assert.equal(first.issues[0].id, 'B1')

  assert.equal(applyVerdict(first.issues, {
    decision: 'revise',
    summary: '',
    responses: [{ issueId: 'B1', status: 'probably-fine', reason: 'meh' }],
    newIssues: [],
  }, { key: 'B', round: 1 }), null)

  // The text fallback is not validated by DSH. A partial JSON verdict must not
  // become an approval just because it parsed.
  const fallback = readStructuredResult({
    output: [{ type: 'text', text: 'The review could not complete. {"decision":"approve"}' }],
  })
  assert.deepEqual(fallback, { decision: 'approve' })
  assert.equal(applyVerdict([], fallback, { key: 'A', round: 0 }), null)
})

test('applyVerdict accepts a complete verdict parsed from the text fallback', () => {
  const fallback = readStructuredResult({
    output: [{
      type: 'text',
      text: '```json\n{"decision":"revise","summary":"needs work","issues":[{"severity":"major","title":"gap","detail":"missing test"}]}\n```',
    }],
  })
  const applied = applyVerdict([], fallback, { key: 'A', round: 0, maxIssues: 5 })
  assert.equal(applied.decision, 'revise')
  assert.deepEqual(applied.issues.map((issue) => issue.id), ['A1'])
})

test('awaitActivationResult stops a published activation when its signal aborts', async () => {
  const controller = new AbortController()
  let disposed = 0
  const pending = awaitActivationResult(
    { result: new Promise(() => {}) },
    controller.signal,
    () => { disposed += 1 },
  )
  controller.abort()
  assert.equal(await pending, ACTIVATION_ABORTED)
  assert.equal(disposed, 1)
})

test('awaitActivationResult disposes immediately for an already-aborted signal', async () => {
  const controller = new AbortController()
  controller.abort()
  let disposed = 0
  const outcome = await awaitActivationResult(
    { result: new Promise(() => {}) },
    controller.signal,
    () => { disposed += 1 },
  )
  assert.equal(outcome, ACTIVATION_ABORTED)
  assert.equal(disposed, 1)
})

test('awaitActivationResult handles a late result rejection after an early abort', async () => {
  const controller = new AbortController()
  controller.abort()
  let disposed = 0
  const outcome = await awaitActivationResult(
    { result: Promise.reject(new Error('late reviewer failure')) },
    controller.signal,
    () => { disposed += 1 },
  )
  assert.equal(outcome, ACTIVATION_ABORTED)
  assert.equal(disposed, 1)
  await new Promise((resolve) => setImmediate(resolve))
})

test('awaitActivationResult returns a completed result without disposing', async () => {
  const controller = new AbortController()
  let disposed = 0
  const outcome = await awaitActivationResult(
    { result: Promise.resolve('done') },
    controller.signal,
    () => { disposed += 1 },
  )
  assert.equal(outcome, 'done')
  controller.abort()
  assert.equal(disposed, 0)
})

test('analyzeRound converges only when every responding reviewer approves without open blocking findings', () => {
  const route = { provider: 'p', model: 'm' }
  const blockingIssue = { id: 'A1', severity: 'blocker', status: 'open', title: 't', detail: 'd' }
  const minorIssue = { id: 'A2', severity: 'minor', status: 'open', title: 'm', detail: 'd' }

  const approveWithBlocking = analyzeRound([{
    key: 'A', route, issues: [blockingIssue],
    roundResult: { ok: true, decision: 'approve', summary: 'ok', issues: [blockingIssue] },
  }], ['blocker', 'major'])
  assert.equal(approveWithBlocking.converged, false)
  assert.equal(approveWithBlocking.blocking.length, 1)

  const reviseWithoutBlocking = analyzeRound([{
    key: 'A', route, issues: [minorIssue],
    roundResult: { ok: true, decision: 'revise', summary: 'still want changes', issues: [minorIssue] },
  }], ['blocker', 'major'])
  assert.equal(reviseWithoutBlocking.converged, false)
  assert.equal(reviseWithoutBlocking.objections.length, 1)
  assert.equal(reviseWithoutBlocking.notes.length, 1)

  const approved = analyzeRound([{
    key: 'A', route, issues: [minorIssue],
    roundResult: { ok: true, decision: 'approve', summary: 'ok', issues: [minorIssue] },
  }], ['blocker', 'major'])
  assert.equal(approved.converged, true)

  const allFailed = analyzeRound([{
    key: 'A', route, issues: [blockingIssue],
    roundResult: { ok: false, failure: 'timeout' },
  }], ['blocker', 'major'])
  assert.equal(allFailed.allFailed, true)
  assert.equal(allFailed.converged, false)
  assert.equal(allFailed.failures.length, 1)
  assert.equal(allFailed.unverified.length, 1)
  assert.equal(allFailed.unverified[0].issues[0].id, 'A1')

  // One reviewer approves, the other fails: the successful reviewer decides
  // convergence, while the failed one's open blocking issue is unverified.
  const partial = analyzeRound([
    { key: 'A', route, issues: [], roundResult: { ok: true, decision: 'approve', summary: 'ok', issues: [] } },
    { key: 'B', route, issues: [blockingIssue], roundResult: { ok: false, failure: 'rate limit' } },
  ], ['blocker', 'major'])
  assert.equal(partial.converged, true)
  assert.equal(partial.failures.length, 1)
  assert.equal(partial.unverified.length, 1)
})

test('nextAction enforces the round limit and terminal outcomes', () => {
  const converged = analyzeRound([
    { key: 'A', route: {}, roundResult: { ok: true, decision: 'approve', summary: '', issues: [] } },
  ], ['blocker', 'major'])
  const notConverged = analyzeRound([
    {
      key: 'A', route: {},
      roundResult: { ok: true, decision: 'revise', summary: '', issues: [{ id: 'A1', severity: 'blocker', status: 'open' }] },
    },
  ], ['blocker', 'major'])
  const failed = analyzeRound([{ key: 'A', route: {}, roundResult: { ok: false, failure: 'x' } }], ['blocker', 'major'])

  assert.equal(nextAction(converged, 0, 2), 'finish-converged')
  assert.equal(nextAction(failed, 0, 2), 'finish-failed')
  assert.equal(nextAction(notConverged, 0, 0), 'final-steer')
  assert.equal(nextAction(notConverged, 0, 2), 'steer')
  assert.equal(nextAction(notConverged, 1, 1), 'final-steer')
  assert.equal(nextAction(notConverged, 2, 2), 'final-steer')
  assert.equal(nextAction(notConverged, 1, 2), 'steer')
})

test('prompt builders include the answer, prior issue ids, and protocol requirements', () => {
  const round0 = buildReviewPrompt({
    key: 'A', round: 0, task: 'summarize the file', context: 'prior context', answer: 'the answer',
    maxIssues: 5, blockOn: ['blocker', 'major'], includeContext: true,
  })
  assert.match(round0, /REVIEW_ROUND: 1/)
  assert.match(round0, /<answer_under_review>\nthe answer/)
  assert.match(round0, /structured_output/)
  assert.doesNotMatch(round0, /PREVIOUS_ISSUES_JSON/)

  const priorIssues = [{ id: 'A1', severity: 'blocker', title: 'wrong', detail: 'bad', status: 'open' }]
  const followUp = buildReviewPrompt({
    key: 'A', round: 1, task: 'summarize the file', context: '', answer: 'revised answer',
    priorIssues, priorSummary: 'needs work', maxIssues: 5, blockOn: ['blocker', 'major'], includeContext: false,
  })
  assert.match(followUp, /REVIEW_ROUND: 2/)
  assert.match(followUp, /PREVIOUS_ISSUES_JSON/)
  assert.match(followUp, /"id": "A1"/)
  assert.match(followUp, /revised answer/)
  assert.match(followUp, /No earlier conversation context was provided/)
})

test('feedback prompts list blocking findings and switch to final-summary instructions', () => {
  const analysis = analyzeRound([{
    key: 'A',
    route: { provider: 'p', model: 'm' },
    roundResult: {
      ok: true,
      decision: 'revise',
      summary: 'fix the number',
      issues: [
        { id: 'A1', severity: 'blocker', status: 'open', title: 'wrong total', detail: '2+2 is 4' },
        { id: 'A2', severity: 'minor', status: 'open', title: 'style note', detail: 'optional' },
      ],
    },
  }], ['blocker', 'major'])

  const regular = buildFeedbackPrompt({ roundNumber: 1, followUpRound: 0, maxRounds: 2, analysis, final: false })
  assert.match(regular, /Cross-review response/)
  assert.match(regular, /A1/)
  assert.match(regular, /wrong total/)
  assert.match(regular, /style note/)
  assert.doesNotMatch(regular, /reached its limit/)

  const final = buildFeedbackPrompt({ roundNumber: 3, followUpRound: 2, maxRounds: 2, analysis, final: true })
  assert.match(final, /reached its limit/)
  assert.match(final, /Cross-review summary/)
  assert.match(final, /do not expect another review/i)
})

test('notices stay bounded and report the outcome', () => {
  const analysis = analyzeRound([
    {
      key: 'A',
      route: { provider: 'p', model: 'm' },
      roundResult: {
        ok: true,
        decision: 'approve',
        summary: 'looks right',
        issues: [],
      },
    },
  ], ['blocker', 'major'])
  const notice = buildNotice({
    outcome: 'approved', turn: 3, roundNumber: 1, followUpRound: 0, maxRounds: 2,
    analysis, reviewers: [{ key: 'A', route: { provider: 'p', model: 'm' } }],
  })
  assert.ok(notice.summary.length <= 120)
  assert.match(notice.summary, /approved/)
  assert.match(notice.content, /Cross-review result/)
  assert.match(notice.content, /not a new user request/)

  const longReason = 'r'.repeat(300)
  const skipped = buildNotice({
    outcome: 'skipped', turn: 1, roundNumber: 0, followUpRound: 0, maxRounds: 2,
    analysis: null, reviewers: [], reason: longReason,
  })
  assert.ok(skipped.summary.length <= 120)
  assert.equal(boundSummary('a '.repeat(200)).length, 120)
})

test('JSON extraction handles fences, prose, and nested braces in strings', () => {
  assert.deepEqual(extractJsonValue('{"a":1}'), { a: 1 })
  assert.deepEqual(extractJsonValue('prefix\n```json\n{"decision":"approve","issues":[]}\n```\nsuffix'), {
    decision: 'approve',
    issues: [],
  })
  assert.deepEqual(extractJsonValue('the answer is {"text":"a } brace","nested":{"b":2}} done'), {
    text: 'a } brace',
    nested: { b: 2 },
  })
  assert.equal(extractJsonValue('no json here'), undefined)
  assert.equal(extractJsonValue('{"broken": '), undefined)
})

test('readStructuredResult prefers structured data and falls back to final text', () => {
  assert.deepEqual(readStructuredResult({ structured: { decision: 'approve' }, output: [] }), { decision: 'approve' })
  assert.deepEqual(readStructuredResult({
    structured: undefined,
    output: [{ type: 'text', text: '```json\n{"decision":"revise","summary":"x","issues":[]}\n```' }],
  }), { decision: 'revise', summary: 'x', issues: [] })
  assert.equal(readStructuredResult({ output: [{ type: 'text', text: 'not json' }] }), undefined)
})

test('schemas are object-rooted and use only the documented subset', () => {
  for (const schema of [ROUND1_OUTPUT_SCHEMA, ROUNDN_OUTPUT_SCHEMA]) {
    assert.equal(schema.type, 'object')
    assert.equal(schema.additionalProperties, false)
    assert.ok(Array.isArray(schema.required))
  }
  assert.equal(ROUND1_OUTPUT_SCHEMA.properties.issues.items.properties.severity.enum.includes('blocker'), true)
  assert.deepEqual(ROUNDN_OUTPUT_SCHEMA.properties.responses.items.properties.status.enum, ['resolved', 'withdrawn', 'unresolved', 'modified'])
})

test('formatRoute round-trips effort and model slashes', () => {
  assert.equal(formatRoute({ provider: 'p', model: 'vendor/m' }), 'p/vendor/m')
  assert.equal(formatRoute({ provider: 'p', model: 'm', reasoningEffort: 'high' }), 'p/m@high')
})

test('reviewer allowlist keeps only read-only tools and structured reporting', () => {
  assert.deepEqual([...REVIEWER_ALLOWED_TOOLS], ['read', 'glob', 'grep', 'structured_output'])
  for (const name of ['read', 'glob', 'grep', 'structured_output']) {
    assert.equal(isReviewerToolAllowed(name), true)
    assert.equal(reviewerToolGuard({ name }), undefined)
  }
  for (const name of ['write', 'edit', 'bash', 'pwsh', 'subagent', 'subagent_fork', 'run_code', 'skill', 'write_file']) {
    assert.equal(isReviewerToolAllowed(name), false)
    const denial = reviewerToolGuard({ name })
    assert.equal(typeof denial, 'string')
    assert.match(denial, /read-only/u)
    assert.match(denial, new RegExp(name))
  }
  assert.match(reviewerToolGuard({}), /\(unknown\)/u)
})
