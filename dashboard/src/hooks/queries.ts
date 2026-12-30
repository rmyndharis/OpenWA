import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  sessionApi,
  webhookApi,
  templateApi,
  automationApi,
  apiKeyApi,
  auditApi,
  infraApi,
  pluginsApi,
  pluginInstancesApi,
  statsApi,
  type ApiKeyCapability,
  type CreateWebhookRequest,
  type UpdateWebhookRequest,
  type MessageTemplate,
  type TemplatePayload,
  type AutomationRule,
  type AutomationRulePayload,
  type StatsPeriod,
  type CreateInstanceInput,
  type UpdateInstanceInput,
} from '../services/api';
import { readAgain } from '../utils/readAgain';

// ── Query Keys ────────────────────────────────────────────────────────

export const queryKeys = {
  sessions: ['sessions'] as const,
  sessionStats: ['sessions', 'stats'] as const,
  sessionGroups: (sessionId: string) => ['sessions', sessionId, 'groups'] as const,
  sessionChats: (sessionId: string) => ['sessions', sessionId, 'chats'] as const,
  webhooks: ['webhooks'] as const,
  templates: (sessionId: string) => ['sessions', sessionId, 'templates'] as const,
  automationRules: (sessionId: string) => ['sessions', sessionId, 'automation-rules'] as const,
  apiKeys: ['apiKeys'] as const,
  logs: (params: { severity?: string; page: number; limit: number }) => ['logs', params] as const,
  infraStatus: ['infra', 'status'] as const,
  storageFileCount: ['infra', 'storage', 'files'] as const,
  plugins: ['plugins'] as const,
  pluginInstances: (pluginId: string) => ['plugins', pluginId, 'instances'] as const,
  engines: ['engines'] as const,
  currentEngine: ['engines', 'current'] as const,
  statsOverview: ['stats', 'overview'] as const,
  statsMessages: (period: string) => ['stats', 'messages', period] as const,
};

// ── Session Queries ───────────────────────────────────────────────────

// `refetchInterval` is for a page that shows live session state with no socket of its own; the pages that read the list
// only to pick a session leave it out. A stale query refetches only on mount, focus or an invalidation. The poll stops
// while its last read was refused (403): a route that refuses the key (one restricted to selected chats is refused
// both reads) would otherwise be refused, and audited as a failed authentication, every interval. A read that
// succeeds again, on focus or mount, starts it again. Any other failure (a proxy 502 while the gateway restarts, a
// timeout) keeps the poll going, so the page does not stay stale with no error shown.
const pollWhileReadable = (interval?: number) =>
  interval === undefined
    ? undefined
    : (query: { state: { error: (Error & { status?: number }) | null } }) =>
        query.state.error?.status === 403 ? false : interval;

// `enabled` is false for a page that reads the list only for a picker, when the key is blocked from sessions:read.
export function useSessionsQuery(refetchInterval?: number, enabled = true) {
  return useQuery({
    queryKey: queryKeys.sessions,
    queryFn: sessionApi.list,
    staleTime: 30_000,
    refetchInterval: pollWhileReadable(refetchInterval),
    enabled,
  });
}

export function useSessionStatsQuery(refetchInterval?: number) {
  return useQuery({
    queryKey: queryKeys.sessionStats,
    queryFn: sessionApi.getStats,
    staleTime: 30_000,
    refetchInterval: pollWhileReadable(refetchInterval),
  });
}

export function useSessionGroupsQuery(sessionId: string, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.sessionGroups(sessionId),
    queryFn: () => sessionApi.getGroups(sessionId),
    enabled: enabled && !!sessionId,
    staleTime: 60_000,
  });
}

export function useSessionChatsQuery(sessionId: string, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.sessionChats(sessionId),
    queryFn: ({ signal }) => sessionApi.getChats(sessionId, signal),
    enabled: enabled && !!sessionId,
    staleTime: 60_000,
  });
}

// A change that failed can still have been made, most of all one that got no answer in time. So every mutation here has
// its list read again either way: a second press then finds what the first one did.
export function useStopSessionMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => sessionApi.stop(id),
    onSettled: () => {
      void readAgain(queryClient, queryKeys.sessions);
    },
  });
}

// ── Webhook Queries ───────────────────────────────────────────────────

export function useWebhooksQuery(enabled = true) {
  return useQuery({
    queryKey: queryKeys.webhooks,
    queryFn: webhookApi.listAll,
    staleTime: 30_000,
    enabled,
    // Normalize `events` to an array at the data boundary so every consumer (list render + edit
    // modal) can trust the declared string[] shape. A malformed payload then renders as no tags
    // instead of taking down the whole SPA via events.map() in the ErrorBoundary.
    select: webhooks => webhooks.map(w => ({ ...w, events: Array.isArray(w.events) ? w.events : [] })),
  });
}

export function useCreateWebhookMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ sessionId, ...body }: CreateWebhookRequest & { sessionId: string }) =>
      webhookApi.create(sessionId, body),
    onSettled: () => {
      void readAgain(queryClient, queryKeys.webhooks);
    },
  });
}

export function useUpdateWebhookMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (params: { sessionId: string; id: string; data: UpdateWebhookRequest }) =>
      webhookApi.update(params.sessionId, params.id, params.data),
    onSettled: () => {
      void readAgain(queryClient, queryKeys.webhooks);
    },
  });
}

export function useDeleteWebhookMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (params: { sessionId: string; id: string }) => webhookApi.delete(params.sessionId, params.id),
    onSettled: () => {
      void readAgain(queryClient, queryKeys.webhooks);
    },
  });
}

// ── Template Queries ─────────────────────────────────────────────────────────

export function useTemplatesQuery(sessionId: string, enabled = true) {
  return useQuery({
    queryKey: queryKeys.templates(sessionId),
    queryFn: () => templateApi.list(sessionId),
    enabled: enabled && !!sessionId,
    staleTime: 30_000,
  });
}

export function useCreateTemplateMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (params: { sessionId: string; data: TemplatePayload }) =>
      templateApi.create(params.sessionId, params.data),
    onSettled: (_template, _error, params) => {
      void readAgain(queryClient, queryKeys.templates(params.sessionId));
    },
  });
}

export function useUpdateTemplateMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (params: { sessionId: string; id: string; data: Partial<TemplatePayload> }) =>
      templateApi.update(params.sessionId, params.id, params.data),
    onSuccess: (saved, params) => {
      // Swap the saved row into the list before the refetch lands (or fails), so reopening it in the meantime
      // loads the stored values rather than the pre-save ones that a second save would write back.
      queryClient.setQueryData<MessageTemplate[]>(queryKeys.templates(params.sessionId), rows =>
        rows?.map(row => (row.id === params.id ? saved : row)),
      );
    },
    onSettled: (_saved, _error, params) => {
      void readAgain(queryClient, queryKeys.templates(params.sessionId));
    },
  });
}

export function useDeleteTemplateMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (params: { sessionId: string; id: string }) => templateApi.delete(params.sessionId, params.id),
    onSettled: (_template, _error, params) => {
      void readAgain(queryClient, queryKeys.templates(params.sessionId));
    },
  });
}

// ── Automation Rule Queries ──────────────────────────────────────────────────

// Every refusal is audited as a failed authentication, so a refused list is asked for once; any other failure keeps
// the one retry the app gives a query.
export function useAutomationRulesQuery(sessionId: string, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.automationRules(sessionId),
    queryFn: () => automationApi.list(sessionId),
    enabled: enabled && !!sessionId,
    staleTime: 30_000,
    retry: (failures, error: Error & { status?: number }) => error.status !== 403 && failures < 1,
  });
}

export function useCreateAutomationRuleMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (params: { sessionId: string; data: AutomationRulePayload }) =>
      automationApi.create(params.sessionId, params.data),
    onSettled: (_rule, _error, params) => {
      void readAgain(queryClient, queryKeys.automationRules(params.sessionId));
    },
  });
}

export function useUpdateAutomationRuleMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (params: { sessionId: string; id: string; data: Partial<AutomationRulePayload> }) =>
      automationApi.update(params.sessionId, params.id, params.data),
    onSuccess: (saved, params) => {
      // As for a template: the saved row is in the list before the refetch lands, so reopening it loads what is stored.
      queryClient.setQueryData<AutomationRule[]>(queryKeys.automationRules(params.sessionId), rows =>
        rows?.map(row => (row.id === params.id ? saved : row)),
      );
    },
    onSettled: (_saved, _error, params) => {
      void readAgain(queryClient, queryKeys.automationRules(params.sessionId));
    },
  });
}

export function useDeleteAutomationRuleMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (params: { sessionId: string; id: string }) => automationApi.remove(params.sessionId, params.id),
    onSettled: (_rule, _error, params) => {
      void readAgain(queryClient, queryKeys.automationRules(params.sessionId));
    },
  });
}

// ── API Key Queries ───────────────────────────────────────────────────

export function useApiKeysQuery() {
  return useQuery({
    queryKey: queryKeys.apiKeys,
    queryFn: apiKeyApi.list,
    staleTime: 30_000,
  });
}

export function useCreateApiKeyMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: {
      name: string;
      role: string;
      allowedIps?: string[];
      allowedSessions?: string[];
      allowedChats?: string[];
      deniedPermissions?: ApiKeyCapability[];
      expiresAt?: string;
    }) => apiKeyApi.create(data),
    onSettled: () => {
      void readAgain(queryClient, queryKeys.apiKeys);
    },
  });
}

export function useUpdateApiKeyMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      data,
    }: {
      id: string;
      data: {
        name?: string;
        role?: string;
        allowedIps?: string[];
        allowedSessions?: string[];
        allowedChats?: string[];
        deniedPermissions?: ApiKeyCapability[];
        expiresAt?: string | null;
      };
    }) => apiKeyApi.update(id, data),
    onSettled: () => {
      void readAgain(queryClient, queryKeys.apiKeys);
    },
  });
}

export function useDeleteApiKeyMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiKeyApi.delete(id),
    onSettled: () => {
      void readAgain(queryClient, queryKeys.apiKeys);
    },
  });
}

export function useRevokeApiKeyMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiKeyApi.revoke(id),
    onSettled: () => {
      void readAgain(queryClient, queryKeys.apiKeys);
    },
  });
}

// ── Logs Queries ──────────────────────────────────────────────────────

export function useLogsQuery(params: { severity?: string; page: number; limit: number }) {
  return useQuery({
    queryKey: queryKeys.logs(params),
    queryFn: () =>
      auditApi.list({
        severity: params.severity,
        limit: params.limit,
        offset: (params.page - 1) * params.limit,
      }),
    staleTime: 15_000,
  });
}

// ── Infrastructure Queries ────────────────────────────────────────────

export function useInfraStatusQuery() {
  return useQuery({
    queryKey: queryKeys.infraStatus,
    queryFn: infraApi.getStatus,
    staleTime: 30_000,
  });
}

// A failed read is stale at once: by default every return to the window would walk all the stored files again.
export function useStorageFileCountQuery(enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.storageFileCount,
    queryFn: infraApi.getStorageFileCount,
    staleTime: 5 * 60_000,
    retry: false,
    refetchOnWindowFocus: query => query.state.status !== 'error',
    enabled,
  });
}

export function useInfraConfigQuery() {
  return useQuery({
    queryKey: ['infra', 'config'],
    queryFn: infraApi.getConfig,
    staleTime: 30_000,
  });
}

// ── Plugin Queries ────────────────────────────────────────────────────

export function usePluginsQuery() {
  return useQuery({
    queryKey: queryKeys.plugins,
    queryFn: pluginsApi.list,
    staleTime: 30_000,
  });
}

export function usePluginInstancesQuery(pluginId: string, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.pluginInstances(pluginId),
    queryFn: () => pluginInstancesApi.list(pluginId),
    enabled,
    staleTime: 30_000,
  });
}

export function useCreateInstanceMutation(pluginId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateInstanceInput) => pluginInstancesApi.create(pluginId, body),
    onSettled: () => {
      void readAgain(queryClient, queryKeys.pluginInstances(pluginId));
    },
  });
}

export function useRegenerateInstanceSecretMutation(pluginId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (instanceId: string) => pluginInstancesApi.regenerateSecret(pluginId, instanceId),
    onSettled: () => {
      void readAgain(queryClient, queryKeys.pluginInstances(pluginId));
    },
  });
}

export function useUpdateInstanceMutation(pluginId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (params: { instanceId: string; body: UpdateInstanceInput }) =>
      pluginInstancesApi.update(pluginId, params.instanceId, params.body),
    onSettled: () => {
      void readAgain(queryClient, queryKeys.pluginInstances(pluginId));
    },
  });
}

export function useDeleteInstanceMutation(pluginId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (instanceId: string) => pluginInstancesApi.remove(pluginId, instanceId),
    onSettled: () => {
      void readAgain(queryClient, queryKeys.pluginInstances(pluginId));
    },
  });
}

export function useEnginesQuery() {
  return useQuery({
    queryKey: queryKeys.engines,
    queryFn: pluginsApi.getEngines,
    staleTime: 60_000,
  });
}

export function useCurrentEngineQuery() {
  return useQuery({
    queryKey: queryKeys.currentEngine,
    queryFn: pluginsApi.getCurrentEngine,
    staleTime: 60_000,
  });
}

// ── Stats Queries ─────────────────────────────────────────────────────
// /stats/* is ADMIN-only; a non-admin key gets 403 → don't retry, let the UI fall back gracefully.

export function useStatsOverviewQuery(enabled = true) {
  return useQuery({
    queryKey: queryKeys.statsOverview,
    queryFn: statsApi.getOverview,
    staleTime: 30_000,
    retry: false,
    enabled,
  });
}

export function useStatsMessagesQuery(period: StatsPeriod) {
  return useQuery({
    queryKey: queryKeys.statsMessages(period),
    queryFn: () => statsApi.getMessages(period),
    staleTime: 30_000,
    retry: false,
  });
}
