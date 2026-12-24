// A requirement brief is one text: what is wanted, then what the owner has to decide.
// Consoles read it through '@shipbox/daemon/client', so keep this file free of Node APIs.

/** The inbox server refuses a longer brief. */
export const MAX_BRIEF_CHARS = 2000;
const MAX_GOAL_CHARS = 600;
const HEADING = '待决策点：';
const SECTION = /(^|[\n。])\s*待决策点[:：]\s*/;
/** The whole brief is one question, as a worker or an automatic check hands it over. */
const ASKED = /^需要(?:先确认|决定)：/;

const clip = (text: string, max: number) => text.length <= max ? text : text.slice(0, max - 1) + '…';

export function readRequirementBrief(brief: string): { readonly goal: string; readonly question: string | null } {
  const text = brief.trim();
  if (ASKED.test(text)) return { goal: '', question: text.replace(ASKED, '').trim() || null };
  const section = SECTION.exec(text);
  if (!section) return { goal: text, question: null };
  const question = text.slice(section.index + section[0].length).trim();
  return { goal: (text.slice(0, section.index) + section[1]).trim(), question: /^(?:无|暂无)?。?$/.test(question) ? null : question };
}

export function writeRequirementBrief(summary: string, decisions: readonly string[]): string {
  if (!decisions.length) return clip(summary, MAX_BRIEF_CHARS);
  const goal = clip(readRequirementBrief(summary).goal, MAX_GOAL_CHARS);
  return clip([goal, HEADING, ...decisions.map((decision, i) => `${i + 1}. ${decision}`)].filter(Boolean).join('\n'), MAX_BRIEF_CHARS);
}

/** Deferred work always waits for the owner, also when the worker did not list the decisions. */
export const askOwner = (brief: string) => readRequirementBrief(brief).question ? brief : `需要决定：${brief}`;
