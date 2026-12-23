import type { ActionName, Detail, Order } from './types'

const busy = '工单正在处理中，不能重新分诊。可以补充要求或先中止运行。'
const act = (...names: ActionName[]) => names.map((name) => ({ name }))
const done = (n: number) => Array.from({ length: 6 }, (_, i) => (i < n ? 'done' : 'todo')) as Detail['rail']

export const orders: Order[] = [
  { id: 'wo-1042', title: '导出的订单金额少了两位小数', bucket: 'actionable', label: '待验收', tone: 'wait', app: 'demo-web', person: '周宁', day: '今天', time: '10:42', available: ['ship', 'run', 'reply', 'close', 'defer', 'drop'] },
  { id: 'wo-1041', title: '手机上键盘会挡住提交按钮', bucket: 'actionable', label: '推荐自动修', tone: 'wait', app: 'demo-web', person: '许可', day: '今天', time: '10:18', available: ['run', 'reply', 'triage', 'to_requirement', 'close', 'defer', 'drop'] },
  { id: 'wo-1037', title: '批量改价后列表没有刷新', bucket: 'actionable', label: '合并冲突', tone: 'fail', app: 'back-office', person: '罗一', day: '今天', time: '09:05', available: ['run', 'reply', 'close', 'defer', 'drop'] },
  { id: 'wo-1033', title: '两张优惠券能不能同时用', bucket: 'actionable', label: '待决定', tone: 'wait', app: 'demo-web', person: '方圆', day: '昨天', time: '18:30', available: ['reply', 'to_requirement', 'close', 'defer', 'drop'] },
  { id: 'wo-1040', title: '用手机号搜不到老客户', bucket: 'active', label: '修复中', tone: 'run', app: 'back-office', person: '罗一', day: '今天', time: '10:31', activity: '正在跑客户搜索的测试', elapsed: 412, available: ['note', 'cancel', 'reply'] },
  { id: 'wo-1039', title: '首页要等七八秒才出来', bucket: 'active', label: '验证中', tone: 'run', app: 'demo-web', person: '周宁', day: '今天', time: '10:02', activity: '对比修改前后的加载时间', elapsed: 1286, available: ['note', 'cancel', 'reply'] },
  { id: 'wo-1038', title: '标签打印整体偏左', bucket: 'active', label: '排队中', tone: 'quiet', app: 'back-office', person: '江南', day: '今天', time: '09:47', activity: '本项目并发已满', available: ['note', 'cancel', 'reply'] },
  { id: 'wo-1035', title: '登录后有时又跳回首页', bucket: 'waiting', label: '等补充', tone: 'quiet', app: 'demo-web', person: '许可', day: '昨天', time: '20:14', available: ['run', 'reply', 'close', 'defer', 'drop'] },
  { id: 'wo-1029', title: '按门店导出月度汇总', bucket: 'requirements', label: '高优先级', tone: 'wait', app: 'back-office', person: '方圆 等 3 人', day: '12月21日', time: '11:20', available: ['develop', 'reply', 'defer', 'drop'] },
  { id: 'wo-1024', title: '订单列表加一列备注', bucket: 'requirements', label: '中优先级', tone: 'quiet', app: 'back-office', person: '江南', day: '12月20日', time: '16:08', available: ['develop', 'reply', 'defer', 'drop'] },
  { id: 'wo-1019', title: '深色模式下图表看不清', bucket: 'deferred', label: '已搁置', tone: 'quiet', app: 'demo-web', person: '许可', day: '12月18日', time: '14:52', available: ['wake', 'reply', 'close', 'drop'] },
  { id: 'wo-1036', title: '退款成功仍显示处理中', bucket: 'archived', label: '已上线', tone: 'done', app: 'demo-web', person: '周宁', day: '昨天', time: '21:36', available: ['run', 'reply'] },
  { id: 'wo-1031', title: '在哪里改收货地址', bucket: 'archived', label: '已回复，无需改代码', tone: 'quiet', app: 'demo-web', person: '江南', day: '昨天', time: '15:11', available: ['run', 'reply'] }
]

export const details: Detail[] = [
  {
    id: 'wo-1042', rail: done(4), shot: 'export-before', proof: 'export-after',
    messages: [
      { from: 'person', text: '导出的表里金额是 128，页面上明明是 128.50，财务对不上账。', time: '10:42' },
      { from: 'us', text: '收到，已经找到原因，改好后告诉你。', time: '10:44' }
    ],
    change: { text: '导出时金额被取整了。现在和页面一样保留两位小数，以前导出的文件不受影响。', files: [['src/orders/export.ts', 6, 2], ['src/orders/export.test.ts', 18, 0]], checks: '42 项检查通过' },
    facts: [['提交人', '周宁'], ['项目', 'demo-web'], ['页面', '/orders'], ['执行', 'claude'], ['用时', '8 分 12 秒'], ['费用', '¥3.42'], ['分支', 'shipbox/wo-1042']],
    actions: [...act('ship', 'run', 'close', 'defer', 'drop'), { name: 'triage' }, { name: 'to_requirement' }]
  },
  {
    id: 'wo-1041', rail: done(2), shot: 'keyboard',
    messages: [{ from: 'person', text: '填完备注想提交，按钮在键盘下面，点不到。', time: '10:18' }],
    verdict: '键盘弹出后页面高度没有跟着变，底部按钮被盖住。只涉及一个页面的样式，适合自动修。',
    facts: [['提交人', '许可'], ['项目', 'demo-web'], ['页面', '/orders/new'], ['设备', 'iPhone · Safari'], ['费用', '¥0.18']],
    actions: act('run', 'triage', 'to_requirement', 'close', 'defer', 'drop')
  },
  {
    id: 'wo-1037', rail: ['done', 'done', 'done', 'done', 'fail', 'todo'],
    messages: [{ from: 'person', text: '批量改完价格要手动刷新，不然还是老价格。', time: '09:05' }],
    issue: '合入时和主分支冲突，改动还在，没有上线。冲突文件：src/pricing/list.tsx',
    change: { text: '改价成功后重新读取当前这一页，停留位置不变。', files: [['src/pricing/list.tsx', 11, 4]], checks: '38 项检查通过' },
    facts: [['提交人', '罗一'], ['项目', 'back-office'], ['页面', '/pricing'], ['执行', 'claude'], ['用时', '14 分 40 秒'], ['费用', '¥5.07'], ['分支', 'shipbox/wo-1037']],
    actions: [...act('run', 'triage', 'close', 'defer', 'drop'), { name: 'to_requirement' }]
  },
  {
    id: 'wo-1033', rail: done(2),
    messages: [{ from: 'person', text: '客人有一张满减、一张新人券，结算时只能选一张。是坏了还是本来就这样？', time: '18:30' }],
    verdict: '代码里写明每单限用一张，不是故障。要不要放开，会影响毛利，需要你来定。',
    facts: [['提交人', '方圆'], ['项目', 'demo-web'], ['页面', '/checkout'], ['费用', '¥0.21']],
    actions: act('to_requirement', 'triage', 'close', 'defer', 'drop')
  },
  {
    id: 'wo-1040', rail: ['done', 'done', 'now', 'todo', 'todo', 'todo'],
    messages: [{ from: 'person', text: '输入完整手机号，显示没有这个客户，可是用姓名能搜到。', time: '10:31' }],
    plan: [
      { title: '在测试数据里重现', state: 'done' },
      { title: '找到手机号的匹配规则', state: 'done' },
      { title: '忽略号码里的空格和区号', state: 'done' },
      { title: '跑客户搜索的测试', state: 'now' },
      { title: '写更新说明', state: 'todo' }
    ],
    facts: [['提交人', '罗一'], ['项目', 'back-office'], ['页面', '/customers'], ['执行', 'claude'], ['费用', '¥1.96'], ['分支', 'shipbox/wo-1040']],
    actions: [...act('cancel'), { name: 'triage', blocked: busy }, { name: 'to_requirement', blocked: '该工单正在后台执行，请先中止运行后再转入需求池' }]
  },
  {
    id: 'wo-1039', rail: ['done', 'done', 'done', 'now', 'todo', 'todo'],
    messages: [{ from: 'person', text: '早上打开首页要等七八秒，同事也一样。', time: '10:02' }],
    plan: [
      { title: '记录现在的加载时间', state: 'done' },
      { title: '合并重复的统计请求', state: 'done' },
      { title: '对比修改前后', state: 'now' }
    ],
    facts: [['提交人', '周宁'], ['项目', 'demo-web'], ['页面', '/'], ['执行', 'codex'], ['费用', '¥4.33'], ['分支', 'shipbox/wo-1039']],
    actions: [...act('cancel'), { name: 'triage', blocked: busy }]
  },
  {
    id: 'wo-1038', rail: done(2),
    messages: [{ from: 'person', text: '今天打的标签全往左偏了两三毫米。', time: '09:47' }],
    verdict: '标签模板的左边距少算了打印机的留白，适合自动修。前一个任务结束后自动开始。',
    facts: [['提交人', '江南'], ['项目', 'back-office'], ['页面', '/labels'], ['费用', '¥0.16']],
    actions: [...act('cancel'), { name: 'triage', blocked: busy }]
  },
  {
    id: 'wo-1035', rail: done(2),
    messages: [
      { from: 'person', text: '登录之后有时候又回到首页，要再登一次。', time: '20:14' },
      { from: 'us', text: '是每次都这样，还是隔一段时间才出现？用的是哪个浏览器？', time: '20:16' }
    ],
    facts: [['提交人', '许可'], ['项目', 'demo-web'], ['页面', '/login'], ['费用', '¥0.24']],
    actions: act('run', 'triage', 'to_requirement', 'close', 'defer', 'drop')
  },
  {
    id: 'wo-1029',
    messages: [{ from: 'person', text: '每个月底都要把各门店的数据拼成一张表，希望能直接导出。', time: '11:20' }],
    verdict: '三个人提过同一件事。现有导出已经有门店字段，缺的是按月汇总和分门店的工作表。',
    facts: [['提交人', '方圆 等 3 人'], ['项目', 'back-office'], ['主题', '报表导出'], ['相关反馈', '3 条'], ['费用', '¥0.31']],
    actions: act('develop', 'defer', 'drop')
  },
  {
    id: 'wo-1024',
    messages: [{ from: 'person', text: '订单列表能不能直接看到备注，不用一个个点进去。', time: '16:08' }],
    verdict: '备注已经随列表返回，只需要多显示一列，并处理长文字。',
    facts: [['提交人', '江南'], ['项目', 'back-office'], ['主题', '订单列表'], ['费用', '¥0.12']],
    actions: act('develop', 'defer', 'drop')
  },
  {
    id: 'wo-1019', rail: done(2),
    messages: [{ from: 'person', text: '晚上开深色模式，图表的字几乎看不见。', time: '14:52' }],
    facts: [['提交人', '许可'], ['项目', 'demo-web'], ['页面', '/reports'], ['费用', '¥0.15']],
    actions: act('wake', 'close', 'drop')
  },
  {
    id: 'wo-1036', rail: done(6),
    messages: [
      { from: 'person', text: '退款已经到账了，订单上还写着处理中。', time: '17:20' },
      { from: 'us', text: '已修好并上线，刷新页面就能看到。', time: '21:36' }
    ],
    change: { text: '收到退款成功的通知后，订单状态会马上更新。', files: [['src/refunds/status.ts', 9, 3]], checks: '40 项检查通过' },
    facts: [['提交人', '周宁'], ['项目', 'demo-web'], ['页面', '/orders'], ['执行', 'claude'], ['用时', '11 分 03 秒'], ['费用', '¥4.18'], ['提交', '7c21e9a']],
    actions: act('run')
  },
  {
    id: 'wo-1031', rail: ['done', 'done', 'skip', 'skip', 'skip', 'skip'],
    messages: [
      { from: 'person', text: '客户换地址了，在哪里改？', time: '15:11' },
      { from: 'us', text: '打开订单，点右上角「编辑」，改完保存就行。已发货的订单不能改。', time: '15:13' }
    ],
    facts: [['提交人', '江南'], ['项目', 'demo-web'], ['页面', '/orders'], ['费用', '¥0.09']],
    actions: act('run')
  }
]
