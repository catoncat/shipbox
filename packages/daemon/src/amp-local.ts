import { isAmpThreadId } from '@shipbox/core'

export function localAmpCommand(bin?: string, model?: string, resume?: string | null): string[] {
  const args = [bin || process.env.SHIPBOX_AMP_BIN?.trim() || 'amp', '--no-remote-control-terminal', '--no-ide']
  if (resume) {
    if (!isAmpThreadId(resume)) throw new Error('Invalid Amp thread ID')
    // Amp takes the executor and model from the existing thread. Never select the last thread.
    return [...args, 'threads', 'continue', resume]
  }
  return [...args, '--executor', 'local', '--visibility', 'private', '--label', 'shipbox', ...(model ? ['--model', model] : [])]
}

// Amp's interactive interface accepts its initial message on stdin. Exec preserves the takeover PID.
// Keep the prompt out of shell source, even when it contains quotes or shell syntax.
export function interactiveAmp(model?: string, resume?: string | null, prompt?: string) {
  const args = localAmpCommand(undefined, model, resume)
  return prompt ? ['/bin/bash', '-c', 'exec "$@" < <(printf "%s\\n" "$0")', prompt, ...args] : args
}
