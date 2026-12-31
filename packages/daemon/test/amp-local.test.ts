import { expect, test } from 'bun:test';
import { localAmpCommand } from '../src/amp-local';
import { cliAgentCommand } from '../src/interactive-agent';
import { planWorker } from '../src/model-plan';
import { resolveOrderRunner, resolvePolicyForApp } from '../src/policy';

test('local Amp owns its thread, never borrows Pi models or creates an Orb on handback', () => {
  const { dispatch } = resolvePolicyForApp({ dispatch: { runner: 'amp', workerModelByTrack: { A: 'private-provider/test' } } });
  const order = { track: 'A', workerTier: null } as const;
  expect(planWorker(dispatch, order)).toMatchObject({ runner: 'amp', workerModel: '' });
  const session = 'T-11111111-2222-7333-8444-555555555555';
  const prior = { ...order, workerRunner: 'amp', workerModel: 'provider/example', acpSessionId: session } as const;
  expect(resolveOrderRunner(prior, 'pi')).toBe('amp');
  const launch = localAmpCommand('amp', prior.workerModel);
  expect(launch).toEqual(expect.arrayContaining(['--executor', 'local', '--visibility', 'private', '--no-remote-control-terminal', '--model', 'provider/example']));
  expect(launch).not.toContain('-ox');
  const handback = planWorker(dispatch, prior, { handback: true });
  expect(handback.resumeWorkerSession).toBe(session);
  expect(planWorker(dispatch, prior, { handback: true, model: 'provider/another' }).resumeWorkerSession).toBeUndefined();
  const command = cliAgentCommand('amp', { resume: handback.resumeWorkerSession, model: handback.workerModel });
  expect(command.slice(-3)).toEqual(['threads', 'continue', session]);
  expect(command).not.toContain('--last');
  expect(command).not.toContain('--model');
  expect(() => localAmpCommand('amp', '', '--last')).toThrow('thread ID');
});
