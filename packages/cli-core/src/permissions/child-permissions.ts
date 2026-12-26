import type { HookRunner } from '../runtime/hooks'
import type { AskUser, Enforcer, EnforcerContext } from './enforcer'
import type { PermissionStore } from './store'

/** The enforcement inputs of a runtime; the permission mode travels separately. */
export interface PermissionDeps {
  enforcer?: Enforcer
  enforcerAskUser?: AskUser
  enforcerStore?: PermissionStore
  enforcerNotifyDeny?: EnforcerContext['notifyDeny']
  enforcerPolicy?: EnforcerContext['policy']
  enforcerNotifyPolicy?: EnforcerContext['notifyPolicy']
  enforcerToolRequirements?: EnforcerContext['toolRequirements']
  hookRunner?: HookRunner
}

/**
 * A parent's enforcement in the form its sub-agents run under: the same rules,
 * but never a prompt, because children may run in parallel, in the background
 * or without a terminal.
 *
 * - Every deny (rule, stored rule, destructive pattern, write boundary) holds.
 * - An `ask` rule denies: the user asked to confirm that call and cannot here.
 * - Prompts that come only from the permission mode are allowed once. Spawning
 *   the sub-agent needed that same confirmation, and it covers the task.
 * - Tool hooks run as in the parent. A pre-tool hook's "deny" holds even without
 *   an enforcer, and its "ask" denies for the same reason an `ask` rule does.
 */
export function childPermissionDeps(parent: PermissionDeps): PermissionDeps {
  const policy = parent.enforcerPolicy
  return {
    enforcer: parent.enforcer,
    enforcerAskUser: async () => 'allow-once',
    enforcerStore: parent.enforcerStore,
    enforcerNotifyDeny: parent.enforcerNotifyDeny,
    enforcerPolicy:
      policy &&
      ((call) => {
        const verdict = policy(call)
        return verdict.kind === 'ask' ? { kind: 'deny', rule: verdict.rule } : verdict
      }),
    enforcerNotifyPolicy: parent.enforcerNotifyPolicy,
    enforcerToolRequirements: parent.enforcerToolRequirements,
    hookRunner: parent.hookRunner && childHookRunner(parent.hookRunner),
  }
}

/** Inherits everything from the live parent runner except how "ask" and "deny" resolve. */
function childHookRunner(parent: HookRunner): HookRunner {
  const child: HookRunner = Object.create(parent)
  child.runPreToolUse = async (...args) => {
    const result = await parent.runPreToolUse(...args)
    const { permissionOverride } = result
    return permissionOverride === 'ask' || permissionOverride === 'deny'
      ? { ...result, denied: true, permissionOverride: 'deny' }
      : result
  }
  return child
}
