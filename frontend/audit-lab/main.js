import './style.css'
import { captureTarget, detectReturnedPatchBytes, pageId, sessionId } from './measurement.js'
import {
  activeCaseFor,
  bindEvidence,
  caseSummary,
  closeCase,
  kindLabel,
  listCases,
  openCase,
  publishReport,
  readLedger,
  reviewBudget,
  reviewSummary,
  saveEvidence,
  settlePatch,
  transferCase,
} from './ledger.js'
import { captureKindLabel } from './evidence-rules.js'

const TARGETS = {
  graph: () => import('./targets/graph.js'),
  compat: () => import('./targets/compat.js'),
  catalogue: () => import('./targets/catalogue.js'),
}

const $ = selector => document.querySelector(selector)
const captureForm = $('#capture-form')
const evidenceSelect = $('#evidence-select')
const caseSelect = $('#case-select')
const bindSelect = $('#bind-select')
const kindSelect = $('#kind-select')
const pendingSelect = $('#pending-select')
const reviewSelect = $('#review-select')
const reportList = $('#report-list')
const caseRows = $('#case-rows')
const caseActions = $('#case-actions')
const caseDetail = $('#case-detail')

function setStatus(id, message) {
  document.getElementById(id).textContent = message
}

function textItems(element, labels) {
  element.replaceChildren(...labels.map(label => {
    const item = document.createElement('li')
    item.textContent = label
    return item
  }))
}

function currentCase() {
  return readLedger().cases.find(item => item.id === caseSelect.value) ?? null
}

function selectedEvidence() {
  return readLedger().evidence.find(item => item.id === evidenceSelect.value) ?? null
}

function evidenceLabel(record) {
  const kind = record.target === 'compat' ? ` · ${captureKindLabel(record.captureKind)}` : ''
  return `${record.registration} · ${record.label}${kind} · ${record.transferred} B`
}

// ---------- 浏览器取证 ----------

function reflectEvidence() {
  const record = selectedEvidence()
  const result = $('#result')
  const body = $('#resources')
  body.replaceChildren()
  result.replaceChildren()
  if (!record) return

  const title = document.createElement('strong')
  title.textContent = evidenceLabel(record)
  const facts = document.createElement('ul')
  const extra = []
  if (record.target === 'compat' && record.patch) {
    const patch = record.patch
    const shown = record.returnedTransferred ?? patch.transferred
    extra.push(`补丁请求 ${patch.requests} 次 · 补丁传输 ${shown} B${patch.pending ? ' · 尚未返回' : record.returnedTransferred ? ' · 后续返回已补记' : ''}`)
    extra.push(patch.hadPatchBefore ? '该页面此前已加载补丁（回访会话）' : '该页面此前未加载补丁（首访页面）')
  }
  textItems(facts, [...record.facts, ...extra])
  result.append(title, facts)

  for (const resource of record.resources) {
    const row = body.insertRow()
    const path = new URL(resource.url).pathname
    const values = [path, resource.initiator, resource.started, resource.ended, resource.transferred, resource.body]
    for (const value of values) row.insertCell().textContent = value
  }
}

captureForm.addEventListener('submit', async event => {
  event.preventDefault()
  const button = captureForm.querySelector('button')
  button.disabled = true
  setStatus('capture-status', '正在采集所选入口…')
  try {
    const input = new FormData(captureForm)
    const registration = input.get('registration').trim()
    const target = input.get('target')
    if (!registration) throw new Error('登记编号不能为空')
    const record = await captureTarget(TARGETS[target], { detail: input.has('detail'), registration, target })
    const stored = saveEvidence(record)
    const active = activeCaseFor(registration, sessionId)
    // 同页领取自动关联本页采集；补丁来源仍按采集本身的分类登记。
    if (active && active.sessionId === sessionId) {
      try {
        bindEvidence(active.id, stored.id)
      } catch (error) {
        setStatus('capture-status', `采集已保存，但未关联领取：${error.message}`)
      }
    }
    // 采集后把复核选择也切到这份采集，避免默认指向上一份而看错凭据。
    loadSelections({ evidenceId: stored.id, bindId: stored.id })
    if (target === 'compat' && stored.patch?.pending) {
      setStatus('capture-status', `已保存 ${stored.resources.length} 条请求；补丁已发出但尚未返回，复核按超限记录`)
    } else {
      setStatus('capture-status', `已保存 ${stored.resources.length} 条资源请求「${captureKindLabel(stored.captureKind)}」`)
    }
  } catch (error) {
    setStatus('capture-status', error.message)
  } finally {
    button.disabled = false
  }
})

// ---------- 领取与交接 ----------

function renderCases() {
  const cases = listCases()
  const rows = []
  for (const item of cases) {
    const row = document.createElement('tr')
    for (const value of [
      item.registration,
      item.statusLabel,
      item.holder || '—',
      String(item.bindings.length),
      String(item.reviewCount),
      String(item.reportCount),
      item.sessionId === sessionId ? '本页' : '另一页',
    ]) row.insertCell().textContent = value
    rows.push(row)
  }
  caseRows.replaceChildren(...rows)

  const active = currentCase()
  if (!active) {
    caseActions.replaceChildren()
    return
  }
  const holderInput = document.createElement('input')
  holderInput.placeholder = '接班人'
  holderInput.maxLength = 40
  const transferButton = document.createElement('button')
  transferButton.type = 'button'
  transferButton.textContent = '交接给接班人'
  transferButton.addEventListener('click', () => {
    try {
      transferCase(active.id, holderInput.value)
      setStatus('case-status', '已交接，原领取继续有效')
      loadSelections()
    } catch (error) {
      setStatus('case-status', error.message)
    }
  })
  const closeButton = document.createElement('button')
  closeButton.type = 'button'
  closeButton.textContent = '结束本笔领取'
  closeButton.disabled = active.status !== 'active'
  closeButton.addEventListener('click', () => {
    if (!window.confirm('结束这笔尚未签发的领取？原首访超限记录仍会保留可查。')) return
    try {
      closeCase(active.id, '结束原领取，另立预算复验')
      setStatus('case-status', '原领取已结束；可另立预算复验，用本页首访与回访分别核对')
      loadSelections({ caseId: '' })
    } catch (error) {
      setStatus('case-status', error.message)
    }
  })
  const summary = document.createElement('p')
  summary.textContent = `${active.status === 'active' ? '本笔领取继续有效' : '本笔领取已结束'} · ${caseSummary(active, readLedger())}`
  caseActions.replaceChildren(summary, holderInput, transferButton, closeButton)

  // 交接页明细：明确列出原领取的两类凭据各自挂在谁身上，
  // 不按点击顺序指派补丁来源。
  const state = readLedger()
  const lines = []
  for (const binding of active.bindings) {
    const evidence = state.evidence.find(item => item.id === binding.evidenceId)
    if (!evidence) continue
    const review = state.reviews.find(item => item.caseId === active.id && item.evidenceId === binding.evidenceId)
    const report = review && state.reports.find(item => item.reviewId === review.id)
    lines.push(`${kindLabel(binding.kind)} · ${evidence.captureKind === binding.kind ? '采集条件相符' : '采集条件不符'} · `
      + `${review ? reviewSummary(review) : '尚未复核'}${report ? ' · 已签发' : ''}`)
  }
  const detail = document.createElement('ul')
  textItems(detail, lines.length ? lines : ['本领取还没有关联任何采集'])
  if (active.handovers.length) {
    const history = document.createElement('p')
    history.textContent = `交接记录：${active.handovers.map(item => `${item.from || '未署名人'} → ${item.to}`).join('；')}`
    caseDetail.replaceChildren(detail, history)
  } else {
    caseDetail.replaceChildren(detail)
  }
}

$('#case-open-form').addEventListener('submit', event => {
  event.preventDefault()
  const input = new FormData(event.currentTarget)
  try {
    const row = openCase({ registration: input.get('registration'), sessionId, pageId, holder: input.get('holder') })
    setStatus('case-status', '已领取本页预算；同页之后的采集会自动关联')
    loadSelections({ caseId: row.id })
  } catch (error) {
    setStatus('case-status', error.message)
  }
})

// ---------- 复核 ----------

bindSelect.addEventListener('change', () => {
  const record = readLedger().evidence.find(item => item.id === bindSelect.value)
  kindSelect.value = record && record.target === 'compat' ? record.captureKind : 'general'
})

$('#review-form').addEventListener('submit', event => {
  event.preventDefault()
  try {
    if (!bindSelect.value) throw new Error('请选择一条采集')
    // 没先领取时按这条采集的登记编号为本页自动领取，方便直接复核；
    // 领取仍按浏览器会话归口，不会跨到另一页。
    let active = currentCase()
    if (!active) {
      const evidence = readLedger().evidence.find(item => item.id === bindSelect.value)
      if (!evidence) throw new Error('请选择一条采集')
      active = openCase({ registration: evidence.registration, sessionId, pageId })
    }
    bindEvidence(active.id, bindSelect.value, kindSelect.value)
    const reviewed = reviewBudget(active.id, bindSelect.value, Number($('#limit').value))
    loadSelections({ caseId: active.id, reviewId: reviewed.id })
    if (reviewed.status === 'approved') setStatus('review-status', `预算复核通过 · ${kindLabel(reviewed.kind)}`)
    else if (reviewed.pending) setStatus('review-status', '补丁尚未返回，首访按超限记录；返回后可补记')
    else setStatus('review-status', `超过传输上限 · ${reviewed.transferred} / ${reviewed.limit} B`)
  } catch (error) {
    setStatus('review-status', error.message)
  }
})

$('#detect-return').addEventListener('click', () => {
  // 补丁真实返回后，以本页资源条目为准取回实际字节，不手填。
  const review = readLedger().reviews.find(item => item.id === pendingSelect.value)
  if (!review) {
    setStatus('settle-status', '请选择待返回的首访复核')
    return
  }
  const evidence = readLedger().evidence.find(item => item.id === review.evidenceId)
  const bytes = detectReturnedPatchBytes(evidence)
  if (!bytes) {
    setStatus('settle-status', '本页还没有观测到补丁返回，请等补丁真实返回后再检查')
    return
  }
  $('#settle-bytes').value = String(bytes)
  setStatus('settle-status', `已从本页资源条目核对到补丁传输 ${bytes} B`)
})

$('#settle-form').addEventListener('submit', event => {
  event.preventDefault()
  try {
    const reviewed = settlePatch(pendingSelect.value, Number($('#settle-bytes').value))
    loadSelections({ reviewId: reviewed.id })
    setStatus('settle-status', `补丁真实返回 ${reviewed.returnedTransferred} B；首访仍按当时未返回记超限，原复核保留可查`)
  } catch (error) {
    setStatus('settle-status', error.message)
  }
})

// ---------- 签发 ----------

$('#publish-form').addEventListener('submit', event => {
  event.preventDefault()
  try {
    const report = publishReport(reviewSelect.value)
    loadSelections({ reportId: report.id })
    setStatus('publish-status', `已签发审计报告 · ${kindLabel(report.kind)} · ${report.transferred} / ${report.limit} B`)
  } catch (error) {
    setStatus('publish-status', error.message)
  }
})

// ---------- 选择与刷新 ----------

function loadSelections({ caseId, evidenceId, reviewId, bindId } = {}) {
  caseId = caseId ?? caseSelect.value
  evidenceId = evidenceId ?? evidenceSelect.value
  reviewId = reviewId ?? reviewSelect.value
  const state = readLedger()

  evidenceSelect.replaceChildren(...state.evidence.map(item => new Option(evidenceLabel(item), item.id)))
  if (state.evidence.some(item => item.id === evidenceId)) evidenceSelect.value = evidenceId
  else if (state.evidence.length) evidenceSelect.value = state.evidence.at(-1).id

  caseSelect.replaceChildren(...state.cases.map(item => new Option(caseSummary(item, state), item.id)))
  // 优先当前选择；用户明确指定 caseId 时也尊重它（含空串=不选）。
  if (caseId === '') caseSelect.value = ''
  else if (state.cases.some(item => item.id === caseId)) caseSelect.value = caseId
  else if (state.cases.length) caseSelect.value = state.cases.at(-1).id

  const active = currentCase()
  const bound = new Set(active?.bindings.map(item => item.evidenceId) ?? [])
  const candidates = state.evidence.filter(item => !active || (item.sessionId === sessionId && item.registration === active.registration))
  // 重建选项会把 select 的值重置为第一项，先记下用户原来的选择再恢复。
  const previousBind = bindSelect.value
  bindSelect.replaceChildren(...candidates.map(item => new Option(
    `${bound.has(item.id) ? '已关联 · ' : ''}${evidenceLabel(item)}`,
    item.id,
  )))
  if (bindId && candidates.some(item => item.id === bindId)) bindSelect.value = bindId
  else if (candidates.some(item => item.id === previousBind)) bindSelect.value = previousBind
  else if (candidates.length) bindSelect.value = candidates.at(-1).id
  const record = state.evidence.find(item => item.id === bindSelect.value)
  if (record) kindSelect.value = record.target === 'compat' ? record.captureKind : 'general'

  reviewSelect.replaceChildren(...state.reviews.map(item => new Option(reviewSummary(item), item.id)))
  if (state.reviews.some(item => item.id === reviewId)) reviewSelect.value = reviewId
  else if (state.reviews.length) reviewSelect.value = state.reviews.at(-1).id

  pendingSelect.replaceChildren(...state.reviews
    .filter(item => item.pending)
    .map(item => new Option(reviewSummary(item), item.id)))

  renderCases()
  reflectEvidence()
  textItems($('#reviews'), state.reviews.map(item => {
    const report = state.reports.find(rep => rep.reviewId === item.id)
    return `${reviewSummary(item)}${report ? ` · 已签发 ${report.id}` : ''}`
  }))
  textItems(reportList, state.reports.map(
    item => `${item.registration} · ${kindLabel(item.kind)} · ${item.transferred} B / ${item.limit} B · 签发编号 ${item.id}`,
  ))
}

caseSelect.addEventListener('change', () => loadSelections({ caseId: caseSelect.value }))
evidenceSelect.addEventListener('change', () => loadSelections({ evidenceId: evidenceSelect.value, bindId: evidenceSelect.value }))
loadSelections()
