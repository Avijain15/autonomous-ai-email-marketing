// Typed API client for the Autonomous AI Email Marketing Platform.
// Base URL: VITE_API_URL or '/api/v1' (Vite dev proxy -> backend :8000).
// JWT bearer token is kept in localStorage under 'auth_token'.
// All responses are treated defensively: fields may be missing/null.

export const API_BASE: string =
  (import.meta.env.VITE_API_URL as string | undefined) || '/api/v1';

const TOKEN_KEY = 'auth_token';

export function getToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setToken(token: string | null): void {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* storage unavailable */
  }
}

// Notified on any 401 so the app can drop back to the login screen.
let onUnauthorized: (() => void) | null = null;
export function setUnauthorizedHandler(fn: (() => void) | null): void {
  onUnauthorized = fn;
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function detailToMessage(detail: unknown, fallback: string): string {
  if (typeof detail === 'string' && detail.trim()) return detail;
  if (Array.isArray(detail)) {
    // FastAPI validation errors: [{loc, msg, type}, ...]
    const parts = detail
      .map((d) => {
        if (d && typeof d === 'object') {
          const o = d as Record<string, unknown>;
          const loc = Array.isArray(o.loc) ? o.loc.join('.') : '';
          const msg = typeof o.msg === 'string' ? o.msg : '';
          return [loc, msg].filter(Boolean).join(': ');
        }
        return String(d);
      })
      .filter(Boolean);
    if (parts.length) return parts.join('; ');
  }
  if (detail && typeof detail === 'object') {
    const o = detail as Record<string, unknown>;
    if (typeof o.message === 'string') return o.message;
    try {
      return JSON.stringify(detail);
    } catch {
      return fallback;
    }
  }
  return fallback;
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers ?? {});
  const token = getToken();
  if (token) headers.set('Authorization', `Bearer ${token}`);
  const isForm = typeof FormData !== 'undefined' && init.body instanceof FormData;
  if (init.body != null && !isForm && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, { ...init, headers });
  } catch {
    throw new ApiError(0, 'Cannot reach the server. Is the backend running?');
  }

  if (res.status === 401) {
    setToken(null);
    if (onUnauthorized) onUnauthorized();
  }

  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    try {
      const data = (await res.clone().json()) as Record<string, unknown>;
      message = detailToMessage(data?.detail, message);
    } catch {
      try {
        const text = await res.text();
        if (text.trim()) message = text.slice(0, 300);
      } catch {
        /* keep default */
      }
    }
    throw new ApiError(res.status, message);
  }

  if (res.status === 204) return undefined as T;
  const text = await res.text();
  if (!text) return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    return text as unknown as T;
  }
}

const get = <T,>(path: string) => request<T>(path, { method: 'GET' });
const post = <T,>(path: string, body?: unknown) =>
  request<T>(path, {
    method: 'POST',
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const put = <T,>(path: string, body?: unknown) =>
  request<T>(path, {
    method: 'PUT',
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const patch = <T,>(path: string, body?: unknown) =>
  request<T>(path, {
    method: 'PATCH',
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const del = <T,>(path: string) => request<T>(path, { method: 'DELETE' });

function qs(params: Record<string, string | number | undefined | null>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : '';
}

/** Accept either a bare array or an {items: [...]} envelope. */
function asItems<T>(data: unknown): T[] {
  if (Array.isArray(data)) return data as T[];
  if (data && typeof data === 'object') {
    const items = (data as Record<string, unknown>).items;
    if (Array.isArray(items)) return items as T[];
  }
  return [];
}

// ---------------------------------------------------------------------------
// Types (all fields optional-ish at runtime; UI defaults with ??)
// ---------------------------------------------------------------------------

export type Role = 'admin' | 'member' | 'viewer' | string;
export type AutonomyMode = 'automatic' | 'approval' | 'draft' | string;

export interface User {
  id: number | string;
  email: string;
  name?: string | null;
  role: Role;
  created_at?: string | null;
}

export interface LoginResponse {
  access_token: string;
  token_type?: string;
  user: User;
}

export interface ActivityItem {
  id: number | string;
  actor?: string | null;
  action?: string | null;
  entity?: string | null;
  detail?: unknown;
  created_at?: string | null;
}

export interface SeriesPoint {
  date: string;
  sent?: number | null;
  delivered?: number | null;
  bounced?: number | null;
  replies?: number | null;
  unsubscribes?: number | null;
}

export interface Dashboard {
  total_contacts?: number | null;
  active_campaigns?: number | null;
  emails_sent?: number | null;
  delivered?: number | null;
  bounced?: number | null;
  failed?: number | null;
  replies?: number | null;
  positive_replies?: number | null;
  conversions?: number | null;
  unsubscribes?: number | null;
  ai?: {
    decisions?: number | null;
    auto_sent?: number | null;
    pending_approval?: number | null;
    escalated?: number | null;
    escalation_rate?: number | null;
  } | null;
  recent_activity?: ActivityItem[] | null;
  series?: SeriesPoint[] | null;
}

export interface Contact {
  id: number | string;
  email: string;
  name?: string | null;
  company?: string | null;
  phone?: string | null;
  tags?: string[] | null;
  custom_fields?: Record<string, unknown> | null;
  consent_status?: string | null;
  source?: string | null;
  converted?: boolean | null;
  zoho_id?: string | null;
  created_at?: string | null;
  suppressed?: boolean | null;
}

export interface ContactList {
  items: Contact[];
  total: number;
  page: number;
  page_size: number;
}

export interface ImportReport {
  added?: number | null;
  updated?: number | null;
  skipped?: number | null;
  invalid?: number | null;
  filtered?: number | null;
  filtered_personal?: number | null;
  filtered_pseudo?: number | null;
  filtered_rows?: { row?: number; email?: string; category?: string; reason?: string }[] | null;
  errors?: { row?: number | string; error?: string }[] | null;
}

export interface SegmentRules {
  tags?: string[];
  consent_status?: string | null;
  company_contains?: string | null;
  search?: string | null;
}

export interface Segment {
  id: number | string;
  name: string;
  rules?: SegmentRules | null;
  created_at?: string | null;
}

export interface CampaignStep {
  id?: number | string;
  position?: number | null;
  delay_hours?: number | null;
  subject?: string | null;
  body_html?: string | null;
  body_text?: string | null;
  condition?: string | null;
}

export interface CampaignStats {
  recipients?: number | null;
  sent?: number | null;
  delivered?: number | null;
  bounced?: number | null;
  failed?: number | null;
  replies?: number | null;
  unsubscribed?: number | null;
  opens?: number | null;
  clicks?: number | null;
}

export interface Campaign {
  id: number | string;
  name: string;
  status?: string | null;
  from_name?: string | null;
  from_email?: string | null;
  segment_id?: number | string | null;
  tag_filter?: string | null;
  scheduled_at?: string | null;
  autonomy_mode?: string | null;
  created_at?: string | null;
  steps?: CampaignStep[] | null;
  stats?: CampaignStats | null;
}

export interface AudiencePreview {
  count?: number | null;
  sample?: Contact[] | null;
  excluded?: {
    unsubscribed?: number | null;
    suppressed?: number | null;
  } | null;
}

export interface ConversationSummary {
  id: number | string;
  contact?: { id?: number | string; email?: string; name?: string | null; company?: string | null } | null;
  subject?: string | null;
  status?: string | null;
  intent?: string | null;
  last_message_at?: string | null;
  message_count?: number | null;
  preview?: string | null;
}

export interface Message {
  id: number | string;
  direction?: string | null; // inbound | outbound
  from_email?: string | null;
  to_email?: string | null;
  subject?: string | null;
  body_html?: string | null;
  body_text?: string | null;
  status?: string | null;
  intent?: string | null;
  created_at?: string | null;
}

export interface Decision {
  id: number | string;
  message_id?: number | string | null;
  contact_email?: string | null;
  intent?: string | null;
  confidence?: number | null;
  action?: string | null;
  rationale?: string | null;
  draft_reply?: string | null;
  model?: string | null;
  created_at?: string | null;
  human_feedback?: string | null;
}

export interface ConversationDetail {
  id: number | string;
  contact?: ConversationSummary['contact'];
  subject?: string | null;
  status?: string | null;
  intent?: string | null;
  messages?: Message[] | null;
  decisions?: Decision[] | null;
}

export interface AgentSettings {
  autonomy_mode?: string | null;
  confidence_threshold?: number | null;
  ai_provider?: string | null;
  ai_configured?: boolean | null;
  model?: string | null;
}

export interface KnowledgeDoc {
  id: number | string;
  title?: string | null;
  filename?: string | null;
  source_type?: string | null;
  chunk_count?: number | null;
  created_at?: string | null;
}

export interface KnowledgeHit {
  chunk_id?: number | string;
  doc_id?: number | string;
  doc_title?: string | null;
  text?: string | null;
  score?: number | null;
}

export interface Analytics {
  totals?: Record<string, number | null> | null;
  rates?: Record<string, number | null> | null;
  series?: SeriesPoint[] | null;
  campaigns?: {
    id: number | string;
    name?: string | null;
    status?: string | null;
    sent?: number | null;
    delivered?: number | null;
    bounced?: number | null;
    replies?: number | null;
    reply_rate?: number | null;
  }[] | null;
  ai?: {
    decisions?: number | null;
    auto_sent?: number | null;
    approved?: number | null;
    edited?: number | null;
    rejected?: number | null;
    escalated?: number | null;
    escalation_rate?: number | null;
    accuracy_proxy?: number | null;
  } | null;
}

export interface Integration {
  key: string;
  name?: string | null;
  configured?: boolean | null;
  status?: string | null;
  detail?: string | null;
}

export interface EmailProviderStatus {
  key: string;
  label: string;
  transport: 'smtp' | 'api' | 'test' | string;
  configured: boolean;
  active: boolean;
  hint: string;
}

export interface AppSettings {
  sender_name?: string | null;
  sender_email?: string | null;
  send_rate_per_minute?: number | null;
  tracking_enabled?: boolean | null;
  autonomy_mode?: string | null;
  confidence_threshold?: number | null;
  email_provider?: string | null;
  email_providers?: EmailProviderStatus[] | null;
  ai_provider?: string | null;
}

// ---------------------------------------------------------------------------
// Endpoints
// ---------------------------------------------------------------------------

export const api = {
  // Auth / users
  login: (email: string, password: string) =>
    post<LoginResponse>('/auth/login', { email, password }),
  me: () => get<User>('/auth/me'),
  listUsers: async (): Promise<User[]> => asItems<User>(await get('/auth/users')),
  createUser: (body: { email: string; name?: string; password: string; role: string }) =>
    post<User>('/auth/users', body),
  updateUser: (id: number | string, body: Partial<{ name: string; role: string; password: string }>) =>
    patch<User>(`/auth/users/${id}`, body),
  deleteUser: (id: number | string) => del(`/auth/users/${id}`),

  // Dashboard
  dashboard: () => get<Dashboard>('/dashboard'),

  // Contacts
  listContacts: (params: {
    search?: string;
    tag?: string;
    consent_status?: string;
    page?: number;
    page_size?: number;
  }) => get<ContactList>(`/contacts${qs(params)}`),
  createContact: (body: Partial<Contact>) => post<Contact>('/contacts', body),
  getContact: (id: number | string) => get<Contact>(`/contacts/${id}`),
  updateContact: (id: number | string, body: Partial<Contact>) =>
    patch<Contact>(`/contacts/${id}`, body),
  deleteContact: (id: number | string) => del(`/contacts/${id}`),
  unsubscribeContact: (id: number | string) => post(`/contacts/${id}/unsubscribe`),
  resubscribeContact: (id: number | string) => post(`/contacts/${id}/resubscribe`),
  convertContact: (id: number | string) => post(`/contacts/${id}/convert`),
  importContacts: (file: File, opts?: { filterPersonal?: boolean; filterPseudo?: boolean }) => {
    const fd = new FormData();
    fd.append('file', file);
    fd.append('filter_personal', String(opts?.filterPersonal ?? true));
    fd.append('filter_pseudo', String(opts?.filterPseudo ?? true));
    return request<ImportReport>('/contacts/import', { method: 'POST', body: fd });
  },
  exportContacts: async (): Promise<Blob> => {
    const headers = new Headers();
    const token = getToken();
    if (token) headers.set('Authorization', `Bearer ${token}`);
    let res: Response;
    try {
      res = await fetch(`${API_BASE}/contacts/export`, { headers });
    } catch {
      throw new ApiError(0, 'Cannot reach the server. Is the backend running?');
    }
    if (res.status === 401) {
      setToken(null);
      if (onUnauthorized) onUnauthorized();
    }
    if (!res.ok) {
      let message = `Export failed (${res.status})`;
      try {
        const data = (await res.json()) as Record<string, unknown>;
        message = detailToMessage(data?.detail, message);
      } catch {
        /* keep default */
      }
      throw new ApiError(res.status, message);
    }
    return res.blob();
  },
  contactTags: async (): Promise<{ tag: string; count: number }[]> => {
    const data = await get<{ tags?: { tag: string; count: number }[] }>('/contacts/tags');
    return Array.isArray(data?.tags) ? data.tags : [];
  },

  // Segments
  listSegments: async (): Promise<Segment[]> => asItems<Segment>(await get('/segments')),
  createSegment: (body: { name: string; rules: SegmentRules }) =>
    post<Segment>('/segments', body),
  updateSegment: (id: number | string, body: { name?: string; rules?: SegmentRules }) =>
    patch<Segment>(`/segments/${id}`, body),
  deleteSegment: (id: number | string) => del(`/segments/${id}`),
  previewSegment: (id: number | string) =>
    post<{ count?: number | null; sample?: Contact[] | null }>(`/segments/${id}/preview`),

  // Campaigns
  listCampaigns: async (): Promise<Campaign[]> =>
    asItems<Campaign>(await get('/campaigns')),
  createCampaign: (body: Partial<Campaign>) => post<Campaign>('/campaigns', body),
  getCampaign: (id: number | string) => get<Campaign>(`/campaigns/${id}`),
  updateCampaign: (id: number | string, body: Partial<Campaign>) =>
    patch<Campaign>(`/campaigns/${id}`, body),
  deleteCampaign: (id: number | string) => del(`/campaigns/${id}`),
  audiencePreview: (id: number | string) =>
    get<AudiencePreview>(`/campaigns/${id}/audience-preview`),
  launchCampaign: (id: number | string) => post(`/campaigns/${id}/launch`),
  pauseCampaign: (id: number | string) => post(`/campaigns/${id}/pause`),
  resumeCampaign: (id: number | string) => post(`/campaigns/${id}/resume`),
  stopCampaign: (id: number | string) => post(`/campaigns/${id}/stop`),
  testSend: (id: number | string, email: string) =>
    post<{ status?: string; detail?: string }>(`/campaigns/${id}/test-send`, { email }),
  campaignStats: (id: number | string) =>
    get<CampaignStats>(`/campaigns/${id}/stats`),

  // Inbox
  listConversations: (params: {
    search?: string;
    status?: string;
    intent?: string;
    page?: number;
    page_size?: number;
  }) =>
    get<{ items: ConversationSummary[]; total: number }>(
      `/inbox/conversations${qs(params)}`,
    ),
  getConversation: (id: number | string) =>
    get<ConversationDetail>(`/inbox/conversations/${id}`),
  replyConversation: (id: number | string, body_text: string) =>
    post(`/inbox/conversations/${id}/reply`, { body_text }),
  takeoverConversation: (id: number | string) =>
    post(`/inbox/conversations/${id}/takeover`),
  closeConversation: (id: number | string) =>
    post(`/inbox/conversations/${id}/close`),
  approveMessage: (id: number | string, edited_body_text?: string) =>
    post(`/inbox/messages/${id}/approve`, edited_body_text ? { edited_body_text } : {}),
  rejectMessage: (id: number | string) => post(`/inbox/messages/${id}/reject`),

  // AI agent
  agentSettings: () => get<AgentSettings>('/agent/settings'),
  updateAgentSettings: (body: { autonomy_mode: string; confidence_threshold: number }) =>
    put<AgentSettings>('/agent/settings', body),
  agentActivity: async (limit = 50): Promise<ActivityItem[]> =>
    asItems<ActivityItem>(await get(`/agent/activity${qs({ limit })}`)),
  agentDecisions: async (limit = 50): Promise<Decision[]> =>
    asItems<Decision>(await get(`/agent/decisions${qs({ limit })}`)),
  runAgent: (messageId: number | string) => post(`/agent/run/${messageId}`),

  // Knowledge base
  listKnowledge: async (): Promise<KnowledgeDoc[]> =>
    asItems<KnowledgeDoc>(await get('/knowledge/docs')),
  uploadKnowledge: (file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    return request<KnowledgeDoc>('/knowledge/upload', { method: 'POST', body: fd });
  },
  addFaq: (title: string, content: string) =>
    post<KnowledgeDoc>('/knowledge/faq', { title, content }),
  deleteKnowledge: (id: number | string) => del(`/knowledge/docs/${id}`),
  searchKnowledge: (query: string, top_k = 5) =>
    post<{ results?: KnowledgeHit[] | null }>('/knowledge/search', { query, top_k }),

  // Analytics
  analytics: (days: number) => get<Analytics>(`/analytics${qs({ days })}`),

  // Integrations
  listIntegrations: async (): Promise<Integration[]> =>
    asItems<Integration>(await get('/integrations')),
  testIntegration: (key: string) =>
    post<{ key?: string; ok?: boolean; detail?: string }>(
      `/integrations/${encodeURIComponent(key)}/test`,
    ),
  zohoSync: () =>
    post<{ ok?: boolean; detail?: string; synced?: number }>(
      '/integrations/zoho/sync',
    ),

  // Settings
  getSettings: () => get<AppSettings>('/settings'),
  updateSettings: (body: Partial<AppSettings>) => put<AppSettings>('/settings', body),
};

export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error) return err.message;
  return 'Something went wrong.';
}
