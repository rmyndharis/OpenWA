import { useState, useMemo, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { useReactTable, getCoreRowModel, flexRender, createColumnHelper } from '@tanstack/react-table';
import {
  Plus,
  Trash2,
  Loader2,
  AlertCircle,
  Edit2,
  Lock,
  UserCheck,
  UserX,
  KeyRound,
  Copy,
  Check,
  RefreshCw,
} from 'lucide-react';
import type { User, RotatedUserApiKey } from '../services/api';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import {
  useUsersQuery,
  useCreateUserMutation,
  useUpdateUserMutation,
  useDeleteUserMutation,
  useSessionsQuery,
  useUserApiKeyQuery,
  useRotateUserApiKeyMutation,
} from '../hooks/queries';
import { PageHeader } from '../components/PageHeader';
import { Modal } from '../components/Modal';
import { useToast } from '../hooks/useToast';
import { isConflict, userEmailPayloadValue, validateUserEmail } from '../utils/emailForms';
import './Users.css';

const columnHelper = createColumnHelper<User>();

export function Users() {
  const { t } = useTranslation();
  const toast = useToast();
  useDocumentTitle(t('users.title') || 'User Management');

  // Queries & Mutations
  const { data: users = [], isLoading: loading, isError: usersError } = useUsersQuery();
  const { data: allSessions = [] } = useSessionsQuery();
  const createMutation = useCreateUserMutation();
  const updateMutation = useUpdateUserMutation();
  const deleteMutation = useDeleteUserMutation();
  const rotateKeyMutation = useRotateUserApiKeyMutation();

  // Modals States
  const [showAddModal, setShowAddModal] = useState(false);
  const [showEditModal, setShowEditModal] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<{ id: string; username: string } | null>(null);
  // API key shown once right after a user is created.
  const [createdKey, setCreatedKey] = useState<{ username: string; apiKey: string } | null>(null);
  // API key viewer/regenerator for an existing user.
  const [keyModalUser, setKeyModalUser] = useState<User | null>(null);
  const [rotatedKey, setRotatedKey] = useState<RotatedUserApiKey | null>(null);
  const [copied, setCopied] = useState(false);

  const {
    data: userKey,
    isLoading: keyLoading,
    isError: keyError,
    refetch: refetchUserKey,
  } = useUserApiKeyQuery(keyModalUser?.id ?? null);

  // Forms States
  const [newUser, setNewUser] = useState({
    username: '',
    password: '',
    displayName: '',
    email: '',
    role: 'operator',
    allowedSessions: [] as string[],
    isSuperAdmin: false,
  });

  const [editUser, setEditUser] = useState<{
    id: string;
    username: string;
    password?: string;
    displayName: string;
    email: string;
    role: string;
    allowedSessions: string[];
    isSuperAdmin: boolean;
    isActive: boolean;
  } | null>(null);

  // Inline email-field error for whichever modal is open (client format check or
  // the API's 409 duplicate-email message); cleared as soon as the field changes.
  const [emailError, setEmailError] = useState<string | null>(null);

  // A 409 whose message names the email is the duplicate-email conflict: show it
  // inline under the field so the admin can fix it without losing the form.
  // Any other failure (including a duplicate-username 409) keeps the toast path.
  const handleEmailConflict = (err: unknown): boolean => {
    if (!isConflict(err)) return false;
    const message = err instanceof Error ? err.message : '';
    if (!/email/i.test(message)) return false;
    setEmailError(message || t('users.errors.emailDuplicate'));
    return true;
  };

  // Superadmin applies only to the Administrator role: checked = All Sessions (Unscoped) — no
  // session picker; unchecked = at least one session is mandatory. Operator/Viewer are always
  // scoped and must select at least one session.
  const isNewSuperAdmin = newUser.role === 'admin' && newUser.isSuperAdmin;
  const isEditSuperAdmin = editUser !== null && editUser.role === 'admin' && editUser.isSuperAdmin;

  // Toggle Session Selection helper
  const handleToggleSession = (sessionId: string, isEdit: boolean) => {
    if (isEdit && editUser) {
      const allowed = editUser.allowedSessions.includes(sessionId)
        ? editUser.allowedSessions.filter(id => id !== sessionId)
        : [...editUser.allowedSessions, sessionId];
      setEditUser({ ...editUser, allowedSessions: allowed });
    } else {
      const allowed = newUser.allowedSessions.includes(sessionId)
        ? newUser.allowedSessions.filter(id => id !== sessionId)
        : [...newUser.allowedSessions, sessionId];
      setNewUser({ ...newUser, allowedSessions: allowed });
    }
  };

  const handleCreate = async () => {
    if (!newUser.username || !newUser.password) {
      toast.error('Validation Error', 'Username and password are required.');
      return;
    }
    const emailValidation = validateUserEmail(newUser.email);
    if (emailValidation) {
      setEmailError(t(`users.errors.${emailValidation}`));
      return;
    }
    setEmailError(null);
    if (!isNewSuperAdmin && newUser.allowedSessions.length === 0) {
      toast.error('Validation Error', 'Please select at least one session, or check Superadmin.');
      return;
    }
    try {
      const created = await createMutation.mutateAsync({
        username: newUser.username,
        password: newUser.password,
        displayName: newUser.displayName || undefined,
        email: userEmailPayloadValue(newUser.email),
        role: newUser.role,
        allowedSessions: isNewSuperAdmin ? undefined : newUser.allowedSessions,
      });
      setShowAddModal(false);
      setNewUser({
        username: '',
        password: '',
        displayName: '',
        email: '',
        role: 'operator',
        allowedSessions: [],
        isSuperAdmin: false,
      });
      if (created?.apiKey) {
        setCreatedKey({ username: created.username, apiKey: created.apiKey });
      } else {
        toast.success('User Created', `User ${newUser.username} created successfully.`);
      }
    } catch (err) {
      console.error('Failed to create:', err);
      if (!handleEmailConflict(err)) {
        toast.error('Creation Failed', err instanceof Error ? err.message : 'Unknown error');
      }
    }
  };

  const handleUpdate = async () => {
    if (!editUser) return;
    if (!editUser.username) {
      toast.error('Validation Error', 'Username is required.');
      return;
    }
    const emailValidation = validateUserEmail(editUser.email);
    if (emailValidation) {
      setEmailError(t(`users.errors.${emailValidation}`));
      return;
    }
    setEmailError(null);
    if (!isEditSuperAdmin && editUser.allowedSessions.length === 0) {
      toast.error('Validation Error', 'Please select at least one session, or check Superadmin.');
      return;
    }
    try {
      await updateMutation.mutateAsync({
        id: editUser.id,
        data: {
          username: editUser.username,
          displayName: editUser.displayName || undefined,
          // Always sent: an emptied field clears the stored email (null), an
          // empty string would be rejected with 400.
          email: userEmailPayloadValue(editUser.email),
          role: editUser.role,
          isActive: editUser.isActive,
          allowedSessions: isEditSuperAdmin ? null : editUser.allowedSessions,
          password: editUser.password || undefined,
        },
      });
      toast.success('User Updated', `User ${editUser.username} updated successfully.`);
      setShowEditModal(false);
      setEditUser(null);
    } catch (err) {
      console.error('Failed to update:', err);
      if (!handleEmailConflict(err)) {
        toast.error('Update Failed', err instanceof Error ? err.message : 'Unknown error');
      }
    }
  };

  const handleDelete = async (id: string) => {
    try {
      await deleteMutation.mutateAsync(id);
      toast.success('User Deleted', 'User has been removed.');
      setConfirmDelete(null);
    } catch (err) {
      console.error('Failed to delete:', err);
      toast.error('Delete Failed', err instanceof Error ? err.message : 'Unknown error');
    }
  };

  const handleToggleActive = useCallback(
    async (user: User) => {
      try {
        await updateMutation.mutateAsync({
          id: user.id,
          data: {
            isActive: !user.isActive,
          },
        });
        toast.success(
          user.isActive ? 'User Deactivated' : 'User Activated',
          `User ${user.username} is now ${user.isActive ? 'inactive' : 'active'}.`,
        );
      } catch (err) {
        console.error('Failed to toggle status:', err);
        toast.error('Status Update Failed', err instanceof Error ? err.message : 'Unknown error');
      }
    },
    [updateMutation, toast],
  );

  const handleCopyKey = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error('Copy Failed', 'Could not copy the API key to the clipboard.');
    }
  };

  const handleRotateKey = async (user: User) => {
    try {
      const rotated = await rotateKeyMutation.mutateAsync(user.id);
      setRotatedKey(rotated);
      setCopied(false);
      await refetchUserKey();
    } catch (err) {
      toast.error('Rotation Failed', err instanceof Error ? err.message : 'Unknown error');
    }
  };

  // Table Columns Setup
  const columns = useMemo(
    () => [
      columnHelper.accessor('username', {
        header: t('common.username') || 'Username',
        cell: info => (
          <span className="username-cell" title={info.getValue()}>
            {info.getValue()}
          </span>
        ),
      }),
      columnHelper.accessor('displayName', {
        header: t('common.name') || 'Name',
        cell: info => <span className="display-name-cell">{info.getValue() || '—'}</span>,
      }),
      columnHelper.accessor('email', {
        header: t('users.columns.email') || 'Email',
        cell: info => (
          <span className="email-cell" title={info.getValue() || undefined}>
            {info.getValue() || '—'}
          </span>
        ),
      }),
      columnHelper.accessor('role', {
        header: t('common.role') || 'Role',
        cell: info => {
          const role = info.getValue();
          return <span className={`badge ${role}`}>{role}</span>;
        },
      }),
      columnHelper.accessor('allowedSessions', {
        header: t('users.columns.allowedSessions') || 'Allowed Sessions',
        cell: info => {
          const sessionsList = info.getValue();
          if (sessionsList == null || sessionsList.length === 0) {
            return (
              <span className="display-name-cell" style={{ fontSize: '0.75rem' }}>
                {sessionsList ? 'No sessions' : 'All Sessions (Unscoped)'}
              </span>
            );
          }
          return (
            <div className="session-badges-list">
              {sessionsList.map(s => {
                const sName = allSessions.find(x => x.id === s)?.name || s;
                return (
                  <span key={s} className="session-badge" title={sName}>
                    {sName}
                  </span>
                );
              })}
            </div>
          );
        },
      }),
      columnHelper.accessor('isActive', {
        header: t('common.status') || 'Status',
        cell: info => {
          const active = info.getValue();
          return <span className={`badge ${active ? 'active' : 'inactive'}`}>{active ? 'ACTIVE' : 'INACTIVE'}</span>;
        },
      }),
      columnHelper.display({
        id: 'actions',
        header: () => <div style={{ textAlign: 'right' }}>Actions</div>,
        cell: info => {
          const u = info.row.original;
          return (
            <div className="actions-cell">
              <button
                className="icon-btn-sm"
                title={u.isActive ? 'Deactivate User' : 'Activate User'}
                onClick={() => handleToggleActive(u)}
                style={{ color: u.isActive ? 'var(--error)' : 'var(--primary)' }}
              >
                {u.isActive ? <UserX size={18} /> : <UserCheck size={18} />}
              </button>
              <button
                className="icon-btn-sm"
                title="Edit User"
                onClick={() => {
                  setEmailError(null);
                  setEditUser({
                    id: u.id,
                    username: u.username,
                    displayName: u.displayName || '',
                    email: u.email ?? '',
                    role: u.role,
                    isSuperAdmin: u.allowedSessions == null || u.allowedSessions?.length === 0,
                    allowedSessions: u.allowedSessions ?? [],
                    isActive: u.isActive,
                  });
                  setShowEditModal(true);
                }}
              >
                <Edit2 size={18} />
              </button>
              <button
                className="icon-btn-sm"
                title="API Key"
                onClick={() => {
                  setKeyModalUser(u);
                  setRotatedKey(null);
                  setCopied(false);
                }}
              >
                <KeyRound size={18} />
              </button>
              <button
                className="icon-btn-sm"
                title="Delete User"
                onClick={() => setConfirmDelete({ id: u.id, username: u.username })}
                style={{ color: 'var(--error)' }}
              >
                <Trash2 size={18} />
              </button>
            </div>
          );
        },
      }),
    ],
    [t, allSessions, handleToggleActive],
  );

  const table = useReactTable({
    data: users,
    columns,
    getCoreRowModel: getCoreRowModel(),
  });

  return (
    <div className="users-page">
      <PageHeader
        title={t('users.title') || 'User Management'}
        subtitle={t('users.subtitle') || 'Create and manage credentials for operator & viewer roles'}
        actions={
          <button
            className="btn-primary"
            onClick={() => {
              setEmailError(null);
              setShowAddModal(true);
            }}
          >
            <Plus size={18} />
            {t('users.addBtn') || 'Add User'}
          </button>
        }
      />

      {usersError && (
        <div className="error-banner" role="alert">
          <AlertCircle size={20} />
          <span className="error-banner-text">Error loading users directory.</span>
        </div>
      )}

      {loading ? (
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '300px' }}>
          <Loader2 className="animate-spin" size={32} />
        </div>
      ) : (
        <div className="users-content">
          <div className="users-table-container">
            <table className="users-table">
              <thead>
                {table.getHeaderGroups().map(headerGroup => (
                  <tr key={headerGroup.id} className="table-row header">
                    {headerGroup.headers.map(header => (
                      <th key={header.id}>
                        {header.isPlaceholder ? null : flexRender(header.column.columnDef.header, header.getContext())}
                      </th>
                    ))}
                  </tr>
                ))}
              </thead>
              <tbody>
                {users.length === 0 ? (
                  <tr className="table-row">
                    <td colSpan={columns.length} style={{ textAlign: 'center', padding: '3rem' }}>
                      <Lock size={48} strokeWidth={1} style={{ margin: '0 auto 1rem', opacity: 0.3 }} />
                      <h3>No Users found</h3>
                      <p>Create username/password accounts for your team.</p>
                    </td>
                  </tr>
                ) : (
                  table.getRowModel().rows.map(row => (
                    <tr key={row.id} className="table-row">
                      {row.getVisibleCells().map(cell => (
                        <td key={cell.id}>{flexRender(cell.column.columnDef.cell, cell.getContext())}</td>
                      ))}
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Modal: Add User */}
      <Modal open={showAddModal} onClose={() => setShowAddModal(false)} title={t('users.addTitle') || 'Create User'}>
        <div className="form-row">
          <label>Username</label>
          <input
            type="text"
            placeholder="e.g. operator1"
            value={newUser.username}
            onChange={e => setNewUser({ ...newUser, username: e.target.value })}
          />
        </div>
        <div className="form-row">
          <label>Password</label>
          <input
            type="password"
            placeholder="Min 6 characters"
            value={newUser.password}
            onChange={e => setNewUser({ ...newUser, password: e.target.value })}
          />
        </div>
        <div className="form-row">
          <label>Display Name</label>
          <input
            type="text"
            placeholder="e.g. Budi Santoso"
            value={newUser.displayName}
            onChange={e => setNewUser({ ...newUser, displayName: e.target.value })}
          />
        </div>
        <div className="form-row">
          <label htmlFor="new-user-email">{t('users.email.label') || 'Email'}</label>
          <input
            id="new-user-email"
            type="email"
            inputMode="email"
            autoComplete="email"
            placeholder={t('users.email.placeholder') || 'e.g. budi@example.com'}
            value={newUser.email}
            aria-invalid={emailError !== null}
            onChange={e => {
              setNewUser({ ...newUser, email: e.target.value });
              setEmailError(null);
            }}
          />
          {emailError ? (
            <span className="field-error" role="alert">
              {emailError}
            </span>
          ) : (
            <span className="field-hint">{t('users.email.hint')}</span>
          )}
        </div>
        <div className="form-row">
          <label>Role</label>
          <select
            value={newUser.role}
            onChange={e =>
              setNewUser({
                ...newUser,
                role: e.target.value,
                isSuperAdmin: e.target.value === 'admin' ? newUser.isSuperAdmin : false,
              })
            }
          >
            <option value="admin">Administrator</option>
            <option value="operator">Operator (Read-Write)</option>
            <option value="viewer">Viewer (Read-Only)</option>
          </select>
        </div>
        {newUser.role === 'admin' && (
          <div className="form-row">
            <label className="session-checklist-item" style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
              <input
                type="checkbox"
                checked={newUser.isSuperAdmin}
                onChange={e => setNewUser({ ...newUser, isSuperAdmin: e.target.checked })}
              />
              <span>Superadmin — All Sessions (Unscoped)</span>
            </label>
          </div>
        )}
        {!isNewSuperAdmin && (
          <div className="form-row">
            <label>Allowed Sessions (Select at least one)</label>
            <div className="session-checklist">
              {allSessions.length === 0 ? (
                <span style={{ fontSize: '0.8125rem', color: 'var(--text-muted)' }}>No sessions created yet.</span>
              ) : (
                allSessions.map(s => (
                  <label key={s.id} className="session-checklist-item">
                    <input
                      type="checkbox"
                      checked={newUser.allowedSessions.includes(s.id)}
                      onChange={() => handleToggleSession(s.id, false)}
                    />
                    <span>
                      {s.name} ({s.id})
                    </span>
                  </label>
                ))
              )}
            </div>
          </div>
        )}
        <div style={{ display: 'flex', gap: '0.5rem', justifyContent: 'flex-end', marginTop: '1.5rem' }}>
          <button className="btn-secondary" onClick={() => setShowAddModal(false)}>
            Cancel
          </button>
          <button className="btn-primary" onClick={handleCreate}>
            Save
          </button>
        </div>
      </Modal>

      {/* Modal: Edit User */}
      {editUser && (
        <Modal
          open={showEditModal}
          onClose={() => {
            setShowEditModal(false);
            setEditUser(null);
          }}
          title={`Edit User: ${editUser.username}`}
        >
          <div className="form-row">
            <label>Username</label>
            <input
              type="text"
              value={editUser.username}
              onChange={e => setEditUser({ ...editUser, username: e.target.value })}
            />
          </div>
          <div className="form-row">
            <label>New Password (Leave blank to keep current)</label>
            <input
              type="password"
              placeholder="Enter new password"
              value={editUser.password || ''}
              onChange={e => setEditUser({ ...editUser, password: e.target.value })}
            />
          </div>
          <div className="form-row">
            <label>Display Name</label>
            <input
              type="text"
              value={editUser.displayName}
              onChange={e => setEditUser({ ...editUser, displayName: e.target.value })}
            />
          </div>
          <div className="form-row">
            <label htmlFor="edit-user-email">{t('users.email.label') || 'Email'}</label>
            <input
              id="edit-user-email"
              type="email"
              inputMode="email"
              autoComplete="email"
              placeholder={t('users.email.placeholder') || 'e.g. budi@example.com'}
              value={editUser.email}
              aria-invalid={emailError !== null}
              onChange={e => {
                setEditUser({ ...editUser, email: e.target.value });
                setEmailError(null);
              }}
            />
            {emailError ? (
              <span className="field-error" role="alert">
                {emailError}
              </span>
            ) : (
              <span className="field-hint">{t('users.email.hint')}</span>
            )}
          </div>
          <div className="form-row">
            <label>Role</label>
            <select
              value={editUser.role}
              onChange={e =>
                setEditUser({
                  ...editUser,
                  role: e.target.value,
                  isSuperAdmin: e.target.value === 'admin' ? editUser.isSuperAdmin : false,
                })
              }
            >
              <option value="admin">Administrator</option>
              <option value="operator">Operator (Read-Write)</option>
              <option value="viewer">Viewer (Read-Only)</option>
            </select>
          </div>
          {editUser.role === 'admin' && (
            <div className="form-row">
              <label
                className="session-checklist-item"
                style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}
              >
                <input
                  type="checkbox"
                  checked={editUser.isSuperAdmin}
                  onChange={e => setEditUser({ ...editUser, isSuperAdmin: e.target.checked })}
                />
                <span>Superadmin — All Sessions (Unscoped)</span>
              </label>
            </div>
          )}
          {!isEditSuperAdmin && (
            <div className="form-row">
              <label>Allowed Sessions (Select at least one)</label>
              <div className="session-checklist">
                {allSessions.length === 0 ? (
                  <span style={{ fontSize: '0.8125rem', color: 'var(--text-muted)' }}>No sessions created yet.</span>
                ) : (
                  allSessions.map(s => (
                    <label key={s.id} className="session-checklist-item">
                      <input
                        type="checkbox"
                        checked={editUser.allowedSessions.includes(s.id)}
                        onChange={() => handleToggleSession(s.id, true)}
                      />
                      <span>
                        {s.name} ({s.id})
                      </span>
                    </label>
                  ))
                )}
              </div>
            </div>
          )}
          <div style={{ display: 'flex', gap: '0.5rem', justifyContent: 'flex-end', marginTop: '1.5rem' }}>
            <button
              className="btn-secondary"
              onClick={() => {
                setShowEditModal(false);
                setEditUser(null);
              }}
            >
              Cancel
            </button>
            <button className="btn-primary" onClick={handleUpdate}>
              Update
            </button>
          </div>
        </Modal>
      )}

      {/* Modal: Confirm Delete */}
      {confirmDelete && (
        <Modal open={!!confirmDelete} onClose={() => setConfirmDelete(null)} title="Delete User">
          <p style={{ marginBottom: '1.5rem' }}>
            Are you sure you want to delete user <strong>{confirmDelete.username}</strong>? This action cannot be
            undone.
          </p>
          <div style={{ display: 'flex', gap: '0.5rem', justifyContent: 'flex-end' }}>
            <button className="btn-secondary" onClick={() => setConfirmDelete(null)}>
              Cancel
            </button>
            <button className="btn-danger" onClick={() => handleDelete(confirmDelete.id)}>
              Delete
            </button>
          </div>
        </Modal>
      )}

      {/* Modal: API Key created */}
      {createdKey && (
        <Modal open={!!createdKey} onClose={() => setCreatedKey(null)} title={`API Key — ${createdKey.username}`}>
          <p style={{ marginBottom: '1rem', color: 'var(--text-muted)' }}>
            This API key was generated automatically for this user. Copy it now — it is shown only once. Hand it to the
            customer; the key follows this user's role and session access automatically.
          </p>
          <div className="api-key-display">
            <code>{createdKey.apiKey}</code>
            <button
              className="icon-btn-sm"
              title="Copy API Key"
              onClick={() => handleCopyKey(createdKey.apiKey)}
              style={{ color: copied ? 'var(--primary)' : 'var(--text-muted)' }}
            >
              {copied ? <Check size={18} /> : <Copy size={18} />}
            </button>
          </div>
          <p style={{ marginTop: '1rem', fontSize: '0.8125rem', color: 'var(--text-muted)' }}>
            You can view or regenerate this key anytime from the API Key action in the Users list.
          </p>
          <div style={{ display: 'flex', gap: '0.5rem', justifyContent: 'flex-end', marginTop: '1.5rem' }}>
            <button className="btn-primary" onClick={() => setCreatedKey(null)}>
              Done
            </button>
          </div>
        </Modal>
      )}

      {/* Modal: View / Regenerate user API key */}
      {keyModalUser && (
        <Modal
          open={!!keyModalUser}
          onClose={() => {
            setKeyModalUser(null);
            setRotatedKey(null);
            setCopied(false);
          }}
          title={`API Key — ${keyModalUser.username}`}
        >
          {keyLoading ? (
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '2rem' }}>
              <Loader2 className="animate-spin" size={24} />
            </div>
          ) : keyError && !rotatedKey ? (
            // A failed key lookup must not read as "no key exists" — regenerating on that
            // false claim would revoke a live key. Offer a retry instead.
            <>
              <p style={{ marginBottom: '1rem', color: 'var(--error)' }} role="alert">
                {t('users.apiKeyLoadError')}
              </p>
              <div style={{ display: 'flex', gap: '0.5rem', justifyContent: 'flex-end', marginTop: '1.5rem' }}>
                <button className="btn-secondary" onClick={() => setKeyModalUser(null)}>
                  Close
                </button>
                <button className="btn-primary" onClick={() => void refetchUserKey()}>
                  {t('common.retry')}
                </button>
              </div>
            </>
          ) : rotatedKey ? (
            <>
              <p style={{ marginBottom: '1rem', color: 'var(--text-muted)' }}>
                The old key was revoked. This is the new key — copy it now, it is shown only once.
              </p>
              <div className="api-key-display">
                <code>{rotatedKey.apiKey}</code>
                <button
                  className="icon-btn-sm"
                  title="Copy API Key"
                  onClick={() => handleCopyKey(rotatedKey.apiKey)}
                  style={{ color: copied ? 'var(--primary)' : 'var(--text-muted)' }}
                >
                  {copied ? <Check size={18} /> : <Copy size={18} />}
                </button>
              </div>
              <div style={{ display: 'flex', gap: '0.5rem', justifyContent: 'flex-end', marginTop: '1.5rem' }}>
                <button
                  className="btn-secondary"
                  onClick={() => {
                    setRotatedKey(null);
                    setCopied(false);
                  }}
                >
                  Close
                </button>
              </div>
            </>
          ) : (
            <>
              {userKey ? (
                <div className="form-row">
                  <label>Current API Key</label>
                  <div className="api-key-prefix">
                    <code>{userKey.keyPrefix}••••••••••••••••••••••••••••</code>
                    <span className={`badge ${userKey.isActive ? 'active' : 'inactive'}`}>
                      {userKey.isActive ? 'Active' : 'Revoked'}
                    </span>
                  </div>
                </div>
              ) : (
                <p style={{ marginBottom: '1rem', color: 'var(--text-muted)' }}>No API key exists for this user yet.</p>
              )}
              <p style={{ marginBottom: '1rem', fontSize: '0.8125rem', color: 'var(--text-muted)' }}>
                Regenerating revokes the current key immediately and issues a fresh one. The plaintext key is only
                stored hashed, so it is shown once at generation.
              </p>
              <div style={{ display: 'flex', gap: '0.5rem', justifyContent: 'flex-end', marginTop: '1.5rem' }}>
                <button className="btn-secondary" onClick={() => setKeyModalUser(null)}>
                  Close
                </button>
                <button
                  className="btn-primary"
                  onClick={() => handleRotateKey(keyModalUser)}
                  disabled={rotateKeyMutation.isPending}
                >
                  {rotateKeyMutation.isPending ? (
                    <Loader2 className="animate-spin" size={16} />
                  ) : (
                    <RefreshCw size={16} />
                  )}
                  Regenerate API Key
                </button>
              </div>
            </>
          )}
        </Modal>
      )}
    </div>
  );
}
