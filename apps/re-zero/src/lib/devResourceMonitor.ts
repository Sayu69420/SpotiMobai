/**
 * Dev & stress-test live resource monitor.
 * Only activates when `import.meta.env.DEV` or `window.reZero?.isStressMode` is true.
 * Zero runtime overhead in normal production sessions.
 */

export interface ResourceTelemetrySnapshot {
  activeListeners: number;
  activeRafLoops: number;
  liveAudioNodes: number;
  jsHeapUsedBytes: number;
  jsHeapTotalBytes: number;
}

declare global {
  interface Window {
    __SpotiMobaiTelemetry?: () => ResourceTelemetrySnapshot;
    __SpotiMobai_STRESS_MODE__?: boolean;
  }
}

let installed = false;
let activeListenersCount = 0;
let liveAudioNodesCount = 0;
const activeRafIds = new Set<number>();

interface ListenerRecord {
  listener: EventListenerOrEventListenerObject;
  capture: boolean;
}

function getCaptureFlag(options?: boolean | AddEventListenerOptions | EventListenerOptions): boolean {
  if (typeof options === 'boolean') return options;
  return Boolean(options?.capture);
}

export function isResourceMonitorEnabled(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean(
    import.meta.env.DEV ||
      window.__SpotiMobai_STRESS_MODE__ ||
      window.reZero?.isStressMode,
  );
}

export function getResourceTelemetry(): ResourceTelemetrySnapshot {
  const perf = performance as Performance & {
    memory?: { usedJSHeapSize: number; totalJSHeapSize: number };
  };
  return {
    activeListeners: Math.max(0, activeListenersCount),
    activeRafLoops: activeRafIds.size,
    liveAudioNodes: Math.max(0, liveAudioNodesCount),
    jsHeapUsedBytes: perf.memory?.usedJSHeapSize ?? 0,
    jsHeapTotalBytes: perf.memory?.totalJSHeapSize ?? 0,
  };
}

export function installDevResourceMonitor(): void {
  if (installed || typeof window === 'undefined') return;
  if (!isResourceMonitorEnabled()) return;
  installed = true;

  // 1. Track active EventTarget listeners (accurate deduplicated add/remove)
  const targetMap = new WeakMap<EventTarget, Map<string, ListenerRecord[]>>();
  const origAdd = EventTarget.prototype.addEventListener;
  const origRemove = EventTarget.prototype.removeEventListener;

  EventTarget.prototype.addEventListener = function patchedAdd(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ) {
    if (listener) {
      const capture = getCaptureFlag(options);
      let byType = targetMap.get(this);
      if (!byType) {
        byType = new Map();
        targetMap.set(this, byType);
      }
      let list = byType.get(type);
      if (!list) {
        list = [];
        byType.set(type, list);
      }
      const exists = list.some((r) => r.listener === listener && r.capture === capture);
      if (!exists) {
        list.push({ listener, capture });
        activeListenersCount += 1;

        // If `once: true`, decrement automatically after invocation
        if (typeof options === 'object' && options?.once) {
          const wrappedTarget = this;
          const cleanupOnce = () => {
            const m = targetMap.get(wrappedTarget)?.get(type);
            if (!m) return;
            const idx = m.findIndex((r) => r.listener === listener && r.capture === capture);
            if (idx >= 0) {
              m.splice(idx, 1);
              activeListenersCount = Math.max(0, activeListenersCount - 1);
            }
          };
          origAdd.call(this, type, cleanupOnce, { capture, once: true });
        }
      }
    }
    return origAdd.call(this, type, listener, options);
  };

  EventTarget.prototype.removeEventListener = function patchedRemove(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ) {
    if (listener) {
      const capture = getCaptureFlag(options);
      const list = targetMap.get(this)?.get(type);
      if (list) {
        const idx = list.findIndex((r) => r.listener === listener && r.capture === capture);
        if (idx >= 0) {
          list.splice(idx, 1);
          activeListenersCount = Math.max(0, activeListenersCount - 1);
        }
      }
    }
    return origRemove.call(this, type, listener, options);
  };

  // 2. Track active requestAnimationFrame callbacks
  const origRaf = window.requestAnimationFrame.bind(window);
  const origCancelRaf = window.cancelAnimationFrame.bind(window);

  window.requestAnimationFrame = (callback: FrameRequestCallback): number => {
    let id = 0;
    id = origRaf((ts) => {
      activeRafIds.delete(id);
      callback(ts);
    });
    activeRafIds.add(id);
    return id;
  };

  window.cancelAnimationFrame = (id: number): void => {
    activeRafIds.delete(id);
    origCancelRaf(id);
  };

  // 3. Track live Web Audio AudioNodes
  if (typeof BaseAudioContext !== 'undefined' && typeof AudioNode !== 'undefined') {
    const trackedNodes = new WeakSet<AudioNode>();
    const factoryNames = [
      'createGain',
      'createBiquadFilter',
      'createConvolver',
      'createAnalyser',
      'createDynamicsCompressor',
      'createMediaElementSource',
    ] as const;

    const proto = BaseAudioContext.prototype as unknown as Record<
      string,
      (...args: unknown[]) => AudioNode
    >;

    for (const name of factoryNames) {
      const origFn = proto[name];
      if (typeof origFn === 'function') {
        proto[name] = function patchedFactory(this: BaseAudioContext, ...args: unknown[]) {
          const node = origFn.apply(this, args);
          if (node && !trackedNodes.has(node)) {
            trackedNodes.add(node);
            liveAudioNodesCount += 1;
          }
          return node;
        };
      }
    }

    const origDisconnect = AudioNode.prototype.disconnect;
    AudioNode.prototype.disconnect = function patchedDisconnect(
      this: AudioNode,
      ...args: unknown[]
    ) {
      if (args.length === 0 && trackedNodes.has(this)) {
        trackedNodes.delete(this);
        liveAudioNodesCount = Math.max(0, liveAudioNodesCount - 1);
      }
      return (origDisconnect as (...a: unknown[]) => void).apply(this, args);
    };
  }

  window.__SpotiMobaiTelemetry = getResourceTelemetry;
}
