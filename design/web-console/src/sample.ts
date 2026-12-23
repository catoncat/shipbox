import type { Child, Delivery, Detail, Entry, Fault, Live, Need, Order, Rules, Source, Stage, State, Stats, Tone } from './types'

const ago = (min: number, sec = 0) => Date.now() - (min * 60 + sec) * 1000
const steps = (at: number, ...titles: string[]): Live['steps'] => titles.map((title, i) => ({ title, state: i < at ? 'done' : i === at ? 'now' : 'todo' }))
const say = (from: 'person' | 'us' | 'ai', name: string, time: string, text: string, files?: string[]): Entry => ({ kind: 'say', from, name, time, text, files })
const gap = (text: string): Entry => ({ kind: 'gap', text })
const judge = (text: string, accept: string[], sec = 20, cost = 0.18): Entry => ({ kind: 'judge', text, accept, model: 'haiku-5.5', sec, cost })
/** 检查、并入、推送、上线依次是什么状态。 */
const push = (sha: string, label: string, tone: Tone, ...s: Stage[]): Delivery => ({ sha, label, tone, stages: ['检查', '并入', '推送', '上线'].map((name, i) => [name, s[i] ?? 'todo']) })
const shipped = (sha: string) => push(sha, '已上线', 'done', 'done', 'done', 'done', 'done')
type Round = Extract<Entry, { kind: 'round' }>
const round = (n: number, trigger: string, model: string, start: string, rest: Partial<Round> & Pick<Round, 'outcome' | 'tone'>): Entry => ({ kind: 'round', n, trigger, runner: model === 'codex' ? 'codex' : 'claude', model, start, deliveries: [], ...rest })

const order = (id: string, title: string, app: string, source: Source, stage: number, state: State, label: string, now: string, at: number, round: number, cost: number, rest: Partial<Order> = {}): Order =>
  ({ id, title, app, source, stage, state, label, now, at, round, cost, runner: 'claude', ...rest })

export const orders: Order[] = [
  order('wo-1040', '用手机号搜不到老客户', 'back-office', '反馈', 4, 'run', '检查中', '42 项测试过了 31 项', ago(2, 14), 1, 2.86, { person: '罗一',
    live: { steps: steps(3, '在测试数据里重现', '找到手机号的匹配规则', '忽略空格和区号', '跑客户搜索的测试', '写更新说明'), files: ['M src/customers/search.ts', 'M src/customers/search.test.ts'], helpers: [] } }),
  order('wo-1037', '批量改价后列表没有刷新', 'back-office', '反馈', 3, 'run', '冲突后重做', '从最新主线重做，刷新已经接到新的价格列表', ago(6, 12), 3, 8.25, { person: '罗一',
    live: { steps: steps(2, '看懂前两轮做过什么', '拉取最新主线', '把刷新接到新的价格列表', '跑检查'), files: ['M src/pricing/usePriceList.ts', 'M src/pricing/list.tsx'], said: '早上的重构换了读取价格的写法，正在按新写法接',
      helpers: [{ id: 'c7709b15', active: true, steps: 12, sec: 138, last: '检查其他页面有没有用到旧接口' }, { id: '21be44d0', active: false, steps: 27, sec: 305, last: '整理了前两轮的改动' }] } }),
  order('wo-1030', '会员积分：下单送、退款扣、能查明细', 'demo-web', '反馈', 3, 'run', '子单 1/3', '拆成 3 单按顺序做', ago(1260), 1, 9.58, { person: '方圆', split: true }),
  order('wo-1030-2', '退款时扣回积分', 'demo-web', '拆分', 3, 'run', '修改中', '部分退款按比例扣，和发放规则对齐', ago(3, 8), 1, 0, { parent: 'wo-1030', seq: 2,
    live: { steps: steps(1, '读懂积分的发放规则', '退款时写一笔扣减', '补上部分退款的情况', '跑检查'), files: ['M src/refunds/settle.ts'], helpers: [] } }),
  order('wo-1030-3', '会员页显示积分明细', 'demo-web', '拆分', 3, 'queue', '排队', '等第 2 单上线', ago(190), 0, 0, { parent: 'wo-1030', seq: 3 }),
  order('wo-1048', '购物车合计偶尔算不出来', 'demo-web', '报错', 1, 'run', '核实中', '正对着最新代码找原因，这个报错出现过 46 次', ago(1, 5), 0, 0.12,
    { live: { steps: steps(1, '读报错的位置', '看哪些情况会缺价格', '给出结论'), files: [], helpers: [] } }),
  order('wo-1049', '换收货地址后运费没有重算', 'demo-web', '线索', 2, 'run', '判断中', '已核实是真的，正在定做到什么算好', ago(0, 24), 0, 0.31,
    { live: { steps: steps(1, '看核实的结论', '写清做到什么算好'), files: [], helpers: [] } }),
  order('wo-1034', '发票抬头改了不生效', 'demo-web', '反馈', 3, 'hand', '你在处理', '接手窗口开着', ago(64), 1, 2.9, { person: '方圆' }),
  order('wo-1038', '标签打印整体偏左', 'back-office', '反馈', 3, 'queue', '排队', '3 个位置都在用，前面没有别的单', ago(92), 0, 0.16, { person: '江南' }),

  order('wo-1039', '首页要等七八秒才出来', 'shop-app', '反馈', 3, 'heal', '等额度', '额度恢复后接着做', ago(38), 2, 6.33, { person: '周宁', runner: 'codex', fault: 'quota' }),
  order('wo-1045', '切换门店后库存没更新', 'shop-app', '反馈', 3, 'heal', '等额度', '额度恢复后接着做', ago(31), 1, 1.04, { person: '许可', runner: 'codex', fault: 'quota' }),
  order('wo-1046', '订单备注里的表情变成问号', 'shop-app', '反馈', 3, 'heal', '等额度', '额度恢复后接着做', ago(22), 1, 0.52, { person: '江南', runner: 'codex', fault: 'quota' }),
  order('wo-1041', '商品图上传后变模糊', 'back-office', '反馈', 3, 'heal', '等环境修好', '还没开始改，装依赖就退出了', ago(18), 3, 0.64, { person: '许可', fault: 'deps' }),
  order('wo-1043', '供应商电话保存后又变回去', 'back-office', '反馈', 3, 'heal', '等环境修好', '还没开始改，装依赖就退出了', ago(15), 1, 0.38, { person: '罗一', fault: 'deps' }),
  order('wo-1042', '导出的订单金额少了两位小数', 'demo-web', '反馈', 6, 'stuck', '上线没确认', '改动已并入，不知道线上是不是新版', ago(26), 1, 3.42, { person: '周宁', fault: 'unknown' }),

  order('wo-1035', '登录后有时又跳回首页', 'demo-web', '反馈', 2, 'reply', '等许可回复', '问了：是每次都这样，还是隔一段时间才出现？', ago(900), 0, 0.24, { person: '许可' }),
  order('wo-1019', '深色模式下图表看不清', 'demo-web', '反馈', 2, 'later', '已搁置', '等新的图表配色定下来', ago(7200), 0, 0.15, { person: '许可' }),

  order('wo-1047', '月度报表打不开，一直转圈', 'back-office', '报错', 6, 'done', '已上线', '把一次读全年改成按月读', ago(140), 1, 3.77),
  order('wo-1032', '客户备注超过 200 字会被截断', 'back-office', '线索', 1, 'done', '不成立', '核实过两次：数据库和页面都支持 2000 字', ago(205), 0, 0.46),
  order('wo-1036', '退款成功仍显示处理中', 'demo-web', '反馈', 6, 'done', '已上线', '收到退款通知后马上更新订单状态', ago(830), 1, 4.18, { person: '周宁' }),
  order('wo-1030-1', '下单送积分', 'demo-web', '拆分', 6, 'done', '已上线', '付款成功后按实付金额送积分', ago(938), 1, 5.21, { parent: 'wo-1030', seq: 1 }),
  order('wo-1031', '在哪里改收货地址', 'demo-web', '反馈', 2, 'done', '已答复', '问的是用法，直接告诉了提交人', ago(1210), 0, 0.09, { person: '江南' }),
  order('wo-1028', '打折后的价格四舍五入不一致', 'back-office', '反馈', 6, 'done', '已上线', '所有页面共用一套取整规则', ago(2580), 4, 18.92, { person: '罗一' })
]

export const faults: Fault[] = [
  { id: 'unknown', app: 'demo-web', stage: 6, state: 'stopped', title: 'demo-web 发布到一半断了，不知道线上是哪个版本', text: '没有设置查线上版本的命令，所以不敢重复发布。补上以后会先查，再决定要不要重发。', at: ago(26), fix: { node: 'ship', name: '补上这条命令' } },
  { id: 'quota', app: 'shop-app', stage: 3, state: 'waiting', title: 'codex 的额度用完了', text: '到点先放 1 单去试，通了再放其余的。', at: ago(38), due: Date.now() + 11 * 60_000 },
  { id: 'deps', app: 'back-office', stage: 3, state: 'repairing', title: 'back-office 装不上依赖', text: '试过 3 次都一样，Shipbox 正在自己查原因，修好后接着做。', at: ago(18), error: 'bun install: lockfile had changes, but lockfile is frozen' }
]

const kids: Child[] = [
  { id: 'wo-1030-1', seq: 1, title: '下单送积分', state: 'done', label: '已上线', paths: ['src/points', 'db/points.sql'] },
  { id: 'wo-1030-2', seq: 2, title: '退款时扣回积分', state: 'now', label: '修改中', paths: ['src/refunds'], after: 1 },
  { id: 'wo-1030-3', seq: 3, title: '会员页显示积分明细', state: 'todo', label: '排队', paths: ['src/member'], after: 2 }
]
const none = { triage: 0.18, rework: 0, retry: 0 }
const facts = (id: string, page: string, session?: string): Detail['facts'] => [['页面', page], ['工单', id, true], ...(session ? [['会话', session, true], ['分支', `shipbox/${id}`, true]] as Detail['facts'] : [])]
const frozen = 'bun install: lockfile had changes, but lockfile is frozen'

export const details: Detail[] = [
  { id: 'wo-1040', ...none, spent: { total: '14 分', work: '12 分' }, facts: facts('wo-1040', '/customers', 'e5047a1c'), story: [
    say('person', '罗一', '10:31', '输入完整手机号，显示没有这个客户，可是用姓名能搜到。'),
    judge('老客户的号码存了空格或区号，搜索时要求完全一致。', ['带空格、带 +86 的号码都能搜到']),
    round(1, '首次处理', 'sonnet-5.6', '10:32', { outcome: '检查中', tone: 'run' })] },
  { id: 'wo-1037', ...none, retry: 2, spent: { total: '2 小时 11 分', work: '31 分', wait: '等重试 9 分' }, facts: facts('wo-1037', '/pricing', '6d2e90b4'), story: [
    say('person', '罗一', '09:05', '批量改完价格要手动刷新，不然还是老价格。'),
    judge('保存成功后没有重新读取当前页，适合自动修。', ['改完立刻看到新价格', '停留在原来那一页']),
    round(1, '首次处理', 'sonnet-5.6', '09:07', { sec: 880, cost: 5.07, outcome: '并入时冲突', tone: 'fail', note: '改价成功后重新读取当前这一页。', error: 'CONFLICT (content): src/pricing/list.tsx', deliveries: [push('b10c7de', '并入时冲突', 'fail', 'done', 'fail')] }),
    round(2, '自动解冲突', 'sonnet-5.6', '09:31', { sec: 611, cost: 3, outcome: '并入时冲突', tone: 'fail', note: '在原来的会话里同步了主线。检查时主线又进了一次提交，同一段再次冲突。', error: 'CONFLICT (content): src/pricing/list.tsx', deliveries: [push('5f0a9e3', '并入时冲突', 'fail', 'done', 'fail')] }),
    gap('原来的改动已留底，换高难模型从最新主线重做'),
    round(3, '冲突后重做', 'opus-5.6', '11:09', { outcome: '修改中', tone: 'run' })] },
  { id: 'wo-1030', ...none, rail: ['done', 'done', 'done', 'now', 'todo', 'todo', 'todo'], spent: { total: '21 小时', work: '32 分' }, children: kids, facts: facts('wo-1030', '/member'), story: [
    say('person', '方圆', '昨天 14:20', '想做会员积分：下单送、退款要扣回来，客人能自己查。'),
    judge('涉及数据、退款和会员页三处，先看代码再定怎么做。', ['下单送积分', '退款扣回', '会员页能查明细']),
    round(1, '首次处理', 'opus-5.6', '昨天 14:22', { sec: 338, cost: 4.13, outcome: '已自动拆成 3 单', tone: 'quiet', note: '后一单要用前一单的数据，所以按顺序做，各自检查、各自上线。' })] },
  { id: 'wo-1030-2', ...none, triage: 0, rail: ['done', 'skip', 'skip', 'now', 'todo', 'todo', 'todo'], spent: { total: '3 分', work: '3 分' }, facts: [['只改这里', 'src/refunds'], ['工单', 'wo-1030-2', true]], story: [
    judge('来自拆分方案的第 2 项，只改退款相关的代码。', ['全额退款扣回全部积分', '部分退款按比例扣'], 0, 0),
    round(1, '首次处理', 'sonnet-5.6', '11:12', { outcome: '修改中', tone: 'run' })] },
  { id: 'wo-1048', ...none, triage: 0.12, spent: { total: '1 分' }, facts: [['第一次出现', '今天 08:52'], ['版本', '2026.12.23-2'], ['工单', 'wo-1048', true]], raw: {
    message: "TypeError: Cannot read properties of undefined (reading 'price')", count: 46, routes: ['/checkout', '/cart', '/orders/new'], stack: 'at lineTotal (src/cart/total.ts:18:27)\nat Array.map (<anonymous>)\nat CartSummary (src/cart/Summary.tsx:41:20)' }, story: [] },
  { id: 'wo-1049', ...none, triage: 0.31, spent: { total: '3 分' }, facts: facts('wo-1049', '/checkout'), story: [
    say('person', '自动巡检', '11:20', '把收货地址从市区换成外省，运费仍显示 8 元，提交后变成 18 元。三次都能重现。'),
    judge('核实为真：运费只在打开页面时算一次，换地址后没有重算。', [], 74, 0.31)] },
  { id: 'wo-1034', ...none, spent: { total: '16 小时', work: '9 分' }, facts: facts('wo-1034', '/invoices', '77e0c1d4'), story: [
    say('person', '方圆', '昨天 19:22', '发票抬头改成公司名，开出来还是个人。'),
    judge('开票接口读的是下单时的抬头，适合自动修。', ['改完抬头后重新开票用新的']),
    round(1, '首次处理', 'sonnet-5.6', '昨天 19:24', { sec: 541, cost: 2.72, outcome: '你接手了', tone: 'quiet', note: '已经改好读取的位置，还差重新开票的入口。' })] },
  { id: 'wo-1039', ...none, triage: 0.2, rework: 1, spent: { total: '1 天 2 小时', work: '35 分', wait: '等用户 22 小时' }, facts: facts('wo-1039', '/', '3c18e7d9'), story: [
    say('person', '周宁', '昨天 09:12', '早上打开首页要等七八秒，同事也一样。'),
    judge('首屏同时请求了 11 个接口，其中统计最慢。只改前端就能见效。', ['早高峰首页 2 秒内能用']),
    round(1, '首次处理', 'codex', '昨天 09:14', { sec: 812, cost: 5.1, outcome: '已上线', tone: 'done', note: '统计改成首屏之后再读，首页从 7.8 秒降到 3.1 秒。', deliveries: [shipped('91ac04e')] }),
    gap('隔了 1 天 · 周宁再次回复'),
    say('person', '周宁', '10:02', '快了一些，但今天早上还是要等三四秒。'),
    round(2, '上线后返工', 'codex', '10:03', { sec: 1184, cost: 1.03, outcome: '额度用完', tone: 'wait', note: '找到首屏重复请求了四次统计，刚开始合并。', error: 'You have hit your usage limit' })],
    linked: [{ name: '江南', time: '昨天 09:20', text: '首页转圈转了好久。' }, { name: '许可', time: '昨天 09:41', text: '早会前打开后台特别慢。' }], logs: ['GET /api/stats 504（3 次）', 'Long task 1,240 ms at home/load.ts'] },
  ...([['wo-1041', '/products', '上传的商品图放大以后很糊，原图是清楚的。', '上传时压缩得太狠，缩略图被当成了原图。', '放大后和原图一样清楚'], ['wo-1043', '/suppliers', '改了供应商的电话，保存提示成功，刷新又变回旧的。', '保存接口漏了电话字段。', '保存后刷新仍是新电话']] as const).map(([id, page, text, why, good], i): Detail => ({
    id, ...none, retry: i ? 0 : 2, spent: { total: i ? '21 分' : '58 分', work: i ? '1 分' : '4 分' }, facts: facts(id, page), story: [
      say('person', i ? '罗一' : '许可', i ? '10:55' : '10:18', text), judge(why, [good]),
      ...Array.from({ length: i ? 1 : 3 }, (_, n) => round(n + 1, n ? '自动再试' : '首次处理', 'sonnet-5.6', ['10:20', '10:24', '10:31'][n]!, { sec: 74, cost: 0.15, outcome: '装依赖失败', tone: 'fail', error: frozen }))] })),
  { id: 'wo-1042', ...none, rail: ['done', 'done', 'done', 'done', 'done', 'done', 'fail'], shot: 'export-before', proof: 'export-after', proofNote: '验图版本 4e81c2f', spent: { total: '39 分', work: '8 分' }, facts: facts('wo-1042', '/orders', 'a91f03c7'), story: [
    say('person', '周宁', '10:42', '导出的表里金额是 128，页面上明明是 128.50，财务对不上账。', ['orders-12月.xlsx · 48 KB']),
    judge('导出时金额被取整。只影响导出，页面和数据库里的金额都对。', ['导出的金额和页面一致，保留两位小数', '以前导出的文件不受影响']),
    round(1, '首次处理', 'sonnet-5.6', '10:44', { sec: 492, cost: 3.24, outcome: '上线没确认', tone: 'fail', note: '导出改用和页面同一套金额格式。', error: '发布命令运行 3 分 12 秒后断开，没有返回结果', deliveries: [push('4e81c2f', '不知道有没有发出去', 'fail', 'done', 'done', 'done', 'fail')],
      notes: [['改动明细', ['src/orders/export.ts：金额改用 formatMoney', 'src/orders/export.test.ts：新增 3 项测试']], ['检查记录', ['类型检查通过', '42 项测试通过', '验图通过']]] })] },
  { id: 'wo-1047', ...none, spent: { total: '19 分', work: '11 分' }, facts: [['提交', '2f90b6c', true], ['工单', 'wo-1047', true]], raw: { message: 'Request timed out after 10000 ms: GET /api/reports/monthly', count: 12, routes: ['/reports'], stack: 'at withTimeout (server/lib/timeout.ts:22:11)\nat monthlyReport (server/reports/monthly.ts:57:9)' }, story: [
    judge('核实为真：一次读了全年数据，超过 10 秒就被断开。', ['打开月报 2 秒内出来'], 96, 0.4),
    round(1, '首次处理', 'sonnet-5.6', '09:02', { sec: 655, cost: 3.37, outcome: '已上线', tone: 'done', note: '改成只读当月，翻页时再读别的月份。报错已在收件箱标为解决。', deliveries: [shipped('2f90b6c')] })] },
  { id: 'wo-1032', ...none, triage: 0.46, rail: ['done', 'done', 'skip', 'skip', 'skip', 'skip', 'skip'], spent: { total: '4 分' }, facts: [['证据', 'src/customers/schema.ts:31'], ['工单', 'wo-1032', true]], story: [
    say('person', '站内助手', '08:10', '用户让我帮忙保存一段备注，保存后只剩前 200 字，页面没有任何提示。'),
    judge('不成立：字段上限是 2000 字，用 1200 字的备注试过能完整保存。', [], 88, 0.24),
    judge('另一个 AI 没看前一次的结论，独立查了一遍，也没有重现。', [], 71, 0.22)] },
  { id: 'wo-1036', ...none, spent: { total: '16 分', work: '11 分' }, facts: [['提交', '7c21e9a', true], ...facts('wo-1036', '/orders')], story: [
    say('person', '周宁', '昨天 21:20', '退款已经到账了，订单上还写着处理中。'),
    judge('退款通知到了，但没有更新订单状态，适合自动修。', ['退款到账后订单显示已退款']),
    round(1, '首次处理', 'sonnet-5.6', '昨天 21:21', { sec: 663, cost: 3.99, outcome: '已上线', tone: 'done', note: '收到通知后直接更新订单状态，补了 3 项测试。', deliveries: [shipped('7c21e9a')] }),
    say('us', 'Shipbox', '昨天 21:36', '已修好并上线，刷新页面就能看到。')] },
  { id: 'wo-1028', ...none, triage: 0.41, rework: 2, retry: 1, spent: { total: '2 天 4 小时', work: '1 小时 12 分', wait: '等用户 1 天 20 小时' }, facts: [['提交', 'f27da81', true], ...facts('wo-1028', '/orders')], story: [
    say('person', '罗一', '12月19日 13:02', '同一单，列表显示 99.9，打印出来是 100。'),
    round(1, '首次处理', 'sonnet-5.6', '12月19日 13:05', { sec: 702, cost: 3.6, outcome: '已上线', tone: 'done', note: '打印改用列表的取整方式。', deliveries: [shipped('0a6b1f7')] }),
    gap('隔了 20 小时 · 罗一再次回复'),
    say('person', '罗一', '12月20日 09:14', '打印对了，但是改价以后又差一分钱。'),
    round(2, '上线后返工', 'sonnet-5.6', '12月20日 09:15', { sec: 930, cost: 4.8, outcome: '超时', tone: 'fail', error: '超过 15 分钟没有完成' }),
    round(3, '自动再试', 'opus-5.6', '12月20日 09:41', { sec: 1204, cost: 5.31, outcome: '已上线', tone: 'done', note: '改价也走同一套规则。', deliveries: [shipped('b83e0d2')] }),
    gap('隔了 1 天 · 罗一再次回复'),
    say('person', '罗一', '12月21日 16:30', '多件商品加起来还是会差。'),
    say('ai', '你告诉 AI', '12月21日 16:31', '把取整集中到一个地方，别再一处一处补。'),
    round(4, '上线后返工', 'opus-5.6', '12月21日 16:31', { sec: 1486, cost: 4.8, outcome: '已上线', tone: 'done', note: '取整集中到一个函数，三处都改用它，补了 14 项测试。', deliveries: [push('6e19c50', '验图没过', 'quiet', 'fail'), shipped('f27da81')] })] }
]
/** 只有一句原话和一句判断的单，详情由它们拼出来。 */
export const brief: Record<string, [said: string, judged: string, page: string]> = {
  'wo-1030-3': ['', '来自拆分方案的第 3 项：能看到每笔积分的来源和时间。', '/member'],
  'wo-1030-1': ['', '来自拆分方案的第 1 项：付款成功后按实付金额送积分。', '/member'],
  'wo-1038': ['今天打的标签全往左偏了两三毫米。', '标签模板的左边距少算了打印机的留白，适合自动修。', '/labels'],
  'wo-1045': ['换到二店以后，库存还是一店的数字。', '切换门店时没有清掉上一家的库存，适合自动修。', '/stock'],
  'wo-1046': ['客人备注里打的笑脸，后台看全是问号。', '保存备注的接口没按表情能用的编码写入，适合自动修。', '/orders'],
  'wo-1035': ['登录之后有时候又回到首页，要再登一次。', '可能是登录过期，也可能是多个标签页互相影响，现有信息分不出来，先追问。', '/login'],
  'wo-1019': ['晚上开深色模式，图表的字几乎看不见。', '配色要跟着新的图表规范走，规范还没定。', '/reports'],
  'wo-1031': ['客户换地址了，在哪里改？', '问的是用法，不用改代码：打开订单，点右上角「编辑」。', '/orders']
}

export const needs: Need[] = [
  { id: 'wo-1033', title: '两张优惠券能不能同时用', app: 'demo-web', state: 'ask', from: '方圆提的，AI 判断会影响收钱', at: ago(42), cost: 0.71,
    goal: '客人手里有一张满减、一张新人券，结算时只能选一张，来问是不是坏了。代码里写明每单限用一张，所以不是故障，是一条规则要不要改。',
    done: ['结算页写明「每单可用几张」，客人不用来问'], not: ['不改已经发出去的券'],
    asks: [
      { id: 'stack', q: '一单最多用几张？', why: '现在是一张。放开成两张，按上个月的订单算，平均每单少收 6.4 元。', choices: [
        { name: '满减和新人券可以一起用', note: '只放开这一种组合', best: true, line: '满减券和新人券可以一起用，其他组合仍然只能用一张', say: '好，只放开满减加新人这一种。我把规则写进去了。' },
        { name: '仍然只能用一张', note: '只改提示文字', line: '每单仍然只能用一张，结算页说清楚原因', say: '那就不动规则，只把结算页的提示写清楚。' },
        { name: '任意两张', note: '让利最多', line: '任意两张券都可以一起用', say: '记下了。这样最多一单便宜 60 元，我会在结算页显示合计优惠。' }] },
      { id: 'floor', q: '叠加以后，实付有没有下限？', why: '满 100 减 40 加新人减 20，最低可以付到 40 元。', choices: [
        { name: '最多便宜到五折', best: true, line: '叠加后实付不低于原价的一半', say: '加上了五折的底线，超出的部分不再优惠。' },
        { name: '不设下限', line: '叠加后不设最低实付', say: '好，不设下限。' }] }
    ],
    talk: [{ from: 'ai', text: '我看了结算的代码和上个月的订单。限用一张是故意写的，不是故障。放开会少收钱，所以有两件事要你定。', time: '10:33' }],
    quotes: [{ name: '方圆', time: '昨天 18:30', text: '客人有一张满减、一张新人券，结算时只能选一张。是坏了还是本来就这样？' }] },
  { id: 'wo-1044', title: '门店盘点：扫码录入、差异对账', app: 'back-office', state: 'ask', from: '江南提的', at: ago(12), cost: 1.96,
    goal: '盘点时一边扫码一边记数量，录完马上看到哪些和账面对不上，不用再导到表格里比。',
    done: ['连续扫 20 件不用碰键盘，同一件自动累加', '列出账面和实盘不一致的商品，能一条条确认', '确认后更新库存，并留下谁改的'], not: ['这次不做导出，和「按门店导出月度汇总」一起做'],
    asks: [
      { id: 'lock', q: '盘点的时候，门店还能卖货吗？', why: '边卖边盘会算不准。锁住最简单，但门店要停一会儿。', choices: [
        { name: '能卖，自动扣掉盘点期间的销量', note: '多做约一单的量', best: true, line: '盘点期间照常卖货，对账时自动扣掉这段时间的销量', say: '可以做到。对账时会把盘点期间卖掉的数量单独列一栏，方便你核对。' },
        { name: '锁住，盘完再卖', note: '最快做完', line: '盘点期间这家门店不能出入库', say: '好，开始盘点时锁住这家门店，盘完自动解锁。' }] }
    ],
    talk: [
      { from: 'ai', text: '一次说了三件事：录入、对账、导出。导出和「按门店导出月度汇总」重复，要不要并过去？', time: '11:07' },
      { from: 'you', text: '并过去，先把录入和对账做好。', time: '11:15' },
      { from: 'ai', text: '并好了，这条里只留录入和对账。还差一个问题：盘点时门店停不停。', time: '11:16' }],
    quotes: [{ name: '江南', time: '11:06', text: '盘点想直接扫码录，录完告诉我哪些对不上，最后能导出来。' }] },
  { id: 'wo-1029', title: '按门店导出月度汇总', app: 'back-office', state: 'ready', from: '3 个人提过', at: ago(125), cost: 2.31,
    goal: '每个月底要把各门店的销售拼成一张表发给财务。现有导出已经带门店字段，缺的是按月汇总和分门店的工作表。',
    done: ['导出时多一个「按月汇总」，第一张表是合计，每个门店一张', '退货算在退货当月', '盘点结果可以一起导出'], not: ['不动数据库', '不做自动发邮件'], asks: [],
    talk: [
      { from: 'ai', text: '退货算在原月份，还是退货当月？财务两种都有人用。', time: '昨天 09:41' },
      { from: 'you', text: '退货当月，和收银一致。', time: '昨天 10:02' },
      { from: 'ai', text: '好。都清楚了，可以开工。', time: '昨天 10:02' }],
    quotes: [{ name: '方圆', time: '12月21日', text: '每个月底都要把各门店的数据拼成一张表，希望能直接导出。' }, { name: '罗一', time: '12月21日', text: '我也要，最好第一页是合计。' }, { name: '江南', time: '昨天', text: '盘点结果也想一起导出。' }] },
  { id: 'wo-1023', title: '导出时记住上次选的列', app: 'back-office', state: 'ready', from: '江南提的', at: ago(5760), cost: 0.08,
    goal: '每次导出都要重新勾选列，希望记住上次的选择。', done: ['再次导出时默认勾上次的列', '每个人记自己的'], not: [], asks: [],
    talk: [{ from: 'ai', text: '改动很小，没有要你定的。可以和「按门店导出月度汇总」一起做。', time: '12月19日' }],
    quotes: [{ name: '江南', time: '12月19日', text: '导出的列每次都要重新勾，能不能记住？' }] },
  { id: 'wo-1024', title: '订单列表加一列备注', app: 'back-office', state: 'work', from: '江南提的', at: ago(1, 20), cost: 0.12,
    goal: '备注已经随列表返回，只需要多显示一列，并处理长文字。', done: ['列表里直接看到备注', '太长时显示前面一段'], not: [], asks: [],
    talk: [{ from: 'ai', text: '江南又补充了两条，我正在并进来。', time: '11:23' }],
    quotes: [{ name: '江南', time: '12月20日', text: '订单列表能不能直接看到备注，不用一个个点进去。' }, { name: '江南', time: '昨天', text: '备注长的话显示前面一段就行。' }, { name: '江南', time: '11:22', text: '最好能按有没有备注筛选。' }] }
]

export const stats: Stats = {
  total: 28, alone: 26,
  hands: [
    { id: 'wo-1034', title: '发票抬头改了不生效', app: 'demo-web', did: '你接手改了代码', why: 'AI 改好了读取的位置，漏了重新开票的入口' },
    { id: 'wo-1028', title: '打折后的价格四舍五入不一致', app: 'back-office', did: '你补充了要求', why: 'AI 连着三轮各补一处，没有找到共同的原因' }
  ],
  tiles: [
    { name: '从收到到解决', value: '24 分', note: '中位数，最慢的一成超过 3 小时' },
    { name: '自己恢复', value: '9 次', note: '冲突 4 次，断线 3 次，额度 2 次' },
    { name: '上线后返工', value: '5 单', note: '全部工单共处理 43 轮' },
    { name: '花费', value: '¥168.40', note: '其中自己承担 ¥61.20' }
  ],
  spans: [{ name: '5 分内', count: 3 }, { name: '5–15 分', count: 6 }, { name: '15–30 分', count: 8 }, { name: '30–60 分', count: 5 }, { name: '1 小时以上', count: 6 }],
  people: [['收到方案', 14], ['点开创建', 9], ['创建成功', 6], ['想做成公共功能', 2]],
  redo: [
    { id: 'wo-1028', title: '打折后的价格四舍五入不一致', app: 'back-office', rounds: 4, rework: 2, retry: 1, cost: 18.92, lead: '2 天 4 小时' },
    { id: 'wo-1037', title: '批量改价后列表没有刷新', app: 'back-office', rounds: 3, rework: 0, retry: 2, cost: 8.25, lead: '还在做' },
    { id: 'wo-1039', title: '首页要等七八秒才出来', app: 'shop-app', rounds: 2, rework: 1, retry: 0, cost: 6.33, lead: '还在做' }
  ],
  shipped: [
    { id: 'wo-1047', title: '月度报表打不开，一直转圈', app: 'back-office', time: '2 小时前', cost: 3.77 },
    { id: 'wo-1036', title: '退款成功仍显示处理中', app: 'demo-web', time: '昨天 21:36', cost: 4.18 },
    { id: 'wo-1030-1', title: '下单送积分', app: 'demo-web', time: '昨天 19:48', cost: 5.21 }
  ]
}

const base: Rules = {
  on: { check: true, append: true, answer: true, noise: true, shots: true, fixBugs: true, improve: true, review: true, autoShip: true, recover: true, heal: true, repair: false },
  pick: { runner: 'claude', triage: 'haiku-5.5', bug: 'sonnet-5.6', improve: 'sonnet-5.6', heavy: 'opus-5.6', review: 'opus-5.6', heal: 'opus-5.6' },
  num: { workers: 3, timeout: 15, budget: 20, launches: 3 },
  text: { verify: 'bun run check', ship: 'bun run deploy', live: '', setup: 'bun install --frozen-lockfile', extra: '' },
  own: []
}
export const rules: Record<string, Rules> = {
  '': base,
  'shop-app': { ...structuredClone(base), pick: { ...base.pick, runner: 'codex' }, own: ['runner'] }
}
