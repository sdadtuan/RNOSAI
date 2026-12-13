export const SEO_NODE_EXECUTOR = 'SEO_NODE_EXECUTOR';

export interface SeoNodeRunRequest {
  nodeType: string;
  nodeKey: string;
  config: Record<string, unknown>;
  timeoutMs: number;
  execution: {
    id: string;
    customer_id: string | null;
    project_id: string | null;
    client_id: string | null;
    context_json: Record<string, unknown>;
  };
}

export interface SeoNodeRunResult {
  status: 'ok' | 'error' | 'provider_not_configured' | 'waiting_budget';
  error?: string;
  output: Record<string, unknown>;
  contextPatch?: Record<string, unknown>;
}

export interface SeoNodeExecutor {
  run(request: SeoNodeRunRequest): Promise<SeoNodeRunResult>;
}
