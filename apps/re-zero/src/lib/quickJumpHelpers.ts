export type QuickJumpEnterIntent = 'play-now' | 'queue-end' | 'play-next';

/**
 * Resolves the playback intent for an Enter keydown on a selected Quick Jump item.
 * Plain Enter plays/runs immediately; Shift+Enter appends to queue; Alt+Enter inserts next.
 */
export function resolveQuickJumpEnterIntent(modifiers: {
  shiftKey: boolean;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  isTrack: boolean;
}): QuickJumpEnterIntent {
  if (!modifiers.isTrack || modifiers.ctrlKey || modifiers.metaKey) {
    return 'play-now';
  }
  if (modifiers.shiftKey && !modifiers.altKey) {
    return 'queue-end';
  }
  if (modifiers.altKey && !modifiers.shiftKey) {
    return 'play-next';
  }
  return 'play-now';
}

export interface NonInterruptingQueuePlan<T> {
  interruptsPlayback: boolean;
  current: T;
  upcoming: T[];
}

/**
 * Pure non-interrupting queue insertion planner matching usePlayerStore.playTrack semantics.
 */
export function planTrackQueueInsertion<T>(
  activeCurrent: T | null,
  upcoming: readonly T[],
  incoming: T,
  mode: 'now' | 'next' | 'end',
): NonInterruptingQueuePlan<T> {
  if (mode === 'now' || activeCurrent === null) {
    return {
      interruptsPlayback: true,
      current: incoming,
      upcoming: [...upcoming],
    };
  }
  if (mode === 'next') {
    return {
      interruptsPlayback: false,
      current: activeCurrent,
      upcoming: [incoming, ...upcoming],
    };
  }
  return {
    interruptsPlayback: false,
    current: activeCurrent,
    upcoming: [...upcoming, incoming],
  };
}
