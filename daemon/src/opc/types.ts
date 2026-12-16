/**
 * One-Person Company viewer 数据形状。
 *
 * 复刻自 `apps/console/server/types.ts`（OPC 自带 console）。daemon 只读，不改 OPC 仓库。
 */
export type Tier = "tiny" | "standard" | "full" | "unknown";
export type Status = "active" | "closed" | "unknown";

export interface Product {
  slug: string;
  title: string;
  tier: Tier;
  currentStage: number;
  lastEventTs: string | null;
  status: Status;
  eventCount: number;
  hasErrors: boolean;
}

export interface JournalEvent {
  event_id: string;
  seq: number;
  ts: string;
  actor: string;
  action: string;
  target: string | null;
  stage: number | null;
  task_id: string | null;
  ref: string | null;
  summary: string;
  status: string;
  tool: string | null;
  artifact_refs: string[];
  error: string | null;
}

export interface DecisionSummary {
  filename: string;
  title: string;
  date: string;
}

export interface ProposalSummary {
  filename: string;
  title: string;
}
