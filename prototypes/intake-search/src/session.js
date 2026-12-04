// PROTOTYPE：接單過程的計時與狀態，所有變體共用，畫在左下角面板
import { reactive } from 'vue'
export const session = reactive({ startedAt: null, now: Date.now(), site: null, equipment: [], wrongPicks: 0, result: null, log: [] })
setInterval(() => (session.now = Date.now()), 250)
export function start() { if (!session.startedAt) { session.startedAt = Date.now(); note('開始接聽') } }
export function note(msg) { const t = session.startedAt ? ((Date.now() - session.startedAt) / 1000).toFixed(1) + 's' : '-'; session.log.unshift(t + ' ' + msg) }
export function pickSite(site) {
  start(); if (session.site?.id === site.id) return
  if (session.site) session.wrongPicks++
  session.site = site; session.equipment = []; note('選據點 ' + site.name)
}
export function toggleEquipment(e) {
  start(); if (session.site?.id !== e.siteId) return
  const i = session.equipment.findIndex((x) => x.id === e.id)
  if (i >= 0) { session.equipment.splice(i, 1); session.wrongPicks++; note('取消設備 ' + e.aliases[0]) } else { session.equipment.push(e); note('選設備 ' + e.aliases[0]) }
}
export function dispatch(payload) {
  session.result = { ...payload, seconds: session.startedAt ? Math.round((Date.now() - session.startedAt) / 1000) : null }
  note('完成派工（' + session.result.seconds + ' 秒）')
}
export function reset() { Object.assign(session, { startedAt: null, site: null, equipment: [], wrongPicks: 0, result: null, log: [] }) }
