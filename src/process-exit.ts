// The process listeners of every live instance, shared: one SIGINT, one SIGTERM and one beforeExit listener
// for all of them, however many there are. Each instance used to add its own three, so an app that makes
// trackers without destroying them (one per request, or again on every hot reload in development) grew the
// list without end and Node printed MaxListenersExceededWarning after ten. It also let the first instance that
// finished its flush re-raise the signal and end the process while the others were still sending.

export type Proc = {
  pid?: number;
  on: (event: string, listener: (...args: unknown[]) => void) => void;
  once: (event: string, listener: (...args: unknown[]) => void) => void;
  prependOnceListener?: (event: string, listener: (...args: unknown[]) => void) => void;
  exit?: (code?: number) => void;
  off?: (event: string, listener: (...args: unknown[]) => void) => void;
  listenerCount?: (event: string) => number;
  kill?: (pid: number, signal: string) => void;
};

export type ExitMember = {
  /** flushes within the instance's budget and destroys it (which leaves the hub) */
  shutdown: () => Promise<void>;
  /** false: the app owns its shutdown, never re-raise the signal */
  exitOnSignal: boolean;
  /**
   * The loop drained. `again()` asks to be called on the next drain too; a member that does not ask is not
   * called again, so a flush that keeps failing does not keep the process alive round after round.
   */
  beforeExit: (again: () => void) => void;
};

const SIGNALS = ["SIGINT", "SIGTERM"] as const;
type Signal = (typeof SIGNALS)[number];

type Hub = {
  members: Set<ExitMember>;
  // members that want the next beforeExit
  waiting: Set<ExitMember>;
  signals: Partial<Record<Signal, () => void>>;
  beforeExit?: () => void;
};

// per process object: tests and unusual runtimes put a different one on globalThis
const hubs = new WeakMap<Proc, Hub>();

/**
 * Registers an instance for flushing on SIGINT, SIGTERM and beforeExit. Returns the function that leaves;
 * the listeners go when the last member leaves. Throws (and leaves nothing behind) if the runtime refuses
 * a listener.
 */
export function joinProcessExit(proc: Proc, member: ExitMember): () => void {
  let hub = hubs.get(proc);
  if (!hub) {
    hub = { members: new Set(), waiting: new Set(), signals: {} };
    hubs.set(proc, hub);
  }
  const h = hub;

  const leave = () => {
    h.members.delete(member);
    h.waiting.delete(member);
    if (h.members.size === 0) disarm(proc, h);
    else if (h.waiting.size === 0) stopBeforeExit(proc, h);
  };

  h.members.add(member);
  h.waiting.add(member);
  try {
    for (const signal of SIGNALS) armSignal(proc, h, signal);
    armBeforeExit(proc, h);
  } catch (error) {
    leave();
    throw error;
  }
  return leave;
}

function disarm(proc: Proc, hub: Hub) {
  for (const signal of SIGNALS) {
    const listener = hub.signals[signal];
    if (listener) proc.off?.(signal, listener);
    delete hub.signals[signal];
  }
  stopBeforeExit(proc, hub);
}

function stopBeforeExit(proc: Proc, hub: Hub) {
  if (hub.beforeExit) proc.off?.("beforeExit", hub.beforeExit);
  hub.beforeExit = undefined;
}

// Registering any handler cancels Node's default "exit on SIGINT/SIGTERM". So by default the SDK behaves
// like that default: when nobody else listens to the signal, it flushes every instance (each bounded by its
// shutdownTimeoutMs) and then re-raises the signal so the process ends as it would have without the SDK. When
// the app has its own listener, the SDK only flushes and the app owns its shutdown. Whether others listen is
// decided when the signal arrives, not after the flush: an app that uses `process.once` or NestJS shutdown
// hooks removes its listener while it shuts down, and a re-raise then would cut that shutdown off. The SDK's
// listener is put first, so at that moment every other listener is still registered. One instance with
// `exitOnSignal: false` turns the re-raise off (flush only).
function armSignal(proc: Proc, hub: Hub, signal: Signal) {
  if (hub.signals[signal]) return;
  const listener = () => {
    // a once-listener has removed itself already when emitted; removing it here too makes the count below
    // everyone else whichever way this handler was called
    proc.off?.(signal, listener);
    if (hub.signals[signal] === listener) delete hub.signals[signal];
    const othersAtSignal = (proc.listenerCount?.(signal) ?? 0) > 0;
    const members = [...hub.members];
    const exitOnSignal = members.every((m) => m.exitOnSignal);
    void Promise.allSettled(members.map((m) => m.shutdown())).then(() => {
      if (!exitOnSignal || othersAtSignal) return;
      const othersListening = (proc.listenerCount?.(signal) ?? 0) > 0;
      if (othersListening) return;
      if (proc.pid === 1 && proc.exit) {
        // PID 1 (a container without an init) ignores a signal it has no handler for, so a re-raise would do
        // nothing: exit with the code the signal would have given
        proc.exit(128 + (signal === "SIGINT" ? 2 : 15));
        return;
      }
      if (proc.kill && proc.pid !== undefined) {
        proc.kill(proc.pid, signal);
      }
    });
  };
  // first in line, so the check above still sees every other listener (see the note above)
  if (typeof proc.prependOnceListener === "function") proc.prependOnceListener(signal, listener);
  else proc.once(signal, listener);
  hub.signals[signal] = listener;
}

// A script that tracks something and then simply ends: the (unref'd) timer no longer keeps it alive, so
// deliver what is queued before it exits. The pending fetch keeps the loop alive until it settles.
function armBeforeExit(proc: Proc, hub: Hub) {
  if (hub.beforeExit || hub.waiting.size === 0) return;
  const listener = () => {
    // each drain is one round: whatever is registered now is replaced by what the members ask for below
    // (still one listener at most)
    stopBeforeExit(proc, hub);
    const due = [...hub.waiting];
    hub.waiting.clear();
    for (const member of due) {
      member.beforeExit(() => {
        if (!hub.members.has(member)) return;
        hub.waiting.add(member);
        armBeforeExit(proc, hub);
      });
    }
  };
  proc.once("beforeExit", listener);
  hub.beforeExit = listener;
}
