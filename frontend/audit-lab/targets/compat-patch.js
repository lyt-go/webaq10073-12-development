export const moduleURL = import.meta.url

export function joinList(values) {
  if (values.length < 2) return values[0] ?? ''
  return `${values.slice(0, -1).join('、')}和${values.at(-1)}`
}
