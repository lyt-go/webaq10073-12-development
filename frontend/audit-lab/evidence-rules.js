// 兼容预算资格判定。
//
// 首访预算只能用「新浏览器页面里实际发生的补丁传输」判定：页面此前没有补丁条目，
// 并且本次采集窗口内确实发出了补丁请求、拿回了补丁响应。
// 回访预算则相反：同一页面会话里补丁早已加载，本次采集窗口内不得出现新的补丁请求。
// 两种资格互不替代，同一份采集只能用于它自身条件对应的那一类预算。
// 报告只采纳「采集条件与当前复核要求相符」的证据。

export const KIND_FIRST_VISIT = 'first-visit'
export const KIND_REVISIT = 'revisit'
export const KIND_GENERAL = 'general'

export const KIND_LABELS = {
  [KIND_FIRST_VISIT]: '兼容首访',
  [KIND_REVISIT]: '兼容回访',
  [KIND_GENERAL]: '通用预算',
}

export const CAPTURE_KIND_LABELS = {
  [KIND_FIRST_VISIT]: '补丁首访',
  [KIND_REVISIT]: '零新增回访',
  'patch-refresh': '补丁重载',
  'no-patch': '未取得补丁',
  [KIND_GENERAL]: '普通采集',
}

export const REVIEW_STATUS_LABELS = {
  approved: '通过',
  returned: '超限退回',
  pending: '补丁未返回（按超限记录）',
  ineligible: '资格不符',
  invalid: '上限无效',
}

export function captureKindLabel(kind) {
  return CAPTURE_KIND_LABELS[kind] ?? '未分类采集'
}

function fail(reason) {
  return { eligible: false, approvable: false, transferred: null, pending: false, reason }
}

/**
 * 兼容补丁采集的分类。
 * @param {object} input
 * @param {boolean} input.hadPatchBefore 该页面在本次采集之前是否已有补丁条目
 * @param {object} input.patch 本次采集窗口内的补丁请求统计
 */
export function classifyCompatCapture({ hadPatchBefore, patch }) {
  if (!hadPatchBefore && (patch?.pending || (Number(patch?.requests) || 0) > 0)) return KIND_FIRST_VISIT
  if (hadPatchBefore && !patch?.pending && (Number(patch?.requests) || 0) === 0) return KIND_REVISIT
  if (hadPatchBefore) return 'patch-refresh'
  return 'no-patch'
}

/**
 * 判断一份采集能否作为指定资格的预算依据。
 * @param {object} evidence 采集记录
 * @param {string} kind KIND_FIRST_VISIT | KIND_REVISIT | KIND_GENERAL
 */
export function evaluateEvidence(evidence, kind) {
  if (!evidence) return fail('没有采集记录')

  if (kind === KIND_GENERAL) {
    if (evidence.target === 'compat') {
      return fail('补丁验证采集必须选择兼容首访或兼容回访资格，不能按通用预算办理')
    }
    return { eligible: true, approvable: true, transferred: Number(evidence.transferred) || 0, pending: false, reason: '' }
  }

  if (kind !== KIND_FIRST_VISIT && kind !== KIND_REVISIT) return fail('未知的预算资格')
  if (evidence.target !== 'compat') return fail('兼容首访与回访预算只适用于补丁验证采集')

  const patch = evidence.patch
  if (!patch) return fail('该采集没有记录补丁请求，无法判定兼容预算')

  if (kind === KIND_FIRST_VISIT) {
    if (evidence.captureKind !== KIND_FIRST_VISIT) {
      return fail('该采集不是新浏览器页面上的补丁首访，不能办理首访预算')
    }
    if (patch.hadPatchBefore) return fail('该页面此前已经加载过补丁，不属于首访')
    if (!patch.applicable) return fail('该采集没有记录补丁请求，无法判定首访传输')
    // 补丁已出网但还没返回：不能按 0 B 放行，先记超限，等真实返回后可补记。
    if (patch.pending) {
      return { eligible: true, approvable: false, transferred: null, pending: true, reason: '补丁已发出但尚未返回，首访按超限记录' }
    }
    if (!(Number(patch.requests) > 0)) return fail('首访采集窗口内没有发生补丁请求')
    // 请求虽已结束，但没有任何实际传输（例如命中缓存）：同样不能按 0 B 放行。
    if (!(Number(patch.transferred) > 0)) {
      return { eligible: true, approvable: false, transferred: null, pending: false, reason: '首访没有实际补丁传输，按超限记录' }
    }
    return { eligible: true, approvable: true, transferred: Number(patch.transferred), pending: false, reason: '' }
  }

  // 回访：补丁已在同一页面会话里加载过，本次窗口不得新增补丁请求。
  if (evidence.captureKind !== KIND_REVISIT) {
    return fail('该采集不能证明是同一页面会话内的零新增回访')
  }
  if (!patch.hadPatchBefore) return fail('该页面在采集前没有加载过补丁，不能作为回访依据')
  if (patch.pending) return fail('回访采集仍有未返回的补丁请求')
  if (Number(patch.requests) !== 0) return fail('回访采集窗口内仍有新的补丁请求，不能按零新增回访办理')
  return { eligible: true, approvable: true, transferred: Number(patch.transferred) || 0, pending: false, reason: '' }
}

/**
 * 复核结论：未返回的补丁无法比较字节数，按超限记录（pending）。
 * 补丁真实返回后只在同一笔复核上补记备查，当初没核对到的传输
 * 不会因此翻成通过，更不会出现零字节批件。
 */
export function reviewVerdict(evaluation, limit) {
  if (!evaluation.eligible) return { approved: false, status: 'ineligible', pending: false }
  if (evaluation.pending) return { approved: false, status: 'returned', pending: true }
  if (!evaluation.approvable) return { approved: false, status: 'returned', pending: false }
  if (!Number.isSafeInteger(limit) || limit < 0) return { approved: false, status: 'invalid', pending: false }
  const approved = Number(evaluation.transferred) <= limit
  return { approved, status: approved ? 'approved' : 'returned', pending: false }
}
