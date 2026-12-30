/**
 * The v2 relay's API, as the phone app uses it. A signed-in browser is
 * recognised by its session cookie; on a local relay you can paste the dev
 * token instead (kept in this browser only).
 */
import type {
  AgentChoice,
  ApprovalView,
  ChatDetail,
  ChatView,
  ConnectRequestView,
  DeviceView,
  JobDetail,
  JobView,
  MachineSettingsBody,
  MachineSettingsView,
  RoleChoices,
  PairingCodeView,
  ProjectView,
  Task,
} from '@relay/protocol/v2';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const TOKEN_KEY = 'relay.v2.devToken';

export const devToken = {
  load(): string | null {
    try {
      return localStorage.getItem(TOKEN_KEY);
    } catch {
      return null;
    }
  },
  save(token: string): void {
    try {
      localStorage.setItem(TOKEN_KEY, token);
    } catch {
      // Private mode: the token lasts until the tab closes.
    }
  },
  clear(): void {
    try {
      localStorage.removeItem(TOKEN_KEY);
    } catch {
      // nothing to clear
    }
  },
};

export interface AuthConfig {
  github: boolean;
  devToken: boolean;
}

export async function loadAuthConfig(): Promise<AuthConfig> {
  const response = await fetch('/auth/config', { credentials: 'same-origin' });
  if (!response.ok) return { github: false, devToken: true };
  return (await response.json()) as AuthConfig;
}

export class V2Client {
  constructor(private readonly onUnauthorized: () => void) {}

  async fetch(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    const token = devToken.load();
    if (token) headers.set('authorization', `Bearer ${token}`);
    const response = await fetch(path, { ...init, headers, credentials: 'same-origin' });
    if (response.status === 401 && path.startsWith('/api/')) this.onUnauthorized();
    return response;
  }

  me = () => this.json<{ login: string; githubId: number }>('/api/me');
  jobs = () => this.json<JobView[]>('/api/jobs?limit=100');
  job = (id: string) => this.json<JobDetail>(`/api/jobs/${id}`);
  projects = () => this.json<ProjectView[]>('/api/projects');
  devices = () => this.json<DeviceView[]>('/api/devices');
  chats = () => this.json<ChatView[]>('/api/chats');
  chat = (id: string) => this.json<ChatDetail>(`/api/chats/${id}`);
  createChat = (deviceId: string | undefined, agent: AgentChoice, text: string) =>
    this.post<ChatDetail>('/api/chats', { agent, text, ...(deviceId ? { deviceId } : {}) });
  sendChat = (id: string, text: string) => this.post<ChatDetail>(`/api/chats/${id}/messages`, { text });
  retryChat = (id: string, turnId: string) => this.post<ChatDetail>(`/api/chats/${id}/messages/${turnId}/retry`);
  deleteChat = (id: string) => this.send<void>('DELETE', `/api/chats/${id}`);

  createProject = (name: string, path: string, deviceId?: string) =>
    this.post<ProjectView>('/api/projects', { name, path, ...(deviceId ? { deviceId } : {}) });
  createJob = (projectId: string, prompt: string, autopilot: boolean, agents?: Partial<RoleChoices>) =>
    this.post<JobDetail>('/api/jobs', { projectId, prompt, autopilot, ...(agents && Object.keys(agents).length ? { agents } : {}) });
  approvePlan = (id: string, tasks?: Task[]) => this.post<JobDetail>(`/api/jobs/${id}/plan/approve`, tasks ? { tasks } : {});
  requestChanges = (id: string, feedback: string) => this.post<JobDetail>(`/api/jobs/${id}/plan/changes`, { feedback });
  decide = (approval: ApprovalView, decision: 'allow' | 'deny', message?: string) =>
    this.post<JobDetail>(`/api/jobs/${approval.jobId}/approvals/${approval.id}`, message ? { decision, message } : { decision });
  cancel = (id: string) => this.post<JobDetail>(`/api/jobs/${id}/cancel`);
  pairingCode = (name?: string) => this.post<PairingCodeView>('/api/devices/pairing-codes', name ? { name } : {});
  revoke = (id: string) => this.post<DeviceView>(`/api/devices/${id}/revoke`);
  saveSettings = (id: string, body: MachineSettingsBody) => this.send<MachineSettingsView>('PUT', `/api/devices/${id}/settings`, body);
  disconnectDevice = (id: string) => this.post<DeviceView>(`/api/devices/${id}/disconnect`);
  reconnectDevice = (id: string) => this.post<DeviceView>(`/api/devices/${id}/reconnect`);
  deleteDevice = (id: string) => this.send<void>('DELETE', `/api/devices/${id}`);
  sessions = () => this.json<SessionView[]>('/api/sessions');
  endSession = (id: string) => this.send<void>('DELETE', `/api/sessions/${id}`);
  signOutEverywhere = (keepThis: boolean) => this.post<{ ended: number }>('/api/sessions/sign-out-everywhere', { keepThis });
  notices = () => this.json<SecurityNotices>('/api/security/notices');
  connectRequests = () => this.json<ConnectRequestView[]>('/api/devices/connect-requests');
  lookupConnect = (code: string) => this.post<ConnectRequestView>('/api/devices/connect/lookup', { code });
  approveConnect = (id: string, name?: string) =>
    this.post<ConnectRequestView>(`/api/devices/connect/${id}/approve`, name ? { name } : {});
  denyConnect = (id: string) => this.post<ConnectRequestView>(`/api/devices/connect/${id}/deny`);

  async signOut(): Promise<void> {
    devToken.clear();
    await fetch('/auth/logout', { method: 'POST', credentials: 'same-origin' }).catch(() => undefined);
  }

  private async json<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await this.fetch(path, init);
    const body = (await response.json().catch(() => ({}))) as { error?: string; message?: string };
    if (!response.ok) throw new ApiError(response.status, body.error ?? 'error', body.message ?? `HTTP ${response.status}`);
    return body as T;
  }

  private post<T>(path: string, body: unknown = {}): Promise<T> {
    return this.send<T>('POST', path, body);
  }

  private send<T>(method: string, path: string, body?: unknown): Promise<T> {
    return this.json<T>(
      path,
      body === undefined ? { method } : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
    );
  }
}

export interface SessionView {
  id: string;
  browser: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  current: boolean;
}

export interface SecurityNotices {
  signIns: Array<{ sessionId: string; browser: string; at: number }>;
  jobs: Array<{ jobId: string; prompt: string; sessionId: string; browser: string; at: number }>;
}
