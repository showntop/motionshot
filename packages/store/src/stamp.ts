// @motionshot/store — 行的时间戳:同一毫秒里写的两行,后写的那行往后挪 1 毫秒。
// 决策审计、对话、变更集都按时间排;同一轮里连着写好几行时,毫秒相同就分不出先后。
let last = ''

export function stamp(): string {
  const current = new Date().toISOString()
  last = current > last ? current : new Date(Date.parse(last) + 1).toISOString()
  return last
}
