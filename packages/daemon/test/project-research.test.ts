import { expect, test } from 'bun:test';
import { projectResearch, suggestResearch } from '../src/project-research';
import { normalizeVerdictObj } from '../src/triage-prompt';

test('a research lead does not hold intake, and later prompts can share new evidence', async () => {
  const questions: string[] = [];
  let evidence = 'Pending';
  const hooks = {
    projectResearch: ({ appId }: {appId: string}) => appId === 'demo' ? evidence : null,
    suggestResearch: ({ question }: {question: string}) => { questions.push(question); },
  };
  const source = { order: { appId: 'demo', id: 'wo_1', title: 'Schedule' }, hooks, stage: 'triage' as const };
  const verdict = normalizeVerdictObj({ route: 'auto_acp', track: 'A', researchQuestion: 'Who changes the schedule?' }, 'Schedule');
  expect(verdict.route).toBe('auto_acp');
  expect(verdict.nextStep).toBeUndefined();
  await suggestResearch(source, verdict.researchQuestion);
  await suggestResearch({ ...source, preview: true }, verdict.researchQuestion);
  expect(questions).toEqual(['Who changes the schedule?']);
  expect(await projectResearch(source)).toContain('Pending');
  evidence = 'Both teams agreed before the change';
  for (const stage of ['digest', 'research', 'check', 'worker', 'discussion'] as const) {
    expect(await projectResearch({ ...source, stage, order: { ...source.order, id: 'wo_2' } })).toContain(evidence);
  }
  expect(await projectResearch(source)).toContain(evidence);
  expect(await projectResearch({ ...source, order: { ...source.order, appId: 'other' } })).toBe('');
  expect(await projectResearch({ ...source, hooks: { projectResearch: () => { throw new Error(); } } })).toBe('');
  expect(await projectResearch({ ...source, hooks: { projectResearch: () => new Promise<never>(() => {}) } })).toBe('');
});
