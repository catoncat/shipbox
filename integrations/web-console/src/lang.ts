// 界面语言和金额单位。源码写中文，英文在 en.ts，`bun run lint` 检查有没有漏翻。
import { en } from './en'
import { systemToEnglish } from './en-system'
import { authorToEnglish } from '../../../packages/core/src/reporter-notes'

export type Lang = 'zh' | 'en'
export type Currency = 'cny' | 'usd'

const saved = (key: string) => typeof localStorage === 'undefined' ? null : localStorage.getItem(key)
const choice = saved('lang')
/** 没选过就跟随浏览器。切换后重新加载页面，所以这里不用是信号。 */
export const lang: Lang = choice === 'zh' || choice === 'en' ? choice
  : typeof document === 'undefined' || navigator.language.toLowerCase().startsWith('zh') ? 'zh' : 'en'
if (typeof document !== 'undefined') document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en'

const unit = saved('currency')
export const currency: Currency = unit === 'cny' || unit === 'usd' ? unit : lang === 'zh' ? 'cny' : 'usd'
/** Shipbox 按人民币记账，换算用它设置里的汇率。 */
let rate = 7.1
export const setRate = (next: number | undefined) => { if (next && next > 0) rate = next }
export const perUnit = () => (currency === 'usd' ? rate : 1)
export const money = (cny: number) => `${currency === 'usd' ? '$' : '¥'}${(cny / perUnit()).toFixed(2)}`

/** 守护进程写的句子按中文保存，显示时才换。人和 AI 写的内容不变。 */
export const authorName = (name: string) => (lang === 'en' ? authorToEnglish(name) : name)
export const fromDaemon = (text: string) => (lang === 'en' ? systemToEnglish(text) : text)

export function choose(key: 'lang' | 'currency', value: Lang | Currency) {
  localStorage.setItem(key, value)
  location.reload()
}

/** 中文原文就是键。同一个词要两种英文时加「#用在哪」，显示时去掉。`${}` 按顺序写成 {0}、{1}。英文里 {0|order|orders} 按第一个数选单复数。变量也可以直接传。 */
export function tr(text: TemplateStringsArray | string, ...values: unknown[]): string {
  const key = typeof text === 'string' ? text : text.reduce((all, part, i) => `${all}{${i - 1}}${part}`)
  const line = lang === 'en' ? (en as Readonly<Record<string, string>>)[key] ?? key : key.replace(/#.*$/, '')
  return line.replace(/\{(\d+)(?:\|([^|}]*)\|([^}]*))?\}/g, (_, i: string, one?: string, many?: string) =>
    one === undefined ? String(values[Number(i)]) : Number(values[Number(i)]) === 1 ? one : many!)
}
