/**
 * Every fixed sentence Shipbox itself writes into a reporter's thread, as [stored text, English].
 * The server and daemon store the first form. The widget shows the second to English viewers,
 * so an edit to either form must stay in this table. `{x}` marks an inserted value.
 */
const NOTES = {
  replyReceived: ['已收到你的回复，继续处理中', 'Your reply was received. Work continues.'],
  teamReplyReceived: ['已收到补充回复，继续处理中', 'A follow-up reply was received. Work continues.'],
  reopened: ['已重新补充跟进，等待复核', 'Reopened with new information. Waiting for review.'],
  requirementSaved: ['已记下，可随时回来补充资料', 'Saved to requests. You can add more details anytime.'],
  // Stored on threads from before the wording above.
  requirementSavedBefore: ['已收录至需求池，可随时继续补充资料', 'Saved to requests. You can add more details anytime.'],
  requirementAppended: ['已补充新资料，待整理', 'New details added. Waiting to be reviewed.'],
  toRequirement: ['已转为需求资料收录，可随时在此继续补充文字或附件。', 'Converted to requirement. You can keep adding notes or files here.'],
  toFeedback: ['已转为问题/功能工单跟进处理。', 'Converted to feedback for follow-up.'],
  appCreated: ['应用已创建，可在工作台打开并继续调整。', 'Your app is ready. Open it in the workspace to keep adjusting it.'],
  appFailed: ['应用未能创建，已转回原反馈继续核查。', 'The app could not be created. This feedback is being checked again.'],
  appRunning: ['助手正在创建你的个人应用。', 'The assistant is creating your personal app.'],
  followUpPending: ['个人方案等待确认。', 'A personal app is waiting for your confirmation.'],
  followUpOffer: ['公共部分已处理。需要「{title}」的话，可在下方创建或调整个人方案。', 'The shared part is done. If you need "{title}", create or adjust a personal app below.'],
  followUpAfterPlatform: ['先核查公共功能，处理后再提供「{title}」个人方案。', 'The shared feature is being checked first. A personal app for "{title}" will follow.'],
  intakeRetry: ['反馈已保存，处理暂时中断，恢复后继续。', 'Your feedback is saved. Processing paused and will resume.'],
  intakeOwner: ['正在等待业务负责人确认。', 'Waiting for the business owner to confirm.'],
  intakeReview: ['反馈已保存，等待进一步核对。', 'Your feedback is saved and waiting for a closer check.'],
  waitingOwner: ['正在等待负责人确认。有补充可以继续发在这里。', 'Waiting for a maintainer to confirm. You can add details here.'],
  spreadsheetCheck: ['你发来的表格需要先核对数据来源、计算方式和查看范围。确认前会保留现有做法。', 'The data source, calculations and access for your spreadsheet need checking first. Nothing changes until that is confirmed.'],
  checkedNoChange: ['已对照当前版本核查，没有发现需要修改的地方。如果仍然遇到，请在这里补充具体情况，会重新处理。', 'We checked the current version and found nothing to change. If you still see the problem, add details here and we will look again.'],
  investigating: ['正在核查你反馈的问题，有进展会在这里更新。', 'Your report is being investigated. Updates will appear here.'],
  arranging: ['已收到反馈，正在安排处理…', 'Your feedback was received and is being scheduled…'],
  sessionNotified: ['已收到补充回复，已通知开发会话继续跟进…', 'Your follow-up was received and passed on to the developer…'],
  sessionLinked: ['已关联进行中的开发会话跟进处理…', 'Linked to development work already in progress…'],
  orderLinked: ['已关联至进行中的修复工单，正在处理中…', 'Linked to a fix already in progress…'],
  takenOver: ['负责人已接管继续处理…', 'A maintainer has taken over…'],
  mergedUnconfirmed: ['已合入主分支，尚未确认上线：{title}', 'Merged, release not confirmed yet: {title}'],
  merged: ['修改已合入主分支，尚未部署。', 'The change is merged but not deployed yet.'],
  shippedTitle: ['「{title}」的修改已上线。', 'The change for "{title}" is live.'],
  shipped: ['本次修改已上线。', 'This change is live.'],
  undone: ['此前的修改已撤回。', 'The earlier change was undone.'],
} as const satisfies Record<string, readonly [string, string]>;

/** Author names used when a message has no named author. */
export const defaultAuthors = {
  agent: '研发助手',
  notice: '系统通知',
  system: '系统',
  workspace: '工作台',
  teammate: '团队成员',
} as const;

const AUTHORS_EN: Readonly<Record<string, string>> = {
  [defaultAuthors.agent]: 'Support',
  [defaultAuthors.notice]: 'System notice',
  [defaultAuthors.system]: 'System',
  [defaultAuthors.workspace]: 'Workspace',
  [defaultAuthors.teammate]: 'Teammate',
};

type Values<S extends string> = S extends `${string}{${infer K}}${infer Rest}` ? K | Values<Rest> : never;
type NoteArgs<K extends keyof typeof NOTES> =
  [Values<(typeof NOTES)[K][0]>] extends [never] ? [] : [Record<Values<(typeof NOTES)[K][0]>, string>];

const fill = (template: string, values: Readonly<Record<string, string>>) =>
  template.replace(/\{(\w+)\}/g, (_, name: string) => values[name] ?? '');

export function reporterNote<K extends keyof typeof NOTES>(key: K, ...[values]: NoteArgs<K>): string {
  return fill(NOTES[key][0], values ?? {});
}

// A note fills a whole line, except in excerpts, which join lines with spaces.
const MATCHERS = Object.values(NOTES).map(([stored, english]) => ({
  english,
  pattern: new RegExp(
    '(^|\\s)' + stored.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\{(\w+)\}/g, '(?<$1>.+?)') + '(?=\\s|$)', 'gm',
  ),
}));

/** Text people or an agent wrote is returned unchanged. */
export function reporterNoteToEnglish(text: string): string {
  return MATCHERS.reduce((result, { pattern, english }) => result.replace(pattern, (_, lead: string, ...rest) => {
    const groups: unknown = rest.at(-1);
    return lead + fill(english, typeof groups === 'object' ? groups as Record<string, string> : {});
  }), text);
}

export function authorToEnglish(author: string): string {
  return AUTHORS_EN[author] ?? author;
}
