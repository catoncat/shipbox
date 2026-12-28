import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { assertNotLiveStateInTest } from './env';
import type { HandoffWindow } from './handoff-window';

interface PersistedActiveSession extends HandoffWindow {
  readonly blockId: string;
  readonly openedAtMs: number;
  readonly lastAppendedAtMs: number;
  readonly workOrderIds: readonly string[];
}

/** One attempt to deal with a fault that recovery could not get past. A fault gets one per week. */
export interface SelfRepair {
  readonly fault: string;
  readonly workOrderId: string;
  readonly startedAtMs: number;
  /** `investigating` changes nothing. `running` may still be adopted or given up. */
  readonly outcome: 'investigating' | 'running' | 'adopted' | 'rolled_back';
  readonly base: string;
  readonly branch: string;
  readonly worktreePath: string;
  readonly checkedCommit?: string;
  readonly commit?: string;
  readonly endedAtMs?: number;
  readonly note?: string;
}

export interface PersistedSelfHealState {
  activeSession: PersistedActiveSession | null;
  launchTimestampsMs: number[];
  cooldownByKey: Record<string, number>;
  repairs: SelfRepair[];
}

export const healStateDir = (homeDir: string) => path.join(homeDir, '.local/state/shipbox');

const stateFile = (home: string) => path.join(healStateDir(home), 'self-heal-state.json');

export function readHealState(homeDir: string): PersistedSelfHealState {
  const file = stateFile(homeDir);
  const state: PersistedSelfHealState = { activeSession: null, launchTimestampsMs: [], cooldownByKey: {}, repairs: [] };
  if (!existsSync(file)) return state;
  const { activeSession, launchTimestampsMs, cooldownByKey, repairs }: Partial<PersistedSelfHealState> = JSON.parse(readFileSync(file, 'utf8'));
  if (activeSession?.blockId && Number.isFinite(activeSession.openedAtMs)) state.activeSession = activeSession;
  state.launchTimestampsMs = launchTimestampsMs ?? [];
  state.cooldownByKey = cooldownByKey ?? {};
  state.repairs = repairs ?? [];
  return state;
}

export function saveHealState(homeDir: string, state: PersistedSelfHealState) {
  const file = stateFile(homeDir);
  assertNotLiveStateInTest(file);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  renameSync(tmp, file);
}
