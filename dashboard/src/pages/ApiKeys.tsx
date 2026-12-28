import { useState, useEffect, useMemo, useRef, useContext, useCallback, type RefObject } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import {
  useTable,
  tableFeatures,
  createColumnHelper,
  createCoreRowModel,
  columnVisibilityFeature,
  flexRender,
  type ColumnVisibilityState,
} from '@tanstack/react-table';
import {
  Plus,
  Copy,
  RefreshCw,
  Trash2,
  Loader2,
  Check,
  KeyRound,
  AlertTriangle,
  AlertCircle,
  Pencil,
  Search,
} from 'lucide-react';
import { API_KEY_CAPABILITIES, type ApiKey, type ApiKeyCapability } from '../services/api';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import {
  useApiKeysQuery,
  useCreateApiKeyMutation,
  useDeleteApiKeyMutation,
  useRevokeApiKeyMutation,
  useSessionsQuery,
  useUpdateApiKeyMutation,
} from '../hooks/queries';
import { PageHeader } from '../components/PageHeader';
import { Modal } from '../components/Modal';
import { SessionScopePicker } from '../components/SessionScopePicker';
import { useToast } from '../hooks/useToast';
import { RoleContext, useDeniedPermissions } from '../hooks/useRole';
import { getActiveApiKeyId } from '../utils/authLifecycle';
import { copyToClipboard } from '../utils/clipboard';
import { captionLength } from '../utils/bulkMedia';
import {
  apiKeyDraft,
  apiKeyPatch,
  canScopeSessions,
  invalidChatEntry,
  ALLOWED_CHATS_MAX,
  ALLOWED_IPS_MAX,
  ALLOWED_SESSIONS_MAX,
  invalidIpEntry,
  invalidSessionEntry,
  ipFence,
  isExpired,
  normalizeChatScope,
  parseScopeList,
  sameSessionScope,
  sessionIdLabel,
  sessionScopeNames,
  toDateTimeLocal,
  type ApiKeyDraft,
} from '../utils/sessionScope';
import { wordReadError } from '../utils/timeoutText';
import './ApiKeys.css';

const roleNames = ['admin', 'operator', 'viewer'] as const;

const CAPABILITY_GROUPS = Object.entries(
  API_KEY_CAPABILITIES.reduce<Record<string, ApiKeyCapability[]>>((groups, capability) => {
    const namespace = capability.split(':', 1)[0];
    (groups[namespace] ??= []).push(capability);
    return groups;
  }, {}),
);

const emptyKeyForm = {
  name: '',
  role: 'operator',
  allowedSessions: [] as string[],
  ips: '',
  chats: '',
  deniedPermissions: [] as ApiKeyCapability[],
  expires: '',
};

const keyFormWithInheritedPermissions = (permissions: readonly ApiKeyCapability[]) => ({
  ...emptyKeyForm,
  deniedPermissions: [...permissions],
});

// What the gateway lists for the key seeded from API_MASTER_KEY: its first characters are secret, so none is shown.
const MASTER_KEY_PREFIX = '(master key)';

// The first IP or chat line the gateway would refuse, so the form can name it instead of the bare
// "Bad Request" a production gateway answers with. On an edit, a list left as stored is not sent (see
// apiKeyPatch), so an entry saved before the gateway checked it does not block an unrelated change.
interface LimitErrors {
  ip: string | null;
  /** The first IP line outside the signed-in key's own list, which the gateway holds a restricted admin's keys to. */
  ipOutside: string | null;
  chat: string | null;
  /** How many chats were listed, when that is more than the gateway takes. */
  chatCount: number | null;
  ipCount: number | null;
  sessionCount: number | null;
  /** The first session id the gateway would refuse, as a key written before it checked can hold. */
  session: string | null;
}

function limitErrors(
  role: string,
  ips: string,
  chats: string,
  sessions: string[],
  withinOwnList?: (entry: string) => boolean,
  stored?: Pick<ApiKey, 'allowedIps' | 'allowedChats' | 'allowedSessions'>,
): LimitErrors {
  const ipList = parseScopeList(ips);
  const chatList = normalizeChatScope(chats);
  const unchanged = (list: string[], storedList: string[] | undefined) =>
    !!stored && sameSessionScope(list, storedList ?? []);
  const checksChats = canScopeSessions(role) && !unchanged(chatList, stored?.allowedChats);
  const checksSessions = canScopeSessions(role) && !unchanged(sessions, stored?.allowedSessions);
  const checksIps = !unchanged(ipList, stored?.allowedIps);
  const invalidIp = checksIps ? invalidIpEntry(ipList) : null;
  return {
    ip: invalidIp,
    ipOutside:
      checksIps && invalidIp === null && withinOwnList ? (ipList.find(entry => !withinOwnList(entry)) ?? null) : null,
    chat: checksChats ? invalidChatEntry(chatList) : null,
    chatCount: checksChats && chatList.length > ALLOWED_CHATS_MAX ? chatList.length : null,
    ipCount: checksIps && ipList.length > ALLOWED_IPS_MAX ? ipList.length : null,
    sessionCount: checksSessions && sessions.length > ALLOWED_SESSIONS_MAX ? sessions.length : null,
    session: checksSessions ? invalidSessionEntry(sessions) : null,
  };
}

/** Each check passed, so the gateway takes the form as it stands. */
const withinLimits = (errors: LimitErrors) => Object.values(errors).every(error => error === null);

// The latest expiry the gateway takes: `limit`, the signed-in key's own expiry when it holds a key to it, else
// one in the year 9999, as a UTC year past it serializes with a six-digit year that it refuses. West of UTC that
// is earlier than 9999-12-31T23:59 local. East of it the UTC cap falls in the local year 10000, which new Date()
// cannot parse, so the local cap (still in 9999 UTC) is kept.
function expiryMax(limit?: string | null): string {
  const cap = toDateTimeLocal(limit || '9999-12-31T23:59:00.000Z');
  return /^\d{4}-/.test(cap) ? cap : '9999-12-31T23:59';
}

// IP, chat and expiry limits shared by the create and edit modals. Chats are offered only where
// sessions are: admin keys stay unscoped in the dashboard.
function KeyLimitFields({
  idPrefix,
  role,
  ips,
  chats,
  deniedPermissions,
  unknownPermissions = [],
  expires,
  errors,
  onChange,
  disabled,
  lockedPermissions = [],
  lockAllCapabilities = false,
  expiresRef,
  ipsHint,
  expiryHint,
  keepsExpiry = false,
  expiryLimit,
}: {
  idPrefix: string;
  role: string;
  ips: string;
  chats: string;
  deniedPermissions: ApiKeyCapability[];
  /** Stored names this release does not know, which block the key from everything until the list is replaced. */
  unknownPermissions?: readonly string[];
  expires: string;
  errors: LimitErrors;
  onChange: (patch: { ips?: string; chats?: string; deniedPermissions?: ApiKeyCapability[]; expires?: string }) => void;
  disabled?: boolean;
  lockedPermissions?: readonly ApiKeyCapability[];
  lockAllCapabilities?: boolean;
  expiresRef: RefObject<HTMLInputElement | null>;
  /** Shown in place of the default IP and expiry hints, which say an empty field leaves the key unlimited. */
  ipsHint?: string;
  expiryHint?: string;
  /** The key's expiry may be changed but not removed: the gateway refuses an update that clears it. */
  keepsExpiry?: boolean;
  /** The signed-in key's own expiry, which a key it creates or changes may not pass. */
  expiryLimit?: string | null;
}) {
  const { t } = useTranslation();
  // A datetime-local with a blank segment reports value '', like an empty field, so only badInput says
  // there are leftover segments to clear.
  const [partialExpiry, setPartialExpiry] = useState(false);
  const [capabilityExpanded, setCapabilityExpanded] = useState(() => deniedPermissions.length > 0);
  const [capabilityQuery, setCapabilityQuery] = useState('');
  const normalizedCapabilityQuery = capabilityQuery.trim().toLocaleLowerCase();
  const matchingCapabilities = normalizedCapabilityQuery
    ? API_KEY_CAPABILITIES.filter(capability => capability.toLocaleLowerCase().includes(normalizedCapabilityQuery))
    : [];
  const renderCapability = (capability: ApiKeyCapability) => (
    <label
      key={capability}
      className="permission-option"
      title={lockedPermissions.includes(capability) ? t('apiKeys.capabilities.inherited') : undefined}
    >
      <input
        type="checkbox"
        checked={deniedPermissions.includes(capability)}
        disabled={disabled || lockAllCapabilities || lockedPermissions.includes(capability)}
        onChange={() =>
          onChange({
            deniedPermissions: deniedPermissions.includes(capability)
              ? deniedPermissions.filter(entry => entry !== capability)
              : [...deniedPermissions, capability],
          })
        }
      />
      <code>{capability}</code>
    </label>
  );
  const setCapabilityGroup = (capabilities: ApiKeyCapability[], blocked: boolean) => {
    const group = new Set(capabilities);
    onChange({
      deniedPermissions: blocked
        ? API_KEY_CAPABILITIES.filter(capability => group.has(capability) || deniedPermissions.includes(capability))
        : deniedPermissions.filter(capability => !group.has(capability) || lockedPermissions.includes(capability)),
    });
  };
  const lidHintId = normalizeChatScope(chats).some(entry => /@lid$/i.test(entry)) ? `${idPrefix}-chats-lid` : undefined;
  return (
    <>
      {/* Both forms place the session picker right above these fields. */}
      {errors.sessionCount !== null && (
        <span className="key-field-hint error" role="alert">
          {t('apiKeys.sessions.tooMany', { count: errors.sessionCount, max: ALLOWED_SESSIONS_MAX })}
        </span>
      )}
      {errors.session !== null && (
        <span className="key-field-hint error" role="alert">
          {t('apiKeys.sessions.invalid', { value: sessionIdLabel(errors.session) })}
        </span>
      )}
      <div className="access-scope-field key-permissions-field">
        <span className="access-scope-label">
          {t('apiKeys.capabilities.accessLabel')} ({t('common.optional')})
        </span>
        {unknownPermissions.length > 0 && (
          <span className="key-field-hint" role="note">
            {t('apiKeys.capabilities.unknownStored', { names: unknownPermissions.join(', ') })}
          </span>
        )}
        <details
          className="access-scope-picker key-permissions"
          open={capabilityExpanded}
          onToggle={event => setCapabilityExpanded(event.currentTarget.open)}
        >
          <summary className="access-scope-summary">
            <span>{t('apiKeys.capabilities.label')}</span>
            <span className="access-scope-count">
              {t('apiKeys.restrictions.capabilities', { count: deniedPermissions.length })}
            </span>
          </summary>
          <div className="access-scope-content">
            <div className="permission-toolbar">
              <span className="key-field-hint">{t('apiKeys.capabilities.hint')}</span>
              <label className="permission-search">
                <Search size={14} aria-hidden="true" />
                <input
                  type="search"
                  value={capabilityQuery}
                  disabled={disabled}
                  aria-label={`${t('common.search')} ${t('apiKeys.capabilities.label')}`}
                  placeholder={t('common.search')}
                  onChange={event => setCapabilityQuery(event.target.value)}
                />
              </label>
            </div>
            {(lockAllCapabilities || lockedPermissions.length > 0) && (
              <span className="key-field-hint" role="note">
                {t(lockAllCapabilities ? 'apiKeys.capabilities.selfLocked' : 'apiKeys.capabilities.inherited')}
              </span>
            )}
            {normalizedCapabilityQuery ? (
              <div className="permission-options permission-search-results">
                {matchingCapabilities.map(renderCapability)}
              </div>
            ) : (
              <div className="permission-groups">
                {CAPABILITY_GROUPS.map(([namespace, capabilities]) => {
                  const blockedCount = capabilities.filter(capability => deniedPermissions.includes(capability)).length;
                  return (
                    <details key={namespace} className="permission-group">
                      <summary>
                        <code>{namespace}</code>
                        <span>{t('apiKeys.restrictions.capabilities', { count: blockedCount })}</span>
                      </summary>
                      <div className="permission-group-content">
                        <button
                          type="button"
                          className="permission-group-action"
                          disabled={disabled || lockAllCapabilities}
                          onClick={() => setCapabilityGroup(capabilities, blockedCount !== capabilities.length)}
                        >
                          {t(
                            blockedCount === capabilities.length
                              ? 'apiKeys.capabilities.clearAll'
                              : 'apiKeys.capabilities.blockAll',
                          )}
                        </button>
                        <div className="permission-options">{capabilities.map(renderCapability)}</div>
                      </div>
                    </details>
                  );
                })}
              </div>
            )}
          </div>
        </details>
      </div>
      <label htmlFor={`${idPrefix}-ips`}>{t('apiKeys.ips.label')}</label>
      <textarea
        id={`${idPrefix}-ips`}
        rows={2}
        spellCheck={false}
        value={ips}
        disabled={disabled}
        onChange={e => onChange({ ips: e.target.value })}
      />
      {errors.ip !== null && (
        <span className="key-field-hint error" role="alert">
          {t('apiKeys.ips.invalid', { value: errors.ip })}
        </span>
      )}
      {errors.ipCount !== null && (
        <span className="key-field-hint error" role="alert">
          {t('apiKeys.ips.tooMany', { count: errors.ipCount, max: ALLOWED_IPS_MAX })}
        </span>
      )}
      {errors.ipOutside !== null && (
        <span className="key-field-hint error" role="alert">
          {t('apiKeys.ips.outsideOwn', { value: errors.ipOutside })}
        </span>
      )}
      <span className="key-field-hint">{ipsHint ?? t('apiKeys.ips.hint')}</span>
      {canScopeSessions(role) && (
        <>
          <label htmlFor={`${idPrefix}-chats`}>{t('apiKeys.chats.label')}</label>
          <textarea
            id={`${idPrefix}-chats`}
            rows={2}
            spellCheck={false}
            value={chats}
            disabled={disabled}
            aria-describedby={lidHintId}
            onChange={e => onChange({ chats: e.target.value })}
          />
          {errors.chat !== null && (
            <span className="key-field-hint error" role="alert">
              {t('apiKeys.chats.invalid', { value: errors.chat })}
            </span>
          )}
          {errors.chatCount !== null && (
            <span className="key-field-hint error" role="alert">
              {t('apiKeys.chats.tooMany', { count: errors.chatCount, max: ALLOWED_CHATS_MAX })}
            </span>
          )}
          <span className="key-field-hint">{t('apiKeys.chats.hint')}</span>
          {lidHintId && (
            <span id={lidHintId} className="key-field-hint">
              {t('apiKeys.chats.lidHint')}
            </span>
          )}
        </>
      )}
      <label htmlFor={`${idPrefix}-expires`}>{t('apiKeys.expiry.label')}</label>
      <div className="key-expiry-row">
        <input
          id={`${idPrefix}-expires`}
          ref={expiresRef}
          type="datetime-local"
          max={expiryMax(expiryLimit)}
          value={expires}
          disabled={disabled}
          onChange={e => {
            setPartialExpiry(e.target.validity.badInput);
            onChange({ expires: e.target.value });
          }}
          // A partial date typed into an empty field leaves the value at '' and fires no change, so
          // badInput is read again when focus leaves the field (clicking Create or Save does that).
          onBlur={e => setPartialExpiry(e.currentTarget.validity.badInput)}
        />
        {!keepsExpiry && (expires || partialExpiry) && (
          <button
            type="button"
            className="btn-secondary"
            disabled={disabled}
            onClick={() => {
              // With the state already '', React writes nothing to the input, so the segments are
              // wiped here.
              if (expiresRef.current) expiresRef.current.value = '';
              setPartialExpiry(false);
              onChange({ expires: '' });
            }}
          >
            {t('apiKeys.expiry.clear')}
          </button>
        )}
      </div>
      <span className="key-field-hint">{expiryHint ?? t('apiKeys.expiry.hint')}</span>
    </>
  );
}

function useWindowSize() {
  const [width, setWidth] = useState(window.innerWidth);
  useEffect(() => {
    const handleResize = () => setWidth(window.innerWidth);
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);
  return width;
}

/** What the cells show besides their row, and what changes while the table is on screen. */
interface KeysTableMeta {
  sessions: ReadonlyArray<{ id: string; name: string }>;
  confirmPendingId: string | null;
  ownLimits?: ApiKey;
  ownIpFence?: (entry: string) => boolean;
}

const features = tableFeatures({
  columnVisibilityFeature,
  coreRowModel: createCoreRowModel(),
  // Columns built anew replace every button in the table, and the focus on one is gone with it. So this is handed to
  // the cells beside the columns.
  tableMeta: {} as KeysTableMeta,
});

const columnHelper = createColumnHelper<typeof features, ApiKey>();

export function ApiKeys() {
  const { t } = useTranslation();
  const toast = useToast();
  useDocumentTitle(t('apiKeys.title'));
  const { data: apiKeys = [], isLoading: loading, error: apiKeysError } = useApiKeysQuery();
  // The session list names the scoped sessions and feeds the picker; a key blocked from sessions:read is not sent it.
  const sessionsReadable = !useDeniedPermissions().includes('sessions:read');
  const { data: sessions = [] } = useSessionsQuery(undefined, sessionsReadable);
  const createMutation = useCreateApiKeyMutation();
  const updateMutation = useUpdateApiKeyMutation();
  const deleteMutation = useDeleteApiKeyMutation();
  const revokeMutation = useRevokeApiKeyMutation();
  const [showModal, setShowModal] = useState(false);
  const [newKey, setNewKey] = useState(emptyKeyForm);
  const [createdKey, setCreatedKey] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [editingKey, setEditingKey] = useState<ApiKey | null>(null);
  const [editDraft, setEditDraft] = useState<ApiKeyDraft | null>(null);
  const [confirmAction, setConfirmAction] = useState<{ type: 'delete' | 'revoke'; id: string; name: string } | null>(
    null,
  );
  const [confirmPendingId, setConfirmPendingId] = useState<string | null>(null);
  const confirmPendingRef = useRef(false);
  const confirmBusy = confirmPendingId !== null;

  const confirmKey = confirmAction ? apiKeys.find(key => key.id === confirmAction.id) : undefined;
  const roleContext = useContext(RoleContext);
  const actorDeniedPermissions = roleContext?.deniedPermissions;
  const inheritedDeniedPermissions = useMemo(
    () => API_KEY_CAPABILITIES.filter(capability => actorDeniedPermissions?.includes(capability)),
    [actorDeniedPermissions],
  );
  const signedInApiKeyId = roleContext?.apiKeyId !== undefined ? roleContext.apiKeyId : getActiveApiKeyId();
  const isSignedInKey = (apiKey: ApiKey): boolean => Boolean(signedInApiKeyId && apiKey.id === signedInApiKeyId);
  // The gateway holds a key with blocked capabilities to its own IP list and expiry: a key it creates with either field
  // empty takes them, and an update that clears or widens them is refused. They are read from its own row in the list.
  const ownLimits = inheritedDeniedPermissions.length > 0 ? apiKeys.find(isSignedInKey) : undefined;
  const withinOwnIps = Boolean(ownLimits?.allowedIps?.length);
  // Built once for the list, as every row and both forms are judged against it.
  const ownIpFence = useMemo(
    () => (ownLimits?.allowedIps?.length ? ipFence(ownLimits.allowedIps) : undefined),
    [ownLimits],
  );
  // A list stored before the limit can be longer than a key may hold; a key it creates cannot take it and must name one.
  const ownIpsTooLong = (ownLimits?.allowedIps?.length ?? 0) > ALLOWED_IPS_MAX;
  const withinOwnExpiry = Boolean(ownLimits?.expiresAt);
  const invalidExpiry = withinOwnExpiry ? t('apiKeys.expiry.ownInvalid') : t('apiKeys.expiry.invalid');

  const windowWidth = useWindowSize();
  const isMobile = windowWidth <= 768;
  const isSmall = windowWidth < 640;
  const [columnVisibility, setColumnVisibility] = useState<ColumnVisibilityState>({});

  useEffect(() => {
    setColumnVisibility({ key: !isSmall, lastUsed: !isMobile, restrictions: !isMobile });
  }, [isMobile, isSmall]);

  const closeCreateModal = () => {
    setShowModal(false);
    setCreatedKey(null);
    setNewKey(keyFormWithInheritedPermissions(inheritedDeniedPermissions));
    // The answer holds the plaintext key too; drop it with the dialog.
    createMutation.reset();
  };

  // A datetime-local with a blank segment reports an empty value, the same as no expiry at all, and
  // fires no change while it stays incomplete. Only the input's own validity tells the two apart. It
  // also flags a year past the max, which new Date() cannot parse.
  const newExpiresRef = useRef<HTMLInputElement>(null);
  const editExpiresRef = useRef<HTMLInputElement>(null);
  const creatingRef = useRef(false);
  const savingRef = useRef(false);

  const handleCreate = async () => {
    if (!canCreate || creatingRef.current) return;
    if (newExpiresRef.current && !newExpiresRef.current.validity.valid) {
      toast.error(t('apiKeys.createBtn'), invalidExpiry);
      return;
    }
    creatingRef.current = true;
    const scoped = canScopeSessions(newKey.role);
    const allowedIps = parseScopeList(newKey.ips);
    const allowedChats = scoped ? normalizeChatScope(newKey.chats) : [];
    try {
      const created = await createMutation.mutateAsync({
        name: newKey.name,
        role: newKey.role,
        ...(scoped ? { allowedSessions: newKey.allowedSessions } : {}),
        ...(allowedIps.length > 0 ? { allowedIps } : {}),
        ...(allowedChats.length > 0 ? { allowedChats } : {}),
        ...(newKey.deniedPermissions.length > 0 ? { deniedPermissions: newKey.deniedPermissions } : {}),
        ...(newKey.expires ? { expiresAt: new Date(newKey.expires).toISOString() } : {}),
      });
      setCreatedKey(created.apiKey || null);
      setNewKey(keyFormWithInheritedPermissions(inheritedDeniedPermissions));
    } catch (err) {
      console.error('Failed to create:', err);
      toast.error(t('apiKeys.createBtn'), err instanceof Error ? err.message : t('common.unknownError'));
    } finally {
      creatingRef.current = false;
    }
  };

  const editVisit = useRef<object | null>(null);

  const openEdit = useCallback((apiKey: ApiKey) => {
    editVisit.current = {};
    setEditingKey(apiKey);
    // The draft keeps the stored list as it is, names this picker does not list included, so a save that leaves the
    // picker alone sends no list (see apiKeyPatch) and the gateway keeps blocking everything for them. A change to the
    // picker drops them (see the edit form's onChange): the save then sends the checked names in their place.
    setEditDraft(apiKeyDraft(apiKey));
  }, []);

  const closeEdit = () => {
    editVisit.current = null;
    setEditingKey(null);
    setEditDraft(null);
  };

  const handleSave = async () => {
    if (!editingKey || !editDraft || !canSave || savingRef.current) return;
    const visit = editVisit.current;
    // A stored expiry left as it is is not sent (see apiKeyPatch), so one past this browser's max (set
    // from another time zone or through the API) does not block an unrelated change.
    const expiryUntouched = editDraft.expires !== '' && editDraft.expires === toDateTimeLocal(editingKey.expiresAt);
    // Under a signed-in key that expires, the gateway refuses an update that removes the key's expiry too.
    const expiryRemoved = withinOwnExpiry && editDraft.expires === '';
    if (expiryRemoved || (!expiryUntouched && editExpiresRef.current && !editExpiresRef.current.validity.valid)) {
      toast.error(t('apiKeys.edit.title'), invalidExpiry);
      return;
    }
    savingRef.current = true;
    try {
      // An unchanged Save is not sent at all (see apiKeyPatch).
      const data = apiKeyPatch(editingKey, editDraft);
      if (Object.keys(data).length === 0) {
        closeEdit();
        return;
      }
      await updateMutation.mutateAsync({ id: editingKey.id, data });
      if (editVisit.current === visit) closeEdit();
    } catch (err) {
      console.error('Failed to update key:', err);
      toast.error(t('apiKeys.edit.title'), err instanceof Error ? err.message : t('common.unknownError'));
    } finally {
      savingRef.current = false;
    }
  };

  const newErrors = limitErrors(newKey.role, newKey.ips, newKey.chats, newKey.allowedSessions, ownIpFence);
  const editErrors =
    editDraft && editingKey
      ? limitErrors(editDraft.role, editDraft.ips, editDraft.chats, editDraft.sessions, ownIpFence, editingKey)
      : null;
  // The gateway takes a name of 3 to 100 characters, counted the way its validators count them (an
  // emoji is one); Create is held outside that range.
  const nameTooShort = captionLength(newKey.name.trim()) < 3;
  const nameLength = [...newKey.name].length;
  const nameTooLong = nameLength > 100;
  const canCreate =
    !createMutation.isPending &&
    !nameTooShort &&
    !nameTooLong &&
    withinLimits(newErrors) &&
    (!ownIpsTooLong || parseScopeList(newKey.ips).length > 0);
  const canSave =
    !updateMutation.isPending &&
    !!editErrors &&
    withinLimits(editErrors) &&
    // Under a signed-in key with an IP list, the gateway refuses an update that empties the key's list.
    (!withinOwnIps || parseScopeList(editDraft?.ips ?? '').length > 0);

  const handleRevoke = async (id: string) => {
    try {
      await revokeMutation.mutateAsync(id);
    } catch (err) {
      console.error('Failed to revoke:', err);
      toast.error(t('apiKeys.actions.revoke'), err instanceof Error ? err.message : t('common.unknownError'));
    }
  };

  const handleDelete = async (id: string) => {
    try {
      await deleteMutation.mutateAsync(id);
    } catch (err) {
      console.error('Failed to delete:', err);
      toast.error(t('apiKeys.actions.delete'), err instanceof Error ? err.message : t('common.unknownError'));
    }
  };

  const confirmAndExecute = async () => {
    if (!confirmAction || confirmPendingRef.current) return;
    confirmPendingRef.current = true;
    const action = confirmAction;
    setConfirmPendingId(action.id);
    try {
      if (action.type === 'delete') await handleDelete(action.id);
      else await handleRevoke(action.id);
    } finally {
      confirmPendingRef.current = false;
      setConfirmPendingId(null);
      setConfirmAction(cur => (cur === action ? null : cur));
    }
  };

  const handleCopy = async (text: string, id: string) => {
    if (await copyToClipboard(text)) {
      setCopied(id);
      setTimeout(() => setCopied(null), 2000);
    } else toast.error(t('common.copyFailed'));
  };

  const columns = useMemo(
    () =>
      columnHelper.columns([
        columnHelper.accessor('name', {
          header: () => t('apiKeys.columns.name'),
          cell: info => (
            <span className="name-cell" title={info.getValue()}>
              {info.getValue()}
            </span>
          ),
        }),
        columnHelper.accessor('keyPrefix', {
          id: 'key',
          header: () => t('apiKeys.columns.key'),
          // The list carries only the prefix: the full key exists once, in the post-creation modal.
          cell: info => {
            const label = info.getValue() === MASTER_KEY_PREFIX ? info.getValue() : `${info.getValue()}****`;
            return (
              <span className="key-cell">
                {/* The bootstrap key seeded from API_MASTER_KEY carries a marker, not a prefix: nothing to mask. */}
                <code title={label}>{label}</code>
              </span>
            );
          },
        }),
        columnHelper.accessor('role', {
          header: () => t('apiKeys.columns.role'),
          // The list keys on the API value; the badge names it as the role selects below do.
          cell: info => {
            const label = t(`apiKeys.roles.${info.getValue()}`, { defaultValue: info.getValue() });
            return (
              <span className="permission-badge" title={label}>
                {label}
              </span>
            );
          },
        }),
        columnHelper.accessor('allowedSessions', {
          id: 'sessions',
          header: () => t('apiKeys.columns.sessions'),
          cell: info => {
            const names = sessionScopeNames(info.getValue(), info.table.options.meta!.sessions);
            if (!names) {
              return <span className="sessions-cell all">{t('apiKeys.sessions.all')}</span>;
            }
            if (names.length <= 2) {
              const joined = names.join(', ');
              return (
                <span className="sessions-cell" title={joined}>
                  {joined}
                </span>
              );
            }
            return (
              <span className="sessions-cell" title={names.join(', ')}>
                {t('apiKeys.sessions.restricted', { count: names.length })}
              </span>
            );
          },
        }),
        columnHelper.display({
          id: 'restrictions',
          header: () => t('apiKeys.columns.restrictions'),
          cell: info => {
            const { allowedIps, allowedChats, deniedPermissions, expiresAt } = info.row.original;
            const badges = [];
            if (deniedPermissions?.length) {
              badges.push(
                <span key="capabilities" className="restriction-badge" title={deniedPermissions.join('\n')}>
                  {t('apiKeys.restrictions.capabilities', { count: deniedPermissions.length })}
                </span>,
              );
            }
            if (allowedIps?.length) {
              badges.push(
                <span key="ips" className="restriction-badge" title={allowedIps.join('\n')}>
                  {t('apiKeys.restrictions.ips', { count: allowedIps.length })}
                </span>,
              );
            }
            if (allowedChats?.length) {
              badges.push(
                <span key="chats" className="restriction-badge" title={allowedChats.join('\n')}>
                  {t('apiKeys.restrictions.chats', { count: allowedChats.length })}
                </span>,
              );
            }
            if (expiresAt) {
              const date = new Date(expiresAt).toLocaleString();
              const label = isExpired(expiresAt)
                ? t('apiKeys.restrictions.expired', { date })
                : t('apiKeys.restrictions.expires', { date });
              badges.push(
                <span
                  key="expiry"
                  className={`restriction-badge ${isExpired(expiresAt) ? 'expired' : ''}`}
                  title={label}
                >
                  {label}
                </span>,
              );
            }
            return badges.length > 0 ? (
              <span className="restrictions-cell">{badges}</span>
            ) : (
              <span className="restrictions-cell none">{t('apiKeys.restrictions.none')}</span>
            );
          },
        }),
        columnHelper.accessor('isActive', {
          header: () => t('apiKeys.columns.status'),
          cell: info => {
            // A revoked key reads as revoked; an active one past its expiry is refused just the same.
            const status = !info.getValue() ? 'revoked' : isExpired(info.row.original.expiresAt) ? 'expired' : 'active';
            const label = t(`apiKeys.statuses.${status}`);
            return (
              <span className={`status-badge ${status === 'active' ? 'active' : 'inactive'}`} title={label}>
                {label}
              </span>
            );
          },
        }),
        columnHelper.accessor('lastUsedAt', {
          id: 'lastUsed',
          header: () => t('apiKeys.columns.lastUsed'),
          cell: info => {
            const label = info.getValue() ? new Date(info.getValue()!).toLocaleDateString() : t('common.never');
            return (
              <span className="last-used" title={label}>
                {label}
              </span>
            );
          },
        }),
        columnHelper.display({
          id: 'actions',
          header: () => t('apiKeys.columns.actions'),
          cell: info => {
            const apiKey = info.row.original;
            const { confirmPendingId, ownLimits, ownIpFence } = info.table.options.meta!;
            // A restricted key may change or remove only keys that block everything it blocks and stay within its own
            // IP list and expiry, and remove itself; the API refuses the rest.
            const ips = apiKey.allowedIps ?? [];
            const manageable =
              inheritedDeniedPermissions.every(capability => apiKey.deniedPermissions?.includes(capability)) &&
              (!ownIpFence || (ips.length > 0 && ips.every(ownIpFence))) &&
              (!ownLimits?.expiresAt ||
                (!!apiKey.expiresAt && new Date(apiKey.expiresAt) <= new Date(ownLimits.expiresAt)));
            const mayRemove = manageable || apiKey.id === signedInApiKeyId;
            const rowBusy = confirmPendingId === apiKey.id;
            return (
              <span className="actions-cell">
                {/* No per-row copy: the full key only exists once (post-creation modal); the row
                    only has the prefix, so a copy button here could only copy a useless fragment. */}
                {apiKey.isActive && manageable && (
                  <button
                    className="icon-btn"
                    onClick={() => openEdit(apiKey)}
                    title={t('apiKeys.actions.edit')}
                    disabled={rowBusy}
                  >
                    <Pencil size={16} />
                  </button>
                )}
                {apiKey.isActive && mayRemove && (
                  <button
                    className="icon-btn"
                    onClick={() => {
                      if (!confirmPendingRef.current) {
                        setConfirmAction({ type: 'revoke', id: apiKey.id, name: apiKey.name });
                      }
                    }}
                    title={t('apiKeys.actions.revoke')}
                    disabled={rowBusy}
                  >
                    <RefreshCw size={16} />
                  </button>
                )}
                {mayRemove && (
                  <button
                    className="icon-btn danger"
                    onClick={() => {
                      if (!confirmPendingRef.current) {
                        setConfirmAction({ type: 'delete', id: apiKey.id, name: apiKey.name });
                      }
                    }}
                    title={t('apiKeys.actions.delete')}
                    disabled={rowBusy}
                  >
                    <Trash2 size={16} />
                  </button>
                )}
              </span>
            );
          },
        }),
      ]),
    [t, openEdit, inheritedDeniedPermissions, signedInApiKeyId],
  );

  const table = useTable({
    features,
    data: apiKeys,
    columns,
    meta: { sessions, confirmPendingId, ownLimits, ownIpFence },
    state: { columnVisibility },
    onColumnVisibilityChange: setColumnVisibility,
  });

  if (loading) {
    return (
      <div
        className="api-keys-page"
        style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '400px' }}
      >
        <Loader2 className="animate-spin" size={32} />
      </div>
    );
  }

  return (
    <div className="api-keys-page">
      <PageHeader
        title={t('apiKeys.title')}
        subtitle={t('apiKeys.subtitle')}
        actions={
          <button
            className="btn-primary"
            onClick={() => {
              setNewKey(keyFormWithInheritedPermissions(inheritedDeniedPermissions));
              setShowModal(true);
            }}
          >
            <Plus size={18} />
            {t('apiKeys.createBtn')}
          </button>
        }
      />

      {apiKeysError && apiKeys.length > 0 && (
        <div className="error-banner" role="alert">
          <AlertCircle size={20} />
          <span className="error-banner-text">{t('dashboard.loadError')}</span>
        </div>
      )}

      {showModal && (
        <Modal
          open
          // The key exists once the request lands, and its secret is shown only here, so the modal
          // cannot be dismissed until the request settles. Once shown, an Escape or a click beside the
          // dialog must not lose it either: it closes only on its own Close button.
          onClose={() => {
            if (creatingRef.current || createMutation.isPending || createdKey) return;
            closeCreateModal();
          }}
          hideCloseButton={createMutation.isPending || !!createdKey}
          title={createdKey ? t('apiKeys.createdTitle') : t('apiKeys.modalTitle')}
          closeLabel={t('common.close')}
          footer={
            createdKey ? (
              <button className="btn-primary" onClick={closeCreateModal}>
                {t('common.close')}
              </button>
            ) : (
              <>
                <button
                  className="btn-secondary"
                  onClick={() => {
                    if (creatingRef.current || createMutation.isPending) return;
                    closeCreateModal();
                  }}
                  disabled={createMutation.isPending}
                >
                  {t('common.cancel')}
                </button>
                <button className="btn-primary" onClick={handleCreate} disabled={!canCreate}>
                  {createMutation.isPending ? <Loader2 className="animate-spin" size={16} /> : t('common.create')}
                </button>
              </>
            )
          }
        >
          {createdKey ? (
            <div>
              <p style={{ marginBottom: '1rem', color: 'var(--text-muted)' }}>{t('apiKeys.createdHint')}</p>
              <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
                <code
                  style={{
                    flex: 1,
                    padding: '0.75rem',
                    background: 'var(--bg-light)',
                    borderRadius: '6px',
                    wordBreak: 'break-all',
                  }}
                >
                  {createdKey}
                </code>
                <button
                  className="btn-primary"
                  onClick={() => void handleCopy(createdKey, 'modal')}
                  aria-label={t('apiKeys.copyKey')}
                  title={t('apiKeys.copyKey')}
                >
                  {copied === 'modal' ? <Check size={16} /> : <Copy size={16} />}
                </button>
              </div>
            </div>
          ) : (
            <>
              <label htmlFor="ak-1">{t('common.name')}</label>
              <input
                id="ak-1"
                type="text"
                placeholder={t('apiKeys.namePlaceholder')}
                value={newKey.name}
                onChange={e => setNewKey({ ...newKey, name: e.target.value })}
              />
              {newKey.name.length > 0 && nameTooShort && (
                <span className="key-field-hint">{t('apiKeys.nameTooShort')}</span>
              )}
              {/* Kept mounted, unstyled while empty: a live region inserted with its text is often not announced. */}
              <span className={nameTooLong ? 'key-field-hint' : undefined} role="status">
                {nameTooLong ? t('common.fieldTooLong', { max: 100, count: nameLength }) : ''}
              </span>
              <label htmlFor="ak-2">{t('common.role')}</label>
              <select
                id="ak-2"
                value={newKey.role}
                onChange={e =>
                  setNewKey({
                    ...newKey,
                    role: e.target.value,
                    allowedSessions: canScopeSessions(e.target.value) ? newKey.allowedSessions : [],
                    chats: canScopeSessions(e.target.value) ? newKey.chats : '',
                  })
                }
              >
                {roleNames.map(r => (
                  <option key={r} value={r}>
                    {t(`apiKeys.roles.${r}`)}
                  </option>
                ))}
              </select>
              {canScopeSessions(newKey.role) && (
                <SessionScopePicker
                  sessions={sessions}
                  selectedIds={newKey.allowedSessions}
                  onChange={ids => setNewKey({ ...newKey, allowedSessions: ids })}
                  disabled={createMutation.isPending}
                />
              )}
              <KeyLimitFields
                idPrefix="ak-new"
                role={newKey.role}
                ips={newKey.ips}
                chats={newKey.chats}
                deniedPermissions={newKey.deniedPermissions}
                expires={newKey.expires}
                errors={newErrors}
                onChange={patch => setNewKey(prev => ({ ...prev, ...patch }))}
                disabled={createMutation.isPending}
                lockedPermissions={inheritedDeniedPermissions}
                expiresRef={newExpiresRef}
                ipsHint={
                  withinOwnIps
                    ? t(ownIpsTooLong ? 'apiKeys.ips.ownCreateNamedHint' : 'apiKeys.ips.ownCreateHint')
                    : undefined
                }
                expiryHint={withinOwnExpiry ? t('apiKeys.expiry.ownCreateHint') : undefined}
                expiryLimit={ownLimits?.expiresAt}
              />
            </>
          )}
        </Modal>
      )}

      {editingKey && editDraft && (
        <Modal
          open
          onClose={closeEdit}
          title={t('apiKeys.edit.title')}
          closeLabel={t('common.close')}
          footer={
            <>
              <button className="btn-secondary" onClick={closeEdit}>
                {t('common.cancel')}
              </button>
              <button className="btn-primary" onClick={() => void handleSave()} disabled={!canSave}>
                {updateMutation.isPending ? <Loader2 className="animate-spin" size={16} /> : t('apiKeys.sessions.save')}
              </button>
            </>
          }
        >
          <p className="session-scope-edit-name">
            <strong>{editingKey.name}</strong>
          </p>
          {isSignedInKey(editingKey) && (
            <p className="key-signed-in-warning" role="note">
              <AlertTriangle size={16} />
              {t('apiKeys.edit.signedIn')}
            </p>
          )}
          <label htmlFor="ak-edit-role">{t('common.role')}</label>
          <select
            id="ak-edit-role"
            value={editDraft.role}
            disabled={updateMutation.isPending}
            onChange={e => setEditDraft({ ...editDraft, role: e.target.value })}
          >
            {roleNames.map(r => (
              <option key={r} value={r}>
                {t(`apiKeys.roles.${r}`)}
              </option>
            ))}
          </select>
          {canScopeSessions(editDraft.role) && (
            <SessionScopePicker
              sessions={sessions}
              selectedIds={editDraft.sessions}
              onChange={ids => setEditDraft({ ...editDraft, sessions: ids })}
              disabled={updateMutation.isPending}
            />
          )}
          <KeyLimitFields
            idPrefix="ak-edit"
            role={editDraft.role}
            ips={editDraft.ips}
            chats={editDraft.chats}
            deniedPermissions={editDraft.deniedPermissions}
            unknownPermissions={editingKey.deniedPermissions?.filter(name => !API_KEY_CAPABILITIES.includes(name))}
            expires={editDraft.expires}
            errors={
              editErrors ?? {
                ip: null,
                ipOutside: null,
                chat: null,
                chatCount: null,
                ipCount: null,
                sessionCount: null,
                session: null,
              }
            }
            onChange={patch =>
              setEditDraft(prev => {
                if (!prev) return prev;
                // A change to the picker saves the names it lists, in place of any it does not (see openEdit).
                const deniedPermissions = patch.deniedPermissions?.filter(name => API_KEY_CAPABILITIES.includes(name));
                return { ...prev, ...patch, ...(deniedPermissions && { deniedPermissions }) };
              })
            }
            disabled={updateMutation.isPending}
            lockedPermissions={inheritedDeniedPermissions}
            lockAllCapabilities={isSignedInKey(editingKey) && inheritedDeniedPermissions.length > 0}
            expiresRef={editExpiresRef}
            ipsHint={withinOwnIps ? t('apiKeys.ips.ownEditHint') : undefined}
            expiryHint={withinOwnExpiry ? t('apiKeys.expiry.ownEditHint') : undefined}
            keepsExpiry={withinOwnExpiry}
            expiryLimit={ownLimits?.expiresAt}
          />
        </Modal>
      )}

      <div className="api-keys-content">
        <div className="keys-table-container">
          {apiKeysError && apiKeys.length === 0 ? (
            // A failed read is not an empty list: an admin key restricted to sessions always gets 403
            // here (the route needs an unscoped key), and "No API keys created" would read as a gateway
            // with no keys at all.
            <div className="empty-table-state" role="alert">
              <AlertCircle size={48} strokeWidth={1} />
              {(apiKeysError as { status?: number }).status === 403 ? (
                <>
                  <h3>{t('apiKeys.empty.forbiddenTitle')}</h3>
                  <p>{t('apiKeys.empty.forbiddenDesc')}</p>
                </>
              ) : (
                <>
                  <h3>{t('apiKeys.empty.loadErrorTitle')}</h3>
                  <p>{wordReadError(apiKeysError.message, t)}</p>
                </>
              )}
            </div>
          ) : apiKeys.length === 0 ? (
            <div className="empty-table-state">
              <KeyRound size={48} strokeWidth={1} />
              <h3>{t('apiKeys.empty.title')}</h3>
              <p>{t('apiKeys.empty.description')}</p>
            </div>
          ) : (
            <table className="keys-table">
              <thead>
                {table.getHeaderGroups().map(headerGroup => (
                  <tr key={headerGroup.id} className="table-row header">
                    {headerGroup.headers.map(header => {
                      const content = header.isPlaceholder
                        ? null
                        : flexRender(header.column.columnDef.header, header.getContext());
                      return (
                        <th
                          key={header.id}
                          className={`col-${header.column.id}`}
                          title={typeof content === 'string' ? content : undefined}
                        >
                          {content}
                        </th>
                      );
                    })}
                  </tr>
                ))}
              </thead>
              <tbody>
                {table.getRowModel().rows.map(row => (
                  <tr key={row.id} className="table-row">
                    {row.getVisibleCells().map(cell => (
                      <td key={cell.id} className={`col-${cell.column.id}`}>
                        {flexRender(cell.column.columnDef.cell, cell.getContext())}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        <div className="permissions-reference">
          <h3>{t('apiKeys.rolesTitle')}</h3>
          <div className="permissions-list">
            {roleNames.map(r => (
              <div key={r} className="perm-item">
                <code>{r}</code>
                <span>{t(`apiKeys.roleDescriptions.${r}`)}</span>
              </div>
            ))}
          </div>
          <details className="capabilities-reference">
            <summary>{t('apiKeys.capabilities.label')}</summary>
            <div className="permissions-list">
              {API_KEY_CAPABILITIES.map(capability => (
                <div key={capability} className="perm-item">
                  <code>{capability}</code>
                </div>
              ))}
            </div>
          </details>
        </div>
      </div>

      {confirmAction && (
        <Modal
          open
          onClose={() => {
            if (!confirmPendingRef.current && !confirmBusy) setConfirmAction(null);
          }}
          hideCloseButton={confirmBusy}
          title={confirmAction.type === 'delete' ? t('apiKeys.confirm.deleteTitle') : t('apiKeys.confirm.revokeTitle')}
          className="confirm-modal"
          closeLabel={t('common.close')}
          footer={
            <>
              <button
                className="btn-secondary"
                onClick={() => {
                  if (!confirmPendingRef.current && !confirmBusy) setConfirmAction(null);
                }}
                disabled={confirmBusy}
              >
                {t('common.cancel')}
              </button>
              <button className="btn-danger" onClick={() => void confirmAndExecute()} disabled={confirmBusy}>
                {confirmBusy ? (
                  <Loader2 className="animate-spin" size={16} />
                ) : confirmAction.type === 'delete' ? (
                  t('apiKeys.confirm.delete')
                ) : (
                  t('apiKeys.confirm.revoke')
                )}
              </button>
            </>
          }
        >
          <div className="confirm-icon-wrapper">
            <AlertTriangle size={48} className="confirm-warning-icon" />
          </div>
          <p className="confirm-message">
            <Trans
              i18nKey={
                confirmAction.type === 'delete' ? 'apiKeys.confirm.deleteMessage' : 'apiKeys.confirm.revokeMessage'
              }
              // The key's name is free text, so it is a child of the message and not a value interpolated into it:
              // as a value it was interpolated a second time (a name that held braces came back inside itself) and,
              // unescaped, markup in it became elements of the message. As a child it is always the text it was
              // typed as.
              components={{ name: <strong>{confirmAction.name}</strong> }}
            />
          </p>
          {/* Revoking or deleting the key this dashboard is signed in with ends the session at its next request. */}
          {confirmKey && isSignedInKey(confirmKey) && (
            <p className="key-signed-in-warning" role="note">
              <AlertTriangle size={16} />
              {t('apiKeys.confirm.signedIn')}
            </p>
          )}
        </Modal>
      )}
    </div>
  );
}
