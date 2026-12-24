import type { RunRecord } from "../run-store.js";
import type { WorkflowJournal, WorkflowJournalEntry } from "../types.js";

export function replayJournal(
  base: WorkflowJournal,
  previous: RunRecord,
  onDivergence?: (index: number) => void,
): WorkflowJournal {
  if (!previous.agentCalls) return base;

  const priorCalls = new Map(previous.agentCalls.map(call => [call.index, call]));
  let nextIndex = 1;
  let diverged = false;
  let pending: Promise<WorkflowJournalEntry | undefined> | undefined;

  return {
    get(runId: string, key: string, index?: number) {
      if (runId !== previous.runId) return base.get(runId, key);
      if (diverged) return undefined;

      const expected = nextIndex++;
      const call = index === expected ? priorCalls.get(expected) : undefined;
      const predecessor = pending;
      const read = call?.key === key && (call.state === "completed" || call.state === "cached")
        ? Promise.resolve().then(() => base.get(runId, key))
        : undefined;
      // A prefetched read can reject before its turn. The ordered check below observes its result.
      void read?.catch(() => {});

      pending = (async () => {
        // Disk reads may finish in any order. Commit decisions in dispatch order. A gap closes the
        // prefix at the missing ordinal once the preceding requests have settled.
        await predecessor;
        if (diverged) return undefined;
        const entry = await read;
        if (!entry || !call || entry.key !== key || entry.runId !== runId) {
          diverged = true;
          onDivergence?.(expected);
          return undefined;
        }

        // The shared entry may belong to another invocation with the same key.
        const { sessionId: _sessionId, backend: _backend, ...cached } = entry;
        return {
          ...cached,
          ...(call.resultOverride && { result: call.resultOverride.value }),
          ...(call.sessionId && { sessionId: call.sessionId }),
          ...(call.backend && { backend: call.backend }),
        };
      })();
      return pending;
    },
    put: entry => base.put(entry),
  };
}

/** Keep entries referenced by a completed run intact until its replay succeeds. */
export function protectReplayWrites(base: WorkflowJournal, previous: RunRecord) {
  const protectedKeys = previous.agentCalls && new Set(previous.agentCalls
    .filter(call => call.state === "cached" || call.state === "completed")
    .map(call => call.key));
  const pending = new Map<string, WorkflowJournalEntry>();
  const journal: WorkflowJournal = {
    get: (runId, key, index) => base.get(runId, key, index),
    put(entry) {
      if (entry.runId !== previous.runId || (protectedKeys && !protectedKeys.has(entry.key))) {
        return base.put(entry);
      }
      pending.set(entry.key, entry);
    },
  };
  return {
    journal,
    async commit(onError: (error: unknown) => void): Promise<void> {
      for (const entry of pending.values()) {
        try {
          await base.put(entry);
        } catch (error) {
          onError(error);
        }
      }
      pending.clear();
    },
  };
}
