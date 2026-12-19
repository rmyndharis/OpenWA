import { Entity, Column, PrimaryGeneratedColumn, CreateDateColumn, Index } from 'typeorm';

export enum AuditAction {
  // API Key events
  API_KEY_CREATED = 'api_key_created',
  API_KEY_UPDATED = 'api_key_updated',
  API_KEY_USED = 'api_key_used',
  API_KEY_REVOKED = 'api_key_revoked',
  API_KEY_DELETED = 'api_key_deleted',
  API_KEY_AUTH_FAILED = 'api_key_auth_failed',

  // Dashboard browser sessions: a cookie minted from an API key, and a logout or replacement that
  // revoked a live one. The key and client recorded here are the only trail of where a cookie came from.
  BROWSER_SESSION_CREATED = 'browser_session_created',
  BROWSER_SESSION_ENDED = 'browser_session_ended',

  // Rate-limit enforcement (sampled: at most one row per subject+kind per minute — see
  // EventsGateway — so enforcing a limit never becomes an audit-write flood of its own).
  RATE_LIMIT_EXCEEDED = 'rate_limit_exceeded',

  // Queue dashboard (Bull Board) events
  QUEUE_BOARD_MUTATED = 'queue_board_mutated',

  // Session events
  SESSION_CREATED = 'session_created',
  SESSION_STARTED = 'session_started',
  SESSION_STOPPED = 'session_stopped',
  SESSION_FORCE_KILLED = 'session_force_killed',
  SESSION_LOGGED_OUT = 'session_logged_out',
  SESSION_DELETED = 'session_deleted',
  SESSION_CONFIG_UPDATED = 'session_config_updated',
  SESSION_QR_GENERATED = 'session_qr_generated',
  SESSION_CONNECTED = 'session_connected',
  SESSION_DISCONNECTED = 'session_disconnected',
  // WhatsApp's own judgement of the account, not our connection to it. Unlike SESSION_CONNECTED (never
  // emitted) and SESSION_DISCONNECTED (emitted only for a terminal unlink), these are always audited:
  // they are rare, they are not reconnect noise, and the in-memory store that serves
  // them to the API does not survive a restart — so the audit log is the only durable record of when
  // an account was restricted and for how long.
  SESSION_RESTRICTED = 'session_restricted',
  SESSION_RESTRICTION_LIFTED = 'session_restriction_lifted',
  // A ready link was refused because a different WhatsApp number scanned a session already bound to
  // another. Rare, security-relevant, and the in-memory error store that serves the reason to the API
  // does not survive a restart, so the audit row is the only durable record that a rebind was blocked.
  SESSION_REBIND_REJECTED = 'session_rebind_rejected',
  // A session reported a phone number under a second privacy id (lid) while the earlier lid still maps to
  // it: the number changed hands or its holder moved lid, and a chat-restricted key naming either lid or
  // the number reaches both. Pairs the table already held are not reported, unless a lid has left the
  // gateway's mapping cache, which counts as new. Filed under the session that made the report.
  PHONE_SECOND_LID_REPORTED = 'phone_second_lid_reported',

  // Message events
  MESSAGE_SENT = 'message_sent',
  MESSAGE_FAILED = 'message_failed',
  // Send-pacing enforcement. SEND_PACING_BLOCKED is sampled per session (at most one row per
  // session per minute, carrying the suppressed count) on the RATE_LIMIT_EXCEEDED precedent: a
  // session that hits its daily cap keeps being refused for the rest of the day, and one row per
  // refused send would make enforcing the limit an audit flood of its own. A breaker trip is rare
  // and alert-worthy, so it is never sampled.
  SEND_PACING_BLOCKED = 'send_pacing_blocked',
  SEND_BREAKER_TRIPPED = 'send_breaker_tripped',

  // Webhook events
  WEBHOOK_CREATED = 'webhook_created',
  WEBHOOK_UPDATED = 'webhook_updated',
  WEBHOOK_DELETED = 'webhook_deleted',
  WEBHOOK_TRIGGERED = 'webhook_triggered',
  WEBHOOK_FAILED = 'webhook_failed',
  WEBHOOK_DELIVERIES_REDRIVEN = 'webhook_deliveries_redriven',

  // Integration plugin-instance events
  INTEGRATION_INSTANCE_CREATED = 'integration_instance_created',
  INTEGRATION_INSTANCE_UPDATED = 'integration_instance_updated',
  INTEGRATION_INSTANCE_SECRET_REGENERATED = 'integration_instance_secret_regenerated',
  INTEGRATION_INSTANCE_DELETED = 'integration_instance_deleted',
  INTEGRATION_INSTANCE_REDRIVEN = 'integration_instance_redriven',

  // Plugin management (ADMIN-only: a plugin is third-party code that runs in the gateway process).
  PLUGIN_INSTALLED = 'plugin_installed',
  PLUGIN_UPDATED = 'plugin_updated',
  PLUGIN_UNINSTALLED = 'plugin_uninstalled',
  PLUGIN_ENABLED = 'plugin_enabled',
  PLUGIN_DISABLED = 'plugin_disabled',
  PLUGIN_CONFIG_UPDATED = 'plugin_config_updated',
  PLUGIN_SESSIONS_UPDATED = 'plugin_sessions_updated',

  // Infrastructure events (ADMIN-only operations on the infra module: credential-bearing config
  // mutation, server restart / Docker orchestration, and full-DB / storage export+import).
  INFRA_CONFIG_SAVED = 'infra_config_saved',
  INFRA_RESTART_REQUESTED = 'infra_restart_requested',
  INFRA_DATA_EXPORTED = 'infra_data_exported',
  INFRA_DATA_IMPORTED = 'infra_data_imported',
  INFRA_STORAGE_EXPORTED = 'infra_storage_exported',
  INFRA_STORAGE_IMPORTED = 'infra_storage_imported',
}

export enum AuditSeverity {
  INFO = 'info',
  WARN = 'warn',
  ERROR = 'error',
}

@Entity('audit_logs')
export class AuditLog {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Index('IDX_audit_logs_action')
  @Column({ type: 'varchar', length: 50 })
  action!: AuditAction;

  @Column({ type: 'varchar', length: 10, default: AuditSeverity.INFO })
  severity!: AuditSeverity;

  @Index('IDX_audit_logs_apiKeyId')
  @Column({ type: 'varchar', length: 36, nullable: true })
  apiKeyId!: string | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  apiKeyName!: string | null;

  @Index('IDX_audit_logs_sessionId')
  @Column({ type: 'varchar', length: 36, nullable: true })
  sessionId!: string | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  sessionName!: string | null;

  @Column({ type: 'varchar', length: 45, nullable: true })
  ipAddress!: string | null;

  @Column({ type: 'varchar', length: 500, nullable: true })
  userAgent!: string | null;

  @Column({ type: 'varchar', length: 10, nullable: true })
  method!: string | null;

  @Column({ type: 'varchar', length: 500, nullable: true })
  path!: string | null;

  @Column({ type: 'int', nullable: true })
  statusCode!: number | null;

  // The "main" database connection supports SQLite (default) and PostgreSQL
  // (MAIN_DATABASE_TYPE=postgres); simple-json stores JSON as TEXT on both dialects.
  @Column({ type: 'simple-json', nullable: true })
  metadata!: Record<string, unknown> | null;

  @Column({ type: 'text', nullable: true })
  errorMessage!: string | null;

  @Index('IDX_audit_logs_createdAt')
  @CreateDateColumn()
  createdAt!: Date;
}
