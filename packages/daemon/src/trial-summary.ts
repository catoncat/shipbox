// Only describe the scope from customer:check on the very commit whose runtime digest
// we verify against the deployed artifact. Never persist or echo a customer roster.
export function trialSummary(raw: unknown): string {
  if (!Array.isArray(raw)) return '';
  const text: string[] = [];
  for (const p of raw) {
    if (!p || !/^[a-z][a-z_]{1,46}$/.test(p.page) || !/^[1-9]\d{0,7}$/.test(p.design)
        || !Number.isSafeInteger(p.count) || p.count < 0 || p.count > 1000) continue;
    const scope = p.audience === 'all' ? '原权限内全员' : p.audience === 'roles' ? '指定角色 ' + p.count + ' 个'
      : p.audience === 'staff' ? '指定员工 ' + p.count + ' 人' : '';
    const state = p.state === 'ended' ? '已结束' : p.state === 'paused' ? '已暂停'
      : p.compatible !== true ? '版次不符，未开放' : p.expiresAt && Date.parse(p.expiresAt) <= Date.now() ? '已到期'
      : p.state === 'promoted' ? (p.defaultNew ? '默认新版，保留原版' : '正式开放，默认原版') : p.state === 'open' ? scope : '';
    if (state) text.push(p.page + ' v' + p.design + ' · ' + state);
  }
  return text.length ? ' · 测试页 ' + text.join('，') : '';
}
