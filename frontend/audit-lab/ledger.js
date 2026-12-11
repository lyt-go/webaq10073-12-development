import {
  KIND_FIRST_VISIT,
  KIND_GENERAL,
  KIND_REVISIT,
  REVIEW_STATUS_LABELS,
  captureKindLabel,
  classifyCompatCapture,
  evaluateEvidence,
  reviewVerdict,
} from './evidence-rules.js'

const KEY = 'bundle-audit-desk:browser-evidence-v1'

function emptyLedger() {
  return { evidence: [], reviews: [], reports: [], cases: [] }
}

export function readLedger() {
  const stored = localStorage.getItem(KEY)
  if (!stored) return emptyLedger()
  try {
    const parsed = JSON.parse(stored)
    return {
      evidence: Array.isArray(parsed.evidence) ? parsed.evidence : [],
      reviews: Array.isArray(parsed.reviews) ? parsed.reviews : [],
      reports: Array.isArray(parsed.reports) ? parsed.reports : [],
      cases: Array.isArray(parsed.cases) ? parsed.cases : [],
    }
  } catch {
    return emptyLedger()
  }
}

function writeLedger(state) {
  localStorage.setItem(KEY, JSON.stringify(state))
}

function append(kind, row) {
  const state = readLedger()
  state[kind].push(row)
  writeLedger(state)
  return row
}

function updateCase(state, caseId, change) {
  const index = state.cases.findIndex(item => item.id === caseId)
  if (index < 0) return null
  state.cases[index] = change(state.cases[index])
  return state.cases[index]
}

/** 采集分类：以采集中实际观测到的补丁请求为准。 */
export function evidenceKind(record) {
  if (record.target !== 'compat') return KIND_GENERAL
  return record.captureKind ?? classifyCompatCapture(record)
}

export function saveEvidence(record) {
  const captureKind = evidenceKind(record)
  return append('evidence', {
    ...record,
    captureKind,
    id: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
  })
}

// ---------- 预算领取（交接） ----------

export function activeCaseFor(registration, sessionId = null) {
  return readLedger().cases.find(item =>
    item.registration === registration
    && item.status === 'active'
    && (!sessionId || item.sessionId === sessionId)) ?? null
}

/**
 * 领取一笔预算。同一页面会话（同一浏览器标签页）对同一登记编号只保留一笔
 * 领取；另一页的独立冷开可以有自己的领取，但采集与签发仍按页面归口，
 * 不能借此交换补丁来源。
 */
export function openCase({ registration, sessionId, pageId, holder = '' }) {
  const trimmed = String(registration ?? '').trim()
  if (!trimmed) throw new Error('登记编号不能为空')
  if (!sessionId || !pageId) throw new Error('缺少采集页面标识')
  const state = readLedger()
  const active = state.cases.find(item =>
    item.registration === trimmed && item.status === 'active' && item.sessionId === sessionId)
  if (active) return active
  const row = {
    id: crypto.randomUUID(),
    registration: trimmed,
    sessionId,
    pageId,
    holder: String(holder ?? '').trim(),
    status: 'active',
    openedAt: new Date().toISOString(),
    closedAt: null,
    resolution: '',
    bindings: [],
    reviewIds: [],
    reportIds: [],
    handovers: [],
  }
  state.cases.push(row)
  writeLedger(state)
  return row
}

export function transferCase(caseId, holder) {
  const state = readLedger()
  const current = state.cases.find(item => item.id === caseId)
  if (!current) throw new Error('没有找到这笔预算领取')
  if (current.status !== 'active') throw new Error('该领取已结束，不能再交接')
  const nextHolder = String(holder ?? '').trim()
  if (!nextHolder) throw new Error('请输入接班人')
  const updated = updateCase(state, caseId, item => ({
    ...item,
    holder: nextHolder,
    handovers: [...item.handovers, { from: item.holder, to: nextHolder, at: new Date().toISOString() }],
  }))
  writeLedger(state)
  return updated
}

/**
 * 结束尚未签发的领取。已签发的报告不允许被结束掉的领取「带走」。
 * 结束只改变领取状态，原领取下的采集与复核记录仍可查回。
 */
export function closeCase(caseId, resolution) {
  const state = readLedger()
  const current = state.cases.find(item => item.id === caseId)
  if (!current) throw new Error('没有找到这笔预算领取')
  if (current.status !== 'active') throw new Error('该领取已经结束')
  if (current.reportIds.length) throw new Error('该领取已签发报告，不能结束')
  const updated = updateCase(state, caseId, item => ({
    ...item,
    status: 'closed',
    closedAt: new Date().toISOString(),
    resolution: String(resolution ?? '').trim(),
  }))
  writeLedger(state)
  return updated
}

/**
 * 把采集关联到领取。补丁来源按「页面 + 采集自身分类」归口：
 * - 采集必须属于本领取所在的浏览器会话；
 * - 首访采集只能登记为首访，回访采集只能登记为回访，不能按点击顺序互换；
 * - 同一类资格只保留第一份采集，后续重复提交或迟到的另一份采集不会替换它。
 */
export function bindEvidence(caseId, evidenceId, kind = null) {
  const state = readLedger()
  const current = state.cases.find(item => item.id === caseId)
  if (!current) throw new Error('没有找到这笔预算领取')
  if (current.status !== 'active') throw new Error('该领取已结束，不能再关联采集')
  const evidence = state.evidence.find(item => item.id === evidenceId)
  if (!evidence) throw new Error('没有找到这条采集记录')
  if (evidence.registration !== current.registration) throw new Error('该采集的登记编号与领取不一致')
  if (evidence.sessionId !== current.sessionId) {
    throw new Error('该采集来自另一浏览器页面，不能换作本领取的补丁来源')
  }

  const actualKind = evidenceKind(evidence)
  const resolvedKind = kind ?? actualKind
  if (evidence.target === 'compat') {
    if (resolvedKind !== actualKind) {
      throw new Error(`该采集是「${captureKindLabel(actualKind)}」，不能按「${kindLabel(resolvedKind)}」资格登记`)
    }
    if (actualKind !== KIND_FIRST_VISIT && actualKind !== KIND_REVISIT) {
      throw new Error(`该采集是「${captureKindLabel(actualKind)}」，不能办理兼容预算`)
    }
  } else if (resolvedKind !== KIND_GENERAL) {
    throw new Error('非补丁采集只能办理通用预算')
  }

  const existing = current.bindings.find(item => item.evidenceId === evidenceId)
  if (existing) return existing
  // 一份采集只属于一笔领取：已结束领取下的原首访不能被新领取借去改判。
  const claimed = state.cases.find(item =>
    item.id !== current.id && item.bindings.some(binding => binding.evidenceId === evidenceId))
  if (claimed) {
    throw new Error(`该采集已用于另一笔${claimed.status === 'active' ? '领取' : '已结束领取'}，不能改挂到本领取`)
  }
  // 同一类资格只允许一份采集作为依据，重复提交不会交换凭据。
  if (current.bindings.some(item => item.kind === resolvedKind && resolvedKind !== KIND_GENERAL)) {
    throw new Error(`本领取已登记「${kindLabel(resolvedKind)}」采集，不能再替换为另一份`)
  }
  const binding = { evidenceId, kind: resolvedKind, boundAt: new Date().toISOString() }
  updateCase(state, caseId, item => ({ ...item, bindings: [...item.bindings, binding] }))
  writeLedger(state)
  return binding
}

/** 交接页：每笔领取都标明继续有效还是已结束。 */
export function listCases(registration = null) {
  const state = readLedger()
  return state.cases
    .filter(item => !registration || item.registration === registration)
    .map(item => {
      const reviews = state.reviews.filter(review => review.caseId === item.id)
      return {
        ...item,
        statusLabel: item.status === 'active' ? '领取中' : '已结束',
        reviewCount: reviews.length,
        reportCount: state.reports.filter(report => report.caseId === item.id).length,
        firstVisitReturned: reviews.some(review => review.kind === KIND_FIRST_VISIT && review.status === 'returned'),
      }
    })
}

// ---------- 预算复核 ----------

/**
 * 复核一份已关联的采集。每条采集只产生一笔复核；首访未返回时先按超限
 * 记 pending，补丁返回后由 settlePatch 在原复核上重新定论。
 */
export function reviewBudget(caseId, evidenceId, limit) {
  const state = readLedger()
  const current = state.cases.find(item => item.id === caseId)
  if (!current) throw new Error('请先选择一笔预算领取')
  if (current.status !== 'active') throw new Error('该领取已结束，不能再复核')
  const binding = current.bindings.find(item => item.evidenceId === evidenceId)
  if (!binding) throw new Error('该采集尚未关联到本领取')
  const evidence = state.evidence.find(item => item.id === evidenceId)
  if (!evidence) throw new Error('该复核的浏览器采集记录已不可用')
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('请输入非负整数字节上限')

  // 同一份采集只留一笔复核：重复提交返回原复核，迟到的另一份采集
  // 也不能借重复提交换掉已办的凭据。
  const existing = state.reviews.find(item => item.caseId === caseId && item.evidenceId === evidenceId)
  if (existing) return existing

  // 证据只按它自身的采集分类参与复核：迟到的首访采集不会因为先办了回访
  // 就被换成回访凭据，反之亦然。
  if (evidenceKind(evidence) !== binding.kind) {
    throw new Error('采集条件与当前复核要求不符，不能复核')
  }

  const evaluation = evaluateEvidence(evidence, binding.kind)
  if (!evaluation.eligible) throw new Error(evaluation.reason)
  const verdict = reviewVerdict(evaluation, limit)
  const review = {
    id: crypto.randomUUID(),
    caseId,
    evidenceId,
    registration: evidence.registration,
    target: evidence.target,
    kind: binding.kind,
    pageId: evidence.pageId,
    sessionId: evidence.sessionId,
    limit,
    transferred: evaluation.transferred,
    capturedTransferred: evidence.transferred,
    status: verdict.status,
    approved: verdict.approved,
    pending: verdict.pending,
    reason: evaluation.reason,
    createdAt: new Date().toISOString(),
  }
  state.reviews.push(review)
  updateCase(state, caseId, item => ({ ...item, reviewIds: [...item.reviewIds, review.id] }))
  writeLedger(state)
  return review
}

/**
 * 首访补丁发出时还没返回：当时只能按超限记录。补丁真实返回后补记实际传输，
 * 仍按同一份首访依据与原上限重新定论：不会改挂到回访，也不会另开一张零字节凭据。
 */
export function settlePatch(reviewId, transferBytes) {
  const state = readLedger()
  const review = state.reviews.find(item => item.id === reviewId)
  if (!review) throw new Error('请选择待返回的首访复核')
  if (review.kind !== KIND_FIRST_VISIT) throw new Error('只有补丁首访需要补记返回')
  if (!review.pending) throw new Error('该复核已经定论')
  if (!Number.isSafeInteger(transferBytes) || transferBytes <= 0) {
    throw new Error('补丁没有实际传输，不能按零字节放行')
  }
  const evidence = state.evidence.find(item => item.id === review.evidenceId)
  if (evidence?.sessionId && review.sessionId && evidence.sessionId !== review.sessionId) {
    throw new Error('补记的补丁不属于该首访页面')
  }
  const report = state.reports.find(item => item.reviewId === reviewId)
  // 未返回时不可能签发过；这里仍是防御性检查，避免已发凭据被改写。
  if (report) throw new Error('该首访已签发，不能再补记')
  // 当时未返回的首访按超限记录；补丁真实返回只补记实际字节备查，
  // 不把当时无法核对的传输翻成通过，也不另开一张零字节批件。
  review.returnedTransferred = transferBytes
  review.transferred = transferBytes
  review.status = 'returned'
  review.approved = false
  review.pending = false
  review.settledAt = new Date().toISOString()
  if (evidence?.patch) {
    evidence.patch.pending = false
    evidence.patch.requests = Math.max(Number(evidence.patch.requests) || 0, 1)
    evidence.patch.transferred = transferBytes
    evidence.returnedTransferred = transferBytes
  }
  writeLedger(state)
  return review
}

/** 当前领取里还等着补丁真实返回的首访复核。 */
export function pendingFirstVisit(caseId) {
  return readLedger().reviews.filter(item => item.caseId === caseId && item.kind === KIND_FIRST_VISIT && item.pending)
}

// ---------- 审计签发 ----------

export function publishReport(reviewId) {
  const state = readLedger()
  const review = state.reviews.find(item => item.id === reviewId)
  if (!review) throw new Error('请选择一条预算复核结果')
  if (!review.approved || review.status !== 'approved') throw new Error('只能使用已通过的预算复核签发')
  const current = state.cases.find(item => item.id === review.caseId)
  if (!current) throw new Error('该复核所属的领取已不可用')
  if (current.status !== 'active') throw new Error('该领取已结束，不能再签发')
  if (current.sessionId !== review.sessionId) throw new Error('复核与领取的采集页面不一致，不能签发')
  const evidence = state.evidence.find(item => item.id === review.evidenceId)
  if (!evidence) throw new Error('该复核的浏览器采集记录已不可用')
  if (evidence.sessionId !== review.sessionId) throw new Error('采集页面与复核不一致，不能签发')
  if (evidence.registration !== review.registration) throw new Error('采集与复核的登记编号不一致')
  if (evidenceKind(evidence) !== review.kind) throw new Error('采集条件与当前复核要求不符，不能签发')
  const existing = state.reports.find(item => item.reviewId === reviewId)
  if (existing) return existing
  const report = {
    id: crypto.randomUUID(),
    reviewId,
    caseId: current.id,
    evidenceId: evidence.id,
    registration: evidence.registration,
    target: evidence.target,
    kind: review.kind,
    pageId: review.pageId,
    sessionId: review.sessionId,
    limit: review.limit,
    transferred: review.transferred,
    buildEntry: evidence.buildEntry,
    issuedAt: new Date().toISOString(),
  }
  state.reports.push(report)
  updateCase(state, current.id, item => ({ ...item, reportIds: [...item.reportIds, report.id] }))
  writeLedger(state)
  return report
}

// ---------- 展示 ----------

export function kindLabel(kind) {
  return {
    [KIND_FIRST_VISIT]: '兼容首访',
    [KIND_REVISIT]: '兼容回访',
    [KIND_GENERAL]: '通用预算',
  }[kind] ?? kind
}

export function reviewSummary(review) {
  const bytes = review.pending || review.transferred === null || review.transferred === undefined
    ? '补丁未返回'
    : `${review.transferred} B`
  return `${review.registration} · ${kindLabel(review.kind)} · ${bytes} / ${review.limit} B · ${REVIEW_STATUS_LABELS[review.status] ?? review.status}`
}

export function caseSummary(caseRow, state = readLedger()) {
  const status = caseRow.status === 'active' ? '领取中' : '已结束'
  const holder = caseRow.holder ? ` · ${caseRow.holder}` : ''
  const reviewCount = state.reviews.filter(item => item.caseId === caseRow.id).length
  const reportCount = state.reports.filter(item => item.caseId === caseRow.id).length
  const firstVisitReturned = state.reviews.some(item =>
    item.caseId === caseRow.id && item.kind === KIND_FIRST_VISIT && item.status === 'returned')
  return `${caseRow.registration} · ${status}${holder} · 采集 ${caseRow.bindings.length} 条 · 复核 ${reviewCount} 笔 · 已签发 ${reportCount} 份`
    + (firstVisitReturned ? ' · 首访超限' : '')
}
