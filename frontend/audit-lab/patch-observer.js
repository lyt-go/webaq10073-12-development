// 补丁请求的页面内观测。
//
// 兼容渠道的补丁托管在 compat-patch.js，是一个独立模块；取它时浏览器会留下
// 一条资源条目。因此「该页面此前是否已加载过补丁」与「本次采集窗口内是否
// 新发了补丁请求」都由页面资源条目直接判定，不从按钮点击顺序去猜。

const PATCH_MODULE_PATTERN = /compat-patch(?:-[^/]*)?\.js(?:[?#]|$)/

export function isPatchResource(url) {
  try {
    return PATCH_MODULE_PATTERN.test(new URL(url, location.href).pathname)
  } catch {
    return false
  }
}

// 同一页面内共享一套观测：页面加载时的静态条目 + 之后新增的资源条目。
const patchEntries = []

function collect(entries) {
  for (const entry of entries) {
    if (!isPatchResource(entry.name)) continue
    const duplicate = patchEntries.some(seen => seen.name === entry.name && seen.startTime === entry.startTime)
    if (!duplicate) patchEntries.push(entry)
  }
}

export function installPatchObserver() {
  try {
    collect(performance.getEntriesByType('resource'))
    new PerformanceObserver(list => collect(list.getEntries()))
      .observe({ type: 'resource', buffered: true })
  } catch {
    // 不支持资源观察时仍以静态条目为准。
  }

  function refresh() {
    collect(performance.getEntriesByType('resource'))
  }

  return {
    /** 该页面在任何采集窗口之前是否已有补丁条目。 */
    hadLoadedBefore(time) {
      refresh()
      return patchEntries.some(entry => entry.startTime < time)
    },
    /**
     * 统计 [startedAt, finishedAt] 窗口内已完成的补丁请求。
     * 首访页面窗口内一条补丁条目都没有，说明请求还没返回（或没有发出），
     * 由复核侧按「未返回」处理，不能当作 0 B 传输。
     */
    window(startedAt, finishedAt) {
      refresh()
      return patchEntries.filter(entry => entry.startTime >= startedAt && entry.startTime <= finishedAt)
    },
  }
}
