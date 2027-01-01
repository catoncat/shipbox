// 守护进程写进工单的固定句子。它们按中文保存，英文界面显示时才换成英文，和收件箱组件对 reporterNote 的做法一样。
// 句子会前后拼接，所以按片段替换。{0} 是中间插入的内容，不能放在开头或结尾。`bun run lint` 检查每一条在源码里还存在。
import { reporterNoteToEnglish } from '../../../packages/core/src/reporter-notes'

export const system = {
  '多条工单一起上线，不能单独撤回其中一条。': 'These orders were released together. An individual order cannot be rolled back.',
  '产品或客户工作树已变化，请重新核对本工单的两份提交。': 'The product or customer checkout changed. Check both commits again.',
  '上次一起上线的工单仍待核对，请重新选中原批次。': 'The last batch still needs verification. Select the same orders again.',
  '工单改动存在合并冲突，请先处理冲突再一起上线。': 'Resolve the conflicting changes before releasing these orders together.',
  '请只选择同一项目中待上线的工单。': 'Select orders awaiting release in the same project.',
  '请先为此项目设置验收、上线和版本查询命令。': 'Configure this project’s check, deployment and version commands first.',
  '其他工单正在交付，请稍后重试。': 'Another order is being released. Try again later.',
  '交付期间收到新补充，请核对后继续。': 'A new note arrived during delivery. Review it before continuing.',
  '无法核实当前版本和两个仓库的主分支，请先检查上线记录。': 'Check the release history. The installed version could not be verified against both main branches.',
  '本户制品或运行内容未核实。再次交付只核对回执。': 'The installed release could not be verified. Retrying only checks the receipt.',
  '依赖安装失败，请检查后重试。': 'Check the dependency installation and retry.',
  '请单独核对并上线页面试用范围变更。': 'Review and release changes to the page trial audience separately.',
  '本工单组合验收失败。': 'The combined checks failed.',
  '本次上线未完成，请核对工单和当前版本后重试。': 'The release did not finish. Check the orders and installed version before retrying.',
  '无法核对远端主分支。': 'Could not check the remote main branch.',
  '无法读取交付基线。': 'Could not read the starting revision.',
  '请用本工单的产品和客户快照核实运行内容。': 'Verify the runtime inputs against both snapshots for this order.',
  '客户主干已有其他提交，请先在配对工作树合入。': 'Merge the newer customer commits in the paired checkout first.',
  '尚未在远端主干核实交付提交。': 'The release commit could not be verified on the remote main branch.',
  '主目录有本地工作，未覆盖，已保留工单提交。': 'Local changes were preserved. The order commits were kept.',
  '未进入实例切换，请核对装配与远端后重试。': 'Activation did not start. Check the build and remotes before retrying.',
  '请核对本工单的改动和线上版本后重试': 'Check this order’s changes and the live version before retrying',
  '请先为此项目设置部署命令和版本查询命令': 'Set the deploy and version commands for this project first',
  '自动交付已关闭或分户配置已变化。': 'Automatic delivery is off or the project settings changed.',
  '页面试用范围变更需要人工确认。': 'Changes to the page trial audience require approval.',
  '未能核实本户当前版本，已暂停自动交付。': 'Automatic delivery paused because the installed version could not be verified.',
  '自动恢复只能核对本次分户发布回执。': 'Automatic recovery can only check the receipt for this delivery.',
  '分户绑定已变化，已停止自动交付。': 'The project binding changed. Automatic delivery stopped.',
  '客户工作树仍有未提交的改动或无法核对提交。': 'The customer worktree has pending changes or its commit could not be verified.',
  '无法核实本工单的 Amp 会话。': 'Cannot verify this order’s Amp thread.',
  'Pi 未确认恢复原会话，请先核对工作区和会话。': 'Pi could not confirm the original session. Check the worktree and session.',
  '工单工作目录或客户工作树已变化，无法继续原会话。': 'The worktree changed. Check the product and customer folders before resuming.',
  '分户工单需要本机客户工作树，请改用本地执行器。': 'Choose a local tool for this customer worktree.',
  '工单正在发布，请完成后再转交。': 'Wait for the release to finish before handing over.',
  '无法确认原产品工作树，请先核对工单目录。': 'Check the original product worktree for this order.',
  '无法确认原客户工作树，请先核对工单目录。': 'Check the original customer worktree for this order.',
  '无法确认接管时使用的是原 AGY 账号。请核对账号后重试，或新开会话。': 'Check the original AGY account or start a new session.',
  '所选模型与当前工具不匹配。': 'The selected model does not match this tool.',
  '无法确认原工作区，请先核对工单的工作目录。': 'Check the original worktree before continuing.',
  '远端工具无法接续本地改动或未合入的提交，请先在本地继续。': 'Continue locally to keep your changes and unmerged commits.',
  '已撤销执行权，后台任务仍在停止中。': 'The worker can no longer update this order. It is still stopping.',
  '正在恢复原会话': 'Resuming the original session',
  '已恢复原会话': 'Resumed the original session',
  '原会话不可用，已按工单重建': 'The original session was unavailable. Started a new one from the order.',
  '插话已保存，下一轮处理': 'Saved your note for the next turn',
  'Codex 插话送达未确认，请核对后继续。': 'Check whether Codex received the note before continuing.',
  '无法确认原 Codex 账号和工作目录。请核对登录后继续，或明确选择新会话。': 'Check the original Codex account and worktree, or start a new session.',
  // 开工和运行
  '正在准备工作区 worktree': 'Preparing the worktree', 正在选择执行账号: 'Choosing an account', '正在启动 ACP 会话': 'Starting the session', '正在运行 ': 'Running ', 'Agent 运行中': 'Agent is running',
  正在核对新增的反馈或要求: 'Checking new feedback or notes', 原会话处理新补充要求: 'Handling new notes in the same session', 高风险改动发布前语义审查: 'Reviewing high-risk changes', 排队等待执行槽位: 'Waiting for a free slot',
  '独立 Worker 进程启动中…': 'Starting the worker…', '，正在原会话继续': ', continuing in the same session', '模型服务返回 ': 'Model provider returned ', '已收到你的 ': 'Received ', ' 条插话': ' notes from you',
  正在运行项目验证命令: 'Running the check command', 正在保存内部参考图: 'Saving reference screenshots', 正在同步主分支并重新生成文件: 'Merging main and rebuilding generated files', 正在合入主分支并部署: 'Merging to main and deploying',
  '独立复审发现问题，原会话处理（第 {0} 轮）': 'Review found a problem, fixing it in the same session (round {0})', '原会话解冲突（第 {0} 轮）': 'Resolving conflicts in the same session (round {0})',
  '合入前检查未通过，原会话修复': 'Pre-merge checks failed, fixing in the same session', '部署门禁拦截，原会话自修（第 {0} 轮）': 'Deploy checks failed, fixing in the same session (round {0})', '交付前收到新补充，原会话继续处理。': 'New details arrived before delivery. The same session continues.',
  独立会话: 'New session ', 原会话: 'Same session ', '解冲突（{0} 个文件）': 'resolving conflicts ({0} files)', 门禁自修: 'fixing checks',
  '工具调用: ': 'Tool: ', 'worktree Git 索引更新': 'Git index updated', 'worktree 提交更新': 'New commit', 'worktree 文件更新 (': 'File changed (', 'Claude 会话日志活跃': 'Claude session is active', 主会话日志活跃: 'Session is active',
  '子代理 {0} 运行中': 'Subagent {0} is running', '后台任务 {0} 运行中': 'Background task {0} is running', '运行中…': 'Running…', '调用 ': 'Using ',
  '正在转交 Rex，请稍候': 'Handing over to Rex', '已无缝转交 Rex 接管': 'Handed over to Rex', 已手动中止运行: 'Stopped by hand', '旧后台 Worker 正在合入或部署中，已阻止并发启动': 'The previous worker is still merging or deploying, so no second one was started',
  '旧后台 Worker 尚未退出，已阻止并发启动': 'The previous worker has not exited, so no second one was started', 后台任务意外停止: 'The background task stopped unexpectedly', '原 ACP 会话已关闭，无法继续收尾': 'The session is closed and cannot continue',
  '独立 Worker 进程意外退出，已转交人工处理。': 'The worker exited unexpectedly. It needs a person now.', 'macOS 桌面会话已重置，旧独立 Worker 已安全中止并保留改动，请重试': 'The macOS desktop session was reset. The worker stopped safely and kept its changes. Try again',

  // 安装和检查
  '依赖安装失败（{0}，退出码 {1}）': 'Dependency install failed ({0}, exit code {1})', '（开工前': '(before the start: ', '项目验证失败（退出码 {0}）': 'Project checks failed (exit code {0})', 项目验证失败: 'Project checks failed',
  '合并 {0} 失败：': 'Merging {0} failed: ', '重新生成失败（退出码 {0}）': 'Rebuilding the generated files failed (exit code {0})', '生成命令改动了没有标记 linguist-generated 的文件：': 'The build command changed files that are not marked linguist-generated: ', '提交同步结果失败：': 'Could not commit the merge: ',
  '高风险语义审查拦截，待人工复核：': 'The high-risk review blocked this change: ', '高风险语义审查未完成，已暂停自动交付：': 'The high-risk review did not finish, so automatic delivery paused: ', '审查执行失败：': 'review failed: ', 审查未给出明确结论: 'the review gave no clear verdict', 未给出原因: 'no reason given',
  '[高风险改动语义审查通过（{0}）]': '[High-risk review passed ({0})]', '[高风险改动语义审查拦截自动发布，待人工审阅后再合入：': '[The high-risk review blocked automatic delivery: ', '[高风险改动语义审查未完成（{0}），已暂停自动交付': '[The high-risk review did not finish ({0}), so automatic delivery paused', '｜命中：': ' | matched: ',
  '缺少基线提交，无法计算 diff': 'No base commit, so there is no diff', '缺少基线提交，无法确认变更范围': 'No base commit, so the change cannot be determined', 'git diff 失败：': 'git diff failed: ',
  '门禁报错仅涉及本工单未修改的文件（{0}），已跳过自动自修，待主干修复后重试': 'The checks only fail in files this order did not change ({0}). Try again once main is fixed',

  // 冲突和自动修复
  '工单分支不匹配或有未提交改动，已跳过自动修复': 'The order branch does not match or has uncommitted changes, so the automatic fix was skipped', '未找到主干引用 ': 'Main branch not found: ', 自修未完成主干合并或变基提交: 'The fix did not complete the merge with main', '自修改写了已有提交历史，已回滚至自修前状态': 'The fix rewrote existing commits and was undone',
  自修后分支不匹配或存在未提交改动: 'After the fix, the branch does not match or has uncommitted changes', '自修未提交修复，已还原未提交改动': 'The fix was not committed, so its changes were undone', 未产生新的修复提交: 'no new fix was committed', '自修后分支未包含目标主干提交 ': 'After the fix, the branch is missing the main commit ',
  '自修后工作区有未提交改动或无法核对提交': 'uncommitted changes remain after the fix', '；工作区仍有未提交改动': '; uncommitted changes remain', 自修未通过: 'the fix did not pass', '已自动重试 {0} 轮仍未收敛': 'still failing after {0} automatic rounds', '，需人工接管': ', take it over',
  '自修试图通过禁用类型/Lint 检查或跳过测试绕过门禁：': 'The fix tried to turn off checks or skip tests: ',
  '[独立复审发现的问题已由原会话处理]': '[The review problem was fixed in the same session]', '[已同步最新主干并重新检查]': '[Merged the latest main and checked again]', '[原会话已解决合并冲突并重试部署]': '[Conflicts resolved in the same session, deploying again]', '[原会话已修复合入前检查问题]': '[Pre-merge checks fixed in the same session]',
  '[部署门禁未通过，已由原会话自动修复 {0} 轮并重试部署]': '[Deploy checks failed and were fixed in {0} rounds, deploying again]', '[开发对复审意见提出依据，已重新复审]': '[The developer answered the review, which ran again]', '[开发核对后确认无需改代码，已重新运行检查]': '[No code change was needed, checks ran again]',

  // 交付
  '[自动交付暂停：': '[Automatic delivery paused: ', 自动交付已暂停: 'Automatic delivery paused', '[需要负责人决定 · 分支上的提交已保留]': '[The owner decides · commits on the branch are kept]', '[需要负责人决定 · 0 提交]': '[The owner decides · no commits]', '[还有新补充未处理，已暂停交付]': '[New details are not handled yet, delivery paused]',
  工作区有未提交改动或无法读取候选提交: 'The worktree has uncommitted changes or its commit cannot be read', 处理新补充后工作区有未提交改动或无法核对提交: 'Uncommitted changes remain after handling the new details', '检查期间工作区或候选提交已变更，暂停自动交付': 'The worktree changed during the checks, so automatic delivery paused',
  '上一轮修改已合入主分支，同步最新主干处理新补充时出现冲突，请人工接管。': 'The last change is merged. Handling the new details caused a conflict with main. Take over to continue.', '提出业务追问，已暂停交付：': 'Asked a question, delivery paused: ', '需要负责人决定，已暂停交付：': 'The owner decides, delivery paused: ', '提出业务追问：': 'Asked a question: ', '建议转入需求池：': 'Suggests keeping this as an idea: ',
  '已合入交付后收到 {0}，请人工核对': 'Received {0} after the merge, check by hand', 未确认后续动作: 'the next step is unclear', '，新补充待人工确认：': ', new details need a decision: ', '，仍有未处理的新补充，请核对后继续。': ', and new details are not handled yet.', 上一轮修改已部署上线: 'The last change is live', 上一轮修改已合入主分支: 'The last change is merged',
  '[原会话已核对交付期间的新补充，无需额外代码提交]': '[New details were checked in the same session, no more code needed]', '[原会话已处理交付期间的新补充]': '[New details were handled in the same session]', '上一轮修改已合入，但获取仓库发布锁超时，请稍后核对结单。': 'The last change is merged, but another delivery held the repository. Check it later.',
  '本次修改已部署上线，交付期间': 'This change is live. During delivery, ', '本次修改已合入主分支，交付期间': 'This change is merged. During delivery, ', '持续收到新补充，请核对后继续。': 'new details kept arriving. Check them, then continue.', '收到新补充，请核对后继续。': 'new details arrived. Check them, then continue.', 交付期间: 'During delivery, ',
  'Worker 未返回 shipbox-worker 结果协议，已暂停自动交付。': 'The agent did not return a result block, so automatic delivery paused.', '当前分支有待合入提交，不能执行 ': 'The branch has commits to merge, so this is not possible: ', '当前分支有待合入提交，不能按无需改代码直接交付': 'The branch has commits to merge, so it cannot close without a code change',
  '无法确认 Worker 结果，已暂停发布。': 'The agent result is unclear, so shipping paused. ', '声明无需提交，但无法确认工作区与起点一致。': 'It reported no commits, but the worktree differs from where it started.', '工作区仍有改动或未能确认已清理。': 'The worktree still has changes.', 拆分方案必须在不改代码的情况下返回: 'A split must be proposed before any code changes',
  '部署已成功，请核对后续指示再结单。': 'The deploy succeeded. Check the later notes before closing.', '交付过程中断，请核实合入和部署结果再继续。': 'Delivery was interrupted. Check whether it merged and deployed, then continue.',
  '[已合入主分支并自动清理 worktree]': '[Merged to main, worktree removed]', '[worktree 已自动清理]': '[Worktree removed]', '[无需改代码 · 已结单]': '[No code change needed · closed]', '[无需改代码 · 已自动回复排查结论并结单]': '[No code change needed · replied and closed]', '[拆分方案待确认：{0} 项]': '[Split proposed: {0} items]',
  '[等待负责人决定，未发送给提交人]': '[Waiting for the owner, not sent to the reporter]', '[业务追问未能送达用户，等待负责人决定]': '[The question did not reach the reporter, waiting for the owner]', '[Worker 提出业务追问，已暂停发布并发送给用户：': '[Asked the reporter, shipping paused: ', '[子单提出业务追问，等待母单汇总：': '[Child order asked a question: ',
  '[检测到分支已合入主分支，自动收敛结单]': '[The branch is already in main, closed automatically]', '已合入主分支并部署上线': 'Merged and deployed', '已随同仓后续部署（{0}）一并上线': 'Went live with a later deploy ({0})', '（隔离 worktree，主目录未动）': ' (separate worktree, project folder untouched)', ' · worktree 已清理': ' · worktree removed', '[已合入主分支（未配置部署命令）]': '[Merged to main, no deploy command set]',
  '发布 {0} 上线待核实：': 'Shipped {0}, not confirmed live: ', '，请从发布入口核对目标版本。': ', check the live version.', 合入提交未确认落到主分支: 'the merge commit is not confirmed on main', '此前合入提交未确认落到主分支，请先核对。': 'the earlier merge commit is not confirmed on main. Check it first.', 目标仍报告: 'the target still reports', '。保留现场，下次只核对目标版本。': '. Next time only the live version is checked.', 目标版本不可读取: 'the live version cannot be read',
  '目标运行 {0}，但合入提交 {1} 的改动已被回退': 'the target runs {0}, but the change in {1} was reverted', '目标运行 {0}，但合入提交 {1} 的改动已被后续提交改写': 'the target runs {0}, but later commits rewrote the change in {1}', '目标运行的 {0} 不在 origin/{1} 上，直接发布会覆盖它。请先把它合入': 'the target runs {0}, which is not in origin/{1}. Shipping would overwrite it. First merge it into',
  '无法核验相对 {0} 的提交。': 'Cannot compare the commits with {0}.', '工单分支没有领先 {0} 的提交，已阻止空发布。': 'The order branch has no commits ahead of {0}, so nothing was shipped.', '主分支在合入前发生变化，已停止合并。': 'Main changed before the merge, so the merge stopped.', '主分支在部署前发生变化，已停止发布。': 'Main changed before the deploy, so shipping stopped.',
  '合入 {0} 存在文件冲突': 'Merging into {0} has conflicts', '，已中止合并，请点「在 Rex 接管」处理。': '. The merge stopped. Take over to resolve it.', '合入 {0} 失败：': 'Merging into {0} failed: ', '无法读取合入后的提交。': 'Cannot read the merge commit.', '没有待合入提交，也没有部署命令。': 'There is nothing to merge and no deploy command.',
  '合并提交 {0} 未推送至 {1}，已保留工单分支。': 'Merge commit {0} was not pushed to {1}. The order branch is kept.', '部署期间主目录出现并发未提交改动，已跳过回滚以防覆盖': 'The project folder changed during the deploy, so the rollback was skipped', '（已自动回滚 {0} 至 {1}）': ' ({0} was rolled back to {1})', '（合并提交 {0} 已推送至 {1}，修复后可重试部署）': ' (merge commit {0} is on {1}, deploy again after a fix)',
  '部署命令 `{0}` 执行失败 (exit {1})': 'Deploy command `{0}` failed (exit {1})', '推送被远端拒绝（远端主分支已有新提交，请先拉取合并后再部署）': 'The remote refused the push because main has newer commits', '部署门禁拦截（工作区存在并发未提交改动，请待并行会话提交后再重试部署）': 'Deploy checks stopped it: the project folder has uncommitted changes from another session',
  并发部署锁占用: 'Another deploy is running', '（等待重试仍未释放，请待另一次部署结束后重试）': ' (still running after retries, try again when it ends)', '部署门禁拦截（缺少发布说明且存在成本窗口重叠，请补齐发布说明并运行 shipbox release audit 去重后重试）': 'Deploy checks stopped it: the release note is missing and cost windows overlap. Run shipbox release audit', '部署门禁拦截（发布说明成本窗口重叠，请运行 shipbox release audit 去重 claimedSessions 后重试部署）': 'Deploy checks stopped it: release note cost windows overlap. Run shipbox release audit',
  '部署门禁拦截（缺少发布说明，请先运行 shipbox release write 或点「在 Rex 接管」由 Agent 补齐并上线）': 'Deploy checks stopped it: the release note is missing. Run shipbox release write or take over', '合入前预检：缺少发布说明（': 'Pre-merge check: release note missing (', '自修越界修改了本工单未涉及的公共门禁或构建脚本：': 'The fix changed shared checks or build scripts outside this order: ',
  '（未执行验图）': ' (pages were not checked)', '无法获取分支 diff': 'Cannot read the diff', 验图报告包含无效截图记录: 'The page check report has invalid screenshots', 缺少有效截图文件: 'has no valid screenshot', '白屏/无有效内容': 'is blank', '出现横向溢出 (': 'overflows sideways (', '页面异常: ': 'page error: ', '控制台报错: ': 'console error: ', '接口报错: ': 'request failed: ', '断言失败: ': 'check failed: ', 体检未通过: 'failed the page check', '缺少视口截图：': 'Missing screenshots: ', '验图命令退出码 ': 'page check exited with code ', 沙箱检查未通过: 'Page check failed', '页面检查通过（': 'Page check passed (', '开发提示：': 'developer note: ',
  '主目录当前不在 main/master 分支（{0}）。': 'The project folder is not on main or master ({0}).', '主目录存在未提交改动，已拦截合并部署。': 'The project folder has uncommitted changes, so the merge stopped.', 'worktree 存在未提交改动或无法核验，请确认并提交后再合入。': 'The worktree has uncommitted changes. Commit them before merging.', '未找到工单分支，已阻止空发布。': 'The order branch was not found, so nothing was shipped.',
  '工单分支 {0} 已变更，请重新检查后再合入。': 'Order branch {0} changed. Check it again before merging.', '主目录在发布前已变更，已停止合并。': 'The project folder changed before shipping, so the merge stopped.', '失败，尚未合入。': ' failed, nothing was merged. ', '拉取 origin/': 'Fetching origin/', '目录不是有效的 Git 仓库：': 'Not a Git repository: ',
  '仓库 {0} 正在执行另一次合入部署，请稍候。': 'Repository {0} is busy with another delivery. Please wait.', '候选提交或核对入口已变更，请先核对此前发布。': 'The commit or version command changed. Check the earlier delivery first.', '找不到对应的工单工作区，无法验证待合入提交。': 'The worktree of this order is missing, so its commits cannot be checked.', '提交 worktree 改动失败：': 'Could not commit the worktree changes: ',

  // 接管和恢复
  接管窗口已关闭: 'takeover window closed', '终端 接管窗口已关闭': 'Takeover terminal closed', '，分支 {0} 有 {1} 笔提交待验收]': ', branch {0} has {1} commits to review]', '，请恢复接管或确认交还自动开发。': '. Take over again or hand back to AI.', '，worktree 存在未提交改动，请重新接管提交后上线': '. The worktree has uncommitted changes. Take over again, commit, then ship', '，尚未检测到待合入提交，请重新接管或重跑': '. No commits to merge. Take over again or run it again',
  '[已并入最新主干 {0}] 上次停下的原因可能已在主干修复，请重新运行检查。': '[Merged the latest main {0}] Main may already contain the fix. Run the checks again.', '重做前{0}失败，已保留现场：': 'Starting over failed at "{0}", everything is kept: ', '重做前发现工作区不在工单分支上，已保留现场': 'The worktree is not on the order branch, so it was not started over', '重做前无法读取主分支或工单分支，已保留现场': 'Main or the order branch cannot be read, so it was not started over', '重做前未能确认原有提交已保存，已保留现场': 'The earlier commits could not be saved, so it was not started over',
  自动恢复未成功: 'Automatic recovery did not succeed', '前置子单 {0} 未交付': 'Earlier child order {0} is not done', '或已忽略，无法开始': ' or was dropped, so this cannot start', '拆分派发恢复失败：': 'Could not resume the split: ', '拆分派发失败：': 'Could not start the split: ', 应用未绑定仓库或缺少仓库路径: 'the project has no repository', 当前运行策略不允许自动执行: 'the settings do not allow automatic runs',

  // 接收和分诊
  '已收录至需求池（免自动派单）': 'Saved as an idea, not started automatically', '工单已由人工接管': 'You have taken over this order', '分诊重试未完成，请人工核对最新消息': 'Triage did not finish. Check the latest message', '分诊服务异常，等待恢复后重新判断': 'Triage is unavailable and will run again later', '分诊期间工单已变化，保留当前处理结果。': 'The order changed during triage, so the earlier result stays.',
  '需求核查不能转为开发，请复核。': 'A requirement check cannot start development. Please review.', '已有执行记录，保留原成果，请核对最新回复后续办。': 'Work already exists and is kept. Check the latest reply, then continue.', '问题重复或不适合自动发送，请核对最新补充。': 'The question repeats or should not be sent automatically. Check the latest details.', '，请核对公共需求与个人方案。': '. Check the shared request and the personal app.', 自动回复已关闭: 'Automatic replies are off', 跟进已停用: 'Follow-up is off', 已将用户补充排入当前会话: 'New details were added to the running session',
  '策略 Hook 加载失败，已暂停自动处理，请人工核对。': 'The policy hook did not load, so automatic work paused.', '策略 Hook beforeTriage 执行失败，已暂停自动处理，请人工核对。': 'The beforeTriage hook failed, so automatic work paused.', '策略未能完成核对，请复核。': 'The policy hook did not finish. Please review.', '自动派发只允许 A 或 B 轨道，已转人工复核。': 'Only track A or B can start automatically. Please review.', '自动派发需要可观察的验收条件，已转人工复核。': 'Starting automatically needs acceptance criteria. Please review.', '转交 Rex 只允许 A 或 B 轨道，已转人工复核。': 'Only track A or B can go to Rex. Please review.',
  '，等待核查': ', waiting for verification', '] 等待核查': '] Waiting for verification', '] 已出现 ': '] Seen ', ' 次，等待核查': ' times, waiting for verification', 自动核查未成功: 'Automatic verification failed', '核查时改动了代码副本，结论作废': 'The check changed its copy of the code, so its result was discarded', 错误已在收件箱关闭: 'The error was closed in the inbox', '无法创建核查用的代码副本：': 'Could not copy the code for the check: ',
  '核查期间工单或对话有更新，结论作废': 'The order changed during the check, so its result was discarded', '核查期间目标工单有更新，结论作废': 'The other order changed during the check, so its result was discarded', '[核查] 不属实：': '[Check] Not a problem: ', '[核查] 属实：': '[Check] Confirmed: ', '[核查] 未能证实，先复现：': '[Check] Not confirmed, reproduce it first: ', '[核查] 需要决定：': '[Check] Needs a decision: ', '需要决定：': 'Decide: ', '需要先确认：': 'Confirm first: ', '建议：': 'Suggestion: ', '背景：': 'Background: ', '[已聚合 {0}]': '[Merged {0}]', '验收：': 'Acceptance: ',
  '核查超时或中断，请复核现场': 'The check timed out or was interrupted', '对话或提报来源已变化，请核实': 'The conversation changed. Please check', '请按查证依据复核，缺少可直接核对的数据': 'There is no data to check this directly. Please review the evidence', '无法核实提交人身份，未读取业务数据': 'The reporter could not be verified, so no business data was read', 没有取得可验证的结果: 'No verifiable result', 查证时对话或配置已变更: 'The conversation or settings changed during the check', '跟进未完成，请核对处理记录': 'Follow-up did not finish. Check the history', '只读核查 · ': 'Read-only check · ',
  用户反馈: 'User feedback', 助手代报: 'Reported by an assistant', 助手发现: 'Found by an assistant', 外部助手: 'External assistant', 自动巡检: 'Automatic audit', 系统异常: 'System error',

  // 拆分
  '子工单进度：{0} 已结束（完成 {1}，忽略/转出 {2}）': 'Child orders: {0} finished ({1} done, {2} dropped or moved)', '子工单待人工处理：': 'Child orders need you: ', '子工单待补充信息：': 'Child orders wait for the reporter: ', '；已生成合并追问草稿': '; one combined question is drafted', '待处理：': 'Needs you: ', '子工单合并追问草稿（请核对后一次性回复提报人）：': 'Combined question for the reporter (check it, then send):', '可选回复：': 'Quick replies: ', '子工单汇总结单草稿：': 'Draft reply for all child orders:', '全部子工单已结束，等待汇总验收。': 'All child orders are finished. Review them together.', '忽略/转出': 'dropped or moved',
  '提报人回复：': 'Reporter: ', '提报人已回复子单追问，待人工启动子单继续执行': 'The reporter answered. Start the child order to continue', '提报人回复已路由到对应子单，等待子单继续执行': 'The reporter answered, and the child order will continue', '由 {0} 拆分：': 'Split from {0}: ', '由 {0} 拆出转入需求池': 'Saved as an idea from {0}', '来源：': 'Source: ',
  '拆分方案中存在同名项：': 'The split has two items with the same name: ', '子单依赖存在循环：': 'The child orders depend on each other in a circle: ', '子单 {0} 与 {1} 的 scopePaths 重叠，请合并或在 dependsOn 中声明顺序': 'Child orders {0} and {1} change the same files. Merge them or set an order', '单张子单且无其他分流项属于伪拆分，请直接在母单内执行': 'One child order is not a split. Do the work in this order',

  // 撤回
  '主分支上找不到本工单的全部合并提交，无法自动撤回。': 'Some merges of this order are not on main, so it cannot be undone automatically.', '撤回提交失败：': 'Could not commit the undo: ', '之后的改动修改了相同的位置，无法自动撤回：': 'Later work changed the same lines, so it cannot be undone automatically: ',
  '未配置部署命令，无法撤回线上的改动。': 'There is no deploy command, so the live change cannot be undone.', '撤回已合并到主分支，未确认上线。': 'The undo is merged to main but not confirmed live.', '撤回期间工单有新的变化，请确认线上版本后重试。': 'The order changed during the undo. Check the live version, then try again.',

  // 操作被拒绝
  '工单已变化，请刷新后重试。': 'The order changed. Reload and try again.', '这个故障已经没有停着的工单，请刷新。': 'No order is stopped by this problem any more. Reload.', 未连接收件箱: 'Inbox not connected', 未找到待核实的线索: 'Finding not found', '线索已处理，请刷新': 'The finding was already handled. Reload', 未找到这条报错: 'Error not found', 反馈截图: 'Reported screenshot', 补充说明图片: 'Image from a note', 提问图片: 'Image from a question', 上传图片: 'Uploaded image', 验收实拍: 'result screenshot',
  '核查需求时不能同时派单。': 'A requirement cannot be verified and started together.', '先记成想法时不能同时开工。': 'An idea is saved without starting.', '已记下，暂未派发：': 'Saved, not started: ', '自愈未启动 (': 'Self-repair did not start (', '请从分诊、执行或拆分入口启动任务，不能通过改状态启动。': 'Start work with triage, start or split, not by changing the status.', '请通过工单类型转换转入需求池。': 'Use "Turn into an idea" for this.', '本地和云端的处理结果不一致。': 'The local and inbox results differ.',
  '请先核实这条助手线索，再转入反馈。': 'Verify this finding before turning it into an order.', '反馈已结束，不能重新分诊。': 'The feedback is closed and cannot be triaged again.', '原 {0} 跟进窗口仍在，请回到 {1} 继续，或关闭原窗口后再重新打开。': 'The {0} window is still open. Return to {1}, or close it first.', '该需求已在推进中（未绑定当前 Rex 窗口），请回到原会话继续。': 'This idea is already in progress. Continue in the original session.', '请选择至少一个其他工单作为被合并工单。': 'Choose at least one other order to combine.', '无法确认原跟进窗口已关闭，请稍后再试。': 'Cannot tell whether the earlier window is closed. Try again later.', '该工单处于人工接管状态，请使用「重新接管」或先交还自动开发。': 'You have taken over this order. Take over again or hand it back first.',
  '反馈已有更新，跳过过期回复': 'The feedback changed, so the outdated reply was not sent', '对话已有更新，已撤销旧回复。请核实最新消息。': 'The conversation changed, so the old reply was withdrawn. Check the latest message.', '发送失败，需核对原对话后再跟进。': 'Sending failed. Check the conversation before following up.', '正在发布，请完成后再接管': 'It is shipping. Take over when that ends', '后台任务尚未停止，请稍后再接管': 'The background task has not stopped yet. Take over later',
  '有新回复未送达接管窗口，请查看反馈后继续。': 'A new reply did not reach the takeover window. Read the feedback, then continue.', '未启用自动唤起 Rex，请手动接管。': 'Opening Rex automatically is off. Take over by hand.', '未找到项目目录。': 'Project folder not found.', '未找到 Rex。': 'Rex not found.', '无法确认原接管窗口已关闭，请稍后再试。': 'Cannot tell whether the takeover window is closed. Try again later.', '无法确认原接管窗口已关闭，请核对窗口后重试。': 'Cannot tell whether the takeover window is closed. Check it, then try again.', '窗口，请检查后重试。': 'window. Check it, then try again.', '未能送达原 ': 'Could not reach the earlier ',
  '原接管窗口仍在，请回到 {0} 继续，或关闭原窗口后重新接管。': 'The takeover window is still open. Return to {0}, or close it and take over again.', '工单已由人工接管。请先关闭接管窗口，再确认交还自动开发（--handback）。': 'You have taken over this order. Close the takeover window, then hand it back.', '工单已变化，请刷新后再确认交还。': 'The order changed. Reload, then hand it back.', '请先关闭该工单的接管窗口，再交还自动开发。': 'Close the takeover window, then hand it back.', '无法确认接管窗口已关闭。请核对原接管窗口及连接后重试。': 'Cannot tell whether the takeover window is closed. Check it, then try again.',
  '工单已由人工接管，请先交还自动开发': 'You have taken over this order. Hand it back first', '守护进程正在等待进行中任务完成后自动重启，暂不接受新 ACP 任务': 'Shipbox restarts when current work ends and takes no new work until then', '工单正在处理中，不能重新分诊。可以补充要求或先中止运行。': 'The order is running and cannot be triaged again. Add a note or stop it first.', '工单已结束，如需继续处理请发起返工。': 'The order is closed. Reopen it to continue.', '该工单已结束，无需再发起跟进。': 'The order is closed and needs no follow-up.', '该工单正在后台执行中，暂不能重复跟进。': 'The order is already running.',
  '工单已结束，不能再次合入部署。': 'The order is closed and cannot ship again.', '工单 {0} 当前处于 {1} 状态，已禁止外部合入部署以防干扰正在运行的 Worker。': 'Order {0} is {1}, so it cannot ship from outside while the agent runs.', '仅可核查已收录、尚未处理且已启用核查的需求。': 'Only a new requirement with verification on can be verified.', '工单未由人工接管，无需交还。': 'The order was not taken over.', '子工单不直接回复提报人，请在母工单处理': 'Reply to the reporter from the parent order', '拆分工单不能转入需求池，请先回滚拆分': 'Undo the split before turning this into an idea', 拆分工单不能转入需求池: 'A split order cannot become an idea',
  '该工单正在后台执行，请先中止运行后再转入需求池': 'Stop the order before turning it into an idea', '该工单正在后台执行，不能同时发起预研': 'The order is running, so research cannot start', '工单正在处理中，暂不能同时问 AI。': 'The order is running, so AI cannot be asked now.', '当前工单正在问 AI，请稍候。': 'AI is answering a question about this order.', '当前状态无需执行此操作。': 'This action does not apply now.',
  '母工单仍有未结束子单，不能直接结单：': 'Child orders are still open: ', '母工单已结单，不能重新打开或变更子单': 'The parent order is closed, so child orders cannot change', '母工单已拆分，不能直接派发执行': 'The order is split and cannot start by itself', '母工单已结单或不存在，不能执行子单': 'The parent order is closed or missing', 顺序拆分子单需等待前一个子单结束: 'The previous child order must finish first',
  '无法确认上次发布有没有成功。请设置核对线上版本的命令，或核实后单独上线。': 'It is unclear whether the last delivery succeeded. Set a version command, or check and ship it separately.', '这张单的改动已被回退，不会自动重新发布。': 'This change was reverted and will not ship again automatically.', '停下以后有人改过这张单的代码，请单独处理。': 'The code of this order changed after it stopped. Handle it separately.', '正在核对线上版本，会按时继续。': 'Checking the live version. It continues on time.', '这个项目还没有绑定代码仓库。': 'This project has no repository.',
  '命令和路径只能在运行 Shipbox 的电脑上改。': 'Commands and paths can only change on the computer that runs Shipbox.', '这个账号不能打开这里的 Shipbox。': 'This account cannot open this Shipbox.', '这台设备不能打开这里的 Shipbox。': 'This device cannot open this Shipbox.', 'AI 只读调查未返回有效内容': 'AI returned no answer', '工单正在处理中': 'The order is running',
  子工单不能再次拆分: 'A child order cannot be split', 子工单不能再拆分: 'A child order cannot be split', 该工单当前状态不能拆分: 'This order cannot be split now', '工单正在执行，请先停止后再拆分': 'Stop the order before splitting it', '工单仍有运行中的任务，请先停止后再拆分': 'Stop the order before splitting it', 工单已经拆分: 'The order is already split', '缺少拆分方案，请先提交 propose': 'There is no proposed split', '存在依赖顺序的子单只能顺序执行': 'Child orders that depend on each other run one after another', '工单已经有子单': 'The order already has child orders', 拆分方案为空: 'The split is empty', 子工单不能回滚拆分: 'A child order has no split to undo', 已结单工单不能回滚拆分: 'The order is closed, so the split cannot be undone', 工单尚未拆分: 'The order is not split',
  '子单 {0} 已有执行、备注或交付记录，不能回滚；请改用人工忽略子单': 'Child order {0} already has work, so the split cannot be undone. Drop the child order instead', '工单 {0} 已取消、已结束或已被接管，已停止后续操作。': 'Order {0} was cancelled, closed or taken over, so this stopped.', '工单当前未在运行': 'The order is not running', '未找到工单 ': 'Order not found: ',
} as const satisfies Record<string, string>

const rules = Object.entries(system).sort(([a], [b]) => b.length - a.length).map(([stored, english]) => ({
  english, pattern: new RegExp(stored.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\{\d+\}/g, '([^\\n]*?)'), 'g'),
}))
const marks: Record<string, string> = { '（': ' (', '）': ')', '，': ', ', '。': '. ', '；': '; ', '：': ': ', '、': ', ', '「': '"', '」': '"' }

/** AI 和人写的内容不变。整段都换成英文后，标点也换成英文的。 */
export function systemToEnglish(text: string): string {
  if (!/[一-鿿]/.test(text)) return text
  const line = rules.reduce((all, { english, pattern }) => all.replace(pattern, (_, ...values: string[]) => english.replace(/\{(\d+)\}/g, (_hole, i: string) => values[Number(i)]!)), reporterNoteToEnglish(text))
  return /[一-鿿]/.test(line) ? line : line.replace(/[（），。；：、「」]/g, (mark) => marks[mark]!).replace(/ {2,}/g, ' ').replace(/\( /g, '(').replace(/ +$/gm, '')
}
