import { installPatchObserver } from './patch-observer.js'
import { classifyCompatCapture } from './evidence-rules.js'

// 两层归属：
// - sessionId：同一个浏览器标签页（刷新、重开签发页不变），领取按它归口；
// - pageId：这一次页面加载，采集按它归口。
// 另一页的独立冷开既有自己的 sessionId、也有自己的 pageId，不能换作本页补丁来源。
const SESSION_KEY = 'bundle-audit-desk:audit-session-id'

function readSessionId() {
  try {
    const existing = sessionStorage.getItem(SESSION_KEY)
    if (existing) return existing
    const created = crypto.randomUUID()
    sessionStorage.setItem(SESSION_KEY, created)
    return created
  } catch {
    return crypto.randomUUID()
  }
}

export const sessionId = readSessionId()
export const pageId = crypto.randomUUID()
// 本次页面加载的起点：用于区分「刷新前本页采集」与「别页后来采集」。
export const pageStartedAt = Date.now()

const observer = installPatchObserver()
const PATCH_WAIT_MS = 1500

function simpleEntry(entry) {
  return {
    url: entry.name,
    initiator: entry.initiatorType,
    started: Math.round(entry.startTime * 10) / 10,
    ended: Math.round(entry.responseEnd * 10) / 10,
    transferred: entry.transferSize,
    body: entry.encodedBodySize,
    renderBlocking: entry.renderBlockingStatus ?? 'unknown',
  }
}

function withTimeout(promise, ms) {
  return Promise.race([
    promise.then(value => ({ value }), error => ({ error })),
    new Promise(resolve => setTimeout(() => resolve({ timedOut: true }), ms)),
  ])
}

/** 等待补丁条目真正出现（上限 ms），不把请求发出当成已返回。 */
function waitForPatchEntry(ms, deadline) {
  return new Promise(resolve => {
    const poll = () => {
      // window() 从采集起点筛到当前时刻，能覆盖超时窗口内刚返回的条目。
      if (observer.window(deadline.startedAt, performance.now()).length > 0) {
        resolve(true)
        return
      }
      if (performance.now() - deadline.startedAt >= ms) {
        resolve(false)
        return
      }
      setTimeout(poll, 30)
    }
    poll()
  })
}

/**
 * 采集所选产物入口。只统计本次实际操作窗口内、已返回的请求。
 *
 * 补丁请求单独统计：
 * - 首访：本次页面加载前没有补丁条目，窗口内取回了补丁；
 * - 回访：本次页面加载已有补丁条目，窗口内不得新增补丁请求；
 * - 补丁已出网但还没返回：首访窗口内没有补丁条目，patch.pending=true，
 *   复核不能按 0 B 放行；补丁真实返回后可补记实际字节。
 */
export async function captureTarget(load, { detail, registration, target }) {
  const started = performance.now()
  const startedAt = started
  const feature = await load()
  let result = null
  let patchTimedOut = false
  if (target === 'compat') {
    // 补丁迟迟不回也不能卡住采集：先留一条「未返回」的首访记录。
    // 期间补丁条目真的出现就当作已返回，把它的实际传输记进来。
    const outcome = await withTimeout(feature.inspect(detail), PATCH_WAIT_MS)
    if (outcome.value) {
      result = outcome.value
    } else if (outcome.timedOut) {
      await waitForPatchEntry(PATCH_WAIT_MS, { startedAt: started })
      patchTimedOut = observer.window(started, performance.now()).length === 0
      result = {
        label: '补丁验证',
        facts: patchTimedOut
          ? ['补丁请求已发出', '补丁尚未返回，首访传输量未知，复核按超限记录']
          : ['补丁请求已发出', '补丁已返回，按实际传输记录'],
      }
    } else {
      throw outcome.error ?? new Error('补丁验证未能完成')
    }
  } else {
    result = await feature.inspect(detail)
  }
  const finished = performance.now()

  const resources = performance.getEntriesByType('resource')
    .filter(entry => entry.startTime >= started && entry.responseEnd <= finished)
    .map(simpleEntry)
  const patchEntries = observer.window(started, finished)
  const hadPatchBefore = observer.hadLoadedBefore(started)
  const pending = target === 'compat' && (patchTimedOut || (!hadPatchBefore && patchEntries.length === 0))
  const patch = {
    applicable: target === 'compat',
    requests: patchEntries.length,
    completed: patchEntries.length,
    pending,
    firstLoadOnPage: !hadPatchBefore,
    hadPatchBefore,
    urls: patchEntries.map(entry => entry.name),
    transferred: patchEntries.reduce((sum, entry) => sum + (entry.transferSize || 0), 0),
    entries: patchEntries.map(simpleEntry),
  }
  return {
    registration,
    target,
    detail,
    pageId,
    sessionId,
    startedAt,
    capturedAt: Date.now(),
    label: result.label,
    facts: result.facts,
    buildEntry: feature.entryURL,
    patchURL: feature.patchURL ?? null,
    hadPatchBefore,
    captureKind: target === 'compat' ? classifyCompatCapture({ hadPatchBefore, patch }) : 'general',
    transferred: resources.reduce((total, entry) => total + entry.transferred, 0),
    resources,
    patch,
  }
}

/**
 * 补丁真实返回后，从当前页面的资源条目里取回它的实际传输量。
 * 只认本页、本次采集开始之后新增的补丁条目，不采信手填的数字。
 */
export function detectReturnedPatchBytes(evidence) {
  if (!evidence?.patch?.applicable || typeof evidence.startedAt !== 'number') return null
  const returned = observer.window(evidence.startedAt, performance.now())
  const known = new Set((evidence.patch.entries ?? []).map(entry => `${entry.url}@${entry.started}`))
  const fresh = returned.filter(entry => !known.has(`${entry.name}@${Math.round(entry.startTime * 10) / 10}`))
  if (!fresh.length) return null
  return fresh.reduce((sum, entry) => sum + (entry.transferSize || 0), 0)
}
