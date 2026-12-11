export const entryURL = import.meta.url

// 补丁模块：兼容补丁走单独一次模块请求，页面据此判定首访/回访。
export const patchURL = new URL('./compat-patch.js', import.meta.url).href

export async function inspect(detail) {
  const patch = await import('./compat-patch.js')
  const join = typeof Intl.ListFormat === 'function'
    ? list => new Intl.ListFormat('zh-CN', { type: 'conjunction' }).format(list)
    : patch.joinList
  const facts = [join(['兼容', '路径', '通过'])]
  if (detail) {
    const shared = await import('./placement.js')
    facts.push(`兼容渠道对应 ${shared.entryNames.compat}`)
  }
  return { label: '补丁验证', facts }
}
