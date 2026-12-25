export interface HistorySearchOptions {
  harness?: string;
  limit?: number;
  since?: string;
}

export interface HistoryShowOptions {
  harness?: string;
  offset?: number;
  limit?: number;
}

export interface HistoryResponse<T = unknown> {
  available: boolean;
  provider: string;
  data?: T;
  reason?: string;
  hint?: string;
  warnings?: string[];
}

export interface HistoryProvider {
  readonly name: string;
  isAvailable(): Promise<{ available: boolean; version?: string; reason?: string }>;
  search(repoRoot: string, query: string, options?: HistorySearchOptions): Promise<HistoryResponse>;
  show(repoRoot: string, sessionId: string, options?: HistoryShowOptions): Promise<HistoryResponse>;
  last(repoRoot: string, limit?: number, harness?: string): Promise<HistoryResponse>;
}
