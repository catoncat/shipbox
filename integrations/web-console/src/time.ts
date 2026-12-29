// 金额、时长和时刻怎么写。
import { money, tr } from './lang'

/** 有证据的零是准确的，其余是估算。 */
export const about = (n: number) => n ? tr`约 ${money(n)}` : money(0)
export function span(sec: number) {
  const s = Math.max(0, Math.round(sec))
  if (s < 60) return tr`${s} 秒`
  if (s < 3600) return tr`${Math.floor(s / 60)} 分 ${String(s % 60).padStart(2, '0')} 秒`
  if (s < 172_800) return tr`${Math.floor(s / 3600)} 小时 ${Math.floor((s % 3600) / 60)} 分`
  return tr`${Math.floor(s / 86_400)} 天 ${Math.floor((s % 86_400) / 3600)} 小时`
}
export function since(at: number, now: number) {
  const min = Math.floor(Math.max(0, now - at) / 60_000)
  return min < 1 ? tr`刚刚` : min < 60 ? tr`${min} 分钟前` : min < 1440 ? tr`${Math.floor(min / 60)} 小时前` : tr`${Math.floor(min / 1440)} 天前`
}
export const until = (at: number, now: number) => (at <= now ? tr`即将` : at - now < 60_000 ? tr`${Math.ceil((at - now) / 1000)} 秒后` : at - now < 7_200_000 ? tr`${Math.ceil((at - now) / 60_000)} 分钟后` : tr`${Math.round((at - now) / 3_600_000)} 小时后`)
/** 今天只写钟点，再早就带上日期。 */
export function clock(at: number) {
  const d = new Date(at)
  const time = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  return d.toDateString() === new Date().toDateString() ? time : tr`${d.getMonth() + 1} 月 ${d.getDate()} 日 ${time}`
}
