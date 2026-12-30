import { describe, expect, test } from 'bun:test';
import {
  classifyDeployFailure, isRetryableDeployFailure,
  type DeployFailureInput, type DeployFailureKind, type DeployRecovery,
} from '../src/deploy-classifier';

describe('deployment failure classification', () => {
  const cases: readonly [string, DeployFailureKind | null, DeployRecovery][] = [
    ['FAIL: Detected 2 overlapping release note cost window(s)', 'missing_release_note', 'repair_deploy_gate'],
    ['失败! - 失败: 1\nerror: script "check" exited with code 1', 'code_gate', 'repair_deploy_gate'],
    ['HEAD (93f2396b) does not contain origin/main (120d8857); refusing to overwrite newer remote commits.', 'git_conflict', 'none'],
    ['ssh: connect to host x: Operation timed out', 'transient_env', 'retry_environment'],
    ['ssh: Permission denied (publickey).', 'transient_env', 'none'],
    ['TypeError: fetch failed', 'transient_env', 'retry_environment'],
    ['Error: socket hang up', 'transient_env', 'retry_environment'],
    ['(fail) shows "fetch failed" when offline [12.00ms]\nerror: script "test" exited with code 1', 'code_gate', 'repair_deploy_gate'],
    ['并发部署锁占用', 'lock_contention', 'wait_for_lock'],
    ['视觉验收未通过', null, 'none'],
    ['Shipbox bug: unspecified exit 1', null, 'none'],
  ];
  test.each(cases)('classifies deploy output %s', (outputTail, kind, recovery) => {
    expect(classifyDeployFailure({ code: 'deploy_failed', message: '部署命令执行失败 (exit 1)', outputTail }))
      .toEqual({ kind, recovery });
  });

  test('does not use command echoes, successful gates or progress lines as failure evidence', () => {
    const outputTail = [
      '$ ([ "${SKIP_RELEASE_NOTE:-0}" = 1 ] || shipbox release check) && git push origin main && ./scripts/deploy-cloud.sh',
      'PASS: Release note updated (release-notes/2026-12-10-update-1107-73055a.json).',
      '[0/4] Checking release-notes gate (presence & schema)...',
      '[2/4] ERROR: remote disk quota exceeded',
      'error: script "sync" exited with code 1',
    ].join('\n');
    expect(classifyDeployFailure({ code: 'deploy_failed', message: '部署命令执行失败 (exit 1)', outputTail }))
      .toEqual({ kind: 'transient_env', recovery: 'none' });
    expect(classifyDeployFailure({ message: 'deploy failed', outputTail: '$ bun run typecheck\nPASS: No missing release note.' }))
      .toEqual({ kind: null, recovery: 'none' });
  });

  test('uses trusted failure source and result code ahead of log wording', () => {
    const explicit: readonly [DeployFailureInput, DeployFailureKind, DeployRecovery][] = [
      [{ code: 'merge_conflict', message: 'unable to merge' }, 'git_conflict', 'resolve_conflict'],
      [{ code: 'already_shipping', message: 'another operation owns this worktree' }, 'lock_contention', 'wait_for_lock'],
      [{ source: 'worker', message: 'ACP exited unexpectedly' }, 'worker_crash', 'none'],
      [{ source: 'shipbox', message: 'Illegal delivery transition' }, 'shipbox_bug', 'none'],
    ];
    for (const [input, kind, recovery] of explicit) {
      expect(classifyDeployFailure(input)).toEqual({ kind, recovery });
    }
    expect(classifyDeployFailure({ code: 'no_commits', message: 'error TS2339' }).kind).toBeNull();
  });

  test('retries a code-gate check timeout once before asking for edits, but never retries compiler errors', () => {
    expect(isRetryableDeployFailure('[TIMEOUT] Chrome gallery and token linkage exceeded 180s and was terminated.\nerror: script "check:strict" exited with code 1')).toBe(true);
    expect(isRetryableDeployFailure('error TS2339: timed out property missing\nerror: script "check:strict" exited with code 1')).toBe(false);
  });
});
