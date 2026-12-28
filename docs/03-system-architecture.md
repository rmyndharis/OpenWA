# 03 - System Architecture

## 3.1 Architecture Overview

### High-Level Architecture

```mermaid
flowchart TB
    subgraph Clients["Clients"]
        C1[External Apps]
        C2[Dashboard]
        C3[n8n/Automation]
    end

    subgraph OpenWA["OpenWA Platform"]
        subgraph API["API Layer"]
            REST[REST API<br/>NestJS]
            WS[WebSocket<br/>Real-time]
            SWAGGER[Swagger<br/>Documentation]
        end

        subgraph Core["Core Services"]
            SM[Session<br/>Manager]
            MM[Message<br/>Manager]
            WH[Webhook<br/>Manager]
            QM[Queue<br/>Manager]
        end

        subgraph Engine["WhatsApp Engine (pluggable)"]
            WW[whatsapp-web.js<br/>Puppeteer/Chromium]
            BY[Baileys<br/>WebSocket/No browser]
        end

        subgraph Storage["Storage Layer"]
            DB[(Database<br/>PostgreSQL/SQLite)]
            REDIS[(Redis<br/>Cache/Queue)]
            FS[File Storage<br/>Media Files]
        end
    end

    subgraph External["External"]
        WA[WhatsApp<br/>Servers]
        WEBHOOK[Webhook<br/>Endpoints]
    end

    Clients --> API
    API --> Core
    Core --> Engine
    Core --> Storage
    Engine --> WA
    Core --> WEBHOOK
```

### Component Interaction

```mermaid
sequenceDiagram
    participant Client
    participant API as REST API
    participant SM as Session Manager
    participant Engine as WA Engine
    participant DB as Database
    participant WA as WhatsApp

    Client->>API: POST /api/sessions
    API->>SM: create()
    SM->>DB: Save session (status created)
    API-->>Client: Session
    Client->>API: POST /api/sessions/:sessionId/start
    API->>SM: start()
    SM->>Engine: Initialize
    Engine->>WA: Connect
    WA-->>Engine: QR Code
    Engine-->>SM: QR Ready (status qr_ready)
    API-->>Client: Session
    Client->>API: GET /api/sessions/:sessionId/qr (or the session.qr event)
    API-->>Client: QR Code response
```

## 3.2 Pluggable Architecture Philosophy

OpenWA is designed with a **Pluggable Architecture** that allows infrastructure components to be swapped without changing application code. This enables flexible deployments ranging from minimal single-session bots to multi-replica HA clusters.

> **Note (stateful engine ownership & multi-replica HA):** the live WhatsApp engine layer is stateful
> and held in-process (an in-memory `Map` in `EngineRegistry`), so each session runs on one owning
> replica at a time. Multi-replica deployments pin sessions via database leases, forward session-scoped
> HTTP requests to the owning replica over internal HTTP (`SESSION_PROXY_SECRET`), fan out WebSocket
> events and cross-replica WebSocket evictions through Redis (`@socket.io/redis-adapter` and
> `openwa:ws:evict`), and share state through PostgreSQL (`DATABASE_TYPE=postgres` and
> `MAIN_DATABASE_TYPE=postgres`) plus Redis pub/sub.
> See [13 - Horizontal Scaling](13-horizontal-scaling.md).

### Design Philosophy

```mermaid
flowchart TB
    subgraph Philosophy["Core Design Principles"]
        P1[Program to Interfaces]
        P2[Dependency Injection]
        P3[Configuration-driven]
        P4[Zero Code Changes]
    end

    subgraph Benefits["Benefits"]
        B1[Scale Up/Down Freely]
        B2[Test in Isolation]
        B3[Swap Implementations]
        B4[Environment-specific Config]
    end

    P1 --> B3
    P2 --> B2
    P3 --> B4
    P4 --> B1
```

**Key Principles:**

| Principle                 | Description                                                                                                   | Example                                                 |
| ------------------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| **Program to Interfaces** | Core code depends on the `IWhatsAppEngine` abstraction, never on a concrete library                           | `IWhatsAppEngine` instead of `whatsapp-web.js` `Client` |
| **Dependency Injection**  | Services are wired via NestJS DI (constructor injection of `EngineFactory`, `StorageService`, `CacheService`) | `constructor(private engineFactory: EngineFactory)`     |
| **Configuration-driven**  | Backend selection via environment variables                                                                   | `STORAGE_TYPE=s3`, `ENGINE_TYPE=baileys`                |
| **Zero Code Changes**     | Switch backends without modifying application code                                                            | Change `.env`, restart                                  |

### Adapter Categories

The WhatsApp engine is the one true plug-in interface (`IWhatsAppEngine`, with concrete
adapters resolved through the plugin loader). The other "pluggable" backends are not behind a
formal `I*Adapter` interface — they are single services that branch internally on a config value:
`StorageService` (`storageType` = `local` | `s3`), `CacheService` (Redis or fail-open no-op), and
the TypeORM `data` connection (`sqlite` | `postgres`).

```mermaid
flowchart LR
    subgraph Core["Application Core"]
        APP[Business Logic]
    end

    subgraph Boundaries["Swappable Boundaries"]
        IE[IWhatsAppEngine<br/>interface + plugin loader]
        SS[StorageService<br/>storageType branch]
        CS[CacheService<br/>Redis / no-op]
        DC[TypeORM 'data' conn<br/>sqlite / postgres]
    end

    subgraph Implementations["Backends"]
        subgraph Engine
            E1[whatsapp-web.js]
            E2[Baileys]
        end
        subgraph Database
            D1[SQLite]
            D2[PostgreSQL]
        end
        subgraph Storage
            S1[Local FS]
            S2[S3 / MinIO]
        end
        subgraph Cache
            C1[Redis]
            C2[Disabled - no-op]
        end
    end

    APP --> Boundaries
    IE -.-> Engine
    DC -.-> Database
    SS -.-> Storage
    CS -.-> Cache
```

### WhatsApp Identity Contract (engine-neutral ids)

WhatsApp addresses the same entity through several id dialects, and each engine speaks a different one:
whatsapp-web.js uses `<phone>@c.us`, while Baileys speaks the raw protocol forms `<phone>@s.whatsapp.net`
and `<lid>@lid` (a privacy id whose number is **not** a phone number). To keep application code, the
REST/webhook payloads, and plugins free of that, the **engine boundary is an anti-corruption layer**:
every WhatsApp id an engine emits in a neutral field (`from` / `to` / `chatId` / `author`, contact and
chat `id`) is reduced to one small **neutral dialect**:

| Neutral form                                            | Meaning                                                                             |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `<phone>@c.us`                                          | a user, by phone (the raw `@s.whatsapp.net` form folds into this)                   |
| `<id>@g.us`                                             | a group                                                                             |
| `<lid>@lid`                                             | a user known **only** by privacy id - phone genuinely unknown (a first-class state) |
| `status@broadcast`, `<id>@newsletter`, `<id>@broadcast` | special channels                                                                    |

Never `@s.whatsapp.net`, never a `:device` suffix. **Resolution rule:** prefer `@c.us` (resolve a lid
to its phone when the mapping is known), and fall back to `@lid` only when it can't be resolved - an
unresolved lid is never faked into a phone number. WhatsApp's Meta-hosted dialects fold in here
too: `<n>@hosted` is the same account as `<n>@c.us` and normalizes to it, and `<lid>@hosted.lid`
normalizes like any other lid. Baileys makes the same fold itself on every inbound message.

The shared implementation lives in `src/engine/identity/wa-id.ts` (`parseWaId` / `toNeutralJid`); the
contract is documented on the `IWhatsAppEngine` interface.

> **Rollout status:** the contract is applied per-engine. On Baileys it covers **inbound event
> payloads** (message / revoked / reaction, group, call and presence events), the ids returned by the
> contact, chat and blocklist listings and by the number check, and **outbound ids**: sends, message
> actions and contact / group-participant writes fold a neutral id back to the engine dialect with
> `toEngineJid` (`baileys-session-store.ts`).

### Engine Lifecycle State Machine

A WhatsApp engine moves through the `EngineStatus` enum
(`engine/interfaces/whatsapp-engine.interface.ts`). The adapter reports the current value via
`getStatus()` and pushes transitions to the host through the `onStateChanged` callback supplied to
`initialize()`:

```mermaid
stateDiagram-v2
    [*] --> Disconnected: Create instance
    Disconnected --> Initializing: initialize(callbacks)
    Initializing --> QrReady: QR emitted
    QrReady --> Authenticating: QR scanned
    Authenticating --> Ready: Auth success
    Initializing --> Failed: Terminal error (onError)
    Authenticating --> Failed: Credentials rejected
    Ready --> Disconnected: disconnect() / dropped link
    Ready --> Failed: Fatal error
    Ready --> ActionRequired: Onboarding modal needs a person (whatsapp-web.js)
    ActionRequired --> Disconnected: disconnect() / dropped link
    Disconnected --> [*]
    Failed --> [*]
```

```typescript
// engine/interfaces/whatsapp-engine.interface.ts
export enum EngineStatus {
  DISCONNECTED = 'disconnected',
  INITIALIZING = 'initializing',
  QR_READY = 'qr_ready',
  AUTHENTICATING = 'authenticating',
  READY = 'ready',
  ACTION_REQUIRED = 'action_required',
  FAILED = 'failed',
}
```

There is no generic `IAdapterLifecycle`/`AdapterState` abstraction — only the engine carries an
explicit status enum. Storage, cache, and the database connection have no separate lifecycle type;
they follow the standard NestJS provider lifecycle (`OnModuleInit` / `OnModuleDestroy`).

### Dependency Injection & Module Wiring

OpenWA does **not** use a dynamic `AdaptersModule` or string DI tokens. `AppModule`
(`src/app.module.ts`) imports concrete feature modules directly and configures two **named TypeORM
connections**:

- **`main`** (SQLite by default at `./data/main.sqlite`, or opt-in PostgreSQL via
  `MAIN_DATABASE_TYPE=postgres`): owns the auth (`api_keys`, `browser_sessions`), audit
  (`audit_logs`), and shared plugin state (`plugin_registry`, `plugin_kv`) entities.
- **`data`** — the pluggable user-data connection: `sqlite` (default) or `postgres`, selected by
  `DATABASE_TYPE`. Owns the session/webhook/message/template/engine entities, plus the
  integration-fabric (`plugin_instances`, `ingress_events`, `conversation_mappings`,
  `integration_delivery_failures`), status-store (`status_updates`) and automation
  (`automation_rules`) entities.

The engine is provided by `EngineModule` as the `EngineFactory` **class** (a normal injectable, not a
string token). Storage and cache are provided as the `StorageService` and `CacheService` classes by
their respective modules.

```typescript
// src/app.module.ts (shape)
@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, load: [configuration], validate: validateEnv }),

    // Auth, audit, browser sessions, shared plugin state: sqlite (default) | postgres via MAIN_DATABASE_TYPE
    TypeOrmModule.forRootAsync({ name: 'main' /* ... ./data/main.sqlite or postgres ... */ }),

    // Pluggable user data — sqlite | postgres via DATABASE_TYPE
    TypeOrmModule.forRootAsync({ name: 'data' /* ... */ }),

    CacheModule, // provides CacheService
    StorageModule, // provides StorageService
    EngineModule, // provides EngineFactory
    SessionModule,
    MessageModule,
    WebhookModule /* ...other feature modules... */,
  ],
})
export class AppModule {}
```

### Using the Backends in Services

Services receive the backends by **constructor injection of the concrete class** — there is no
`@Inject('…_ADAPTER')` token:

```typescript
@Injectable()
export class SomeService {
  constructor(
    private readonly storage: StorageService, // branches local vs s3 internally
    private readonly cache: CacheService, // Redis when enabled, else a no-op
  ) {}

  async saveMedia(filePath: string, data: Buffer) {
    await this.storage.putFile(filePath, data); // path-safety guarded
    const cacheUp = await this.cache.isAvailable(); // false when Redis is disabled or unreachable
  }
}
```

### Runtime Configuration Flow

```mermaid
sequenceDiagram
    participant Env as .env File
    participant Config as ConfigService
    participant Svc as StorageService
    participant App as Application

    Note over Env: STORAGE_TYPE=s3
    Env->>Config: Load + validateEnv
    Config->>Svc: storage.type = 's3'
    Svc->>Svc: construct S3Client (forcePathStyle only when S3_ENDPOINT is set)
    App->>Svc: putFile / getFile (unaware of backend)
```

### Backend Selection Matrix

| Environment             | Database   | Storage  | Cache    | Engine          | Use Case                  |
| ----------------------- | ---------- | -------- | -------- | --------------- | ------------------------- |
| **Development**         | SQLite     | Local    | Disabled | whatsapp-web.js | Fast iteration, testing   |
| **Testing**             | SQLite     | Local    | Disabled | whatsapp-web.js | CI/CD, unit tests         |
| **Staging**             | PostgreSQL | Local    | Redis    | whatsapp-web.js | Pre-production validation |
| **Production (Small)**  | SQLite     | Local    | Disabled | whatsapp-web.js | 1-3 sessions, VPS         |
| **Production (Medium)** | PostgreSQL | Local    | Redis    | whatsapp-web.js | 5-10 sessions             |
| **Production (Large)**  | PostgreSQL | S3/MinIO | Redis    | whatsapp-web.js | 10+ sessions, HA          |

### Hot-Swap Considerations

> **Note:** Adapter hot-swap (changing adapter without restart) is **not supported** in v1.0. Changing adapter requires application restart.

Future considerations for hot-swap:

- Graceful connection draining
- State migration between adapters
- Zero-downtime switching

```mermaid
flowchart TD
    A[Config Change Detected] --> B{Hot-swap Supported?}
    B -->|v1.0: No| C[Log Warning]
    C --> D[Require Restart]

    B -->|Future: Yes| E[Drain Connections]
    E --> F[Initialize New Adapter]
    F --> G[Migrate State]
    G --> H[Switch Traffic]
    H --> I[Shutdown Old Adapter]
```

## 3.3 Layered Architecture

### Layered Architecture Pattern

```mermaid
flowchart TB
    subgraph Presentation["Presentation Layer"]
        direction LR
        REST[REST Controllers]
        WS[WebSocket Gateways]
        SWAGGER[OpenAPI Docs]
    end

    subgraph Application["Application Layer"]
        direction LR
        SESS[Session Service]
        MSG[Message Service]
        WH[Webhook Service]
        AUTH[Auth Service]
    end

    subgraph Domain["Domain Layer"]
        direction LR
        ENT[Entities]
        REPO[Repository Interfaces]
        EVT[Domain Events]
    end

    subgraph Infrastructure["Infrastructure Layer"]
        direction LR
        DB[Database]
        CACHE[Redis]
        ENGINE[WA Engine]
        HTTP[HTTP Client]
    end

    Presentation --> Application
    Application --> Domain
    Application --> Infrastructure
    Domain --> Infrastructure
```

## 3.4 Module Structure

### NestJS Module Organization

Trimmed to the load-bearing directories — `src/modules/` holds 31 feature modules. Only `*.module.ts`
is common to all of them; the rest of the shape varies. Most pair a `*.controller.ts` with a
`*.service.ts`, but `events/` is a WebSocket gateway, `mcp/` an MCP server and `queue/` pure BullMQ
wiring (none of the three has either); `docker/`, `status-store/`, `chat-media/` and `takeover/` are
service-only; `health/` and `settings/` are controller-only (`infra/` gained `infra-data.service.ts`); and 9 modules own an `entities/` directory:

```
src/
├── main.ts                     # Application entry point
├── app.module.ts               # Root module (imports feature modules, both TypeORM connections)
│
├── common/                     # Shared, non-feature code
│   ├── cache/                  # CacheService (ioredis)
│   ├── storage/                # StorageService (local | s3)
│   ├── errors/  interceptors/  media/  metrics/  middleware/
│   ├── security/  services/    # services/ holds logger.service.ts
│   └── throttler/  transformers/  utils/
│
├── config/                     # configuration.ts, env.validation.ts, feature-flags.ts,
│                               # app-validation.ts, swagger.config.ts, … (no config.module.ts)
│
├── core/                       # Host-side extension machinery
│   ├── plugins/                # Plugin loader + sandbox
│   ├── hooks/
│   └── agent-tools/
│
├── engine/                     # WhatsApp engine abstraction
│   ├── engine.module.ts
│   ├── engine.factory.ts
│   ├── adapters/               # whatsapp-web-js.adapter.ts, baileys.adapter.ts, mappers, stores
│   ├── builtin/                # Built-in engine plugins: baileys/, whatsapp-web-js/
│   ├── identity/               # Neutral WhatsApp id helpers + lid-mapping store
│   ├── interfaces/             # whatsapp-engine.interface.ts
│   └── types/
│
├── modules/                    # Feature modules
│   ├── session/                # Session management (no separate repository class)
│   ├── message/  webhook/  contact/  group/  template/  label/  profile/  catalog/
│   ├── channel/  status/  status-store/  search/  stats/  call/
│   ├── auth/                   # API-key auth: auth.service.ts, guards/, decorators/, entities/
│   ├── queue/                  # BullMQ wiring + processors/
│   ├── integration/            # Integration fabric (plugin instances, ingress, mappings)
│   ├── automation/            # Autoreply rules (automation_rules, exported and restored with the other migration tables)
│   ├── media/  chat-media/    # Inbound media handling + the optional chat-media archive
│   ├── takeover/
│   └── plugins/  mcp/  events/  infra/  docker/  settings/  metrics/  audit/  health/
│
└── database/                   # data-source.ts / data-source-main.ts
    ├── migrations/             # 'data' connection
    └── migrations-main/        # 'main' connection (auth + audit)
```

## 3.5 Core Components Design

### 3.5.1 Session Manager

The diagram below is conceptual: `SessionManager` is the role played by `SessionService`
(`src/modules/session/session.service.ts`), which injects the TypeORM `Repository<Session>` directly —
there is no `SessionRepository` class in the codebase. The live-engine map itself lives in
`EngineRegistry` (`src/engine/engine-registry.service.ts`), the narrow port that capability services
inject when they only need the running engine for a session; `SessionEngineLifecycle` is its only writer.

```mermaid
classDiagram
    class SessionManager {
        -engines: EngineRegistry
        -sessionRepository: Repository~Session~
        -engineFactory: EngineFactory
        +createSession(config): Session
        +getSession(id): Session
        +deleteSession(id): void
        +getAllSessions(): Session[]
        +restoreSessions(): void
    }

    class Session {
        +id: string
        +name: string
        +status: SessionStatus
        +engine: WhatsAppEngine
        +config: SessionConfig
        +createdAt: Date
        +start(): void
        +stop(): void
        +getQR(): string
    }

    class SessionStatus {
        <<enumeration>>
        CREATED
        INITIALIZING
        QR_READY
        AUTHENTICATING
        READY
        DISCONNECTED
        ACTION_REQUIRED
        FAILED
    }

    class WhatsAppEngine {
        <<interface>>
        +initialize(callbacks): Promise~void~
        +sendTextMessage(chatId, text): Promise~MessageResult~
        +getStatus(): EngineStatus
        +getContacts(): Promise~Contact[]~
        +disconnect(): Promise~void~
    }

    SessionManager --> Session
    Session --> SessionStatus
    Session --> WhatsAppEngine
```

### 3.5.2 Message Flow

```mermaid
flowchart TB
    subgraph Outbound["Outbound Message Flow"]
        A1[API Request] --> V1[Validate]
        V1 --> E1[Engine Send]
        E1 --> R1[Response]
    end

    subgraph Inbound["Inbound Message Flow"]
        E2[Engine Event] --> P2[Process]
        P2 --> S2[Store]
        S2 --> W2[Webhook Dispatch]
        W2 --> D2[Deliver]
    end
```

### 3.5.3 Webhook System

```mermaid
classDiagram
    class WebhookManager {
        -webhooks: Webhook[]
        -httpClient: HttpService
        -queue: Queue
        +registerWebhook(config): Webhook
        +removeWebhook(id): void
        +dispatch(event): void
        -deliverWithRetry(webhook, payload): void
    }

    class Webhook {
        +id: string
        +url: string
        +events: EventType[]
        +secret: string
        +active: boolean
        +retryCount: number
        +headers: Record
    }

    class WebhookPayload {
        +event: EventType
        +timestamp: string
        +sessionId: string
        +idempotencyKey: string
        +deliveryId: string
        +data: object
    }

    class EventType {
        <<enumeration>>
        message.received
        message.sent
        message.ack
        session.status
        session.qr
    }

    WebhookManager --> Webhook
    WebhookManager --> WebhookPayload
    Webhook --> EventType
```

`timestamp` is an ISO 8601 string. The body carries no signature: when the webhook has a secret, the
HMAC travels in the `X-OpenWA-Signature: sha256=<hex>` header. `EventType` shows a few of the dotted
event names; `WEBHOOK_EVENTS` in `src/modules/webhook/dto/webhook.dto.ts` is the full list.

## 3.6 Data Flow Diagrams

### 3.6.1 Send Message Flow

```mermaid
flowchart LR
    subgraph Request["1. Request"]
        A[Client] -->|POST /messages| B[Controller]
    end

    subgraph Validation["2. Validation"]
        B --> C{Valid?}
        C -->|No| D[400 Error]
        C -->|Yes| E[Service]
    end

    subgraph Processing["3. Processing"]
        E --> F[Get Session]
        F --> G{Engine loaded?}
        G -->|No| H[400 Error]
        G -->|Yes| S[Store PENDING row]
        S --> K[Engine send]
    end

    subgraph Execution["4. Execution"]
        K -->|Not ready| H2[409 Error\nrow marked FAILED, message:failed]
        K -->|Accepted| L[WhatsApp]
    end

    subgraph Response["5. Response"]
        L --> M[Success]
        M --> N[Update row to SENT]
        N --> O[Response]
    end
```

### 3.6.2 Webhook Delivery Flow

```mermaid
flowchart TB
    A[Event Triggered] --> B[Create Payload]
    B --> Q{QUEUE_ENABLED?}
    Q -->|No, default| D1[Direct in-process delivery]
    Q -->|Yes| D2[BullMQ delivery job]
    D1 --> E[Sign & POST]
    D2 --> E
    E --> F{Deliver}
    F -->|Success| G[Mark Delivered]
    F -->|Failed| H{Attempts < webhook.retryCount?}
    H -->|Yes| I[Delay & Retry]
    I --> E
    H -->|No| J[Mark Failed]
    J --> K[Log Error]
```

## 3.7 Technology Architecture

### 3.7.1 Runtime Environment

```mermaid
flowchart TB
    subgraph Container["Docker Container"]
        subgraph Node["Node.js Runtime"]
            NEST[NestJS Application]
            WW[whatsapp-web.js<br/>or Baileys]
        end

        subgraph Browser["Headless Browser (wwebjs only)"]
            CHROME[Chromium]
        end

        Node -.->|ENGINE_TYPE=whatsapp-web.js| Browser
    end

    subgraph External["External Services"]
        PG[(PostgreSQL)]
        RD[(Redis)]
    end

    Container --> External
```

### 3.7.2 Deployment Architecture

```mermaid
flowchart TB
    subgraph Production["Production Environment"]
        API[OpenWA API<br/>single instance]
        VOL[(Session-data volume<br/>auth dirs)]

        API --- VOL
        API --> DB[(PostgreSQL)]
        API --> REDIS[(Redis)]
    end

    subgraph Storage["External Storage"]
        S3[S3/MinIO<br/>Live media store]
    end

    API --> S3
```

> Multi-replica deployment behind a load balancer is a future design, not the shipped topology — the
> live engines are held in-process, so one API instance owns a session-data volume. See the
> single-instance note in §3.2 and [13 - Horizontal Scaling](13-horizontal-scaling.md).

## 3.8 API Architecture

### RESTful API Design

```mermaid
flowchart LR
    subgraph Endpoints["API Endpoints"]
        direction TB
        S["/api/sessions"]
        M["/api/sessions/:sessionId/messages"]
        W["/api/sessions/:sessionId/webhooks"]
        C["/api/sessions/:sessionId/contacts"]
        G["/api/sessions/:sessionId/groups"]
        H["/api/health"]
    end

    subgraph Methods["HTTP Methods"]
        GET
        POST
        PUT
        DELETE
    end

    subgraph Format["Response Format"]
        JSON[JSON Response]
        ERR[Error Format]
        PAGE[Pagination]
    end
```

### API Response Structure

Responses are the **raw handler payload** — there is no `{success, data, meta}` envelope.
A controller that returns an object sends exactly that object; a list endpoint returns a bare array.
Errors use the NestJS default shape, except on the few routes that define their own error body (the readiness
probe, the plugin ingress and the `/mcp` endpoint).

```typescript
// Success Response — the resource itself
{
  "id": "abc",
  "name": "my-session",
  "status": "ready"
}

// List Response — a bare array
[
  { "id": "abc", "name": "my-session", "status": "ready" },
  { "id": "def", "name": "other-session", "status": "disconnected" }
]

// Error Response — NestJS default shape
{
  "statusCode": 404,
  "message": "Session with id 'xxx' not found",
  "error": "Not Found"
}
```

## 3.9 Security Architecture

```mermaid
flowchart TB
    subgraph External["External Request"]
        R[Request]
    end

    subgraph Security["Security Layers"]
        R --> HTTPS[HTTPS/TLS at the reverse proxy]
        HTTPS --> CORS[CORS Check]
        CORS --> RATE[Rate Limiter]
        RATE --> AUTH[API Key Auth]
        AUTH --> VAL[Input Validation]
        VAL --> APP[Application]
    end

    subgraph Internal["Internal Security"]
        APP --> LOG[Audit Logging]
    end
```

The gateway serves plain HTTP, so TLS is terminated at the operator's reverse proxy, and the gateway does not
encrypt stored data itself. See [04 - Security Design](./04-security-design.md#44-data-encryption).

## 3.10 Error Handling Architecture

Handlers throw NestJS's own HTTP exceptions; NestJS's built-in `BaseExceptionFilter` renders them.
There is no custom filter and no custom exception base class — see
[08 - Development Guidelines](./08-development-guidelines.md) for the domain errors in
`src/common/errors/` and the status each maps to.

```mermaid
flowchart TB
    E[Error Occurs] --> T{Error Type}

    T -->|Validation fails| V[BadRequestException 400]
    T -->|Missing resource| N[NotFoundException 404]
    T -->|Bad/absent key| A[UnauthorizedException 401]
    T -->|Role or scope refused| FB[ForbiddenException 403]
    T -->|Engine cannot do this| NI[EngineNotSupportedError → 501]
    T -->|Engine not ready| C[EngineNotReadyError → 409]
    T -->|Engine transport down| SU[EngineTransportError → 503]
    T -->|Unhandled| S[InternalServerErrorException 500]

    V --> F[NestJS BaseExceptionFilter]
    N --> F
    A --> F
    FB --> F
    NI --> F
    C --> F
    SU --> F
    S --> F

    F --> R["{ statusCode, message, error? }"]
    S --> L[Log with stack]
```

DTO validation with detail disabled (the production default) returns `{ statusCode: 400, message: "Bad Request" }` without an `error` field; see [Error Response](./06-api-specification.md#error-response).

## 3.11 Scalability Considerations

> **Partially implemented; still deploy `replicas: 1`.** Live engines are held in an in-process `Map`
> in `EngineRegistry`. Each session carries an owner lease (`nodeId`, `nodeUrl`, `leaseExpiresAt`)
> claimed by `SessionOwnershipService`, a takeover sweep adopts sessions whose lease lapsed, and when
> `NODE_URL` is set `SessionProxyInterceptor` forwards session-scoped requests to the owner node.
> OpenWA still runs as one API instance per session-data volume; the two sketches below are retained
> for planning. See the single-instance note in §3.2 and [13 - Horizontal Scaling](13-horizontal-scaling.md).

### Horizontal Scaling Strategy (sketch)

```mermaid
flowchart TB
    subgraph Scaling["Scaling Strategy"]
        direction TB

        subgraph Stateless["Stateless Components"]
            API[API Servers]
            WORKER[Queue Workers]
        end

        subgraph Stateful["Stateful Components"]
            SESSION[Session Instances]
        end

        subgraph Shared["Shared State"]
            DB[(Database)]
            REDIS[(Redis)]
            S3[(Object Storage)]
        end
    end

    Stateless --> Shared
    Stateful --> Shared
```

### Session Affinity (sketch)

```mermaid
flowchart LR
    subgraph Router["Request Router"]
        R[Request] --> H{Has Session ID?}
        H -->|Yes| A[Route to Affinity]
        H -->|No| B[Round Robin]
    end

    A --> I1[Instance 1<br/>Session A, B]
    A --> I2[Instance 2<br/>Session C, D]
    B --> I1
    B --> I2
```

---

## 3.12 Engine Abstraction Layer

> [!IMPORTANT]
> Engine abstraction is critical to mitigate **R001: WhatsApp Protocol Changes** in Risk Management. OpenWA ships two production-ready engines selectable via `ENGINE_TYPE`: `whatsapp-web.js` (default, Chromium/Puppeteer-based) and `baileys` (browser-free, WebSocket/Noise protocol). With the abstraction layer, adding further engines requires no changes to application code.

### Strategy Pattern for Engine

```mermaid
classDiagram
    class IWhatsAppEngine {
        <<interface>>
        +initialize(callbacks): Promise~void~
        +disconnect(): Promise~void~
        +logout(): Promise~void~
        +destroy(): Promise~void~
        +forceDestroy(): Promise~void~
        +getStatus(): EngineStatus
        +getQRCode(): string | null
        +requestPairingCode(phone): Promise~string~
        +sendTextMessage(chatId, text): Promise~MessageResult~
        +sendImageMessage(chatId, media): Promise~MessageResult~
    }

    class WhatsAppWebJsAdapter {
        -client: Client
        +initialize(callbacks): Promise~void~
        +sendTextMessage(): Promise~MessageResult~
    }

    class BaileysAdapter {
        -socket: WASocket
        +initialize(callbacks): Promise~void~
        +sendTextMessage(): Promise~MessageResult~
    }

    class EngineFactory {
        +create(options: EngineCreateOptions): IWhatsAppEngine
    }

    IWhatsAppEngine <|.. WhatsAppWebJsAdapter
    IWhatsAppEngine <|.. BaileysAdapter
    EngineFactory --> IWhatsAppEngine
```

### Engine Interface Definition

Events are **not** delivered through an `on`/`off`/`once` emitter. Instead, the host passes a single
`EngineEventCallbacks` object to `initialize()`; the adapter invokes the registered callbacks for the
lifetime of the engine. Status is an `EngineStatus` **enum** (not a string union), `getQRCode()` is
**synchronous** (`string | null`), and there is no `connect()` / `isReady()` / `getAuthState()` — the
adapter connects inside `initialize()`.

```typescript
// engine/interfaces/whatsapp-engine.interface.ts
export enum EngineStatus {
  DISCONNECTED = 'disconnected',
  INITIALIZING = 'initializing',
  QR_READY = 'qr_ready',
  AUTHENTICATING = 'authenticating',
  READY = 'ready',
  ACTION_REQUIRED = 'action_required',
  FAILED = 'failed',
}

// All inbound signals arrive through callbacks supplied once to initialize().
export interface EngineEventCallbacks {
  onQRCode?: (qr: string) => void;
  onReady?: (phone: string, pushName: string) => void;
  onPushNameChanged?: (pushName: string) => void; // the account's own name synced after onReady (Baileys)
  admitInbound?: (arrival: {
    id: string;
    chatId: string;
    needsRoom: boolean;
    status: boolean;
    fromMe?: boolean;
    author?: string;
  }) => InboundTicket | undefined; // PostgreSQL: reserves room for a download before the emit, and holds a change to the chat, direction and author it names
  onMessage?: (message: IncomingMessage, ticket?: InboundTicket) => void | InboundReceipt; // the receipt reports { conflict: true } when the id already held another message; Baileys drops its copy
  // A change aimed at that id that reads as foreign to the engine's copy waits for the receipt: up to 3 media download
  // timeouts for a message still being processed, then 5 minutes for the session, at most 64 changes at once. A change
  // that cannot wait, or is still waiting when the time runs out, is dropped.
  onMessageCreate?: (message: IncomingMessage, ticket?: InboundTicket) => void; // outgoing (incl. linked-phone sends)
  // earlierChatId: the phone number the chat had before WhatsApp moved it to the lid (whatsapp-web.js).
  onMessageAck?: (messageId: string, status: DeliveryStatus, chatId?: string, earlierChatId?: string) => void;
  onMessageReceipt?: (event: MessageReceiptEvent) => void; // per-recipient group/status receipts (Baileys only)
  onMessageRevoked?: (
    message: RevokedMessage,
    actor?: { fromMe: boolean; participant?: string; admin?: boolean },
  ) => void; // a status post's delete names its sender, a member's group revoke names them and what the roster said (Baileys)
  onMessageReaction?: (event: ReactionEvent) => void;
  onMessageEdited?: (message: EditedMessage) => void;
  onEventResponse?: (event: EventResponseEvent) => void; // an RSVP to a WhatsApp event; Baileys only
  onPollVote?: (event: PollVoteEvent) => void; // a voter's new selection on a poll
  onChatUpdate?: (event: ChatUpdateEvent) => void; // a chat's mute and archive state after either changed
  onGroupEvent?: (event: GroupEvent) => void; // kind selects group.join / group.leave / group.update / group.join_request
  onCall?: (event: IncomingCallEvent) => void; // incoming call ringing; Baileys can rejectCall() while it rings
  onHistoryMessages?: (messages: IncomingMessage[]) => void | Promise<IncomingMessage[] | void>; // bulk initial sync; persist, don't dispatch
  onDisconnected?: (reason: string) => void; // recoverable -> reconnect
  onReconnecting?: (attempt: number, nextDelayMs: number, context?: ReconnectContext) => void; // engines that retry internally (Baileys); context: how far the closed connection had got
  onStateChanged?: (state: EngineStatus) => void;
  onActionRequired?: (reason: string) => void; // engine alive, but an operator must act
  onAccountRestriction?: (restriction: AccountRestriction | null) => void; // null = restriction lifted
  onPresenceUpdate?: (event: PresenceUpdateEvent) => void; // chats this session subscribed to
  onCallOutcome?: (event: CallOutcomeEvent) => void; // a ringing call was answered, declined or missed
  onError?: (reason: string) => void; // terminal init/auth failure
  onCredentialTeardownStarted?: (operation: Promise<void>) => void; // auth-dir removal began; host fences on it
  claimStuckAuthRecovery?: () => boolean; // one credential reset per reconnect episode
}

export interface IWhatsAppEngine {
  // Lifecycle — connecting happens inside initialize(); callbacks are registered here.
  initialize(callbacks: EngineEventCallbacks): Promise<void>;
  disconnect(): Promise<void>; // close, keep session (reconnect without QR)
  logout(): Promise<void>; // clear session (requires QR scan again)
  destroy(): Promise<void>;
  forceDestroy(): Promise<void>; // kill this engine's own resources, then graceful teardown

  // Status / auth
  getStatus(): EngineStatus;
  probeLiveness?(): Promise<boolean>; // optional active round-trip against the live connection
  getQRCode(): string | null; // synchronous
  requestPairingCode(phoneNumber: string): Promise<string>;
  getPhoneNumber(): string | null;
  getPushName(): string | null;

  // Messaging (selected)
  sendTextMessage(chatId: string, text: string, mentions?: string[]): Promise<MessageResult>;
  sendImageMessage(chatId: string, media: MediaInput): Promise<MessageResult>;
  sendLocationMessage(chatId: string, location: LocationInput): Promise<MessageResult>;
  sendContactMessage(chatId: string, contact: ContactCard): Promise<MessageResult>;

  // Contacts / groups / chats — see the interface file for the full method set.
  getContacts(): Promise<Contact[]>;
  getGroups(): Promise<Group[]>;
  getChats(): Promise<ChatSummary[]>;
  // ...
}
```

### Engine Factory

The factory resolves the engine through the **plugin loader**, not a hard-coded `switch`. The
configured engine (`engine.type`, default `'whatsapp-web.js'`) is read once in the constructor; the
built-in `whatsapp-web.js` and `baileys` plugins are registered and the configured one is enabled in
`onModuleInit()`. `create()` takes an **options object** (engine-neutral per-call config —
`sessionId` / `dbSessionId` / `proxyUrl` / `proxyType`), not a `type` argument; when it calls the
plugin's `createEngine()` it adds the `sessionDataPath` / `authDir` bases from config, since the factory
hardens and purges the credential dirs under them. The two ids carry the same value: `sessionId` is the
session **UUID** (`Session.id`), which is the on-disk auth-directory key since 0.23.5, and `dbSessionId`
is that UUID under the name FK-bound stores such as `baileys_stored_messages` read. An out-of-tree
engine plugin that keys its own storage by `sessionId` has to re-key it on upgrade:
`SessionAuthDirMigration` renames the two built-in shapes only. There is no `EngineType` union and no
`switch`. If the configured engine's plugin is not registered, `create()` throws
`Engine '<type>' is not registered`; there is no direct-adapter fallback, so the session fails loudly
at start instead of running some other engine. (A typo in `ENGINE_TYPE` is rejected at boot by
`validateEnv`, which whitelists `whatsapp-web.js` | `baileys`.)

```typescript
// engine/engine.factory.ts
import { Injectable, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { IWhatsAppEngine } from './interfaces/whatsapp-engine.interface';
import { PluginLoaderService, PluginType, IEnginePlugin } from '../core/plugins';

export interface EngineCreateOptions {
  /** Session UUID (Session.id): the on-disk auth-directory key, same value as dbSessionId. */
  sessionId: string;
  /** Session UUID (Session.id) — the DB-row key for FK-bound stores (e.g. baileys_stored_messages). */
  dbSessionId: string;
  proxyUrl?: string;
  proxyType?: 'http' | 'https' | 'socks4' | 'socks5';
}

@Injectable()
export class EngineFactory implements OnModuleInit {
  private readonly engineType: string;

  constructor(
    private readonly configService: ConfigService,
    private readonly pluginLoader: PluginLoaderService,
    /* ...message-store + lid-mapping deps... */
  ) {
    this.engineType = this.configService.get<string>('engine.type') ?? 'whatsapp-web.js';
  }

  async onModuleInit(): Promise<void> {
    // Register the built-in whatsapp-web.js + baileys engine plugins, then enable the configured one.
    await this.registerBuiltInEngines();
  }

  create(options: EngineCreateOptions): IWhatsAppEngine {
    const enginePlugin = this.pluginLoader.getPlugin(this.engineType);

    if (enginePlugin?.instance && this.isEnginePlugin(enginePlugin.instance)) {
      // Engine-specific config (e.g. Puppeteer) was handed to the plugin as an opaque blob at
      // registration; per-call options are engine-neutral plus the auth-dir bases the factory manages.
      return enginePlugin.instance.createEngine({
        sessionId: options.sessionId,
        dbSessionId: options.dbSessionId,
        proxyUrl: options.proxyUrl,
        proxyType: options.proxyType,
        sessionDataPath: this.sessionDataPath(),
        authDir: this.baileysAuthBase(),
      }) as IWhatsAppEngine;
    }

    // Both built-ins are always registered, so this is reached only by a broken host.
    throw new Error(`Engine '${this.engineType}' is not registered; cannot start the session.`);
  }
}
```

### WhatsApp-Web.js Adapter

```typescript
// engine/adapters/whatsapp-web-js.adapter.ts
import { Client, LocalAuth } from 'whatsapp-web.js';
import {
  IWhatsAppEngine,
  EngineEventCallbacks,
  EngineStatus,
  MessageResult,
} from '../interfaces/whatsapp-engine.interface';

export class WhatsAppWebJsAdapter implements IWhatsAppEngine {
  private client: Client | null = null;
  private status: EngineStatus = EngineStatus.DISCONNECTED;
  private callbacks: EngineEventCallbacks = {};

  // The host registers all event callbacks here; the adapter also connects inside initialize().
  async initialize(callbacks: EngineEventCallbacks): Promise<void> {
    this.callbacks = callbacks;
    this.setStatus(EngineStatus.INITIALIZING);

    this.client = new Client({
      authStrategy: new LocalAuth({ clientId: this.sessionId, dataPath: this.sessionDataPath }),
      puppeteer: {
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
      },
    });

    this.setupEventHandlers();
    await this.client.initialize();
  }

  private setupEventHandlers(): void {
    this.client!.on('qr', qr => {
      this.setStatus(EngineStatus.QR_READY);
      this.callbacks.onQRCode?.(qr);
    });
    this.client!.on('ready', () => {
      this.setStatus(EngineStatus.READY);
      this.callbacks.onReady?.(this.phoneNumber ?? '', this.pushName ?? '');
    });
    this.client!.on('disconnected', reason => {
      this.setStatus(EngineStatus.DISCONNECTED);
      this.callbacks.onDisconnected?.(String(reason));
    });
    this.client!.on('message', message => {
      this.callbacks.onMessage?.(this.toIncomingMessage(message)); // mapped to the neutral shape
    });
  }

  private setStatus(status: EngineStatus): void {
    this.status = status;
    this.callbacks.onStateChanged?.(status);
  }

  async disconnect(): Promise<void> {
    await this.client?.destroy(); // keep session; logout() clears it
    this.setStatus(EngineStatus.DISCONNECTED);
  }

  async sendTextMessage(chatId: string, text: string): Promise<MessageResult> {
    const message = await this.client!.sendMessage(chatId, text);
    return { id: message.id._serialized, timestamp: message.timestamp };
  }

  // ... full method set per the interface
}
```

### Baileys Adapter (Alternative Engine)

```typescript
// engine/adapters/baileys.adapter.ts
import makeWASocket, { DisconnectReason } from '@whiskeysockets/baileys';
import * as baileys from '@whiskeysockets/baileys';
import { useAtomicMultiFileAuthState } from './baileys-auth-store';
import {
  IWhatsAppEngine,
  EngineEventCallbacks,
  EngineStatus,
  MessageResult,
} from '../interfaces/whatsapp-engine.interface';

export class BaileysAdapter implements IWhatsAppEngine {
  private socket: ReturnType<typeof makeWASocket> | null = null;
  private status: EngineStatus = EngineStatus.DISCONNECTED;
  private callbacks: EngineEventCallbacks = {};

  // Baileys connects during initialize(); callbacks are registered here, same as the wwebjs adapter.
  async initialize(callbacks: EngineEventCallbacks): Promise<void> {
    this.callbacks = callbacks;
    this.setStatus(EngineStatus.INITIALIZING);

    // Same file layout as Baileys' useMultiFileAuthState, but every write is atomic and an
    // unparseable creds.json is moved aside with its key files before a new link starts.
    const { state, saveCreds } = await useAtomicMultiFileAuthState(
      `${this.authDir}/${this.sessionId}`,
      baileys,
      this.logger,
    );
    this.socket = makeWASocket({ auth: state });
    this.socket.ev.on('creds.update', saveCreds);
    this.setupEventHandlers();
  }

  private setupEventHandlers(): void {
    this.socket!.ev.on('connection.update', update => {
      const { connection, lastDisconnect, qr } = update;
      if (qr) {
        this.setStatus(EngineStatus.QR_READY);
        this.callbacks.onQRCode?.(qr);
      }
      if (connection === 'open') {
        this.setStatus(EngineStatus.READY);
        this.callbacks.onReady?.(this.phoneNumber ?? '', this.pushName ?? '');
      }
      if (connection === 'close') {
        const loggedOut = (lastDisconnect?.error as any)?.output?.statusCode === DisconnectReason.loggedOut;
        this.setStatus(loggedOut ? EngineStatus.FAILED : EngineStatus.DISCONNECTED);
        this.callbacks.onDisconnected?.(loggedOut ? 'logged_out' : 'connection_closed');
      }
    });

    this.socket!.ev.on('messages.upsert', ({ messages }) => {
      for (const msg of messages) {
        const incoming = this.toIncomingMessage(msg); // neutral ids
        // Own sends are not dropped: they route to onMessageCreate, which drives `message.sent`.
        if (msg.key.fromMe) this.callbacks.onMessageCreate?.(incoming);
        else this.callbacks.onMessage?.(incoming);
      }
    });
  }

  private setStatus(status: EngineStatus): void {
    this.status = status;
    this.callbacks.onStateChanged?.(status);
  }

  async sendTextMessage(chatId: string, text: string): Promise<MessageResult> {
    const result = await this.socket!.sendMessage(chatId, { text });
    return { id: result!.key.id!, timestamp: Math.floor(Date.now() / 1000) };
  }

  // ... full method set per the interface
}
```

### Engine Selection Configuration

```bash
# .env
ENGINE_TYPE=whatsapp-web.js  # Options: whatsapp-web.js (default), baileys

# Switch to the browser-free engine
ENGINE_TYPE=baileys
```

### Migration Strategy

```mermaid
flowchart TB
    subgraph Current["Available Engines"]
        A[whatsapp-web.js\nPuppeteer-based\ndefault]
        A2[Baileys\nWebSocket-based\nENGINE_TYPE=baileys]
    end

    subgraph Risk["Risk Detection"]
        B{Protocol\nBreaking?}
    end

    subgraph Migration["Migration Path"]
        C[Update engine library]
        D[Switch ENGINE_TYPE to the other engine\nre-link each session by QR or pairing code]
        E[Track upstream fix\nOperators use fallback channel]
    end

    subgraph Resolution["Resolution"]
        F[Service Restored]
    end

    A2 --> B
    A --> B
    B -->|Minor| C --> F
    B -->|Major one engine| D --> F
    B -->|Major Both| E --> C
```

### Engine Comparison

| Feature            | whatsapp-web.js                                                      | Baileys             |
| ------------------ | -------------------------------------------------------------------- | ------------------- |
| **Protocol**       | Web (Puppeteer)                                                      | Native WebSocket    |
| **Resource Usage** | High (~300-500MB for a light session, over 3 GiB for a busy account) | Low (~50MB/session) |
| **Stability**      | Good                                                                 | Good                |
| **Community**      | Large                                                                | Large               |
| **Multi-device**   | ✅                                                                   | ✅                  |
| **QR Code**        | ✅                                                                   | ✅                  |
| **Phone Link**     | ✅                                                                   | ✅                  |
| **Maintenance**    | Active                                                               | Active              |

### Benefits of Abstraction

1. **Risk Mitigation** - Swap engines without changing application code
2. **Testing** - The single `IWhatsAppEngine` boundary makes the engine trivial to stub/mock in unit tests
3. **Flexibility** - Run different engines per deployment via `ENGINE_TYPE`
4. **Future-proof** - New engines register as plugins; no changes to application code
5. **Comparison** - Evaluate engine resource/behavior trade-offs per environment

---

## 3.13 Pluggable Adapters

OpenWA uses the adapter pattern for infrastructure components that can be swapped per deployment needs. This allows users with limited resources to run OpenWA without heavyweight external dependencies.

### Adapter Overview

```mermaid
flowchart TB
    subgraph Core["OpenWA Core"]
        APP[Application Logic]
    end

    subgraph Adapters["Pluggable Backends"]
        subgraph Engine["WhatsApp Engine"]
            E1[whatsapp-web.js]
            E2[Baileys]
        end

        subgraph Database["Database"]
            D1[SQLite]
            D2[PostgreSQL]
        end

        subgraph Storage["Media Storage"]
            S1[Local Filesystem]
            S2[S3 / MinIO]
        end

        subgraph Cache["Cache"]
            C1[Redis]
            C2[Disabled - no-op]
        end
    end

    APP --> Engine
    APP --> Database
    APP --> Storage
    APP --> Cache
```

### Adapter Options

| Component           | Options (`ENV`)                          | Default         | Notes                                                        |
| ------------------- | ---------------------------------------- | --------------- | ------------------------------------------------------------ |
| **WhatsApp Engine** | whatsapp-web.js, Baileys (`ENGINE_TYPE`) | whatsapp-web.js | Baileys is browser-free                                      |
| **Database**        | SQLite, PostgreSQL (`DATABASE_TYPE`)     | SQLite          | PostgreSQL for large-scale production                        |
| **Media Storage**   | local, s3 (`STORAGE_TYPE`)               | local           | MinIO is the `s3` backend (`S3_ENDPOINT` enables path-style) |
| **Cache**           | Redis or disabled (`REDIS_ENABLED`)      | Disabled        | When disabled/unreachable, cache fails open (no-op)          |

### 3.13.1 Storage Service

Media storage is a **single service** (`src/common/storage/storage.service.ts`) that branches
internally on `storageType` — there is no `I*Adapter` interface, separate adapter classes, or a
`StorageFactory`. The two backends are `local` (the default; files under `./data/media`) and `s3`.
It is the live media store: the status store writes status media through `putFile` (under
`statuses/`) and sweeps orphans back out with `deleteFile`, and the storage export/import endpoints
move its contents between backends. Of the media, `scripts/backup.sh` archives only the local media
directory, never the S3 bucket. Incoming and outgoing message media is returned inline to REST/webhook
consumers and is **not** written through `StorageService` unless `CHAT_MEDIA_ARCHIVE_ENABLED=true`, which
archives a copy under `chat-media/<sessionId>/` (media this account sent also needs
`CHAT_MEDIA_ARCHIVE_OUTBOUND=true`).
That copy is in addition to the inline one unless `MESSAGE_INLINE_MEDIA=archive`, which replaces the
row's inline base64 with an `{ omitted: true, archived: true }` marker once the file reads back intact.
On S3 every key sits under the `S3_KEY_PREFIX` root (default `media/`).
**MinIO is not a separate type** — it is the `s3` backend. The S3 client is created from credentials
alone, so plain AWS S3 works with no endpoint (the SDK derives one from the region); `S3_ENDPOINT` is
for S3-compatible stores (MinIO, R2, …), and setting it is also what enables `forcePathStyle: true`.
The public method set is `putFile` / `getFile` / `openFile` (a read stream; the chat and status
media downloads use it) / `deleteFile` / `iterateFiles` /
`createExportStream` (export) / `importFromStream` (import), plus `getFileCount`,
`getCurrentStorageType` and `refreshS3Availability` (re-probes the bucket; the infra status endpoint
calls it to report S3 reachability).

```typescript
// src/common/storage/storage.service.ts
@Injectable()
export class StorageService {
  private readonly storageType: string; // 'local' | 's3'
  private readonly localPath: string;
  private s3Client: S3Client | null = null;

  constructor(private readonly configService: ConfigService) {
    this.storageType = this.configService.get<string>('storage.type') || 'local';
    this.localPath = this.configService.get<string>('storage.localPath') || './data/media';

    if (this.storageType === 's3') {
      const endpoint = process.env.S3_ENDPOINT; // optional: S3-compatible stores only
      const accessKeyId = process.env.S3_ACCESS_KEY_ID; // legacy S3_ACCESS_KEY also read
      const secretAccessKey = process.env.S3_SECRET_ACCESS_KEY;
      // Credentials alone are enough — AWS S3 derives its endpoint from the region.
      if (accessKeyId && secretAccessKey) {
        this.s3Client = new S3Client({
          ...(endpoint ? { endpoint } : {}),
          region: process.env.S3_REGION || 'us-east-1',
          credentials: { accessKeyId, secretAccessKey },
          ...(endpoint ? { forcePathStyle: true } : {}), // path-style is a MinIO/R2 concern
        });
        // bucket auto-created if missing (HeadBucket -> CreateBucket)
      } else {
        // No client, so every putFile below lands on local disk. WARN, naming the missing
        // variables: this is the one degradation with no other signal.
      }
    }
    if (!fs.existsSync(this.localPath)) fs.mkdirSync(this.localPath, { recursive: true });
  }

  // Both backends share one path-safety guard (isSafeStorageKey) at this boundary.
  async putFile(filePath: string, data: Buffer): Promise<void> {
    if (!isSafeStorageKey(filePath)) throw new Error(`Refusing unsafe storage key: ${filePath}`);
    return this.storageType === 's3' && this.s3Client
      ? this.putS3File(filePath, data) // keyed under <S3_KEY_PREFIX, default media/><filePath>
      : this.putLocalFile(filePath, data);
  }

  async getFile(filePath: string): Promise<Buffer> {
    /* mirrors putFile */
  }
  async *iterateFiles(prefix = ''): AsyncGenerator<string> {
    /* local recurse, or S3 ListObjectsV2 under <S3_KEY_PREFIX, default media/> */
  }
  // createExportStream(): tar.gz of all files; importFromStream(): extract with zip-bomb caps
}
```

### 3.13.2 Database Adapter

OpenWA supports SQLite for lightweight deployments and PostgreSQL for high-volume production.

#### Database Comparison

| Feature                | SQLite             | PostgreSQL      |
| ---------------------- | ------------------ | --------------- |
| **Setup**              | Zero config        | Requires server |
| **Concurrent writes**  | Limited (1 writer) | Excellent       |
| **Horizontal scaling** | ❌                 | ✅              |
| **Table partitioning** | ❌                 | ✅              |
| **Memory footprint**   | ~10MB              | ~100MB+         |
| **Backup**             | Copy file          | pg_dump         |
| **Best for**           | 1-5 sessions       | 5+ sessions     |

#### TypeORM Configuration

Database wiring lives inline in `AppModule` (`src/app.module.ts`) as two named
`TypeOrmModule.forRootAsync` connections — there is no standalone `getDatabaseConfig` helper. The
`data` connection is the one shown below; the `main` connection defaults to SQLite (`./data/main.sqlite`)
and supports opt-in PostgreSQL (`MAIN_DATABASE_TYPE=postgres`) for auth, audit, browser sessions, and shared
plugin state. The `data` connection's type comes from `DATABASE_TYPE` (`sqlite` default, or `postgres`):

```typescript
// shape of the 'data' connection useFactory in src/app.module.ts
const dbType = configService.get<'sqlite' | 'postgres'>('dataDatabase.type', 'sqlite');
const baseConfig = {
  entities: [/* session, webhook, message, template, engine, integration, status-store, automation globs */],
  migrations: [__dirname + '/database/migrations/*{.ts,.js}'],
  logging: configService.get<boolean>('dataDatabase.logging', false),
};

if (dbType === 'postgres') {
  return {
    ...baseConfig,
    name: 'data',
    type: 'postgres',
    host: configService.get('dataDatabase.host'),
    port: configService.get('dataDatabase.port'),
    username: configService.get('dataDatabase.username'),
    password: configService.get('dataDatabase.password'),
    database: configService.get('dataDatabase.name', 'openwa'),
    synchronize: configService.get('dataDatabase.synchronize', false), // migrations in prod
    migrationsRun: true,
    extra: { max: configService.get('dataDatabase.poolSize', 10) },
  };
}

// SQLite (default): migration-managed unless DATABASE_SYNCHRONIZE=true
const synchronize = configService.get<boolean>('dataDatabase.synchronize', false);
return {
  ...baseConfig,
  name: 'data',
  type: 'better-sqlite3' as const, // DATABASE_TYPE=sqlite -> this driver
  database: configService.get('dataDatabase.database', './data/openwa.sqlite'),
  synchronize,
  migrationsRun: !synchronize,
};
```

#### SQLite Considerations

> **Note:** OpenWA opens every SQLite database file (`openwa.sqlite`, `main.sqlite`) in WAL mode with
> `synchronous = NORMAL` and a 64 MiB `journal_size_limit` by default, and a statement waits up to 30 s
> for a busy database (`SQLITE_BUSY_TIMEOUT_MS`); see
> [05 - SQLite Journal Mode (WAL)](./05-database-design.md#sqlite-journal-mode-wal). On a network
> filesystem such as NFS or SMB, where SQLite cannot hold WAL, set `SQLITE_JOURNAL_MODE=DELETE`. SQLite
> still takes one writer at a time, so for high write-concurrency or multi-session deployments, use
> PostgreSQL (`DATABASE_TYPE=postgres`). `MAX_CONCURRENT_SESSIONS` (default `0`, unlimited) caps
> concurrent sessions on any database. Cross-dialect schema differences are handled at migration time
> (see below), not by a runtime optimizations layer.

#### Migration Strategy

There is **no** shared cross-dialect migration base class. Each migration is a plain
`MigrationInterface` that branches inline on the connection's dialect, and the branch always tests for
`'postgres'` (never for a SQLite name — the SQLite driver reports `better-sqlite3`, not `sqlite`).
A Postgres-only migration simply returns early everywhere else:

```typescript
// src/database/migrations/1779235200000-AddUuidDefaultsForPostgres.ts (shape)
export class AddUuidDefaultsForPostgres1779235200000 implements MigrationInterface {
  name = 'AddUuidDefaultsForPostgres1779235200000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // No-op on SQLite: TypeORM generates the UUID in the driver layer there, so no DB default
    // is needed. Only Postgres expects the column to supply it.
    if (queryRunner.dataSource.options.type !== 'postgres') return;
    // ... ALTER TABLE ... ALTER COLUMN "id" SET DEFAULT gen_random_uuid()::varchar
  }
}
```

Migrations that must run on both dialects with different SQL take the same check as a branch, e.g.
`const isPostgres = queryRunner.connection.options.type === 'postgres';`.

### 3.13.3 Cache Service

There is **no** cache-manager / `CacheModuleOptions` / `redisStore` setup and **no** in-memory cache.
`CacheService` (`src/common/cache/cache.service.ts`) talks to **ioredis directly** and is gated by
`REDIS_ENABLED` (falling back to the `cache.enabled` config flag). It stores no values: its only
consumer is the infra status probe, which calls `isAvailable()` to learn whether Redis answers a ping
right now. When caching is disabled, or Redis is unreachable, `isAvailable()` returns `false` instead
of throwing, so the app keeps serving from its source of truth. In other words, "no cache configured"
means **no cache** (recompute), not an in-process LRU. Cache is never the source of truth, and no
request path reads from it today.

```typescript
// src/common/cache/cache.service.ts
@Injectable()
export class CacheService implements OnModuleDestroy {
  private redis: Redis | null = null;
  private readonly enabled: boolean;

  constructor(private readonly configService: ConfigService) {
    // REDIS_ENABLED is the primary switch; cache.enabled is the legacy fallback.
    this.enabled = process.env.REDIS_ENABLED === 'true' || configService.get<boolean>('cache.enabled', false);
    // Lazy connect: the first isAvailable() call dials Redis, then ioredis owns reconnection —
    // it retries forever with capped backoff (times => Math.min(times * 500, 5000)).
  }

  async isAvailable(): Promise<boolean> {
    if (!this.enabled) return false; // disabled -> always "no cache"
    this.ensureClient(); // create on first use; ioredis handles (re)connecting
    return this.ping(); // reflects live state: false during an outage, true once back
  }
}
```

### 3.13.4 Deployment Profiles

OpenWA provides several deployment profiles for different needs:

```mermaid
flowchart LR
    subgraph Minimal["🪶 Minimal Profile"]
        M1[SQLite]
        M2[Local Storage]
        M3[No Cache]
        M4[Single Session]
    end

    subgraph Standard["⚡ Standard Profile"]
        S1[PostgreSQL]
        S2[Local Storage]
        S3[Redis]
        S4[Multi Session]
    end

    subgraph Enterprise["🏢 Enterprise Profile"]
        E1[PostgreSQL Cluster]
        E2[S3/MinIO]
        E3[Redis Cluster]
        E4[Vertical Headroom]
    end
```

| Profile        | Database   | Storage  | Cache | Sessions | RAM   | Use Case              |
| -------------- | ---------- | -------- | ----- | -------- | ----- | --------------------- |
| **Minimal**    | SQLite     | Local    | None  | 1-3      | 512MB | Personal bot, testing |
| **Standard**   | PostgreSQL | Local    | Redis | 5-10     | 2GB   | Small business        |
| **Enterprise** | PostgreSQL | S3/MinIO | Redis | 10+      | 4GB+  | Agency, high volume   |

> Session counts are guidance only by default. Set `MAX_CONCURRENT_SESSIONS` to a positive integer
> to cap concurrently running or initializing engines, plus sessions waiting to relaunch after a
> failed reconnect; the default `0` keeps the historical unlimited behavior.

### Configuration Examples

Every key below is managed in Dashboard > Infrastructure, so the blocks show them commented out: an
uncommented key in `.env` pins its value over the one the dashboard saves (see the header of
`.env.example`). Uncomment only what you intend to manage by hand.

#### Minimal Profile (.env)

```bash
# Database
# DATABASE_TYPE=sqlite
# DATABASE_NAME=./data/openwa.sqlite

# Storage
# STORAGE_TYPE=local
# STORAGE_LOCAL_PATH=./data/media

# Cache: omit / leave Redis disabled -> the cache layer no-ops (no in-memory cache)
# REDIS_ENABLED=false
```

#### Standard Profile (.env)

```bash
# Database (Postgres uses discrete host/port/credentials, not a single URL)
# DATABASE_TYPE=postgres
# DATABASE_HOST=localhost
# DATABASE_PORT=5432
# DATABASE_NAME=openwa
# DATABASE_USERNAME=openwa
# DATABASE_PASSWORD=<set-a-strong-password>

# Storage
# STORAGE_TYPE=local
# STORAGE_LOCAL_PATH=./data/media

# Cache
# REDIS_ENABLED=true
# REDIS_HOST=localhost
# REDIS_PORT=6379
```

#### Enterprise Profile (.env)

```bash
# Database
# DATABASE_TYPE=postgres
# DATABASE_HOST=db-cluster
# DATABASE_PORT=5432
# DATABASE_NAME=openwa
# DATABASE_USERNAME=openwa
# DATABASE_PASSWORD=<set-a-strong-password>
# DATABASE_POOL_SIZE=50

# Storage (S3 or any S3-compatible endpoint; MinIO uses the same vars)
# STORAGE_TYPE=s3
# S3_BUCKET=openwa-media
# S3_REGION=ap-southeast-1
# S3_ACCESS_KEY_ID=<access-key-id>
# S3_SECRET_ACCESS_KEY=<secret-access-key>
# AWS S3 needs NO endpoint (one is derived from the region) — leave S3_ENDPOINT unset for it. An
# endpoint is only for S3-compatible stores (MinIO, R2, …), where setting it also enables path-style:
# S3_ENDPOINT=http://minio:9000

# Cache
# REDIS_ENABLED=true
# REDIS_HOST=redis-cluster
# REDIS_PORT=6379
```

> The resource profiles above describe vertical headroom (RAM, PostgreSQL, S3, Redis) for one API
> instance per session-data volume. For multi-replica HA deployments with PostgreSQL (`DATABASE_TYPE=postgres`
> and `MAIN_DATABASE_TYPE=postgres`), Redis, and `SESSION_PROXY_SECRET`, see the HA note in §3.2 and
> [13 - Horizontal Scaling](13-horizontal-scaling.md).

### Choosing a Profile

OpenWA does not auto-detect a profile at runtime; pick one by available resources and expected load:

| Available RAM | Suggested profile | Backends                                          |
| ------------- | ----------------- | ------------------------------------------------- |
| < ~1 GB       | Minimal           | SQLite + Local Storage, Redis disabled (no cache) |
| ~1-4 GB       | Standard          | PostgreSQL + Local Storage + Redis                |
| > ~4 GB       | Enterprise        | PostgreSQL + S3/MinIO + Redis                     |

Each profile above sizes a single API instance per session-data volume; for multi-replica HA clustering,
see §3.2 and [13 - Horizontal Scaling](13-horizontal-scaling.md).

---

<div align="center">

[← 02 - Requirements Specification](./02-requirements-specification.md) · [Documentation Index](./README.md) · [Next: 04 - Security Design →](./04-security-design.md)

</div>
