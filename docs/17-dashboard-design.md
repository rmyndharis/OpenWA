# 17 - Dashboard Design

## 17.1 Overview

The dashboard is a web-based management interface for OpenWA that lets users manage sessions, webhooks, and monitor activity without using the API directly.

### Tech Stack

```mermaid
flowchart LR
    subgraph Frontend
        REACT[React 19]
        VITE[Vite 8]
        TS[TypeScript]
        CSS[Hand-written per-page CSS]
        LUCIDE[lucide-react Icons]
    end

    subgraph State
        TANSTACK[TanStack Query]
        CTX[React Context]
    end

    subgraph Backend
        API[OpenWA API]
        WS[socket.io WebSocket]
    end

    Frontend --> State
    State --> Backend
```

The styling foundation is **plain CSS** — there is no Tailwind, no shadcn/ui, and no CSS-in-JS.
Every page — and most shared components — ships its own stylesheet colocated beside the source
(`Sessions.tsx` + `Sessions.css`, `Layout.tsx` + `Layout.css`, ...), imported directly by the
component (see §17.4 for the handful that carry no stylesheet of their own). Icons come from
`lucide-react`; charts from `recharts`; i18n from `react-i18next`.
Client state is **TanStack Query** for most server data (see `src/hooks/queries.ts`; §17.5 names the
pages that keep their own copy) plus three small React
Context providers (`RoleProvider`, `ToastProvider`, `NumberCheckProvider`); theme mode is a provider-less `useTheme` hook
backed by `localStorage` — there is no Zustand store.

### Design Principles

1. **Minimalist** - Clean, uncluttered interface
2. **Responsive** - Works on desktop and mobile
3. **Real-time** - Live updates via WebSocket
4. **Accessible** - built to WCAG 2.1 AA as the target. Shipped: full keyboard reachability of
   the chat/channel/status lists (role, focus, Enter/Space activation), focus-visible styling, the
   form labels in the settings and config surfaces associated with their controls via `htmlFor`/`id`,
   toggle switches and button groups that expose an accessible name and their selected state, and a
   muted-text token that meets AA on both themes. `dashboard/src/a11y-controls.test.ts` fails the
   build when a toggle switch, a button toggle-group or a plugin config field loses its name; other
   control shapes are not covered by it.
   Brand and status colours are split in two: `--primary`, `--error`, `--success` and `--warning` are
   fill colours for buttons, borders and tints, and `--primary-text`, `--error-text`, `--success-text`
   and `--warning-text` are darkened twins for anything rendered as text or an icon. As foregrounds
   the originals measure 1.98:1, 3.76:1, 2.28:1 and 2.15:1 on white. Each twin is set from the
   darkest surface it actually lands on, which is the 10 to 22 percent tint of its own hue that the
   badges and callouts paint behind it, not white. Dark restates primary, success and warning as the
   originals, which are 6:1 or better on the dark surfaces, and lightens error to `#f77b7b`, which
   clears 4.65:1 on the 20 percent error tint over Slate 800, because the original measures 3.89:1
   on Slate 800 (`#1e293b`), the dark card surface.
   Text fields, selects and textareas draw their border at rest in `--control-border`, not in the card
   hairline `--border` (1.23:1 on white): it is 3:1 or better (SC 1.4.11) on every surface a field is
   drawn on or filled with, in the light theme and in both dark paths, and the box around a search
   field or a custom select takes it too. `dashboard/src/field-border-contrast.test.ts` fails the build
   when a field rule goes back to the hairline. Focus, hover and error keep their own borders: a
   focused field also draws a 1px ring in `--focus-ring` in front of its glow (an error field rings
   in `--error`), and a hover is never fainter than the border at rest.
   `dashboard/src/field-focus-hover.test.ts` fails the build when a field focus rule paints the focus
   border without the ring, or a field hover rule paints a border fainter than the one at rest.
   Both read the focus rules that exist, so `dashboard/src/field-focus-cues.test.ts` lists every rule
   that draws a focus cue and fails the build when one is deleted or a new one is not listed.
   Forced colors (a Windows contrast theme) drop fills and shadows and replace colors, which would
   leave a focus ring, a selected state, a filled button's shape and a switch undrawn. Each is
   restated as an outline or a border in a `@media (forced-colors: active)` block at the end of the
   stylesheet that holds it, in system colors, so the user's palette stays in charge.
   `dashboard/src/forced-colors.test.ts` fails the build when a stylesheet gains a ring box, a
   selected state, a filled button or a switch without its block.
   Known gap: the exclusive button groups report `aria-pressed` without arrow-key roving focus. Every
   page has a render test, but only Infrastructure's resolves the caption references
   against a real DOM; elsewhere they are checked structurally. Treat the claim as directional, not
   certified.
5. **Dark mode** - Support for light/dark themes

Arabic and Hebrew mirror the layout, and text that a person typed or that a contact or a plugin author wrote
(names, template bodies, found messages, plugin descriptions) takes its direction from its own characters
(`unicode-bidi: plaintext`), so a Latin line keeps its full stop in an Arabic page and an Arabic line in an English
one. The property aligns the text by that direction too, so a box that its container would stretch is as wide as its
text (`width: fit-content`) and the text stays at the edge the page puts it. The fields it is typed into are covered
by one global rule in `index.css`, not a list: every textarea and every input with no type or of type text or search,
which an Arabic page keeps at the right edge. Url, email, tel, number and password fields are not typed text and keep
their direction. Ids, phone numbers and URLs stay on `<bdi dir="ltr">`. `dashboard/src/user-text-direction.test.ts`
fails the build when one of the element rules is dropped, when an input or textarea in the markup is of a type that
rule does not cover or that the test has not classified, and when a stylesheet gives a field another `unicode-bidi`.

The audit log table gives each of its six columns a floor and shares the rest, so it fits a laptop window from about
1100px beside the open sidebar; a session, key or address that is still too long ends in an ellipsis and keeps its
whole value in the cell's title. Between 769px and that width the table scrolls sideways, and from 768px down it
becomes cards. The API keys table, which needs between about 1180px and 1500px depending on the keys and the
language, pins its row actions to the inline end of its container, so they stay in reach at any width; the Last used
column scrolls into view beside them.

The sidebar is 260px at any text size. A label that the browser's text size makes too long for its row (cut at the row's
edge from about 120% in Spanish, French and Portuguese, 130% in Turkish, 140% in Italian and German, and 150% in
English) ends in an ellipsis where the row would have cut it, and its link or button carries the whole text in its
title; at the default size no label is shortened.

## 17.2 Information Architecture

The dashboard is a **flat, single-level route table** (see `src/App.tsx`). Each sidebar entry maps
to one top-level page — there are no nested detail/`:id` routes; a session or chat is opened in-place
(modals / split panes) rather than via its own URL.

```mermaid
flowchart TB
    subgraph "Always visible"
        HOME[Dashboard /]
        SESSIONS[Sessions /sessions]
        CHATS[Chats /chats]
        AUTOREPLY[Auto Reply /autoreply]
        NUMBERS[Number Checker /number-checker]
        WEBHOOKS[Webhooks /webhooks]
        TEMPLATES[Templates /templates]
        TESTER[Message Tester /message-tester]
    end

    subgraph "Admin-only"
        APIKEYS[API Keys /api-keys]
        INFRA[Infrastructure /infrastructure]
        PLUGINS[Plugins /plugins]
        LOGS[Logs /logs]
    end

    HOME --> SESSIONS
    HOME --> CHATS
    SESSIONS --> CHATS
```

### Navigation Structure

The route table lives in `src/App.tsx`; the sidebar items in `src/components/Layout.tsx`. Routes
guarded by `role === 'admin'` are only mounted (and only shown in the sidebar) for an admin key —
a non-admin hitting the path falls through to the `*` redirect. API Keys, Infrastructure and Plugins
also need a key not restricted to selected sessions (`role === 'admin' && !scoped`, with `scoped`
from `POST /api/auth/validate`), because their routes refuse a session-scoped key; `/logs` is
mounted for any admin key.

```
/                  → Dashboard (overview + charts)
/sessions          → Sessions (create / start / stop / QR / delete)
/chats             → Chats (full height, no page header; session switcher listing every session;
                     Chats / Channels / Status tabs, quick filters and an Archived view on Chats;
                     chat list + message thread live via WebSocket; thread pages older history in
                     on scroll-up; per-chat menu (pin, mute, archive, mark unread, block, leave
                     group, clear, delete) [operator]; contact info
                     panel and group info dialog; new chat / new group [operator]; read-only
                     channel feed on whatsapp-web.js; opt-in new-message alerts)
/autoreply         → Auto Reply (a session's automation rules: create, edit, enable / disable, delete; a rule
                     that replies in groups or to every message says so) [operator]
/number-checker    → Number Checker (single and bulk check of whether numbers are on WhatsApp) [operator]
/webhooks          → Webhooks (per-session webhook endpoints)
/templates         → Message Templates
/message-tester    → Message Tester (ad-hoc send-* + check-number; the bulk mode sends one message to up
                     to 100 recipients, can start from a saved template, and lists the result of each)
/logs              → Activity / Audit Logs            [admin only]
/api-keys          → API Keys Management              [admin, unscoped key only]
/infrastructure    → Infrastructure status & config   [admin, unscoped key only]
/plugins           → Plugins (install / enable / configure) [admin, unscoped key only]
*                  → redirect to /
```

> There is **no Settings page** and no `/sessions/:id`, `/sessions/:id/chat`, or `/webhooks/:id`
> route. Theme (light/dark/system) is a one-click toggle in the sidebar footer (`Layout.tsx`),
> persisted client-side by the `useTheme` hook. New-message alerts are turned on and off per session
> from the bell button in the Chats sidebar header and persisted the same way (see §17.6). The button that
> collapses the sidebar to its icon rail sits in the sidebar header, beside the logo, and under the
> logo once collapsed; its panel icon is mirrored for right-to-left languages.

## 17.3 Wireframes

### Dashboard Home

```
┌─────────────────────────────────────────────────────────────────────┐
│  🔵 OpenWA                              🔍 Search    👤 Admin    ☀️  │
├─────────────────────────────────────────────────────────────────────┤
│                                                                      │
│  ┌─────────────┬─────────────┬─────────────┬─────────────┐          │
│  │   📱 5      │   ✅ 4      │   📨 1,234  │   🔗 3      │          │
│  │  Sessions   │  Connected  │   Messages  │  Webhooks   │          │
│  │             │             │   (Today)   │   Active    │          │
│  └─────────────┴─────────────┴─────────────┴─────────────┘          │
│                                                                      │
│  ┌──────────────────────────────────┐ ┌────────────────────────┐    │
│  │  Sessions Overview               │ │  Recent Activity       │    │
│  │  ┌──────┬──────┬──────┬──────┐  │ │                        │    │
│  │  │ 🟢   │ 🟢   │ 🟢   │ 🟡   │  │ │  10:30 Message sent    │    │
│  │  │ CS-1 │ CS-2 │ Sales│ Supp │  │ │  10:28 Webhook called  │    │
│  │  │ 123  │ 456  │  789 │  -   │  │ │  10:25 Session online  │    │
│  │  └──────┴──────┴──────┴──────┘  │ │  10:20 Message recv    │    │
│  │                                  │ │  10:15 QR scanned      │    │
│  │  [+ New Session]                 │ │                        │    │
│  └──────────────────────────────────┘ │  [View All →]          │    │
│                                        └────────────────────────┘    │
│                                                                      │
│  ┌──────────────────────────────────────────────────────────────┐   │
│  │  Message Volume (Last 7 Days)                                 │   │
│  │  ┌────────────────────────────────────────────────────────┐  │   │
│  │  │    ▓▓                                                   │  │   │
│  │  │    ▓▓     ▓▓                      ▓▓                   │  │   │
│  │  │    ▓▓     ▓▓  ▓▓            ▓▓    ▓▓                   │  │   │
│  │  │ ▓▓▓▓  ▓▓  ▓▓  ▓▓  ▓▓  ▓▓  ▓▓    ▓▓  ▓▓               │  │   │
│  │  │ Mon   Tue Wed Thu Fri  Sat Sun                         │  │   │
│  │  └────────────────────────────────────────────────────────┘  │   │
│  └──────────────────────────────────────────────────────────────┘   │
│                                                                      │
└─────────────────────────────────────────────────────────────────────┘
```

### Session List

```
┌─────────────────────────────────────────────────────────────────────┐
│  ← Sessions                                        [+ New Session]   │
├─────────────────────────────────────────────────────────────────────┤
│                                                                      │
│  🔍 Search sessions...              Filter: [All ▾] [Status ▾]      │
│                                                                      │
│  ┌───────────────────────────────────────────────────────────────┐  │
│  │ ● Customer Support 1                              🟢 Connected │  │
│  │   📱 +62 812-3456-789                                          │  │
│  │   📨 1,234 messages | Last active: 2 min ago                   │  │
│  │   ─────────────────────────────────────────────────────────── │  │
│  │   [📷 QR] [💬 Test Chat] [⚙️ Settings] [🗑️ Delete]             │  │
│  └───────────────────────────────────────────────────────────────┘  │
│                                                                      │
│  ┌───────────────────────────────────────────────────────────────┐  │
│  │ ● Sales Bot                                       🟢 Connected │  │
│  │   📱 +62 821-9876-543                                          │  │
│  │   📨 567 messages | Last active: 5 min ago                     │  │
│  │   ─────────────────────────────────────────────────────────── │  │
│  │   [📷 QR] [💬 Test Chat] [⚙️ Settings] [🗑️ Delete]             │  │
│  └───────────────────────────────────────────────────────────────┘  │
│                                                                      │
│  ┌───────────────────────────────────────────────────────────────┐  │
│  │ ○ Support Backup                              🟡 Disconnected  │  │
│  │   📱 Not connected                                             │  │
│  │   📨 0 messages | Never active                                 │  │
│  │   ─────────────────────────────────────────────────────────── │  │
│  │   [📷 Scan QR] [⚙️ Settings] [🗑️ Delete]                       │  │
│  └───────────────────────────────────────────────────────────────┘  │
│                                                                      │
│  ────────────────────────────────────────────────────────────────   │
│  Showing 3 of 3 sessions                              [◀] 1 [▶]     │
│                                                                      │
└─────────────────────────────────────────────────────────────────────┘
```

### Session Detail

```
┌─────────────────────────────────────────────────────────────────────┐
│  ← Sessions / Customer Support 1                    🟢 Connected     │
├─────────────────────────────────────────────────────────────────────┤
│                                                                      │
│  ┌─────────────────────────────────────────────────────────────┐    │
│  │  ┌─────────┐                                                │    │
│  │  │  👤     │  Customer Support 1                            │    │
│  │  │ Avatar  │  +62 812-3456-789                              │    │
│  │  │         │  Status: 🟢 Connected                          │    │
│  │  └─────────┘  Platform: Android                             │    │
│  │                                                              │    │
│  │  [Restart Session] [Unlink Device] [Delete]                  │    │
│  └─────────────────────────────────────────────────────────────┘    │
│                                                                      │
│  Unlink Device attempts an engine-native unlink of this companion   │
│  device (POST /sessions/:sessionId/logout), then stops the          │
│  session. A 200 means the unlink + local cleanup completed (not an  │
│  independent Linked-Devices observation) — reconnecting then        │
│  requires a fresh QR scan or pairing code. A 502                    │
│  (SESSION_LOGOUT_INCOMPLETE) stops locally but leaves the           │
│  operation incomplete; retry after starting. Delete only clears     │
│  the local data; it does NOT unlink.                                │
│                                                                      │
│  ┌─────────────────────┬─────────────────────┐                      │
│  │  📊 Statistics      │  ⚙️ Configuration    │                      │
│  ├─────────────────────┼─────────────────────┤                      │
│  │                     │                     │                      │
│  │  Messages Sent      │  Auto Reconnect     │                      │
│  │  ████████░░ 1,234   │  [✓] Enabled        │                      │
│  │                     │                     │                      │
│  │  Messages Received  │  Webhook URL        │                      │
│  │  ██████████ 2,567   │  https://...        │                      │
│  │                     │                     │                      │
│  │  Webhook Calls      │  Proxy              │                      │
│  │  ███████░░░   890   │  None               │                      │
│  │                     │                     │                      │
│  │  Uptime             │  Created            │                      │
│  │  99.9% (30 days)    │  2026-01-15         │                      │
│  │                     │                     │                      │
│  └─────────────────────┴─────────────────────┘                      │
│                                                                      │
│  ┌─────────────────────────────────────────────────────────────┐    │
│  │  Recent Messages                          [View All →]      │    │
│  │  ───────────────────────────────────────────────────────── │    │
│  │  → +62 821... | Hello, how can I help?     | 10:30 ✓✓      │    │
│  │  ← +62 821... | I need product info        | 10:28          │    │
│  │  → +62 821... | Sure! Here's our catalog   | 10:25 ✓✓      │    │
│  │  ← +62 813... | Thanks for your help!      | 10:20          │    │
│  └─────────────────────────────────────────────────────────────┘    │
│                                                                      │
│  [💬 Open Test Chat]                                                 │
│                                                                      │
└─────────────────────────────────────────────────────────────────────┘
```

### QR Code Scanner

```
┌─────────────────────────────────────────────────────────────────────┐
│                          Scan QR Code                                │
├─────────────────────────────────────────────────────────────────────┤
│                                                                      │
│                    ┌─────────────────────────┐                       │
│                    │                         │                       │
│                    │   ████████████████████  │                       │
│                    │   ██              ████  │                       │
│                    │   ██  ██████████  ████  │                       │
│                    │   ██  ██      ██  ████  │                       │
│                    │   ██  ██      ██  ████  │                       │
│                    │   ██  ██      ██  ████  │                       │
│                    │   ██  ██████████  ████  │                       │
│                    │   ██              ████  │                       │
│                    │   ████████████████████  │                       │
│                    │                         │                       │
│                    └─────────────────────────┘                       │
│                                                                      │
│                    Expires in: 0:45                                  │
│                                                                      │
│     ──────────────────────────────────────────────────────          │
│                                                                      │
│     1. Open WhatsApp on your phone                                   │
│     2. Tap Menu ⋮ or Settings ⚙                                     │
│     3. Tap Linked Devices                                            │
│     4. Tap Link a Device                                             │
│     5. Point your phone at this screen                               │
│                                                                      │
│     ──────────────────────────────────────────────────────          │
│                                                                      │
│                    [Refresh QR] [Cancel]                             │
│                                                                      │
└─────────────────────────────────────────────────────────────────────┘
```

### Test Chat Interface

```
┌─────────────────────────────────────────────────────────────────────┐
│  ← Test Chat                              Session: Customer Support  │
├─────────────────────────────────────────────────────────────────────┤
│                                                                      │
│  ┌──────────────────────┐ ┌────────────────────────────────────┐    │
│  │  Contacts            │ │  +62 821-9876-543                  │    │
│  │  ──────────────────  │ │  John Doe                          │    │
│  │                      │ ├────────────────────────────────────┤    │
│  │  🔍 Search...        │ │                                    │    │
│  │                      │ │  ┌──────────────────────────────┐ │    │
│  │  ┌────────────────┐  │ │  │ Hello! How can I help you?  │ │    │
│  │  │ 👤 John Doe    │  │ │  │                    10:30 ✓✓ │ │    │
│  │  │    Last: Hi!   │  │ │  └──────────────────────────────┘ │    │
│  │  └────────────────┘  │ │                                    │    │
│  │                      │ │      ┌─────────────────────────┐   │    │
│  │  ┌────────────────┐  │ │      │ I need help with my    │   │    │
│  │  │ 👤 Jane Smith  │  │ │      │ order #12345           │   │    │
│  │  │    Last: OK    │  │ │      │              10:31     │   │    │
│  │  └────────────────┘  │ │      └─────────────────────────┘   │    │
│  │                      │ │                                    │    │
│  │  ┌────────────────┐  │ │  ┌──────────────────────────────┐ │    │
│  │  │ 👤 Bob Wilson  │  │ │  │ Sure! Let me check that    │ │    │
│  │  │    Last: Thx   │  │ │  │ for you. One moment...     │ │    │
│  │  └────────────────┘  │ │  │                    10:32 ✓✓ │ │    │
│  │                      │ │  └──────────────────────────────┘ │    │
│  │                      │ │                                    │    │
│  │  ──────────────────  │ ├────────────────────────────────────┤    │
│  │  [+ New Chat]        │ │  📎 [                        ] 📤  │    │
│  └──────────────────────┘ │     Type a message...              │    │
│                           └────────────────────────────────────┘    │
│                                                                      │
└─────────────────────────────────────────────────────────────────────┘
```

### Webhook Management

```
┌─────────────────────────────────────────────────────────────────────┐
│  ← Webhooks                                      [+ New Webhook]     │
├─────────────────────────────────────────────────────────────────────┤
│                                                                      │
│  ┌───────────────────────────────────────────────────────────────┐  │
│  │  🔗 Main Webhook                                   ✅ Active   │  │
│  │  https://api.example.com/webhook/openwa                        │  │
│  │  Events: message.received, message.ack, session.status         │  │
│  │  Sessions: All                                                 │  │
│  │  ──────────────────────────────────────────────────────────── │  │
│  │  Success Rate: 99.8% | Avg Latency: 125ms | Last: 2 min ago   │  │
│  │  [Test] [View Logs] [Edit] [Disable]                          │  │
│  └───────────────────────────────────────────────────────────────┘  │
│                                                                      │
│  ┌───────────────────────────────────────────────────────────────┐  │
│  │  🔗 Analytics Webhook                              ✅ Active   │  │
│  │  https://analytics.example.com/track                           │  │
│  │  Events: message.received                                      │  │
│  │  Sessions: cs-1, sales                                         │  │
│  │  ──────────────────────────────────────────────────────────── │  │
│  │  Success Rate: 100% | Avg Latency: 89ms | Last: 5 min ago     │  │
│  │  [Test] [View Logs] [Edit] [Disable]                          │  │
│  └───────────────────────────────────────────────────────────────┘  │
│                                                                      │
│  ┌───────────────────────────────────────────────────────────────┐  │
│  │  🔗 Backup Webhook                              ⏸️ Disabled    │  │
│  │  https://backup.example.com/wa                                 │  │
│  │  Events: message.received, message.ack                         │  │
│  │  Sessions: All                                                 │  │
│  │  ──────────────────────────────────────────────────────────── │  │
│  │  [Enable] [Edit] [Delete]                                     │  │
│  └───────────────────────────────────────────────────────────────┘  │
│                                                                      │
└─────────────────────────────────────────────────────────────────────┘
```

## 17.4 Component Library

> **No component framework is installed.** shadcn/ui is _not_ adopted — there is no `npx shadcn`
> init, no `components/ui/` directory, no `cn()` utility, and no `@/components` import alias. The
> wireframes above are design intent; the implementation is hand-written.

### Bespoke components

The UI is built from a small set of project-specific components under `dashboard/src/components/`,
most with a colocated CSS file. Eight top-level components ship none: `ErrorBoundary` styles inline
via `style={{...}}`, `GithubIcon` carries no styling beyond `fill="currentColor"`, `Modal` reuses the
global `.modal-*` rules from `index.css`, `GroupPicker`, `BatchPanel` and `SessionScopePicker` are
styled by the one page that uses each (`pages/MessageTester.css`, `pages/ApiKeys.css`), and
`RoleProvider` and `NumberCheckProvider` render no DOM. Under `chats/` only `RoomSearch` ships its
own stylesheet: the other components take their classes from `pages/Chats.css`, and `MediaLightbox`
adds the `yet-another-react-lightbox` vendor CSS. There is no design-system package to pull from.

| Component                    | File                                 | Responsibility                                                                                                                         |
| ---------------------------- | ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| `Layout`                     | `components/Layout.tsx`              | App shell: collapsible sidebar nav, mobile drawer, language menu, light/dark/system theme toggle, logout, live version badge           |
| `ToastProvider` / `useToast` | `components/Toast.tsx`               | Context-based toast notifications (success/error/warning/info) with de-dup keys                                                        |
| `PageHeader`                 | `components/PageHeader.tsx`          | Shared page title / subtitle / badge / actions header                                                                                  |
| `Modal`                      | `components/Modal.tsx`               | Accessible dialog (`role="dialog"`, Escape/overlay close, focus trap + restore); uses the global `.modal-*` styles                     |
| `CustomSelect`               | `components/CustomSelect.tsx`        | Keyboard-navigable select replacement (type-ahead, arrow keys) used by Sessions / Logs / Login                                         |
| `DashboardCharts`            | `components/DashboardCharts.tsx`     | `recharts`-based message-volume / activity charts on the Dashboard                                                                     |
| `FilterBuilder`              | `components/FilterBuilder.tsx`       | Visual condition builder for webhook event filters and automation rules                                                                |
| `GlobalSearch`               | `components/GlobalSearch.tsx`        | Debounced message search behind a toggle in the Chats sidebar header, with all-sessions / current-session scope                        |
| `PluginInstances`            | `components/PluginInstances.tsx`     | Per-plugin instance list: create / edit / delete and secret regeneration                                                               |
| `ErrorBoundary`              | `components/ErrorBoundary.tsx`       | Top-level React error boundary wrapping the whole app                                                                                  |
| `GithubIcon`                 | `components/GithubIcon.tsx`          | Inline brand SVG                                                                                                                       |
| `GroupPicker`                | `components/GroupPicker.tsx`         | Searchable multi-select of a session's groups, used by the Message Tester's multi-group send                                           |
| `BatchPanel`                 | `components/BatchPanel.tsx`          | One bulk batch of the Message Tester: its progress, the result of each recipient, the cancel and the copy of the failed ones           |
| `SessionScopePicker`         | `components/SessionScopePicker.tsx`  | Per-key session scope checklist on the API Keys page                                                                                   |
| `RoleProvider`               | `components/RoleProvider.tsx`        | Context holding the logged-in key's role, read with `useRole` (`canWrite` gates write actions)                                         |
| `NumberCheckProvider`        | `components/NumberCheckProvider.tsx` | Holds the Number Checker's bulk run and its rows above the routes, so leaving the page does not stop a run; read with `useNumberCheck` |

Chat-specific pieces live one level down in `components/chats/`: `MessageBody` (WhatsApp text
formatting + link detection), `ChatThread` (bubble list with day separators, including inbound
Baileys prompt buttons that call `POST /sessions/:id/messages/click-button`), and `MediaLightbox`
(the media viewer, built on `yet-another-react-lightbox`). The rest of the room is split the same
way: `ChatSidebar`, `SessionPicker` (the session switcher in the sidebar header), `NewChatPanel`
(new chat, and new group on Baileys), `ChatRowMenu` (a chat row's actions; `chatActionItems` lists
them for the row and for the room's menu alike), `GroupInfoDialog` (a group's name, picture,
description and participants), `ChatDialogs` (mute and save-contact dialogs), `ChatComposer`,
`ChatAvatar`, `KindIcon`, `StatusComposeModal` and `StatusMedia`. Prompt choices arrive on live
`message.received` as top-level `buttons` and are also stored in message `metadata.buttons` so a
reload can re-render them. Clicking still requires the prompt to be in the engine store; an evicted
prompt 404s. A message whose file the list left out shows a button in place of it: a press reads the
media route and, on a `404`, has the gateway fetch the file from WhatsApp with
`POST /sessions/:sessionId/messages/:chatId/:messageId/media`. A picture, sticker, video or voice
note then shows in its bubble, whether the gateway held it or fetched it, and a document is saved. A
refusal says why, and the button can be pressed again only when another try can help. A message
without a file, a key that may not fetch it and a gateway older than the route get a plain "Media
unavailable". What a press came to is kept until the page is left: a chat that is closed and opened
again still shows the picture, the fetch that is running or the refusal. For a read-only key the
press reads the route and no more, and a file that is not there is "Media unavailable" too. Every
video and voice note, in a chat and in the status tab, has a download link under its player
(`MediaSaveLink`), for a browser that cannot play or save it.

A read-only key sees the prompt choices disabled and gets no reply, react or delete actions,
the same as the disabled composer, no message search in the sidebar or in a chat, no New chat
button, and of a chat's actions only its contact or group info.

`RoomSearch` is the search inside the open chat. A button in the room header puts a search bar in
the header's place: text asks `GET /search` for that chat's stored messages, optionally within one
day, and a day with no text jumps to the first message the thread draws for it. It scrolls only to
messages the thread has loaded. For a hit or a day older than those the bar stays open with its
results and says that scrolling up in the chat loads older messages; nothing is paged
automatically. Escape or the bar's Back button closes it, and so does opening another chat. Show
more, here and in the sidebar's message search, adds the next page under the hits already listed,
which stay where the reader is, with the loading line or the failure under them.

`ChatComposer` is the message field with its attachment, emoji and reply panels. The field is
multi-line and grows with its draft up to five lines: Enter sends, Shift+Enter breaks the line. A
draft that is one word starting with `/` opens a picker of the session's templates whose name
matches it (`utils/templateSlash.ts`), for a key that can write and with no file staged. Enter, the
Send button or a click puts the highlighted template's text in the field, to be edited and sent
like any other message; Escape or the picker's close button leaves the draft to be sent as typed,
and a send the gateway refuses gives the draft back with the picker still closed for it.
The canned replies button beside the emoji toggle, there for any API key that has the picker, lists the
same templates with a search over their names and texts. The one picked goes in at the caret of the
draft, and takes the place of the draft only where that is a `/` word. A composer too narrow for both
toggles leaves this button out.
A template with placeholders such as `{{name}}` is not sent exactly as inserted, and the composer
says the placeholders are to be filled in for as long as one of them is left in the draft. A thread
at its bottom stays there when the composer under it changes height, and a thread the page scrolled
to a search hit stays on that message. A button that closes with the focus on it (an emoji or a
template of a panel, the remove button of a staged file, the close button of the reply banner) hands
the focus to the message field, except after a tap, which would raise a phone's keyboard; Escape
inside either panel does the same, and so does starting a reply from the menu of a message.

The message thread is paged. `useChatMessages` is a `useInfiniteQuery` whose cursor is the number
of DB rows fetched so far, not the length of the rendered list — the thread also carries engine
history and drops the duplicates between the two, so its length is not an offset the gateway would
agree with. Reaching the top requests the next page. Both rules are pure functions with tests:
`utils/messagePages.ts` for the cursor, `shouldFetchOlderMessages` in `utils/scrollDecision.ts` for
when to ask. Older messages that land above the reader leave the reading position where it is,
whether they come with such a page, with a refresh or with a history that was late. The position is
that of a message, so a chat opened again shows the one its reader left. One whose messages are all
gone, as after a clear, opens at its newest message.

What the thread was read too early for is asked for on its own every five seconds, without reading
its pages again: the history that WhatsApp Web refuses while it reloads its page, and the outcome of
a message that was still being sent. A channel asks for its posts as often while the page reloads.

Pages live under `dashboard/src/pages/`, each as a `*.tsx` + `*.css` pair (e.g. `Sessions.tsx` +
`Sessions.css`). Pages are lazy-loaded in `App.tsx` via `React.lazy` + `Suspense`.

A representative bespoke component — the shared page header — shows the actual conventions
(plain props, a colocated stylesheet, BEM-ish class names, no utility classes):

```typescript
// components/PageHeader.tsx
import type { ReactNode } from 'react';
import './PageHeader.css';

interface PageHeaderProps {
  title: string;
  subtitle?: string;
  badge?: ReactNode;
  actions?: ReactNode;
}

export function PageHeader({ title, subtitle, badge, actions }: PageHeaderProps) {
  return (
    <header className="page-header">
      <div className="page-header__title-group">
        <h1>{title}</h1>
        {badge && <span className="page-header__badge">{badge}</span>}
      </div>
      {actions && <div className="page-header__actions">{actions}</div>}
      {subtitle && <p className="page-header__subtitle">{subtitle}</p>}
    </header>
  );
}
```

Icons are imported individually from `lucide-react`; there is no `Avatar`/`Card`/`Badge` primitive
library — those visuals are composed directly with `div`s and the page's own CSS.

## 17.5 State Management

There is **no Zustand store** (and no global client-state library). Most server data is owned by
**TanStack Query** (`@tanstack/react-query`); the only other shared state lives in the three React
Context providers in the app — `RoleProvider` (the authenticated key's role, read through the
`useRole` hook), `ToastProvider` (transient notifications) and `NumberCheckProvider` (the Number
Checker's bulk run and its rows, which outlive the page). Theme mode is deliberately _not_ a
context: `useTheme` is a plain hook that persists to `localStorage` and writes one attribute on
`<html>` (see §17.7).

Three pages keep a server list in local state instead of the query cache:

- **Sessions** (`Sessions.tsx`) holds the session list itself and sequences each read against its
  own row writes and socket pushes, so an older answer never overwrites a newer row. After each read
  it applies, it invalidates the `['sessions']` key prefix so the Dashboard and per-session views
  refetch.
- **Chats** (`Chats.tsx`) reads the sessions directly on mount, and again when a search hit names a
  session that list lacks. The session switcher lists all of them, but only a ready one can be
  selected; it follows `session.status` pushes through the same live session feed the Sessions page
  joins (`utils/sessionFeedSubscription`), so a session that connects or drops changes in place. The
  page keeps the chat list in local state that socket pushes, sends, marking a chat read and the chat
  actions (pin, mute, archive, rename) update.
- **Plugins** (`Plugins.tsx`) keeps the catalog in local state. It prefetches it silently on mount
  so installed cards can show an update chip, fetches it again when the Catalog tab opens with an
  empty list, and reloads it after any install, update or uninstall.

### API client — raw payloads, no `{ data }` envelope

The browser never keeps the API key. Sign-in (`authApi.createSession`) sends it once, as `X-API-Key`,
to `POST /api/auth/session`, which answers with the `openwa_session` cookie (`HttpOnly; SameSite=Strict`,
backed by `browser_sessions` in `main.sqlite`); `sessionStorage` keeps only the key's non-secret id,
role, scope and engine. On load the dashboard re-validates with `GET /api/auth/session`, and sign-out
calls `DELETE /api/auth/session`.

The client lives in `src/services/api.ts`. A single `request<T>()` helper sends every call with
`credentials: 'include'`, so the browser attaches the cookie, and with the header
`X-Requested-With: OpenWA-Dashboard`, which the API requires on a cookie request other than `GET`,
`HEAD` or `OPTIONS`. It then returns **the parsed JSON body as-is** — the backend sends the
raw handler payload, so `request<Session[]>('/sessions')` resolves to a bare `Session[]`, not
`{ data: Session[] }`. (A `204 No Content` resolves to `undefined`; a `401`, or a `403` because the
key's `allowedIps` refuse this client, clears the session metadata and redirects to login, but only when
the stored key id is the one active when the request was sent: a late answer after another sign-in fails
like any other error, and one answered after sign-out stays silent. Any other `403` leaves the session in
place.) Endpoints are grouped into typed namespaces — `sessionApi`, `webhookApi`,
`templateApi`, `apiKeyApi`, `auditApi`, `messageApi`, `infraApi`, `pluginsApi`, `statsApi`, ...

Every request has a bound on silence. `request()`, `requestText()` and `requestBlob()` give up when nothing has
arrived for the route's bound: no response yet, or no further part of its body. The default is 30 s; media
downloads and sends, plugin installs and the slow session operations (stop, logout, delete, pairing code) get
120 s; a session start and a restart without its own signal 300 s; the data export and import an hour, the hour
the gateway gives an export. A response that keeps arriving is never cut. A request given up on rejects with a
`TimeoutError`, and the error toast says the gateway did not answer in time and that a change may still have been
applied.

Sends from the Chats composer, the message tester and button replies carry an `Idempotency-Key` minted for each
composed message. A failed send gives its text, and its file, back to the composer together with the key, and an
unchanged resend reuses it, so the gateway replays the first answer instead of sending again. An edit mints a new
key, as does an answer that rejects the key (409 `IDEMPOTENCY_OUTCOME_UNKNOWN`, 422 `IDEMPOTENCY_KEY_REUSED`, 400
`IDEMPOTENCY_KEY_INVALID`). An answer that leaves the outcome open (503, 408, 504, a 502 without a gateway code, 409
`IDEMPOTENCY_OUTCOME_UNKNOWN`, 409 `IDEMPOTENCY_KEY_IN_PROGRESS`, a lost connection, or the client's own timeout) is
shown as uncertain, and the message stays pending.

Sign-out sends `DELETE /api/auth/session` and waits at most 5 s, retrying once after a network failure, a 408, a
429 or a 5xx. Only the gateway's own answer (`{ "ok": true }`) counts as signed out; any other outcome shows a
notice on the login page that the sign-out did not reach the gateway and the session cookie may still be valid.

```typescript
// src/services/api.ts (abridged)
export const API_BASE_URL = `${(import.meta.env.VITE_API_URL ?? '').replace(/\/+$/, '')}/api`;

async function request<T>(endpoint: string, options: RequestInit & { timeoutMs?: number } = {}): Promise<T> {
  const sentActorId = getActiveApiKeyId(); // non-secret key id, compared when a 401 comes back
  const { timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS, signal: callerSignal, ...fetchOptions } = options;
  const response = await fetchWithin(
    `${API_BASE_URL}${endpoint}`,
    {
      ...fetchOptions,
      credentials: 'include', // the browser attaches the HttpOnly openwa_session cookie
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'OpenWA-Dashboard',
        ...fetchOptions.headers,
      },
    },
    callerSignal,
    timeoutMs, // gives up after timeoutMs of silence
  );
  if (!response.ok) {
    return handleErrorResponse<T>(response, sentActorId); // throws, or signs out on 401
  }
  if (response.status === 204) return undefined as T;
  return response.json(); // ← the raw payload, no unwrapping
}

export const sessionApi = {
  list: () => request<Session[]>('/sessions'), // bare array
  get: (id: string) => request<Session>(`/sessions/${id}`),
  create: (name: string) => request<Session>('/sessions', { method: 'POST', body: JSON.stringify({ name }) }),
  delete: (id: string) => request<void>(`/sessions/${id}`, { method: 'DELETE' }),
  // QR returns a raw { qrCode, status } object — not { qr, expiresAt }, and there is no expiry timer.
  getQR: (id: string) => request<{ qrCode: string; status: string }>(`/sessions/${id}/qr`),
};
```

### TanStack Query hooks

Hooks wrap those namespaces in `src/hooks/queries.ts` — each returns the raw payload directly (no
`.data.data`). Cache invalidation, not a store, keeps the UI in sync after a mutation.

```typescript
// src/hooks/queries.ts (abridged)
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { sessionApi, webhookApi } from '../services/api';

export const queryKeys = {
  sessions: ['sessions'] as const,
  webhooks: ['webhooks'] as const,
  // ...
};

export function useSessionsQuery() {
  return useQuery({
    queryKey: queryKeys.sessions,
    queryFn: sessionApi.list, // resolves to Session[] directly
    staleTime: 30_000,
  });
}

export function useStopSessionMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => sessionApi.stop(id),
    // A failed stop can still have changed the session, so the list is re-read either way.
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.sessions });
    },
  });
}
```

> **There is no `useSessionQr` hook and no 30 s `refetchInterval`.** The Sessions page fetches the
> current QR imperatively via `sessionApi.getQR()`, and `useSessionPairing` re-reads it with
> `GET /sessions/:id/qr` every 5 s while the QR modal is open and the session is `qr_ready`; in any
> other state the poll sends no request, and the modal stays open through `authenticating`. The first
> code and fresh ones are pushed over the WebSocket (`session.qr` events, see §17.6).

## 17.6 WebSocket Integration

Real-time updates use **socket.io** (`socket.io-client`), not a raw browser `WebSocket`. The hook is
`src/hooks/useWebSocket.ts`. Key facts:

- **Namespace `/events`** (not `/ws`). The client connects to `<origin>/events`, where the origin is
  that of `VITE_WS_URL` when set, else that of `VITE_API_URL` (so a split-origin build reaches the
  API), else `window.location.origin`. A path or trailing slash on either variable is dropped, and a
  value with no scheme (`host:port`) is dialled on the page's protocol.
- **The session cookie, not a key.** The socket opens with `withCredentials: true`, so its handshake
  carries the `openwa_session` cookie; the gateway accepts a cookie handshake only from the API's own
  origin or one listed explicitly in `CORS_ORIGINS`. With no active key id in `sessionStorage` (signed
  out) the hook does not connect. Other clients authenticate with the socket.io `auth` payload
  (`auth.apiKey`) or an `X-API-Key` header, never the query string, where a key would leak into access
  logs and `Referer`.
- **Reconnection is socket.io's built-in mechanism** — `reconnectionAttempts: 5`,
  `reconnectionDelay: 1000` — not a hand-rolled `setTimeout(connect, 3000)`. When all attempts are
  exhausted the manager fires `reconnect_failed`; the hook surfaces that as `connectionFailed` so the
  UI can offer a manual `reconnect()`.
- **Server → client envelope.** Every push arrives as a single `message` event whose payload is
  `{ type: 'event', timestamp, payload: { event, sessionId, data } }`. The hook registers one
  handler, switches on `payload.event`, and fans out to typed callbacks.
- **Subscriptions** are sent with `socket.emit('message', { type: 'subscribe' | 'unsubscribe', ... })`.

```typescript
// src/hooks/useWebSocket.ts (abridged)
import { useEffect, useRef, useCallback, useState } from 'react';
import { io, Socket } from 'socket.io-client';
import { API_ORIGIN } from '../services/api';
import { getActiveApiKeyId } from '../utils/authLifecycle';
import { resolveSocketUrl } from '../utils/urlSecurity';

// The origin of VITE_WS_URL, else of VITE_API_URL, else the page origin.
const SOCKET_URL = resolveSocketUrl(import.meta.env.VITE_WS_URL, API_ORIGIN, window.location.origin);

interface ServerEventEnvelope {
  type: string; // 'event'
  timestamp: string;
  payload?: { event: string; sessionId: string; data: Record<string, unknown> };
}

export function useWebSocket(events: WebSocketEvents = {}) {
  const socketRef = useRef<Socket | null>(null);
  const [isConnected, setIsConnected] = useState(false);
  const [connectionFailed, setConnectionFailed] = useState(false);

  const connect = useCallback(() => {
    if (socketRef.current?.connected) return;
    if (!getActiveApiKeyId()) return; // signed out: no session cookie to send

    socketRef.current = io(`${SOCKET_URL}/events`, {
      reconnection: true,
      reconnectionAttempts: 5,
      reconnectionDelay: 1000,
      withCredentials: true, // the handshake carries the HttpOnly openwa_session cookie
    });

    socketRef.current.on('connect', () => {
      setIsConnected(true);
      setConnectionFailed(false);
    });
    socketRef.current.on('disconnect', () => setIsConnected(false));
    socketRef.current.io.on('reconnect_failed', () => setConnectionFailed(true));
  }, []);

  useEffect(() => {
    connect();
    const socket = socketRef.current;
    const handle = (msg: ServerEventEnvelope) => {
      if (!msg || msg.type !== 'event' || !msg.payload) return;
      const { event, sessionId, data } = msg.payload;
      switch (event) {
        case 'session.status':
          events.onSessionStatus?.({ sessionId, status: String(data.status), timestamp: msg.timestamp });
          break;
        case 'session.qr':
          events.onQRCode?.({ sessionId, qrCode: String(data.qrCode), timestamp: msg.timestamp });
          break;
        case 'message.received':
        case 'message.sent':
          events.onMessage?.({ sessionId, message: data, timestamp: msg.timestamp });
          break;
        // ...message.ack, message.reaction, message.revoked
      }
    };
    socket?.on('message', handle);
    return () => {
      socket?.off('message', handle);
    };
  }, [connect, events]);

  return { isConnected, connectionFailed, reconnect, subscribe, unsubscribe };
}
```

**New-message alerts.** The Chats page can announce a new incoming message with a short tone and a
browser notification. They are off by default and turned on per session with the bell button in the
chat list's header (`aria-pressed`), which is kept per session in this browser profile in
`localStorage` under `openwa_message_alerts` (a JSON array of the session ids that are on) and
followed by the profile's other dashboard tabs. A key that blocks `events:read` or `messages:read`
receives no message frames, so it is not shown the bell. Notification permission is asked for only
from that press; a browser that cannot show notifications, or a site they are blocked for, keeps the
tone, and the press says why in a toast. A dashboard opened over plain http on a LAN or VPN address
is not a secure context, where browsers withhold notifications (and the Web Locks API below): the
press says they need HTTPS or `localhost` and asks for nothing, and the tone, which Web Audio plays
in any context, still sounds. The decision is `utils/messageAlerts.ts` (`shouldAlert`), fed from the
page's `message.received` handler. Besides the session on screen, the page joins `message.received`,
`message.revoked` and `chat.update` of every other session that is on, for as long as the Chats page
is open; only a change of that set joins or leaves a room, and leaving the screen of a session that
is on leaves only the rooms of its other events (an `unsubscribe` that names `events`, see
[06](./06-api-specification.md)), so no message falls in between. A connection holds at most 4096
rooms: when a join is refused for that, a toast says once per connection that some live updates and
alerts are missing. Mute,
archive and title come from the session's chat list: the list on screen, the one last on screen for
the session just left, or one the page loads for a session that alerts off screen. A message is
judged at once when the list has its chat and was loaded less than ten minutes before; otherwise it
waits, at most 8 seconds, for the list to be reloaded, and is then judged by what the list holds. One
whose chat a reload less than a minute before did not list, or one that would reload within a minute
of a failed reload while the page holds a list for the session, is judged by that list at once.
A mute or archive made on the page, also one answered after a switch to another session, changes
that session's list at once and is passed to the profile's other dashboard tabs
(`BroadcastChannel`); one made elsewhere (the phone, another browser, the API) arrives as
`chat.update` and changes the list as well, and one for a chat the list holds under another id has
the list reloaded before the next message is judged. An update stamped (`changedAt`) no later than
the last one applied to the chat changes nothing, and a late answer to a mute or archive made on the
page changes nothing, here or in the other tabs, when a `chat.update` of the chat arrived while it
was out. A list older than ten
minutes is reloaded before a message is judged by it, for a change whose frame was lost with the
connection still up. Not announced:
the account's own messages (`fromMe`), a deleted message, a call entry (whatsapp-web.js reports a
missed call as a message, Baileys does not), a status or channel post, one dated more than five
minutes before the gateway relayed it (a catch-up after a gap; the gateway's time is used, so a
browser clock that is off does not count), one in a chat the list shows as muted or archived, the
chat shown with the focus in this tab or in another tab of the same browser profile, a session whose
alerts are off, a message id already announced, one deleted for everyone before its alert went out,
and any still waiting when the Chats page is left. Edits, reactions, acks and history are other
events and never alert. The notification is titled as the list titles the chat and shows the text
(cut at 120 characters as displayed, so an emoji is never split), or for media the message type, not
the caption. It is tagged per session and chat, so a later one for the chat replaces it, and a
message deleted for everyone closes it while it is the chat's newest; `renotify` makes the replacement alert again, which only
Chromium browsers support. A click focuses the window and opens the message the way a search result
does, switching to its session when another is selected. The tone is two notes generated with Web
Audio, so nothing is fetched and the gateway CSP needs no change. A browser lets a page play sound
only once it has been used: while any session is on, the page's first press or key press starts the
tone's audio (Safari requires that to happen inside the gesture), and a tab never used does not try
to sound. Where the Web Locks API is available, one tab claims each message's notification and one
of the tabs whose audio is running claims its tone, so several open tabs alert once, and the tab
showing a chat with the focus holds a shared lock on it, which the other tabs check before they
alert. Chrome on Android shows no notification (it requires a service worker, which the dashboard
does not register).

## 17.7 Theme Configuration

Theming is **not** shadcn HSL design tokens. It is a plain `useTheme` hook (`src/hooks/useTheme.ts`)
that toggles one attribute on `<html>` and lets the CSS do the rest. The value is persisted to
`localStorage` under `openwa_theme`:

- **Mode** — `light | dark | system`. `system` removes `data-theme` so a `prefers-color-scheme`
  media query in the global CSS takes over; otherwise `data-theme="light|dark"` is set explicitly.

The sidebar footer button cycles light → dark → system; its accessible name starts with the mode it
shows and then names the mode a click selects ("System, Switch to Light"); there is no
picker popover and no `ThemeProvider` context wrapper — it's a hook consumed directly where needed.
An earlier accent-palette picker (seven palettes via `data-palette`) was removed for
maintainability; the legacy `openwa_palette` storage key and the attribute are cleaned up on load.

```typescript
// src/hooks/useTheme.ts (abridged)
export type Theme = 'light' | 'dark' | 'system';

export function useTheme() {
  const [theme, setTheme] = useState<Theme>(/* localStorage 'openwa_theme' ?? 'system' */);

  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'system') root.removeAttribute('data-theme');
    else root.setAttribute('data-theme', theme);
    localStorage.setItem('openwa_theme', theme);
  }, [theme]);

  return { theme, setTheme /* toggleTheme, resolvedTheme */ };
}
```

The actual colors live in `src/App.css` as variables keyed off `[data-theme]` —
e.g. `:root { --bg-light: #f8fafc; } [data-theme='dark'] { --bg-light: #0f172a; }` — so
switching mode is a single attribute write with no re-render of the tree. The Chats page adds its
own chat palette (bubbles, wallpaper, avatar tones) as variables scoped to the page in
`pages/Chats.css`, keyed off the same `data-theme` attribute and `prefers-color-scheme`, so it
follows the mode too.

## 17.8 Build & Deployment

### Vite Configuration

The dev server listens on **2886** and proxies `/api` to the API on `2785`. The WebSocket proxy is
on **`/socket.io`** (socket.io's transport path) with `ws: true` — _not_ `/ws`. There is no `@`
import alias and no custom `manualChunks`/Radix vendor split; code-splitting is handled by the
per-page `React.lazy` imports in `App.tsx`. The build-time version (`__APP_VERSION__`) is injected
via `define` from the **root** `package.json` — the file a release bumps — resolved relative to the
config file rather than `process.cwd()`, because the dashboard is normally built from inside
`dashboard/`, where a cwd-relative read picks up the release-untouched `dashboard/package.json`
instead. `APP_VERSION` in the environment still overrides it. The one build option is
`assetsInlineLimit`, which keeps a `.woff2` as a file: the gateway's CSP allows fonts from its own
origin only (`font-src 'self'`), so a font Vite inlined as a `data:` URI would be refused.

```typescript
// vite.config.ts
import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Root package.json, resolved from this file — NOT process.cwd().
const { version: pkgVersion } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf-8')) as {
  version: string;
};

export default defineConfig({
  plugins: [react()],
  appType: 'spa', // SPA fallback for client-side routing
  // Fonts stay files: a small subset inlined as a data: URI is blocked by the gateway CSP (font-src 'self').
  build: { assetsInlineLimit: file => (file.endsWith('.woff2') ? false : undefined) },
  define: {
    __APP_VERSION__: JSON.stringify(process.env.APP_VERSION || pkgVersion),
    __BUILD_TIME__: JSON.stringify(new Date().toISOString()),
  },
  server: {
    port: 2886,
    proxy: {
      // Trailing slash: a plain '/api' prefix would also proxy the /api-keys SPA route.
      '/api/': {
        target: 'http://localhost:2785',
        changeOrigin: true,
        secure: false,
      },
      // socket.io transport — NOT '/ws'
      '/socket.io': {
        target: 'http://localhost:2785',
        ws: true,
        changeOrigin: true,
      },
    },
  },
});
```

### Production Build & Serving

The dashboard has **no container of its own**. In production the NestJS API serves the bundled
SPA from the same process and port (default `2785`) via `@nestjs/serve-static`, so there is no
nginx image and no separate dashboard service to deploy.

How it fits together:

- `npm run build:all` builds the API (`dist/`) **and** the dashboard (`dashboard/dist/`). The root
  `Dockerfile` does this in its builder stage and copies `dashboard/dist` into the runtime image.
- `ServeStaticModule` is registered conditionally in `src/app.module.ts`: it only activates when
  `dashboard/dist/index.html` exists and serves the built assets. Its own SPA fallback is off:
  `configure-app.ts` answers the dashboard documents, with the per-response CSP nonce, for GET paths
  outside `/api`, `/socket.io`, `/mcp` and `/assets`, so those keep returning real API/WebSocket
  responses and the body parsers' own 413 and 400. Opt out with `SERVE_DASHBOARD=false`.
- Run it directly with `npm run prod` (build + serve) or `node dist/main` against a prebuilt image.

In development the build is absent, so serve-static stays inert and the Vite dev server (port
`2886`, see above) handles the UI with HMR while proxying `/api` + `/socket.io` to the API.

**Split-origin hosting is still supported, on the same site as the API.** Same-origin serving is the
default, not a lock-in: to host the dashboard separately (a CDN, an object store, or its own
container), build it with the API origin baked in and serve `dashboard/dist` from an origin on the
same site as the API, that is the same registrable domain (another subdomain or port is fine), such as
`https://dash.example.com` for this build:

```bash
VITE_API_URL=https://api.example.com npm run build   # in dashboard/
```

`dashboard/src/services/api.ts` reads `VITE_API_URL` and calls that origin instead of same-origin
`/api`. The realtime socket follows the same origin unless `VITE_WS_URL` overrides it. Set
`SERVE_DASHBOARD=false` on the API so it stops serving its own copy. Add the dashboard's origin to
`CORS_ORIGINS` on the API as an explicit entry: CORS credentials and the cookie origin checks honour
only explicit entries, never `*`, so without one the API refuses the dashboard's cookie requests other
than `GET`, `HEAD` or `OPTIONS` and its socket handshakes. The sign-in cookie is set by the API's
host, without a `Domain` attribute, and is `HttpOnly; SameSite=Strict`. A dashboard on another site
than the API (another registrable domain) cannot keep a session: sign-in answers `200`, but the
browser neither stores nor sends a `SameSite=Strict` cookie across sites, so the next request answers
`401` and the dashboard returns to the login form.

For TLS or public exposure of the default single-port setup, terminate at your own reverse proxy
(nginx, Caddy, a cloud load balancer, or a k8s Ingress) in front of the API; see
`docs/12-troubleshooting-faq.md` for an nginx example.

---

<div align="center">

[← 16 - Risk Management](./16-risk-management.md) · [Documentation Index](./README.md) · [Next: 18 - SDK Design →](./18-sdk-design.md)

</div>
