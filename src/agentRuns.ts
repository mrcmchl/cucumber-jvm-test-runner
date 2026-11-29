/**
 * In-memory storage and pagination for Cucumber runs started by agent tools.
 */
export type AgentRunStatus = 'starting' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface AgentRunEvent {
  sequence: number;
  timestamp: string;
  envelope: Record<string, unknown>;
}

export interface AgentRunOutput {
  sequence: number;
  timestamp: string;
  source: 'scenario' | 'stdout' | 'stderr' | 'extension';
  text: string;
}

export interface AgentRun {
  id: string;
  status: AgentRunStatus;
  scenarioCount: number;
  events: AgentRunEvent[];
  output: AgentRunOutput[];
  error?: string;
  listeners: Set<() => void>;
}

export interface AgentRunEventPage {
  events: AgentRunEvent[];
  cursor: number;
  hasMore: boolean;
}

export interface AgentRunOutputPage {
  output: AgentRunOutput[];
  cursor: number;
  hasMore: boolean;
}

export function getAgentRunEventPage(
  run: AgentRun,
  cursor: number,
  limit: number,
): AgentRunEventPage {
  const events = run.events.slice(cursor, cursor + limit);
  const nextCursor = events.length ? events[events.length - 1].sequence : cursor;
  return {
    events,
    cursor: nextCursor,
    hasMore: nextCursor < run.events.length,
  };
}

export function getAgentRunOutputPage(
  run: AgentRun,
  cursor: number,
  limit: number,
): AgentRunOutputPage {
  const output = run.output.slice(cursor, cursor + limit);
  const nextCursor = output.length ? output[output.length - 1].sequence : cursor;
  return {
    output,
    cursor: nextCursor,
    hasMore: nextCursor < run.output.length,
  };
}

export class AgentRunStore {
  private readonly runs = new Map<string, AgentRun>();

  create(id: string, scenarioCount: number): AgentRun {
    if (this.runs.has(id)) {
      throw new Error(`Agent run "${id}" already exists.`);
    }
    const run: AgentRun = {
      id,
      status: 'starting',
      scenarioCount,
      events: [],
      output: [],
      listeners: new Set(),
    };
    this.runs.set(id, run);
    return run;
  }

  get(id: string): AgentRun | undefined {
    return this.runs.get(id);
  }

  append(run: AgentRun, envelope: Record<string, unknown>): void {
    run.events.push({
      sequence: run.events.length + 1,
      timestamp: new Date().toISOString(),
      envelope,
    });
    this.notify(run);
  }

  appendOutput(
    run: AgentRun,
    source: AgentRunOutput['source'],
    text: string,
  ): void {
    if (!text) {
      return;
    }
    run.output.push({
      sequence: run.output.length + 1,
      timestamp: new Date().toISOString(),
      source,
      text,
    });
    this.notify(run);
  }

  update(
    run: AgentRun,
    status: AgentRunStatus,
    error?: string,
  ): void {
    run.status = status;
    run.error = error;
    this.notify(run);
  }

  private notify(run: AgentRun): void {
    [...run.listeners].forEach((listener) => listener());
  }
}
