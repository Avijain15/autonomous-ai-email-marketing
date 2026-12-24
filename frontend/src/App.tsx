// Autonomous AI Email Marketing Platform — single-file SPA shell.
// Sections: helpers/primitives, Login, Dashboard, Campaigns, Contacts,
// Inbox, AI Agent, Knowledge Base, Analytics, Integrations, Settings, App.
// Every control calls the real API (see api.ts); no decorative dead UI.

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  api,
  errorMessage,
  getToken,
  setToken,
  setUnauthorizedHandler,
  ActivityItem,
  AgentSettings,
  Analytics as AnalyticsData,
  AppSettings,
  AudiencePreview,
  Campaign,
  CampaignStep,
  Contact,
  ConversationDetail,
  ConversationSummary,
  Dashboard as DashboardData,
  Decision,
  ImportReport,
  Integration,
  KnowledgeDoc,
  KnowledgeHit,
  Segment,
  SeriesPoint,
  User,
} from './api';

// ===========================================================================
// Helpers
// ===========================================================================

type Page =
  | 'dashboard'
  | 'campaigns'
  | 'contacts'
  | 'inbox'
  | 'agent'
  | 'knowledge'
  | 'analytics'
  | 'integrations'
  | 'settings';

const num = (v: number | null | undefined): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : 0;

const fmt = (v: number | null | undefined): string => num(v).toLocaleString();

/** Rates may arrive as 0..1 fractions or 0..100 percents; normalize. */
const pct = (v: number | null | undefined): string => {
  const n = num(v);
  const p = n > 0 && n <= 1 ? n * 100 : n;
  return `${p.toFixed(1)}%`;
};

function fmtDate(v?: string | null): string {
  if (!v) return '—';
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return v;
  return d.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function fmtDay(v?: string | null): string {
  if (!v) return '';
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return v;
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function timeAgo(v?: string | null): string {
  if (!v) return '';
  const d = new Date(v).getTime();
  if (Number.isNaN(d)) return '';
  const s = Math.max(0, Math.floor((Date.now() - d) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

const titleCase = (s?: string | null): string =>
  (s ?? '').replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()) || '—';

function detailText(detail: unknown): string {
  if (detail == null) return '';
  if (typeof detail === 'string') return detail;
  if (typeof detail === 'object') {
    const o = detail as Record<string, unknown>;
    for (const k of ['message', 'detail', 'summary', 'reason']) {
      if (typeof o[k] === 'string') return o[k] as string;
    }
    const parts = Object.entries(o)
      .filter(([, v]) => ['string', 'number', 'boolean'].includes(typeof v))
      .map(([k, v]) => `${k}: ${String(v)}`);
    return parts.join(' · ');
  }
  return String(detail);
}

function stripHtml(html?: string | null): string {
  if (!html) return '';
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .trim();
}

const CONSENT_OPTIONS = ['subscribed', 'unsubscribed', 'pending', 'bounced', 'complained'];
const INTENTS = ['interested', 'question', 'objection', 'unsubscribe', 'negative', 'other'];
const CONVERSATION_STATUSES = ['open', 'ai_handling', 'awaiting_approval', 'escalated', 'closed'];
const STEP_CONDITIONS = ['always', 'no_reply', 'opened', 'not_opened', 'clicked'];
const AUTONOMY_MODES: { value: string; label: string; blurb: string }[] = [
  {
    value: 'automatic',
    label: 'Automatic',
    blurb: 'The AI sends replies on its own when classification confidence clears the threshold and safety checks pass. Uncertain or sensitive threads still escalate to you.',
  },
  {
    value: 'approval',
    label: 'Approval required',
    blurb: 'The AI drafts every reply and queues it in the inbox. Nothing is sent until you approve (or edit and approve) it. Recommended while you build trust in the agent.',
  },
  {
    value: 'draft',
    label: 'Draft only',
    blurb: 'The AI saves drafts but never queues or sends. You review and send everything manually from the inbox.',
  },
];

// ===========================================================================
// UI primitives
// ===========================================================================

const inputCls =
  'w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder-slate-400 shadow-sm outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-100 disabled:bg-slate-50 disabled:text-slate-400';
const labelCls = 'mb-1 block text-xs font-semibold uppercase tracking-wide text-slate-500';
const btnPrimary =
  'inline-flex items-center justify-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white shadow-sm transition hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-50';
const btnSecondary =
  'inline-flex items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 shadow-sm transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50';
const btnDanger =
  'inline-flex items-center justify-center gap-2 rounded-lg bg-red-600 px-4 py-2 text-sm font-medium text-white shadow-sm transition hover:bg-red-500 disabled:cursor-not-allowed disabled:opacity-50';
const btnGhost =
  'inline-flex items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-sm font-medium text-slate-600 transition hover:bg-slate-100 hover:text-slate-900 disabled:cursor-not-allowed disabled:opacity-50';
const cardCls = 'rounded-xl border border-slate-200 bg-white shadow-card';

function Spinner({ className = 'h-5 w-5' }: { className?: string }) {
  return (
    <svg className={`animate-spin text-indigo-600 ${className}`} viewBox="0 0 24 24" fill="none" aria-label="Loading">
      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
      <path className="opacity-90" fill="currentColor" d="M4 12a8 8 0 0 1 8-8v4a4 4 0 0 0-4 4H4z" />
    </svg>
  );
}

function PageHeader({
  title,
  subtitle,
  action,
}: {
  title: string;
  subtitle?: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="mb-6 flex flex-wrap items-start justify-between gap-3">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-slate-900">{title}</h1>
        {subtitle && <p className="mt-1 text-sm text-slate-500">{subtitle}</p>}
      </div>
      {action && <div className="flex flex-wrap items-center gap-2">{action}</div>}
    </div>
  );
}

function ErrorBanner({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
      <span>{message}</span>
      {onRetry && (
        <button type="button" className={btnSecondary} onClick={onRetry}>
          Retry
        </button>
      )}
    </div>
  );
}

function EmptyState({
  title,
  message,
  action,
}: {
  title: string;
  message?: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center px-6 py-14 text-center">
      <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-slate-100 text-slate-400">
        <svg className="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.8">
          <path strokeLinecap="round" strokeLinejoin="round" d="M20 13V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v7m16 0v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-5m16 0h-5a2 2 0 0 0-2 2h-2a2 2 0 0 1-2-2H4" />
        </svg>
      </div>
      <p className="font-semibold text-slate-800">{title}</p>
      {message && <p className="mt-1 max-w-md text-sm text-slate-500">{message}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

function SkeletonRows({ rows = 5 }: { rows?: number }) {
  return (
    <div className="space-y-3 p-5" aria-hidden>
      {Array.from({ length: rows }).map((_, i) => (
        <div key={i} className="h-4 animate-pulse rounded bg-slate-100" style={{ width: `${92 - i * 9}%` }} />
      ))}
    </div>
  );
}

const BADGE_COLORS: Record<string, string> = {
  // campaign / conversation statuses
  draft: 'bg-slate-100 text-slate-700',
  scheduled: 'bg-sky-100 text-sky-800',
  sending: 'bg-indigo-100 text-indigo-800',
  paused: 'bg-amber-100 text-amber-800',
  completed: 'bg-emerald-100 text-emerald-800',
  stopped: 'bg-red-100 text-red-800',
  open: 'bg-sky-100 text-sky-800',
  ai_handling: 'bg-indigo-100 text-indigo-800',
  awaiting_approval: 'bg-amber-100 text-amber-800',
  escalated: 'bg-red-100 text-red-800',
  closed: 'bg-slate-100 text-slate-600',
  // consent
  subscribed: 'bg-emerald-100 text-emerald-800',
  unsubscribed: 'bg-red-100 text-red-800',
  pending: 'bg-amber-100 text-amber-800',
  bounced: 'bg-orange-100 text-orange-800',
  complained: 'bg-red-100 text-red-800',
  // intents
  interested: 'bg-emerald-100 text-emerald-800',
  question: 'bg-sky-100 text-sky-800',
  objection: 'bg-amber-100 text-amber-800',
  negative: 'bg-red-100 text-red-800',
  other: 'bg-slate-100 text-slate-700',
  // message / decision
  sent: 'bg-emerald-100 text-emerald-800',
  delivered: 'bg-emerald-100 text-emerald-800',
  received: 'bg-sky-100 text-sky-800',
  queued: 'bg-slate-100 text-slate-700',
  failed: 'bg-red-100 text-red-800',
  pending_approval: 'bg-amber-100 text-amber-800',
  queued_approval: 'bg-amber-100 text-amber-800',
  auto_sent: 'bg-indigo-100 text-indigo-800',
  approved: 'bg-emerald-100 text-emerald-800',
  rejected: 'bg-red-100 text-red-800',
  no_action: 'bg-slate-100 text-slate-600',
  admin: 'bg-indigo-100 text-indigo-800',
  member: 'bg-sky-100 text-sky-800',
  viewer: 'bg-slate-100 text-slate-700',
};

function Badge({ value }: { value?: string | null }) {
  const key = (value ?? '').toLowerCase();
  return (
    <span
      className={`inline-flex items-center whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium ${BADGE_COLORS[key] ?? 'bg-slate-100 text-slate-700'}`}
    >
      {titleCase(value)}
    </span>
  );
}

function StatCard({
  label,
  value,
  sub,
  accent,
}: {
  label: string;
  value: string;
  sub?: string;
  accent?: string;
}) {
  return (
    <div className={`${cardCls} p-4`}>
      <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">{label}</p>
      <p className={`mt-1.5 text-2xl font-bold tracking-tight ${accent ?? 'text-slate-900'}`}>{value}</p>
      {sub && <p className="mt-0.5 text-xs text-slate-500">{sub}</p>}
    </div>
  );
}

function Modal({
  title,
  onClose,
  children,
  wide,
}: {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
  wide?: boolean;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-slate-900/50 p-4 sm:items-center">
      <div className={`w-full ${wide ? 'max-w-3xl' : 'max-w-lg'} rounded-2xl bg-white shadow-xl`}>
        <div className="flex items-center justify-between border-b border-slate-100 px-6 py-4">
          <h2 className="text-lg font-semibold text-slate-900">{title}</h2>
          <button type="button" className={btnGhost} onClick={onClose} aria-label="Close">
            <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2">
              <path strokeLinecap="round" d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        </div>
        <div className="px-6 py-5">{children}</div>
      </div>
    </div>
  );
}

// --- Toasts + confirm dialogs (context) ------------------------------------

interface Toast {
  id: number;
  kind: 'success' | 'error' | 'info';
  message: string;
}
const ToastCtx = createContext<(kind: Toast['kind'], message: string) => void>(() => undefined);
const useToast = () => useContext(ToastCtx);

interface ConfirmState {
  title: string;
  message: string;
  confirmLabel: string;
  danger?: boolean;
  resolve: (ok: boolean) => void;
}
const ConfirmCtx = createContext<
  (opts: { title: string; message: string; confirmLabel?: string; danger?: boolean }) => Promise<boolean>
>(async () => false);
const useConfirm = () => useContext(ConfirmCtx);

function FeedbackProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const idRef = useRef(0);

  const toast = useCallback((kind: Toast['kind'], message: string) => {
    const id = ++idRef.current;
    setToasts((t) => [...t.slice(-4), { id, kind, message }]);
    window.setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 5200);
  }, []);

  const ask = useCallback(
    (opts: { title: string; message: string; confirmLabel?: string; danger?: boolean }) =>
      new Promise<boolean>((resolve) => {
        setConfirm({
          title: opts.title,
          message: opts.message,
          confirmLabel: opts.confirmLabel ?? 'Confirm',
          danger: opts.danger,
          resolve,
        });
      }),
    [],
  );

  const settle = (ok: boolean) => {
    confirm?.resolve(ok);
    setConfirm(null);
  };

  return (
    <ToastCtx.Provider value={toast}>
      <ConfirmCtx.Provider value={ask}>
        {children}
        <div className="pointer-events-none fixed bottom-4 right-4 z-[60] flex w-full max-w-sm flex-col gap-2 px-4 sm:px-0">
          {toasts.map((t) => (
            <div
              key={t.id}
              className={`toast-in pointer-events-auto rounded-xl px-4 py-3 text-sm font-medium text-white shadow-lg ${
                t.kind === 'success' ? 'bg-emerald-600' : t.kind === 'error' ? 'bg-red-600' : 'bg-slate-800'
              }`}
              role="status"
            >
              {t.message}
            </div>
          ))}
        </div>
        {confirm && (
          <Modal title={confirm.title} onClose={() => settle(false)}>
            <p className="text-sm leading-relaxed text-slate-600">{confirm.message}</p>
            <div className="mt-6 flex justify-end gap-2">
              <button type="button" className={btnSecondary} onClick={() => settle(false)}>
                Cancel
              </button>
              <button
                type="button"
                className={confirm.danger ? btnDanger : btnPrimary}
                onClick={() => settle(true)}
              >
                {confirm.confirmLabel}
              </button>
            </div>
          </Modal>
        )}
      </ConfirmCtx.Provider>
    </ToastCtx.Provider>
  );
}

// --- Hand-rolled SVG charts --------------------------------------------------

const SERIES_DEFS = [
  { key: 'sent', label: 'Sent', color: '#6366f1' },
  { key: 'delivered', label: 'Delivered', color: '#10b981' },
  { key: 'replies', label: 'Replies', color: '#f59e0b' },
  { key: 'bounced', label: 'Bounced', color: '#ef4444' },
] as const;

function SeriesChart({
  data,
  keys = ['sent', 'delivered', 'replies'],
  height = 220,
}: {
  data: SeriesPoint[];
  keys?: string[];
  height?: number;
}) {
  const defs = SERIES_DEFS.filter((d) => keys.includes(d.key));
  const points = data ?? [];
  const max = Math.max(
    1,
    ...points.flatMap((p) => defs.map((d) => num(p[d.key as keyof SeriesPoint] as number | null))),
  );
  const W = 760;
  const H = height;
  const padL = 44;
  const padB = 26;
  const padT = 10;
  const innerW = W - padL - 12;
  const innerH = H - padB - padT;
  const groupW = points.length ? innerW / points.length : innerW;
  const barW = Math.max(2, Math.min(16, (groupW * 0.72) / Math.max(1, defs.length)));
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => Math.round(max * f));
  const labelEvery = Math.max(1, Math.ceil(points.length / 10));

  if (!points.length || points.every((p) => defs.every((d) => num(p[d.key as keyof SeriesPoint] as number | null) === 0))) {
    return (
      <div>
        <ChartLegend defs={defs} />
        <div className="flex items-center justify-center py-12 text-sm text-slate-400">
          No activity in this period yet.
        </div>
      </div>
    );
  }

  return (
    <div>
      <ChartLegend defs={defs} />
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full" role="img" aria-label="Activity chart">
        {ticks.map((t, i) => {
          const y = padT + innerH - (t / max) * innerH;
          return (
            <g key={i}>
              <line x1={padL} x2={W - 12} y1={y} y2={y} stroke="#e2e8f0" strokeWidth="1" />
              <text x={padL - 6} y={y + 4} textAnchor="end" fontSize="11" fill="#94a3b8">
                {t.toLocaleString()}
              </text>
            </g>
          );
        })}
        {points.map((p, i) => {
          const gx = padL + i * groupW + (groupW - barW * defs.length) / 2;
          return (
            <g key={`${p.date}-${i}`}>
              {defs.map((d, j) => {
                const v = num(p[d.key as keyof SeriesPoint] as number | null);
                const h = (v / max) * innerH;
                return (
                  <rect
                    key={d.key}
                    x={gx + j * barW}
                    y={padT + innerH - h}
                    width={Math.max(1, barW - 1.5)}
                    height={h}
                    rx="2"
                    fill={d.color}
                  >
                    <title>{`${fmtDay(p.date)} — ${d.label}: ${v.toLocaleString()}`}</title>
                  </rect>
                );
              })}
              {i % labelEvery === 0 && (
                <text
                  x={padL + i * groupW + groupW / 2}
                  y={H - 8}
                  textAnchor="middle"
                  fontSize="11"
                  fill="#94a3b8"
                >
                  {fmtDay(p.date)}
                </text>
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
}

function ChartLegend({ defs }: { defs: readonly { key: string; label: string; color: string }[] }) {
  return (
    <div className="mb-2 flex flex-wrap gap-4">
      {defs.map((d) => (
        <span key={d.key} className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-500">
          <span className="h-2.5 w-2.5 rounded-sm" style={{ backgroundColor: d.color }} />
          {d.label}
        </span>
      ))}
    </div>
  );
}

function HBar({ label, value, max, color = '#6366f1' }: { label: string; value: number; max: number; color?: string }) {
  const w = max > 0 ? Math.max(2, (value / max) * 100) : 0;
  return (
    <div className="flex items-center gap-3 text-sm">
      <span className="w-32 shrink-0 truncate text-slate-600">{label}</span>
      <div className="h-2.5 flex-1 overflow-hidden rounded-full bg-slate-100">
        <div className="h-full rounded-full transition-all" style={{ width: `${w}%`, backgroundColor: color }} />
      </div>
      <span className="w-10 shrink-0 text-right font-medium text-slate-800">{value.toLocaleString()}</span>
    </div>
  );
}

function ActivityFeed({ items }: { items: ActivityItem[] }) {
  if (!items.length) {
    return <p className="px-5 py-8 text-center text-sm text-slate-400">No activity recorded yet.</p>;
  }
  return (
    <ul className="divide-y divide-slate-100">
      {items.map((a) => (
        <li key={String(a.id)} className="flex gap-3 px-5 py-3">
          <span
            className={`mt-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[11px] font-bold uppercase ${
              (a.actor ?? '').toLowerCase() === 'ai'
                ? 'bg-indigo-100 text-indigo-700'
                : (a.actor ?? '').toLowerCase() === 'system'
                  ? 'bg-slate-100 text-slate-500'
                  : 'bg-emerald-100 text-emerald-700'
            }`}
          >
            {(a.actor ?? '?').slice(0, 2)}
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-sm text-slate-800">
              <span className="font-medium">{titleCase(a.actor)}</span>{' '}
              <span className="text-slate-600">{(a.action ?? '').replace(/[_-]+/g, ' ')}</span>
              {a.entity ? <span className="text-slate-500"> · {a.entity}</span> : null}
            </p>
            {detailText(a.detail) && (
              <p className="mt-0.5 truncate text-xs text-slate-500" title={detailText(a.detail)}>
                {detailText(a.detail)}
              </p>
            )}
          </div>
          <span className="shrink-0 text-xs text-slate-400" title={fmtDate(a.created_at)}>
            {timeAgo(a.created_at)}
          </span>
        </li>
      ))}
    </ul>
  );
}

// ===========================================================================
// Login
// ===========================================================================

function LoginPage({ onLogin }: { onLogin: (user: User) => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await api.login(email.trim(), password);
      if (!res?.access_token) throw new Error('Login response did not include a token.');
      setToken(res.access_token);
      const user = res.user ?? (await api.me());
      onLogin(user);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-slate-100 px-4 py-10">
      <div className="w-full max-w-md">
        <div className="mb-6 text-center">
          <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-indigo-600 text-white shadow-sm">
            <svg className="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.8">
              <path strokeLinecap="round" strokeLinejoin="round" d="M3 8l7.9 5.3a2 2 0 0 0 2.2 0L21 8M5 19h14a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2z" />
            </svg>
          </div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">Email Marketing Platform</h1>
          <p className="mt-1 text-sm text-slate-500">Sign in to your self-hosted workspace.</p>
        </div>
        <form onSubmit={submit} className={`${cardCls} space-y-4 p-6`}>
          {error && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-800">{error}</div>
          )}
          <div>
            <label className={labelCls} htmlFor="login-email">Email</label>
            <input
              id="login-email"
              type="email"
              required
              autoComplete="username"
              className={inputCls}
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@company.com"
            />
          </div>
          <div>
            <label className={labelCls} htmlFor="login-password">Password</label>
            <input
              id="login-password"
              type="password"
              required
              autoComplete="current-password"
              className={inputCls}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="••••••••"
            />
          </div>
          <button type="submit" className={`${btnPrimary} w-full`} disabled={busy}>
            {busy ? <Spinner className="h-4 w-4 text-white" /> : null}
            {busy ? 'Signing in…' : 'Sign in'}
          </button>
          <p className="text-center text-xs leading-relaxed text-slate-400">
            First run? Sign in with the admin account seeded from your server
            environment configuration (see your deployment&apos;s .env / README).
          </p>
        </form>
      </div>
    </div>
  );
}

// ===========================================================================
// Dashboard
// ===========================================================================

function DashboardPage({ navigate }: { navigate: (p: Page) => void }) {
  const [data, setData] = useState<DashboardData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      setData(await api.dashboard());
      setError(null);
    } catch (err) {
      if (!silent) setError(errorMessage(err));
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(true), 15000);
    return () => window.clearInterval(t);
  }, [load]);

  const d = data ?? {};
  const ai = d.ai ?? {};

  return (
    <div>
      <PageHeader
        title="Dashboard"
        subtitle="Your email program at a glance. Refreshes automatically."
        action={
          <>
            <button type="button" className={btnSecondary} onClick={() => navigate('contacts')}>
              Import contacts
            </button>
            <button type="button" className={btnPrimary} onClick={() => navigate('campaigns')}>
              New campaign
            </button>
          </>
        }
      />
      {error && <ErrorBanner message={error} onRetry={() => void load()} />}
      {loading && !data ? (
        <div className="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-5">
          {Array.from({ length: 10 }).map((_, i) => (
            <div key={i} className={`${cardCls} h-24 animate-pulse p-4`} />
          ))}
        </div>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-5">
            <StatCard label="Total contacts" value={fmt(d.total_contacts)} />
            <StatCard label="Active campaigns" value={fmt(d.active_campaigns)} />
            <StatCard label="Emails sent" value={fmt(d.emails_sent)} />
            <StatCard label="Delivered" value={fmt(d.delivered)} accent="text-emerald-600" />
            <StatCard label="Bounced" value={fmt(d.bounced)} accent="text-orange-600" />
            <StatCard label="Failed" value={fmt(d.failed)} accent="text-red-600" />
            <StatCard label="Replies" value={fmt(d.replies)} />
            <StatCard label="Positive replies" value={fmt(d.positive_replies)} accent="text-emerald-600" />
            <StatCard label="Conversions" value={fmt(d.conversions)} accent="text-indigo-600" />
            <StatCard label="Unsubscribes" value={fmt(d.unsubscribes)} accent="text-red-600" />
          </div>

          <div className="mt-6 grid gap-6 xl:grid-cols-3">
            <div className={`${cardCls} p-5 xl:col-span-2`}>
              <h2 className="mb-3 font-semibold text-slate-900">Sending activity</h2>
              <SeriesChart data={d.series ?? []} />
            </div>
            <div className={`${cardCls} p-5`}>
              <div className="mb-4 flex items-center justify-between">
                <h2 className="font-semibold text-slate-900">AI agent</h2>
                <button type="button" className="text-sm font-medium text-indigo-600 hover:text-indigo-500" onClick={() => navigate('agent')}>
                  Open agent →
                </button>
              </div>
              <dl className="space-y-3 text-sm">
                {[
                  ['Decisions made', fmt(ai.decisions)],
                  ['Auto-sent replies', fmt(ai.auto_sent)],
                  ['Pending approval', fmt(ai.pending_approval)],
                  ['Escalated to human', fmt(ai.escalated)],
                  ['Escalation rate', pct(ai.escalation_rate)],
                ].map(([k, v]) => (
                  <div key={k} className="flex items-center justify-between border-b border-slate-50 pb-2 last:border-0">
                    <dt className="text-slate-500">{k}</dt>
                    <dd className="font-semibold text-slate-900">{v}</dd>
                  </div>
                ))}
              </dl>
              {num(ai.pending_approval) > 0 && (
                <button type="button" className={`${btnPrimary} mt-4 w-full`} onClick={() => navigate('inbox')}>
                  Review {fmt(ai.pending_approval)} pending {num(ai.pending_approval) === 1 ? 'reply' : 'replies'}
                </button>
              )}
              <div className="mt-4 grid grid-cols-2 gap-2">
                <button type="button" className={btnSecondary} onClick={() => navigate('inbox')}>Inbox</button>
                <button type="button" className={btnSecondary} onClick={() => navigate('analytics')}>Analytics</button>
                <button type="button" className={btnSecondary} onClick={() => navigate('knowledge')}>Knowledge base</button>
                <button type="button" className={btnSecondary} onClick={() => navigate('integrations')}>Integrations</button>
              </div>
            </div>
          </div>

          <div className={`${cardCls} mt-6`}>
            <div className="flex items-center gap-2 border-b border-slate-100 px-5 py-4">
              <h2 className="font-semibold text-slate-900">Recent activity</h2>
              <span className="live-dot h-2 w-2 rounded-full bg-emerald-500" title="Live — refreshes every 15s" />
            </div>
            <ActivityFeed items={d.recent_activity ?? []} />
          </div>
        </>
      )}
    </div>
  );
}

// ===========================================================================
// Contacts (+ segments)
// ===========================================================================

interface ContactForm {
  email: string;
  name: string;
  company: string;
  phone: string;
  tags: string;
  consent_status: string;
  source: string;
}

const emptyContactForm: ContactForm = {
  email: '',
  name: '',
  company: '',
  phone: '',
  tags: '',
  consent_status: 'subscribed',
  source: 'manual',
};

function ContactsPage({ canWrite }: { canWrite: boolean }) {
  const toast = useToast();
  const confirm = useConfirm();
  const [items, setItems] = useState<Contact[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const pageSize = 20;
  const [search, setSearch] = useState('');
  const [tag, setTag] = useState('');
  const [consent, setConsent] = useState('');
  const [tags, setTags] = useState<{ tag: string; count: number }[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<Contact | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState<ContactForm>(emptyContactForm);
  const [saving, setSaving] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importReport, setImportReport] = useState<ImportReport | null>(null);
  const [filterPersonal, setFilterPersonal] = useState(true);
  const [filterPseudo, setFilterPseudo] = useState(true);
  const [exporting, setExporting] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  // Segments
  const [segments, setSegments] = useState<Segment[]>([]);
  const [segForm, setSegForm] = useState({ name: '', tags: '', consent_status: '', company_contains: '', search: '' });
  const [segPreviews, setSegPreviews] = useState<Record<string, string>>({});
  const [segBusy, setSegBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.listContacts({
        search: search || undefined,
        tag: tag || undefined,
        consent_status: consent || undefined,
        page,
        page_size: pageSize,
      });
      setItems(res?.items ?? []);
      setTotal(num(res?.total));
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [search, tag, consent, page]);

  const loadMeta = useCallback(async () => {
    try {
      setTags(await api.contactTags());
    } catch {
      setTags([]);
    }
    try {
      setSegments(await api.listSegments());
    } catch {
      setSegments([]);
    }
  }, []);

  useEffect(() => {
    const t = window.setTimeout(() => void load(), search ? 300 : 0);
    return () => window.clearTimeout(t);
  }, [load, search]);

  useEffect(() => {
    void loadMeta();
  }, [loadMeta]);

  const openCreate = () => {
    setEditing(null);
    setForm(emptyContactForm);
    setShowForm(true);
  };

  const openEdit = (c: Contact) => {
    setEditing(c);
    setForm({
      email: c.email ?? '',
      name: c.name ?? '',
      company: c.company ?? '',
      phone: c.phone ?? '',
      tags: (c.tags ?? []).join(', '),
      consent_status: c.consent_status ?? 'subscribed',
      source: c.source ?? 'manual',
    });
    setShowForm(true);
  };

  const saveContact = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    const body = {
      email: form.email.trim(),
      name: form.name.trim() || null,
      company: form.company.trim() || null,
      phone: form.phone.trim() || null,
      tags: form.tags.split(',').map((t) => t.trim()).filter(Boolean),
      consent_status: form.consent_status,
      source: form.source.trim() || 'manual',
    };
    try {
      if (editing) {
        await api.updateContact(editing.id, body);
        toast('success', 'Contact updated.');
      } else {
        await api.createContact(body);
        toast('success', 'Contact added.');
      }
      setShowForm(false);
      await load();
      await loadMeta();
    } catch (err) {
      toast('error', errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const act = async (c: Contact, action: 'unsubscribe' | 'resubscribe' | 'convert' | 'delete') => {
    if (action === 'delete') {
      const ok = await confirm({
        title: 'Delete contact',
        message: `Delete ${c.email}? This removes the contact permanently. Suppression records are kept so the address is never mailed again by accident.`,
        confirmLabel: 'Delete',
        danger: true,
      });
      if (!ok) return;
    }
    try {
      if (action === 'delete') await api.deleteContact(c.id);
      else if (action === 'unsubscribe') await api.unsubscribeContact(c.id);
      else if (action === 'resubscribe') await api.resubscribeContact(c.id);
      else await api.convertContact(c.id);
      toast('success', action === 'delete' ? 'Contact deleted.' : `Contact ${action}d.`.replace('convertd', 'marked converted'));
      await load();
      await loadMeta();
    } catch (err) {
      toast('error', errorMessage(err));
    }
  };

  const onImportFile = async (file: File | undefined) => {
    if (!file) return;
    setImporting(true);
    setImportReport(null);
    try {
      const report = await api.importContacts(file, {
        filterPersonal,
        filterPseudo,
      });
      setImportReport(report ?? {});
      toast(
        'success',
        `Import finished: ${fmt(report?.added)} added, ${fmt(report?.updated)} updated` +
          (report?.filtered ? `, ${fmt(report.filtered)} filtered out.` : '.'),
      );
      setPage(1);
      await load();
      await loadMeta();
    } catch (err) {
      toast('error', errorMessage(err));
    } finally {
      setImporting(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const onExport = async () => {
    setExporting(true);
    try {
      const blob = await api.exportContacts();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'contacts.csv';
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      toast('success', 'Contacts exported as CSV.');
    } catch (err) {
      toast('error', errorMessage(err));
    } finally {
      setExporting(false);
    }
  };

  const createSegment = async (e: React.FormEvent) => {
    e.preventDefault();
    setSegBusy(true);
    try {
      await api.createSegment({
        name: segForm.name.trim(),
        rules: {
          tags: segForm.tags.split(',').map((t) => t.trim()).filter(Boolean),
          consent_status: segForm.consent_status || null,
          company_contains: segForm.company_contains.trim() || null,
          search: segForm.search.trim() || null,
        },
      });
      toast('success', 'Segment created.');
      setSegForm({ name: '', tags: '', consent_status: '', company_contains: '', search: '' });
      await loadMeta();
    } catch (err) {
      toast('error', errorMessage(err));
    } finally {
      setSegBusy(false);
    }
  };

  const previewSegment = async (s: Segment) => {
    try {
      const res = await api.previewSegment(s.id);
      const sample = (res?.sample ?? []).slice(0, 3).map((c) => c.email).join(', ');
      setSegPreviews((p) => ({
        ...p,
        [String(s.id)]: `${fmt(res?.count)} matching contacts${sample ? ` — e.g. ${sample}` : ''}`,
      }));
    } catch (err) {
      toast('error', errorMessage(err));
    }
  };

  const deleteSegment = async (s: Segment) => {
    const ok = await confirm({
      title: 'Delete segment',
      message: `Delete segment "${s.name}"? Campaigns using it keep their existing recipients.`,
      confirmLabel: 'Delete',
      danger: true,
    });
    if (!ok) return;
    try {
      await api.deleteSegment(s.id);
      toast('success', 'Segment deleted.');
      await loadMeta();
    } catch (err) {
      toast('error', errorMessage(err));
    }
  };

  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  return (
    <div>
      <PageHeader
        title="Contacts"
        subtitle={`${fmt(total)} contacts. Only consented, non-suppressed contacts enter a campaign audience.`}
        action={
          <>
            <input
              ref={fileRef}
              type="file"
              accept=".csv,.xlsx,.xls"
              className="hidden"
              onChange={(e) => void onImportFile(e.target.files?.[0])}
            />
            <button
              type="button"
              className={btnSecondary}
              disabled={!canWrite || importing}
              title={canWrite ? 'Import a CSV or Excel file' : 'Viewers cannot import contacts'}
              onClick={() => fileRef.current?.click()}
            >
              {importing ? <Spinner className="h-4 w-4" /> : null}
              {importing ? 'Importing…' : 'Import CSV / Excel'}
            </button>
            <button type="button" className={btnSecondary} disabled={exporting} onClick={() => void onExport()}>
              {exporting ? 'Exporting…' : 'Export CSV'}
            </button>
            <button
              type="button"
              className={btnPrimary}
              disabled={!canWrite}
              title={canWrite ? undefined : 'Viewers cannot add contacts'}
              onClick={openCreate}
            >
              Add contact
            </button>
          </>
        }
      />
      <div className={`${cardCls} mb-6 flex flex-wrap items-center gap-x-6 gap-y-2 px-4 py-3`}>
        <span className="text-sm font-medium text-slate-700">Import filter:</span>
        <label className="flex cursor-pointer items-center gap-2 text-sm text-slate-600">
          <input
            type="checkbox"
            className="h-4 w-4 accent-indigo-600"
            checked={filterPersonal}
            disabled={!canWrite}
            onChange={(e) => setFilterPersonal(e.target.checked)}
          />
          Filter personal domains (Yahoo, Outlook, Gmail, Hotmail…)
        </label>
        <label className="flex cursor-pointer items-center gap-2 text-sm text-slate-600">
          <input
            type="checkbox"
            className="h-4 w-4 accent-indigo-600"
            checked={filterPseudo}
            disabled={!canWrite}
            onChange={(e) => setFilterPseudo(e.target.checked)}
          />
          Filter pseudo / disposable (test@, fake@, example.com, Mailinator…)
        </label>
      </div>
      {!canWrite && (
        <p className="mb-4 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
          You have viewer access: you can browse and export contacts, but changes are disabled.
        </p>
      )}
      {error && <ErrorBanner message={error} onRetry={() => void load()} />}

      {importReport && (
        <div className={`${cardCls} mb-6 p-5`}>
          <div className="flex items-start justify-between gap-3">
            <h2 className="font-semibold text-slate-900">Import report</h2>
            <button type="button" className={btnGhost} onClick={() => setImportReport(null)}>Dismiss</button>
          </div>
          <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-5">
            <StatCard label="Added" value={fmt(importReport.added)} accent="text-emerald-600" />
            <StatCard label="Updated" value={fmt(importReport.updated)} />
            <StatCard
              label={`Filtered (${fmt(importReport.filtered_personal)} personal, ${fmt(importReport.filtered_pseudo)} pseudo)`}
              value={fmt(importReport.filtered)}
              accent="text-violet-600"
            />
            <StatCard label="Skipped" value={fmt(importReport.skipped)} accent="text-amber-600" />
            <StatCard label="Invalid" value={fmt(importReport.invalid)} accent="text-red-600" />
          </div>
          {(importReport.filtered_rows ?? []).length > 0 && (
            <ul className="mt-4 max-h-40 space-y-1 overflow-y-auto text-sm text-violet-700">
              {(importReport.filtered_rows ?? []).slice(0, 100).map((r, i) => (
                <li key={i}>
                  Row {String(r.row ?? '?')}: {r.email} — filtered ({r.reason ?? r.category})
                </li>
              ))}
            </ul>
          )}
          {(importReport.errors ?? []).length > 0 && (
            <ul className="mt-4 max-h-40 space-y-1 overflow-y-auto text-sm text-red-700">
              {(importReport.errors ?? []).slice(0, 50).map((e, i) => (
                <li key={i}>Row {String(e.row ?? '?')}: {e.error ?? 'invalid row'}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      <div className={`${cardCls} mb-6 p-4`}>
        <div className="grid gap-3 sm:grid-cols-3">
          <input
            className={inputCls}
            placeholder="Search name, email, company…"
            value={search}
            onChange={(e) => { setSearch(e.target.value); setPage(1); }}
          />
          <select className={inputCls} value={consent} onChange={(e) => { setConsent(e.target.value); setPage(1); }}>
            <option value="">All consent statuses</option>
            {CONSENT_OPTIONS.map((c) => (
              <option key={c} value={c}>{titleCase(c)}</option>
            ))}
          </select>
          <select className={inputCls} value={tag} onChange={(e) => { setTag(e.target.value); setPage(1); }}>
            <option value="">All tags</option>
            {tags.map((t) => (
              <option key={t.tag} value={t.tag}>{t.tag} ({fmt(t.count)})</option>
            ))}
          </select>
        </div>
        {tags.length > 0 && (
          <div className="mt-3 flex flex-wrap gap-1.5">
            {tags.map((t) => (
              <button
                key={t.tag}
                type="button"
                onClick={() => { setTag(tag === t.tag ? '' : t.tag); setPage(1); }}
                className={`rounded-full px-2.5 py-1 text-xs font-medium transition ${
                  tag === t.tag ? 'bg-indigo-600 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                }`}
              >
                {t.tag} · {fmt(t.count)}
              </button>
            ))}
          </div>
        )}
      </div>

      <div className={`${cardCls} overflow-hidden`}>
        {loading ? (
          <SkeletonRows />
        ) : items.length === 0 ? (
          <EmptyState
            title="No contacts found"
            message={search || tag || consent ? 'Try clearing the filters.' : 'Import a CSV/Excel list or add your first contact. Only mail people who consented.'}
            action={
              canWrite ? (
                <button type="button" className={btnPrimary} onClick={() => fileRef.current?.click()}>
                  Import contacts
                </button>
              ) : undefined
            }
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y divide-slate-100 text-sm">
              <thead className="bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="px-5 py-3 font-semibold">Contact</th>
                  <th className="px-5 py-3 font-semibold">Company</th>
                  <th className="px-5 py-3 font-semibold">Tags</th>
                  <th className="px-5 py-3 font-semibold">Consent</th>
                  <th className="px-5 py-3 font-semibold">Source</th>
                  <th className="px-5 py-3 text-right font-semibold">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {items.map((c) => (
                  <tr key={String(c.id)} className="hover:bg-slate-50">
                    <td className="px-5 py-3">
                      <p className="font-medium text-slate-900">
                        {c.name || c.email}
                        {c.converted ? <span className="ml-2 rounded-full bg-indigo-100 px-2 py-0.5 text-xs font-medium text-indigo-800">Converted</span> : null}
                        {c.suppressed ? <span className="ml-2 rounded-full bg-red-100 px-2 py-0.5 text-xs font-medium text-red-800">Suppressed</span> : null}
                      </p>
                      <p className="text-xs text-slate-500">{c.email}{c.phone ? ` · ${c.phone}` : ''}</p>
                    </td>
                    <td className="px-5 py-3 text-slate-600">{c.company || '—'}</td>
                    <td className="px-5 py-3">
                      <div className="flex max-w-[220px] flex-wrap gap-1">
                        {(c.tags ?? []).map((t) => (
                          <span key={t} className="rounded-full bg-slate-100 px-2 py-0.5 text-xs text-slate-600">{t}</span>
                        ))}
                        {(c.tags ?? []).length === 0 && <span className="text-slate-400">—</span>}
                      </div>
                    </td>
                    <td className="px-5 py-3"><Badge value={c.consent_status} /></td>
                    <td className="px-5 py-3 text-slate-500">{c.source || '—'}</td>
                    <td className="px-5 py-3">
                      <div className="flex justify-end gap-1">
                        <button type="button" className={btnGhost} disabled={!canWrite} onClick={() => openEdit(c)}>Edit</button>
                        {(c.consent_status ?? '') === 'unsubscribed' ? (
                          <button type="button" className={btnGhost} disabled={!canWrite} onClick={() => void act(c, 'resubscribe')}>Resubscribe</button>
                        ) : (
                          <button type="button" className={btnGhost} disabled={!canWrite} onClick={() => void act(c, 'unsubscribe')}>Unsubscribe</button>
                        )}
                        {!c.converted && (
                          <button type="button" className={btnGhost} disabled={!canWrite} onClick={() => void act(c, 'convert')}>Convert</button>
                        )}
                        <button type="button" className={`${btnGhost} text-red-600 hover:bg-red-50 hover:text-red-700`} disabled={!canWrite} onClick={() => void act(c, 'delete')}>
                          Delete
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <div className="flex items-center justify-between border-t border-slate-100 px-5 py-3 text-sm text-slate-500">
          <span>Page {page} of {totalPages} · {fmt(total)} contacts</span>
          <div className="flex gap-2">
            <button type="button" className={btnSecondary} disabled={page <= 1 || loading} onClick={() => setPage((p) => Math.max(1, p - 1))}>
              Previous
            </button>
            <button type="button" className={btnSecondary} disabled={page >= totalPages || loading} onClick={() => setPage((p) => p + 1)}>
              Next
            </button>
          </div>
        </div>
      </div>

      {/* Segments */}
      <div className="mt-6 grid gap-6 lg:grid-cols-2">
        <div className={cardCls}>
          <div className="border-b border-slate-100 px-5 py-4">
            <h2 className="font-semibold text-slate-900">Segments</h2>
            <p className="text-sm text-slate-500">Saved audience rules you can target from a campaign.</p>
          </div>
          {segments.length === 0 ? (
            <EmptyState title="No segments yet" message="Create one with the form — for example, a tag plus subscribed consent." />
          ) : (
            <ul className="divide-y divide-slate-100">
              {segments.map((s) => (
                <li key={String(s.id)} className="px-5 py-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="font-medium text-slate-900">{s.name}</p>
                    <div className="flex gap-1">
                      <button type="button" className={btnGhost} onClick={() => void previewSegment(s)}>Preview</button>
                      <button type="button" className={`${btnGhost} text-red-600 hover:bg-red-50`} disabled={!canWrite} onClick={() => void deleteSegment(s)}>
                        Delete
                      </button>
                    </div>
                  </div>
                  <p className="mt-1 text-xs text-slate-500">
                    {[
                      (s.rules?.tags ?? []).length ? `tags: ${(s.rules?.tags ?? []).join(', ')}` : '',
                      s.rules?.consent_status ? `consent: ${s.rules.consent_status}` : '',
                      s.rules?.company_contains ? `company contains “${s.rules.company_contains}”` : '',
                      s.rules?.search ? `search “${s.rules.search}”` : '',
                    ].filter(Boolean).join(' · ') || 'All contacts'}
                  </p>
                  {segPreviews[String(s.id)] && (
                    <p className="mt-2 rounded-lg bg-indigo-50 px-3 py-2 text-sm text-indigo-800">{segPreviews[String(s.id)]}</p>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>

        <form onSubmit={createSegment} className={`${cardCls} h-fit p-5`}>
          <h2 className="font-semibold text-slate-900">Create segment</h2>
          <div className="mt-4 space-y-3">
            <div>
              <label className={labelCls} htmlFor="seg-name">Name</label>
              <input id="seg-name" required className={inputCls} value={segForm.name} onChange={(e) => setSegForm({ ...segForm, name: e.target.value })} placeholder="e.g. Subscribed SaaS leads" />
            </div>
            <div>
              <label className={labelCls} htmlFor="seg-tags">Tags (comma separated)</label>
              <input id="seg-tags" className={inputCls} value={segForm.tags} onChange={(e) => setSegForm({ ...segForm, tags: e.target.value })} placeholder="saas, webinar" />
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className={labelCls} htmlFor="seg-consent">Consent status</label>
                <select id="seg-consent" className={inputCls} value={segForm.consent_status} onChange={(e) => setSegForm({ ...segForm, consent_status: e.target.value })}>
                  <option value="">Any</option>
                  {CONSENT_OPTIONS.map((c) => (
                    <option key={c} value={c}>{titleCase(c)}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className={labelCls} htmlFor="seg-company">Company contains</label>
                <input id="seg-company" className={inputCls} value={segForm.company_contains} onChange={(e) => setSegForm({ ...segForm, company_contains: e.target.value })} placeholder="e.g. Labs" />
              </div>
            </div>
            <div>
              <label className={labelCls} htmlFor="seg-search">Search text</label>
              <input id="seg-search" className={inputCls} value={segForm.search} onChange={(e) => setSegForm({ ...segForm, search: e.target.value })} placeholder="Matches name / email / company" />
            </div>
            <button type="submit" className={btnPrimary} disabled={!canWrite || segBusy}>
              {segBusy ? 'Creating…' : 'Create segment'}
            </button>
          </div>
        </form>
      </div>

      {showForm && (
        <Modal title={editing ? 'Edit contact' : 'Add contact'} onClose={() => setShowForm(false)}>
          <form onSubmit={saveContact} className="space-y-3">
            <div>
              <label className={labelCls} htmlFor="c-email">Email *</label>
              <input id="c-email" type="email" required className={inputCls} value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className={labelCls} htmlFor="c-name">Name</label>
                <input id="c-name" className={inputCls} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
              </div>
              <div>
                <label className={labelCls} htmlFor="c-company">Company</label>
                <input id="c-company" className={inputCls} value={form.company} onChange={(e) => setForm({ ...form, company: e.target.value })} />
              </div>
              <div>
                <label className={labelCls} htmlFor="c-phone">Phone</label>
                <input id="c-phone" className={inputCls} value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} />
              </div>
              <div>
                <label className={labelCls} htmlFor="c-consent">Consent status</label>
                <select id="c-consent" className={inputCls} value={form.consent_status} onChange={(e) => setForm({ ...form, consent_status: e.target.value })}>
                  {CONSENT_OPTIONS.map((c) => (
                    <option key={c} value={c}>{titleCase(c)}</option>
                  ))}
                </select>
              </div>
            </div>
            <div>
              <label className={labelCls} htmlFor="c-tags">Tags (comma separated)</label>
              <input id="c-tags" className={inputCls} value={form.tags} onChange={(e) => setForm({ ...form, tags: e.target.value })} placeholder="saas, webinar" />
            </div>
            <div>
              <label className={labelCls} htmlFor="c-source">Source</label>
              <input id="c-source" className={inputCls} value={form.source} onChange={(e) => setForm({ ...form, source: e.target.value })} />
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" className={btnSecondary} onClick={() => setShowForm(false)}>Cancel</button>
              <button type="submit" className={btnPrimary} disabled={saving}>
                {saving ? 'Saving…' : editing ? 'Save changes' : 'Add contact'}
              </button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}

// ===========================================================================
// Campaigns (list + sequence builder)
// ===========================================================================

interface StepForm {
  delay_hours: number;
  subject: string;
  body_html: string;
  body_text: string;
  condition: string;
}

const blankStep = (delay = 0): StepForm => ({
  delay_hours: delay,
  subject: '',
  body_html: '',
  body_text: '',
  condition: 'always',
});

function toLocalInput(v?: string | null): string {
  if (!v) return '';
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const SAMPLE_VARS: Record<string, string> = {
  first_name: 'Alex',
  name: 'Alex Example',
  company: 'Acme Inc',
  email: 'alex@example.com',
};

function personalize(text: string): string {
  return text.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, key: string) => SAMPLE_VARS[key] ?? '');
}

function CampaignsPage({ canWrite }: { canWrite: boolean }) {
  const toast = useToast();
  const confirm = useConfirm();
  const [campaigns, setCampaigns] = useState<Campaign[]>([]);
  const [segments, setSegments] = useState<Segment[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [builderOpen, setBuilderOpen] = useState(false);

  // Builder state
  const [campaignId, setCampaignId] = useState<number | string | null>(null);
  const [status, setStatus] = useState<string>('draft');
  const [name, setName] = useState('');
  const [fromName, setFromName] = useState('');
  const [fromEmail, setFromEmail] = useState('');
  const [audienceMode, setAudienceMode] = useState<'segment' | 'tag' | 'all'>('all');
  const [segmentId, setSegmentId] = useState('');
  const [tagFilter, setTagFilter] = useState('');
  const [scheduledAt, setScheduledAt] = useState('');
  const [autonomy, setAutonomy] = useState('');
  const [steps, setSteps] = useState<StepForm[]>([blankStep(0)]);
  const [activeStep, setActiveStep] = useState(0);
  const [saving, setSaving] = useState(false);
  const [audience, setAudience] = useState<AudiencePreview | null>(null);
  const [audienceBusy, setAudienceBusy] = useState(false);
  const [testEmail, setTestEmail] = useState('');
  const [testBusy, setTestBusy] = useState(false);
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const fieldRefs = useRef<Record<string, HTMLTextAreaElement | HTMLInputElement | null>>({});
  const lastField = useRef<{ step: number; field: 'subject' | 'body_html' | 'body_text' }>({
    step: 0,
    field: 'body_html',
  });

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setCampaigns(await api.listCampaigns());
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
    try {
      setSegments(await api.listSegments());
    } catch {
      setSegments([]);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const openNew = async () => {
    setCampaignId(null);
    setStatus('draft');
    setName('');
    setAudienceMode('all');
    setSegmentId('');
    setTagFilter('');
    setScheduledAt('');
    setAutonomy('');
    setSteps([blankStep(0)]);
    setActiveStep(0);
    setAudience(null);
    setBuilderOpen(true);
    // Prefill sender identity from settings when available.
    try {
      const s = await api.getSettings();
      setFromName(s?.sender_name ?? '');
      setFromEmail(s?.sender_email ?? '');
    } catch {
      setFromName('');
      setFromEmail('');
    }
  };

  const openEdit = async (c: Campaign) => {
    try {
      const full = await api.getCampaign(c.id);
      const src = full ?? c;
      setCampaignId(src.id);
      setStatus(src.status ?? 'draft');
      setName(src.name ?? '');
      setFromName(src.from_name ?? '');
      setFromEmail(src.from_email ?? '');
      if (src.segment_id != null && src.segment_id !== '') {
        setAudienceMode('segment');
        setSegmentId(String(src.segment_id));
        setTagFilter('');
      } else if (src.tag_filter) {
        setAudienceMode('tag');
        setTagFilter(src.tag_filter);
        setSegmentId('');
      } else {
        setAudienceMode('all');
        setSegmentId('');
        setTagFilter('');
      }
      setScheduledAt(toLocalInput(src.scheduled_at));
      setAutonomy(src.autonomy_mode ?? '');
      const srcSteps = (src.steps ?? []).slice().sort((a, b) => num(a.position) - num(b.position));
      setSteps(
        srcSteps.length
          ? srcSteps.map((s: CampaignStep) => ({
              delay_hours: num(s.delay_hours),
              subject: s.subject ?? '',
              body_html: s.body_html ?? '',
              body_text: s.body_text ?? '',
              condition: s.condition ?? 'always',
            }))
          : [blankStep(0)],
      );
      setActiveStep(0);
      setAudience(null);
      setBuilderOpen(true);
    } catch (err) {
      toast('error', errorMessage(err));
    }
  };

  const buildPayload = (): Partial<Campaign> => ({
    name: name.trim(),
    from_name: fromName.trim() || null,
    from_email: fromEmail.trim() || null,
    segment_id:
      audienceMode === 'segment' && segmentId
        ? Number.isNaN(Number(segmentId))
          ? segmentId
          : Number(segmentId)
        : null,
    tag_filter: audienceMode === 'tag' && tagFilter.trim() ? tagFilter.trim() : null,
    scheduled_at: scheduledAt ? new Date(scheduledAt).toISOString() : null,
    autonomy_mode: autonomy || null,
    steps: steps.map((s, i) => ({
      position: i,
      delay_hours: num(s.delay_hours),
      subject: s.subject,
      body_html: s.body_html,
      body_text: s.body_text,
      condition: s.condition,
    })),
  });

  const validate = (): string | null => {
    if (!name.trim()) return 'Give the campaign a name first.';
    if (!fromEmail.trim()) return 'Set a From email address first.';
    if (audienceMode === 'segment' && !segmentId) return 'Pick a segment, or switch the audience to tag / all contacts.';
    if (audienceMode === 'tag' && !tagFilter.trim()) return 'Enter a tag to filter by, or switch the audience.';
    if (!steps.length) return 'Add at least one sequence step.';
    const bad = steps.findIndex((s) => !s.subject.trim() || (!s.body_html.trim() && !s.body_text.trim()));
    if (bad >= 0) return `Step ${bad + 1} needs a subject and a body (HTML or plain text).`;
    return null;
  };

  /** Save (create or update) and return the campaign id, or null on failure. */
  const save = async (quiet = false): Promise<number | string | null> => {
    const problem = validate();
    if (problem) {
      toast('error', problem);
      return null;
    }
    setSaving(true);
    try {
      const payload = buildPayload();
      const saved = campaignId
        ? await api.updateCampaign(campaignId, payload)
        : await api.createCampaign(payload);
      const id = saved?.id ?? campaignId;
      if (id != null) setCampaignId(id);
      if (saved?.status) setStatus(saved.status);
      if (!quiet) toast('success', campaignId ? 'Campaign saved.' : 'Campaign created as draft.');
      return id;
    } catch (err) {
      toast('error', errorMessage(err));
      return null;
    } finally {
      setSaving(false);
    }
  };

  const previewAudience = async () => {
    const id = campaignId ?? (await save(true));
    if (id == null) return;
    setAudienceBusy(true);
    try {
      setAudience(await api.audiencePreview(id));
    } catch (err) {
      toast('error', errorMessage(err));
    } finally {
      setAudienceBusy(false);
    }
  };

  const sendTest = async () => {
    if (!testEmail.trim()) {
      toast('error', 'Enter an email address for the test send.');
      return;
    }
    const id = campaignId ?? (await save(true));
    if (id == null) return;
    setTestBusy(true);
    try {
      const res = await api.testSend(id, testEmail.trim());
      toast('success', res?.detail || `Test email sent to ${testEmail.trim()}.`);
    } catch (err) {
      toast('error', errorMessage(err));
    } finally {
      setTestBusy(false);
    }
  };

  const runAction = async (
    id: number | string,
    action: 'launch' | 'pause' | 'resume' | 'stop' | 'delete',
    label: string,
  ) => {
    if (action === 'launch') {
      const ok = await confirm({
        title: 'Launch campaign',
        message: `Launch “${label}”? Consented, non-suppressed contacts in the audience will start receiving the sequence${scheduledAt ? ' at the scheduled time' : ' immediately'}, respecting the send rate limit.`,
        confirmLabel: 'Launch',
      });
      if (!ok) return;
    }
    if (action === 'stop' || action === 'delete') {
      const ok = await confirm({
        title: action === 'stop' ? 'Stop campaign' : 'Delete campaign',
        message:
          action === 'stop'
            ? `Stop “${label}”? Remaining sequence steps will not be sent. This cannot be undone.`
            : `Delete “${label}” permanently?`,
        confirmLabel: action === 'stop' ? 'Stop campaign' : 'Delete',
        danger: true,
      });
      if (!ok) return;
    }
    setActionBusy(`${id}-${action}`);
    try {
      if (action === 'launch') await api.launchCampaign(id);
      else if (action === 'pause') await api.pauseCampaign(id);
      else if (action === 'resume') await api.resumeCampaign(id);
      else if (action === 'stop') await api.stopCampaign(id);
      else await api.deleteCampaign(id);
      toast('success', `Campaign ${action === 'delete' ? 'deleted' : `${action}ed`.replace('pauseed', 'paused').replace('stopeed', 'stopped')}.`);
      if (builderOpen && String(campaignId) === String(id)) {
        if (action === 'delete') setBuilderOpen(false);
        else {
          const fresh = await api.getCampaign(id).catch(() => null);
          if (fresh?.status) setStatus(fresh.status);
        }
      }
      await load();
    } catch (err) {
      toast('error', errorMessage(err));
    } finally {
      setActionBusy(null);
    }
  };

  const launchFromBuilder = async () => {
    const id = campaignId ?? (await save(true));
    if (id == null) return;
    await runAction(id, 'launch', name || 'campaign');
  };

  const updateStep = (i: number, patchStep: Partial<StepForm>) =>
    setSteps((prev) => prev.map((s, j) => (j === i ? { ...s, ...patchStep } : s)));

  const moveStep = (i: number, dir: -1 | 1) => {
    setSteps((prev) => {
      const next = [...prev];
      const j = i + dir;
      if (j < 0 || j >= next.length) return prev;
      [next[i], next[j]] = [next[j], next[i]];
      return next;
    });
    setActiveStep((a) => (a === i ? i + dir : a === i + dir ? i : a));
  };

  const insertVariable = (variable: string) => {
    const { step, field } = lastField.current;
    const el = fieldRefs.current[`${step}-${field}`];
    const current = steps[step]?.[field] ?? '';
    if (el && typeof el.selectionStart === 'number') {
      const start = el.selectionStart;
      const end = el.selectionEnd ?? start;
      const next = current.slice(0, start) + variable + current.slice(end);
      updateStep(step, { [field]: next } as Partial<StepForm>);
      window.setTimeout(() => {
        el.focus();
        const pos = start + variable.length;
        try {
          el.setSelectionRange(pos, pos);
        } catch {
          /* input type may not support selection */
        }
      }, 0);
    } else {
      updateStep(step, { [field]: current + variable } as Partial<StepForm>);
    }
    setActiveStep(step);
  };

  // ---- Builder view ----
  if (builderOpen) {
    const step = steps[Math.min(activeStep, steps.length - 1)] ?? blankStep(0);
    const previewHtml = personalize(step.body_html || '');
    const previewText = personalize(step.body_text || stripHtml(step.body_html));
    return (
      <div>
        <PageHeader
          title={campaignId ? 'Edit campaign' : 'New campaign'}
          subtitle="Build a multi-step sequence. Replies, unsubscribes and bounces stop the sequence for that contact automatically."
          action={
            <>
              <Badge value={status} />
              <button
                type="button"
                className={btnSecondary}
                onClick={() => {
                  setBuilderOpen(false);
                  void load();
                }}
              >
                ← All campaigns
              </button>
              <button type="button" className={btnSecondary} disabled={!canWrite || saving} onClick={() => void save()}>
                {saving ? 'Saving…' : 'Save draft'}
              </button>
              {(status === 'draft' || status === 'scheduled') && (
                <button type="button" className={btnPrimary} disabled={!canWrite || saving} onClick={() => void launchFromBuilder()}>
                  Launch
                </button>
              )}
              {status === 'sending' && campaignId != null && (
                <>
                  <button type="button" className={btnSecondary} disabled={!canWrite} onClick={() => void runAction(campaignId, 'pause', name)}>Pause</button>
                  <button type="button" className={btnDanger} disabled={!canWrite} onClick={() => void runAction(campaignId, 'stop', name)}>Stop</button>
                </>
              )}
              {status === 'paused' && campaignId != null && (
                <>
                  <button type="button" className={btnPrimary} disabled={!canWrite} onClick={() => void runAction(campaignId, 'resume', name)}>Resume</button>
                  <button type="button" className={btnDanger} disabled={!canWrite} onClick={() => void runAction(campaignId, 'stop', name)}>Stop</button>
                </>
              )}
            </>
          }
        />
        {!canWrite && (
          <p className="mb-4 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
            Viewer access: you can inspect this campaign, but saving and launching are disabled.
          </p>
        )}

        <div className="grid items-start gap-6 xl:grid-cols-5">
          <div className="space-y-6 xl:col-span-3">
            <div className={`${cardCls} p-5`}>
              <h2 className="mb-4 font-semibold text-slate-900">Campaign details</h2>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="sm:col-span-2">
                  <label className={labelCls} htmlFor="camp-name">Campaign name *</label>
                  <input id="camp-name" className={inputCls} value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Q3 product intro" />
                </div>
                <div>
                  <label className={labelCls} htmlFor="camp-from-name">From name</label>
                  <input id="camp-from-name" className={inputCls} value={fromName} onChange={(e) => setFromName(e.target.value)} />
                </div>
                <div>
                  <label className={labelCls} htmlFor="camp-from-email">From email *</label>
                  <input id="camp-from-email" type="email" className={inputCls} value={fromEmail} onChange={(e) => setFromEmail(e.target.value)} placeholder="you@company.com" />
                </div>
                <div>
                  <label className={labelCls} htmlFor="camp-audience">Audience</label>
                  <select
                    id="camp-audience"
                    className={inputCls}
                    value={audienceMode}
                    onChange={(e) => setAudienceMode(e.target.value as 'segment' | 'tag' | 'all')}
                  >
                    <option value="all">All subscribed contacts</option>
                    <option value="segment">Segment</option>
                    <option value="tag">Tag filter</option>
                  </select>
                </div>
                {audienceMode === 'segment' && (
                  <div>
                    <label className={labelCls} htmlFor="camp-segment">Segment</label>
                    <select id="camp-segment" className={inputCls} value={segmentId} onChange={(e) => setSegmentId(e.target.value)}>
                      <option value="">Choose a segment…</option>
                      {segments.map((s) => (
                        <option key={String(s.id)} value={String(s.id)}>{s.name}</option>
                      ))}
                    </select>
                    {segments.length === 0 && <p className="mt-1 text-xs text-slate-500">No segments yet — create one on the Contacts page.</p>}
                  </div>
                )}
                {audienceMode === 'tag' && (
                  <div>
                    <label className={labelCls} htmlFor="camp-tag">Tag</label>
                    <input id="camp-tag" className={inputCls} value={tagFilter} onChange={(e) => setTagFilter(e.target.value)} placeholder="e.g. webinar" />
                  </div>
                )}
                <div>
                  <label className={labelCls} htmlFor="camp-schedule">Schedule (optional)</label>
                  <input id="camp-schedule" type="datetime-local" className={inputCls} value={scheduledAt} onChange={(e) => setScheduledAt(e.target.value)} />
                </div>
                <div>
                  <label className={labelCls} htmlFor="camp-autonomy">AI autonomy for replies</label>
                  <select id="camp-autonomy" className={inputCls} value={autonomy} onChange={(e) => setAutonomy(e.target.value)}>
                    <option value="">Use global setting</option>
                    {AUTONOMY_MODES.map((m) => (
                      <option key={m.value} value={m.value}>{m.label}</option>
                    ))}
                  </select>
                </div>
              </div>
              <div className="mt-4 flex flex-wrap items-center gap-3">
                <button type="button" className={btnSecondary} disabled={audienceBusy || saving} onClick={() => void previewAudience()}>
                  {audienceBusy ? 'Checking…' : 'Preview audience'}
                </button>
                {audience && (
                  <p className="text-sm text-slate-600">
                    <span className="font-semibold text-slate-900">{fmt(audience.count)}</span> recipients
                    {audience.excluded
                      ? ` · excluded: ${fmt(audience.excluded.unsubscribed)} unsubscribed, ${fmt(audience.excluded.suppressed)} suppressed`
                      : ''}
                    {(audience.sample ?? []).length > 0 &&
                      ` · e.g. ${(audience.sample ?? []).slice(0, 3).map((c) => c.email).join(', ')}`}
                  </p>
                )}
              </div>
              <div className="mt-4 flex flex-wrap items-end gap-2 border-t border-slate-100 pt-4">
                <div className="min-w-[220px] flex-1">
                  <label className={labelCls} htmlFor="camp-test-email">Send a test email</label>
                  <input id="camp-test-email" type="email" className={inputCls} value={testEmail} onChange={(e) => setTestEmail(e.target.value)} placeholder="you@company.com" />
                </div>
                <button type="button" className={btnSecondary} disabled={!canWrite || testBusy || saving} onClick={() => void sendTest()}>
                  {testBusy ? 'Sending…' : 'Send test'}
                </button>
              </div>
            </div>

            <div className={`${cardCls} p-5`}>
              <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
                <h2 className="font-semibold text-slate-900">Sequence</h2>
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-xs text-slate-500">Insert variable:</span>
                  {['{{first_name}}', '{{company}}', '{{email}}'].map((v) => (
                    <button
                      key={v}
                      type="button"
                      className="rounded-md bg-slate-100 px-2 py-1 font-mono text-xs text-slate-700 hover:bg-indigo-100 hover:text-indigo-800"
                      onClick={() => insertVariable(v)}
                    >
                      {v}
                    </button>
                  ))}
                </div>
              </div>
              <p className="mb-4 text-sm text-slate-500">
                Step 1 sends at launch (or its delay). Later steps wait their delay after the previous step and
                only send when their condition holds.
              </p>

              <div className="space-y-4">
                {steps.map((s, i) => (
                  <div
                    key={i}
                    className={`rounded-xl border p-4 ${i === activeStep ? 'border-indigo-300 ring-2 ring-indigo-100' : 'border-slate-200'}`}
                    onClick={() => setActiveStep(i)}
                  >
                    <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                      <p className="font-semibold text-slate-800">
                        Step {i + 1}
                        <span className="ml-2 text-xs font-normal text-slate-500">
                          {i === 0 ? `after ${num(s.delay_hours)}h` : `+${num(s.delay_hours)}h · ${titleCase(s.condition)}`}
                        </span>
                      </p>
                      <div className="flex gap-1">
                        <button type="button" className={btnGhost} disabled={i === 0} onClick={(e) => { e.stopPropagation(); moveStep(i, -1); }} aria-label="Move step up">↑</button>
                        <button type="button" className={btnGhost} disabled={i === steps.length - 1} onClick={(e) => { e.stopPropagation(); moveStep(i, 1); }} aria-label="Move step down">↓</button>
                        <button
                          type="button"
                          className={`${btnGhost} text-red-600 hover:bg-red-50`}
                          disabled={steps.length <= 1}
                          onClick={(e) => {
                            e.stopPropagation();
                            setSteps((prev) => prev.filter((_, j) => j !== i));
                            setActiveStep(0);
                          }}
                        >
                          Remove
                        </button>
                      </div>
                    </div>
                    <div className="grid gap-3 sm:grid-cols-3">
                      <div>
                        <label className={labelCls}>Delay (hours)</label>
                        <input
                          type="number"
                          min={0}
                          className={inputCls}
                          value={s.delay_hours}
                          onChange={(e) => updateStep(i, { delay_hours: Number(e.target.value) || 0 })}
                        />
                      </div>
                      <div>
                        <label className={labelCls}>Condition</label>
                        <select className={inputCls} value={s.condition} onChange={(e) => updateStep(i, { condition: e.target.value })}>
                          {STEP_CONDITIONS.map((c) => (
                            <option key={c} value={c}>{titleCase(c)}</option>
                          ))}
                        </select>
                      </div>
                      <div className="sm:col-span-1">
                        <label className={labelCls}>Subject *</label>
                        <input
                          className={inputCls}
                          value={s.subject}
                          ref={(el) => { fieldRefs.current[`${i}-subject`] = el; }}
                          onFocus={() => { lastField.current = { step: i, field: 'subject' }; setActiveStep(i); }}
                          onChange={(e) => updateStep(i, { subject: e.target.value })}
                          placeholder="Hi {{first_name}}, …"
                        />
                      </div>
                    </div>
                    <div className="mt-3">
                      <label className={labelCls}>Body (HTML)</label>
                      <textarea
                        className={`${inputCls} font-mono text-[13px]`}
                        rows={6}
                        value={s.body_html}
                        ref={(el) => { fieldRefs.current[`${i}-body_html`] = el; }}
                        onFocus={() => { lastField.current = { step: i, field: 'body_html' }; setActiveStep(i); }}
                        onChange={(e) => updateStep(i, { body_html: e.target.value })}
                        placeholder={'<p>Hi {{first_name}},</p>\n<p>…</p>'}
                      />
                    </div>
                    <div className="mt-3">
                      <label className={labelCls}>Body (plain text fallback)</label>
                      <textarea
                        className={inputCls}
                        rows={4}
                        value={s.body_text}
                        ref={(el) => { fieldRefs.current[`${i}-body_text`] = el; }}
                        onFocus={() => { lastField.current = { step: i, field: 'body_text' }; setActiveStep(i); }}
                        onChange={(e) => updateStep(i, { body_text: e.target.value })}
                        placeholder="Plain-text version for clients that don't render HTML."
                      />
                    </div>
                  </div>
                ))}
              </div>
              <button
                type="button"
                className={`${btnSecondary} mt-4`}
                disabled={!canWrite}
                onClick={() => {
                  setSteps((prev) => [...prev, blankStep(72)]);
                  setActiveStep(steps.length);
                }}
              >
                + Add step
              </button>
            </div>
          </div>

          {/* Live preview */}
          <div className={`${cardCls} p-5 xl:col-span-2 xl:sticky xl:top-6`}>
            <h2 className="font-semibold text-slate-900">Preview — step {Math.min(activeStep, steps.length - 1) + 1}</h2>
            <p className="mt-0.5 text-xs text-slate-500">
              Personalized with sample values (Alex · Acme Inc). Unknown variables render empty.
            </p>
            <div className="mt-4 overflow-hidden rounded-xl border border-slate-200">
              <div className="border-b border-slate-100 bg-slate-50 px-4 py-3 text-sm">
                <p className="text-slate-500">
                  From: <span className="font-medium text-slate-800">{fromName || 'Your name'}</span>{' '}
                  &lt;{fromEmail || 'you@company.com'}&gt;
                </p>
                <p className="mt-1 font-semibold text-slate-900">{personalize(step.subject) || '(no subject yet)'}</p>
              </div>
              <div className="max-h-[480px] overflow-y-auto px-4 py-4 text-sm leading-relaxed text-slate-800">
                {previewHtml.trim() ? (
                  // Author's own template HTML, previewed locally before sending.
                  <div dangerouslySetInnerHTML={{ __html: previewHtml }} />
                ) : previewText.trim() ? (
                  <p className="whitespace-pre-wrap">{previewText}</p>
                ) : (
                  <p className="text-slate-400">Write a body for this step to see it here.</p>
                )}
              </div>
              <div className="border-t border-slate-100 px-4 py-2.5 text-xs text-slate-400">
                Every send includes a one-click unsubscribe link and List-Unsubscribe header.
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // ---- List view ----
  return (
    <div>
      <PageHeader
        title="Campaigns"
        subtitle="Sequences with conditional follow-ups. Replies and unsubscribes stop a contact's sequence."
        action={
          <button type="button" className={btnPrimary} disabled={!canWrite} title={canWrite ? undefined : 'Viewers cannot create campaigns'} onClick={() => void openNew()}>
            New campaign
          </button>
        }
      />
      {error && <ErrorBanner message={error} onRetry={() => void load()} />}
      <div className={`${cardCls} overflow-hidden`}>
        {loading ? (
          <SkeletonRows />
        ) : campaigns.length === 0 ? (
          <EmptyState
            title="No campaigns yet"
            message="Create your first sequence: pick an audience, write step 1, add conditional follow-ups, preview, test, launch."
            action={
              canWrite ? (
                <button type="button" className={btnPrimary} onClick={() => void openNew()}>
                  Create campaign
                </button>
              ) : undefined
            }
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y divide-slate-100 text-sm">
              <thead className="bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="px-5 py-3 font-semibold">Campaign</th>
                  <th className="px-5 py-3 font-semibold">Status</th>
                  <th className="px-5 py-3 font-semibold">Recipients</th>
                  <th className="px-5 py-3 font-semibold">Sent</th>
                  <th className="px-5 py-3 font-semibold">Delivered</th>
                  <th className="px-5 py-3 font-semibold">Replies</th>
                  <th className="px-5 py-3 font-semibold">Opens / Clicks</th>
                  <th className="px-5 py-3 text-right font-semibold">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {campaigns.map((c) => {
                  const st = c.stats ?? {};
                  const statusKey = (c.status ?? 'draft').toLowerCase();
                  return (
                    <tr key={String(c.id)} className="hover:bg-slate-50">
                      <td className="px-5 py-3">
                        <button type="button" className="font-medium text-indigo-700 hover:text-indigo-500" onClick={() => void openEdit(c)}>
                          {c.name}
                        </button>
                        <p className="text-xs text-slate-500">
                          {c.from_email || '—'}
                          {c.scheduled_at ? ` · scheduled ${fmtDate(c.scheduled_at)}` : ''}
                          {(c.steps ?? []).length ? ` · ${(c.steps ?? []).length} step${(c.steps ?? []).length === 1 ? '' : 's'}` : ''}
                        </p>
                      </td>
                      <td className="px-5 py-3"><Badge value={c.status} /></td>
                      <td className="px-5 py-3 text-slate-600">{fmt(st.recipients)}</td>
                      <td className="px-5 py-3 text-slate-600">{fmt(st.sent)}</td>
                      <td className="px-5 py-3 text-slate-600">{fmt(st.delivered)}</td>
                      <td className="px-5 py-3 text-slate-600">{fmt(st.replies)}</td>
                      <td className="px-5 py-3 text-slate-600">{fmt(st.opens)} / {fmt(st.clicks)}</td>
                      <td className="px-5 py-3">
                        <div className="flex flex-wrap justify-end gap-1">
                          <button type="button" className={btnGhost} onClick={() => void openEdit(c)}>
                            {canWrite ? 'Edit' : 'View'}
                          </button>
                          {(statusKey === 'draft' || statusKey === 'scheduled') && (
                            <button type="button" className={`${btnGhost} text-indigo-700`} disabled={!canWrite || actionBusy === `${c.id}-launch`} onClick={() => void runAction(c.id, 'launch', c.name)}>
                              Launch
                            </button>
                          )}
                          {statusKey === 'sending' && (
                            <>
                              <button type="button" className={btnGhost} disabled={!canWrite} onClick={() => void runAction(c.id, 'pause', c.name)}>Pause</button>
                              <button type="button" className={`${btnGhost} text-red-600 hover:bg-red-50`} disabled={!canWrite} onClick={() => void runAction(c.id, 'stop', c.name)}>Stop</button>
                            </>
                          )}
                          {statusKey === 'paused' && (
                            <>
                              <button type="button" className={`${btnGhost} text-indigo-700`} disabled={!canWrite} onClick={() => void runAction(c.id, 'resume', c.name)}>Resume</button>
                              <button type="button" className={`${btnGhost} text-red-600 hover:bg-red-50`} disabled={!canWrite} onClick={() => void runAction(c.id, 'stop', c.name)}>Stop</button>
                            </>
                          )}
                          <button type="button" className={`${btnGhost} text-red-600 hover:bg-red-50`} disabled={!canWrite} onClick={() => void runAction(c.id, 'delete', c.name)}>
                            Delete
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

// ===========================================================================
// Email Inbox
// ===========================================================================

function InboxPage({ canWrite }: { canWrite: boolean }) {
  const toast = useToast();
  const confirm = useConfirm();
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [intentFilter, setIntentFilter] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<number | string | null>(null);
  const [detail, setDetail] = useState<ConversationDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [reply, setReply] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [editingMsg, setEditingMsg] = useState<number | string | null>(null);
  const [editedText, setEditedText] = useState('');

  const loadList = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const res = await api.listConversations({
          search: search || undefined,
          status: statusFilter || undefined,
          intent: intentFilter || undefined,
          page: 1,
          page_size: 50,
        });
        setConversations(res?.items ?? []);
        setTotal(num(res?.total));
        setError(null);
      } catch (err) {
        if (!silent) setError(errorMessage(err));
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [search, statusFilter, intentFilter],
  );

  const loadDetail = useCallback(async (id: number | string) => {
    setDetailLoading(true);
    try {
      setDetail(await api.getConversation(id));
    } catch (err) {
      toast('error', errorMessage(err));
    } finally {
      setDetailLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    const t = window.setTimeout(() => void loadList(), search ? 300 : 0);
    return () => window.clearTimeout(t);
  }, [loadList, search]);

  useEffect(() => {
    const t = window.setInterval(() => void loadList(true), 15000);
    return () => window.clearInterval(t);
  }, [loadList]);

  const select = (id: number | string) => {
    setSelectedId(id);
    setReply('');
    setEditingMsg(null);
    void loadDetail(id);
  };

  const refreshBoth = async () => {
    await loadList(true);
    if (selectedId != null) await loadDetail(selectedId);
  };

  const doAction = async (key: string, fn: () => Promise<unknown>, success: string) => {
    setBusy(key);
    try {
      await fn();
      toast('success', success);
      await refreshBoth();
    } catch (err) {
      toast('error', errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const sendReply = async () => {
    if (selectedId == null || !reply.trim()) return;
    await doAction('reply', () => api.replyConversation(selectedId, reply.trim()), 'Reply sent.');
    setReply('');
  };

  const closeThread = async () => {
    if (selectedId == null) return;
    const ok = await confirm({
      title: 'Close conversation',
      message: 'Close this conversation? The AI will stop handling it. You can still read the thread.',
      confirmLabel: 'Close conversation',
    });
    if (!ok) return;
    await doAction('close', () => api.closeConversation(selectedId), 'Conversation closed.');
  };

  const messages = detail?.messages ?? [];
  const decisions = detail?.decisions ?? [];

  return (
    <div>
      <PageHeader
        title="Email Inbox"
        subtitle={`${fmt(total)} conversations. AI drafts waiting on you are highlighted — approve, edit, or reject.`}
        action={
          <span className="inline-flex items-center gap-2 text-sm text-slate-500">
            <span className="live-dot h-2 w-2 rounded-full bg-emerald-500" />
            Live · refreshes every 15s
          </span>
        }
      />
      {error && <ErrorBanner message={error} onRetry={() => void loadList()} />}

      <div className="grid items-start gap-6 lg:grid-cols-[380px_minmax(0,1fr)]">
        {/* Conversation list */}
        <div className={`${cardCls} overflow-hidden ${selectedId != null ? 'hidden lg:block' : ''}`}>
          <div className="space-y-2 border-b border-slate-100 p-4">
            <input
              className={inputCls}
              placeholder="Search conversations…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <div className="grid grid-cols-2 gap-2">
              <select className={inputCls} value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
                <option value="">All statuses</option>
                {CONVERSATION_STATUSES.map((s) => (
                  <option key={s} value={s}>{titleCase(s)}</option>
                ))}
              </select>
              <select className={inputCls} value={intentFilter} onChange={(e) => setIntentFilter(e.target.value)}>
                <option value="">All intents</option>
                {INTENTS.map((s) => (
                  <option key={s} value={s}>{titleCase(s)}</option>
                ))}
              </select>
            </div>
          </div>
          {loading ? (
            <SkeletonRows />
          ) : conversations.length === 0 ? (
            <EmptyState
              title="No conversations"
              message="Replies to your campaigns and inbound mail will appear here, threaded by contact."
            />
          ) : (
            <ul className="max-h-[70vh] divide-y divide-slate-100 overflow-y-auto">
              {conversations.map((c) => (
                <li key={String(c.id)}>
                  <button
                    type="button"
                    onClick={() => select(c.id)}
                    className={`block w-full px-4 py-3 text-left transition hover:bg-slate-50 ${
                      String(selectedId) === String(c.id) ? 'bg-indigo-50/70' : ''
                    }`}
                  >
                    <div className="flex items-baseline justify-between gap-2">
                      <p className="truncate font-medium text-slate-900">
                        {c.contact?.name || c.contact?.email || 'Unknown contact'}
                      </p>
                      <span className="shrink-0 text-xs text-slate-400">{timeAgo(c.last_message_at)}</span>
                    </div>
                    <p className="truncate text-sm text-slate-600">{c.subject || '(no subject)'}</p>
                    {c.preview && <p className="mt-0.5 truncate text-xs text-slate-400">{c.preview}</p>}
                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
                      <Badge value={c.status} />
                      {c.intent && <Badge value={c.intent} />}
                      <span className="text-xs text-slate-400">{fmt(c.message_count)} messages</span>
                      {c.contact?.company && <span className="text-xs text-slate-400">· {c.contact.company}</span>}
                    </div>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        {/* Thread view */}
        <div className={`${cardCls} ${selectedId == null ? 'hidden lg:block' : ''}`}>
          {selectedId == null ? (
            <EmptyState title="Select a conversation" message="Pick a thread on the left to read it, review AI drafts, and reply." />
          ) : detailLoading && !detail ? (
            <SkeletonRows rows={6} />
          ) : !detail ? (
            <EmptyState title="Conversation unavailable" message="It may have been removed. Refresh the list." />
          ) : (
            <div>
              <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-100 px-5 py-4">
                <div className="min-w-0">
                  <button type="button" className={`${btnGhost} mb-1 lg:hidden`} onClick={() => { setSelectedId(null); setDetail(null); }}>
                    ← Back to list
                  </button>
                  <h2 className="truncate font-semibold text-slate-900">{detail.subject || '(no subject)'}</h2>
                  <p className="text-sm text-slate-500">
                    {detail.contact?.name ? `${detail.contact.name} · ` : ''}
                    {detail.contact?.email ?? ''}
                    {detail.contact?.company ? ` · ${detail.contact.company}` : ''}
                  </p>
                  <div className="mt-2 flex gap-1.5">
                    <Badge value={detail.status} />
                    {detail.intent && <Badge value={detail.intent} />}
                  </div>
                </div>
                <div className="flex gap-2">
                  <button
                    type="button"
                    className={btnSecondary}
                    disabled={!canWrite || busy === 'takeover'}
                    title="Stop the AI handling this thread; you take over manually"
                    onClick={() => void doAction('takeover', () => api.takeoverConversation(selectedId), 'You have taken over this conversation. The AI will not reply here.')}
                  >
                    {busy === 'takeover' ? 'Taking over…' : 'Take over'}
                  </button>
                  <button
                    type="button"
                    className={btnSecondary}
                    disabled={!canWrite || busy === 'close' || detail.status === 'closed'}
                    onClick={() => void closeThread()}
                  >
                    Close
                  </button>
                </div>
              </div>

              <div className="max-h-[55vh] space-y-4 overflow-y-auto px-5 py-5">
                {messages.length === 0 && <p className="text-center text-sm text-slate-400">No messages in this thread yet.</p>}
                {messages.map((m) => {
                  const inbound = (m.direction ?? '').toLowerCase() === 'inbound';
                  const pending = (m.status ?? '').toLowerCase() === 'pending_approval';
                  const draft = (m.status ?? '').toLowerCase() === 'draft';
                  const body = (m.body_text ?? '').trim() || stripHtml(m.body_html);
                  return (
                    <div key={String(m.id)} className={`flex ${inbound ? 'justify-start' : 'justify-end'}`}>
                      <div
                        className={`w-full max-w-[85%] rounded-2xl px-4 py-3 text-sm leading-relaxed sm:max-w-[75%] ${
                          pending || draft
                            ? 'border-2 border-amber-300 bg-amber-50 text-slate-800'
                            : inbound
                              ? 'bg-slate-100 text-slate-800'
                              : 'bg-indigo-600 text-white'
                        }`}
                      >
                        <div className={`mb-1.5 flex flex-wrap items-center gap-2 text-xs ${inbound || pending || draft ? 'text-slate-500' : 'text-indigo-200'}`}>
                          <span className="font-medium">{inbound ? m.from_email || 'Contact' : m.from_email || 'You / AI'}</span>
                          <span title={fmtDate(m.created_at)}>{timeAgo(m.created_at)}</span>
                          {m.status && <Badge value={m.status} />}
                          {m.intent && <Badge value={m.intent} />}
                          {(pending || draft) && (
                            <span className="font-semibold text-amber-700">AI draft — not sent</span>
                          )}
                        </div>
                        {editingMsg != null && String(editingMsg) === String(m.id) ? (
                          <div>
                            <textarea className={inputCls} rows={6} value={editedText} onChange={(e) => setEditedText(e.target.value)} />
                            <div className="mt-2 flex flex-wrap gap-2">
                              <button
                                type="button"
                                className={btnPrimary}
                                disabled={!canWrite || busy === `approve-${m.id}` || !editedText.trim()}
                                onClick={() =>
                                  void doAction(
                                    `approve-${m.id}`,
                                    async () => {
                                      await api.approveMessage(m.id, editedText.trim());
                                      setEditingMsg(null);
                                    },
                                    'Edited reply approved and sent.',
                                  )
                                }
                              >
                                Send edited reply
                              </button>
                              <button type="button" className={btnSecondary} onClick={() => setEditingMsg(null)}>Cancel edit</button>
                            </div>
                          </div>
                        ) : (
                          <>
                            <p className="whitespace-pre-wrap">{body || '(empty message)'}</p>
                            {(pending || draft) && (
                              <div className="mt-3 flex flex-wrap gap-2">
                                <button
                                  type="button"
                                  className={btnPrimary}
                                  disabled={!canWrite || busy === `approve-${m.id}`}
                                  onClick={() => void doAction(`approve-${m.id}`, () => api.approveMessage(m.id), 'AI reply approved and sent.')}
                                >
                                  {busy === `approve-${m.id}` ? 'Sending…' : 'Approve & send'}
                                </button>
                                <button
                                  type="button"
                                  className={btnSecondary}
                                  disabled={!canWrite}
                                  onClick={() => {
                                    setEditingMsg(m.id);
                                    setEditedText(body);
                                  }}
                                >
                                  Edit + approve
                                </button>
                                <button
                                  type="button"
                                  className={`${btnSecondary} text-red-600`}
                                  disabled={!canWrite || busy === `reject-${m.id}`}
                                  onClick={() => void doAction(`reject-${m.id}`, () => api.rejectMessage(m.id), 'AI draft rejected.')}
                                >
                                  Reject
                                </button>
                              </div>
                            )}
                            {inbound && canWrite && (
                              <div className="mt-2">
                                <button
                                  type="button"
                                  className="text-xs font-medium text-indigo-600 hover:text-indigo-500"
                                  disabled={busy === `run-${m.id}`}
                                  onClick={() => void doAction(`run-${m.id}`, () => api.runAgent(m.id), 'AI agent run queued for this message.')}
                                >
                                  {busy === `run-${m.id}` ? 'Queuing…' : 'Run AI agent on this message'}
                                </button>
                              </div>
                            )}
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}

                {decisions.length > 0 && (
                  <div className="rounded-xl border border-indigo-100 bg-indigo-50/60 p-4">
                    <h3 className="mb-3 text-sm font-semibold text-indigo-900">AI decisions on this thread</h3>
                    <ul className="space-y-3">
                      {decisions.map((d) => (
                        <li key={String(d.id)} className="rounded-lg bg-white p-3 text-sm shadow-sm">
                          <div className="flex flex-wrap items-center gap-2">
                            {d.intent && <Badge value={d.intent} />}
                            {d.action && <Badge value={d.action} />}
                            <span className="text-xs text-slate-500">
                              confidence {d.confidence != null ? pct(d.confidence) : '—'}
                              {d.model ? ` · ${d.model}` : ''} · {timeAgo(d.created_at)}
                            </span>
                            {d.human_feedback && <Badge value={d.human_feedback} />}
                          </div>
                          {d.rationale && <p className="mt-1.5 text-slate-600">{d.rationale}</p>}
                          {d.draft_reply && (
                            <p className="mt-1.5 whitespace-pre-wrap rounded bg-slate-50 px-3 py-2 text-slate-700">{d.draft_reply}</p>
                          )}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>

              <div className="border-t border-slate-100 px-5 py-4">
                <label className={labelCls} htmlFor="inbox-reply">Reply manually</label>
                <textarea
                  id="inbox-reply"
                  className={inputCls}
                  rows={4}
                  value={reply}
                  disabled={!canWrite}
                  onChange={(e) => setReply(e.target.value)}
                  placeholder={canWrite ? 'Write a reply… it sends immediately from your sender identity.' : 'Viewer access: replies are disabled.'}
                />
                <div className="mt-2 flex justify-end">
                  <button type="button" className={btnPrimary} disabled={!canWrite || !reply.trim() || busy === 'reply'} onClick={() => void sendReply()}>
                    {busy === 'reply' ? 'Sending…' : 'Send reply'}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ===========================================================================
// AI Agent
// ===========================================================================

const INTENT_COLORS: Record<string, string> = {
  interested: '#10b981',
  question: '#0ea5e9',
  objection: '#f59e0b',
  unsubscribe: '#ef4444',
  negative: '#dc2626',
  other: '#94a3b8',
};

function AgentPage({ canWrite, isAdmin }: { canWrite: boolean; isAdmin: boolean }) {
  const toast = useToast();
  const [settings, setSettings] = useState<AgentSettings | null>(null);
  const [mode, setMode] = useState('approval');
  const [threshold, setThreshold] = useState(0.7);
  const [activity, setActivity] = useState<ActivityItem[]>([]);
  const [decisions, setDecisions] = useState<Decision[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async (silent = false) => {
    try {
      const [s, a, d] = await Promise.all([
        api.agentSettings(),
        api.agentActivity(50),
        api.agentDecisions(50),
      ]);
      setSettings(s ?? {});
      if (!silent) {
        setMode(s?.autonomy_mode ?? 'approval');
        setThreshold(typeof s?.confidence_threshold === 'number' ? s.confidence_threshold : 0.7);
      }
      setActivity(a ?? []);
      setDecisions(d ?? []);
      setError(null);
    } catch (err) {
      if (!silent) setError(errorMessage(err));
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(true), 10000);
    return () => window.clearInterval(t);
  }, [load]);

  const save = async () => {
    setSaving(true);
    try {
      const updated = await api.updateAgentSettings({
        autonomy_mode: mode,
        confidence_threshold: threshold,
      });
      setSettings(updated ?? { ...settings, autonomy_mode: mode, confidence_threshold: threshold });
      toast('success', 'Agent settings saved.');
    } catch (err) {
      toast('error', errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const intentCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const d of decisions) {
      const key = (d.intent ?? 'other').toLowerCase();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]);
  }, [decisions]);
  const maxIntent = Math.max(1, ...intentCounts.map(([, v]) => v));

  return (
    <div>
      <PageHeader
        title="AI Agent"
        subtitle="How autonomously the agent replies, and what it has decided. Safety validation and suppression always apply, in every mode."
        action={
          <span className="inline-flex items-center gap-2 text-sm text-slate-500">
            <span className="live-dot h-2 w-2 rounded-full bg-emerald-500" />
            Live · refreshes every 10s
          </span>
        }
      />
      {error && <ErrorBanner message={error} onRetry={() => void load()} />}

      {settings && settings.ai_configured === false && (
        <div className="mb-6 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
          <span className="font-semibold">Degraded mode:</span> no AI provider key is configured
          {settings.ai_provider ? ` for ${titleCase(settings.ai_provider)}` : ''}. The agent falls back to a
          deterministic rule classifier with template replies, and everything is escalated for your approval —
          nothing is auto-sent. Add an OpenAI or Gemini key in your server environment to enable full AI replies.
        </div>
      )}

      <div className="grid items-start gap-6 xl:grid-cols-5">
        <div className={`${cardCls} p-5 xl:col-span-2`}>
          <h2 className="font-semibold text-slate-900">Autonomy</h2>
          <p className="mt-1 text-sm text-slate-500">
            Provider: <span className="font-medium text-slate-700">{titleCase(settings?.ai_provider)}</span>
            {settings?.model ? ` · model ${settings.model}` : ''}
            {' · '}
            {settings?.ai_configured ? (
              <span className="font-medium text-emerald-600">configured</span>
            ) : (
              <span className="font-medium text-amber-600">not configured</span>
            )}
          </p>

          <div className="mt-4 space-y-2" role="radiogroup" aria-label="Autonomy mode">
            {AUTONOMY_MODES.map((m) => (
              <label
                key={m.value}
                className={`block cursor-pointer rounded-xl border p-4 transition ${
                  mode === m.value ? 'border-indigo-400 bg-indigo-50/60 ring-2 ring-indigo-100' : 'border-slate-200 hover:border-slate-300'
                } ${!isAdmin ? 'cursor-not-allowed opacity-70' : ''}`}
              >
                <span className="flex items-center gap-2">
                  <input
                    type="radio"
                    name="autonomy"
                    value={m.value}
                    checked={mode === m.value}
                    disabled={!isAdmin}
                    onChange={() => setMode(m.value)}
                    className="h-4 w-4 accent-indigo-600"
                  />
                  <span className="font-semibold text-slate-900">{m.label}</span>
                  {settings?.autonomy_mode === m.value && (
                    <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-medium text-emerald-800">active</span>
                  )}
                </span>
                <span className="mt-1 block pl-6 text-sm leading-relaxed text-slate-500">{m.blurb}</span>
              </label>
            ))}
          </div>

          <div className="mt-5">
            <label className={labelCls} htmlFor="agent-threshold">
              Confidence threshold — {pct(threshold)}
            </label>
            <input
              id="agent-threshold"
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={threshold}
              disabled={!isAdmin}
              onChange={(e) => setThreshold(Number(e.target.value))}
              className="w-full accent-indigo-600"
            />
            <div className="flex items-center gap-2">
              <input
                type="number"
                min={0}
                max={100}
                step={1}
                value={Math.round(threshold * 100)}
                disabled={!isAdmin}
                onChange={(e) => {
                  const v = Math.min(100, Math.max(0, Number(e.target.value) || 0));
                  setThreshold(v / 100);
                }}
                className={`${inputCls} w-24`}
                aria-label="Confidence threshold percent"
              />
              <span className="text-sm text-slate-500">% — below this, threads escalate to you instead of auto-sending.</span>
            </div>
          </div>

          {!isAdmin && (
            <p className="mt-4 rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-500">
              Only admins can change autonomy settings{canWrite ? '' : ' (you have viewer access)'}. Current mode:{' '}
              <span className="font-medium text-slate-700">{titleCase(settings?.autonomy_mode)}</span>.
            </p>
          )}
          <button type="button" className={`${btnPrimary} mt-5`} disabled={!isAdmin || saving} onClick={() => void save()}>
            {saving ? 'Saving…' : 'Save agent settings'}
          </button>
        </div>

        <div className="space-y-6 xl:col-span-3">
          <div className={`${cardCls} p-5`}>
            <h2 className="mb-3 font-semibold text-slate-900">Intent distribution</h2>
            {intentCounts.length === 0 ? (
              <p className="py-4 text-center text-sm text-slate-400">
                No decisions yet — this fills in as replies arrive and the agent classifies them.
              </p>
            ) : (
              <div className="space-y-2.5">
                {intentCounts.map(([intent, count]) => (
                  <HBar key={intent} label={titleCase(intent)} value={count} max={maxIntent} color={INTENT_COLORS[intent] ?? '#6366f1'} />
                ))}
              </div>
            )}
            <p className="mt-3 text-xs text-slate-400">Based on the {decisions.length} most recent decisions.</p>
          </div>

          <div className={`${cardCls} overflow-hidden`}>
            <div className="border-b border-slate-100 px-5 py-4">
              <h2 className="font-semibold text-slate-900">Recent decisions</h2>
            </div>
            {loading ? (
              <SkeletonRows />
            ) : decisions.length === 0 ? (
              <EmptyState title="No decisions yet" message="When a contact replies, the agent classifies intent, retrieves knowledge, drafts a reply, and logs the decision here." />
            ) : (
              <div className="max-h-[420px] overflow-auto">
                <table className="min-w-full divide-y divide-slate-100 text-sm">
                  <thead className="bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
                    <tr>
                      <th className="px-5 py-3 font-semibold">Contact</th>
                      <th className="px-5 py-3 font-semibold">Intent</th>
                      <th className="px-5 py-3 font-semibold">Confidence</th>
                      <th className="px-5 py-3 font-semibold">Action</th>
                      <th className="px-5 py-3 font-semibold">When</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {decisions.map((d) => (
                      <tr key={String(d.id)} className="hover:bg-slate-50" title={d.rationale ?? undefined}>
                        <td className="max-w-[200px] truncate px-5 py-2.5 text-slate-700">{d.contact_email || '—'}</td>
                        <td className="px-5 py-2.5">{d.intent ? <Badge value={d.intent} /> : '—'}</td>
                        <td className="px-5 py-2.5 text-slate-600">{d.confidence != null ? pct(d.confidence) : '—'}</td>
                        <td className="px-5 py-2.5">{d.action ? <Badge value={d.action} /> : '—'}</td>
                        <td className="whitespace-nowrap px-5 py-2.5 text-slate-500" title={fmtDate(d.created_at)}>{timeAgo(d.created_at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className={cardCls}>
            <div className="flex items-center gap-2 border-b border-slate-100 px-5 py-4">
              <h2 className="font-semibold text-slate-900">Activity feed</h2>
              <span className="live-dot h-2 w-2 rounded-full bg-emerald-500" />
            </div>
            <div className="max-h-[360px] overflow-y-auto">
              <ActivityFeed items={activity} />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

// ===========================================================================
// Knowledge Base
// ===========================================================================

function KnowledgePage({ canWrite }: { canWrite: boolean }) {
  const toast = useToast();
  const confirm = useConfirm();
  const [docs, setDocs] = useState<KnowledgeDoc[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [faqTitle, setFaqTitle] = useState('');
  const [faqContent, setFaqContent] = useState('');
  const [faqBusy, setFaqBusy] = useState(false);
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [results, setResults] = useState<KnowledgeHit[] | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setDocs(await api.listKnowledge());
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const onUpload = async (file: File | undefined) => {
    if (!file) return;
    setUploading(true);
    try {
      const doc = await api.uploadKnowledge(file);
      toast(
        'success',
        `“${doc?.title || file.name}” indexed${doc?.chunk_count != null ? ` into ${fmt(doc.chunk_count)} chunks` : ''}.`,
      );
      await load();
    } catch (err) {
      toast('error', errorMessage(err));
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const addFaq = async (e: React.FormEvent) => {
    e.preventDefault();
    setFaqBusy(true);
    try {
      await api.addFaq(faqTitle.trim(), faqContent.trim());
      toast('success', 'FAQ added to the knowledge base.');
      setFaqTitle('');
      setFaqContent('');
      await load();
    } catch (err) {
      toast('error', errorMessage(err));
    } finally {
      setFaqBusy(false);
    }
  };

  const remove = async (doc: KnowledgeDoc) => {
    const ok = await confirm({
      title: 'Delete document',
      message: `Delete “${doc.title || doc.filename || 'this document'}” and its ${fmt(doc.chunk_count)} indexed chunks? The AI will no longer ground replies in it.`,
      confirmLabel: 'Delete',
      danger: true,
    });
    if (!ok) return;
    try {
      await api.deleteKnowledge(doc.id);
      toast('success', 'Document deleted.');
      await load();
    } catch (err) {
      toast('error', errorMessage(err));
    }
  };

  const search = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!query.trim()) return;
    setSearching(true);
    try {
      const res = await api.searchKnowledge(query.trim(), 5);
      setResults(res?.results ?? []);
    } catch (err) {
      toast('error', errorMessage(err));
      setResults([]);
    } finally {
      setSearching(false);
    }
  };

  return (
    <div>
      <PageHeader
        title="Knowledge Base"
        subtitle="Documents the AI grounds its replies in. If retrieval finds nothing relevant, the agent escalates instead of inventing facts."
        action={
          <>
            <input
              ref={fileRef}
              type="file"
              accept=".pdf,.docx,.txt,.md"
              className="hidden"
              onChange={(e) => void onUpload(e.target.files?.[0])}
            />
            <button
              type="button"
              className={btnPrimary}
              disabled={!canWrite || uploading}
              title={canWrite ? 'Upload PDF, DOCX, TXT or Markdown' : 'Viewers cannot upload documents'}
              onClick={() => fileRef.current?.click()}
            >
              {uploading ? <Spinner className="h-4 w-4 text-white" /> : null}
              {uploading ? 'Uploading & indexing…' : 'Upload document'}
            </button>
          </>
        }
      />
      {error && <ErrorBanner message={error} onRetry={() => void load()} />}

      <div className="grid items-start gap-6 xl:grid-cols-5">
        <div className={`${cardCls} overflow-hidden xl:col-span-3`}>
          <div className="border-b border-slate-100 px-5 py-4">
            <h2 className="font-semibold text-slate-900">Documents</h2>
          </div>
          {loading ? (
            <SkeletonRows />
          ) : docs.length === 0 ? (
            <EmptyState
              title="No documents yet"
              message="Upload product docs, pricing sheets, or FAQs (PDF, DOCX, TXT, MD) so the AI can answer from your facts."
              action={
                canWrite ? (
                  <button type="button" className={btnPrimary} onClick={() => fileRef.current?.click()}>
                    Upload your first document
                  </button>
                ) : undefined
              }
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="min-w-full divide-y divide-slate-100 text-sm">
                <thead className="bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
                  <tr>
                    <th className="px-5 py-3 font-semibold">Document</th>
                    <th className="px-5 py-3 font-semibold">Type</th>
                    <th className="px-5 py-3 font-semibold">Chunks</th>
                    <th className="px-5 py-3 font-semibold">Added</th>
                    <th className="px-5 py-3 text-right font-semibold">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {docs.map((d) => (
                    <tr key={String(d.id)} className="hover:bg-slate-50">
                      <td className="px-5 py-3">
                        <p className="font-medium text-slate-900">{d.title || d.filename || 'Untitled'}</p>
                        {d.filename && d.title && <p className="text-xs text-slate-500">{d.filename}</p>}
                      </td>
                      <td className="px-5 py-3"><Badge value={d.source_type} /></td>
                      <td className="px-5 py-3 text-slate-600">{fmt(d.chunk_count)}</td>
                      <td className="whitespace-nowrap px-5 py-3 text-slate-500">{fmtDate(d.created_at)}</td>
                      <td className="px-5 py-3 text-right">
                        <button type="button" className={`${btnGhost} text-red-600 hover:bg-red-50`} disabled={!canWrite} onClick={() => void remove(d)}>
                          Delete
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="space-y-6 xl:col-span-2">
          <form onSubmit={addFaq} className={`${cardCls} p-5`}>
            <h2 className="font-semibold text-slate-900">Add FAQ entry</h2>
            <p className="mt-1 text-sm text-slate-500">Quick answers the AI can quote — pricing, onboarding, integrations.</p>
            <div className="mt-4 space-y-3">
              <div>
                <label className={labelCls} htmlFor="faq-title">Title / question</label>
                <input id="faq-title" required className={inputCls} value={faqTitle} onChange={(e) => setFaqTitle(e.target.value)} placeholder="e.g. How does pricing work?" />
              </div>
              <div>
                <label className={labelCls} htmlFor="faq-content">Answer</label>
                <textarea id="faq-content" required rows={5} className={inputCls} value={faqContent} onChange={(e) => setFaqContent(e.target.value)} placeholder="Write the factual answer the AI may use." />
              </div>
              <button type="submit" className={btnPrimary} disabled={!canWrite || faqBusy}>
                {faqBusy ? 'Adding…' : 'Add FAQ'}
              </button>
            </div>
          </form>

          <div className={`${cardCls} p-5`}>
            <h2 className="font-semibold text-slate-900">Test retrieval</h2>
            <p className="mt-1 text-sm text-slate-500">Ask what a contact might ask; see the chunks the AI would ground on.</p>
            <form onSubmit={search} className="mt-4 flex gap-2">
              <input
                className={inputCls}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="e.g. Do you integrate with our CRM?"
                aria-label="Search the knowledge base"
              />
              <button type="submit" className={`${btnPrimary} shrink-0`} disabled={searching || !query.trim()}>
                {searching ? 'Searching…' : 'Search'}
              </button>
            </form>
            {results !== null && (
              <div className="mt-4 space-y-3">
                {results.length === 0 ? (
                  <p className="rounded-lg bg-amber-50 px-3 py-2.5 text-sm text-amber-800">
                    No relevant chunks found. On a real reply like this, the agent would escalate to you rather than invent an answer.
                  </p>
                ) : (
                  results.map((r, i) => (
                    <div key={String(r.chunk_id ?? i)} className="rounded-xl border border-slate-200 p-3.5">
                      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                        <span className="font-semibold text-slate-700">{r.doc_title || 'Document'}</span>
                        <span className="rounded-full bg-indigo-100 px-2 py-0.5 font-medium text-indigo-800">
                          score {typeof r.score === 'number' ? r.score.toFixed(3) : '—'}
                        </span>
                      </div>
                      <p className="whitespace-pre-wrap text-sm leading-relaxed text-slate-600">{r.text}</p>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

// ===========================================================================
// Analytics
// ===========================================================================

function AnalyticsPage() {
  const [days, setDays] = useState(30);
  const [data, setData] = useState<AnalyticsData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setData(await api.analytics(days));
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [days]);

  useEffect(() => {
    void load();
  }, [load]);

  const totals = data?.totals ?? {};
  const rates = data?.rates ?? {};
  const ai = data?.ai ?? {};
  const campaigns = data?.campaigns ?? [];

  return (
    <div>
      <PageHeader
        title="Analytics"
        subtitle="Delivery, engagement, and AI performance over the selected window."
        action={
          <div className="inline-flex overflow-hidden rounded-lg border border-slate-300 bg-white shadow-sm" role="group" aria-label="Date range">
            {[7, 30, 90].map((d) => (
              <button
                key={d}
                type="button"
                onClick={() => setDays(d)}
                className={`px-4 py-2 text-sm font-medium transition ${days === d ? 'bg-indigo-600 text-white' : 'text-slate-600 hover:bg-slate-50'}`}
              >
                {d} days
              </button>
            ))}
          </div>
        }
      />
      {error && <ErrorBanner message={error} onRetry={() => void load()} />}
      {loading && !data ? (
        <div className={`${cardCls}`}>
          <SkeletonRows rows={8} />
        </div>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-6">
            <StatCard label="Sent" value={fmt(totals.sent)} sub={`delivery ${pct(rates.delivery_rate)}`} />
            <StatCard label="Delivered" value={fmt(totals.delivered)} accent="text-emerald-600" />
            <StatCard label="Bounced" value={fmt(totals.bounced)} accent="text-orange-600" sub={`bounce ${pct(rates.bounce_rate)}`} />
            <StatCard label="Failed" value={fmt(totals.failed)} accent="text-red-600" />
            <StatCard label="Replies" value={fmt(totals.replies)} sub={`reply ${pct(rates.reply_rate)}`} />
            <StatCard label="Positive replies" value={fmt(totals.positive_replies)} accent="text-emerald-600" />
            <StatCard label="Conversions" value={fmt(totals.conversions)} accent="text-indigo-600" sub={`conversion ${pct(rates.conversion_rate)}`} />
            <StatCard label="Unsubscribes" value={fmt(totals.unsubscribes)} accent="text-red-600" sub={`unsubscribe ${pct(rates.unsubscribe_rate)}`} />
            <StatCard label="Complaints" value={fmt(totals.complaints)} accent="text-red-600" sub={`complaint ${pct(rates.complaint_rate)}`} />
            <StatCard label="Opens" value={fmt(totals.opens)} />
            <StatCard label="Clicks" value={fmt(totals.clicks)} />
            <StatCard label="AI decisions" value={fmt(ai.decisions)} accent="text-indigo-600" />
          </div>

          <div className={`${cardCls} mt-6 p-5`}>
            <h2 className="mb-3 font-semibold text-slate-900">Volume — last {days} days</h2>
            <SeriesChart data={data?.series ?? []} keys={['sent', 'delivered', 'replies', 'bounced']} />
          </div>

          <div className="mt-6 grid items-start gap-6 xl:grid-cols-3">
            <div className={`${cardCls} overflow-hidden xl:col-span-2`}>
              <div className="border-b border-slate-100 px-5 py-4">
                <h2 className="font-semibold text-slate-900">Per-campaign performance</h2>
              </div>
              {campaigns.length === 0 ? (
                <EmptyState title="No campaign data yet" message="Launch a campaign and its delivery and reply numbers will land here." />
              ) : (
                <div className="overflow-x-auto">
                  <table className="min-w-full divide-y divide-slate-100 text-sm">
                    <thead className="bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
                      <tr>
                        <th className="px-5 py-3 font-semibold">Campaign</th>
                        <th className="px-5 py-3 font-semibold">Status</th>
                        <th className="px-5 py-3 font-semibold">Sent</th>
                        <th className="px-5 py-3 font-semibold">Delivered</th>
                        <th className="px-5 py-3 font-semibold">Bounced</th>
                        <th className="px-5 py-3 font-semibold">Replies</th>
                        <th className="px-5 py-3 font-semibold">Reply rate</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {campaigns.map((c) => (
                        <tr key={String(c.id)} className="hover:bg-slate-50">
                          <td className="px-5 py-3 font-medium text-slate-900">{c.name || 'Untitled'}</td>
                          <td className="px-5 py-3"><Badge value={c.status} /></td>
                          <td className="px-5 py-3 text-slate-600">{fmt(c.sent)}</td>
                          <td className="px-5 py-3 text-slate-600">{fmt(c.delivered)}</td>
                          <td className="px-5 py-3 text-slate-600">{fmt(c.bounced)}</td>
                          <td className="px-5 py-3 text-slate-600">{fmt(c.replies)}</td>
                          <td className="px-5 py-3 font-medium text-slate-800">{pct(c.reply_rate)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div className={`${cardCls} p-5`}>
              <h2 className="mb-4 font-semibold text-slate-900">AI performance</h2>
              <dl className="space-y-3 text-sm">
                {[
                  ['Decisions', fmt(ai.decisions)],
                  ['Auto-sent', fmt(ai.auto_sent)],
                  ['Approved by human', fmt(ai.approved)],
                  ['Edited then approved', fmt(ai.edited)],
                  ['Rejected', fmt(ai.rejected)],
                  ['Escalated', fmt(ai.escalated)],
                  ['Escalation rate', pct(ai.escalation_rate)],
                  ['Accuracy proxy', pct(ai.accuracy_proxy)],
                ].map(([k, v]) => (
                  <div key={k} className="flex items-center justify-between border-b border-slate-50 pb-2 last:border-0">
                    <dt className="text-slate-500">{k}</dt>
                    <dd className="font-semibold text-slate-900">{v}</dd>
                  </div>
                ))}
              </dl>
              <p className="mt-4 text-xs leading-relaxed text-slate-400">
                Accuracy proxy is derived from your approve / edit / reject feedback on AI drafts — the more you
                review, the more meaningful it gets.
              </p>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

// ===========================================================================
// Integrations
// ===========================================================================

const INTEGRATION_HELP: Record<string, { blurb: string; env: string }> = {
  smtp: {
    blurb: 'Send through any SMTP server — the simplest way to start.',
    env: 'SMTP_HOST, SMTP_PORT, SMTP_USERNAME, SMTP_PASSWORD, SMTP_USE_TLS',
  },
  imap: {
    blurb: 'Poll a mailbox for replies and thread them into the inbox.',
    env: 'IMAP_HOST, IMAP_PORT, IMAP_USERNAME, IMAP_PASSWORD',
  },
  ses: {
    blurb: 'Amazon SES sending API with bounce/complaint webhooks (SNS).',
    env: 'AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_REGION / SES_REGION',
  },
  brevo: {
    blurb: 'Brevo transactional email API with delivery webhooks.',
    env: 'BREVO_API_KEY',
  },
  openai: {
    blurb: 'OpenAI for reply classification, embeddings, and grounded generation.',
    env: 'OPENAI_API_KEY, OPENAI_MODEL (optional)',
  },
  gemini: {
    blurb: 'Google Gemini as the AI provider instead of OpenAI.',
    env: 'GEMINI_API_KEY, GEMINI_MODEL (optional)',
  },
  zoho: {
    blurb: 'Zoho CRM: sync contacts and update leads when they reply or convert.',
    env: 'ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET, ZOHO_REFRESH_TOKEN, ZOHO_DC (optional)',
  },
};

function IntegrationsPage({ canWrite }: { canWrite: boolean }) {
  const toast = useToast();
  const [items, setItems] = useState<Integration[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [testing, setTesting] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, { ok: boolean; detail: string }>>({});
  const [syncing, setSyncing] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setItems(await api.listIntegrations());
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const test = async (item: Integration) => {
    setTesting(item.key);
    try {
      const res = await api.testIntegration(item.key);
      const ok = res?.ok === true;
      setResults((r) => ({
        ...r,
        [item.key]: { ok, detail: res?.detail || (ok ? 'Connection OK.' : 'Test failed.') },
      }));
      toast(ok ? 'success' : 'error', `${item.name || titleCase(item.key)}: ${res?.detail || (ok ? 'OK' : 'test failed')}`);
      await load();
    } catch (err) {
      setResults((r) => ({ ...r, [item.key]: { ok: false, detail: errorMessage(err) } }));
      toast('error', errorMessage(err));
    } finally {
      setTesting(null);
    }
  };

  const zohoSync = async () => {
    setSyncing(true);
    try {
      const res = await api.zohoSync();
      const ok = res?.ok !== false;
      toast(
        ok ? 'success' : 'error',
        res?.detail ||
          (res?.synced != null ? `Zoho sync complete: ${fmt(res.synced)} contacts synced.` : 'Zoho sync finished.'),
      );
      await load();
    } catch (err) {
      toast('error', errorMessage(err));
    } finally {
      setSyncing(false);
    }
  };

  return (
    <div>
      <PageHeader
        title="Integrations"
        subtitle="Providers are configured with server environment variables — secrets never reach the browser. Use Test to verify each connection."
        action={
          <button type="button" className={btnSecondary} onClick={() => void load()}>
            Refresh status
          </button>
        }
      />
      {error && <ErrorBanner message={error} onRetry={() => void load()} />}

      {loading ? (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {Array.from({ length: 6 }).map((_, i) => (
            <div key={i} className={`${cardCls} h-44 animate-pulse`} />
          ))}
        </div>
      ) : items.length === 0 ? (
        <div className={cardCls}>
          <EmptyState title="No integrations reported" message="The backend returned no provider status. Check that the API is running and configured." />
        </div>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {items.map((item) => {
            const help = INTEGRATION_HELP[item.key.toLowerCase()];
            const result = results[item.key];
            return (
              <div key={item.key} className={`${cardCls} flex flex-col p-5`}>
                <div className="flex items-start justify-between gap-2">
                  <h2 className="font-semibold text-slate-900">{item.name || titleCase(item.key)}</h2>
                  {item.configured ? (
                    <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-medium text-emerald-800">Configured</span>
                  ) : (
                    <span className="rounded-full bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-600">Not configured</span>
                  )}
                </div>
                {item.status && (
                  <p className="mt-1 text-xs font-medium uppercase tracking-wide text-slate-400">{titleCase(item.status)}</p>
                )}
                <p className="mt-2 flex-1 text-sm leading-relaxed text-slate-500">
                  {item.detail || help?.blurb || 'Provider connection managed via server environment.'}
                </p>
                {help && (
                  <p className="mt-3 rounded-lg bg-slate-50 px-3 py-2 font-mono text-[11px] leading-relaxed text-slate-500">
                    {help.env}
                  </p>
                )}
                {result && (
                  <p className={`mt-3 rounded-lg px-3 py-2 text-sm ${result.ok ? 'bg-emerald-50 text-emerald-800' : 'bg-red-50 text-red-800'}`}>
                    {result.detail}
                  </p>
                )}
                <div className="mt-4 flex gap-2">
                  <button
                    type="button"
                    className={btnSecondary}
                    disabled={!canWrite || testing === item.key}
                    title={canWrite ? 'Run a live connection test' : 'Viewers cannot run tests'}
                    onClick={() => void test(item)}
                  >
                    {testing === item.key ? <Spinner className="h-4 w-4" /> : null}
                    {testing === item.key ? 'Testing…' : 'Test connection'}
                  </button>
                  {item.key.toLowerCase() === 'zoho' && (
                    <button type="button" className={btnPrimary} disabled={!canWrite || syncing} onClick={() => void zohoSync()}>
                      {syncing ? 'Syncing…' : 'Sync contacts'}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      <div className={`${cardCls} mt-6 p-5`}>
        <h2 className="font-semibold text-slate-900">Deliverability: SPF, DKIM &amp; DMARC</h2>
        <p className="mt-1 text-sm text-slate-500">
          Authentication records on your sending domain are what keep campaign mail out of spam folders. Set these
          up with your DNS provider before your first real send — the exact values come from your email provider
          (SES, Brevo, or your SMTP host).
        </p>
        <div className="mt-4 grid gap-4 md:grid-cols-3">
          {[
            {
              title: 'SPF',
              body: 'A TXT record on your domain listing which servers may send for it, e.g. v=spf1 include:<provider> -all. One SPF record per domain — merge includes, never publish two.',
            },
            {
              title: 'DKIM',
              body: 'Your provider gives you CNAME (or TXT) records to publish; outgoing mail is then cryptographically signed and receivers can verify it really came from you.',
            },
            {
              title: 'DMARC',
              body: 'A TXT record at _dmarc.yourdomain telling receivers what to do when SPF/DKIM fail. Start with v=DMARC1; p=none; rua=mailto:you@yourdomain, watch reports, then tighten to quarantine/reject.',
            },
          ].map((s) => (
            <div key={s.title} className="rounded-xl border border-slate-200 p-4">
              <h3 className="font-semibold text-slate-800">{s.title}</h3>
              <p className="mt-1.5 text-sm leading-relaxed text-slate-500">{s.body}</p>
            </div>
          ))}
        </div>
        <ul className="mt-4 list-disc space-y-1 pl-5 text-sm text-slate-500">
          <li>Send from a subdomain (e.g. mail.yourdomain) so campaign reputation never hurts your main domain.</li>
          <li>Warm up gradually: start far below your provider limit and grow volume over days, watching bounce and complaint rates in Analytics.</li>
          <li>Only mail consented contacts, keep the one-click unsubscribe working, and let suppression do its job — hard bounces and complaints are suppressed automatically.</li>
          <li>Point provider webhooks (delivery / bounce / complaint) at this server&apos;s /webhooks endpoint so analytics and suppression stay current.</li>
        </ul>
      </div>
    </div>
  );
}

// ===========================================================================
// Settings (+ user management)
// ===========================================================================

function SettingsPage({ user, canWrite, isAdmin }: { user: User; canWrite: boolean; isAdmin: boolean }) {
  const toast = useToast();
  const confirm = useConfirm();
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState({
    email_provider: 'smtp',
    sender_name: '',
    sender_email: '',
    send_rate_per_minute: 60,
    tracking_enabled: true,
    autonomy_mode: 'approval',
    confidence_threshold: 0.7,
  });

  const [users, setUsers] = useState<User[]>([]);
  const [usersError, setUsersError] = useState<string | null>(null);
  const [userForm, setUserForm] = useState({ email: '', name: '', password: '', role: 'member' });
  const [userBusy, setUserBusy] = useState(false);
  const [editingUser, setEditingUser] = useState<User | null>(null);
  const [editRole, setEditRole] = useState('member');
  const [editName, setEditName] = useState('');
  const [editPassword, setEditPassword] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const s = await api.getSettings();
      setSettings(s ?? {});
      setForm({
        email_provider: s?.email_provider ?? 'smtp',
        sender_name: s?.sender_name ?? '',
        sender_email: s?.sender_email ?? '',
        send_rate_per_minute: typeof s?.send_rate_per_minute === 'number' ? s.send_rate_per_minute : 60,
        tracking_enabled: s?.tracking_enabled !== false,
        autonomy_mode: s?.autonomy_mode ?? 'approval',
        confidence_threshold: typeof s?.confidence_threshold === 'number' ? s.confidence_threshold : 0.7,
      });
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  const loadUsers = useCallback(async () => {
    if (!isAdmin) return;
    try {
      setUsers(await api.listUsers());
      setUsersError(null);
    } catch (err) {
      setUsersError(errorMessage(err));
    }
  }, [isAdmin]);

  useEffect(() => {
    void load();
    void loadUsers();
  }, [load, loadUsers]);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const updated = await api.updateSettings({
        email_provider: form.email_provider,
        sender_name: form.sender_name.trim() || null,
        sender_email: form.sender_email.trim() || null,
        send_rate_per_minute: Math.max(1, Math.floor(form.send_rate_per_minute) || 1),
        tracking_enabled: form.tracking_enabled,
        autonomy_mode: form.autonomy_mode,
        confidence_threshold: form.confidence_threshold,
      });
      setSettings(updated ?? { ...settings, ...form });
      if (updated?.email_provider) {
        setForm((f) => ({ ...f, email_provider: updated.email_provider ?? f.email_provider }));
      }
      toast('success', 'Settings saved.');
    } catch (err) {
      toast('error', errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const createUser = async (e: React.FormEvent) => {
    e.preventDefault();
    setUserBusy(true);
    try {
      await api.createUser({
        email: userForm.email.trim(),
        name: userForm.name.trim() || undefined,
        password: userForm.password,
        role: userForm.role,
      });
      toast('success', `User ${userForm.email.trim()} created.`);
      setUserForm({ email: '', name: '', password: '', role: 'member' });
      await loadUsers();
    } catch (err) {
      toast('error', errorMessage(err));
    } finally {
      setUserBusy(false);
    }
  };

  const saveUserEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingUser) return;
    setUserBusy(true);
    try {
      await api.updateUser(editingUser.id, {
        name: editName.trim() || undefined,
        role: editRole,
        password: editPassword || undefined,
      });
      toast('success', 'User updated.');
      setEditingUser(null);
      setEditPassword('');
      await loadUsers();
    } catch (err) {
      toast('error', errorMessage(err));
    } finally {
      setUserBusy(false);
    }
  };

  const removeUser = async (u: User) => {
    const ok = await confirm({
      title: 'Delete user',
      message: `Delete ${u.email}? They will no longer be able to sign in.`,
      confirmLabel: 'Delete user',
      danger: true,
    });
    if (!ok) return;
    try {
      await api.deleteUser(u.id);
      toast('success', 'User deleted.');
      await loadUsers();
    } catch (err) {
      toast('error', errorMessage(err));
    }
  };

  return (
    <div>
      <PageHeader title="Settings" subtitle="Sender identity, sending limits, tracking, and who can access this workspace." />
      {error && <ErrorBanner message={error} onRetry={() => void load()} />}

      <div className="grid items-start gap-6 xl:grid-cols-2">
        <form onSubmit={save} className={`${cardCls} p-5`}>
          <h2 className="font-semibold text-slate-900">Sending &amp; AI</h2>
          {settings && (
            <p className="mt-1 text-sm text-slate-500">
              Sending via: <span className="font-medium text-slate-700">
                {settings.email_providers?.find((p) => p.active)?.label ?? titleCase(settings.email_provider)}
              </span>
              {' · '}AI provider: <span className="font-medium text-slate-700">{titleCase(settings.ai_provider)}</span>
              <span className="text-slate-400"> (credentials live in the server .env)</span>
            </p>
          )}
          {loading ? (
            <SkeletonRows rows={4} />
          ) : (
            <div className="mt-4 space-y-3">
              <div>
                <label className={labelCls} htmlFor="set-email-provider">Sending method — SMTP or API</label>
                <select
                  id="set-email-provider"
                  className={inputCls}
                  value={form.email_provider}
                  disabled={!isAdmin}
                  onChange={(e) => setForm({ ...form, email_provider: e.target.value })}
                >
                  {(settings?.email_providers ?? [
                    { key: 'smtp', label: 'SMTP', transport: 'smtp', configured: true, active: true, hint: '' },
                    { key: 'brevo', label: 'Brevo API', transport: 'api', configured: false, active: false, hint: '' },
                    { key: 'ses', label: 'Amazon SES API', transport: 'api', configured: false, active: false, hint: '' },
                    { key: 'console', label: 'Console (test only)', transport: 'test', configured: true, active: false, hint: '' },
                  ]).map((p) => (
                    <option key={p.key} value={p.key} disabled={!p.configured && !p.active}>
                      {p.label}{p.transport === 'api' ? ' — API call' : ''}{p.configured ? '' : ' (not configured)'}
                    </option>
                  ))}
                </select>
                <p className="mt-1 text-xs text-slate-500">
                  SMTP sends through your mail server; Brevo/SES send via their HTTP API.
                  A method can be selected only after its credentials are set in the server .env
                  {settings?.email_providers?.some((p) => !p.configured)
                    ? ` — missing: ${settings.email_providers.filter((p) => !p.configured).map((p) => `${p.label} (${p.hint})`).join('; ')}`
                    : ''}.
                  Applies to campaigns, sequences and AI replies immediately after saving.
                </p>
                {!isAdmin && <p className="mt-1 text-xs text-slate-500">Admins only.</p>}
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label className={labelCls} htmlFor="set-sender-name">Sender name</label>
                  <input id="set-sender-name" className={inputCls} value={form.sender_name} disabled={!canWrite} onChange={(e) => setForm({ ...form, sender_name: e.target.value })} />
                </div>
                <div>
                  <label className={labelCls} htmlFor="set-sender-email">Sender email</label>
                  <input id="set-sender-email" type="email" className={inputCls} value={form.sender_email} disabled={!canWrite} onChange={(e) => setForm({ ...form, sender_email: e.target.value })} placeholder="you@company.com" />
                </div>
                <div>
                  <label className={labelCls} htmlFor="set-rate">Send rate (emails / minute)</label>
                  <input
                    id="set-rate"
                    type="number"
                    min={1}
                    className={inputCls}
                    value={form.send_rate_per_minute}
                    disabled={!canWrite}
                    onChange={(e) => setForm({ ...form, send_rate_per_minute: Number(e.target.value) || 0 })}
                  />
                  <p className="mt-1 text-xs text-slate-500">Token-bucket limit in the sending worker. Lower is safer for a new domain.</p>
                </div>
                <div>
                  <label className={labelCls} htmlFor="set-autonomy">AI autonomy mode</label>
                  <select id="set-autonomy" className={inputCls} value={form.autonomy_mode} disabled={!isAdmin} onChange={(e) => setForm({ ...form, autonomy_mode: e.target.value })}>
                    {AUTONOMY_MODES.map((m) => (
                      <option key={m.value} value={m.value}>{m.label}</option>
                    ))}
                  </select>
                  {!isAdmin && <p className="mt-1 text-xs text-slate-500">Admins only — mirror of the AI Agent page.</p>}
                </div>
              </div>
              <div>
                <label className={labelCls} htmlFor="set-threshold">
                  AI confidence threshold — {pct(form.confidence_threshold)}
                </label>
                <input
                  id="set-threshold"
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={form.confidence_threshold}
                  disabled={!isAdmin}
                  onChange={(e) => setForm({ ...form, confidence_threshold: Number(e.target.value) })}
                  className="w-full accent-indigo-600"
                />
              </div>
              <label className="flex cursor-pointer items-center justify-between rounded-xl border border-slate-200 px-4 py-3">
                <span>
                  <span className="block text-sm font-medium text-slate-800">Open &amp; click tracking</span>
                  <span className="block text-xs text-slate-500">Adds a tracking pixel and rewrites links so opens/clicks show in analytics and step conditions.</span>
                </span>
                <input
                  type="checkbox"
                  checked={form.tracking_enabled}
                  disabled={!canWrite}
                  onChange={(e) => setForm({ ...form, tracking_enabled: e.target.checked })}
                  className="h-5 w-5 shrink-0 accent-indigo-600"
                />
              </label>
              {!canWrite && (
                <p className="rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-500">Viewer access: settings are read-only.</p>
              )}
              <button type="submit" className={btnPrimary} disabled={!canWrite || saving}>
                {saving ? 'Saving…' : 'Save settings'}
              </button>
            </div>
          )}
        </form>

        <div className={`${cardCls} p-5`}>
          <h2 className="font-semibold text-slate-900">Users</h2>
          {!isAdmin ? (
            <p className="mt-2 text-sm leading-relaxed text-slate-500">
              User management is admin-only. You are signed in as{' '}
              <span className="font-medium text-slate-700">{user.email}</span> ({titleCase(user.role)}).
              Roles: <span className="font-medium text-slate-700">admin</span> manages settings and users,{' '}
              <span className="font-medium text-slate-700">member</span> operates campaigns and inbox,{' '}
              <span className="font-medium text-slate-700">viewer</span> is read-only. Ask an admin if you need a change.
            </p>
          ) : (
            <>
              {usersError && <ErrorBanner message={usersError} onRetry={() => void loadUsers()} />}
              {users.length === 0 && !usersError ? (
                <p className="mt-3 text-sm text-slate-400">No users returned yet.</p>
              ) : (
                <ul className="mt-3 divide-y divide-slate-100">
                  {users.map((u) => (
                    <li key={String(u.id)} className="flex flex-wrap items-center justify-between gap-2 py-3">
                      <div className="min-w-0">
                        <p className="truncate font-medium text-slate-900">
                          {u.name || u.email}
                          {String(u.id) === String(user.id) && <span className="ml-2 text-xs text-slate-400">(you)</span>}
                        </p>
                        <p className="truncate text-xs text-slate-500">{u.email}</p>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <Badge value={u.role} />
                        <button
                          type="button"
                          className={btnGhost}
                          onClick={() => {
                            setEditingUser(u);
                            setEditRole(u.role ?? 'member');
                            setEditName(u.name ?? '');
                            setEditPassword('');
                          }}
                        >
                          Edit
                        </button>
                        <button
                          type="button"
                          className={`${btnGhost} text-red-600 hover:bg-red-50`}
                          disabled={String(u.id) === String(user.id)}
                          title={String(u.id) === String(user.id) ? 'You cannot delete your own account' : undefined}
                          onClick={() => void removeUser(u)}
                        >
                          Delete
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}

              <form onSubmit={createUser} className="mt-5 border-t border-slate-100 pt-5">
                <h3 className="font-semibold text-slate-800">Add user</h3>
                <div className="mt-3 grid gap-3 sm:grid-cols-2">
                  <div>
                    <label className={labelCls} htmlFor="u-email">Email *</label>
                    <input id="u-email" type="email" required className={inputCls} value={userForm.email} onChange={(e) => setUserForm({ ...userForm, email: e.target.value })} />
                  </div>
                  <div>
                    <label className={labelCls} htmlFor="u-name">Name</label>
                    <input id="u-name" className={inputCls} value={userForm.name} onChange={(e) => setUserForm({ ...userForm, name: e.target.value })} />
                  </div>
                  <div>
                    <label className={labelCls} htmlFor="u-password">Password *</label>
                    <input id="u-password" type="password" required minLength={8} className={inputCls} value={userForm.password} onChange={(e) => setUserForm({ ...userForm, password: e.target.value })} autoComplete="new-password" />
                  </div>
                  <div>
                    <label className={labelCls} htmlFor="u-role">Role</label>
                    <select id="u-role" className={inputCls} value={userForm.role} onChange={(e) => setUserForm({ ...userForm, role: e.target.value })}>
                      <option value="admin">Admin</option>
                      <option value="member">Member</option>
                      <option value="viewer">Viewer</option>
                    </select>
                  </div>
                </div>
                <button type="submit" className={`${btnPrimary} mt-4`} disabled={userBusy}>
                  {userBusy ? 'Creating…' : 'Create user'}
                </button>
              </form>
            </>
          )}
        </div>
      </div>

      {editingUser && (
        <Modal title={`Edit ${editingUser.email}`} onClose={() => setEditingUser(null)}>
          <form onSubmit={saveUserEdit} className="space-y-3">
            <div>
              <label className={labelCls} htmlFor="eu-name">Name</label>
              <input id="eu-name" className={inputCls} value={editName} onChange={(e) => setEditName(e.target.value)} />
            </div>
            <div>
              <label className={labelCls} htmlFor="eu-role">Role</label>
              <select id="eu-role" className={inputCls} value={editRole} onChange={(e) => setEditRole(e.target.value)}>
                <option value="admin">Admin</option>
                <option value="member">Member</option>
                <option value="viewer">Viewer</option>
              </select>
            </div>
            <div>
              <label className={labelCls} htmlFor="eu-password">New password (leave blank to keep)</label>
              <input id="eu-password" type="password" minLength={8} className={inputCls} value={editPassword} onChange={(e) => setEditPassword(e.target.value)} autoComplete="new-password" />
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" className={btnSecondary} onClick={() => setEditingUser(null)}>Cancel</button>
              <button type="submit" className={btnPrimary} disabled={userBusy}>
                {userBusy ? 'Saving…' : 'Save user'}
              </button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}

// ===========================================================================
// App shell
// ===========================================================================

const NAV: { page: Page; label: string; icon: string }[] = [
  { page: 'dashboard', label: 'Dashboard', icon: 'M4 5a1 1 0 0 1 1-1h4v6H4V5zm11-1h4a1 1 0 0 1 1 1v4h-5V4zM4 13h5v6H5a1 1 0 0 1-1-1v-5zm11 0h5v5a1 1 0 0 1-1 1h-4v-6z' },
  { page: 'campaigns', label: 'Campaigns', icon: 'M3 11l14-6v14L3 13v-2zm14-6v14M6 13v5a2 2 0 0 0 4 0v-3.5' },
  { page: 'contacts', label: 'Contacts', icon: 'M16 19a4 4 0 0 0-8 0M12 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zm7 8a4 4 0 0 0-3-3.9M17.5 4.6a3.5 3.5 0 0 1 0 6.8' },
  { page: 'inbox', label: 'Email Inbox', icon: 'M3 8l7.9 5.3a2 2 0 0 0 2.2 0L21 8M5 19h14a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2z' },
  { page: 'agent', label: 'AI Agent', icon: 'M12 3v3m0 12v3M5.6 5.6l2.2 2.2m8.4 8.4 2.2 2.2M3 12h3m12 0h3M5.6 18.4l2.2-2.2m8.4-8.4 2.2-2.2M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z' },
  { page: 'knowledge', label: 'Knowledge Base', icon: 'M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3V4zm0 13a3 3 0 0 1 3-3h11' },
  { page: 'analytics', label: 'Analytics', icon: 'M4 20V10m6 10V4m6 16v-8m4 8H2' },
  { page: 'integrations', label: 'Integrations', icon: 'M9 7V4m6 3V4M7 7h10v4a5 5 0 0 1-10 0V7zm5 9v4' },
  { page: 'settings', label: 'Settings', icon: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zm8.4-3a8.4 8.4 0 0 1-.1 1.2l2 1.6-2 3.4-2.4-1a8.5 8.5 0 0 1-2 1.2L15.5 21h-3l-.4-2.6a8.5 8.5 0 0 1-2-1.2l-2.4 1-2-3.4 2-1.6A8.4 8.4 0 0 1 7.6 12a8.4 8.4 0 0 1 .1-1.2l-2-1.6 2-3.4 2.4 1a8.5 8.5 0 0 1 2-1.2L12.5 3h3l.4 2.6a8.5 8.5 0 0 1 2 1.2l2.4-1 2 3.4-2 1.6c.06.4.1.8.1 1.2z' },
];

export default function App() {
  const [user, setUser] = useState<User | null>(null);
  const [checking, setChecking] = useState(true);
  const [page, setPage] = useState<Page>('dashboard');
  const [sidebarOpen, setSidebarOpen] = useState(false);

  useEffect(() => {
    setUnauthorizedHandler(() => setUser(null));
    return () => setUnauthorizedHandler(null);
  }, []);

  useEffect(() => {
    if (!getToken()) {
      setChecking(false);
      return;
    }
    api
      .me()
      .then((u) => setUser(u))
      .catch(() => {
        setToken(null);
        setUser(null);
      })
      .finally(() => setChecking(false));
  }, []);

  const logout = () => {
    setToken(null);
    setUser(null);
    setPage('dashboard');
  };

  const navigate = (p: Page) => {
    setPage(p);
    setSidebarOpen(false);
  };

  if (checking) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-100">
        <Spinner className="h-8 w-8" />
      </div>
    );
  }

  if (!user) {
    return (
      <FeedbackProvider>
        <LoginPage onLogin={setUser} />
      </FeedbackProvider>
    );
  }

  const role = (user.role ?? 'viewer').toLowerCase();
  const isAdmin = role === 'admin';
  const canWrite = role === 'admin' || role === 'member';
  const initials = (user.name || user.email || '?')
    .split(/[\s@.]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((s) => s[0]?.toUpperCase())
    .join('');

  const sidebar = (
    <div className="flex h-full flex-col bg-slate-900 text-slate-200">
      <div className="flex items-center gap-3 px-5 py-5">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-indigo-600 text-white">
          <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.8">
            <path strokeLinecap="round" strokeLinejoin="round" d="M3 8l7.9 5.3a2 2 0 0 0 2.2 0L21 8M5 19h14a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2z" />
          </svg>
        </div>
        <div className="min-w-0">
          <p className="truncate font-semibold leading-tight text-white">Email Marketing</p>
          <p className="text-xs text-slate-400">Autonomous AI platform</p>
        </div>
        <button
          type="button"
          className="ml-auto rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white lg:hidden"
          onClick={() => setSidebarOpen(false)}
          aria-label="Close menu"
        >
          <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2">
            <path strokeLinecap="round" d="M6 6l12 12M18 6L6 18" />
          </svg>
        </button>
      </div>

      <nav className="flex-1 space-y-1 overflow-y-auto px-3 pb-4" aria-label="Main">
        {NAV.map((item) => (
          <button
            key={item.page}
            type="button"
            onClick={() => navigate(item.page)}
            aria-current={page === item.page ? 'page' : undefined}
            className={`flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-sm font-medium transition ${
              page === item.page ? 'bg-indigo-600 text-white shadow-sm' : 'text-slate-300 hover:bg-slate-800 hover:text-white'
            }`}
          >
            <svg className="h-5 w-5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.7">
              <path strokeLinecap="round" strokeLinejoin="round" d={item.icon} />
            </svg>
            {item.label}
          </button>
        ))}
      </nav>

      <div className="border-t border-slate-800 px-4 py-4">
        <div className="flex items-center gap-3">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-indigo-500 text-sm font-bold text-white">
            {initials || '?'}
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium text-white">{user.name || user.email}</p>
            <p className="truncate text-xs text-slate-400">
              {user.email} · {titleCase(user.role)}
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={logout}
          className="mt-3 w-full rounded-lg border border-slate-700 px-3 py-2 text-sm font-medium text-slate-200 transition hover:bg-slate-800 hover:text-white"
        >
          Log out
        </button>
      </div>
    </div>
  );

  return (
    <FeedbackProvider>
      <div className="flex min-h-screen bg-slate-100">
        {/* Desktop sidebar */}
        <aside className="sticky top-0 hidden h-screen w-64 shrink-0 lg:block">{sidebar}</aside>
        {/* Mobile sidebar */}
        {sidebarOpen && (
          <div className="fixed inset-0 z-40 lg:hidden">
            <div className="absolute inset-0 bg-slate-900/50" onClick={() => setSidebarOpen(false)} />
            <aside className="absolute inset-y-0 left-0 w-64 shadow-xl">{sidebar}</aside>
          </div>
        )}

        <div className="min-w-0 flex-1">
          <header className="sticky top-0 z-30 flex items-center gap-3 border-b border-slate-200 bg-white/90 px-4 py-3 backdrop-blur lg:hidden">
            <button
              type="button"
              className="rounded-lg p-2 text-slate-600 hover:bg-slate-100"
              onClick={() => setSidebarOpen(true)}
              aria-label="Open menu"
            >
              <svg className="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2">
                <path strokeLinecap="round" d="M4 7h16M4 12h16M4 17h16" />
              </svg>
            </button>
            <p className="font-semibold text-slate-900">{NAV.find((n) => n.page === page)?.label}</p>
            <span className="ml-auto text-sm text-slate-500">{user.name || user.email}</span>
          </header>

          <main className="mx-auto w-full max-w-[1400px] px-4 py-6 sm:px-6 lg:px-8">
            {page === 'dashboard' && <DashboardPage navigate={navigate} />}
            {page === 'campaigns' && <CampaignsPage canWrite={canWrite} />}
            {page === 'contacts' && <ContactsPage canWrite={canWrite} />}
            {page === 'inbox' && <InboxPage canWrite={canWrite} />}
            {page === 'agent' && <AgentPage canWrite={canWrite} isAdmin={isAdmin} />}
            {page === 'knowledge' && <KnowledgePage canWrite={canWrite} />}
            {page === 'analytics' && <AnalyticsPage />}
            {page === 'integrations' && <IntegrationsPage canWrite={canWrite} />}
            {page === 'settings' && <SettingsPage user={user} canWrite={canWrite} isAdmin={isAdmin} />}
          </main>
        </div>
      </div>
    </FeedbackProvider>
  );
}
