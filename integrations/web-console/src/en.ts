// 英文界面。键是源码里的中文原文，缺一条或多一条 `bun run lint` 都会报。
// Terms: 工单 order · 想法 idea · 反馈 feedback · 线索 finding · 客户 customer · 轮 run · 上线 ship / live · 合并 merge / combine
export const en = {
  '无法合并，请同步主分支并重新检查': 'Cannot merge. Sync the main branch and check again',
  '部署失败，请查看工单检查结果': 'Deployment failed. Review the checks on the order',
  '未确认上线，请先核对线上版本': 'Deployment unconfirmed. Check the live version first',
  '同一项目正在上线，请稍后重试': 'Another order is deploying for this project. Try again later',
  '工单暂未开始，请刷新后重试': 'The order did not start. Refresh and try again', 仅重试此工单: 'Retry this order only',
  切换工具或模型: 'Switch tool or model', 仅选择工具: 'Choose tool only', 仅本次处理: 'This run only', 送达未确认: 'Delivery unconfirmed',
  默认工具: 'Default tool', 'Amp 本机': 'Amp local', 工具与模型: 'Tools and models', 工具: 'Tool', 模型: 'Model', 任务: 'Task',
  调查: 'Investigation', 缺陷修复: 'Bug fixes', 小改进: 'Improvements', 简单工单: 'Simple orders', 复杂工单: 'Complex orders',
  跟随全局: 'Use global choice', 跟随默认工具: 'Use default tool', 固定: 'Fixed', 全局: 'Global', 单独指定工具: 'Pin a tool',
  按缺陷或小改进选择: 'Use the bug or improvement setting', '问答 · {0}': 'Q&A · {0}', '方案调研 · {0}': 'Research · {0}',
  方案中的工具: 'Tools in this plan', 开发时优先按复杂度选择: 'Development overrides by complexity',
  已应用: 'Applied', 已删除方案: 'Plan deleted', 使用中: 'Active', 当前设置: 'Current settings', 选择方案: 'Choose plan',
  删除方案: 'Delete plan', 方案名称: 'Plan name', 保存并应用: 'Save and apply', 方案名称已存在: 'Name already used',
  请更换方案名称: 'Choose another name', 另存为: 'Save as', 存为方案: 'Save as plan', 应用: 'Apply', 撤销删除: 'Undo delete',
  工具默认模型: 'Tool default model', 选择工具: 'Choose tool', 搜索模型或输入完整名称: 'Search or enter a model ID',
  使用输入的名称: 'Use entered ID', '未在目录中': 'Not listed', '远程运行': 'Runs in the cloud',
  暂无模型目录: 'No model list', 本机配置: 'Local settings', 手动输入: 'Manual entry', 实时目录: 'Live list', 缓存目录: 'Cached list', 预设目录: 'Presets', 额度未知: 'Quota unknown',
  // 外壳
  已复制远程链接: 'Remote link copied', '复制失败，请重试': 'Could not copy. Try again', 未连接: 'Not connected', 等待重启: 'Restart pending', 收件箱: 'Inbox', 已连接: 'Connected',
  远程链接: 'Remote link', 外观: 'Appearance', 跟随系统: 'System', 浅色: 'Light', 深色: 'Dark', 语言: 'Language', 金额: 'Currency', 桌面视图: 'Desktop view', 安装应用: 'Install app',
  当前任务完成后重启: 'Restarts when current work ends', '重启 Shipbox': 'Restart Shipbox', 当前任务完成后执行: 'After current work ends', 选择项目: 'Choose a project', 全部项目: 'All projects',
  项目: 'Project', 设置: 'Settings', 反馈: 'Feedback', 标注当前页: 'Mark up this page', 反馈记录: 'Feedback history', 新建: 'New', 类型: 'Type',
  内容: 'Details',
  提交中: 'Submitting',
  加载中: 'Loading', 连接中: 'Connecting', 收件箱未连接: 'Inbox not connected', 主导航: 'Main navigation', 连接和外观: 'Connection and appearance', 当前显示断开前的内容: 'Showing the last known state',
  启动后自动连接: 'Connects once Shipbox starts', 已复制启动命令: 'Start command copied', 重新连接: 'Reconnect', 有新版本: 'New version', 更新中: 'Updating', 更新: 'Update', 查看: 'View',
  '放大：{0}': 'Enlarge: {0}', 大图: 'Full size', 下一张: 'Next', 关闭: 'Close', 返回: 'Back', 收起: 'Show less', 展开全文: 'Show more', 内容加载失败: 'Could not load this part',
  复制命令: 'Copy command', 已复制命令: 'Command copied',

  'AI 说明的语言': 'Language AI writes in',

  '工单#页面': 'Orders', '想法#页面': 'Ideas', '自动核实#流程图': 'Automatic', '自动回复#流程图': 'Automatic',

  // 状态
  你: 'You', 客户: 'Customer', 待处理: 'Needs action', 待客户回复: 'Waiting for customer', 想法: 'Idea', 已并入: 'Merged into', 不处理: 'Not doing', 已解决: 'Resolved', 未确认上线: 'Not confirmed live', '等待 Shipbox 重启后开始': 'Starts after Shipbox restarts',
  '人工处理中，窗口已关闭': 'Handled manually, window closed', 人工处理中: 'Handled manually', 正在上线: 'Shipping', 正在分诊: 'Triaging', 正在开发: 'Developing', '排队中，项目并行数已满': 'Queued, the project is at its limit',
  等待客户回复: 'Waiting for the customer to reply', '已停止，发送消息后继续': 'Stopped. Send a message to continue', '开发完成，待确认': 'Developed, waiting for review', 正在核实: 'Verifying', '{0}，稍后重新核实': '{0}, will verify again later', 正在拆分: 'Splitting',
  '收到新消息，继续处理': 'New message, continuing', 拆分方案待确认: 'Split plan needs confirmation', 暂无讨论: 'No discussion yet', 检查未通过: 'Checks failed', 未绑定代码仓库: 'No repository bound', 
  需要确认: 'Decision needed', '自动分诊未开启，需手动开始': 'Automatic triage is off. Start by hand', '自动核实未开启，需手动开始': 'Automatic verification is off. Start by hand', '自动开发未开启，需手动开始': 'Automatic development is off. Start by hand',
  '开发完成，待上线': 'Developed, ready to ship', 正在准备: 'Preparing', 正在解决合并冲突: 'Resolving merge conflicts', 正在检查: 'Checking', 正在合并: 'Merging',

  已关闭: 'Closed',
  在终端运行命令后开始: 'Run the command in a terminal to start', 子工单处理中: 'Child orders running',
  排队中: 'Queued', 等待核实: 'Waiting to verify',
  核实通过: 'Verified',
  自动恢复未开启: 'Automatic recovery is off', 设置查询命令: 'Set version command', 调整费用上限: 'Change cost limit', 自动恢复设置: 'Recovery settings',
  '完成后 {0}': 'After: {0}', 反馈截图: 'Reported screenshot', 检查: 'Check', 合并: 'Merge', 上线: 'Ship', 未开始: 'Not started', 页面: 'Page', 对应提交: 'Commit',
  工单编号: 'Order ID', 代码目录: 'Worktree', 会话编号: 'Session ID', 接收: 'Intake', 核实: 'Verify', 分诊: 'Triage', 开发: 'Develop',
  进行中: 'Open', 已完成: 'Done',

  // 操作
  已开始处理: 'Started', '发送给 AI': 'Send to AI', '已发送给 AI': 'Sent to AI', 发送给客户: 'Send to customer', 已发送给客户: 'Sent to the customer', 转为人工处理: 'Handle manually', 已转为人工处理: 'Now handled manually', 
  转为想法: 'Turn into an idea', 已转为想法: 'Now an idea', 停止处理: 'Stop', 已停止处理: 'Stopped', 撤回本次改动: 'Undo this change', '撤回本次改动，恢复到改动前的状态': 'Undo this change and restore the previous state',
  已开始撤回: 'Undo started', '由 AI 撤回': 'Let AI undo it', 正在撤回: 'Undoing', 已撤回: 'Undone', 撤回: 'Undo', 撤回失败: 'Undo failed', '恢复到改动前并重新上线，已保存的数据不变': 'Restores and ships the previous code. Saved data stays as it is',
  等待核实上线: 'Waiting to verify release', 等待上线: 'Waiting to deploy',
  核实上线: 'Verify release', 重试上线: 'Retry release', 重新开发: 'Restart development',
  正在核实上线: 'Verifying release', 正在重试上线: 'Retrying release', 已核实上线: 'Verified live',
  '{0}，请选中原来的工单一起上线': '{0}. Select the original group of orders and ship them together',
  立即处理: 'Start now', 保存为想法: 'Save as an idea', 关联已有工单: 'Link to an existing order', 推荐: 'Recommended', 查看全文: 'Read in full', '另有 {0} 个工单因相同原因停止': '{0} more {0|order|orders} stopped for the same reason', 立即重试: 'Retry now',
  '跳过回复，开始处理': 'Start without an answer', 重新打开窗口: 'Open the window again', 设为自动: 'Make it automatic', 自动上线设置: 'Auto-ship settings', 关闭想法: 'Close idea', 打开: 'Open', 取消选中: 'Deselect',
  '交还 AI': 'Hand back to AI', '已交还 AI': 'Handed back to AI', 已上线: 'Live',
  方案调研: 'Research', 'AI 已回复': 'AI replied', 回复: 'Reply', 已回复: 'Replied',

  按方案拆分: 'Split as proposed',

  已拆分: 'Split', 撤销拆分: 'Undo split', 已撤销拆分: 'Split undone', 按推荐处理: 'Go with the recommendation',

  // 异常和恢复
  主分支检查未通过: 'Main branch fails its checks', 'AI 复查未通过': 'AI review blocked it', 'AI 复查未完成': 'AI review did not finish', 上线结果未确认: 'Deployment not confirmed',
  '停止时间过长，未自动恢复': 'Stopped too long ago to recover', '未设置版本查询命令，无法确认线上版本': 'No version command, so the live version is unknown', '停止后代码有改动，未自动恢复': 'Code changed after it stopped, not recovered',
  未再次自动上线: 'Not shipped again automatically', 稍后自动重试: 'Will retry later', '人工处理#这一轮': 'Manual', 已询问客户: 'Asked the customer', 开发完成: 'Developed', 已停止: 'Stopped', 结束: 'Ended',
  模型额度不足: 'Model quota used up', 模型响应中断: 'Model response cut off',
  依赖安装失败: 'Dependency install failed',
  代码合并冲突: 'Merge conflict', 
  开发失败: 'Development failed', 部署失败: 'Deploy failed', 执行失败: 'Failed',
  自动恢复已达次数上限: 'Recovery attempts used up', 自动恢复已达费用上限: 'Recovery cost limit reached', '自动处理已达每日上限，额度恢复后继续': 'Daily limit for automatic work reached. Continues once there is room', 自动核实失败: 'Automatic verification failed', '等待时间过长，未自动核实': 'Waited too long to be verified automatically', '本机缺少权限、空间或命令': 'Missing permission, disk space or a command',

  正在重试: 'Retrying', 已合并: 'Merged', 首次处理: 'First run', 返工: 'Rework', 补充反馈: 'New feedback', 重试: 'Retry', 手动开始: 'Started by hand', 自动恢复: 'Automatic recovery',
  自动重做: 'Rebuilt', 未完成: 'Unfinished', 合并未推送: 'Merged, not pushed',

  // 拒绝原因
  '工单正在人工处理，请关闭窗口后交还 AI': 'The order is handled manually. Close the window, then hand it back', 'AI 正在处理，请先停止': 'AI is working on it. Stop it first', 工单未转为人工处理: 'The order is not handled manually',
  '当前设置不支持问 AI': 'The settings do not allow talking to AI about ideas', '改动已撤回，请单独处理': 'The change was undone. Handle it separately', '停止后代码有改动，请单独处理': 'Code changed after it stopped. Handle it separately',
  已拆分的工单不支持合并: 'A split order cannot be combined', '部分工单正在处理，请稍后合并': 'AI is working on some of them. Combine them later', 仅支持合并同一项目的内容: 'Only items of one project can be combined', 请至少选择两项: 'Select at least two',
  '人工处理中的工单需先交还 AI': 'Hand manually handled orders back to AI first',
  'Shipbox 即将重启，暂不接受新任务': 'Shipbox is about to restart and takes no new work',
  '正在撤回，请稍候': 'The change is being undone', 没有已上线的改动: 'No change of this order is live', '没有合并记录，无法自动撤回': 'No merge on record, so it cannot be undone automatically',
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
  没有可上线的改动: 'There is nothing to ship', 项目目录有未提交的改动: 'The project folder has uncommitted changes', 代码目录有未提交的改动: 'The worktree has uncommitted changes', 项目目录不在目标分支: 'The project folder is on another branch',
  无法连接代码仓库: 'Could not reach the Git remote', 'Shipbox 未运行': 'Shipbox is not running', 'Shipbox 无响应': 'Shipbox does not respond', '操作失败（{0}）': 'Failed ({0})', 附件读取失败: 'Could not read the file', 当前版本不支持此操作: 'Not supported in this version',
  '已保存，重启后开始': 'Saved. Starts after the restart', '已保存，工单暂未开始': 'Saved. The order has not started', '，{0} 个需单独处理': '. {0} {0|needs|need} separate handling', '{0} 个工单已开始恢复{1}': '{0} {0|order is|orders are} recovering{1}',
  '图片不能超过 20 MB': 'Images can be up to 20 MB', 附件: 'Files', '移除 {0}': 'Remove {0}', 上传截图或附件: 'Upload a screenshot or file', 可粘贴或拖入: 'Or paste or drop it',

  // 统计
  '全自动 {0} · 人工参与 {1} · 进行中 {2}': 'Automatic {0} · with a person {1} · open {2}', '近 7 天待确认': 'Decisions, last 7 days', '按推荐 {0} · AI 决定 {1} · 返工 {2}': 'As recommended {0} · AI decided {1} · reworked {2}',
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
  '第 {0} 轮{1}': 'Run {0}: {1}', 分诊结论: 'Triage result', '正在查看代码，不做修改': 'Reading the code, changing nothing', 'AI 正在查看消息': 'AI is reading your message', 对话: 'Conversation',
  '已并入 {0} 项，保留对话和截图': '{0} merged in, with their messages and screenshots', 'AI 开始第 {0} 轮处理': 'AI started run {0}', 'AI 开始处理': 'AI started', '以下内容由 AI 决定': 'Decided by AI', 
  想法开始处理: 'Work on the idea started', '{0}：{1}': '{0}: {1}', '包含 {0} 项独立内容，已拆分处理': 'Contains {0} separate items, now split', '如需调整拆分，请发送消息': 'Send a message to change the split',
  '已发送给 AI · 第 {0} 轮': 'Sent to AI · run {0}', '开始处理时发送给 AI': 'Sent to AI when work starts',
  'Amp 实扣 ${0}': 'Amp charged ${0}', 费用未记录: 'Cost not recorded', '{0} 结束': 'Ended {0}', 'AI 已读 · 第 {0} 轮': 'Read by AI · run {0}', 'AI 已读': 'Read by AI', 'AI 未读': 'Not read by AI yet', 'AI 未回答': 'AI did not answer', 验收标准: 'Acceptance criteria',

  轮次: 'Runs', 费用: 'Cost',

  // 流程
  跟随客户: 'Same as the customer', '标题、原因和问题，回复客户时始终用对方的语言': 'Titles, reasons and questions. Replies always use the language of the customer',
  '属实则开发，不属实则关闭，涉及权限或金额时需确认': 'Starts what is real and closes what is not. Access and money need a decision', '停止，等待处理': 'Stops and waits', '网络问题自动重试，其余停止并等待处理': 'Retries network errors, stops and waits on others',
  '确认未上线后重新部署，无法确认则停止': 'Deploys again if it is not live. Stops if that is unknown', '上线后通知客户，客户可重新打开工单': 'Tells the customer when it is live. They can reopen the order',
  通知客户: 'Tells customer', '检查通过后更新并重启，失败则恢复原版本': 'Updates and restarts after checks pass, restores the old version on failure', 改动已撤回或代码被修改: 'Undone, or the code was changed', 打开想法: 'Open ideas',
  自定义命令: 'Custom command', '接收反馈，合并重复内容': 'Receives feedback and merges duplicates', 自动合并重复反馈: 'Merges repeats', 沿用已有会话: 'Reuse open sessions', 相同问题的新反馈发送到已打开的会话: 'New feedback on the same problem goes to the open session',
  每条反馈单独分诊: 'Each report is triaged on its own', 收件箱断开: 'Inbox disconnects', 重新连接后继续接收: 'Continues once it reconnects', 对照代码核实报错和线索: 'Checks errors and findings against the code', 自动核实: 'Verify automatically', 需开启自动分诊: 'Needs triage',
  手动核实: 'Verify by hand', '核实失败 3 次': 'Verification fails 3 times',
  额度不足或网络异常: 'Out of quota or offline', '稍后重试，不计次数': 'Retries later, not counted', 不属实但缺少代码依据: 'Not real, but no proof in the code', '由 AI 复现后处理': 'AI tries to reproduce it first', 确定处理方式和验收标准: 'Decides how to handle it and what counts as done',
  手动分诊: 'Triage by hand', 自动分诊: 'Triage automatically', 收到反馈后自动分诊: 'AI triages new feedback', '仅通知，不调用模型': 'Notifies only, no model calls', 自动回复: 'Reply automatically', '自动解答用法、追问缺失信息': 'Answers how-to questions and asks for missing details',
  手动回复: 'Reply by hand', 自动关闭无效反馈: 'Close noise automatically', 自动关闭误触和测试反馈: 'Closes accidental and test reports', 手动关闭: 'Close by hand', 识别截图: 'Read screenshots', 分诊时识别截图: 'Triage looks at screenshots', 仅使用文字: 'Text only',
  附加提示词: 'Extra instructions', 每次分诊时附加: 'Added to every triage', '例如：只改文案的反馈优先处理': 'Example: handle wording changes first', 分诊超时或无结果: 'Triage times out or returns nothing', '自动重试 1 次': 'Retries once', 在独立的代码目录中开发: 'Works in a separate worktree',
  '{0} · 并行 {1}': '{0} × {1}', 自动修复缺陷: 'Fix bugs automatically', 分诊后自动开始: 'Starts after triage', 自动开发小改进: 'Build small improvements automatically', 默认: 'Default',
  并行工单数: 'Orders at once', 个: '', 单轮时限: 'Time limit per run', 分钟: 'min', 依赖安装命令: 'Install command', 开发前执行: 'Runs before development', '例如 bun install': 'Example: bun install',
  '等待后重试 1 个工单，成功后恢复其余': 'Waits, retries one order, then resumes the rest', 稍后从中断处继续: 'Continues later from where it stopped', 多次失败: 'Fails several times',
  '基于最新主分支重做，使用复杂工单模型': 'Rebuilds from the latest main with the model for complex orders', '执行项目检查和 AI 复查': 'Runs the project checks and an AI review', 未设置检查命令: 'No checks set', '检查和 AI 复查': 'Checks, review', 仅检查: 'Checks only',
  构建命令: 'Build command', '检查前同步主分支，再更新构建文件': 'Merges main and rebuilds committed output before the checks', '例如 bun run build': 'Example: bun run build', 合并后命令: 'After-merge command', '合并后、部署前执行，改动并入合并提交': 'Runs after the merge and before the deployment. Its changes join the merge commit', '例如 bun run renumber': 'Example: bun run renumber', 检查命令: 'Check command', 通过后才能合并: 'Must pass before a merge', '例如 bun run check': 'Example: bun run check',
  'AI 复查': 'AI review', '改动涉及权限、数据库或依赖时复查': 'Reviews changes to access, databases or dependencies', 仅执行检查命令: 'Runs the check command only', 在原会话中修改后重新检查: 'Fixes it in the same session and checks again', '自动重试，最多 3 次': 'Retries up to 3 times',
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
  '{0} 项待处理': '{0} {0|item needs|items need} action', 暂无待处理: 'Nothing needs action', '搜索标题、客户或状态': 'Search title, customer or status', 无搜索结果: 'No results', 暂无工单: 'No orders', '{0}未创建工单': '{0} without an order',
  选择工单: 'Select orders', 合并工单: 'Combine orders', 一起上线: 'Ship together', '{0} 个工单已上线': '{0} orders are live', '已核实，无需重新部署': 'Verified, no new deployment needed',
  核实设置: 'Verification settings', 多选: 'Select', 选择要合并的内容: 'Select items to combine', 已选内容: 'Selected', '已选 {0} 项': '{0} selected', '将 {0} 项合并为一个工单': 'Combine {0} items into one order',
  '仅供参考，不受影响': 'For reference only, not changed', 保留: 'Kept', 并入后关闭: 'Merged in, then closed', 补充说明: 'Instructions', '补充说明（选填）': 'Instructions (optional)', 已合并为一条想法: 'Combined into one idea',
  '已合并为一个工单，开始处理': 'Combined into one order and started', 统一处理以上工单: 'Handle these orders together',
  '接口报错 {0} · {1}': 'API error {0} · {1}', '接口报错 · {0}': 'API error · {0}', 网络请求失败: 'Network request failed', 页面资源加载失败: 'Page resource failed to load', 页面未处理报错: 'Unhandled runtime error', '页面脚本报错 · {0}': 'Script error · {0}',
  清空搜索: 'Clear search', 搜索工单: 'Search orders',
  取消选择: 'Clear selection', 选中: 'Select', 复制标题: 'Copy title', 已复制标题: 'Title copied', 复制报错原文: 'Copy error message', 已复制报错原文: 'Error message copied', 快捷操作: 'Quick actions', '{0} 条报错': '{0} {0|error|errors}', '{0} 条线索': '{0} {0|finding|findings}', 未创建工单: 'Without an order', '，': ', ',
  '{0}自动重试': 'Retries {0}',
  暂无报错和线索: 'No errors or findings',
  已切换到自检窗口: 'Switched to the self-check window', 'Shipbox 自检中': 'Shipbox self-check running',

  // 详情
  标题: 'Title', '待客户回复 {0}': 'waiting for customer {0}', 关联反馈: 'Linked feedback', '已拆分为 {0} 个子工单': 'Split into {0} {0|order|orders}', '问题已发送给客户，回复后继续处理': 'The question was sent to the customer. Work continues after the reply',
  相关工单: 'Related orders', 回复客户: 'Reply to the customer', 提问或输入修改要求: 'Ask or describe what to change', 输入补充说明: 'Add instructions', 发送对象: 'Send to', 更多: 'More', 发送消息可继续处理: 'Send a message to continue',
  '将通知客户，之后可发送消息继续处理': 'Notifies the customer. A message continues it later', 之后可发送消息继续处理: 'A message continues it later', '费用、用时和编号': 'Cost, time and IDs', '拆分自「{0}」': 'Split from “{0}”',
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
  线上网址: 'Live address', '选填，本机打开的网页无需填写': 'Optional. Pages on this computer already work', 接入: 'Add', 项目已接入: 'Project added', 找不到此文件夹: 'This folder does not exist', '文件夹不是 Git 仓库': 'The folder is not a Git repository', 仓库暂无提交: 'The repository has no commit yet', 项目名已用于另一个文件夹: 'Another folder already uses this name', 网址格式不正确: 'The address is not valid', 项目名格式不正确: 'The project name is not valid',
  修改代码的程序: 'The program that changes the code', '未找到 Agent，支持 Claude Code、Codex、agy、pi 和 Amp': 'No agent found. Shipbox works with Claude Code, Codex, agy, pi and Amp', '未登录，在终端运行后重新检查': 'Not signed in. Run this in a terminal, then check again', 已登录: 'Signed in', '已安装，无法检查登录状态': 'Installed. Cannot tell whether it is signed in',
  '收到反馈后默认仅通知，在「流程」中开启自动处理': 'New reports only notify you at first. Turn on automatic work under Flow', 使用: 'Use', 重新检查: 'Check again', '本机未安装 Git，安装后重新检查': 'Git is not installed. Install it and check again',
  网页代码: 'Web page code', '粘贴到网页的 </body> 前': 'Paste it before </body> in the web page', 复制网页代码: 'Copy the code', 已复制网页代码: 'Code copied', '在本机打开网页并提交一条反馈，等待接收': 'Open the page on this computer and send a report. Waiting for it',
  '打开网页并提交一条反馈，等待接收': 'Open the page and send a report. Waiting for it', 已收到反馈: 'Report received', 查看工单: 'View orders',

  // 通知
  '通知#设置': 'Notifications', 'Telegram 通知': 'Telegram messages', '工单需要确认或上线后发送，关闭看板也能收到': 'Sent when something needs you or goes live, also while the console is closed', 发送失败: 'Not sent', 未开启: 'Off',
  新建机器人: 'Create a bot', '向 @BotFather 发送 /newbot，按提示取名': 'Send /newbot to @BotFather and choose a name', '打开 BotFather': 'Open BotFather', '创建后由 BotFather 提供': 'BotFather gives it to you once the bot exists',
  '打开后点击「开始」，仅发送到此账号': 'Press Start there. Only you get the messages', '打开 Telegram': 'Open Telegram', 'Telegram 在其他设备时，在该设备打开此链接': 'Is Telegram on another device? Open this link there', 复制链接: 'Copy link', 已复制链接: 'Link copied',
  '等待点击「开始」': 'Waiting for you to press Start', 更换机器人: 'Use another bot', '由 @{0} 发送': 'Sent by @{0}', '已发送，在 Telegram 查看': 'Sent. Look in Telegram', 发送测试消息: 'Send a test message', 断开: 'Disconnect',
  'Token 不正确': 'The token is wrong', '无法连接 Telegram': 'Could not reach Telegram', '机器人已被停用，在 Telegram 重新开始后恢复': 'The bot is stopped. Start it again in Telegram', 其他程序正在使用这个机器人: 'Another program is using this bot', 'Telegram 未连接': 'Telegram is not connected',

  // 备份和客户数据
  备份和保留时间: 'Backups and retention', 收件箱备份: 'Inbox backup', '每天自动备份，最近一次 {0}': 'Made every day, last one {0}', '每天自动备份，暂无备份': 'Made every day, none yet', 恢复备份: 'Restore a backup', '恢复#备份': 'Restore', 恢复到: 'Go back to', 立即备份: 'Back up now', 已备份: 'Backed up',
  反馈保留时间: 'Keep feedback for', '已结束的反馈和截图，超过此时间无更新则删除': 'Closed reports and their screenshots are deleted after this long without a change', 永久: 'Forever', '{0} 天': '{0} {0|day|days}', '保留 {0} 天': 'Keep for {0} {0|day|days}',
  '将删除 {0} 条已结束的反馈，备份在 7 天后清除': 'Deletes {0} closed {0|report|reports}. Backups lose them after 7 days', 确认删除: 'Delete', '恢复到 {0} 的备份': 'Go back to the backup of {0}', '之后收到的反馈不再显示，保留时间改为永久': 'Later reports disappear. Feedback stays forever again', 恢复前先备份现有数据: 'The current data is backed up first', 选择: 'Choose', 已恢复备份: 'Backup restored',
  '备份失败，稍后自动重试': 'The backup failed and will be tried again', '工单和设置另在本机备份，最近一次 {0}': 'Orders and settings are backed up on this computer, last one {0}', 工单和设置另在本机每天备份: 'Orders and settings are backed up on this computer every day',
  客户数据: 'Customer data', '匿名提交，仅包含此条反馈': 'Sent anonymously, so only this report', '{0} · {1} 条反馈': '{0} · {1} {1|report|reports}', 导出反馈和附件: 'Export reports and files', 删除全部反馈: 'Delete all reports', '同时删除本机记录和备份，无法恢复': 'Also from this computer and the backups. Cannot be undone',
  '确认删除 {0} 条反馈': 'Delete {0} {0|report|reports}', '已删除，本机的副本稍后清除': 'Deleted. Copies on this computer follow shortly', '收件箱版本过旧，更新后可用': 'Update the inbox to use this', 收件箱中没有此反馈: 'The inbox does not have this report', 找不到此备份: 'This backup does not exist', 已删除的反馈: 'Deleted report',

  // 想法
  '仅保存，手动开始后才会处理': 'Saved only. Work starts by hand', 新建想法: 'New idea', 暂无想法: 'No ideas', 想法已保存: 'Idea saved', 'AI 分诊后按流程设置处理': 'AI triages it, then the flow settings apply',
  要解决的问题和期望结果: 'The problem and the expected result', '所在页面、问题描述和期望结果': 'The page, the problem and the expected result', 
  '仅讨论，不改代码': 'Discussion only, no code changes', 开始开发: 'Build', '补充内容或问 AI': 'Add details or ask AI',
  提交: 'Submit',

  '取消': 'Cancel',
  建议修复: 'Fix recommended', 持续波动: 'Ongoing wave', 已平息: 'Subsided', 偶发: 'Occasional', 已关联工单: 'Linked to order', 查看相关工单: 'View related order',
  已收纳: 'Folded', 静音: 'Mute', 已静音: 'Muted', '静音 7 天': 'Mute for 7 days', 本版本静音: 'Mute this release', '本版本静音 · {0}': 'Muted in {0}',
  永久静音: 'Mute forever', 仅本次关闭: 'Close once', '全部静音 7 天': 'Mute all for 7 days', 恢复显示: 'Restore', 已恢复显示: 'Restored',
  重新整理: 'Organize', 整理中: 'Organizing', 已整理: 'Organized', 查看原文: 'Show raw error',
  '近 15 分钟 {0} 次': '{0} in 15m', '影响 {0} 会话': '{0} {0|session|sessions}', '包含 {0} 项': '{0} {0|item|items}',
  报错整理未开启: 'Error organizer is not available', 静音方式不正确: 'Invalid mute option',

} as const
