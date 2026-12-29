// 英文界面。键是源码里的中文原文，缺一条或多一条 `bun run lint` 都会报。
// Terms: 工单 order · 想法 idea · 反馈 feedback · 线索 finding · 客户 customer · 你 you · 轮 run · 上线 ship / live · 合起来 combine
export const en = {
  // 外壳
  已复制远程链接: 'Remote link copied', '复制失败，请重试': 'Could not copy. Try again', 未连接: 'Not connected', 等待重启: 'Restart pending', 收件箱: 'Inbox', 已连接: 'Connected',
  远程链接: 'Remote link', 外观: 'Appearance', 跟随系统: 'System', 浅色: 'Light', 深色: 'Dark', 语言: 'Language', 金额: 'Currency', 桌面视图: 'Desktop view', 安装应用: 'Install app',
  当前任务完成后重启: 'Restarts when current work ends', '重启 Shipbox': 'Restart Shipbox', 当前任务完成后执行: 'After current work ends', 选择项目: 'Choose a project', 全部项目: 'All projects',
  项目: 'Project', 设置: 'Settings', 反馈: 'Feedback', 标注当前页: 'Mark up this page', 反馈记录: 'Feedback history', 新建: 'New', 类型: 'Type',
  内容: 'Details',
  提交中: 'Submitting',
  加载中: 'Loading', 连接中: 'Connecting', 收件箱未连接: 'Inbox not connected', 主导航: 'Main navigation', 连接和外观: 'Connection and appearance', 显示的是断开前的内容: 'Showing the last known state',
  启动后自动连接: 'Connects once Shipbox starts', 已复制启动命令: 'Start command copied', 重新连接: 'Reconnect', 有新版本: 'New version', 更新中: 'Updating', 更新: 'Update', 查看: 'View',
  '放大：{0}': 'Enlarge: {0}', 大图: 'Full size', 下一张: 'Next', 关闭: 'Close', 返回: 'Back', 收起: 'Show less', 展开全文: 'Show more', 内容加载失败: 'Could not load this part',
  复制命令: 'Copy command', 已复制命令: 'Command copied',

  'AI 说明的语言': 'Language AI writes in',

  '工单#页面': 'Orders', '想法#页面': 'Ideas', '自动核实#流程图': 'Automatic', '自动回复#流程图': 'Automatic',

  // 状态
  你: 'You', 客户: 'Customer', 等你: 'Needs you', 等客户: 'Waiting for customer', 想法: 'Idea', 已合进: 'Folded into', 不处理: 'Not doing', 已解决: 'Resolved', 还没确认上线: 'Not confirmed live yet', '等 Shipbox 重启后开始': 'Starts after Shipbox restarts',
  '你在处理，窗口已关闭': 'You were on it, the window is closed', 你正在处理: 'You are on it', 正在上线: 'Shipping', '刚收到，正在分诊': 'Just in, triaging', 正在开发: 'Developing', '排队中，项目并行数已满': 'Queued, the project is at its limit',
  等客户回复: 'Waiting for the customer to reply', '已经停下，发一句话就继续': 'Stopped. Send a message to continue', '改好了，等你看过': 'Done, waiting for your review', 正在核实: 'Verifying', '{0}，稍后重新核实': '{0}, will verify again later', 正在拆分: 'Splitting',
  '有新消息，接着处理': 'New message, continuing', 拆分方案等你确认: 'A split is waiting for you', 还没聊过: 'Nothing discussed yet', 检查没通过: 'Checks failed', 没有绑定代码仓库: 'No repository bound', 没开自动恢复: 'Automatic recovery is off',
  要你拿主意: 'Needs your decision', '没开自动分诊，等你开始': 'Automatic triage is off, waiting for you', '没开自动核实，等你开始': 'Automatic verification is off, waiting for you', '没开自动开发，等你开始': 'Automatic development is off, waiting for you',
  '改好了，等你上线': 'Done, waiting for you to ship', 正在准备: 'Preparing', 正在解决合并冲突: 'Resolving merge conflicts', 正在检查: 'Checking', 正在合并: 'Merging',

  已关闭: 'Closed',
  在终端运行命令后开始: 'Run the command in a terminal to start', 子工单处理中: 'Child orders running',
  排队中: 'Queued', 等待核实: 'Waiting to verify',
  核实通过: 'Verified',
  自动恢复未开启: 'Automatic recovery is off', 设置查询命令: 'Set version command', 调整费用上限: 'Change cost limit', 自动恢复设置: 'Recovery settings',
  '完成后 {0}': 'After: {0}', 反馈截图: 'Reported screenshot', 检查: 'Check', 合并: 'Merge', 上线: 'Ship', 未开始: 'Not started', 页面: 'Page', 对应提交: 'Commit',
  工单编号: 'Order ID', 代码目录: 'Worktree', 会话编号: 'Session ID', 接收: 'Intake', 核实: 'Verify', 分诊: 'Triage', 开发: 'Develop',
  进行中: 'Open', 已完成: 'Done',

  // 操作
  'AI 会开始处理': 'AI will start on it', '发给 AI': 'Send to AI', '已发给 AI': 'Sent to AI', 发给客户: 'Send to customer', 已发给客户: 'Sent to the customer', 我自己处理: 'I will handle it', 交给你处理了: 'It is yours now', 开始做: 'Start',
  改成想法: 'Turn into an idea', 已改成想法: 'Now an idea', 已经解决: 'Already resolved', '让 AI 停下': 'Stop the AI', 'AI 已停下': 'The AI stopped', 撤回这次改动: 'Undo this change', '撤回这次改动，恢复到改之前的样子': 'Undo this change and put it back the way it was',
  现在做: 'Do it now', 先记成想法: 'Save as an idea', 已有工单在做: 'Already covered by an order', 推荐: 'Recommended', 看完整内容: 'Read all of it', '另有 {0} 个工单因为同样的原因停下': '{0} more {0|order|orders} stopped for the same reason', 现在重试: 'Retry now',
  '不等了，直接做': 'Start without an answer', 重新打开窗口: 'Open the window again', 改成自动: 'Make it automatic', 不要了: 'Drop it', 打开: 'Open', 取消选中: 'Deselect',
  '交还 AI': 'Hand back to AI', '已交还 AI': 'Handed back to AI', 已上线: 'Live',
  方案调研: 'Research', 'AI 已回复': 'AI replied', 回复: 'Reply', 已回复: 'Replied',

  按方案拆分: 'Split as proposed',

  已拆分: 'Split', 撤销拆分: 'Undo split', 已撤销拆分: 'Split undone', 按推荐处理: 'Go with the recommendation',

  // 异常和恢复
  你处理的窗口已关闭: 'Your window was closed', 主分支检查没通过: 'Main branch fails its checks', 'AI 复查没通过': 'AI review blocked it', 'AI 复查没完成': 'AI review did not finish', 不确定有没有上线: 'Not sure whether it is live', 改动已被撤回: 'The change was undone',
  '停了太久，没有自动恢复': 'Stopped too long ago to recover', '没设版本查询命令，查不到线上版本': 'No version command, so the live version is unknown', '停下后代码有改动，没有自动恢复': 'Code changed after it stopped, not recovered',
  没有再次自动上线: 'Not shipped again automatically', 稍后自动重试: 'Will retry later', '你来处理#这一轮': 'You', 问了客户: 'Asked the customer', 改好了: 'Done', 已停下: 'Stopped', 结束: 'Ended',
  模型额度不足: 'Model quota used up', 模型服务异常: 'Model provider error', 模型响应中断: 'Model response cut off', 网络连接失败: 'Network connection failed',
  执行超时: 'Timed out', 'Shipbox 重启，执行中断': 'Interrupted by a Shipbox restart', 依赖安装失败: 'Dependency install failed',
  代码合并冲突: 'Merge conflict', 
  部署失败: 'Deploy failed', 执行失败: 'Failed',
  自动恢复已达次数上限: 'Recovery attempts used up', 自动恢复已达费用上限: 'Recovery cost limit reached', '自动处理已达每日总上限，有余量时自动继续': 'Daily limit for automatic work reached. Continues once there is room', 自动核实没有成功: 'Automatic verification failed', '等了太久，没有自动核实': 'Waited too long to be verified automatically', '本机缺少权限、空间或命令': 'Missing permission, disk space or a command',

  正在重试: 'Retrying', 已合并: 'Merged', 首次处理: 'First run', 返工: 'Rework', 补充反馈: 'New feedback', 重试: 'Retry', 手动开始: 'Started by hand', 自动恢复: 'Automatic recovery',
  自动重做: 'Rebuilt', 未完成: 'Unfinished', 合并未推送: 'Merged, not pushed',

  // 拒绝原因
  '你正在处理这个工单，关闭窗口后再交还 AI': 'You are on this order. Close the window, then hand it back', 'AI 正在处理，先让它停下': 'AI is working on it. Stop it first', 这个工单不在你手上: 'This order is not with you',
  '当前设置不能和 AI 聊想法': 'The settings do not allow talking to AI about ideas', '改动已被撤回，请单独处理': 'The change was undone. Handle it separately', '停下后代码有改动，请单独处理': 'Code changed after it stopped. Handle it separately',
  拆分过的工单不能合起来: 'A split order cannot be combined', 'AI 正在处理其中几个，稍后再合': 'AI is working on some of them. Combine them later', 不同项目的不能合起来: 'They belong to different projects', 至少选两条: 'Select at least two',
  '你在处理的工单要先交还 AI': 'Hand the order you are on back to AI first',
  'Shipbox 即将重启，暂不接受新任务': 'Shipbox is about to restart and takes no new work',
  工单已结束: 'The order is closed', '工单已更新，请重试': 'The order changed. Try again', 当前状态不支持此操作: 'Not available in this state',
  工单没有关联反馈: 'The order has no linked feedback', '正在等待 AI 回复，请稍候': 'Waiting for the AI to reply', 'AI 回复失败，请重试': 'The AI could not reply. Try again',
  请在父工单中操作: 'Use the parent order', 已拆分的工单不支持此操作: 'Not available for a split order', 子工单尚未全部完成: 'Some child orders are not finished', 父工单已结束: 'The parent order is closed', 前置子工单尚未完成: 'An earlier child order is not finished',
  前一个子工单尚未完成: 'The previous child order is not finished', 工单已拆分: 'The order is already split', '拆分方案已更新，请重试': 'The split plan changed. Try again', '已有同名工单，请先处理': 'An order with this title is open',
  '已有相同的工单，请先处理': 'The same order is already open', 方案关联的工单已结束: 'An order in the plan is closed', '子工单已开始处理，无法撤销': 'A child order has started, so this cannot be undone',
  线索已处理: 'The finding was already handled', 项目未在收件箱登记: 'The project is not registered in the inbox',
  请写明具体内容: 'Describe it in more detail', 不支持此文件类型: 'This file type is not supported', '附件不能超过 5 MB': 'Files can be up to 5 MB', 附件内容与文件类型不符: 'The content does not match the file type', '附件不能超过 20 个': 'Up to 20 files',
  '内容不能超过 4000 字': 'Up to 4000 characters', '提交失败，请重试': 'Could not submit. Try again', '回复发送失败，请重试': 'Could not send the reply. Try again', '反馈有新消息，请查看后重试': 'There is a new message. Read it, then try again',
  命令和路径仅支持在本机修改: 'Commands and paths can only be changed on the Shipbox computer', 当前账号无访问权限: 'This account has no access', 当前设备无访问权限: 'This device has no access', 自检已结束: 'The self-check has ended',
  正在确认上线结果: 'Checking the live version', 项目未配置代码仓库: 'The project has no repository',
  工单正在上线: 'The order is shipping', 没有可上线的改动: 'There is nothing to ship', 项目目录有未提交的改动: 'The project folder has uncommitted changes', 代码目录有未提交的改动: 'The worktree has uncommitted changes', 项目目录不在目标分支: 'The project folder is on another branch',
  无法连接代码仓库: 'Could not reach the Git remote', 'Shipbox 未运行': 'Shipbox is not running', 'Shipbox 无响应': 'Shipbox does not respond', '操作失败（{0}）': 'Failed ({0})', 附件读取失败: 'Could not read the file', 当前版本不支持此操作: 'Not supported in this version',
  '已保存，重启后开始': 'Saved. Starts after the restart', '已保存，工单暂未开始': 'Saved. The order has not started', '，{0} 个需单独处理': '. {0} {0|needs|need} separate handling', '{0} 个工单已开始恢复{1}': '{0} {0|order is|orders are} recovering{1}',
  '图片不能超过 20 MB': 'Images can be up to 20 MB', 附件: 'Files', '移除 {0}': 'Remove {0}', 上传截图或附件: 'Upload a screenshot or file', 可粘贴或拖入: 'Or paste or drop it',

  // 统计
  '全自动 {0} · 有人参与 {1} · 进行中 {2}': 'Automatic {0} · with a person {1} · open {2}', '近 7 天问你': 'Asked you, last 7 days', '按推荐 {0} · AI 自己定 {1} · 返工 {2}': 'As recommended {0} · AI decided {1} · reworked {2}',
  '≤5 分钟': '≤5 min', '5–15 分钟': '5–15 min', '15–30 分钟': '15–30 min', '30–60 分钟': '30–60 min', '>1 小时': '>1 h', 解决用时分布: 'Time to resolve', '{0}：{1} 个': '{0}: {1}', '{0} 个，占 {1}%': '{0} ({1}%)',
  解决用时中位数: 'Median time to resolve', 一次通过率: 'Right the first time', '返工 {0} 个工单': '{0} {0|order|orders} reworked', 平均费用: 'Average cost',
  '合计 {0}': 'Total {0}', 加载失败: 'Could not load', '{0} 个工单': '{0} {0|order|orders}', 返工和重试最多: 'Most rework and retries',
  暂无: 'None', '{0} 轮': '{0} {0|run|runs}', '返工 {0} 次': '{0} {0|rework|reworks}', '重试 {0} 次': '{0} {0|retry|retries}', 最近上线: 'Recently shipped', 统计: 'Statistics',
  流程: 'Flow', 开始处理: 'Start',

  // 时间和金额
  '约 {0}': '~{0}', '{0} 秒': '{0} s', '{0} 分 {1} 秒': '{0} min {1} s', '{0} 小时 {1} 分': '{0} h {1} min', '{0} 天 {1} 小时': '{0} d {1} h', 刚刚: 'just now', '{0} 分钟前': '{0} min ago', '{0} 小时前': '{0} h ago', '{0} 天前': '{0} d ago', 即将: 'soon',
  '用时 {0}': 'Took {0}',
  '{0} 秒后': 'in {0} s', '{0} 分钟后': 'in {0} min', '{0} 小时后': 'in {0} h', '{0} 月 {1} 日 {2}': '{0}/{1} {2}',

  '操作失败，请重试': 'That did not work. Try again', 处理中: 'Working', 'AI 处理中': 'AI is working', 已开始恢复: 'Recovery started',
  工单已创建: 'Order created', 已创建工单: 'Order created', 已保存: 'Saved',

  // 处理记录
  '第 {0} 轮{1}': 'Run {0}: {1}', 'AI 看过，整理了要求': 'AI read it and wrote down what to do', '正在看代码，不会改动': 'Reading the code, changing nothing', 对话: 'Conversation',
  '合进来 {0} 条，对话和截图都在': '{0} folded in, with their messages and screenshots', 'AI 开始第 {0} 轮': 'AI started run {0}', 'AI 开始处理': 'AI started', '没说清的地方，AI 这样定的': 'What was unclear, and what AI chose', 你开始自己处理: 'You took it on',
  改成了想法: 'Turned into an idea', 想法开始做: 'Work on the idea started', '{0}：{1}': '{0}: {1}', '这里面有 {0} 件事，分开处理': 'This contains {0} separate things, handled one by one', '拆得不对，直接说': 'If the split is wrong, just say so',
  '已交给 AI · 第 {0} 轮': 'With AI · run {0}', '开始做时交给 AI': 'AI gets this when work starts',
  'Amp 实扣 ${0}': 'Amp charged ${0}', 费用未记录: 'Cost not recorded', '{0} 结束': 'Ended {0}', 'AI 已读 · 第 {0} 轮': 'Read by AI · run {0}', 'AI 已读': 'Read by AI', 'AI 未读': 'Not read by AI yet', 验收标准: 'Acceptance criteria',

  轮次: 'Runs', 费用: 'Cost',

  // 流程
  跟随客户: 'Same as the customer', '标题、原因和问题，回复客户时始终用对方的语言': 'Titles, reasons and questions. Replies always use the language of the customer',
  '属实则开发，不属实则关闭，涉及权限或金额时问你': 'Starts what is real and closes what is not. Asks you about access and money', 停下等你: 'Stops and waits for you', '网络问题自动重试，其余停下等你': 'Retries network errors, stops and waits for you on others',
  '确认未上线后重新部署，无法确认则停下等你': 'Deploys again if it is not live. Stops and waits for you if that is unknown', 等你开始: 'You start these', '上线后通知客户，客户可重新打开工单': 'Tells the customer when it is live. They can reopen the order',
  通知客户: 'Tells customer', '检查通过后更新并重启，失败则恢复原版本': 'Updates and restarts after checks pass, restores the old version on failure', 改动已被撤回或代码被修改: 'Undone, or the code was changed', 打开想法: 'Open ideas',
  自定义命令: 'Custom command', '接收反馈，合并重复内容': 'Receives feedback and merges duplicates', 自动合并重复反馈: 'Merges repeats', 沿用已有会话: 'Reuse open sessions', 相同问题的新反馈发送到已打开的会话: 'New feedback on the same problem goes to the open session',
  每条反馈单独分诊: 'Each report is triaged on its own', 收件箱断开: 'Inbox disconnects', 重新连接后继续接收: 'Continues once it reconnects', 对照代码核实报错和线索: 'Checks errors and findings against the code', 自动核实: 'Verify automatically', 需开启自动分诊: 'Needs triage',
  手动核实: 'Verify by hand', '核实失败 3 次': 'Verification fails 3 times',
  额度不足或网络异常: 'Out of quota or offline', '稍后重试，不计次数': 'Retries later, not counted', 不属实但缺少代码依据: 'Not real, but no proof in the code', '由 AI 复现后处理': 'AI tries to reproduce it first', 确定处理方式和验收标准: 'Decides how to handle it and what counts as done',
  手动分诊: 'Triage by hand', 自动分诊: 'Triage automatically', 收到反馈后自动分诊: 'AI triages new feedback', '仅通知，不调用模型': 'Notifies only, no model calls', 分诊模型: 'Triage model', 自动回复: 'Reply automatically', '自动解答用法、追问缺失信息': 'Answers how-to questions and asks for missing details',
  手动回复: 'Reply by hand', 自动关闭无效反馈: 'Close noise automatically', 自动关闭误触和测试反馈: 'Closes accidental and test reports', 手动关闭: 'Close by hand', 识别截图: 'Read screenshots', 分诊时识别截图: 'Triage looks at screenshots', 仅使用文字: 'Text only',
  附加提示词: 'Extra instructions', 每次分诊时附加: 'Added to every triage', '例如：只改文案的反馈优先处理': 'Example: handle wording changes first', 分诊超时或无结果: 'Triage times out or returns nothing', '自动重试 1 次': 'Retries once', 在独立的代码目录中开发: 'Works in a separate worktree',
  '{0} · 并行 {1}': '{0} × {1}', 自动修复缺陷: 'Fix bugs automatically', 分诊后自动开始: 'Starts after triage', 自动开发小改进: 'Build small improvements automatically', 缺陷修复模型: 'Bug fix model', 小改进模型: 'Improvement model', 简单工单模型: 'Model for simple orders', 默认: 'Default',
  复杂工单模型: 'Model for complex orders', 并行工单数: 'Orders at once', 个: '', 单轮时限: 'Time limit per run', 分钟: 'min', 依赖安装命令: 'Install command', 开发前执行: 'Runs before development', '例如 bun install': 'Example: bun install',
  '等待后重试 1 个工单，成功后恢复其余': 'Waits, retries one order, then resumes the rest', 稍后从中断处继续: 'Continues later from where it stopped', 多次失败: 'Fails several times',
  '基于最新主分支重做，使用复杂工单模型': 'Rebuilds from the latest main with the model for complex orders', '执行项目检查和 AI 复查': 'Runs the project checks and an AI review', 未设置检查命令: 'No checks set', '检查和 AI 复查': 'Checks, review', 仅检查: 'Checks only',
  构建命令: 'Build command', '检查前同步主分支，再更新构建文件': 'Merges main and rebuilds committed output before the checks', '例如 bun run build': 'Example: bun run build', 检查命令: 'Check command', 通过后才能合并: 'Must pass before a merge', '例如 bun run check': 'Example: bun run check',
  'AI 复查': 'AI review', '改动涉及权限、数据库或依赖时复查': 'Reviews changes to access, databases or dependencies', 仅执行检查命令: 'Runs the check command only', 复查模型: 'Review model', 在原会话中修改后重新检查: 'Fixes it in the same session and checks again', '自动重试，最多 3 次': 'Retries up to 3 times',
  合并到主分支: 'Merges into main', 自动合并: 'Automatic', 手动上线: 'Ship by hand', 自动合并和上线: 'Merge and ship automatically', 检查通过后自动合并和上线: 'Merges and ships once checks pass', '在原会话中解决，失败则基于最新主分支重做': 'Resolves it in the same session, or rebuilds from the latest main',
  主分支恢复后自动重试: 'Retries once main is fixed', 部署并确认线上版本: 'Deploys and confirms the live version', 部署后确认版本: 'Confirms live', 未设置版本查询: 'No live check', 部署命令: 'Deploy command', '合并后执行，留空则使用项目的 deploy 脚本': 'Runs after a merge. Empty uses the project deploy script',
  '例如 bun run deploy': 'Example: bun run deploy', 版本查询命令: 'Version command', 用于确认部署结果: 'Confirms what is live', '例如 curl -s https://example.com/version': 'Example: curl -s https://example.com/version', '自动重试，仍失败则由 AI 分析日志': 'Retries, then AI reads the log', 部署中断: 'Deploy interrupted',
  拆分: 'Split', '将可独立验收的内容拆为子工单，按顺序处理': 'Splits work that can be accepted separately into child orders',
  自动拆分: 'Automatic', 确认后拆分: 'Asks first', 前置子工单未完成: 'An earlier child order is open', 后续子工单等待: 'Later ones wait', '解答用法，追问缺失信息': 'Answers how-to questions and asks for missing details', 关闭误触和测试反馈: 'Closes accidental and test reports',
  自动关闭: 'Automatic', 通知: 'Notify', 在次数和费用上限内自动恢复异常工单: 'Recovers failed orders within limits on attempts and cost',
  '单个工单上限 {0}': 'Up to {0} per order', 手动恢复: 'Recover by hand', 自动重试或重做: 'Retries or rebuilds', 单个工单费用上限: 'Cost limit per order', '每日总上限为该值的 5 倍': 'The daily limit is 5 times this', 元: 'CNY', 'Shipbox 自检': 'Shipbox self-check',
  '无法恢复时检查 Shipbox 自身问题': 'Looks for a fault in Shipbox when recovery fails', 仅显示异常: 'Only shows the problem', '自动修复 Shipbox': 'Repair Shipbox automatically', 仅分析原因: 'Only finds the cause',
  每小时自检上限: 'Self-checks per hour', 次: '', 不重复部署: 'Does not deploy again', 报错: 'Error', 线索: 'Finding', 项目设置: 'This project', 全局设置: 'All projects', 已开启: 'On', 未设置: 'Not set', 减少: 'Less', 增加: 'More',
  '未设置 · {0}': 'Not set · {0}', 保存: 'Save', '{0} 条': '{0}', '出现 {0} 次': 'Seen {0} {0|time|times}', 创建工单: 'Create order', 异常处理: 'When something fails', 当前工单: 'Orders here', '{0} 个': '{0}',

  // 列表
  '有 {0} 件事等你': '{0} {0|thing needs|things need} you', 没有要你定的事: 'Nothing needs you', '搜标题、客户或状态': 'Search title, customer or status', 没有找到: 'Nothing found', 还没有工单: 'No orders yet', '{0}未开单': '{0}, not yet orders',
  核实设置: 'Verification settings', 选几条: 'Select', 选几条合起来: 'Select what to combine', 已选的几条: 'Selected', '已选 {0} 条': '{0} selected', 合起来: 'Combine', '把这 {0} 条合成一个工单': 'Combine these {0} into one order',
  '只作参考，不受影响': 'For reference only, stays as it is', 留下这一条: 'This one stays', 合进来后关闭: 'Folded in and closed', 想怎么改: 'What do you want', '想怎么改？可以不写': 'What do you want? Optional', 已合成一条想法: 'Combined into one idea',
  '已合成一个工单，AI 会开始处理': 'Combined into one order. AI will start on it', 把这几个工单一起改: 'Handle these orders together',
  '接口报错 {0} · {1}': 'API error {0} · {1}', '接口报错 · {0}': 'API error · {0}', 网络请求失败: 'Network request failed', 页面资源加载失败: 'Page resource failed to load', 页面未处理报错: 'Unhandled runtime error', '页面脚本报错 · {0}': 'Script error · {0}',
  清空搜索: 'Clear search', 搜索工单: 'Search orders',
  取消选择: 'Clear selection', 选中: 'Select', 复制标题: 'Copy title', 已复制标题: 'Title copied', 复制报错原文: 'Copy error message', 已复制报错原文: 'Error message copied', 快捷操作: 'Quick actions', '{0} 条报错': '{0} {0|error|errors}', '{0} 条线索': '{0} {0|finding|findings}', 未开单: 'Not yet orders', '，': ', ',
  '{0}自动重试': 'Retries {0}',
  暂无未开单: 'Nothing pending',
  已切换到自检窗口: 'Switched to the self-check window', 'Shipbox 自检中': 'Shipbox self-check running',

  // 详情
  标题: 'Title', '等客户 {0}': 'waiting for customer {0}', 一起处理的反馈: 'Feedback handled together', '拆成了 {0} 个子工单': 'Split into {0} {0|order|orders}', '问题已发给客户，回复后 AI 继续处理': 'The question went to the customer. AI continues once they reply',
  相关的: 'Related', 直接回复客户: 'Reply to the customer', '哪里不对，直接说': 'Something wrong? Just say so', '跟 AI 说': 'Tell AI', 发给谁: 'Send to', '给 AI': 'To AI', 给客户: 'To customer', 更多: 'More', '想继续，发一句话就行': 'To continue, just send a message',
  '会告诉客户，以后发一句话还能继续': 'Tells the customer. A message later continues it', 以后发一句话还能继续: 'A message later continues it', '费用、用时和编号': 'Cost, time and IDs', '从「{0}」拆出来': 'Split from “{0}”',
  切换到窗口: 'Go to window', '{0}重试': 'Retries {0}', 报错原文: 'Original error',
  新增: 'Added', 删除: 'Deleted', 修改: 'Modified', '」「': '”, “', '「{0}」完成后开始': 'Starts after “{0}”', 同时处理: 'In parallel', 依次处理: 'One after another',
  未记录: 'Not recorded', '分诊 {0}': 'triage {0}', '另有 {0} 轮未记录': '{0} more {0|run|runs} not recorded', 用时: 'Time', 'AI 执行 {0}': 'AI {0}', '复制 {0}': 'Copy {0}', '已复制{0}': '{0} copied', 页面诊断: 'Page diagnostics',

  发送: 'Send',
  '已复制，可粘贴给 Agent': 'Copied. Paste it to your agent', 工单详情: 'Order details', '复制给本地 Agent': 'Copy for a local agent', 回到最新: 'Jump to latest',

  '已改 {0} 个文件': '{0} {0|file|files} changed',

  // 接入项目
  '此项目要求客户签名，还需由网站后端提供签名': 'This project needs signed customers. The backend of the site has to sign them',
  '交给 Agent 接入': 'Let your agent do it', '在项目文件夹中打开 Agent 并发送这句话，进度显示在下方': 'Open your agent in the project folder and send this. Progress shows below', '运行 ~/.local/bin/shipbox setup --guide，按说明把当前项目接入 Shipbox': 'Set up Shipbox in this project. Run ~/.local/bin/shipbox setup --guide and follow it.', 复制提示词: 'Copy the prompt', 已复制提示词: 'Prompt copied', '步骤，也可手动完成': 'Steps, which you can also do by hand',
  接入项目: 'Set up a project', 已有收件箱: 'Existing inbox', '只能接收在本机打开的网页，适合开发和试用': 'Works for pages opened on this computer. Good for development and trying it out', 地址: 'Address', 管理密钥: 'Admin token', '部署收件箱时设置的 SHIPBOX_ADMIN_TOKEN': 'SHIPBOX_ADMIN_TOKEN of the inbox',
  启用: 'Turn on', 连接: 'Connect', 收件箱已连接: 'Inbox connected', 保存网页提交的反馈: 'Keeps the reports from the web page', 本机: 'This computer', 无法连接收件箱: 'Could not reach the inbox', 管理密钥不正确: 'The admin token is wrong',
  网页的代码所在的文件夹: 'The folder with the code of the web page', 代码文件夹: 'Code folder', '本机上的 Git 仓库': 'A Git repository on this computer', 项目名: 'Project name', '小写字母、数字和连字符': 'Lowercase letters, digits and hyphens', 默认使用文件夹名: 'Folder name if empty',
  线上网址: 'Live address', '选填，本机打开的网页无需填写': 'Optional. Pages on this computer already work', 接入: 'Add', 项目已接入: 'Project added', 找不到此文件夹: 'This folder does not exist', '文件夹不是 Git 仓库': 'The folder is not a Git repository', 仓库还没有提交: 'The repository has no commit yet', 项目名已用于另一个文件夹: 'Another folder already uses this name', 网址格式不正确: 'The address is not valid', 项目名格式不正确: 'The project name is not valid',
  修改代码的程序: 'The program that changes the code', '未找到 Agent，支持 Claude Code、Codex、agy、pi 和 Amp': 'No agent found. Shipbox works with Claude Code, Codex, agy, pi and Amp', '未登录，在终端运行后重新检查': 'Not signed in. Run this in a terminal, then check again', 已登录: 'Signed in', '已安装，无法检查登录状态': 'Installed. Cannot tell whether it is signed in',
  '收到反馈后默认仅通知，在「流程」中开启自动处理': 'New reports only notify you at first. Turn on automatic work under Flow', 使用: 'Use', 重新检查: 'Check again', '本机未安装 Git，安装后重新检查': 'Git is not installed. Install it and check again',
  网页代码: 'Web page code', '粘贴到网页的 </body> 前': 'Paste it before </body> in the web page', 复制网页代码: 'Copy the code', 已复制网页代码: 'Code copied', '在本机打开网页并提交一条反馈，等待接收': 'Open the page on this computer and send a report. Waiting for it',
  '打开网页并提交一条反馈，等待接收': 'Open the page and send a report. Waiting for it', 已收到反馈: 'Report received', 查看工单: 'View orders',

  // 想法
  '先记着，你说开始才做': 'Kept for later. Nothing starts until you say so', 记一条想法: 'Write down an idea', 记下: 'Save', 还没有想法: 'No ideas yet', 想法已记下: 'Idea saved', 'AI 先看一遍，再按流程设置处理': 'AI reads it first, then the flow settings apply',
  '想解决什么问题，希望变成什么样': 'What problem to solve, and what it should become', '哪个页面、什么问题、希望变成什么样': 'Which page, what is wrong, what it should become', 'AI 正在看代码，不会改动': 'AI is reading the code and changes nothing',
  '只是记着，还没开始做': 'Kept for later, not started', '补充，或者问 AI': 'Add to it, or ask AI',
  提交: 'Submit',

  '取消': 'Cancel',

} as const
