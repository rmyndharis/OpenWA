import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, ArrowLeft, Loader2, Pencil, Play, Plus, Power, Save, Trash2, X } from 'lucide-react';
import type { Flow, FlowNodeData, FlowNodeType, WebhookFilters } from '../services/api';
import { FLOW_NODE_TYPES } from '../services/api';
import {
  useCreateFlowMutation,
  useDeleteFlowMutation,
  useFlowsQuery,
  useRotatorsQuery,
  useSessionsQuery,
  useSubmissionsQuery,
  useUpdateFlowMutation,
} from '../hooks/queries';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { useRole } from '../hooks/useRole';
import { useToast } from '../hooks/useToast';
import { PageHeader } from '../components/PageHeader';
import { QueryErrorNotice } from '../components/QueryErrorNotice';
import { Modal } from '../components/Modal';
import { ConditionsEditor } from '../components/ConditionsEditor';
import { FlowCanvas } from '../components/FlowCanvas';
import { FLOW_NODE_ICONS } from '../components/flowNodeIcons';
import { FlowSimulator } from '../components/FlowSimulator';
import {
  addNode,
  definitionFromGraph,
  extractErrorNodeId,
  graphFromDefinition,
  initialDefinition,
  parseExitKeywords,
  removeEdge,
  removeNode,
  triggerSummary,
  updateNodeData,
  validateGraph,
  FLOW_FORWARD_MAX_RECIPIENTS,
  FLOW_MAX_DELAY_SECONDS,
  FLOW_MAX_WAIT_MINUTES,
  FLOW_POLL_MAX_OPTIONS,
  FLOW_POLL_MIN_OPTIONS,
  type EditorGraph,
  type EditorNode,
  type GraphError,
} from '../utils/flowGraph';
import { forwardTextFromNumbers, parseForwardNumbers } from '../utils/sfcForms';
import './Flow.css';
import { formatDateTimeID } from '../utils/formatDateId';

interface FlowMetaState {
  name: string;
  priority: string;
  enabled: boolean;
  exitKeywordsText: string;
  exitMessage: string;
}

function metaFromFlow(flow: Flow): FlowMetaState {
  return {
    name: flow.name,
    priority: String(flow.priority),
    enabled: flow.enabled,
    exitKeywordsText: flow.exitKeywords.join(', '),
    exitMessage: flow.exitMessage ?? '',
  };
}

const str = (value: unknown): string => (typeof value === 'string' ? value : '');

export function FlowPage() {
  const { t } = useTranslation();
  useDocumentTitle(t('flow.title'));
  const { canWrite } = useRole();
  const toast = useToast();

  const [sessionId, setSessionId] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const [createName, setCreateName] = useState('');
  const [createError, setCreateError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Flow | null>(null);
  const [simulateTarget, setSimulateTarget] = useState<Flow | null>(null);

  // Editor state
  const [editingFlow, setEditingFlow] = useState<Flow | null>(null);
  const [graph, setGraph] = useState<EditorGraph>({ nodes: [], edges: [] });
  const [meta, setMeta] = useState<FlowMetaState>({
    name: '',
    priority: '0',
    enabled: true,
    exitKeywordsText: '',
    exitMessage: '',
  });
  const [savedSnapshot, setSavedSnapshot] = useState('');
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [graphErrors, setGraphErrors] = useState<GraphError[]>([]);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [highlightNodeId, setHighlightNodeId] = useState<string | null>(null);
  const [simulateOpen, setSimulateOpen] = useState(false);

  const sessionsQuery = useSessionsQuery();
  const sessions = useMemo(() => sessionsQuery.data ?? [], [sessionsQuery.data]);
  const flowsQuery = useFlowsQuery(sessionId, !!sessionId);
  const flows = useMemo(() => flowsQuery.data ?? [], [flowsQuery.data]);
  const rotatorsQuery = useRotatorsQuery();
  const rotators = useMemo(() => rotatorsQuery.data ?? [], [rotatorsQuery.data]);
  const submissionsQuery = useSubmissionsQuery(sessionId || undefined);
  const submissionForms = useMemo(
    () => (submissionsQuery.data ?? []).filter(form => !sessionId || form.sessionId === sessionId),
    [submissionsQuery.data, sessionId],
  );

  const createMutation = useCreateFlowMutation();
  const updateMutation = useUpdateFlowMutation();
  const deleteMutation = useDeleteFlowMutation();

  useEffect(() => {
    if (!sessionId && sessions.length > 0) setSessionId(sessions[0].id);
  }, [sessions, sessionId]);

  const actionFailed = (err: unknown) => {
    toast.error(
      t('flow.toasts.actionFailed', { message: err instanceof Error ? err.message : t('common.unknownError') }),
    );
  };

  const snapshotOf = (nextGraph: EditorGraph, nextMeta: FlowMetaState): string =>
    JSON.stringify({ meta: nextMeta, definition: definitionFromGraph(nextGraph) });

  const openEditor = (flow: Flow) => {
    const nextGraph = graphFromDefinition(flow.definition);
    const nextMeta = metaFromFlow(flow);
    setEditingFlow(flow);
    setGraph(nextGraph);
    setMeta(nextMeta);
    setSavedSnapshot(snapshotOf(nextGraph, nextMeta));
    setSelectedNodeId(nextGraph.nodes.find(node => node.type === 'start')?.id ?? null);
    setSelectedEdgeId(null);
    setGraphErrors([]);
    setSaveError(null);
    setHighlightNodeId(null);
    setSimulateOpen(false);
  };

  const closeEditor = () => {
    setEditingFlow(null);
    setSimulateOpen(false);
  };

  const dirty = editingFlow !== null && snapshotOf(graph, meta) !== savedSnapshot;

  const handleCreate = async (event: FormEvent) => {
    event.preventDefault();
    if (!canWrite || createMutation.isPending) return;
    if (createName.trim() === '') {
      setCreateError(t('flow.errors.nameRequired'));
      return;
    }
    setCreateError(null);
    try {
      const flow = await createMutation.mutateAsync({
        sessionId,
        name: createName.trim(),
        definition: initialDefinition(),
      });
      toast.success(t('flow.toasts.created'));
      setCreateOpen(false);
      setCreateName('');
      openEditor(flow);
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : t('common.unknownError'));
    }
  };

  const toggleEnabled = async (flow: Flow) => {
    try {
      await updateMutation.mutateAsync({ id: flow.id, sessionId: flow.sessionId, data: { enabled: !flow.enabled } });
      toast.success(t(flow.enabled ? 'flow.toasts.disabled' : 'flow.toasts.enabled'));
    } catch (err) {
      actionFailed(err);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    try {
      await deleteMutation.mutateAsync({ id: deleteTarget.id, sessionId: deleteTarget.sessionId });
      toast.success(t('flow.toasts.deleted'));
      setDeleteTarget(null);
    } catch (err) {
      actionFailed(err);
    }
  };

  /** Persist the editor; returns true when the saved definition is current. */
  const saveFlow = async (): Promise<boolean> => {
    if (!editingFlow || !canWrite || updateMutation.isPending) return false;
    if (meta.name.trim() === '') {
      setSaveError(t('flow.errors.nameRequired'));
      return false;
    }
    const priority = Number(meta.priority);
    if (!Number.isInteger(priority) || priority < -1000 || priority > 1000) {
      setSaveError(t('flow.errors.priorityRange'));
      return false;
    }
    const errors = validateGraph(graph);
    setGraphErrors(errors);
    if (errors.length > 0) {
      setSaveError(null);
      const firstNode = errors.find(error => error.nodeId)?.nodeId;
      if (firstNode) {
        setSelectedNodeId(firstNode);
        setHighlightNodeId(firstNode);
      }
      return false;
    }
    setSaveError(null);
    setHighlightNodeId(null);
    try {
      const saved = await updateMutation.mutateAsync({
        id: editingFlow.id,
        sessionId: editingFlow.sessionId,
        data: {
          name: meta.name.trim(),
          priority,
          enabled: meta.enabled,
          exitKeywords: parseExitKeywords(meta.exitKeywordsText),
          exitMessage: meta.exitMessage.trim() === '' ? null : meta.exitMessage,
          definition: definitionFromGraph(graph),
        },
      });
      const nextGraph = graphFromDefinition(saved.definition);
      const nextMeta = metaFromFlow(saved);
      setEditingFlow(saved);
      setGraph(nextGraph);
      setMeta(nextMeta);
      setSavedSnapshot(snapshotOf(nextGraph, nextMeta));
      toast.success(t('flow.toasts.updated'));
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : t('common.unknownError');
      setSaveError(message);
      const nodeId = extractErrorNodeId(message, graph);
      setHighlightNodeId(nodeId);
      if (nodeId) setSelectedNodeId(nodeId);
      return false;
    }
  };

  const patchNode = (nodeId: string, patch: Partial<FlowNodeData>) => {
    const node = graph.nodes.find(entry => entry.id === nodeId);
    if (!node) return;
    setGraph(updateNodeData(graph, nodeId, { ...node.data, ...patch }));
  };

  const replaceNodeData = (nodeId: string, data: FlowNodeData) => setGraph(updateNodeData(graph, nodeId, data));

  const handleAddNode = (type: FlowNodeType) => {
    const result = addNode(graph, type);
    if (result.nodeId) {
      setGraph(result.graph);
      setSelectedNodeId(result.nodeId);
      setSelectedEdgeId(null);
    }
  };

  const selectedNode = graph.nodes.find(node => node.id === selectedNodeId) ?? null;
  const selectedEdge = graph.edges.find(edge => edge.id === selectedEdgeId) ?? null;

  const triggerLabel = (flow: Flow): string => {
    const summary = triggerSummary(flow.definition);
    if (summary.kind === 'any') return t('flow.triggerAny');
    if (summary.kind === 'filters')
      return `${t('flow.triggerFiltersCount', { count: summary.conditions })}${summary.logic === 'or' ? ` · ${t('autoreply.logicOr')}` : ''}`;
    return t('flow.triggerNone');
  };

  if (sessionsQuery.isLoading) {
    return (
      <div className="flow-page flow-loading">
        <Loader2 className="animate-spin" size={32} />
      </div>
    );
  }

  // A failed GET /sessions is not "no devices": surface it with a retry (RISIKO-3.4).
  if (sessionsQuery.isError && sessions.length === 0) {
    return (
      <div className="flow-page">
        <PageHeader title={t('flow.title')} subtitle={t('flow.subtitle')} />
        <QueryErrorNotice message={t('common.sessionsLoadError')} onRetry={() => void sessionsQuery.refetch()} />
      </div>
    );
  }

  // ── Editor view ─────────────────────────────────────────────────────
  if (editingFlow) {
    return (
      <div className="flow-page">
        <PageHeader
          title={t('flow.editor.title', { name: editingFlow.name })}
          subtitle={t('flow.editor.subtitle')}
          actions={
            <>
              <button type="button" className="btn-secondary" onClick={closeEditor}>
                <ArrowLeft size={16} />
                {t('flow.editor.back')}
              </button>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => setSimulateOpen(open => !open)}
                aria-expanded={simulateOpen}
              >
                <Play size={16} />
                {t('flow.simulateAction')}
              </button>
              <button
                type="button"
                className="btn-primary"
                onClick={() => void saveFlow()}
                disabled={!canWrite || updateMutation.isPending}
              >
                {updateMutation.isPending ? <Loader2 size={16} className="animate-spin" /> : <Save size={16} />}
                {t('flow.editor.save')}
              </button>
            </>
          }
        />

        {dirty && (
          <p className="fl-dirty" role="status">
            {t('flow.editor.unsaved')}
          </p>
        )}

        <section className="fl-card">
          <div className="fl-grid meta">
            <div className="fl-field">
              <label htmlFor="fl-meta-name">{t('flow.name')}</label>
              <input
                id="fl-meta-name"
                value={meta.name}
                onChange={event => setMeta(current => ({ ...current, name: event.target.value }))}
                maxLength={100}
                disabled={!canWrite}
              />
            </div>
            <div className="fl-field">
              <label htmlFor="fl-meta-priority">{t('flow.priority')}</label>
              <input
                id="fl-meta-priority"
                type="number"
                min={-1000}
                max={1000}
                step={1}
                value={meta.priority}
                onChange={event => setMeta(current => ({ ...current, priority: event.target.value }))}
                disabled={!canWrite}
              />
              <p className="fl-hint">{t('flow.editor.priorityHint')}</p>
            </div>
            <div className="fl-field">
              <span className="fl-field-label">{t('flow.enabled')}</span>
              <label className="fl-toggle">
                <input
                  type="checkbox"
                  checked={meta.enabled}
                  onChange={event => setMeta(current => ({ ...current, enabled: event.target.checked }))}
                  disabled={!canWrite}
                />
                <span>{meta.enabled ? t('flow.enabledOn') : t('flow.enabledOff')}</span>
              </label>
            </div>
            <div className="fl-field">
              <label htmlFor="fl-meta-exit-keywords">{t('flow.editor.exitKeywords')}</label>
              <input
                id="fl-meta-exit-keywords"
                value={meta.exitKeywordsText}
                onChange={event => setMeta(current => ({ ...current, exitKeywordsText: event.target.value }))}
                placeholder={t('flow.editor.exitKeywordsPlaceholder')}
                disabled={!canWrite}
              />
              <p className="fl-hint">{t('flow.editor.exitKeywordsHint')}</p>
            </div>
            <div className="fl-field wide">
              <label htmlFor="fl-meta-exit-message">{t('flow.editor.exitMessage')}</label>
              <input
                id="fl-meta-exit-message"
                value={meta.exitMessage}
                onChange={event => setMeta(current => ({ ...current, exitMessage: event.target.value }))}
                placeholder={t('flow.editor.exitMessagePlaceholder')}
                maxLength={4096}
                disabled={!canWrite}
              />
            </div>
          </div>
        </section>

        {saveError && (
          <div className="fl-alert error" role="alert">
            <AlertTriangle size={18} />
            <span>{saveError}</span>
          </div>
        )}
        {graphErrors.length > 0 && (
          <div className="fl-alert error" role="alert">
            <AlertTriangle size={18} />
            <div>
              <p>{t('flow.editor.fixErrors')}</p>
              <ul className="fl-error-list">
                {graphErrors.map((error, index) => (
                  <li key={index}>
                    {error.nodeId ? (
                      <button
                        type="button"
                        className="fl-error-link"
                        onClick={() => {
                          setSelectedNodeId(error.nodeId ?? null);
                          setHighlightNodeId(error.nodeId ?? null);
                        }}
                      >
                        {t(`flow.errors.${error.key}`, { node: error.nodeId })}
                      </button>
                    ) : (
                      t(`flow.errors.${error.key}`)
                    )}
                  </li>
                ))}
              </ul>
            </div>
          </div>
        )}

        <div className="fl-editor-grid">
          <section className="fl-card fl-canvas-card">
            <div className="fl-palette" role="group" aria-label={t('flow.editor.palette')}>
              <span className="fl-field-label">{t('flow.editor.palette')}</span>
              <div className="fl-palette-buttons">
                {FLOW_NODE_TYPES.filter(type => type !== 'start').map(type => {
                  const Icon = FLOW_NODE_ICONS[type];
                  return (
                    <button
                      key={type}
                      type="button"
                      className="btn-secondary fl-palette-btn"
                      onClick={() => handleAddNode(type)}
                      disabled={!canWrite}
                    >
                      <Icon size={14} />
                      {t(`flow.nodeTypes.${type}`)}
                    </button>
                  );
                })}
              </div>
            </div>

            <FlowCanvas
              graph={graph}
              onChange={setGraph}
              selectedNodeId={selectedNodeId}
              onSelectNode={setSelectedNodeId}
              selectedEdgeId={selectedEdgeId}
              onSelectEdge={setSelectedEdgeId}
              highlightNodeId={highlightNodeId}
              disabled={!canWrite}
            />

            {selectedEdge && (
              <div className="fl-edge-bar">
                <span>
                  {t('flow.editor.selectedEdge', {
                    source: selectedEdge.source,
                    target: selectedEdge.target,
                    handle: selectedEdge.sourceHandle,
                  })}
                </span>
                <button
                  type="button"
                  className="btn-danger"
                  onClick={() => {
                    setGraph(removeEdge(graph, selectedEdge.id));
                    setSelectedEdgeId(null);
                  }}
                  disabled={!canWrite}
                >
                  <Trash2 size={16} />
                  {t('flow.editor.deleteEdge')}
                </button>
              </div>
            )}
          </section>

          <section className="fl-card fl-panel-card">
            {rotatorsQuery.isError && <QueryErrorNotice onRetry={() => void rotatorsQuery.refetch()} />}
            {submissionsQuery.isError && <QueryErrorNotice onRetry={() => void submissionsQuery.refetch()} />}
            {selectedNode ? (
              <NodePanel
                key={selectedNode.id}
                node={selectedNode}
                canWrite={canWrite}
                rotators={rotators}
                submissionForms={submissionForms}
                onPatch={patch => patchNode(selectedNode.id, patch)}
                onReplace={data => replaceNodeData(selectedNode.id, data)}
                onDelete={() => {
                  setGraph(removeNode(graph, selectedNode.id));
                  setSelectedNodeId(null);
                }}
              />
            ) : (
              <p className="fl-hint">{t('flow.editor.selectNode')}</p>
            )}
          </section>
        </div>

        {simulateOpen && (
          <section className="fl-card">
            <h2 className="fl-section-title">{t('flow.simulate.title')}</h2>
            <p className="fl-hint">{t('flow.simulate.subtitle')}</p>
            <FlowSimulator
              flowId={editingFlow.id}
              dirty={dirty}
              graphSignature={snapshotOf(graph, meta)}
              onBeforeRun={dirty ? saveFlow : undefined}
            />
          </section>
        )}
      </div>
    );
  }

  // ── List view ───────────────────────────────────────────────────────
  return (
    <div className="flow-page">
      <PageHeader
        title={t('flow.title')}
        subtitle={t('flow.subtitle')}
        actions={
          <button
            type="button"
            className="btn-primary"
            onClick={() => {
              setCreateError(null);
              setCreateOpen(true);
            }}
            disabled={!canWrite || !sessionId}
          >
            <Plus size={16} />
            {t('flow.newFlow')}
          </button>
        }
      />

      <section className="fl-card">
        <div className="fl-toolbar">
          <div className="fl-field">
            <label htmlFor="fl-session">{t('flow.device')}</label>
            <select id="fl-session" value={sessionId} onChange={event => setSessionId(event.target.value)}>
              <option value="">{t('flow.selectDevice')}</option>
              {sessions.map(session => (
                <option key={session.id} value={session.id}>
                  {session.name}
                </option>
              ))}
            </select>
          </div>
          <span className="fl-count">{flows.length}</span>
        </div>

        {sessions.length === 0 ? (
          <p className="fl-hint">{t('flow.noDevices')}</p>
        ) : !sessionId || flowsQuery.isLoading ? (
          <p className="fl-hint">{t('common.loading')}</p>
        ) : flowsQuery.isError ? (
          <div className="fl-alert error" role="alert">
            <AlertTriangle size={18} />
            <span>{flowsQuery.error instanceof Error ? flowsQuery.error.message : t('common.unknownError')}</span>
          </div>
        ) : flows.length === 0 ? (
          <>
            <p className="fl-hint">{t('flow.empty')}</p>
            <p className="fl-hint">{t('flow.emptyHint')}</p>
          </>
        ) : (
          <div className="fl-table-wrap">
            <table className="fl-table">
              <thead>
                <tr>
                  <th>{t('flow.name')}</th>
                  <th>{t('flow.trigger')}</th>
                  <th>{t('flow.priority')}</th>
                  <th>{t('flow.enabled')}</th>
                  <th>{t('flow.updated')}</th>
                  <th>{t('flow.actions')}</th>
                </tr>
              </thead>
              <tbody>
                {flows.map(flow => (
                  <tr key={flow.id}>
                    <td className="fl-name">{flow.name}</td>
                    <td>
                      <span className="fl-badge">{triggerLabel(flow)}</span>
                    </td>
                    <td>{flow.priority}</td>
                    <td>
                      <span className={`fl-badge ${flow.enabled ? 'on' : ''}`}>
                        {flow.enabled ? t('flow.enabledOn') : t('flow.enabledOff')}
                      </span>
                    </td>
                    <td>{formatDateTimeID(flow.updatedAt)}</td>
                    <td>
                      <div className="fl-inline-actions">
                        <button type="button" className="btn-secondary" onClick={() => openEditor(flow)}>
                          <Pencil size={16} />
                          {t('flow.edit')}
                        </button>
                        <button type="button" className="btn-secondary" onClick={() => setSimulateTarget(flow)}>
                          <Play size={16} />
                          {t('flow.simulateAction')}
                        </button>
                        <button
                          type="button"
                          className="btn-secondary"
                          onClick={() => void toggleEnabled(flow)}
                          disabled={!canWrite || updateMutation.isPending}
                        >
                          <Power size={16} />
                          {flow.enabled ? t('flow.disable') : t('flow.enable')}
                        </button>
                        <button
                          type="button"
                          className="btn-danger"
                          onClick={() => setDeleteTarget(flow)}
                          disabled={!canWrite}
                          aria-label={`${t('common.delete')} ${flow.name}`}
                        >
                          <Trash2 size={16} />
                          {t('common.delete')}
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {createOpen && (
        <Modal
          open
          onClose={() => setCreateOpen(false)}
          title={t('flow.createTitle')}
          className="modal-sm"
          closeLabel={t('common.close')}
          footer={
            <>
              <button type="button" className="btn-secondary" onClick={() => setCreateOpen(false)}>
                {t('common.cancel')}
              </button>
              <button
                type="submit"
                form="fl-create-form"
                className="btn-primary"
                disabled={!canWrite || createMutation.isPending}
              >
                {createMutation.isPending ? <Loader2 size={16} className="animate-spin" /> : <Plus size={16} />}
                {t('flow.create')}
              </button>
            </>
          }
        >
          <form id="fl-create-form" className="fl-form" onSubmit={handleCreate}>
            {createError && (
              <div className="fl-alert error" role="alert">
                <AlertTriangle size={18} />
                <span>{createError}</span>
              </div>
            )}
            <div className="fl-field">
              <label htmlFor="fl-create-name">{t('flow.name')}</label>
              <input
                id="fl-create-name"
                value={createName}
                onChange={event => setCreateName(event.target.value)}
                placeholder={t('flow.namePlaceholder')}
                maxLength={100}
                disabled={!canWrite}
              />
              <p className="fl-hint">{t('flow.createHint')}</p>
            </div>
          </form>
        </Modal>
      )}

      {simulateTarget && (
        <Modal
          open
          onClose={() => setSimulateTarget(null)}
          title={t('flow.simulate.titleFor', { name: simulateTarget.name })}
          className="sfc-modal-lg"
          closeLabel={t('common.close')}
          footer={
            <button type="button" className="btn-secondary" onClick={() => setSimulateTarget(null)}>
              {t('common.close')}
            </button>
          }
        >
          <FlowSimulator flowId={simulateTarget.id} />
        </Modal>
      )}

      {deleteTarget && (
        <Modal
          open
          onClose={() => setDeleteTarget(null)}
          title={t('flow.deleteTitle')}
          className="modal-sm"
          closeLabel={t('common.close')}
          footer={
            <>
              <button type="button" className="btn-secondary" onClick={() => setDeleteTarget(null)}>
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className="btn-danger"
                onClick={() => void handleDelete()}
                disabled={deleteMutation.isPending}
              >
                {deleteMutation.isPending ? <Loader2 size={16} className="animate-spin" /> : <Trash2 size={16} />}
                {t('common.delete')}
              </button>
            </>
          }
        >
          <p>{t('flow.deleteConfirm', { name: deleteTarget.name })}</p>
        </Modal>
      )}
    </div>
  );
}

// ── Node property panel ───────────────────────────────────────────────

interface NodePanelProps {
  node: EditorNode;
  canWrite: boolean;
  rotators: { id: string; name: string }[];
  submissionForms: { id: string; name: string }[];
  onPatch: (patch: Partial<FlowNodeData>) => void;
  onReplace: (data: FlowNodeData) => void;
  onDelete: () => void;
}

function NodePanel({ node, canWrite, rotators, submissionForms, onPatch, onReplace, onDelete }: NodePanelProps) {
  const { t } = useTranslation();
  const data = node.data;
  const idPrefix = `fl-node-${node.id}`;
  const Icon = FLOW_NODE_ICONS[node.type];

  const setFilters = (filters: WebhookFilters | null) => {
    const next = { ...data };
    if (filters) next.filters = filters;
    else delete next.filters;
    onReplace(next);
  };

  return (
    <div className="fl-panel">
      <div className="fl-panel-head">
        <Icon size={18} />
        <div>
          <h2 className="fl-section-title">{t(`flow.nodeTypes.${node.type}`)}</h2>
          <span className="fl-node-id-label">{node.id}</span>
        </div>
        {node.type !== 'start' && (
          <button type="button" className="btn-danger fl-panel-delete" onClick={onDelete} disabled={!canWrite}>
            <Trash2 size={16} />
            {t('flow.editor.deleteNode')}
          </button>
        )}
      </div>

      {node.type === 'start' && (
        <>
          <label className="fl-toggle">
            <input
              type="checkbox"
              checked={data.anyMessage === true}
              onChange={event => {
                if (event.target.checked) onReplace({ anyMessage: true });
                else onReplace({ filters: (data.filters as WebhookFilters | undefined) ?? { conditions: [] } });
              }}
              disabled={!canWrite}
            />
            <span>{t('flow.panel.anyMessage')}</span>
          </label>
          <p className="fl-hint">{t('flow.panel.anyMessageHint')}</p>
          {data.anyMessage !== true && (
            <ConditionsEditor
              key={`${node.id}-start`}
              filters={data.filters as WebhookFilters | undefined}
              onChange={setFilters}
              disabled={!canWrite}
              idPrefix={`${idPrefix}-start`}
              requireOne
              hint={t('flow.panel.conditionsHint')}
            />
          )}
        </>
      )}

      {node.type === 'send_text' && (
        <div className="fl-field">
          <label htmlFor={`${idPrefix}-text`}>{t('flow.panel.text')}</label>
          <textarea
            id={`${idPrefix}-text`}
            value={str(data.text)}
            onChange={event => onPatch({ text: event.target.value })}
            placeholder={t('flow.panel.textPlaceholder')}
            maxLength={4096}
            rows={5}
            disabled={!canWrite}
          />
          <p className="fl-hint">{t('flow.panel.variablesHint')}</p>
        </div>
      )}

      {node.type === 'send_poll' && (
        <PollFields node={node} canWrite={canWrite} onPatch={onPatch} idPrefix={idPrefix} />
      )}

      {node.type === 'wait_reply' && (
        <>
          <div className="fl-field">
            <label htmlFor={`${idPrefix}-variable`}>{t('flow.panel.variable')}</label>
            <input
              id={`${idPrefix}-variable`}
              value={str(data.variable)}
              onChange={event => onPatch({ variable: event.target.value })}
              placeholder={t('flow.panel.variablePlaceholder')}
              maxLength={50}
              disabled={!canWrite}
            />
            <p className="fl-hint">{t('flow.panel.variableHint')}</p>
          </div>
          <div className="fl-field">
            <label htmlFor={`${idPrefix}-timeout`}>{t('flow.panel.timeoutMinutes')}</label>
            <input
              id={`${idPrefix}-timeout`}
              type="number"
              min={1}
              max={FLOW_MAX_WAIT_MINUTES}
              step={1}
              value={typeof data.timeoutMinutes === 'number' ? data.timeoutMinutes : ''}
              onChange={event => {
                const value = event.target.value;
                onPatch({ timeoutMinutes: value === '' ? undefined : Number(value) });
              }}
              placeholder={t('flow.panel.timeoutPlaceholder')}
              disabled={!canWrite}
            />
            <p className="fl-hint">{t('flow.panel.timeoutHint')}</p>
          </div>
        </>
      )}

      {node.type === 'condition' && (
        <>
          <div className="fl-field">
            <label htmlFor={`${idPrefix}-kind`}>{t('flow.panel.conditionKind')}</label>
            <select
              id={`${idPrefix}-kind`}
              value={str(data.kind) || 'variable'}
              onChange={event => {
                const kind = event.target.value;
                if (kind === 'keyword') onReplace({ kind, filters: { conditions: [] } });
                else if (kind === 'poll_choice') onReplace({ kind, operator: 'equals', value: '' });
                else onReplace({ kind, variable: '', operator: 'equals', value: '' });
              }}
              disabled={!canWrite}
            >
              <option value="variable">{t('flow.panel.kindVariable')}</option>
              <option value="keyword">{t('flow.panel.kindKeyword')}</option>
              <option value="poll_choice">{t('flow.panel.kindPollChoice')}</option>
            </select>
          </div>
          {data.kind === 'variable' && (
            <>
              <div className="fl-field">
                <label htmlFor={`${idPrefix}-variable`}>{t('flow.panel.variable')}</label>
                <input
                  id={`${idPrefix}-variable`}
                  value={str(data.variable)}
                  onChange={event => onPatch({ variable: event.target.value })}
                  placeholder={t('flow.panel.variablePlaceholder')}
                  maxLength={50}
                  disabled={!canWrite}
                />
              </div>
              <OperatorAndValue node={node} canWrite={canWrite} onPatch={onPatch} idPrefix={idPrefix} />
            </>
          )}
          {data.kind === 'keyword' && (
            <ConditionsEditor
              key={`${node.id}-keyword`}
              filters={data.filters as WebhookFilters | undefined}
              onChange={setFilters}
              disabled={!canWrite}
              idPrefix={`${idPrefix}-keyword`}
              requireOne
              hint={t('flow.panel.conditionsHint')}
            />
          )}
          {data.kind === 'poll_choice' && (
            <OperatorAndValue node={node} canWrite={canWrite} onPatch={onPatch} idPrefix={idPrefix} />
          )}
          <p className="fl-hint">{t('flow.panel.conditionEdgesHint')}</p>
        </>
      )}

      {node.type === 'delay' && (
        <div className="fl-field">
          <label htmlFor={`${idPrefix}-seconds`}>{t('flow.panel.delaySeconds')}</label>
          <input
            id={`${idPrefix}-seconds`}
            type="number"
            min={1}
            max={FLOW_MAX_DELAY_SECONDS}
            step={1}
            value={typeof data.seconds === 'number' ? data.seconds : ''}
            onChange={event => onPatch({ seconds: event.target.value === '' ? 0 : Number(event.target.value) })}
            disabled={!canWrite}
          />
          <p className="fl-hint">{t('flow.panel.delayHint')}</p>
        </div>
      )}

      {node.type === 'set_variable' && (
        <>
          <div className="fl-field">
            <label htmlFor={`${idPrefix}-variable`}>{t('flow.panel.variable')}</label>
            <input
              id={`${idPrefix}-variable`}
              value={str(data.variable)}
              onChange={event => onPatch({ variable: event.target.value })}
              placeholder={t('flow.panel.variablePlaceholder')}
              maxLength={50}
              disabled={!canWrite}
            />
          </div>
          <div className="fl-field">
            <label htmlFor={`${idPrefix}-value`}>{t('flow.panel.value')}</label>
            <input
              id={`${idPrefix}-value`}
              value={str(data.value)}
              onChange={event => onPatch({ value: event.target.value })}
              placeholder={t('flow.panel.valuePlaceholder')}
              disabled={!canWrite}
            />
            <p className="fl-hint">{t('flow.panel.variablesHint')}</p>
          </div>
        </>
      )}

      {node.type === 'forward' && (
        <>
          <ForwardRecipientsField node={node} canWrite={canWrite} onPatch={onPatch} idPrefix={idPrefix} />
          <div className="fl-field">
            <label htmlFor={`${idPrefix}-rotator`}>{t('flow.panel.rotatorPool')}</label>
            <select
              id={`${idPrefix}-rotator`}
              value={str(data.rotatorPoolId)}
              onChange={event => onPatch({ rotatorPoolId: event.target.value || undefined })}
              disabled={!canWrite}
            >
              <option value="">{t('flow.panel.noRotatorPool')}</option>
              {rotators.map(pool => (
                <option key={pool.id} value={pool.id}>
                  {pool.name}
                </option>
              ))}
            </select>
            <p className="fl-hint">{t('flow.panel.forwardHint')}</p>
          </div>
        </>
      )}

      {node.type === 'ai_reply' && (
        <>
          <div className="fl-field">
            <label htmlFor={`${idPrefix}-question-variable`}>{t('flow.panel.questionVariable')}</label>
            <input
              id={`${idPrefix}-question-variable`}
              value={str(data.questionVariable)}
              onChange={event => onPatch({ questionVariable: event.target.value || undefined })}
              placeholder={t('flow.panel.questionVariablePlaceholder')}
              maxLength={50}
              disabled={!canWrite}
            />
            <p className="fl-hint">{t('flow.panel.questionVariableHint')}</p>
          </div>
          <div className="fl-field">
            <label htmlFor={`${idPrefix}-output-variable`}>{t('flow.panel.outputVariable')}</label>
            <input
              id={`${idPrefix}-output-variable`}
              value={str(data.outputVariable)}
              onChange={event => onPatch({ outputVariable: event.target.value || undefined })}
              placeholder={t('flow.panel.outputVariablePlaceholder')}
              maxLength={50}
              disabled={!canWrite}
            />
            <p className="fl-hint">{t('flow.panel.outputVariableHint')}</p>
          </div>
        </>
      )}

      {node.type === 'start_submission' && (
        <div className="fl-field">
          <label htmlFor={`${idPrefix}-form`}>{t('flow.panel.submissionForm')}</label>
          <select
            id={`${idPrefix}-form`}
            value={str(data.formId)}
            onChange={event => onPatch({ formId: event.target.value })}
            disabled={!canWrite}
          >
            <option value="">{t('flow.panel.selectSubmissionForm')}</option>
            {submissionForms.map(form => (
              <option key={form.id} value={form.id}>
                {form.name}
              </option>
            ))}
          </select>
          {submissionForms.length === 0 && <p className="fl-hint">{t('flow.panel.noSubmissionForms')}</p>}
          <p className="fl-hint">{t('flow.panel.submissionHint')}</p>
        </div>
      )}

      {node.type === 'end' && <p className="fl-hint">{t('flow.panel.endHint')}</p>}
    </div>
  );
}

interface NodeFieldProps {
  node: EditorNode;
  canWrite: boolean;
  onPatch: (patch: Partial<FlowNodeData>) => void;
  idPrefix: string;
}

function OperatorAndValue({ node, canWrite, onPatch, idPrefix }: NodeFieldProps) {
  const { t } = useTranslation();
  const data = node.data;
  return (
    <>
      <div className="fl-field">
        <label htmlFor={`${idPrefix}-operator`}>{t('flow.panel.operator')}</label>
        <select
          id={`${idPrefix}-operator`}
          value={str(data.operator) || 'equals'}
          onChange={event => onPatch({ operator: event.target.value })}
          disabled={!canWrite}
        >
          <option value="equals">{t('flow.panel.operatorEquals')}</option>
          <option value="contains">{t('flow.panel.operatorContains')}</option>
        </select>
      </div>
      <div className="fl-field">
        <label htmlFor={`${idPrefix}-value`}>{t('flow.panel.value')}</label>
        <input
          id={`${idPrefix}-value`}
          value={str(data.value)}
          onChange={event => onPatch({ value: event.target.value })}
          placeholder={t('flow.panel.valuePlaceholder')}
          disabled={!canWrite}
        />
      </div>
      <label className="fl-toggle">
        <input
          type="checkbox"
          checked={data.caseSensitive === true}
          onChange={event => onPatch({ caseSensitive: event.target.checked || undefined })}
          disabled={!canWrite}
        />
        <span>{t('autoreply.conditions.caseSensitive')}</span>
      </label>
    </>
  );
}

function PollFields({ node, canWrite, onPatch, idPrefix }: NodeFieldProps) {
  const { t } = useTranslation();
  const data = node.data;
  const options = Array.isArray(data.options) ? (data.options as string[]) : ['', ''];
  return (
    <>
      <div className="fl-field">
        <label htmlFor={`${idPrefix}-poll-name`}>{t('flow.panel.pollName')}</label>
        <input
          id={`${idPrefix}-poll-name`}
          value={str(data.name)}
          onChange={event => onPatch({ name: event.target.value })}
          placeholder={t('flow.panel.pollNamePlaceholder')}
          maxLength={255}
          disabled={!canWrite}
        />
      </div>
      <div className="fl-field">
        <span className="fl-field-label">{t('flow.panel.pollOptions')}</span>
        <div className="fl-options">
          {options.map((option, index) => (
            <div key={index} className="fl-option-row">
              <input
                value={option}
                onChange={event =>
                  onPatch({ options: options.map((entry, i) => (i === index ? event.target.value : entry)) })
                }
                placeholder={t('flow.panel.pollOptionPlaceholder', { index: index + 1 })}
                aria-label={`${t('flow.panel.pollOption')} ${index + 1}`}
                maxLength={100}
                disabled={!canWrite}
              />
              <button
                type="button"
                className="btn-icon"
                onClick={() => onPatch({ options: options.filter((_, i) => i !== index) })}
                disabled={!canWrite || options.length <= FLOW_POLL_MIN_OPTIONS}
                aria-label={`${t('flow.panel.removePollOption')} ${index + 1}`}
              >
                <X size={16} />
              </button>
            </div>
          ))}
        </div>
        <button
          type="button"
          className="btn-secondary fl-add"
          onClick={() => onPatch({ options: [...options, ''] })}
          disabled={!canWrite || options.length >= FLOW_POLL_MAX_OPTIONS}
        >
          <Plus size={16} />
          {t('flow.panel.addPollOption')}
        </button>
        <p className="fl-hint">{t('flow.panel.pollOptionsHint')}</p>
      </div>
      <label className="fl-toggle">
        <input
          type="checkbox"
          checked={data.allowMultipleAnswers === true}
          onChange={event => onPatch({ allowMultipleAnswers: event.target.checked })}
          disabled={!canWrite}
        />
        <span>{t('flow.panel.allowMultipleAnswers')}</span>
      </label>
    </>
  );
}

function ForwardRecipientsField({ node, canWrite, onPatch, idPrefix }: NodeFieldProps) {
  const { t } = useTranslation();
  const stored = Array.isArray(node.data.recipients) ? (node.data.recipients as string[]) : [];
  const [text, setText] = useState(() => forwardTextFromNumbers(stored));
  const parsed = parseForwardNumbers(text);
  return (
    <div className="fl-field">
      <label htmlFor={`${idPrefix}-recipients`}>{t('flow.panel.recipients')}</label>
      <textarea
        id={`${idPrefix}-recipients`}
        value={text}
        onChange={event => {
          setText(event.target.value);
          onPatch({ recipients: parseForwardNumbers(event.target.value) });
        }}
        placeholder={t('flow.panel.recipientsPlaceholder')}
        rows={3}
        disabled={!canWrite}
      />
      <p className="fl-hint">
        {t('flow.panel.recipientsHint', { count: parsed.length, max: FLOW_FORWARD_MAX_RECIPIENTS })}
      </p>
    </div>
  );
}
