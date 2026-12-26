import { type ExecutionStats, type ToolBatchEntry } from "./format.ts";
import type { ModelRef, SessionRecord } from "./types.ts";

interface ToolCallState {
  name?: string;
  input?: Record<string, unknown>;
  parsedInput?: Record<string, unknown>;
}

export interface ExecutionState {
  sessionID: string;
  startedAt: number;
  stepIDs: Set<string>;
  stepStarts: Map<string, number>;
  awaitingToken: boolean;
  fromPrompt?: boolean;
  model?: ModelRef;
  stats: ExecutionStats;
  batch: ToolBatchEntry[];
  files: { name: string; paths: string[] }[];
  tools: Map<string, ToolCallState>;
  flushTimer?: ReturnType<typeof setTimeout>;
}

export function labelFor(record: SessionRecord): string | undefined {
  return record.kind === "child" ? record.agent || "subagent" : undefined;
}
