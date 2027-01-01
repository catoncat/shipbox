// The name of each problem. The console and notifications share it.
import type { WorkOrderIssueCode } from './client';

export const issueLabels: Readonly<Record<'zh' | 'en', Readonly<Record<WorkOrderIssueCode, string>>>> = {
  zh: {
    quota: '模型额度不足', provider: '模型服务异常', interrupted: '模型响应中断', network: '网络连接失败', timeout: '执行超时', daemon_restarted: 'Shipbox 重启，执行中断', takeover_closed: '人工处理窗口已关闭',
    install_failed: '依赖安装失败', merge_conflict: '代码合并冲突', main_broken: '主分支检查未通过', review_blocked: 'AI 复查未通过', review_incomplete: 'AI 复查未完成', deploy_failed: '部署失败',
    deploy_busy: '应用正在使用，等待上线', deploy_unknown: '上线结果未确认', reverted: '改动已撤回', failed: '执行失败',
  },
  en: {
    quota: 'Model quota used up', provider: 'Model provider error', interrupted: 'Model response cut off', network: 'Network connection failed', timeout: 'Timed out', daemon_restarted: 'Interrupted by a Shipbox restart', takeover_closed: 'The window for manual handling was closed',
    install_failed: 'Dependency install failed', merge_conflict: 'Merge conflict', main_broken: 'Main branch fails its checks', review_blocked: 'AI review blocked it', review_incomplete: 'AI review did not finish', deploy_failed: 'Deploy failed',
    deploy_busy: 'App in use, waiting to deploy', deploy_unknown: 'Deployment not confirmed', reverted: 'The change was undone', failed: 'Failed',
  },
};
