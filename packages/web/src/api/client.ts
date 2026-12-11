import type {
  ApprovalDecision,
  RememberScope,
  BackendInfo,
  CreateSessionRequest,
  ServerInfo,
  SessionDetail,
  SessionSummary,
  PlanLimits,
  UsageReport,
} from '@relay/protocol';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** Server's machine-readable reason, e.g. "workdir_missing". */
    readonly code?: string,
  ) {
    super(message);
  }
}

/** Typed wrapper around the relay REST API. One instance per paired server. */
export class RelayClient {
  constructor(
    private readonly token: string,
    private readonly baseUrl = '',
  ) {}

  info = () => this.request<ServerInfo>('GET', '/api/info');
  backends = () => this.request<BackendInfo[]>('GET', '/api/backends');
  listSessions = () => this.request<SessionSummary[]>('GET', '/api/sessions');
  getSession = (id: string) => this.request<SessionDetail>('GET', `/api/sessions/${id}`);
  createSession = (body: CreateSessionRequest) => this.request<SessionDetail>('POST', '/api/sessions', body);
  deleteSession = (id: string) => this.request<void>('DELETE', `/api/sessions/${id}`);
  sendMessage = (id: string, text: string) => this.request<void>('POST', `/api/sessions/${id}/messages`, { text });
  interrupt = (id: string) => this.request<void>('POST', `/api/sessions/${id}/interrupt`);
  stop = (id: string) => this.request<void>('POST', `/api/sessions/${id}/stop`);
  decide = (id: string, itemId: string, decision: ApprovalDecision, remember?: RememberScope) =>
    this.request<void>('POST', `/api/sessions/${id}/approvals/${itemId}`, { decision, remember });
  usage = (days: number) => this.request<UsageReport>('GET', `/api/usage?days=${days}`);
  refreshLimits = () => this.request<{ limits: PlanLimits | null }>('POST', '/api/usage/limits/refresh');
  removeAutoAllow = (id: string, ruleId: string) =>
    this.request<void>('DELETE', `/api/sessions/${id}/auto-allow/${ruleId}`);

  /** Raw authenticated fetch, used by the event stream. */
  fetch(path: string, init: RequestInit = {}): Promise<Response> {
    return fetch(this.baseUrl + path, {
      ...init,
      headers: { ...init.headers, Authorization: `Bearer ${this.token}` },
    });
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await this.fetch(path, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) {
      const payload = (await response.json().catch(() => ({}))) as { error?: string; code?: string };
      throw new ApiError(response.status, payload.error ?? response.statusText, payload.code);
    }
    if (response.status === 204) return undefined as T;
    const text = await response.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }
}
