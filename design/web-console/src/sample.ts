import type { ActionName, Delivery, Detail, Entry, Fault, Find, Health, Order, Rules, Stage, Stats, Tone } from './types'

const ago = (min: number, sec = 0) => Date.now() - (min * 60 + sec) * 1000
const act = (...names: ActionName[]) => names.map((name) => ({ name }))
const busy = '工单正在处理中，不能重新分诊。可以补充要求或先中止运行。'
const steps = (at: number, ...titles: string[]) => titles.map((title, i) => ({ title, state: (i < at ? 'done' : i === at ? 'now' : 'todo') as Stage }))
const say = (from: 'person' | 'us' | 'ai', name: string, time: string, text: string, files?: string[]): Entry => ({ kind: 'say', from, name, time, text, files })
const gap = (text: string): Entry => ({ kind: 'gap', text })
/** 检查、并入、推送、上线依次是什么状态。 */
const push = (sha: string, label: string, tone: Tone, ...s: Stage[]): Delivery => ({ sha, label, tone, stages: ['检查', '并入', '推送', '上线'].map((name, i) => [name, s[i] ?? 'todo']) })
const live = (sha: string) => push(sha, '已上线', 'done', 'done', 'done', 'done', 'done')

const idle: ActionName[] = ['run', 'reply', 'triage', 'to_requirement', 'takeover', 'close', 'defer', 'drop']
const going: ActionName[] = ['note', 'reply', 'takeover', 'cancel']

export const orders: Order[] = [
  { id: 'wo-1042', title: '导出的订单金额少了两位小数', bucket: 'actionable', label: '验图没过', tone: 'wait', hold: 'ship', why: '前后截图对不上，AI 拿不准是不是改错了', app: 'demo-web', person: '周宁', day: '今天', time: '10:42', round: 1, trigger: '首次处理', model: 'sonnet-5.6', cost: 3.42, available: ['ship', ...idle] },
  { id: 'wo-1037', title: '批量改价后列表没有刷新', bucket: 'actionable', label: '合并冲突', tone: 'fail', hold: 'ship', why: '和别人刚改的同一个文件冲突，解了三轮没解开', app: 'back-office', person: '罗一', day: '今天', time: '09:05', round: 3, trigger: '失败重试', model: 'opus-5.6', cost: 12.86, available: idle },
  { id: 'wo-1033', title: '两张优惠券能不能同时用', bucket: 'actionable', label: '待决定', tone: 'wait', hold: 'decide', why: '代码写明每单限一张，放开会影响毛利', app: 'demo-web', person: '方圆', day: '昨天', time: '18:30', round: 0, cost: 0.21, available: idle },
  { id: 'wo-1044', title: '门店盘点：扫码录入、差异对账、导出', bucket: 'actionable', label: '拆分待确认', tone: 'wait', hold: 'split', why: 'AI 看完代码，建议拆成 2 单，另有 2 项不用新开', app: 'back-office', person: '江南', day: '今天', time: '11:06', round: 1, trigger: '首次处理', model: 'opus-5.6', cost: 1.74, available: ['split', ...idle] },
  { id: 'wo-1041', title: '商品图上传后变模糊', bucket: 'actionable', label: '装依赖失败', tone: 'fail', hold: 'fail', why: '安装依赖时退出，还没开始改', app: 'back-office', person: '许可', day: '今天', time: '10:18', round: 2, trigger: '失败重试', model: 'sonnet-5.6', cost: 0.64, available: idle },
  { id: 'wo-1043', title: '供应商电话保存后又变回去', bucket: 'actionable', label: '装依赖失败', tone: 'fail', hold: 'fail', why: '安装依赖时退出，还没开始改', app: 'back-office', person: '罗一', day: '今天', time: '10:55', round: 1, trigger: '首次处理', model: 'sonnet-5.6', cost: 0.38, available: idle },

  { id: 'wo-1039', title: '首页要等七八秒才出来', bucket: 'active', label: '返工中', tone: 'run', app: 'demo-web', person: '周宁', day: '今天', time: '10:02', round: 2, trigger: '上线后返工', model: 'opus-5.6', cost: 6.33, available: going,
    live: { since: ago(21, 26), steps: steps(2, '重看上一轮的改动', '找出还慢在哪', '合并重复的统计请求', '对比修改前后'), files: ['M src/home/load.ts', 'M src/home/stats.ts', 'A src/home/stats.test.ts', 'M src/api/client.ts'], said: '统计接口在首屏被请求了四次，正在合成一次',
      helpers: [{ id: '8f21c0aa', active: true, steps: 34, sec: 412, last: '逐个量首屏请求的耗时' }, { id: 'c7709b15', active: true, steps: 12, sec: 138, last: '检查其他页面有没有用到旧接口' }, { id: '21be44d0', active: false, steps: 27, sec: 305, last: '整理了上一轮的改动' }] } },
  { id: 'wo-1040', title: '用手机号搜不到老客户', bucket: 'active', label: '执行中', tone: 'run', app: 'back-office', person: '罗一', day: '今天', time: '10:31', round: 1, trigger: '首次处理', model: 'sonnet-5.6', cost: 0.17, available: going,
    live: { since: ago(6, 52), steps: steps(3, '在测试数据里重现', '找到手机号的匹配规则', '忽略空格和区号', '跑客户搜索的测试', '写更新说明'), files: ['M src/customers/search.ts', 'M src/customers/search.test.ts'], said: '42 项里过了 31 项，还在跑', helpers: [] } },
  { id: 'wo-1030', title: '会员积分：下单送、退款扣、能查明细', bucket: 'active', label: '子单 1/3', tone: 'run', app: 'demo-web', person: '方圆', day: '昨天', time: '14:20', round: 1, trigger: '首次处理', model: 'opus-5.6', cost: 9.58, available: ['reply', 'takeover'] },
  { id: 'wo-1030-2', title: '退款时扣回积分', bucket: 'active', label: '执行中', tone: 'run', app: 'demo-web', person: '方圆', day: '昨天', time: '14:20', parent: 'wo-1030', seq: 2, round: 1, trigger: '首次处理', model: 'sonnet-5.6', cost: 0, available: ['note', 'takeover', 'cancel'],
    live: { since: ago(3, 8), steps: steps(1, '读懂积分的发放规则', '退款时写一笔扣减', '补上部分退款的情况', '跑检查'), files: ['M src/refunds/settle.ts'], said: '部分退款按比例扣，和发放规则对齐', helpers: [] } },
  { id: 'wo-1030-3', title: '会员页显示积分明细', bucket: 'active', label: '排队', tone: 'quiet', app: 'demo-web', person: '方圆', day: '昨天', time: '14:20', parent: 'wo-1030', seq: 3, round: 0, cost: 0, queue: '等第 2 单做完', available: ['note', 'cancel'] },
  { id: 'wo-1038', title: '标签打印整体偏左', bucket: 'active', label: '排队', tone: 'quiet', app: 'back-office', person: '江南', day: '今天', time: '09:47', round: 0, cost: 0.16, queue: '全局并发已满', available: ['note', 'reply', 'cancel'] },

  { id: 'wo-1034', title: '发票抬头改了不生效', bucket: 'active', label: '你在处理', tone: 'quiet', app: 'demo-web', person: '方圆', day: '昨天', time: '19:22', why: '人工接手 1 小时', round: 1, trigger: '首次处理', model: 'sonnet-5.6', cost: 2.9, available: ['handback', 'reply', 'close'] },

  { id: 'wo-1035', title: '登录后有时又跳回首页', bucket: 'waiting', label: '等许可回复', tone: 'quiet', why: 'AI 问：是每次都这样，还是隔一段时间才出现？', app: 'demo-web', person: '许可', day: '昨天', time: '20:14', round: 0, cost: 0.24, available: idle },
  { id: 'wo-1019', title: '深色模式下图表看不清', bucket: 'deferred', label: '已搁置', tone: 'quiet', why: '等新的图表配色定下来', app: 'demo-web', person: '许可', day: '12月18日', time: '14:52', round: 0, cost: 0.15, available: ['wake', 'reply', 'close', 'drop'] },

  { id: 'wo-1036', title: '退款成功仍显示处理中', bucket: 'archived', label: '已上线', tone: 'done', app: 'demo-web', person: '周宁', day: '昨天', time: '21:36', round: 1, trigger: '首次处理', model: 'sonnet-5.6', cost: 4.18, available: ['run', 'reply'] },
  { id: 'wo-1030-1', title: '下单送积分', bucket: 'archived', label: '已上线', tone: 'done', app: 'demo-web', person: '方圆', day: '昨天', time: '19:48', parent: 'wo-1030', seq: 1, round: 1, trigger: '首次处理', model: 'sonnet-5.6', cost: 5.21, available: [] },
  { id: 'wo-1031', title: '在哪里改收货地址', bucket: 'archived', label: '已答复', tone: 'quiet', app: 'demo-web', person: '江南', day: '昨天', time: '15:11', round: 0, cost: 0.09, available: ['run', 'reply'] },
  { id: 'wo-1028', title: '打折后的价格四舍五入不一致', bucket: 'archived', label: '已上线', tone: 'done', app: 'back-office', person: '罗一', day: '12月21日', time: '17:02', round: 4, trigger: '上线后返工', model: 'opus-5.6', cost: 18.92, available: ['run', 'reply'] },

  { id: 'wo-1029', title: '按门店导出月度汇总', bucket: 'requirements', label: '高优先级', tone: 'wait', topic: '报表导出', app: 'back-office', person: '3 位参与人', day: '12月21日', time: '11:20', round: 0, cost: 2.31, why: '3 人提过，已有预研方案', available: ['develop', 'research', 'digest', 'reply', 'defer', 'drop'] },
  { id: 'wo-1023', title: '导出时记住上次选的列', bucket: 'requirements', label: '低优先级', tone: 'quiet', topic: '报表导出', app: 'back-office', person: '江南', day: '12月19日', time: '10:33', round: 0, cost: 0.08, why: '江南提出', available: ['develop', 'research', 'digest', 'reply', 'defer', 'drop'] },
  { id: 'wo-1024', title: '订单列表加一列备注', bucket: 'requirements', label: '中优先级', tone: 'quiet', topic: '订单列表', app: 'back-office', person: '江南', day: '12月20日', time: '16:08', round: 0, cost: 0.12, why: '有 2 条新补充，还没整理', available: ['develop', 'research', 'digest', 'reply', 'defer', 'drop'] }
]

export const details: Detail[] = [
  {
    id: 'wo-1042', rail: ['done', 'done', 'done', 'fail', 'todo', 'todo'], shot: 'export-before', proof: 'export-after', proofNote: '验图版本 4e81c2f',
    now: { title: '自动上线停在了验图', text: '代码检查都过了。验图时发现列宽也变了，AI 拿不准这算不算改错。看一眼下面两张图，没问题就让它上线。', tone: 'wait', lead: 'ship', second: 'run' },
    spend: { triage: 0.18, work: 3.24, own: 1.12 }, spent: { total: '24 分', work: '8 分', wait: '停了 13 分' }, rework: 0, retry: 0,
    story: [
      say('person', '周宁', '10:42', '导出的表里金额是 128，页面上明明是 128.50，财务对不上账。', ['orders-12月.xlsx · 48 KB']),
      { kind: 'judge', text: '导出时金额被取整。只影响导出，页面和数据库里的金额都对，可以自动修。', accept: ['导出的金额和页面一致，保留两位小数', '以前导出的文件不受影响'], model: 'haiku-5.5', sec: 21, cost: 0.18 },
      say('us', 'Shipbox', '10:44', '已经找到原因，正在改，改好后告诉你。'),
      { kind: 'round', n: 1, trigger: '首次处理', runner: 'claude', model: 'sonnet-5.6', start: '10:44', sec: 492, cost: 3.24, outcome: '等你看图', tone: 'wait', note: '导出改用和页面同一套金额格式，列宽跟着内容变宽了一点。', deliveries: [push('4e81c2f', '验图没过', 'wait', 'fail')],
        notes: [['改动明细', ['src/orders/export.ts：金额改用 formatMoney', 'src/orders/export.test.ts：新增 3 项测试']], ['检查记录', ['类型检查通过', '42 项测试通过', '验图：金额列变宽，和反馈截图不一致']], ['执行过程', ['读了导出和页面两处的金额代码', '在测试里重现取整', '改用同一个格式函数', '跑完检查，提交 4e81c2f']]] }
    ],
    facts: [['提交人', '周宁'], ['项目', 'demo-web'], ['页面', '/orders'], ['工单', 'wo-1042', true], ['会话', 'a91f03c7', true], ['分支', 'shipbox/wo-1042', true]],
    actions: act('ship', 'run', 'takeover', 'triage', 'to_requirement', 'close', 'defer', 'drop')
  },
  {
    id: 'wo-1037', rail: ['done', 'done', 'done', 'done', 'fail', 'todo'],
    now: { title: '并入主代码时冲突，试了三轮', text: '罗一的改动和今天早上的价格重构改了同一段。代码还在独立工作区里，线上没有变化。可以换高难模型再试，或者你接过来处理。', tone: 'fail', lead: 'run', second: 'takeover' },
    spend: { triage: 0.19, work: 12.67, own: 6.4 }, spent: { total: '2 小时 11 分', work: '41 分', wait: '停了 38 分' }, rework: 0, retry: 2,
    story: [
      say('person', '罗一', '09:05', '批量改完价格要手动刷新，不然还是老价格。'),
      { kind: 'judge', text: '保存成功后没有重新读取当前页，适合自动修。', accept: ['改完立刻看到新价格', '停留在原来那一页'], model: 'haiku-5.5', sec: 18, cost: 0.19 },
      { kind: 'round', n: 1, trigger: '首次处理', runner: 'claude', model: 'sonnet-5.6', start: '09:07', sec: 880, cost: 5.07, outcome: '交付失败', tone: 'fail', note: '改价成功后重新读取当前这一页。', error: 'CONFLICT (content): src/pricing/list.tsx', deliveries: [push('b10c7de', '并入时冲突', 'fail', 'done', 'fail')] },
      { kind: 'round', n: 2, trigger: '失败重试', runner: 'claude', model: 'sonnet-5.6', start: '09:31', sec: 611, cost: 3.18, outcome: '交付失败', tone: 'fail', note: '在原会话里同步了主代码，重做了一遍。', error: 'CONFLICT (content): src/pricing/list.tsx', deliveries: [push('5f0a9e3', '并入时冲突', 'fail', 'done', 'fail')] },
      gap('隔了 52 分 · 你补充了要求'),
      say('ai', '你告诉 AI', '10:33', '以早上的重构为准，把刷新加到新的 usePriceList 里。'),
      { kind: 'round', n: 3, trigger: '失败重试', runner: 'claude', model: 'opus-5.6', start: '10:34', sec: 969, cost: 4.42, outcome: '交付失败', tone: 'fail', note: '刷新已经移到 usePriceList。检查时主代码又进了一次提交，同一段再次冲突。', error: 'CONFLICT (content): src/pricing/usePriceList.ts', deliveries: [push('c93d118', '检查没过', 'fail', 'fail'), push('e2207fb', '并入时冲突', 'fail', 'done', 'fail')] }
    ],
    facts: [['提交人', '罗一'], ['项目', 'back-office'], ['页面', '/pricing'], ['工单', 'wo-1037', true], ['会话', '6d2e90b4', true], ['分支', 'shipbox/wo-1037', true]],
    actions: act('run', 'takeover', 'triage', 'close', 'defer', 'drop')
  },
  {
    id: 'wo-1033', rail: ['done', 'done', 'todo', 'todo', 'todo', 'todo'],
    now: { title: '要不要允许叠加，得你来定', text: '代码里写明每单限用一张，不是故障。放开以后一单最多便宜 60 元，会影响毛利。', tone: 'wait', lead: 'note', second: 'to_requirement' },
    spend: { triage: 0.21, work: 0, own: 0.21 }, spent: { total: '16 小时', wait: '一直在等你' }, rework: 0, retry: 0,
    story: [
      say('person', '方圆', '昨天 18:30', '客人有一张满减、一张新人券，结算时只能选一张。是坏了还是本来就这样？'),
      { kind: 'judge', text: '这是业务规则，不是缺陷。范围和毛利要由负责人决定，所以没有自动派发。', accept: [], model: 'haiku-5.5', sec: 26, cost: 0.21 }
    ],
    facts: [['提交人', '方圆'], ['项目', 'demo-web'], ['页面', '/checkout'], ['工单', 'wo-1033', true]],
    actions: act('run', 'to_requirement', 'triage', 'takeover', 'close', 'defer', 'drop')
  },
  {
    id: 'wo-1044', rail: ['done', 'now', 'todo', 'todo', 'todo', 'todo'],
    now: { title: '拆分方案等你确认', text: '一张单里有三件能分开验收的事。拆开后各自改、各自上线，每单大约多花一次检查的钱。', tone: 'wait', lead: 'split', second: 'run' },
    spend: { triage: 0.22, work: 1.52, own: 0.8 }, spent: { total: '9 分', work: '4 分' }, rework: 0, retry: 0,
    plan: { why: '录入和对账改的是不同的页面，对账要等录入的数据格式定下来，所以按顺序做。', items: [
      { key: '1', to: 'spawn', title: '扫码录入盘点数量', accept: '连续扫 20 件不用碰键盘，重复的自动累加', paths: ['src/stocktake/scan', 'src/api/stocktake.ts'] },
      { key: '2', to: 'spawn', title: '盘点差异对账', accept: '列出账面和实盘不一致的商品，能逐条确认', paths: ['src/stocktake/diff'], after: '1' },
      { key: '3', to: 'link', title: '导出盘点结果', reason: '并到已有的「按门店导出月度汇总」' },
      { key: '4', to: 'backlog', title: '盘点时锁定出入库', reason: '会影响门店营业，先放进需求池' }
    ] },
    story: [
      say('person', '江南', '11:06', '盘点想直接扫码录，录完告诉我哪些对不上，最后能导出来。'),
      { kind: 'judge', text: '目标明确，但包含几个独立的交付，先看代码再决定拆不拆。', accept: ['能扫码录入', '能看到差异', '能导出'], model: 'haiku-5.5', sec: 24, cost: 0.22 },
      { kind: 'round', n: 1, trigger: '首次处理', runner: 'claude', model: 'opus-5.6', start: '11:07', sec: 251, cost: 1.52, outcome: '提出拆分', tone: 'wait', note: '没有改代码，只给出了拆分方案。', deliveries: [] }
    ],
    facts: [['提交人', '江南'], ['项目', 'back-office'], ['页面', '/stocktake'], ['工单', 'wo-1044', true], ['会话', '0b7ac5f2', true]],
    actions: act('split', 'run', 'takeover', 'triage', 'to_requirement', 'close', 'defer', 'drop')
  },
  ...(['wo-1041', 'wo-1043'] as const).map((id, i): Detail => ({
    id, rail: ['done', 'done', 'fail', 'todo', 'todo', 'todo'],
    now: { title: '还没开始改，环境先坏了', text: '安装依赖时退出。同项目两张单报同样的错，自动排障已经在查，修好后会接着跑这张单。', tone: 'fail', lead: 'run', second: 'takeover' },
    spend: { triage: 0.2, work: [0.44, 0.18][i]!, own: [0.44, 0.18][i]! }, spent: { total: ['58 分', '21 分'][i]!, work: ['3 分', '1 分'][i]!, wait: ['停了 40 分', '停了 18 分'][i]! }, rework: 0, retry: 1 - i,
    story: [
      say('person', ['许可', '罗一'][i]!, ['10:18', '10:55'][i]!, ['上传的商品图放大以后很糊，原图是清楚的。', '改了供应商的电话，保存提示成功，刷新又变回旧的。'][i]!),
      { kind: 'judge', text: ['上传时压缩得太狠，缩略图被当成了原图，适合自动修。', '保存接口漏了电话字段，适合自动修。'][i]!, accept: [['放大后和原图一样清楚', '保存后刷新仍是新电话'][i]!], model: 'haiku-5.5', sec: 19, cost: 0.2 },
      { kind: 'round', n: 1, trigger: '首次处理', runner: 'claude', model: 'sonnet-5.6', start: ['10:20', '10:57'][i]!, sec: 74, cost: 0.18, outcome: '执行失败', tone: 'fail', error: 'bun install: lockfile had changes, but lockfile is frozen', deliveries: [] },
      ...(i ? [] : [{ kind: 'round', n: 2, trigger: '失败重试', runner: 'claude', model: 'sonnet-5.6', start: '10:36', sec: 92, cost: 0.26, outcome: '执行失败', tone: 'fail', error: 'bun install: lockfile had changes, but lockfile is frozen', deliveries: [] } as Entry])
    ],
    facts: [['提交人', ['许可', '罗一'][i]!], ['项目', 'back-office'], ['页面', ['/products', '/suppliers'][i]!], ['工单', id, true], ['分支', `shipbox/${id}`, true]],
    actions: act('run', 'takeover', 'heal', 'triage', 'to_requirement', 'close', 'defer', 'drop')
  })),
  {
    id: 'wo-1039', rail: ['done', 'done', 'now', 'todo', 'todo', 'todo'],
    spend: { triage: 0.2, work: 6.13, own: 3.9 }, spent: { total: '1 天 2 小时', work: '35 分', wait: '等用户 22 小时' }, rework: 1, retry: 0,
    story: [
      say('person', '周宁', '昨天 09:12', '早上打开首页要等七八秒，同事也一样。'),
      { kind: 'judge', text: '首屏同时请求了 11 个接口，其中统计最慢。只改前端就能见效，可以自动修。', accept: ['早高峰首页 2 秒内能用'], model: 'haiku-5.5', sec: 23, cost: 0.2 },
      { kind: 'round', n: 1, trigger: '首次处理', runner: 'claude', model: 'sonnet-5.6', start: '昨天 09:14', sec: 812, cost: 6.13, outcome: '已上线', tone: 'done', note: '统计改成首屏之后再读，首页从 7.8 秒降到 3.1 秒。', deliveries: [live('91ac04e')] },
      say('us', 'Shipbox', '昨天 09:29', '已经改好上线，刷新后再试试。'),
      gap('隔了 1 天 · 周宁再次回复'),
      say('person', '周宁', '10:02', '快了一些，但今天早上还是要等三四秒。'),
      { kind: 'round', n: 2, trigger: '上线后返工', runner: 'claude', model: 'opus-5.6', start: '10:03', outcome: '执行中', tone: 'run', deliveries: [] }
    ],
    facts: [['提交人', '周宁'], ['项目', 'demo-web'], ['页面', '/'], ['工单', 'wo-1039', true], ['带上的技能', 'shipbox-integrate'], ['会话', '3c18e7d9', true], ['分支', 'shipbox/wo-1039', true]],
    linked: [{ name: '江南', time: '昨天 09:20', text: '首页转圈转了好久。' }, { name: '许可', time: '昨天 09:41', text: '早会前打开后台特别慢。' }],
    logs: ['GET /api/stats 504（3 次）', 'Long task 1,240 ms at home/load.ts'],
    actions: [...act('takeover', 'cancel'), { name: 'triage', blocked: busy }]
  },
  {
    id: 'wo-1040', rail: ['done', 'done', 'now', 'todo', 'todo', 'todo'],
    spend: { triage: 0.17, work: 0, own: 0.17 }, spent: { total: '8 分', work: '7 分' }, rework: 0, retry: 0,
    story: [
      say('person', '罗一', '10:31', '输入完整手机号，显示没有这个客户，可是用姓名能搜到。'),
      { kind: 'judge', text: '老客户的号码存了空格或区号，搜索时要求完全一致。', accept: ['带空格、带 +86 的号码都能搜到'], model: 'haiku-5.5', sec: 17, cost: 0.17 },
      { kind: 'round', n: 1, trigger: '首次处理', runner: 'claude', model: 'sonnet-5.6', start: '10:32', outcome: '执行中', tone: 'run', deliveries: [] }
    ],
    facts: [['提交人', '罗一'], ['项目', 'back-office'], ['页面', '/customers'], ['工单', 'wo-1040', true], ['会话', 'e5047a1c', true], ['分支', 'shipbox/wo-1040', true]],
    actions: [...act('takeover', 'cancel'), { name: 'triage', blocked: busy }, { name: 'to_requirement', blocked: '该工单正在后台执行，请先中止运行后再转入需求池' }]
  },
  {
    id: 'wo-1030', rail: ['done', 'done', 'now', 'todo', 'todo', 'todo'],
    now: { title: '3 张子单，做完 1 张', text: '子单按顺序做，各自检查、各自上线。全部做完后回到这里，由你确认再告诉方圆。', tone: 'run' },
    spend: { triage: 0.24, work: 9.34, own: 5.1 }, spent: { total: '21 小时', work: '32 分' }, rework: 0, retry: 0,
    children: { mode: '按顺序', items: [
      { id: 'wo-1030-1', seq: 1, title: '下单送积分', state: 'done', label: '已上线', paths: ['src/points', 'db/points.sql'] },
      { id: 'wo-1030-2', seq: 2, title: '退款时扣回积分', state: 'now', label: '执行中', paths: ['src/refunds'], after: 1 },
      { id: 'wo-1030-3', seq: 3, title: '会员页显示积分明细', state: 'todo', label: '排队', paths: ['src/member'], after: 2 }
    ] },
    story: [
      say('person', '方圆', '昨天 14:20', '想做会员积分：下单送、退款要扣回来，客人能自己查。'),
      { kind: 'judge', text: '涉及数据、退款和会员页三处，需要先看代码再定怎么做。', accept: ['下单送积分', '退款扣回', '会员页能查明细'], model: 'haiku-5.5', sec: 28, cost: 0.24 },
      { kind: 'round', n: 1, trigger: '首次处理', runner: 'claude', model: 'opus-5.6', start: '昨天 14:22', sec: 338, cost: 4.13, outcome: '提出拆分', tone: 'quiet', note: '建议拆成三张有先后关系的子单。', deliveries: [] },
      say('ai', '你', '昨天 14:40', '同意拆分，按顺序做。')
    ],
    facts: [['提交人', '方圆'], ['项目', 'demo-web'], ['页面', '/member'], ['工单', 'wo-1030', true]],
    actions: [...act('takeover'), { name: 'close', blocked: '还有未完成的子工单，请先处理完或忽略子工单' }]
  },
  {
    id: 'wo-1030-2', rail: ['done', 'skip', 'now', 'todo', 'todo', 'todo'],
    spend: { triage: 0, work: 0, own: 0 }, spent: { total: '3 分', work: '3 分' }, rework: 0, retry: 0,
    story: [
      { kind: 'judge', text: '来自拆分方案的第 2 项，只改退款相关的代码。', accept: ['全额退款扣回全部积分', '部分退款按比例扣'], model: 'opus-5.6', sec: 0, cost: 0 },
      { kind: 'round', n: 1, trigger: '首次处理', runner: 'claude', model: 'sonnet-5.6', start: '11:12', outcome: '执行中', tone: 'run', deliveries: [] }
    ],
    facts: [['项目', 'demo-web'], ['只改这里', 'src/refunds'], ['工单', 'wo-1030-2', true], ['分支', 'shipbox/wo-1030-2', true]],
    actions: act('takeover', 'cancel')
  },
  {
    id: 'wo-1030-3', rail: ['done', 'skip', 'todo', 'todo', 'todo', 'todo'],
    now: { title: '排在第 2 单后面', text: '要用到退款扣减后的积分记录，第 2 单上线后自动开始。', tone: 'quiet' },
    spend: { triage: 0, work: 0, own: 0 }, spent: { total: '排队中' }, rework: 0, retry: 0,
    story: [{ kind: 'judge', text: '来自拆分方案的第 3 项。', accept: ['能看到每笔积分的来源和时间'], model: 'opus-5.6', sec: 0, cost: 0 }],
    facts: [['项目', 'demo-web'], ['只改这里', 'src/member'], ['工单', 'wo-1030-3', true]],
    actions: act('cancel')
  },
  {
    id: 'wo-1038', rail: ['done', 'done', 'todo', 'todo', 'todo', 'todo'],
    now: { title: '在排队', text: '3 个位置都在用，前面的做完后自动开始。', tone: 'quiet' },
    spend: { triage: 0.16, work: 0, own: 0.16 }, spent: { total: '1 小时 30 分' }, rework: 0, retry: 0,
    story: [
      say('person', '江南', '09:47', '今天打的标签全往左偏了两三毫米。'),
      { kind: 'judge', text: '标签模板的左边距少算了打印机的留白，适合自动修。', accept: ['打印出来左右留白一样'], model: 'haiku-5.5', sec: 20, cost: 0.16 }
    ],
    facts: [['提交人', '江南'], ['项目', 'back-office'], ['页面', '/labels'], ['工单', 'wo-1038', true]],
    actions: [...act('cancel'), { name: 'triage', blocked: busy }]
  },
  {
    id: 'wo-1034', rail: ['done', 'done', 'now', 'todo', 'todo', 'todo'],
    now: { title: '你在处理这张单', text: 'AI 已经停下。改完后可以交还，它会接着检查和上线。', tone: 'run', lead: 'handback', second: 'close' },
    spend: { triage: 0.18, work: 2.72, own: 1.3 }, spent: { total: '16 小时', work: '9 分' }, rework: 0, retry: 0,
    story: [
      say('person', '方圆', '昨天 19:22', '发票抬头改成公司名，开出来还是个人。'),
      { kind: 'judge', text: '开票接口读的是下单时的抬头，适合自动修。', accept: ['改完抬头后重新开票用新的'], model: 'haiku-5.5', sec: 19, cost: 0.18 },
      { kind: 'round', n: 1, trigger: '首次处理', runner: 'claude', model: 'sonnet-5.6', start: '昨天 19:24', sec: 541, cost: 2.72, outcome: '你接手了', tone: 'quiet', note: '已经改好读取的位置，还差重新开票的入口。', deliveries: [] }
    ],
    facts: [['提交人', '方圆'], ['项目', 'demo-web'], ['页面', '/invoices'], ['工单', 'wo-1034', true], ['会话', '77e0c1d4', true], ['分支', 'shipbox/wo-1034', true]],
    actions: act('handback', 'close')
  },
  {
    id: 'wo-1035', rail: ['done', 'now', 'todo', 'todo', 'todo', 'todo'],
    now: { title: '在等许可补充', text: '许可回复后会自动重新判断。想直接开始也可以。', tone: 'quiet', second: 'run' },
    spend: { triage: 0.24, work: 0, own: 0.24 }, spent: { total: '15 小时', wait: '等用户 15 小时' }, rework: 0, retry: 0,
    story: [
      say('person', '许可', '昨天 20:14', '登录之后有时候又回到首页，要再登一次。'),
      { kind: 'judge', text: '可能是登录过期，也可能是多个标签页互相影响，现有信息分不出来，先追问。', accept: [], model: 'haiku-5.5', sec: 25, cost: 0.24 },
      say('us', 'Shipbox', '昨天 20:16', '是每次都这样，还是隔一段时间才出现？用的是哪个浏览器？')
    ],
    facts: [['提交人', '许可'], ['项目', 'demo-web'], ['页面', '/login'], ['工单', 'wo-1035', true]],
    actions: act('run', 'triage', 'to_requirement', 'takeover', 'close', 'defer', 'drop')
  },
  {
    id: 'wo-1019', rail: ['done', 'done', 'skip', 'skip', 'skip', 'skip'],
    now: { title: '已搁置', text: '等新的图表配色定下来。', tone: 'quiet', lead: 'wake' },
    spend: { triage: 0.15, work: 0, own: 0.15 }, spent: { total: '5 天' }, rework: 0, retry: 0,
    story: [say('person', '许可', '12月18日', '晚上开深色模式，图表的字几乎看不见。')],
    facts: [['提交人', '许可'], ['项目', 'demo-web'], ['页面', '/reports'], ['工单', 'wo-1019', true]],
    actions: act('wake', 'close', 'drop')
  },
  {
    id: 'wo-1036', rail: ['done', 'done', 'done', 'done', 'done', 'done'],
    now: { title: '已自动上线', text: '收到退款成功的通知后，订单状态会马上更新。', tone: 'done' },
    spend: { triage: 0.19, work: 3.99, own: 1.6 }, spent: { total: '16 分', work: '11 分' }, rework: 0, retry: 0,
    story: [
      say('person', '周宁', '昨天 21:20', '退款已经到账了，订单上还写着处理中。'),
      { kind: 'judge', text: '退款通知到了，但没有更新订单状态，适合自动修。', accept: ['退款到账后订单显示已退款'], model: 'haiku-5.5', sec: 18, cost: 0.19 },
      { kind: 'round', n: 1, trigger: '首次处理', runner: 'claude', model: 'sonnet-5.6', start: '昨天 21:21', sec: 663, cost: 3.99, outcome: '已上线', tone: 'done', note: '收到通知后直接更新订单状态，补了 3 项测试。', deliveries: [live('7c21e9a')] },
      say('us', 'Shipbox', '昨天 21:36', '已修好并上线，刷新页面就能看到。')
    ],
    facts: [['提交人', '周宁'], ['项目', 'demo-web'], ['页面', '/orders'], ['工单', 'wo-1036', true], ['提交', '7c21e9a', true]],
    actions: act('run')
  },
  {
    id: 'wo-1030-1', rail: ['done', 'skip', 'done', 'done', 'done', 'done'],
    now: { title: '已自动上线', text: '付款成功后按实付金额送积分，写入积分记录。', tone: 'done' },
    spend: { triage: 0, work: 5.21, own: 2.4 }, spent: { total: '19 分', work: '18 分' }, rework: 0, retry: 0,
    story: [{ kind: 'round', n: 1, trigger: '首次处理', runner: 'claude', model: 'sonnet-5.6', start: '昨天 19:29', sec: 1084, cost: 5.21, outcome: '已上线', tone: 'done', note: '付款成功后按实付金额送积分。', deliveries: [live('d4470bc')] }],
    facts: [['项目', 'demo-web'], ['只改这里', 'src/points'], ['工单', 'wo-1030-1', true], ['提交', 'd4470bc', true]],
    actions: []
  },
  {
    id: 'wo-1031', rail: ['done', 'done', 'skip', 'skip', 'skip', 'skip'],
    now: { title: 'AI 直接答复了，没有改代码', text: '提交人问的是用法。', tone: 'quiet' },
    spend: { triage: 0.09, work: 0, own: 0.09 }, spent: { total: '2 分' }, rework: 0, retry: 0,
    story: [
      say('person', '江南', '昨天 15:11', '客户换地址了，在哪里改？'),
      say('us', 'Shipbox', '昨天 15:13', '打开订单，点右上角「编辑」，改完保存就行。已发货的订单不能改。')
    ],
    facts: [['提交人', '江南'], ['项目', 'demo-web'], ['页面', '/orders'], ['工单', 'wo-1031', true]],
    actions: act('run')
  },
  {
    id: 'wo-1028', rail: ['done', 'done', 'done', 'done', 'done', 'done'],
    now: { title: '返工两次后上线', text: '所有页面共用一套取整规则：先按件打折，再取整，再相加。', tone: 'done' },
    spend: { triage: 0.41, work: 18.51, own: 9.7 }, spent: { total: '2 天 4 小时', work: '1 小时 12 分', wait: '等用户 1 天 20 小时' }, rework: 2, retry: 1,
    story: [
      say('person', '罗一', '12月19日 13:02', '同一单，列表显示 99.9，打印出来是 100。'),
      { kind: 'round', n: 1, trigger: '首次处理', runner: 'claude', model: 'sonnet-5.6', start: '12月19日 13:05', sec: 702, cost: 3.6, outcome: '已上线', tone: 'done', note: '打印改用列表的取整方式。', deliveries: [live('0a6b1f7')] },
      gap('隔了 20 小时 · 罗一再次回复'),
      say('person', '罗一', '12月20日 09:14', '打印对了，但是改价以后又差一分钱。'),
      { kind: 'round', n: 2, trigger: '上线后返工', runner: 'claude', model: 'sonnet-5.6', start: '12月20日 09:15', sec: 930, cost: 4.8, outcome: '执行失败', tone: 'fail', error: '超过 15 分钟没有完成', deliveries: [] },
      { kind: 'round', n: 3, trigger: '失败重试', runner: 'claude', model: 'opus-5.6', start: '12月20日 09:41', sec: 1204, cost: 5.31, outcome: '已上线', tone: 'done', note: '改价也走同一套规则。', deliveries: [live('b83e0d2')] },
      gap('隔了 1 天 · 罗一再次回复'),
      say('person', '罗一', '12月21日 16:30', '多件商品加起来还是会差。'),
      { kind: 'round', n: 4, trigger: '上线后返工', runner: 'claude', model: 'opus-5.6', start: '12月21日 16:31', sec: 1486, cost: 4.8, outcome: '已上线', tone: 'done', note: '把取整集中到一个函数，三处都改用它，补了 14 项测试。', deliveries: [push('6e19c50', '验图没过', 'quiet', 'fail'), live('f27da81')] }
    ],
    facts: [['提交人', '罗一'], ['项目', 'back-office'], ['页面', '/orders'], ['工单', 'wo-1028', true], ['提交', 'f27da81', true]],
    actions: act('run')
  },
  {
    id: 'wo-1029',
    now: { title: '3 个人提过同一件事', text: '预研已经做完，可以直接转为开发。', tone: 'wait', lead: 'develop', second: 'research' },
    spend: { triage: 0.31, work: 2, own: 1.1 }, spent: { total: '2 天' }, rework: 0, retry: 0,
    need: {
      brief: '每个月底把各门店的销售拼成一张表，再发给财务。现有导出已经带门店字段，缺的是按月汇总和分门店的工作表。',
      people: ['方圆', '罗一', '江南'], related: [['wo-1023', '导出时记住上次选的列'], ['wo-1044', '门店盘点：扫码录入、差异对账、导出']], digest: '整理于 2 小时前',
      draft: '沿用现有导出，加一个「按月汇总」选项；每个门店一张工作表，第一张是合计。预计改 4 个文件，不动数据库。需要你定的是：退货算在原月份还是退货当月。'
    },
    story: [
      say('person', '方圆', '12月21日 11:20', '每个月底都要把各门店的数据拼成一张表，希望能直接导出。'),
      say('person', '罗一', '12月21日 15:42', '我也要，最好第一页是合计。'),
      say('person', '江南', '昨天 09:30', '盘点结果也想一起导出。')
    ],
    facts: [['主题', '报表导出'], ['项目', 'back-office'], ['工单', 'wo-1029', true], ['整理和预研', '¥2.31']],
    actions: act('develop', 'to_feedback', 'research', 'digest', 'check', 'follow_up', 'defer', 'close', 'drop')
  },
  {
    id: 'wo-1023',
    now: { title: '需求明确，改动很小', text: '可以和「按门店导出月度汇总」一起做。', tone: 'quiet', lead: 'develop', second: 'research' },
    spend: { triage: 0.08, work: 0, own: 0.08 }, spent: { total: '4 天' }, rework: 0, retry: 0,
    need: { brief: '每次导出都要重新勾选列，希望记住上次的选择。', people: ['江南'], related: [['wo-1029', '按门店导出月度汇总']], digest: '整理于 4 天前' },
    story: [say('person', '江南', '12月19日 10:33', '导出的列每次都要重新勾，能不能记住？')],
    facts: [['主题', '报表导出'], ['项目', 'back-office'], ['工单', 'wo-1023', true]],
    actions: act('develop', 'to_feedback', 'research', 'digest', 'check', 'follow_up', 'defer', 'close', 'drop')
  },
  {
    id: 'wo-1024',
    now: { title: '有 2 条新补充还没整理', text: '摘要是补充之前写的，先重新整理再决定。', tone: 'quiet', lead: 'digest', second: 'develop' },
    spend: { triage: 0.12, work: 0, own: 0.12 }, spent: { total: '3 天' }, rework: 0, retry: 0,
    need: { brief: '备注已经随列表返回，只需要多显示一列，并处理长文字。', people: ['江南'], related: [], digest: '有新补充，待整理' },
    story: [
      say('person', '江南', '12月20日 16:08', '订单列表能不能直接看到备注，不用一个个点进去。'),
      say('person', '江南', '昨天 17:25', '备注长的话显示前面一段就行。'),
      say('person', '江南', '10:12', '最好能按有没有备注筛选。')
    ],
    facts: [['主题', '订单列表'], ['项目', 'back-office'], ['工单', 'wo-1024', true]],
    actions: act('develop', 'to_feedback', 'research', 'digest', 'check', 'follow_up', 'defer', 'close', 'drop')
  }
]

export const faults: Fault[] = [
  { id: 'e-7c1', app: 'demo-web', from: '页面', message: "TypeError: Cannot read properties of undefined (reading 'price')", count: 46, seen: '6 分前', routes: ['/checkout', '/cart', '/orders/new'], release: '2026.12.23-2',
    stack: 'at lineTotal (src/cart/total.ts:18:27)\nat Array.map (<anonymous>)\nat CartSummary (src/cart/Summary.tsx:41:20)' },
  { id: 'e-3a9', app: 'back-office', from: '服务端', message: 'Request timed out after 10000 ms: GET /api/reports/monthly', count: 12, seen: '38 分前', routes: ['/reports'], release: '2026.12.22-4',
    stack: 'at withTimeout (server/lib/timeout.ts:22:11)\nat monthlyReport (server/reports/monthly.ts:57:9)' },
  { id: 'e-b40', app: 'demo-web', from: '页面', message: 'ChunkLoadError: Loading chunk member failed', count: 3, seen: '2 小时前', routes: ['/member'], release: '2026.12.21-1',
    stack: 'at loadChunk (runtime.js:1:8842)\nat lazy (src/routes.tsx:12:31)' }
]

export const finds: Find[] = [
  { id: 'f-201', app: 'demo-web', from: '自动巡检', title: '结算页的运费在换地址后没有重算', route: '/checkout', time: '08:10', text: '把收货地址从市区换成外省，运费仍显示 8 元，提交后变成 18 元。三次都能重现。' },
  { id: 'f-198', app: 'back-office', from: '站内助手', title: '客户备注超过 200 字会被截断', route: '/customers', time: '昨天', text: '用户让我帮忙保存一段备注，保存后只剩前 200 字，页面没有任何提示。' },
  { id: 'f-195', app: 'demo-web', from: '外部助手', title: '首页首屏请求偏多', route: '/', time: '昨天', text: '首屏发出 11 个请求，其中 4 个是同一个统计接口。', order: 'wo-1039' }
]

export const stats: Stats = {
  people: [['收到方案', 14], ['点开创建', 9], ['创建成功', 6], ['想做成公共功能', 2]],
  tiles: [
    { name: '从反馈到解决', value: '24 分', note: '中位数，最慢的一成超过 3 小时' },
    { name: '一次上线', value: '71%', note: '24 单里有 17 单' },
    { name: '返工', value: '5 单', note: '全部工单共处理 43 轮' },
    { name: '花费', value: '¥168.40', note: '其中自己承担 ¥61.20' }
  ],
  spans: [{ name: '5 分内', count: 3 }, { name: '5–15 分', count: 6 }, { name: '15–30 分', count: 8 }, { name: '30–60 分', count: 5 }, { name: '1 小时以上', count: 6 }],
  redo: [
    { id: 'wo-1028', title: '打折后的价格四舍五入不一致', app: 'back-office', rounds: 4, rework: 2, retry: 1, cost: 18.92, lead: '2 天 4 小时' },
    { id: 'wo-1039', title: '首页要等七八秒才出来', app: 'demo-web', rounds: 2, rework: 1, retry: 0, cost: 6.33, lead: '1 天 2 小时' },
    { id: 'wo-1037', title: '批量改价后列表没有刷新', app: 'back-office', rounds: 3, rework: 0, retry: 2, cost: 12.86, lead: '2 小时 11 分' },
    { id: 'wo-1041', title: '商品图上传后变模糊', app: 'back-office', rounds: 2, rework: 0, retry: 1, cost: 0.64, lead: '58 分' }
  ],
  shipped: [
    { id: 'wo-1036', title: '退款成功仍显示处理中', app: 'demo-web', time: '昨天 21:36', cost: 4.18, own: 1.6, shots: 2 },
    { id: 'wo-1030-1', title: '下单送积分', app: 'demo-web', time: '昨天 19:48', cost: 5.21, own: 2.4, shots: 1 },
    { id: 'wo-1028', title: '打折后的价格四舍五入不一致', app: 'back-office', time: '12月21日 17:02', cost: 18.92, own: 9.7, shots: 3 }
  ]
}

const base: Rules = {
  mode: 'triage', runner: 'claude',
  switches: { autoShip: true, review: true, fixBugs: true, improve: false, answer: true, noise: true, shots: true, heal: true, append: true },
  workers: 3,
  models: { 分诊: 'haiku-5.5', 修缺陷: 'sonnet-5.6', 做改进: 'sonnet-5.6', 简单的单: 'haiku-5.5', 难的单: 'opus-5.6', 上线前复查: 'opus-5.6', 排障: 'opus-5.6' },
  prices: [{ match: 'haiku-5.5', set: ['1.00', '0.10', '1.25', '5.00'] }, { match: 'sonnet-5.6', set: ['3.00', '0.30', '3.75', '15.00'] }, { match: 'opus-5.6' }],
  skills: [['自动修', 'shipbox-integrate、项目检查'], ['人工接管', 'shipbox-customize'], ['追问用户', '没有']],
  own: []
}
export const rules: Record<string, Rules> = {
  '': base,
  'back-office': { ...base, switches: { ...base.switches, answer: false }, models: { ...base.models, 修缺陷: 'opus-5.6' }, own: ['answer', '修缺陷'] }
}
export const health: Health = { connected: true, heal: { app: 'back-office', error: 'bun install: lockfile had changes, but lockfile is frozen', orders: ['wo-1041', 'wo-1043'], since: '14 分前' } }
