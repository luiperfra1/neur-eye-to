import type { ProtocolExecution, ProtocolPublicState } from '../../shared/protocol';
import { omittedTail, type LoadedDefinition } from './definition';

/** Read-only view of a persisted checkpoint. With no matching definition only the execution is shown. */
export function historicalState(loaded: LoadedDefinition | null, execution: ProtocolExecution): ProtocolPublicState {
  if (!loaded) return { execution, current: null, canNext: false, canPrevious: false, canRepeat: false, readOnly: true };
  const view = publicState(loaded, execution);
  return {
    ...view,
    current: view.current && { ...view.current, outcomes: [], milestone: null },
    canNext: false,
    canPrevious: false,
    canRepeat: false,
    readOnly: true,
  };
}

export function publicState(loaded: LoadedDefinition, execution: ProtocolExecution): ProtocolPublicState {
  const node = loaded.node(execution.mainTaskId);
  const dual = loaded.dual(node.id);
  const focus = execution.dialogueTaskId ? loaded.node(execution.dialogueTaskId) : null;
  const active = !['ready', 'finished', 'paused'].includes(execution.status) && !execution.stopped;
  const outcomes =
    node.type === 'motor' && execution.motorStatus === 'waiting'
      ? node.branches
          .filter((b) => ['answer', 'observation', 'clarify'].includes(b.trigger) && b.evidence !== 'verbal' && !b.placeholder && !(execution.interaction?.communicationSupport && b.jump && b.to && omittedTail(loaded, b.to)))
          .map((b) => ({ code: b.id, label: b.description }))
      : [];
  return {
    execution,
    current: {
      nodeId: node.id,
      phase: node.phase,
      title: node.title,
      instruction: execution.interaction?.communicationSupport && !focus ? (node.communicationSupport?.utterance ?? node.utterance) : (focus ?? node).utterance,
      type: node.type,
      dual: dual
        ? {
            parent: node.id,
            triggerLabel: dual.triggerLabel,
            index: focus ? Math.max(0, dual.children.indexOf(focus.id)) + 1 : 0,
            total: dual.children.length,
            questionTitle: focus?.title ?? null,
          }
        : null,
      outcomes,
      milestone:
        dual && node.type === 'motor' && execution.dialogueStatus === 'not_started' && execution.motorStatus === 'waiting'
          ? { code: dual.trigger, label: dual.triggerLabel }
          : null,
    },
    canNext: active && (node.type !== 'motor' || execution.motorStatus === 'waiting'),
    canPrevious: execution.status === 'finished' ? !execution.stopped : active && execution.trail.length >= 2,
    canRepeat: active,
  };
}
