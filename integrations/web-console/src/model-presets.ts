import { isAgentRunnerKind, type AgentRunnerKind, type ModelPreset, type ModelRole, type RunnerModelProfilePatch } from '@shipbox/daemon/client'
import type { ModelChoice, Rules } from './types'

export const roles: ModelRole[] = ['triage', 'investigate', 'bug', 'improve', 'review', 'light', 'heavy']
const fields = { triage: 'triageModel', investigate: 'investigateModel', review: 'highRiskReviewModel', light: 'economyWorkerModel', heavy: 'heavyWorkerModel' } as const
const track = { bug: 'A', improve: 'B' } as const

export function savedModel(profile: RunnerModelProfilePatch | undefined, role: ModelRole): string {
  return (role === 'bug' || role === 'improve' ? profile?.workerModelByTrack?.[track[role]] : profile?.[fields[role]]) ?? ''
}

function withModel(profile: RunnerModelProfilePatch, role: ModelRole, value: string): RunnerModelProfilePatch {
  if (role === 'bug' || role === 'improve') return { ...profile, workerModelByTrack: { ...profile.workerModelByTrack, [track[role]]: value } }
  return { ...profile, [fields[role]]: (role === 'light' || role === 'heavy') && !value ? null : value }
}

// A named snapshot contains only the seven editable roles. Never copy commands, credentials or automation.
export function snapshot({ runner, runnerProfiles, modelRoutes }: ModelPreset): ModelPreset {
  const profiles: ModelPreset['runnerProfiles'] = {}
  for (const id of [...new Set([runner, ...Object.keys(runnerProfiles).filter(isAgentRunnerKind)])].sort()) {
    const source = runnerProfiles[id]
    if (id !== runner && !roles.some(role => savedModel(source, role))) continue
    profiles[id] = roles.reduce<RunnerModelProfilePatch>((p, role) => withModel(p, role, savedModel(source, role)), {})
  }
  return { runner, runnerProfiles: profiles, modelRoutes: Object.fromEntries(roles.map(role => [role, modelRoutes[role] ?? null])) }
}

export const currentModels = (r: Rules) => snapshot({ runner: r.runner, runnerProfiles: r.profiles, modelRoutes: r.localRoutes })
export const sameModels = (a: ModelPreset, b: ModelPreset) => JSON.stringify(snapshot(a)) === JSON.stringify(snapshot(b))

export function assignment(plan: ModelPreset, parent: Rules['routes'], role: ModelRole): ModelChoice {
  return plan.modelRoutes[role] ?? parent[role] ?? {
    runner: plan.runner, model: savedModel(plan.runnerProfiles[plan.runner], role),
  }
}

export function assignTool(plan: ModelPreset, role: ModelRole, runner: AgentRunnerKind | null): ModelPreset {
  const choice = runner ? { runner, model: savedModel(plan.runnerProfiles[runner], role) } : null
  // Older explicit choices can predate the tool's profile. Carry them across a direct tool
  // switch, but clearing a pin must reveal the original default for that role.
  const prior = plan.modelRoutes[role]
  const profiles = plan.runnerProfiles
  const runnerProfiles = prior && runner && prior.runner !== runner
    ? { ...profiles, [prior.runner]: withModel(profiles[prior.runner] ?? {}, role, prior.model) } : profiles
  return { ...plan, runnerProfiles, modelRoutes: { ...plan.modelRoutes, [role]: choice } }
}

export function chooseModel(plan: ModelPreset, parent: Rules['routes'], role: ModelRole, model: string): ModelPreset {
  const { runner } = assignment(plan, parent, role)
  const profile = withModel(plan.runnerProfiles[runner] ?? {}, role, model)
  return {
    ...plan, runnerProfiles: runner === plan.runner && (plan.modelRoutes[role] || parent[role])
      ? plan.runnerProfiles : { ...plan.runnerProfiles, [runner]: profile },
    modelRoutes: plan.modelRoutes[role] || parent[role] ? { ...plan.modelRoutes, [role]: { runner, model } } : plan.modelRoutes,
  }
}

// Editing one row must leave every other inherited setting live. A first edit of a legacy profile
// also carries its unexposed fields, which would otherwise disappear when the profile takes over.
export function modelChanges(plan: ModelPreset, now: Rules) {
  const profiles: ModelPreset['runnerProfiles'] = {}
  const routes: Partial<Record<ModelRole, ModelChoice | null>> = {}
  for (const role of roles) {
    const current = now.localRoutes[role], next = plan.modelRoutes[role]
    if (current?.runner !== next?.runner || current?.model !== next?.model) routes[role] = next ?? null
  }
  for (const id of Object.keys({ ...now.profiles, ...plan.runnerProfiles }).filter(isAgentRunnerKind)) {
    let change: RunnerModelProfilePatch = {}
    for (const role of roles) {
      const value = savedModel(plan.runnerProfiles[id], role)
      if (value !== savedModel(now.profiles[id], role)) change = withModel(change, role, value)
    }
    const legacy = !now.split && id === now.runner
    if (Object.keys(change).length || (legacy && plan.runner !== now.runner)) profiles[id] = legacy
      ? { ...now.profile, ...change, workerModelByTrack: { ...now.profile.workerModelByTrack, ...change.workerModelByTrack } }
      : change
  }
  return {
    ...(plan.runner !== now.runner ? { runner: plan.runner } : {}),
    ...(Object.keys(profiles).length ? { runnerProfiles: profiles } : {}),
    ...(Object.keys(routes).length ? { modelRoutes: routes } : {}),
  }
}
