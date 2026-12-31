# 29 - Engine Capability Matrix

Three-way comparison of every capability: the **Baileys library** (`@whiskeysockets/baileys`
7.3.1), the **whatsapp-web.js library** (1.34.8), and what **OpenWA actually exposes** through
its adapter layer and REST API — including which "supported" cells only work because OpenWA patches
the installed library. Coverage is total: all 122 `IWhatsAppEngine` methods (29.4), **all 185
Baileys + 81 whatsapp-web.js library methods** (29.5), all 36 + 31 library events (29.5.4), and all
17 install-time patches (29.3). If it exists upstream or in OpenWA, it has a row here.

## 29.1 How to read this matrix

Statuses used in the tables:

- **✅** — works end-to-end through the OpenWA adapter.
- **✅🔧ⁿ** — works end-to-end, but **only because OpenWA patches the installed library** (patch
  `🔧ⁿ`, see 29.3). On a stock, unpatched install of the library this cell would be broken.
- **❌ gap** — _adapter-gap_: the underlying library HAS the capability; only the OpenWA adapter
  wiring is missing. Fixable in this repo.
- **❌ lib** — _library-limitation_: the underlying library exposes no first-class symbol for the
  operation. Not fixable without raw-proto/fork work or an event-cache hack.
- **OpenWA REST** column — what a caller of the REST API gets: **✅** on any engine session,
  **⚠️ `<engine>` only** when the answer depends on the session's engine (the other engine
  answers HTTP 501), **❌ 501** on both engines, and **⚙️ internal** for a method the REST surface
  never exposes: the gateway calls it itself (`probeLiveness`), or no route calls it (`getPhoneNumber`,
  `getPushName`; a caller reads the session's `phone` and `pushName`, stored from the ready event, and on Baileys
  `pushName` again once WhatsApp syncs the account's name after it, as it does for a newly linked account), or only the
  plugin capability bridge calls it (`checkNumberExists`; the REST number check `GET /contacts/check/:number` calls
  `getNumberId`).

Two complementary views:

- **29.4, the OpenWA contract view.** Rows are the 122 `IWhatsAppEngine` methods; use it to see
  what a REST caller gets per engine. Source of truth: `src/engine/engine-capability-matrix.ts`
  (per-cell `evidence` strings cite the exact library `file:symbol` inspected).
- **29.5 — the full engine inventory.** Rows are **every method the installed libraries expose**,
  each mapped to the OpenWA interface method that uses it (or marked unexposed). Use it as the
  implementation backlog: anything `❌ not exposed` with a library symbol behind it is wiring work,
  not research work, unless the row is marked `run in-page`: an adapter page function already serves it.
  29.5.3 distills the sweetest spot: capabilities **both** libraries already have and only OpenWA lacks.

## 29.2 Adapter architecture

OpenWA never calls a WhatsApp library directly from a controller. Every session owns one engine
instance behind the neutral `IWhatsAppEngine` interface (122 methods +
`EngineEventCallbacks`), and all modules go through it:

```mermaid
flowchart LR
    subgraph OpenWA["OpenWA"]
        API["REST API controllers"] --> SVC["Modules / services"]
        SVC --> IF["IWhatsAppEngine - 122 methods"]
        IF --> WA["WhatsAppWebJsAdapter"]
        IF --> BA["BaileysAdapter"]
        SVC --> STORE["OpenWA-side stores"]
    end
    WA --> WLIB["whatsapp-web.js 1.34.8<br/>+ 9 OpenWA patches"]
    BA --> BLIB["@whiskeysockets/baileys 7.3.1<br/>+ 8 OpenWA patches"]
    WLIB --> WEB["WhatsApp Web<br/>headless Chromium"]
    BLIB --> WAS["WhatsApp servers<br/>browser-free socket"]
    WA -.->|"not-available"| E["EngineNotSupportedError<br/>HTTP 501"]
    BA -.->|"not-available"| E
```

Key adapter facts:

- **Engine is selected once per deployment** by `ENGINE_TYPE` (`whatsapp-web.js` is the default,
  `baileys` the browser-free alternative); every session on the gateway runs the same engine, and
  switching engines needs a restart.
  The REST surface is identical for both; availability differences surface only as 501s, which the
  matrix in 29.4 enumerates.
- **The 501 contract is deliberate.** A capability the engine cannot deliver throws
  `EngineNotSupportedError` (HTTP 501) at the adapter boundary — never a fabricated success, and
  never a stub returning `null`/`[]` that a caller reads as an answer. `engine-parity.spec.ts`
  enforces the biconditional in both directions: a cell is `not-available` if and only if the
  adapter method throws, so a row cannot quietly stop throwing.
- **The two adapters are structured differently.** `WhatsAppWebJsAdapter` methods are thin forwarders to
  delegate modules (`wwebjs-catalog.ts`, `wwebjs-groups.ts`, …), so their throws live in the
  delegates. `BaileysAdapter` throws inline via `this.unsupported(...)`. The drift gate below
  covers both shapes: besides the `Class.prototype.method.toString()` throw-scan it derives a
  throw registry from the `EngineNotSupportedError('method')` / `this.unsupported('method')`
  literals in every adapter and delegate source file (`engine-parity.spec.ts`), so a throw in a
  delegate is machine-checked exactly like an inline one. Two refinements: the literal must be a
  plain single-quoted string naming the refused method (a template-literal or variable-argument
  construction fails the gate outside the one `unsupported()` helper body, as does a literal that
  names no interface method), and a refusal
  that fires only under a runtime condition - `sendTextMessage` with `customPreview` on whatsapp-web.js, `votePoll` in a
  channel, a status or a broadcast list on Baileys, or
  `getGroupInviteCode`, `revokeGroupInviteCode`, `getGroupJoinInfo`, `joinGroupViaInviteCode`, `createGroup`, `leaveGroup`,
  the membership writes (`addParticipants`, `removeParticipants`, `promoteParticipants`, `demoteParticipants`,
  `approveGroupMembershipRequests`, `rejectGroupMembershipRequests`), `forwardMessage`, `pinMessage`, `unpinMessage`,
  `createCallLink`, `deleteStatus`, `setProfileName`, `setProfileStatus`, and the group and profile writes
  (`setGroupSubject`, `setGroupDescription`, `setGroupPicture`, `deleteGroupPicture`, `setGroupMessagesAdminsOnly`,
  `setGroupInfoAdminsOnly`, `setGroupMemberAddMode`, `setProfilePicture`, `deleteProfilePicture`) on a WhatsApp Web build
  that lacks the call each one makes - is
  pinned in the gate's conditional list instead of flipping the cell, because 'supported with a refused option'
  is not 'not-available'.
- **Inbound events** flow the other way: each adapter normalizes library events into the neutral
  `EngineEventCallbacks` (`onMessage`, `onMessageAck`, `onGroupEvent`, `onCall`, …), which the
  session module turns into OpenWA webhook events. Which library events are consumed — and which
  are dropped — is listed in 29.5.4.
- **Some REST reads bypass the engine entirely.** `GET …/status` reads are served from
  `StatusStoreService` (fed by inbound ingestion on both engines), so status-read parity holds at
  the API level even where the Baileys adapter cells are `❌ lib`. These rows are marked
  `✅ (store) ‡`.

Three automated gates keep the matrix honest:

```mermaid
flowchart TD
    M["engine-capability-matrix.ts<br/>rows derived from the interface,<br/>status + evidence from curated exceptions"] --> SPEC["engine-parity.spec.ts<br/>matrix keys match interface methods<br/>throw-invariants scan"]
    NM["node_modules<br/>installed engines"] --> SURF["check-upstream-surface.mjs<br/>npm run test:scripts"]
    SNAP["upstream-surface.snapshot.json<br/>reviewed surface"] --> SURF
    SURF -->|"new or removed symbol"| FAIL["fail until reviewed:<br/>expose / defer / record exclusion"]
    ADAPT["src/engine/adapters/*.ts"] --> INV["engine-inventory-parity.spec.ts<br/>29.5 exposure + 29.5.4 event marks"]
    DOC["this document, 29.5"] --> INV
```

`engine-parity.spec.ts` guarantees every interface method has exactly one matrix row (and vice
versa) and checks the throw-invariants it can observe. `check-upstream-surface.mjs` extracts the
installed libraries' public surface and fails on any drift from the reviewed snapshot, so an
engine bump cannot smuggle in an unreviewed capability **within the surface it reads** — which is
four lists and no more: the `export class Client` block of whatsapp-web.js's `index.d.ts`, its
`Constants.js` event values, Baileys' `lib/Socket/*.d.ts` members and `lib/Types/Events.d.ts`.
Anything upstream outside those is invisible to it, including symbols this page cites as evidence:
`Message.vote` (29.7) sits on the `Message` interface, and the `chatModify({mute})`/`({pin})`
shapes in 29.5.3 live in `lib/Types/Chat.d.ts`, which no extractor opens. A version bump whose
extracted surface is unchanged passes with a note, by design — there is nothing new to review.
Neither of those two reads this document — status changes land in the matrix first, then here.

`engine-inventory-parity.spec.ts` is the one gate that **does** read this page, because 29.5's two
right-hand columns are hand-filled and nothing else could see them drift. It asserts that every
symbol marked ✅/⚙️ appears in adapter code rather than only in a comment, that every interface
method named in a ✅ cell is `supported` for that engine in the matrix, and that the ✅ marks in
29.5.4 match the events the adapters actually register. Its limits are deliberate and worth knowing
before trusting a green run: it cannot see **under-mapping** (a ✅ row listing four interface
methods where the symbol really serves eight still passes), it cannot separate a library symbol
from an adapter method of the same name (`logout`), and it cannot see a mapping pointed at the
wrong interface method. Those three remain reader-verified.

## 29.3 Install-time patches OpenWA applies to the libraries

OpenWA ships seventeen exact, self-disabling source transforms over the installed engines. Each runs at
`npm install` (`scripts/postinstall.js`) and again in the Docker production stage. A recognized repaired
source shape makes the patcher a no-op. Every image transform fails on an unknown shape. The Puppeteer
compatibility transform also fails a source install; the other transforms run with `--best-effort` there.
Retire the pairing guard patch once an upstream release stops the QR timer when `creds.me` is set.

A best-effort refusal appears as one line of a long install transcript. So each patcher also exports an
`isApplied()` predicate, its own stand-down branch read back against the installed file, and each engine reports the patches
it is missing as it starts (`src/engine/adapters/engine-patch-status.ts`). The report is diagnostic, not preventive: startup continues, so a session
reaching READY is not evidence that every patch landed. See docs/12 for the operator procedure.

### 29.3.1 The seventeen patches

| #    | Patcher                                      | Library target                                                       | What it repairs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Stand-down predicate                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---- | -------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 🔧²  | `scripts/patch-wwebjs-status.js`             | whatsapp-web.js injected status send                                 | Two independent breakages in current WhatsApp Web builds, and two answers the library drops: (1) the `canCheckStatusRankingPosterGating()` helper is gone and its call threw before any status send — now called when present, `false` (pre-gating meaning) when not; (2) `sendStatusMediaMsgAction` changed signature from positional `(msg, mediaUpdate)` to a single options object — adopted from upstream PR #201816; (3) a status post WhatsApp Web reports as failed throws, and one it posted returns the message it posted, not the one the library had built, whose id names no status; (4) a channel post WhatsApp refused throws its code instead of being marked sent. The two edits of the media repair are all-or-nothing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | exact-shape match; unknown shape fails the build.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 🔧³  | `scripts/patch-wwebjs-newsletter-preview.js` | whatsapp-web.js `Injected/Utils.js`                                  | Link-preview generation omitted the destination chat, so WhatsApp Web could not select the newsletter preview transport: `getLinkPreview(link)` → `getLinkPreview(link, chat)`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | exact-shape match; unknown shape fails the build.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 🔧⁴  | `scripts/patch-wwebjs-ready-sync.js`         | whatsapp-web.js readiness pipeline                                   | A partial `attachEventListeners` failure is swallowed (message bridge dead while sends still work). Adds an `eventsAttached` completion marker, reset whenever a page without the helpers starts attaching so it describes the page now loaded. The earlier race, a warm profile reaching `hasSynced=true` before the edge listener attached, is closed upstream since 1.34.8, which fires the handler once on the level itself.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | exact-shape, one group all-or-nothing; unknown shape fails the build.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 🔧¹² | `scripts/patch-baileys-pairing.js`           | Baileys `lib/Socket/socket.js`                                       | Baileys 7.3.1 ships pre-login notification ACKs and `companion_reg_refresh` secret rotation upstream, but still keeps the QR timer running after `creds.me` is set, does not clear a prior `qrTimer` on a second `pair-device`, and rotates the secret even while the socket is closed. This patch stops `genPairQR` and `refreshPairingQR` once `creds.me` is set (so running out of QR refs never ends a pairing-code socket), clears any prior `qrTimer` on a new `pair-device`, and skips closed-socket refresh.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | exact-shape match; unknown shape fails the build. Retire once upstream stops the QR timer on `creds.me`, clears prior timers, and guards closed-socket refresh.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 🔧¹⁰ | `scripts/patch-wwebjs-media-id.js`           | whatsapp-web.js `Injected/Utils.js`                                  | Every media send built by `processMediaData` failed on the WhatsApp Web builds rolled out on 2026-09-17 with `Data passed to getter must include an id property`, while text still sent. `window.WWebJS.sendMessage` builds the outgoing message with `id: newMsgKey` and then spreads the media model returned by `processMediaData` into it, and on those builds that model carries an enumerable private `__x_id` that clobbers the id when the `Msg` model initialises. The patch deletes `message.__x_id` unconditionally right after the object is built. Stock 1.34.8 (whatsapp-web.js PR #201923) guards deletion with `if (message.__x_id)`, which skips own-falsy properties, so this unconditional delete stays active beside it. It stands down once the installed tree carries that line.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | exact-shape match; unknown shape fails the build.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 🔧¹¹ | `scripts/patch-wwebjs-send-error.js`         | whatsapp-web.js `Client.js`                                          | A send the page refused reached OpenWA as the minified `t: t`, with nothing but Node frames: puppeteer rebuilds a page-side exception from its class name and description only, and WhatsApp Web's own error classes are minified to one letter and keep their detail in their own properties. The patch wraps the `window.WWebJS.sendMessage` call inside `Client.sendMessage`'s evaluate. A plain `Error`, which is what whatsapp-web.js's own send failures and WhatsApp Web's `No LID for user` already are, is rethrown as the same object, so its text and OpenWA's matching on it are unchanged. Anything else is rethrown as an `Error` reading `page threw {...}`, a capped JSON summary of the WhatsApp Web build actually running, the constructor name, `name`, `message`, `stack` and the value's own properties. Diagnostic only: a successful send returns what it returned before, and the dead-page classifier never reads a captured error as a transport death.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | exact-shape match; unknown shape fails the build.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 🔧¹³ | `scripts/patch-wwebjs-puppeteer.js`          | whatsapp-web.js `Client.js`                                          | Use Puppeteer 25 browser connection getters so destroy closes Chromium and logout removes authentication only after closure.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Both exact replacements must match; an unknown or partial shape aborts installation. Stands down when upstream carries both changes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 🔧¹⁵ | `scripts/patch-baileys-status-ack.js`        | Baileys `lib/Socket/messages-recv.js`                                | WhatsApp delivers some accounts' contact statuses as a top-level `<status>` stanza instead of `<message from="status@broadcast">`, and does not leave one unanswered: about 50 minutes later the server ends the stream with `<stream:error><ack class="status"/></stream:error>`, which Baileys reports as `Stream Errored (ack)` with status code 500. OpenWA reconnects from that, the server redelivers the stanza as an offline node, and the loop repeats while a status is pending. Reports also describe an account that stops receiving after such a reconnect while the session reads ready. Baileys 7.3.1 routes `<status>` through a `handleStatus` wrapper that nacks non-status/group/newsletter JIDs with `ParsingError` and hands the rest to `handleMessage`, which answers a decrypted status with a receipt and no ack, and one that fails to decrypt with a retry receipt, or with a plain ack when none went out. The patch replaces that wrapper and registration: it keeps `processNode` and the offline queue, delegates group (`@g.us` with `participant`) and newsletter (`@newsletter`) `<status>` stanzas to Baileys' `handleMessage`, decodes personal `status@broadcast` stanzas (`from="status@broadcast"`, the poster in `participant`) through the custom plain-ack path so they reach the status store and end in one ack with no error code, and acknowledges any other shape undecoded without retrying failed decryptions.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | exact-shape match; unknown shape fails the build, and that includes a library whose own `CB:status` registration is no longer the one replaced. `isApplied()` reads the library's own handler as not applied.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 🔧¹⁶ | `scripts/patch-baileys-event-buffer.js`      | Baileys `lib/Utils/event-buffer.js`                                  | While its event buffer is on (after connect until the offline marker or 30 seconds, and around each node), Baileys folds what is emitted into one batch per flush, and some of its merges lose data. `groups.update` merges the updates of a group into one, so several changes in the window (or replayed after downtime) are one `group.update` under the name of whoever made the last, and a change after a `groupFetchAllParticipating` snapshot produces none. `messaging-history.set` drops `lidPnMappings`, so a buffered sync loses its lid to phone pairs. `messages.update` merges with `Object.assign`, so of several answers to one event only the last reaches `event.response`, and it folds an answer into its event when both come in one window, so none does. It folds an edit and a deletion into their message as well: a message that comes with its own edit carries the edit's text and time, without the secret its later encrypted changes are read with or the address and key of its media, and nobody asks whether its sender made the change. It joins the receipts of a message in the same way, so the last one wins: the `sent` with which the account's own phone confirms a message takes back the `delivered` or `read` of its recipient, and of a message to a broadcast list one member's receipt is left, under the name of another. And the chat updates a pairing's app-state sync emits wait for their chat's history chunk, so a chat no chunk carries never has its mute, archive or pin delivered (lost on a restart). The patch keeps the updates of a group as an ordered list, concatenates the pairs and the RSVPs, and keeps an RSVP apart from its event, an edit apart from its message and a deletion apart from the message of somebody else (an edit and a deletion also arrive as messages of their own, which the adapter judges). The edit of an event or a poll, which the adapter does not read, still goes into the event or the poll when its author made it, and leaves the message its time and its secret. It keeps the furthest status of a message, where a refusal by the server stands between `sent` and `delivered`, and the receipt of each member of a list; every other field keeps the library's merge. It leaves a pairing's chat updates to be settled by their chat's chunk, and releases those still left once no chunk is due (the recent history complete or paused, a close, a stop, or ahead of a live change of the chat), still marked, so the adapter keeps them without a `chat.update` (one bound to a message range goes on waiting for its chat). | exact-shape, in four parts with a marker each (five sites for the first three fixes, six for the chat updates, two for an RSVP and its event, five for an edit, a deletion or a receipt and its message), each all-or-nothing; unknown shape fails the build. A part the library carries itself (a `groups.update` case that keeps a list, and a buffer that handles `lidPnMappings` and `eventResponses`; no conditional chat updates; no update folded in without looking for `eventResponses`; a buffer that looks for `editedMessage`) is left alone, and `isApplied()` reads it as applied. One that carries only some of the first three fails the build. A buffer patched before a part existed gets it alone. |
| 🔧¹⁸ | `scripts/patch-wwebjs-login-route.js`        | whatsapp-web.js `Client.js`                                          | WhatsApp Web sends a signed-out browser to `/login/`. There `require('WAWebSocketModel')` answers `null`, and a require made while the page boots can throw; the library polls it, puppeteer stops a poll whose predicate throws, and no QR or pairing code is ever issued, so the start fails as `auth timeout`. On `/login/` each call made before the app loads reads `WAWebBackendEventBus` instead, the boot wait survives a `require` that throws, and every other page makes the upstream calls. The upstream repair (whatsapp-web.js#201990) is not in a release yet.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | exact-shape match; unknown shape fails the build. Stands down when whatsapp-web.js handles the `/login/` route itself.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 🔧¹⁹ | `scripts/patch-wwebjs-chat-removed.js`       | whatsapp-web.js `Client.js`                                          | WhatsApp Web removes a deleted chat from its Chat collection, and whatsapp-web.js hands the removed model over for `chat_removed`. Its handler then looked the chat up again by id: the page function found no chat there any more and called `findOrCreateLatestChat`, which created it again, so every chat deleted on the phone or through the API came back as an empty chat with no timestamp that `getChats` lists. The handler now builds the chat from the model it was handed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | exact-shape match; unknown shape fails the build. Stands down when whatsapp-web.js reports a removed chat from its model.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 🔧²¹ | `scripts/patch-baileys-sync-actions.js`      | Baileys `lib/Utils/chat-utils.js`, `lib/Socket/chats.js`             | WhatsApp dates every app-state action, and keeps a deleted chat as a `deleteChat` action whose message range names the newest message it removed. Baileys dropped every deletion of the sync after a link, so a chat deleted while the session was unlinked stayed listed; reported any other deletion by its id alone, so it was dated on arrival and a message sent after it but delivered in the same reconnect counted as deleted; and dated no chat update, so a collection first synced after the link's own sync (its key arrived late, or the wait for it timed out) reported every mute and archive the account already had as a change. `processSyncAction` now reports each action with its time, a deletion's range whether a mute, archive, pin or read cleared what it concerns, and whether the action was taken back, as that of a contact deleted on the phone is (`openwa.sync-action`) and stamps each field of the chat updates it brings with that time and the value it set, which survive the event buffer's merges, and a resync reports its end (`openwa.sync-actions.done`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | exact-shape, two sites in two files, all-or-nothing; unknown shape fails the build, and a tree patched in part fails even under `--best-effort`. Stands down when both sites are present.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 🔧²² | `scripts/patch-baileys-own-catalog.js`       | Baileys `lib/Socket/business-graphql.js`, `lib/Socket/business.js`   | Baileys 7.3.1 asks for a catalog over the `w:mex` channel, which WhatsApp refuses for the account's own one (`GraphQL server error: Bad Request`), and the older `w:biz:catalog` query is no longer answered. `getCatalog` and `getCollections` of the account itself now send the queries WhatsApp Web sends to Facebook's GraphQL API, with the access token the library already asks for to change a catalog. A read of another business is unchanged. The upstream repair (WhiskeySockets/Baileys#3257) is not in a release yet.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | exact-shape, three sites in two files; unknown shape fails the build. The edit of the first file changes nothing on its own, so a run cut short is finished by the next one. Stands down when all sites are present.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 🔧²³ | `scripts/patch-baileys-receipts.js`          | Baileys `lib/Socket/messages-send.js`, `lib/Socket/messages-recv.js` | For a message to a group, a status or a broadcast list WhatsApp can put the receipts of several recipients into one stanza, with the id of the message and every recipient in a `<participants>` node. Baileys 7.3.1 looks for one recipient in the attributes of the stanza, finds none and acknowledges it, so those receipts were gone, and for a broadcast list it reported the id of the stanza, which names no message. Each recipient is reported as if their receipt had come alone, in its turn among the receipts of the chat. The further ids of a receipt of several messages are read from its `<list>` by name, also when another node stands in front of it. A device that cannot read a message asks for it by its id with a receipt of type `retry`, and whoever knows that id can ask (GHSA-x2pr-g2wh-m7pq). Baileys 7.3.1 checks who does, but after a restart it gives a status to anybody, and it refuses a member the group's list leaves out. The adapter is asked first, once per request, and its answer takes the place of the library's: the other devices of the account, whoever the message went to (known for the latest 256 sends, until a restart) and a member of the group are answered, and anybody else is refused before any key work, also for an id that names no message, with a warning in the log (an incomplete roster does not establish membership). For the membership the group is read again before a request is refused, and once more a second later when that read fails; the list read then answers the later requests for as long as it is cached. A message or a status that was deleted for everyone, here, on another device of the account or by an admin of the group, is given to nobody any more, and nor is an edit of it. A status is given to every viewer who asks, its deletion included (the adapter keeps both for 24 hours, across reconnects but not a restart); a deletion, a pin and an edit carry the `edit` of their first send, without which WhatsApp Web drops the first two. **Retire once a release carries WhiskeySockets/Baileys#3391, merged after 7.3.1, remembers over a restart who got a status, gives a message to the members a list leaves out, and sends a change again with its `edit`.**                                                                                                                                                                                                                                                                                                                                                        | exact-shape, two sites in the first file and five in the second, each file all-or-nothing; unknown shape fails the build. A run cut short is finished by the next one. Stands down when all sites are present.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 🔧²⁴ | `scripts/patch-baileys-channel-changes.js`   | Baileys `lib/Utils/decode-wa-message.js`                             | WhatsApp sends the edit and the deletion of a channel post, or of a channel status, under the id of the post itself, told apart by the stanza's `edit` attribute alone, and marks what the account posted with `is_sender`. Baileys reads neither: an edit arrived as a second copy of the post, which was skipped as already recorded; a deletion as a message without content; and a post the account made on another of its devices as one somebody else made. A change is now handed on as the protocol message other chats carry, under an id of its own, and such a post as the account's. The mark that takes back a reaction or the answer to a question, and an edit without content, are left alone.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | exact-shape, two sites in one file; unknown shape fails the build. Stands down when both sites are present.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 🔧²⁵ | `scripts/patch-wwebjs-message-order.js`      | whatsapp-web.js `structures/Chat.js`, `structures/Channel.js`        | WhatsApp dates a message to the second. Both files sort a history by that time before they cut it to the limit, with a comparison that never answers "equal", so the messages of one second came out in reverse: a question and the reply a bot gave in the same second were listed reply first. The comparison is now the difference of the two times, which keeps the order the page holds them in.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | exact-shape, the same site in two files; unknown shape fails the build. Stands down when both files sort by the time alone.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 🔧²⁶ | `scripts/patch-baileys-ai-mark.js`           | Baileys `lib/Utils/decode-wa-message.js`, `process-message.js`       | WhatsApp marks what Meta's AI agent wrote for a business with `<bot biz_bot="1">` in the stanza of a live message (WhatsApp Web's `WAWebParseIncomingMsgBotInfo`), and the phone with `is1PBizBotMessage` in its record of the message. Baileys hands on the record of a history sync, and leaves the mark out of a live message twice: it does not read the node, and of the record the phone answers with when it is asked for a message that came without its content it takes only the content, the time and the name. The patch sets the field of the record in both places, and the adapter maps it to `isAiGenerated`. `biz_bot="3"`, the automation of another company, sets nothing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | exact-shape, two sites in two files; unknown shape fails the build. Neither edit needs the other, so a run cut short is finished by the next one. Stands down when both sites are present.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

### 29.3.2 Which matrix rows depend on which patch

This is the patch visibility the matrix cells refer to. Every patch is engine-specific (9 on wwjs,
8 on Baileys), and **no row carries a row-level patch mark on both engines**. Whatsapp-web.js 1.34.8
ships upstream #201832 natively and Baileys 7.3.1 bounds `resyncAppState` retries upstream (and also
skips CIPHERTEXT stubs in the `processMessage` idempotency guard), so
neither engine carries a column-wide patch. "Patch-dependent" below means a patch
this row needs specifically, which is usually marked in the row and, for the one that covers a whole
class of rows (🔧¹⁰) and for 🔧¹³, 🔧¹⁹, 🔧²¹, 🔧²², 🔧²⁴ and 🔧²⁵, stated in the table instead.

| Patch                       | Matrix rows that depend on it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 🔧² status-send repair      | `postTextStatus`, `postImageStatus`, `postVideoStatus`, `postVoiceStatus` — **wwjs cells only**. Stock 1.34.8 throws before any status send on current WhatsApp Web builds. These four rows are ✅ on both engines, but the wwjs side works only because of this patch. A refused text or poll to a channel fails only with it as well; those rows are not marked.                                                                                                                                                                                                    |
| 🔧³ newsletter link preview | `sendTextMessage` (and any send carrying a link preview) **to a channel JID** on wwjs. Row-marked on `sendTextMessage` as the common case.                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 🔧⁴ ready-sync              | `initialize` on wwjs (the bridge-attached marker the readiness probe reads). Row-marked.                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 🔧¹⁰ media send repair      | Every **wwjs** media send built by `processMediaData`: `sendImageMessage`, `sendVideoMessage`, `sendAudioMessage` (voice notes included, through `ptt`), `sendDocumentMessage` and the media status posts. A sticker is built by `processStickerData`, which returns a new object rather than the media model. On the WhatsApp Web builds from 2026-09-17 the library's own id is clobbered by the media model and every such send answers a bare `500`, while text sends keep working. Not row-marked: it covers a whole class of rows rather than one.              |
| 🔧¹¹ send error capture     | No row. Every **wwjs** send that fails in the page reports what the page threw instead of `t: t`, but no cell's outcome depends on it: a send that works without the patch works the same way with it.                                                                                                                                                                                                                                                                                                                                                                |
| 🔧¹² pairing guards         | No row. Baileys linking by QR or pairing code: once a pairing code was requested (`creds.me` set) the QR timer stops, so running out of refs no longer ends that socket (as it still does upstream in 7.3.1). A new `pair-device` clears any prior timer, and a closed socket skips `companion_reg_refresh` secret rotation. OpenWA ends the pairing wait 5 minutes after the latest pairing request, and the session registers again with a new QR.                                                                                                                  |
| 🔧¹³ Puppeteer teardown     | `logout` and `destroy` on **wwjs**. Puppeteer 25 removed `isConnected()`, which stock 1.34.8 calls in both: without the patch `destroy()` never closes Chromium, so the browser leaks, and `logout()` throws before the auth strategy removes the session's auth directory. Not row-marked; recorded here.                                                                                                                                                                                                                                                            |
| 🔧¹⁵ status stanza ack      | No row. Every **baileys** session on an account that WhatsApp delivers contact statuses to as `<status>` stanzas. Without it the library's own handler answers such a stanza with a receipt and no ack, and one it cannot decrypt with a retry receipt; whether WhatsApp still ends the stream about 50 minutes later with `Stream Errored (ack)`, as it did while the library had no handler, is not verified, so the patch keeps the one plain ack OpenWA has sent since 0.30.2. No cell's outcome changes. A status that fails to decrypt is dropped, not retried. |
| 🔧¹⁶ event buffer merges    | No row. Every **baileys** `group.update`, `event.response`, `message.edited` and history sync: without it the changes of a group in one buffer window arrive as one, and a change after a group snapshot, every answer to one event but the last (all of them when the event comes in the same window), the lid to phone pairs of a sync emitted while buffering, and the text, time, secret and media key of a message that comes with its own edit are lost. No cell's outcome changes.                                                                             |
| 🔧¹⁸ signed-out login page  | `initialize` and `requestPairingCode` on **wwjs**, for a session not linked yet: without it WhatsApp Web's `/login/` page hands out neither a QR nor a pairing code. A linked session stays on the app page and runs the upstream calls. Row-marked.                                                                                                                                                                                                                                                                                                                  |
| 🔧¹⁹ deleted chat           | `deleteChat` and `getChats` on **wwjs**: without it a chat deleted on the phone or through the API comes back as an empty chat that `getChats` lists, and `chat.update` cannot report the deletion of a muted or archived chat. Not row-marked; recorded here.                                                                                                                                                                                                                                                                                                        |
| 🔧²¹ dated sync actions     | `getChats` on **baileys**, and `chat.update`: without it a chat deleted on the phone while the session was unlinked stays listed after the link, a deletion is dated on arrival (a message sent after it but delivered in the same reconnect counts as deleted, and a deletion a snapshot replays hides its chat until the next message), and a collection synced after the link's own sync reports the mute and archive the account already had as changes. Not row-marked; recorded here.                                                                           |
| 🔧²² own catalog            | `getCatalog`, `getProducts`, `getProduct` and `sendProduct` on **baileys**: without it every one of them answers `403`. Not row-marked; recorded here.                                                                                                                                                                                                                                                                                                                                                                                                                |
| 🔧²³ receipts               | No row. Every **baileys** `message.receipt`, and the `delivered` and `read` of an own message to a group or a broadcast list: without it the receipts WhatsApp sends together are lost. And who may have a message of the account again: without it anybody who knows the id of a group message or a status, and no viewer of a status in a form they can read. No cell's outcome changes.                                                                                                                                                                            |
| 🔧²⁴ channel post changes   | `editMessage` on **baileys**, for a channel post the account made on another of its devices, and `message.edited` and `message.revoked` of any channel post: without it that edit is refused, and a post edited or deleted by anybody keeps its first text in the stored history and raises no event. Not row-marked; recorded here.                                                                                                                                                                                                                                  |
| 🔧²⁵ message order          | `getChatHistory` and `getChannelMessages` on **wwjs**: without it the messages of one second are listed in reverse when the chat or the channel holds more than were asked for. Not row-marked; recorded here.                                                                                                                                                                                                                                                                                                                                                        |
| 🔧²⁶ AI agent mark          | No row. `isAiGenerated` of every live **baileys** message: without it only the messages of a history sync carry it. No cell's outcome changes.                                                                                                                                                                                                                                                                                                                                                                                                                        |

Rows that are ✅ on **both** engines where a side is patch-dependent: `initialize` (🔧⁴ and 🔧¹⁸ wwjs),
`requestPairingCode` (🔧¹⁸ wwjs),
`sendTextMessage` (🔧³ wwjs), `postTextStatus` / `postImageStatus` / `postVideoStatus` /
`postVoiceStatus` (🔧² wwjs), `logout` /
`destroy` (🔧¹³ wwjs), `deleteChat` / `getChats` (🔧¹⁹ wwjs, and 🔧²¹ baileys for `getChats`),
`editMessage` / `deleteMessage` (🔧²⁴ baileys), and every media send built from the media model
(🔧¹⁰ wwjs). The last four carry no mark in the rows themselves and are recorded in the table above instead: 🔧¹⁰
because it covers a whole class of rows rather than one, 🔧¹³ simply because its row was never marked, 🔧¹⁹
and 🔧²¹ because the rows' outcome on a chat that was never deleted does not depend on them, and 🔧²⁴ because
it concerns only a channel post the account made on another of its devices.
Everything else that is ✅-both carries no row-level patch dependency on either engine.

### 29.3.3 Why no patch surfaces `transferChannelOwnership`'s swallowed reason

`Client.transferChannelOwnership` swallows WhatsApp's own refusal reason —
`contact-not-found-in-newsletter-subscriber-list` — into a bare `false`, so the caller gets a 403
with no cause. A patch to surface it looks obviously worthwhile, and it is not. The counts that
rule it out are below, because the case is attractive enough to be proposed again.

Parsing every `async` method in `Client.js` for a catch that returns `false` finds **five**, all in
the channel cluster. Four of them — `acceptChannelAdminInvite`, `revokeChannelAdminInvite`,
`demoteChannelAdmin`, `deleteChannel` — catch **only** `ServerStatusCodeError` and rethrow everything
else, which is the behaviour we would want and the same shape as `deleteProfilePicture`. The
indiscriminate `catch (ignoredError) { return false; }` appears **once**, in
`transferChannelOwnership` (`Client.js`).

So it is not a house style, and the one method carrying it is the one OpenWA answers 501 for and
never invokes (29.6.2). The patch would repair a path our code does not take. It is also not an
upstream oversight but a deliberate design choice — a boolean return means discarding the cause — so
there is no upstream fix that would ever retire it.

One real defect did fall out of that count and is **not** patch-shaped: `deleteChannel`'s page body
opens `if (!channel) return false;` before its try, so its `false` conflates _channel not found_ with
_WhatsApp refused_, and the adapter answers 403 for both. That distinction is ours to make in our own
adapter and involves no library change.

## 29.4 Full capability matrix: the OpenWA contract view (122 methods)

Legend recap: **✅** supported · **✅🔧ⁿ** supported via OpenWA patch `🔧ⁿ` (29.3) ·
**❌ gap** adapter-gap · **❌ lib** library-limitation. The **OpenWA REST** column reads from the caller's side: ✅ works whatever engine the
session runs; ⚠️ depends on the session engine; ❌ 501 on both.

### 29.4.1 Session & connection

| Method               | Baileys adapter | wwjs adapter  | OpenWA REST |
| -------------------- | --------------- | ------------- | ----------- |
| `initialize`         | ✅              | ✅🔧⁴🔧¹⁸     | ✅          |
| `disconnect`         | ✅              | ✅            | ✅          |
| `logout`             | ✅              | ✅            | ✅          |
| `destroy`            | ✅              | ✅            | ✅          |
| `forceDestroy`       | ✅              | ✅            | ✅          |
| `getQRCode`          | ✅              | ✅            | ✅          |
| `requestPairingCode` | ✅              | ✅🔧¹⁸        | ✅          |
| `getStatus`          | ✅              | ✅            | ✅          |
| `probeLiveness`      | ✅ local        | ✅ round trip | ⚙️ internal |

`probeLiveness` is the one optional member of `IWhatsAppEngine`, and the two adapters answer it to
different depths — which is what the optional marker exists to allow. wwjs races a real
`Client.getState()` round trip against a 10s timeout, because a wedged page keeps reporting
CONNECTED. Baileys returns a local check (`status === READY && sock != null`), because its keepalive
already emits a close event within ~35s. So a wedged wwjs page is caught here; a wedged Baileys
socket is caught by the transport instead. No REST route: the session watchdog polls it. A wwjs
reload whose re-inject loads the helpers but then fails to attach the event listeners emits no
`ready`. The ready-sync patch (🔧⁴) resets its `eventsAttached` marker whenever a page without the
helpers starts attaching, so the probe does not take the helpers alone as a recovered reload: the
session stays `READY`, sends still working, until the 3-minute recovery bound after the reload has
passed, and the watchdog then restarts it after two failed probes in a row. An install whose patch is
missing or still the earlier version cannot tell that page from a healthy one, and inbound messages
can stop reaching the gateway until the session is restarted.

### 29.4.2 Sending messages

| Method                   | Baileys adapter | wwjs adapter | OpenWA REST                                            |
| ------------------------ | --------------- | ------------ | ------------------------------------------------------ |
| `sendTextMessage`        | ✅              | ✅🔧³        | ✅                                                     |
| `sendImageMessage`       | ✅              | ✅           | ✅                                                     |
| `sendVideoMessage`       | ✅              | ✅           | ✅                                                     |
| `sendAudioMessage`       | ✅              | ✅           | ✅                                                     |
| `sendDocumentMessage`    | ✅              | ✅           | ✅                                                     |
| `sendStickerMessage`     | ✅              | ✅           | ✅                                                     |
| `sendAlbumMessage`       | ✅              | ❌ lib       | ⚠️ baileys only                                        |
| `sendInteractiveMessage` | ✅ experimental | ❌ lib       | ⚠️ Baileys only, individual chats; UI rendering varies |
| `sendContactMessage`     | ✅              | ✅           | ✅                                                     |
| `sendLocationMessage`    | ✅              | ✅           | ✅                                                     |
| `sendPollMessage`        | ✅              | ✅           | ✅                                                     |
| `sendProduct`            | ✅              | ❌ lib       | ⚠️ baileys only                                        |
| `sendCatalog`            | ❌ lib          | ❌ lib       | ❌ not exposed                                         |
| `replyToMessage`         | ✅              | ✅           | ✅                                                     |
| `forwardMessage`         | ✅              | ✅           | ✅                                                     |
| `sendChatState`          | ✅              | ✅           | ✅                                                     |
| `sendSeen`               | ✅              | ✅           | ✅                                                     |

### 29.4.3 Message management

| Method                | Baileys adapter | wwjs adapter | OpenWA REST     |
| --------------------- | --------------- | ------------ | --------------- |
| `editMessage`         | ✅              | ✅           | ✅              |
| `deleteMessage`       | ✅              | ✅           | ✅              |
| `reactToMessage`      | ✅              | ✅           | ✅              |
| `starMessage`         | ✅              | ✅           | ✅              |
| `pinMessage`          | ✅              | ✅           | ✅              |
| `unpinMessage`        | ✅              | ✅           | ✅              |
| `getMessageReactions` | ❌ lib          | ✅           | ⚠️ wwjs only    |
| `getMessageReceipts`  | ❌ lib          | ✅           | ⚠️ wwjs only    |
| `findMessageMedia`    | ✅              | ✅           | ✅              |
| `votePoll`            | ✅              | ✅           | ✅              |
| `clickButton`         | ✅              | ❌ lib       | ⚠️ Baileys only |

### 29.4.4 Chats

| Method              | Baileys adapter | wwjs adapter | OpenWA REST  |
| ------------------- | --------------- | ------------ | ------------ |
| `getChats`          | ✅              | ✅           | ✅           |
| `getChatHistory`    | ❌ lib          | ✅           | ⚠️ wwjs only |
| `archiveChat`       | ✅              | ✅           | ✅           |
| `clearChatMessages` | ✅              | ✅           | ✅           |
| `deleteChat`        | ✅              | ✅           | ✅           |
| `markUnread`        | ✅              | ✅           | ✅           |
| `muteChat`          | ✅              | ✅           | ✅           |
| `pinChat`           | ✅              | ✅           | ✅           |

`getChats` fills `ChatSummary.phone`, the number a privacy-id chat maps to, on Baileys only. whatsapp-web.js lists none, and neither does its `getChatsByLabel`. Both whatsapp-web.js reads list a chat the page gives no title under its own id as `name`, which for a chat held under a privacy id is `<digits>@lid`, where Baileys lists `""`; a `name` equal to the id is no name.

`ChatSummary.lastMessageFromMe` is filled on both engines. whatsapp-web.js leaves it out when it cannot read the direction of the previewed message. Baileys gives it the direction the message history gives the same message: a message whose key names no direction is a received one. On Baileys a reaction or a poll vote is not recorded as a message of the chat, so neither changes it.

### 29.4.5 Contacts

| Method                | Baileys adapter | wwjs adapter | OpenWA REST |
| --------------------- | --------------- | ------------ | ----------- |
| `getContacts`         | ✅              | ✅           | ✅          |
| `getContactById`      | ✅              | ✅           | ✅          |
| `upsertContact`       | ✅              | ✅           | ✅          |
| `deleteContact`       | ✅              | ✅           | ✅          |
| `blockContact`        | ✅              | ✅           | ✅          |
| `unblockContact`      | ✅              | ✅           | ✅          |
| `getBlockedContacts`  | ✅              | ✅           | ✅          |
| `checkNumberExists`   | ✅              | ✅           | ⚙️ internal |
| `getNumberId`         | ✅              | ✅           | ✅          |
| `getPhoneNumber`      | ✅              | ✅           | ⚙️ internal |
| `getPushName`         | ✅              | ✅           | ⚙️ internal |
| `resolveContactPhone` | ✅              | ✅           | ✅          |
| `getContactLid`       | ✅              | ✅           | ✅          |
| `getProfilePicture`   | ✅              | ✅           | ✅          |

### 29.4.6 Groups

| Method                           | Baileys adapter | wwjs adapter | OpenWA REST     |
| -------------------------------- | --------------- | ------------ | --------------- |
| `createGroup`                    | ✅              | ✅           | ✅              |
| `getGroups`                      | ✅              | ✅           | ✅              |
| `getGroupInfo`                   | ✅              | ✅           | ✅              |
| `addParticipants`                | ✅              | ✅           | ✅              |
| `removeParticipants`             | ✅              | ✅           | ✅              |
| `promoteParticipants`            | ✅              | ✅           | ✅              |
| `demoteParticipants`             | ✅              | ✅           | ✅              |
| `approveGroupMembershipRequests` | ✅              | ✅           | ✅              |
| `rejectGroupMembershipRequests`  | ✅              | ✅           | ✅              |
| `getGroupMembershipRequests`     | ✅              | ✅           | ✅              |
| `leaveGroup`                     | ✅              | ✅           | ✅              |
| `getGroupInviteCode`             | ✅              | ✅           | ✅              |
| `joinGroupViaInviteCode`         | ✅              | ✅           | ✅              |
| `revokeGroupInviteCode`          | ✅              | ✅           | ✅              |
| `getGroupJoinInfo`               | ✅              | ✅           | ✅              |
| `setGroupSubject`                | ✅              | ✅           | ✅              |
| `setGroupDescription`            | ✅              | ✅           | ✅              |
| `setGroupPicture`                | ✅              | ✅           | ✅              |
| `deleteGroupPicture`             | ✅              | ✅           | ✅              |
| `setGroupMessagesAdminsOnly`     | ✅              | ✅           | ✅              |
| `setGroupInfoAdminsOnly`         | ✅              | ✅           | ✅              |
| `setGroupMemberAddMode`          | ✅              | ✅           | ✅              |
| `setGroupEphemeral`              | ✅              | ❌ lib       | ⚠️ baileys only |
| `setGroupMemberLabel`            | ✅              | ❌ lib       | ⚠️ baileys only |

### 29.4.7 Channels

| Method                     | Baileys adapter | wwjs adapter | OpenWA REST     |
| -------------------------- | --------------- | ------------ | --------------- |
| `createChannel`            | ✅              | ✅           | ✅              |
| `deleteChannel`            | ✅              | ✅           | ✅              |
| `muteChannel`              | ✅              | ✅           | ✅              |
| `demoteChannelAdmin`       | ✅              | ❌ lib       | ⚠️ baileys only |
| `transferChannelOwnership` | ✅              | ❌ lib       | ⚠️ baileys only |
| `getChannelById`           | ✅              | ✅           | ✅              |
| `getChannelMessages`       | ❌ gap          | ✅           | ⚠️ wwjs only    |
| `getSubscribedChannels`    | ❌ lib          | ✅           | ⚠️ wwjs only    |
| `subscribeToChannel`       | ✅              | ❌ gap       | ⚠️ baileys only |
| `unsubscribeFromChannel`   | ✅              | ✅           | ✅              |

### 29.4.8 Status / stories

| Method               | Baileys adapter | wwjs adapter | OpenWA REST  |
| -------------------- | --------------- | ------------ | ------------ |
| `postTextStatus`     | ✅              | ✅🔧²        | ✅           |
| `postImageStatus`    | ✅              | ✅🔧²        | ✅           |
| `postVideoStatus`    | ✅              | ✅🔧²        | ✅           |
| `postVoiceStatus`    | ✅              | ✅🔧²        | ✅           |
| `deleteStatus`       | ✅              | ✅           | ✅           |
| `getContactStatus`   | ❌ lib          | ✅           | ✅ (store) ‡ |
| `getContactStatuses` | ❌ lib          | ✅           | ✅ (store) ‡ |

‡ Status **reads** are served from `StatusStoreService` (fed by inbound status ingestion on both
engines), not by calling the engine — so the REST API is engine-neutral here even though the
Baileys adapter cell is, correctly, `❌ lib`. Calling the Baileys engine method directly still
answers 501.

### 29.4.9 Labels (WA Business)

| Method                | Baileys adapter | wwjs adapter | OpenWA REST     |
| --------------------- | --------------- | ------------ | --------------- |
| `getLabels`           | ❌ lib          | ✅           | ⚠️ wwjs only    |
| `getLabelById`        | ❌ lib          | ✅           | ⚠️ wwjs only    |
| `getChatLabels`       | ❌ lib          | ✅           | ⚠️ wwjs only    |
| `getChatsByLabel`     | ❌ lib          | ✅           | ⚠️ wwjs only    |
| `addLabelToChat`      | ✅              | ✅           | ✅              |
| `removeLabelFromChat` | ✅              | ✅           | ✅              |
| `upsertLabel`         | ✅              | ❌ lib       | ⚠️ baileys only |
| `deleteLabel`         | ✅              | ❌ lib       | ⚠️ baileys only |

### 29.4.10 Catalog & products (WA Business)

| Method          | Baileys adapter | wwjs adapter | OpenWA REST     |
| --------------- | --------------- | ------------ | --------------- |
| `getCatalog`    | ✅              | ❌ lib       | ⚠️ baileys only |
| `getProducts`   | ✅              | ❌ lib       | ⚠️ baileys only |
| `getProduct`    | ✅              | ❌ lib       | ⚠️ baileys only |
| `deleteProduct` | ✅              | ❌ lib       | ⚠️ baileys only |
| `updateProduct` | ✅              | ❌ lib       | ⚠️ baileys only |
| `createProduct` | ✅              | ❌ lib       | ⚠️ baileys only |

### 29.4.11 Own profile & presence

| Method                 | Baileys adapter | wwjs adapter | OpenWA REST |
| ---------------------- | --------------- | ------------ | ----------- |
| `setProfileName`       | ✅              | ✅           | ✅          |
| `setProfilePicture`    | ✅              | ✅           | ✅          |
| `deleteProfilePicture` | ✅              | ✅           | ✅          |
| `setProfileStatus`     | ✅              | ✅           | ✅          |
| `setOnlinePresence`    | ✅              | ✅           | ✅          |

### 29.4.12 Presence & calls

| Method                | Baileys adapter | wwjs adapter | OpenWA REST     |
| --------------------- | --------------- | ------------ | --------------- |
| `subscribeToPresence` | ✅              | ❌ lib       | ⚠️ baileys only |
| `rejectCall`          | ✅              | ❌ lib       | ⚠️ baileys only |
| `createCallLink`      | ✅              | ✅           | ✅              |

**Totals:** 122 methods → 244 adapter cells: **212 ✅, 32 ❌** (2 adapter-gaps, 30
library-limitations, 0 uncertain) across 31 methods. From the REST caller's side: **93** methods
work on any engine (91 fully supported + 2 store-backed status reads), **19** are Baileys-only,
**9** are wwjs-only (the 2 store-backed rows excluded); `sendCatalog`, unavailable on both engines,
is not exposed. Four of the 93 (`probeLiveness`, `getPhoneNumber`, `getPushName`, `checkNumberExists`) are ⚙️
internal and have no route.

## 29.5 Full engine method inventory — every library method, mapped to OpenWA

This is the backlog view: **all 185 Baileys socket methods and all 81 whatsapp-web.js Client
methods**, each marked with where OpenWA uses it. The symbol list itself is gated:
`check-upstream-surface.mjs` extracts the installed libraries' public surface and fails on any
drift from `scripts/upstream-surface.snapshot.json`, so a library bump forces a review of this
section. The exposure mapping is hand-maintained against the adapter sources
(`src/engine/adapters/*.ts`), and partly gated: `engine-inventory-parity.spec.ts` fails when a
✅/⚙️ symbol exists only in a comment, when a ✅ cell names a method the matrix calls unavailable,
or when a 29.5.4 ✅ has no listener behind it. It does **not** check that a ✅ row lists every
interface method the symbol serves — see 29.2 for what stays reader-verified.

Exposure column values:

- **✅ `<InterfaceMethod>`** — the adapter wires this library symbol inside these
  `IWhatsAppEngine` methods.
- **⚙️ internal wiring** — referenced in `src/` but not inside any interface-method body (event
  wiring, health probes, helpers).
- **🔩 plumbing** — E2EE/socket/media-transport internals that are adapter machinery, not user
  capabilities; correctly never exposed.
- **❌ not exposed** — a real library capability with no OpenWA path. **This is the implementation
  backlog.**
- **❌ not exposed (run in-page)** is not backlog: the library method is not called, and the capability is exposed
  through an adapter page function that sends the same request in the page, so that the status WhatsApp gave decides
  the answer. 29.8 counts these rows apart from the real capabilities that are missing.

### 29.5.1 Baileys — 185 socket methods

**Messaging & media** (23)

| Library method                 | OpenWA exposure                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `downloadContentFromMessage`   | 🔩 plumbing                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `downloadMediaMessage`         | 🔩 plumbing                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `getMediaHost`                 | 🔩 plumbing                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `getMediaUrl`                  | 🔩 plumbing                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `readMessages`                 | ✅ `sendSeen`                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `refreshMediaConn`             | 🔩 plumbing                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `relayMessage`                 | ⚙️ internal transport (the member label message of `setGroupMemberLabel`)                                                                                                                                                                                                                                                                                                                                                                                                  |
| `requestPlaceholderResend`     | 🔩 plumbing                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `sendMessage`                  | ✅ `sendTextMessage`, `sendImageMessage`, `sendVideoMessage`, `sendAudioMessage`, `sendDocumentMessage`, `sendStickerMessage`, `sendAlbumMessage`, `sendLocationMessage`, `sendContactMessage`, `sendPollMessage`, `sendProduct`, `replyToMessage`, `clickButton`, `forwardMessage`, `reactToMessage`, `editMessage`, `deleteMessage`, `pinMessage`, `unpinMessage`, `votePoll`, `postTextStatus`, `postImageStatus`, `postVideoStatus`, `postVoiceStatus`, `deleteStatus` |
| `sendMessageAck`               | 🔩 plumbing                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `sendNode`                     | 🔩 plumbing                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `sendPeerDataOperationMessage` | 🔩 plumbing                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `sendPresenceUpdate`           | ✅ `sendChatState`, `setOnlinePresence`                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `sendRawMessage`               | 🔩 plumbing                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `sendReceipt`                  | 🔩 plumbing                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `sendReceipts`                 | 🔩 plumbing                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `sendRetryRequest`             | 🔩 plumbing                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `sendUnifiedSession`           | 🔩 plumbing                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `sendWAMBuffer`                | 🔩 plumbing                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `unscheduleMessage`            | ❌ **not exposed**                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `updateMediaMessage`           | ⚙️ internal wiring                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `upsertMessage`                | 🔩 plumbing                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `waitForMessage`               | ⚙️ internal transport (WhatsApp's answer to an edit, reaction, pin, vote, delete, status deletion or member label)                                                                                                                                                                                                                                                                                                                                                         |

**Groups** (25)

| Library method                   | OpenWA exposure                                                                                                                                          |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `groupAcceptInvite`              | ✅ `joinGroupViaInviteCode`                                                                                                                              |
| `groupAcceptInviteV4`            | ❌ **not exposed**                                                                                                                                       |
| `groupAllowAdminReports`         | ❌ **not exposed**: lets members report messages to the admins of the group                                                                              |
| `groupCreate`                    | ❌ **not exposed**: it drops the `error` WhatsApp marks a person it did not add with, so `createGroup` sends the same request itself, on the `query` row |
| `groupFetchAdminReports`         | ❌ **not exposed**                                                                                                                                       |
| `groupFetchAllParticipating`     | ✅ `getGroups`                                                                                                                                           |
| `groupGetInviteInfo`             | ✅ `getGroupJoinInfo`                                                                                                                                    |
| `groupInviteCode`                | ✅ `getGroupInviteCode`                                                                                                                                  |
| `groupJoinApprovalMode`          | ❌ **not exposed**                                                                                                                                       |
| `groupLeave`                     | ❌ **not exposed**: it drops the code WhatsApp answers for the group, so `leaveGroup` sends the same request itself, on the `query` row                  |
| `groupMemberAddMode`             | ✅ `setGroupMemberAddMode`                                                                                                                               |
| `groupMemberShareHistoryMode`    | ❌ **not exposed**                                                                                                                                       |
| `groupMetadata`                  | ✅ `getGroupInfo`                                                                                                                                        |
| `groupParticipantsUpdate`        | ✅ `addParticipants`, `removeParticipants`, `promoteParticipants`, `demoteParticipants`                                                                  |
| `groupReportMessageToAdmins`     | ❌ **not exposed**                                                                                                                                       |
| `groupRequestParticipantsList`   | ✅ `getGroupMembershipRequests`                                                                                                                          |
| `groupRequestParticipantsUpdate` | ✅ `approveGroupMembershipRequests`, `rejectGroupMembershipRequests`                                                                                     |
| `groupRevokeInvite`              | ✅ `revokeGroupInviteCode`                                                                                                                               |
| `groupRevokeInviteV4`            | ❌ **not exposed**                                                                                                                                       |
| `groupSettingUpdate`             | ✅ `setGroupMessagesAdminsOnly`, `setGroupInfoAdminsOnly`                                                                                                |
| `groupToggleEphemeral`           | ✅ `setGroupEphemeral`                                                                                                                                   |
| `groupUpdateDescription`         | ✅ `setGroupDescription`                                                                                                                                 |
| `groupUpdateSubject`             | ✅ `setGroupSubject`                                                                                                                                     |
| `importGroupHistoryBundle`       | ❌ **not exposed**                                                                                                                                       |
| `sendGroupHistory`               | ❌ **not exposed**                                                                                                                                       |

**Communities** (23) — the largest single gap: an entire WhatsApp feature area (groups-of-groups)
with zero OpenWA surface. Baileys-only; whatsapp-web.js has no community API at all.

| Library method                       | OpenWA exposure    |
| ------------------------------------ | ------------------ |
| `communityAcceptInvite`              | ❌ **not exposed** |
| `communityAcceptInviteV4`            | ❌ **not exposed** |
| `communityCreate`                    | ❌ **not exposed** |
| `communityCreateGroup`               | ❌ **not exposed** |
| `communityFetchAllParticipating`     | ❌ **not exposed** |
| `communityFetchLinkedGroups`         | ❌ **not exposed** |
| `communityGetInviteInfo`             | ❌ **not exposed** |
| `communityInviteCode`                | ❌ **not exposed** |
| `communityJoinApprovalMode`          | ❌ **not exposed** |
| `communityLeave`                     | ❌ **not exposed** |
| `communityLinkGroup`                 | ❌ **not exposed** |
| `communityMemberAddMode`             | ❌ **not exposed** |
| `communityMetadata`                  | ❌ **not exposed** |
| `communityParticipantsUpdate`        | ❌ **not exposed** |
| `communityRequestParticipantsList`   | ❌ **not exposed** |
| `communityRequestParticipantsUpdate` | ❌ **not exposed** |
| `communityRevokeInvite`              | ❌ **not exposed** |
| `communityRevokeInviteV4`            | ❌ **not exposed** |
| `communitySettingUpdate`             | ❌ **not exposed** |
| `communityToggleEphemeral`           | ❌ **not exposed** |
| `communityUnlinkGroup`               | ❌ **not exposed** |
| `communityUpdateDescription`         | ❌ **not exposed** |
| `communityUpdateSubject`             | ❌ **not exposed** |

**Newsletters (channels)** (19)

| Library method                | OpenWA exposure                              |
| ----------------------------- | -------------------------------------------- |
| `newsletterAdminCount`        | ❌ **not exposed**                           |
| `newsletterChangeOwner`       | ✅ `transferChannelOwnership`                |
| `newsletterCreate`            | ✅ `createChannel`                           |
| `newsletterDelete`            | ✅ `deleteChannel`                           |
| `newsletterDemote`            | ✅ `demoteChannelAdmin`                      |
| `newsletterFetchMessages`     | ❌ **not exposed** — adapter-gap #1 (29.6.1) |
| `newsletterFollow`            | ✅ `subscribeToChannel`                      |
| `newsletterMetadata`          | ✅ `getChannelById`, `subscribeToChannel`    |
| `newsletterMute`              | ✅ `muteChannel`                             |
| `newsletterReactMessage`      | ❌ **not exposed**                           |
| `newsletterRemovePicture`     | ❌ **not exposed**                           |
| `newsletterSubscribers`       | ❌ **not exposed**                           |
| `newsletterUnfollow`          | ✅ `unsubscribeFromChannel`                  |
| `newsletterUnmute`            | ✅ `muteChannel`                             |
| `newsletterUpdate`            | ❌ **not exposed**                           |
| `newsletterUpdateDescription` | ❌ **not exposed**                           |
| `newsletterUpdateName`        | ❌ **not exposed**                           |
| `newsletterUpdatePicture`     | ❌ **not exposed**                           |
| `subscribeNewsletterUpdates`  | ❌ **not exposed**                           |

**Business & catalog** (17)

| Library method          | OpenWA exposure                                                                                    |
| ----------------------- | -------------------------------------------------------------------------------------------------- |
| `addOrEditQuickReply`   | ❌ **not exposed**                                                                                 |
| `assignChat`            | ❌ **not exposed**                                                                                 |
| `fetchMessageHistory`   | ❌ **not exposed**                                                                                 |
| `getAgents`             | ❌ **not exposed**                                                                                 |
| `getAssignedChats`      | ❌ **not exposed**                                                                                 |
| `getBotListV2`          | ❌ **not exposed**                                                                                 |
| `getBusinessProfile`    | ❌ **not exposed**                                                                                 |
| `getChatAssignment`     | ❌ **not exposed**                                                                                 |
| `getCatalog`            | ✅ `getProducts`, `getProduct` — the paged product walk, not the interface method of the same name |
| `getCollections`        | ✅ `getCatalog`                                                                                    |
| `getOrderDetails`       | ❌ **not exposed**                                                                                 |
| `productCreate`         | ✅ `createProduct`                                                                                 |
| `productDelete`         | ✅ `deleteProduct`                                                                                 |
| `productUpdate`         | ✅ `updateProduct`                                                                                 |
| `removeQuickReply`      | ❌ **not exposed**                                                                                 |
| `unassignChat`          | ❌ **not exposed**                                                                                 |
| `updateBussinesProfile` | ❌ **not exposed**                                                                                 |

**Labels** (6)

| Library method       | OpenWA exposure                                                                                                                                                           |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `addChatLabel`       | ✅ `addLabelToChat`                                                                                                                                                       |
| `addLabel`           | ✅ `upsertLabel`, `deleteLabel`                                                                                                                                           |
| `addMessageLabel`    | ❌ **not exposed**                                                                                                                                                        |
| `removeChatLabel`    | ✅ `removeLabelFromChat`                                                                                                                                                  |
| `removeMessageLabel` | ❌ **not exposed**                                                                                                                                                        |
| `updateMemberLabel`  | ❌ **not exposed**: it resolves once the message is written, so `setGroupMemberLabel` relays the same message itself, on the `relayMessage` row, and waits for the answer |

**Privacy & account settings** (13)

| Library method                     | OpenWA exposure                                                                                                                                                                                      |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fetchPrivacySettings`             | ❌ **not exposed** — never called by the adapter; the library reaches it internally from `readMessages` (`sendSeen`), and its raw TypeError on an unanswered query is what forces the deadline bound |
| `issuePrivacyTokens`               | ❌ **not exposed**                                                                                                                                                                                   |
| `updateBlockStatus`                | ✅ `blockContact`, `unblockContact`                                                                                                                                                                  |
| `updateCallPrivacy`                | ❌ **not exposed**                                                                                                                                                                                   |
| `updateDefaultDisappearingMode`    | ❌ **not exposed**                                                                                                                                                                                   |
| `updateDisableLinkPreviewsPrivacy` | ❌ **not exposed**                                                                                                                                                                                   |
| `updateGroupsAddPrivacy`           | ❌ **not exposed**                                                                                                                                                                                   |
| `updateLastSeenPrivacy`            | ❌ **not exposed**                                                                                                                                                                                   |
| `updateMessagesPrivacy`            | ❌ **not exposed**                                                                                                                                                                                   |
| `updateOnlinePrivacy`              | ❌ **not exposed**                                                                                                                                                                                   |
| `updateProfilePicturePrivacy`      | ❌ **not exposed**                                                                                                                                                                                   |
| `updateReadReceiptsPrivacy`        | ❌ **not exposed**                                                                                                                                                                                   |
| `updateStatusPrivacy`              | ❌ **not exposed**                                                                                                                                                                                   |

**Queries** (8)

| Library method                 | OpenWA exposure                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `executeUSyncQuery`            | ✅ `getContactLid`, and the check that a phone number and a LID are one person, which runs when a chat id and the stored key or chat it is checked against are those two forms and the persisted mapping does not pair them yet: `getContactById`, `sendSeen`, `markUnread`, `archiveChat`, `clearChatMessages`, `deleteChat`, `muteChat`, `pinChat`, `addLabelToChat`, `removeLabelFromChat`, `replyToMessage`, `clickButton`, `forwardMessage`, `reactToMessage`, `deleteMessage`, `editMessage`, `starMessage`, `pinMessage`, `unpinMessage`, `votePoll`; a phone id that is no number with its country code is not asked about. The same check runs after a send of any kind addressed to a phone number went out to the contact's LID |
| `fetchAccountReachoutTimelock` | ⚙️ internal wiring                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `fetchBlocklist`               | ✅ `getBlockedContacts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `fetchDisappearingDuration`    | ❌ **not exposed**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `fetchNewChatMessageCap`       | ❌ **not exposed**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `fetchStatus`                  | ❌ **not exposed**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `getUSyncDevices`              | ❌ **not exposed**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `onWhatsApp`                   | ✅ `getNumberId`, `checkNumberExists`, and the lookup a send to a phone number without a known LID makes first (`sendTextMessage` and the other sends)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

**Usernames** (10)

| Library method              | OpenWA exposure    |
| --------------------------- | ------------------ |
| `applySyncedOwnUsername`    | 🔩 plumbing        |
| `checkUsernameAvailability` | ❌ **not exposed** |
| `fetchUsernames`            | ❌ **not exposed** |
| `getUsername`               | ❌ **not exposed** |
| `learnUsernames`            | 🔩 plumbing        |
| `removeUsername`            | ❌ **not exposed** |
| `removeUsernameKey`         | ❌ **not exposed** |
| `resolveUsername`           | ❌ **not exposed** |
| `setUsername`               | ❌ **not exposed** |
| `setUsernameKey`            | ❌ **not exposed** |

**Profile, contacts & presence** (12)

| Library method           | OpenWA exposure                                                                                        |
| ------------------------ | ------------------------------------------------------------------------------------------------------ |
| `addOrEditContact`       | ✅ `upsertContact`                                                                                     |
| `createCallLink`         | ✅ `createCallLink`                                                                                    |
| `presenceSubscribe`      | ✅ `subscribeToPresence`                                                                               |
| `removeContact`          | ✅ `deleteContact`                                                                                     |
| `removeCoverPhoto`       | ❌ **not exposed**                                                                                     |
| `removeProfilePicture`   | ✅ `deleteGroupPicture`, `deleteProfilePicture`                                                        |
| `star`                   | ❌ **not exposed** — `starMessage` is implemented with `chatModify({ star })`, on the `chatModify` row |
| `updateCoverPhoto`       | ❌ **not exposed**                                                                                     |
| `updateProfileName`      | ✅ `setProfileName`                                                                                    |
| `updateProfilePicture`   | ✅ `setProfilePicture`, `setGroupPicture`                                                              |
| `updateProfileStatus`    | ✅ `setProfileStatus`                                                                                  |
| `updateServerTimeOffset` | 🔩 plumbing                                                                                            |

**Socket, session & plumbing** (29)

| Library method                    | OpenWA exposure                                                                                                                                                             |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `appPatch`                        | 🔩 plumbing                                                                                                                                                                 |
| `assertSessions`                  | 🔩 plumbing                                                                                                                                                                 |
| `chatModify`                      | ✅ `sendSeen` (`markRead: true`), `markUnread`, `clearChatMessages`, `archiveChat`, `muteChat`, `pinChat`, `deleteChat`, `deleteMessage`, `starMessage`                     |
| `cleanDirtyBits`                  | 🔩 plumbing                                                                                                                                                                 |
| `connect`                         | 🔩 plumbing                                                                                                                                                                 |
| `createParticipantNodes`          | 🔩 plumbing                                                                                                                                                                 |
| `destroy`                         | 🔩 plumbing                                                                                                                                                                 |
| `digestKeyBundle`                 | 🔩 plumbing                                                                                                                                                                 |
| `disconnect`                      | 🔩 plumbing                                                                                                                                                                 |
| `end`                             | ⚙️ internal wiring (socket teardown)                                                                                                                                        |
| `forgetGroupSenderKey`            | 🔩 plumbing                                                                                                                                                                 |
| `generateMessageTag`              | 🔩 plumbing                                                                                                                                                                 |
| `getStatus`                       | 🔩 plumbing                                                                                                                                                                 |
| `logout`                          | ❌ **not exposed** — deliberately bypassed: it resolves on a socket write flush, not an IQ ack, so the unlink uses a raw `remove-companion-device` IQ via `query()` instead |
| `onUnexpectedError`               | 🔩 plumbing                                                                                                                                                                 |
| `profilePictureUrl`               | ✅ `getProfilePicture`                                                                                                                                                      |
| `query`                           | ⚙️ internal transport (deadline-bounded iq queries inside read methods, and the requests of `createGroup` and `leaveGroup`)                                                 |
| `registerConnectionEndHandler`    | ⚙️ internal wiring                                                                                                                                                          |
| `registerSocketEndHandler`        | 🔩 plumbing                                                                                                                                                                 |
| `rejectCall`                      | ✅ `rejectCall`                                                                                                                                                             |
| `requestPairingCode`              | ✅ `requestPairingCode`                                                                                                                                                     |
| `resetGroupSenderKeyMemory`       | 🔩 plumbing                                                                                                                                                                 |
| `resyncAppState`                  | ⚙️ internal wiring                                                                                                                                                          |
| `rotateSignedPreKey`              | 🔩 plumbing                                                                                                                                                                 |
| `setCallStanzaHandler`            | 🔩 plumbing                                                                                                                                                                 |
| `uploadPreKeys`                   | 🔩 plumbing                                                                                                                                                                 |
| `uploadPreKeysToServerIfRequired` | 🔩 plumbing                                                                                                                                                                 |
| `waitForConnectionUpdate`         | 🔩 plumbing                                                                                                                                                                 |
| `waitForSocketOpen`               | 🔩 plumbing                                                                                                                                                                 |

### 29.5.2 whatsapp-web.js — 81 Client methods

**Session & connection** (16)

| Library method             | OpenWA exposure                                                                                   |
| -------------------------- | ------------------------------------------------------------------------------------------------- |
| `cancelPairingCode`        | ❌ **not exposed** — session/transport setting, not a WhatsApp capability                         |
| `constructor`              | — class plumbing (not a capability)                                                               |
| `destroy`                  | ✅ `initialize`, `destroy`, `forceDestroy`, `disconnect`, `logout`                                |
| `getState`                 | ⚙️ internal wiring                                                                                |
| `getWWebVersion`           | ❌ **not exposed** — read off the page at ready in `wwebjs-running-build.ts`; send errors name it |
| `initialize`               | ✅ `initialize`                                                                                   |
| `logout`                   | ✅ `logout`                                                                                       |
| `on`                       | ⚙️ EventEmitter surface — the adapter's event wiring (29.5.4)                                     |
| `requestPairingCode`       | ✅ `requestPairingCode`                                                                           |
| `resetState`               | ❌ **not exposed** — session/transport setting, not a WhatsApp capability                         |
| `setAutoDownloadAudio`     | ❌ **not exposed** — session/transport setting, not a WhatsApp capability                         |
| `setAutoDownloadDocuments` | ❌ **not exposed** — session/transport setting, not a WhatsApp capability                         |
| `setAutoDownloadPhotos`    | ❌ **not exposed** — session/transport setting, not a WhatsApp capability                         |
| `setAutoDownloadVideos`    | ❌ **not exposed** — session/transport setting, not a WhatsApp capability                         |
| `setBackgroundSync`        | ❌ **not exposed** — session/transport setting, not a WhatsApp capability                         |
| `syncHistory`              | ❌ **not exposed** — session/transport setting, not a WhatsApp capability                         |

**Messages** (8)

| Library method                 | OpenWA exposure                                                                                                                                                                                                                                                          |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `getMessageById`               | ✅ `getMessageReceipts`, `findMessageMedia`                                                                                                                                                                                                                              |
| `getPinnedMessages`            | ❌ **not exposed**                                                                                                                                                                                                                                                       |
| `getPollVotes`                 | ❌ **not exposed**                                                                                                                                                                                                                                                       |
| `searchMessages`               | ❌ **not exposed**                                                                                                                                                                                                                                                       |
| `sendMessage`                  | ✅ `sendTextMessage`, `sendImageMessage`, `sendVideoMessage`, `sendAudioMessage`, `sendDocumentMessage`, `sendStickerMessage`, `sendLocationMessage`, `sendContactMessage`, `sendPollMessage`, `postTextStatus`, `postImageStatus`, `postVideoStatus`, `postVoiceStatus` |
| `sendReaction`                 | ❌ **not exposed**                                                                                                                                                                                                                                                       |
| `sendResponseToScheduledEvent` | ❌ **not exposed**                                                                                                                                                                                                                                                       |
| `sendSeen`                     | ❌ **not exposed** — the adapter reads the chat and calls `Chat.sendSeen()`, not the Client method                                                                                                                                                                       |

**Chats** (9)

| Library method   | OpenWA exposure                                                                                                                                                                                                                                                                                                  |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `archiveChat`    | ✅ `archiveChat`                                                                                                                                                                                                                                                                                                 |
| `getChatById`    | ✅ `muteChannel`, `sendSeen`, `clearChatMessages`, `markUnread`, `deleteChat`, `sendChatState`, `getGroupInfo`, `addParticipants`, `leaveGroup`, `setGroupSubject`, `setGroupDescription`, `getGroupInviteCode`, `revokeGroupInviteCode`, and every read or write that opens the chat of a message or its labels |
| `getChats`       | ⚙️ read via a direct page walk, not `Client.getChats`, for `getChats` and `getGroups`                                                                                                                                                                                                                            |
| `markChatUnread` | ❌ **not exposed**                                                                                                                                                                                                                                                                                               |
| `muteChat`       | ✅ `muteChat`                                                                                                                                                                                                                                                                                                    |
| `pinChat`        | ✅ `pinChat`                                                                                                                                                                                                                                                                                                     |
| `unarchiveChat`  | ✅ `archiveChat`                                                                                                                                                                                                                                                                                                 |
| `unmuteChat`     | ✅ `muteChat`                                                                                                                                                                                                                                                                                                    |
| `unpinChat`      | ✅ `pinChat`                                                                                                                                                                                                                                                                                                     |

**Groups** (7)

| Library method                   | OpenWA exposure                  |
| -------------------------------- | -------------------------------- |
| `acceptInvite`                   | ❌ **not exposed** (run in-page) |
| `approveGroupMembershipRequests` | ❌ **not exposed** (run in-page) |
| `createGroup`                    | ❌ **not exposed** (run in-page) |
| `getCommonGroups`                | ❌ **not exposed**               |
| `getGroupMembershipRequests`     | ✅ `getGroupMembershipRequests`  |
| `getInviteInfo`                  | ❌ **not exposed** (run in-page) |
| `rejectGroupMembershipRequests`  | ❌ **not exposed** (run in-page) |

**Channels** (12)

| Library method             | OpenWA exposure                                                                                      |
| -------------------------- | ---------------------------------------------------------------------------------------------------- |
| `acceptChannelAdminInvite` | ❌ **not exposed**                                                                                   |
| `createChannel`            | ❌ **not exposed** (run in-page)                                                                     |
| `deleteChannel`            | ❌ **not exposed** (run in-page)                                                                     |
| `demoteChannelAdmin`       | ❌ **not exposed** — page function gone, see 29.4                                                    |
| `getChannelByInviteCode`   | ❌ **not exposed** — the invite→channel bridge adapter-gap #2 needs (29.6.2)                         |
| `getChannels`              | ✅ `getSubscribedChannels`, `getChannelMessages`                                                     |
| `revokeChannelAdminInvite` | ❌ **not exposed**                                                                                   |
| `searchChannels`           | ❌ **not exposed**                                                                                   |
| `sendChannelAdminInvite`   | ❌ **not exposed**                                                                                   |
| `subscribeToChannel`       | ❌ **not exposed** — adapter-gap #2; the delegate throws pending a verified two-step wiring (29.6.2) |
| `transferChannelOwnership` | ❌ **not exposed** — page rejects locally, see 29.4                                                  |
| `unsubscribeFromChannel`   | ❌ **not exposed** (run in-page)                                                                     |

**Labels** (5)

| Library method      | OpenWA exposure                                                                                     |
| ------------------- | --------------------------------------------------------------------------------------------------- |
| `addOrRemoveLabels` | ❌ **not exposed** (run in-page)                                                                    |
| `getChatLabels`     | ❌ **not exposed** — the adapter reads the chat and calls `Chat.getLabels()`, not the Client method |
| `getChatsByLabelId` | ✅ `getChatsByLabel`                                                                                |
| `getLabelById`      | ❌ **not exposed**: it throws page-side for an unknown id, so the adapter picks from `getLabels`    |
| `getLabels`         | ✅ `getLabels`, `getLabelById`                                                                      |

**Status & broadcasts** (3)

| Library method        | OpenWA exposure         |
| --------------------- | ----------------------- |
| `getBroadcastById`    | ✅ `getContactStatus`   |
| `getBroadcasts`       | ✅ `getContactStatuses` |
| `revokeStatusMessage` | ✅ `deleteStatus`       |

**Contacts & numbers** (11)

| Library method                 | OpenWA exposure                                                                            |
| ------------------------------ | ------------------------------------------------------------------------------------------ |
| `deleteAddressbookContact`     | ✅ `deleteContact`                                                                         |
| `getBlockedContacts`           | ✅ `getBlockedContacts`                                                                    |
| `getContactById`               | ✅ `getContactById`, `blockContact`, `unblockContact`                                      |
| `getContactDeviceCount`        | ❌ **not exposed**                                                                         |
| `getContactLidAndPhone`        | ✅ `resolveContactPhone`, `getNumberId`, `getContactLid`, `blockContact`, `unblockContact` |
| `getContacts`                  | ⚙️ read via a direct page walk, not `Client.getContacts` (#1501)                           |
| `getCountryCode`               | ❌ **not exposed**                                                                         |
| `getFormattedNumber`           | ❌ **not exposed**                                                                         |
| `getNumberId`                  | ✅ `checkNumberExists`, `getNumberId`                                                      |
| `isRegisteredUser`             | ❌ **not exposed**                                                                         |
| `saveOrEditAddressbookContact` | ✅ `upsertContact`                                                                         |

**Business** (2)

| Library method          | OpenWA exposure    |
| ----------------------- | ------------------ |
| `addOrEditCustomerNote` | ❌ **not exposed** |
| `getCustomerNote`       | ❌ **not exposed** |

**Profile & presence** (7)

| Library method            | OpenWA exposure                  |
| ------------------------- | -------------------------------- |
| `deleteProfilePicture`    | ❌ **not exposed** (run in-page) |
| `getProfilePicUrl`        | ❌ **not exposed** (run in-page) |
| `sendPresenceAvailable`   | ✅ `setOnlinePresence`           |
| `sendPresenceUnavailable` | ✅ `setOnlinePresence`           |
| `setDisplayName`          | ✅ `setProfileName`              |
| `setProfilePicture`       | ❌ **not exposed** (run in-page) |
| `setStatus`               | ✅ `setProfileStatus`            |

**Misc** (1)

| Library method   | OpenWA exposure     |
| ---------------- | ------------------- |
| `createCallLink` | ✅ `createCallLink` |

### 29.5.3 Supported by BOTH libraries — missing only in OpenWA

**Empty.** No capability has a first-class symbol on both engines and no `IWhatsAppEngine` method.

A row belongs here when both libraries expose a symbol for the same capability and the interface
has no method for it, because one new interface method then wires both adapters at once.

⚠️ **A symbol in `.d.ts` is not evidence the call works.** `demoteChannelAdmin`,
`transferChannelOwnership` and `rejectCall` each have a typed method on whatsapp-web.js (a `Client`
method, or `Call.reject()` for `rejectCall`), and each fails against live WhatsApp Web: all three
are `not-available` there and detailed in 29.6.2. Add a row here from the typings; do not mark its
cell `supported` until a live call has returned WhatsApp's own answer.

Near-misses (both libraries have the area, but the symbol sets only partially overlap — still
worth an interface method): **channel admin invites** (wwjs
`sendChannelAdminInvite`/`acceptChannelAdminInvite`/`revokeChannelAdminInvite`; Baileys has no
invite-symbol counterpart), **message search** (wwjs `searchMessages`; Baileys has no server-side
search — would be store-backed), **poll-vote read** (wwjs `getPollVotes`; Baileys inbound-only via
`decryptPollVote`).

### 29.5.4 Events inventory — all 36 Baileys + 31 wwjs events

OpenWA consumes events by normalizing them into `EngineEventCallbacks`; anything else is dropped.
"Consumed" below means referenced by the adapter code.

**Baileys (36):**

| Event                       | OpenWA                                              |     | Event                            | OpenWA                          |
| --------------------------- | --------------------------------------------------- | --- | -------------------------------- | ------------------------------- |
| `messages.upsert`           | ✅                                                  |     | `chats.lock`                     | ❌                              |
| `messages.update`           | ✅                                                  |     | `message-capping.update`         | ❌                              |
| `messages.reaction`         | ❌ — inbound reactions arrive via `messages.upsert` |     | `message-receipt.update`         | ✅                              |
| `messages.delete`           | ❌ candidate (delete-for-me webhook)                |     | `messages.media-update`          | ❌                              |
| `messaging-history.set`     | ✅                                                  |     | `messaging-history.status`       | ❌                              |
| `chats.upsert`              | ✅                                                  |     | `newsletter-participants.update` | ❌                              |
| `chats.update`              | ✅                                                  |     | `newsletter-settings.update`     | ❌                              |
| `chats.delete`              | ✅                                                  |     | `newsletter.reaction`            | ❌                              |
| `contacts.upsert`           | ✅                                                  |     | `newsletter.view`                | ❌                              |
| `contacts.update`           | ✅                                                  |     | `settings.update`                | ❌                              |
| `groups.update`             | ✅                                                  |     | `blocklist.set`                  | ❌                              |
| `groups.upsert`             | ✅                                                  |     | `blocklist.update`               | ❌                              |
| `group-participants.update` | ✅                                                  |     | `labels.association`             | ❌ candidate (label-read cache) |
| `group.join-request`        | ✅                                                  |     | `labels.edit`                    | ❌ candidate (label-read cache) |
| `group.member-tag.update`   | ❌                                                  |     | `lid-mapping.update`             | ✅                              |
| `call`                      | ✅                                                  |     | `presence.update`                | ✅                              |
| `connection.update`         | ✅                                                  |     | `creds.update`                   | ✅                              |
| `agent.update`              | ❌                                                  |     | `chat-assignment.update`         | ❌                              |

**whatsapp-web.js (31):**

| Event                       | OpenWA       |     | Event                  | OpenWA                                                                          |
| --------------------------- | ------------ | --- | ---------------------- | ------------------------------------------------------------------------------- |
| `message`                   | ✅           |     | `change_battery`       | ❌                                                                              |
| `message_create`            | ✅           |     | `change_state`         | ✅ logged only (`action: wa_state_changed`)                                     |
| `message_ack`               | ✅           |     | `chat_archived`        | ✅                                                                              |
| `message_edit`              | ✅           |     | `chat_removed`         | ✅                                                                              |
| `message_reaction`          | ✅           |     | `contact_changed`      | ❌                                                                              |
| `message_revoke_everyone`   | ✅           |     | `group_admin_changed`  | ❌                                                                              |
| `message_revoke_me`         | ❌ candidate |     | `loading_screen`       | ❌                                                                              |
| `message_ciphertext`        | ✅           |     | `media_uploaded`       | ❌                                                                              |
| `message_ciphertext_failed` | ❌           |     | `remote_session_saved` | ❌                                                                              |
| `call`                      | ✅           |     | `unread_count`         | ❌ candidate (bridge turned off: it cost a full chat read per message)          |
| `qr`                        | ✅           |     | `vote_update`          | ✅                                                                              |
| `ready`                     | ✅           |     | `authenticated`        | ✅                                                                              |
| `auth_failure`              | ✅           |     | `code`                 | ❌ — the pairing code is the return value of `requestPairingCode`, not an event |
| `disconnected`              | ✅           |     | `group_join`           | ✅                                                                              |
| `group_leave`               | ✅           |     | `group_update`         | ✅                                                                              |
| `group_membership_request`  | ✅           |     |                        |                                                                                 |

## 29.6 The not-available cells in detail

Every ❌ in 29.4, with the exact library symbol inspected (full evidence strings:
`engine-capability-matrix.ts`). All of these throw `EngineNotSupportedError` → HTTP 501 at the
adapter boundary — none silently stubs.

### 29.6.1 Baileys adapter (12 cells)

| Method                  | Cause | What's missing (evidence)                                                                                                                                                                                                                                                                                                                         |
| ----------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `getChannelMessages`    | gap   | `sock.newsletterFetchMessages(jid,count,since,after)` (`Socket/newsletter.d.ts`) returns the raw `BinaryNode` of `<message_updates>` (`newsletter.js`); the fetch is one line, but no library parser maps `BinaryNode`→`ChannelMessage`, and a hand-written walk can't be verified without a live session. The one remaining Baileys adapter-gap. |
| `getSubscribedChannels` | lib   | No enumerate-subscribed-newsletters query; 18 of the 19 `Socket/newsletter.d.ts` members address a single newsletter by jid/invite key (the 19th creates one). The `newsletter` event surfaces jids only incrementally.                                                                                                                           |
| `getLabels`             | lib   | No label read symbol anywhere in `lib/**/*.d.ts`; `Types/Label.d.ts` is types-only, `chats.d.ts` exposes writes only. Labels arrive only via app-state sync (`messaging-history.set`) — a cache hack, not a getter.                                                                                                                               |
| `getLabelById`          | lib   | Same as above.                                                                                                                                                                                                                                                                                                                                    |
| `getChatLabels`         | lib   | Same; `Types/LabelAssociation.d.ts` defines the type but no query fn (only `addChatLabel`/`removeChatLabel` writes, `chats.d.ts`).                                                                                                                                                                                                                |
| `getChatsByLabel`       | lib   | Same; listing a label's chats needs an app-state cache fed by label-association sync events.                                                                                                                                                                                                                                                      |
| `getChatHistory`        | lib   | Only `fetchMessageHistory(count, oldestKey, oldestTs)` (`Socket/business.d.ts`), which returns a sync-token _string_; messages arrive later via the `messaging-history.set` event. No synchronous per-chat `fetchMessages`.                                                                                                                       |
| `getMessageReactions`   | lib   | No on-demand fetch; reactions exist only as event-augmented `WAMessage.reactions` via the `messages.reaction` event, and the adapter does not persist them into its store. Inbound reaction _events_ (`onMessageReaction`) work fine — only the read-back is unavailable.                                                                         |
| `getMessageReceipts`    | lib   | No on-demand fetch; receipts exist only via `message-receipt.update` event, and the adapter does not persist them into its store. Inbound receipt _events_ (`onMessageReceipt`) work on Baileys — only the REST read-back is unavailable.                                                                                                         |
| `getContactStatus`      | lib   | `fetchStatus` (`Socket/chats.d.ts`, via `USyncStatusProtocol`) returns the _about/profile text_ line, not 24h stories. Stories surface only as `status@broadcast` messages. REST reads are store-backed — see ‡ above.                                                                                                                            |
| `getContactStatuses`    | lib   | Same as above.                                                                                                                                                                                                                                                                                                                                    |
| `sendCatalog`           | lib   | `AnyMessageContent` (`Types/Message.d.ts`) has only `{product}` (single product); the catalog CRUD nodes (`Socket/business.js`) mutate the catalog, they don't send it.                                                                                                                                                                           |

### 29.6.2 wwjs adapter (20 cells)

| Method                     | Cause | What's missing (evidence)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------------- | ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `subscribeToChannel`       | gap   | `Client.subscribeToChannel(channelId)` (`Client.js`) takes a channel **id** and resolves a boolean, so it cannot satisfy the subscribe-by-invite-code contract alone. Correct wiring is two-step: `getChannelByInviteCode(inviteCode)` (`Client.js`) → `subscribeToChannel(channel.id)`, unverified against a live session (the previous one-step call was a phantom success). The one remaining wwjs adapter-gap.                                                                                                                                                                                                                                       |
| `demoteChannelAdmin`       | lib   | `Client.demoteChannelAdmin` exists (`index.d.ts`) but its page body calls `window.require('WAWebDemoteNewsletterAdminAction').demoteNewsletterAdmin` (`Client.js`), and a module probe on a live session (Web `2.3000.1044824727-alpha`, unpinned) returned that module resolving with `demoteNewsletterAdmin: undefined`. The sibling path used inside `transferChannelOwnership` (`WAWebNewsletterDemoteAdminJob.demoteNewsletterAdminAction`) is undefined too, so there is nothing to retarget. On Web `2.3000.1056699981` the module is not defined at all on a fresh page, and no bundle that defines it is known. Baileys serves this capability. |
| `transferChannelOwnership` | lib   | `Client.transferChannelOwnership` exists (`index.d.ts`) and its page function `WAWebChangeNewsletterOwnerAction.changeNewsletterOwnerAction` is present, but on Web `2.3000.1044824727-alpha` it rejects every call **locally** with `contact-not-found-in-newsletter-subscriber-list`: 4-9ms against a 352-531ms known-server baseline measured in the same page, so it never reaches WhatsApp. Unchanged by subscribing the target, promoting it to admin, or restarting the session; the only repopulation path, `WAWebCollections.NewsletterMetadataCollection.update`, is `undefined`. Baileys serves this capability.                              |
| `upsertLabel`              | lib   | 1.34.8 reads labels and assigns them (`getLabels`, `getLabelById`, `getChatLabels`, `getChatsByLabelId`, `addOrRemoveLabels`, `index.d.ts`) but exposes nothing that creates/edits a label definition.                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `deleteLabel`              | lib   | Same as above.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `subscribeToPresence`      | lib   | Only `sendPresenceAvailable`/`sendPresenceUnavailable` (`index.d.ts`), which publish the _account's own_ presence; no subscribe call and no presence event is emitted.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `rejectCall`               | lib   | `Call.reject()` exists and is typed `Promise<void>` (`index.d.ts`), but measured live on 2026-09-17 on OpenWA 0.23.4 with WhatsApp Web `2.3000.1047471845-alpha` the reject resolved and OpenWA logged the call as auto-rejected while the caller's phone kept ringing until it timed out. The cause is not established. The page function it runs, `WWebJS.rejectCall`, carries upstream `#201832` (shipped in `1.34.8`), which reads the own user id from `getMaybeMePnUser()._serialized` or `$1`. Baileys serves this capability, and its auto-reject stopped the caller's phone at once in a live test the same day.                                |
| `getCatalog`               | lib   | No `Client.getCatalog` in `index.d.ts` (0 hits); `Product`/`Order` are inbound-only parsers.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `createProduct`            | lib   | No public whatsapp-web.js catalog mutation method.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `updateProduct`            | lib   | No public whatsapp-web.js catalog mutation method.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `deleteProduct`            | lib   | No public whatsapp-web.js catalog mutation method.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `getProducts`              | lib   | Same as above.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `getProduct`               | lib   | Only page-internal `getProductMetadata` (`Utils.js`), not a public Client fn.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `sendAlbumMessage`         | lib   | No album send: 1.34.8 builds no album header or media association (0 hits for `albumMessage` in `src/` and `index.d.ts`). Baileys sends `{ album }` and then each photo with `albumParentKey`.                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `sendInteractiveMessage`   | lib   | No reliable first-class interactive send path on whatsapp-web.js; Baileys 7.3.1 native-flow only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `sendProduct`              | lib   | No outbound product content type.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `sendCatalog`              | lib   | No `Client.sendCatalog` in `index.d.ts` (0 hits).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `setGroupEphemeral`        | lib   | No disappearing-timer setter (0 hits for `ephemeral` in `index.d.ts`); only the create-time `messageTimer` option (`Client.js`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `setGroupMemberLabel`      | lib   | No member-label setter (0 hits for `memberLabel` or member tag in `index.d.ts` and `src/`). On Baileys it is a protocol message (`updateMemberLabel`, `Socket/messages-send.js`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `clickButton`              | lib   | No interactive button-reply send path; inbound buttons are not exposable as a clickable Client action. Baileys uses `sendMessage({buttonReply})` / `sendMessage({listReply})` for classic prompts. Native-flow `interactiveMessage` replies are unverified.                                                                                                                                                                                                                                                                                                                                                                                              |

## 29.7 Caveats on supported rows

✅ means works end-to-end — but these rows carry behavioral differences worth knowing:

- **1:1 sends prefer a resolved LID on both engines.** A phone-number destination can be sent to the contact's `@lid` when the engine already knows it or obtains it from a lookup, including for a cold, unsaved contact on the first send. Baileys uses `getLIDForPN` (which can query WhatsApp); whatsapp-web.js uses `getNumberId` and caches resolved recipient IDs for **15 minutes** (falling back to the previous cached ID on transient probe failure without extending TTL so recycled numbers re-probe). WhatsApp can reject phone-addressed sends to LID-migrated accounts with ack `463` (missing privacy token), so a successful number check does not force phone addressing. If no LID is resolved, the existing phone-addressed fallback applies. The linked account's own phone may show a first message to an unsaved contact under an unnamed id; see [troubleshooting](./12-troubleshooting-faq.md#issue-a-first-outbound-message-appears-under-an-unnamed-id).
- **The stored `body` of an API-sent contact card, poll, location or captionless document differs by
  engine.** The gateway writes its own text for the row (`📇 <contact name>`, `📊 <poll name>`,
  `📍 <description or Location>`, the file name) and each engine reports the send back with a text of
  its own (a card's vCard with the phone, the poll question, a location's map thumbnail or nothing, no
  file name for a document); the row keeps whichever the database received first. On Baileys that is
  the gateway's text in practice; on whatsapp-web.js the engine's record may be stored instead.
  `message.sent` carries the engine's form on both, and the dashboard renders either.
- **The `body` of a document sent from a phone without a caption differs by engine.** On whatsapp-web.js
  it is the file name, because WhatsApp Web fills the missing caption with it; on Baileys it is empty.
  `media.filename` names the file on both, so a `body` that equals it is not a text anybody typed.
- **The `body` of a received location without a text differs by engine.** On whatsapp-web.js it is the map picture
  in base64, as WhatsApp Web keeps it; on Baileys it is empty. The place itself is in `location` on both.
- **The type and the choices of a WhatsApp Business prompt differ by engine.** Such a message (a text with
  buttons or rows under it) has that text as its `body` on both, but for a prompt WhatsApp Web leaves to the
  phone, which is an `unknown` with an empty `body` on whatsapp-web.js. On Baileys it is a `text`, with the
  picture, video or document above the text as `media`, a product there as its picture, and a place there as
  `location`. On whatsapp-web.js it is what WhatsApp Web keeps: reply buttons, and a template that holds no
  interactive message, are an `image`, `video`, `document` or `location` when one of these stands above the
  text; any other prompt is a `text` with the file above it as `media`, and a place above it is not reported.
  In the chat history whatsapp-web.js reports `media` with `includeMedia` only. The choices are reported as
  `buttons` on Baileys only.
- **`clickButton` (Baileys), native-flow is unverified.** Classic `buttonsMessage` /
  `templateMessage` / `listMessage` prompts go through Baileys' `buttonReply` / `listReply`
  helpers. A native-flow `interactiveMessage` prompt, and a template that holds one, is answered
  with the template `buttonReply` shape: the button's id, its label and its place among the
  buttons, as WhatsApp Web answers it. Until a live business native-flow prompt confirms that
  the business reads it, do not treat that arm as fully supported. URL/call CTAs are omitted
  from inbound `buttons[]` and cannot be clicked.
- **`postTextStatus` / `postImageStatus` / `postVideoStatus` / `postVoiceStatus` (wwjs).**
  whatsapp-web.js has no status-recipient argument: a post goes to the account's status-privacy audience. A request
  that carries `StatusPostOptions.recipients` is therefore refused with `501` and nothing is posted, since the status
  would reach people the caller meant to leave out. All four go through the same refusal (`wwebjs-status.ts`:
  `postTextStatus` directly, the other three via `postMediaStatus`), which comes before any media is fetched. The
  Baileys engine requires `recipients` (`statusJidList`) and answers `400` to a status post without any, so no one
  request body posts a status on both engines. The wwjs cells also depend on patch 🔧² (29.3.2).
  WhatsApp Web answers a post that failed instead of throwing it (`ERROR_NETWORK`, `ERROR_UPLOAD`), which is a `500`
  `ENGINE_PAGE_ERROR`. It posts a message of its own rather than the one the library built, keyed by the account's LID:
  the `statusId` is the id of the posted message. The ids that 0.41.5 and earlier answered name no status.
- **Media sends to a channel JID (wwjs) answer 501.** `sendImageMessage`, `sendVideoMessage`,
  `sendAudioMessage`, `sendDocumentMessage` and `sendStickerMessage` are ✅ on wwjs for chats and
  groups, but a `<id>@newsletter` recipient throws `ChannelMediaNotSupportedError` (a
  `NotImplementedException` → HTTP 501) at `ensureNotChannelRecipient` (`wwebjs-messaging.ts`, in
  `sendMediaMessage` for the media funnel and in `sendStickerMessage` for stickers). whatsapp-web.js
  calls `msg.avParams()`, removed in a recent WA Web build (upstream wwebjs#201823, unresolved).
  Unquoted text→channel is unaffected, and Baileys has no such restriction, so these five rows answer
  `501` without a per-row ❌ in 29.4. A few other sends answer `501` on wwjs by recipient, because
  whatsapp-web.js drops them without touching the page (`Client.js` `sendMessage` returns `null`): a
  reply (any send carrying a quoted message), a location or a contact card to a channel,
  `status@broadcast` or a broadcast list, and a poll or a sticker to `status@broadcast` or a
  broadcast list. `ensureSendable` (`wwebjs-messaging.ts`) refuses them before the library is
  called, so nothing is sent. The Baileys adapter refuses none of them.
- **`sendVideoMessage` and `postVideoStatus` (wwjs) depend on the page loading the video.** Before
  the upload, WhatsApp Web loads the file into a `<video>` element and throws its own bare
  `TimeoutError` when that load neither finishes nor fails within 20 seconds, so the send answers
  `500` `ENGINE_PAGE_ERROR` with `TimeoutError: TimeoutError`. A file the browser cannot decode fails
  in under a second with a named error instead. On that timeout the adapter logs
  `video_load_timeout` with the page's visibility, the browser's `canPlayType` answer for an H.264/AAC
  MP4 and the browser version (`wwebjs-video-load-timeout.ts`). A hidden page reproduced the timeout
  in a test; that has not been seen in OpenWA. How to read the line: 12.4 in
  `docs/12-troubleshooting-faq.md`. Baileys runs no browser, so it has no such step.
- **`sendStickerMessage` — what each engine converts.** Both engines guarantee the payload really is
  WebP, but they reach it differently and they do not accept the same inputs. whatsapp-web.js passes
  `sendMediaAsSticker: true`, and `Util.formatToWebpSticker` converts `image/*` **and** `video/*`
  (the latter via ffmpeg). It throws `Invalid media format` for anything else, so the adapter refuses
  that with a `400` before the send, as Baileys does. Baileys stamps
  `image/webp` on the payload unconditionally and transcodes nothing
  (`prepareWAMessageMedia` → `MIMETYPE_MAP.sticker`), so the adapter converts before the socket:
  WebP passes through byte-identical (preserving its sticker-pack EXIF), other raster `image/*`
  input is re-encoded to a 512×512 WebP with animation retained (up to 500 frames; a longer
  animation is refused with a `400`), and everything else, **including `video/*` and
  `image/svg+xml`** (the adapter blocks SVG decoding), is refused with a `400`. So an
  animated-video sticker works on wwjs and answers `400` on Baileys, and so does an SVG, which
  whatsapp-web.js hands to the page like any other `image/*`. Sticker conversion is deliberately
  not wired to ffmpeg on the Baileys side: the binary ships only in the Docker image, so depending
  on it would make the same request succeed or fail depending on how the gateway was installed. A
  Baileys voice note's waveform and a Baileys video's inline preview do read their media through
  ffmpeg when the binary is there; without it (or past the preview's 10 s deadline) the note goes
  out with flat bars and the video without a preview.
- **`deleteStatus` (baileys).** Baileys sends a status stanza, the revoke included, to exactly its
  `statusJidList`, so the revoke is addressed to the recipients the adapter remembered when it posted
  the status. It keeps them in memory for 24 hours, so a status this session did not post in the last
  24 hours (one posted from the phone or from another node, or before the session's engine was last
  created: a process restart, a session stop and start, or a reconnect the gateway runs itself, such
  as after a failed liveness check) is refused with `403` (`EngineRefusedError`) instead of a revoke
  that reaches nobody while the status stays up. The transient reconnects Baileys runs on its own keep
  the same engine, and the list with it.
  The call returns once WhatsApp accepted the revoke, as for the message changes below: a refusal is a `403`, and a rate
  limit, a server error or no answer within 30 seconds a `503`. Only posting was tried on a live account, not this
  revoke. On wwjs it calls `revokeStatusMessage(statusId)` (own status only).
- **Status post acks (baileys).** An own status post reports no aggregate `delivered` or `read`
  `message.ack`: the tracker in `baileys-group-ack.ts` follows group messages only, and a status post
  has no stored row. Baileys raises each viewer's receipt through `message-receipt.update`, which the
  gateway forwards as `message.receipt` under the chat `status@broadcast`. The viewers of a status are
  the distinct `participant` values with `status` `read` for its id; a viewer whose read receipts are
  off never appears among them, and the per-webhook bound on `message.receipt` applies. whatsapp-web.js
  broadcasts a status to the account's status-privacy audience, so there is no recipient list there.
- **`getChats` after a restart (baileys).** Baileys keeps no chat list of its own, and WhatsApp
  skips history sync on every connect after the first link, so a new engine (a process restart, a
  session stop and start, or a reconnect the gateway runs itself, as for `deleteStatus` above) starts
  with an empty one. On its first connect, before the socket opens, it lists every chat the gateway
  stored a message of, groups included, with the newest stored message as `timestamp`,
  `lastMessage`, `lastMessageType` and `lastMessageFromMe`, and names a contact the address book does not by the
  pushname its newest received message came with. Only the rows of the account the session is
  linked to count, so a session linked to another number does not list the chats of the one before,
  and a row without a WhatsApp id (a pending or failed send) shows no chat, nor does a send the
  gateway stored before it knew the account's number, which names no account. A chat with a
  persisted archive, pin or mute state is listed too, and so is one with something unread: each chat
  keeps its `unreadCount`, `-1` for one marked unread by hand, and the next message, read or mark goes
  on from there. A chat deleted on the phone stays out
  until a newer message arrives, or a mute, archive, pin or unread mark is set on it after the
  deletion and reaches the gateway once the deletion was applied (the chat is listed with that
  state and without the messages the deletion covered, after a restart too), for as long as its
  persisted deletion row exists: an unlink removes those rows, and a chat deleted
  before 0.27.0 has none, so such a chat is listed again while the gateway still stores its messages,
  unless the sync of the next link replays its deletion. A deletion the phone made, also while the
  session was unlinked, is weighed against the newest stored message of the chat, which a session that
  starts with no chat does not hold: when the deletion names that message (the phone names the
  gateway's own sends, and dates them after where its range ends), it dates the deletion, so the chat
  stays out after a restart. A message of a type the gateway cannot read that carries no text, that the
  deletion does not name and that is stamped after where its range ends and no later than when it was
  made, counts as named too, taken for a message the phone does not hold, when the gateway holds it as
  the deletion is applied or weighed (one that comes later lists the chat again, like any newer
  message), unless the chat holds a message that shows something, under either spelling of it, which
  the deletion does not name, newer than where the range ends; any other newer message the deletion
  does not name leaves the chat listed. Only the newest stored message is looked at (and the newest that shows something, when
  that one shows nothing), so a message the deletion does not name that sits behind a newer one it
  names is not seen, and a message of that kind that the phone received only after the deletion is not
  told apart. When that read fails, takes over ten seconds (a read SQLite makes on the main thread
  cannot be given up, as for the start), or is overtaken by an unlink or a stop, each chat keeps the
  row its first application gave it: none for
  a chat the session held nothing of when the first sync after a link brought its deletion, else one dated by where the phone's range ends (or by a message
  the session holds, when later), so a chat whose newest stored message is newer than that, as a send
  the deletion names is, comes back after a restart. Limits: the read takes the
  `BAILEYS_SESSION_STORE_MAX_ENTRIES` chats (default 5000) with the newest rows, and a chat that holds
  only another account's rows, or only rows without a WhatsApp id, uses a slot and lists nothing; a
  start waits ten seconds for the read at most, and lists as it did before chats were seeded when the
  read takes longer, which holds on PostgreSQL and on SQLite when the read runs on a thread of its own
  (a file-backed database in WAL mode, the default), while the read is one synchronous statement that
  holds the event loop until it ends, so the start waits for all of it, with
  `SQLITE_JOURNAL_MODE=DELETE`, an in-memory database, a transaction open on the shared connection or a
  restore holding it, and for a minute after a worker thread could not open the file or ended before it
  answered; a chat with no stored message (not kept under
  `STORE_EPHEMERAL_MESSAGES=false`, or removed by retention) and no persisted state comes back when
  its next message arrives; the unread counts are written together, five seconds after the first
  change and when the session stops, so a crash loses the changes of its last five seconds, and those
  made while the database refused the write, which a stop then loses as well; a chat that
  `BAILEYS_SESSION_STORE_MAX_ENTRIES` dropped from memory is listed as read, and can count from its next
  message on; a contact stored under both its phone and its lid lists as two rows, as the live
  listing keeps them (but not the one that holds nothing newer than a deletion, once the chat's other
  spelling holds a message that re-created it, which a chat re-created under 0.36.0 or earlier does not
  get, as its deletion left no date); and when the chat states outgrow
  `BAILEYS_CHAT_STATE_CACHE_MAX`, a deleted chat, or a re-created one whose row keeps the floor of its
  deletion, whose state row is not cached, after the start or once the cache evicted it, can show in a
  listing, and is left out once that row is read.
  A first link gets its chats from history sync instead. The transient reconnects Baileys runs on
  its own keep the list. whatsapp-web.js reads WhatsApp Web's own chat list and is unaffected.
- **`getContactStatus` / `getContactStatuses` (wwjs).** `Status.type` is the `text|image|video|voice`
  union: a voice note reads back as `voice`, and any other story type collapses to `text`.
- **`requestPairingCode` (wwjs) for a number that already has a linked session.** Both engines
  return a code, but on whatsapp-web.js the request runs in the shared WhatsApp Web page and checks
  no precondition: measured twice, a request for a number that already had a linked session was
  followed within about a minute by WhatsApp revoking that device, whatsapp-web.js deleting its
  credentials and the session returning to `qr_ready`. The gateway now answers `409` on whatsapp-web.js
  for a number that is the stored phone of another of its sessions (the mobile-marker spellings of a
  Brazilian, Mexican or Argentine number count as one), but it cannot see a link made on another gateway
  or only on the phone. Baileys writes only its own credentials, showed no such effect and is not
  refused. Link by QR when the session of that number must stay up.
- **`archiveChat` / `clearChatMessages` / `deleteChat` / `sendSeen` / `markUnread` (baileys).** The
  four `chatModify` actions (archive, clear, delete, unread) are keyed to the chat's newest message:
  the one the session holds in memory, else the newest one the gateway stored (#1891). Only the rows
  of the account the session is linked to count, as in the chat list above: a stored message names
  that account in `to` when it was received and in `from` when it was sent, so a session linked to
  another number never keys a write to a message of the one before. A send stored before the gateway
  knew the account's number names no account and keys nothing, and no stored message is used while
  the engine reports no number. The patch is
  indexed by the same jid as that message's key: a message in memory under the jid it arrived with,
  a stored one under the lid its row is filed under, or the chat's only reported lid, else a lid the
  session's cache holds for it, else its phone jid; an own group message goes without its participant.
  A stored message filed under the phone of a chat the persisted table maps to two or more lids, or
  received in a group from a sender it maps to two or more, is not used, since keying it to any one of
  them would be a guess: the write proceeds as for a chat with no stored message. A key that does not
  belong to the chat is not used. Nor is a message sent at or before WhatsApp deleted the chat (on the
  phone, or through the API), and it does not make the chat known either: the gateway keeps a deleted
  chat's stored messages, and a write keyed to one names a message the phone no longer holds, while
  Baileys applies the write locally and the deleted chat would be listed again. Such a chat is not
  listed, and the four writes and a `sendSeen` without message ids resolve `false`, until a newer
  message re-creates it. A deletion is dated by the newest message it covered (🔧²¹), so a message
  sent after that one, and after any send of the gateway's own the deletion named, re-creates the chat however late it is delivered, and a chat that holds one is left listed. A mute, archive, pin or unread mark set on the chat after the deletion was made lists it again too, with that state and without the messages the deletion covered, none of which keys a write of it, when the gateway hears of it once it has applied the deletion; one it hears of in the same sync as the deletion, or before it, leaves the chat listed with its messages, but for a mute, archive or pin set before the deletion was made, which is reset as for a deletion learned after a message (below). An unmute, unarchive, unpin or read made after the deletion does not list it, nor does a change the gateway itself wrote: the library dates the echo of a write by the time the write started, so a change the account makes within a second of such a write of the same field of the same chat is taken for that echo. A restart forgets when the deletion was made, and so does the cap on `BAILEYS_SESSION_STORE_MAX_ENTRIES` when it drops the deletion's in-memory record, least recently used first, so afterwards only a newer message lists a deleted chat again; one a mute, archive, pin or unread mark had re-created before that stays listed, since its row keeps the date in both columns, and takes the changes of its state that follow. Once a message has re-created the chat of a person (a phone or a lid), the date stays as the floor of its messages, kept on the chat's state row in a column of its own, so a restart keeps it too: a contact stored under both its phone and its lid that a message re-created under one of them lists the other only for a message newer than the deletion, and no longer with the one it showed before, and a message at or before the floor keys no write of the chat. A deletion the gateway learns of after that message (it was offline for it, or the library's event buffer dropped it for the update of that message) leaves the chat listed as it is, but resets a mute, archive or pin an action set before the deletion was made; the time of that action is kept in memory only, so after a restart, or for a state no dated action set (one a history chunk carried), the state stays. When another spelling of the contact holds a message the deletion covered or named and none from after the range it covered, it keeps as the same floor the end of the range it covered, or the time of the latest send it named when that is later, held below the earliest message after that range among the newest ones the gateway keeps for each spelling of the chat; one made before the device was linked keeps none. The floor is held below the message that re-created the chat, so a message of the other spelling in the same second as that one, or one the deletion named that is later than it, is not told apart. An update of such a chat dated in a second that ends at or before the floor is the deleted conversation's and is not applied; one dated in the second the floor falls in, or later, is. The session that applied the deletion tells it by the date of the deletion instead (where the range it covered ends, for one the phone made), which a send of the gateway's own that the deletion named after it does not move, and it applies an update dated in the second of that date once the record of its message shows that it arrived after the deletion; the floor, read back after a restart or for a deletion the gateway learned of late, does move for such a send. The library merges the updates of one chat in a flush and dates the merged one by the last it took in, so a message from before the deletion that follows one from after it makes the merged update the deleted conversation's: it is not applied, and the unread count of the newer message is not counted. A group or a channel has no other spelling but keeps the floor on its row all the same, so such an update is refused after a restart too. For a phone the gateway maps to more than one lid (a reassigned number), each holder's lid chat keeps its own state row, deletion and floor, and a deletion or a message of one holder's chat leaves the other's as it is; the phone's own spelling keeps no floor. A row stored under the phone before the gateway knew of its second lid still applies to both holders' chats, a deletion in it included, until a message re-creates a holder's chat, which then takes no floor from it; the process that saw the deletion made of that holder clears it for both. A key restricted to selected chats reaches the chat's other spelling only through a reported lid mapping, so one whose list names a single spelling lists nothing for a chat a message re-created under the other. A send keeps the chat's disappearing timer; for such a phone, a send addressed to that phone alone goes without one, since the timer cannot be told apart between the two holders. A chat id not spelled the way the engine keys chats (`<id>@g.us`,
  `<lid>@lid` or a phone jid, in any case, with no device suffix), such as a bare
  number, is served only by a message in memory: without one, the four writes and a `sendSeen` without
  message ids resolve `false`. With no usable message, clear and delete resolve `false`, and archive
  and unread are sent
  without a range for a chat the session knows (a chat record, a persisted state row or a stored
  message, under its lid or its phone whichever the caller names) whose jid belongs to it, and resolve
  `false` otherwise; unread also resolves `false` for an archived chat, which the phone leaves unmarked
  without a range. `sendSeen`
  without message ids is `readMessages([key])` for the newest _received_ (not `fromMe`) message, in
  memory or stored, since Baileys drops own keys from a receipt. A chat with no such message resolves
  `false`, so one holding only this account's own sends answers `POST chats/read` with
  `{"success": false}`, where whatsapp-web.js marks it read from the page-side chat object without
  needing any local history. The `unreadCount` a restart kept of such a chat goes back to `0` all the
  same, or no read could reset it before the chat's next message. An unread mark set by hand on it is
  undone without a receipt, which makes the read a success, as long as the chat holds a message to key
  the write to, one of the account's own included.
  With message ids, a group id the message store never held (history backfill) takes its receipt's
  participant from the author the gateway stored for it; one with no stored author is left out of the
  receipt, and the answer is `false` when no id could be named, or when all of them are the account's own messages.
  Once a receipt that names the chat's newest received message has gone out, `sendSeen` sets the chat's
  `unreadCount` back to `0` in the session's own chat list and sends nothing for it: Baileys reports the
  chat unread with each message received and lowers that for no receipt the session sends, so a chat read
  through the gateway stayed listed as unread. The value is the number of messages received since the chat
  was last read, which the session counts as they come, each once however often it is delivered. Baileys' own
  count of a flush is left aside: it takes in a pin or an album header that comes with a message, and takes one
  off for each receipt of the same message. That of a history chunk stands for the messages up to the chunk's
  newest; where the session counted newer ones before a restart, the higher of both counts stays. A message that
  came without its content counts once the phone hands it over. The chat of statuses (`status@broadcast`) shows
  the count of the last flush alone, as statuses are viewed one by one and expire. A read reads the chat up to
  the newest message it names, by the time WhatsApp gives them: what came after that is left, whether it
  overtook the read or the read named older messages alone, and a message named again, or read with the chat
  before, changes nothing. So does a read on another device of the account, the phone included, and a voice note
  played there: WhatsApp tells a linked device of such a read by the receipt alone, which can come before the
  message, as that of one that is decrypted only on its second delivery does, and writes a read mark to the app
  state only for a chat marked unread by hand. Of the messages from before its last start, and of any older than
  the newest `BAILEYS_SESSION_STORE_MAX_ENTRIES` (5000) it has received since, the session knows how many were
  unread, and not which: a read of the newest stored one, or of a later one, leaves none of them, the receipt of
  another device takes one off for each older one it names, a read through the gateway that names older ones
  alone leaves them, and one of them that is delivered again, but for the newest stored one, is counted again.
  `clearChatMessages` clears the count as a read does, with no receipt, and so does a chat cleared on the phone.
  Baileys also counts a contact's encrypted edit or reaction, a pin, a keep-in-chat toggle, an album header, an
  event RSVP, a comment on a message, a scheduled message still sealed, an option added to a poll, a notice that a status
  was shared on, a chat's sharing setting, a request for a bot's greeting, and a fast-ratchet sender-key distribution or
  a chat's root secret sent alone as a received message; one that arrives on its own does not raise the count,
  lists no chat the session holds no record of, and is no message that brings back a chat WhatsApp deleted, as a message
  of its own does. Such a message that arrives while Baileys holds a history chunk of the chat (a new link's first sync or
  a history fetch) or an upsert of it is merged into that chunk. When the chunk then counts only that message (a count of
  one), it neither becomes the chat's last message nor brings back a deleted chat, and its time does not replace a time
  the chat already has; a chat the session holds no other time for is listed at the time the phone gave it, with no
  `lastMessage`. The count Baileys adds for it stays in the chunk's, so the chat can be listed with one unread message
  more than it holds; a chunk that held a count of its own, or that a text was merged into as well, counts more and is
  left as Baileys hands it over, so the message can still date the chat and bring back a deleted one.
  Two or more such messages for one chat that reach the socket in one batch, as the offline queue does after a reconnect,
  are recognised the same way when Baileys counted no message of its own for the chat in that batch: the chat update
  loses their time and message, and the count they explain (Baileys adds one for each and lowers the sum for one the
  account read on another device), so the chat is left as it was. A chunk is recognised when its count is exactly their
  number, and its count stays the sum. When a message of its own came in the same batch, it alone is
  counted, lists a chat the session holds no record of and brings back a chat WhatsApp deleted. A count they do not
  explain is that of a message the library handed over before the rest of its batch, and adds nothing: the session
  counted that message as it came.
  An unread mark set on the phone, or its undo, that Baileys delivers in one batch with a message, of its own or
  not, as after a reconnect, is folded into that message's count by the library. The session tells it by the
  stamp the patched library leaves on it, and the messages received since it was made keep their count. A
  session restarted since compares the messages a read names with the newest received one the gateway stored,
  and takes any received id for the read when it stored none. Only a chat marked unread by hand (listed with
  `unreadCount` `-1`, by `markUnread` or on the phone) takes a second write, `chatModify` with `markRead: true`,
  which undoes the mark in the account's app state. A message received after the mark puts the count of the chat
  in place of the `-1`, with the messages that were unread before the mark; the session remembers the mark, and
  the read that covers the message undoes it as well. A history chunk says nothing of a mark, and the undo of
  one counts under either spelling of the contact. That write is keyed as the four writes are, but never sent
  without a range: what the phone does with a read mark that names no message is not established. It does not
  change the answer. When WhatsApp refuses it or does not confirm it within the request budget, a warning is
  logged, `POST chats/read` still answers `{"success": true}` for the receipt, and the chat stays marked unread:
  it is listed with `-1`, also where a message's count stood in place of the mark. A write WhatsApp confirms
  only after that budget is replayed by Baileys as a count of `0`, which leaves the messages received after the
  write was made. A write confirmed in time is replayed before the read returns, or while Baileys' event buffer
  still holds it, and the session then keeps the count of a message received after the read reset the counts. A
  mark is kept over a restart as the count is, so a read made after one undoes it too.
- **`setProfileName` / `setProfilePicture` / `deleteProfilePicture` refusals (baileys).**
  whatsapp-web.js raises a `403` for a name change its page says cannot be made (`setDisplayName` resolves
  `false` only then) and for a picture change or removal WhatsApp refuses: both picture writes are sent in the page
  and answered by WhatsApp's status, as the group and profile writes below. The
  Baileys calls resolve with no acceptance signal, so a change WhatsApp declined answers `200`. Only
  `setProfileStatus` is symmetric: neither engine surfaces a refusal for it.
- **`setProfileStatus` (wwjs) needs a WhatsApp Web build that still has `setMyStatus`.** `Client.setStatus` calls
  `setMyStatus` of `WAWebContactStatusBridge`, which WhatsApp Web builds from about mid November 2026 no longer
  export: the About text became a text status that expires (a day by default), set through modules the library
  does not call. The adapter asks the page whether the call exists and answers `501` where it does not, without
  asking WhatsApp. On an earlier build the text is set as before. The gateway does not set the new text status:
  its expiry and its gating by account cannot be settled without a linked account to check against.
- **Group and profile writes (wwjs) answer by WhatsApp's status.** The subject, description, picture, announce,
  locked and member-add-mode writes of a group, the leave, the account's own profile picture and its removal, and the
  invite revoke are sent by the adapter in the page, through the WhatsApp Web job whatsapp-web.js calls, so that the status WhatsApp gave
  decides the answer: 2xx is done, a rate limit, a timeout or a server error (`408`, `423`, `429`, `5xx`) is a `503`
  that changed nothing (member add mode, which is two writes when it sets admins on a group whose link mode is open, can
  have applied the first), and any other code, or the page's own refusal of an account that may not make the change, is a
  `403`. The library reads every such status as `false`, which the adapter used to read as missing admin rights. The announce
  and locked jobs of the current build resolve a response (`SetPropertyResponse*`) where an earlier build rejected a
  status, and the library reads a resolved response as success; the adapter reads the response. A page that cannot
  run the write answers before anything is asked of WhatsApp (see the note on the write jobs below).
  The engines do not classify every status alike on these writes. `408` is a `503` on both. `429` is a `503` on both.
  `423` is a `503` on whatsapp-web.js and a `403` on Baileys, which maps `408` and `429` to a `503` and every other `4xx` to
  a `403`. A `5xx` is a `503` on whatsapp-web.js and is rethrown as it came on Baileys (a `500`). Baileys is left as it
  is: whether WhatsApp sends `423` or a `5xx` to these writes has not been traced on a live account.
  A leave converges: on whatsapp-web.js WhatsApp answers `200` for a group the account has already left. Both libraries
  drop the code it gives for the group, so a refused leave read as done; both adapters read it.
- **Channel writes (wwjs) answer by WhatsApp's status.** The delete, the mute and unmute, and the unsubscription of a
  channel are sent by the adapter in the page, with the lookups, the job and the arguments whatsapp-web.js uses
  (`Client.deleteChannel`, `Channel.mute` and `unmute`, `Client.unsubscribeFromChannel`), so that the status the job
  rejects with decides the answer. Unlike the group writes above, no retryable status promises that nothing was
  changed: `408`, `423`, `429` and `5xx` are all a `503` that says the operation may or may not have been applied, and
  any other status the `403`. The page's Mex client sends a delete or a mute again on a `429` or a `500`, up to four
  attempts in all, and only the error of the last attempt surfaces, so a lost first attempt can be followed by a rate
  limit, an outage or a refusal that hides it. The Mex client also makes a `500` with the text `MexIqError:` of any send
  that fails, a socket that dropped after the request left included, and an IQ error that WhatsApp did answer with a
  `500` carries the same text. The unsubscription job is sent once, and its reply may not have come; a `408` is a
  timeout. A repeat of a delete after such an answer may meet a channel that is gone, which answers `403`, and a repeat
  of an unsubscription may meet a channel that is no longer followed. The library reads that class of error as `false`,
  which the adapter read as a refusal; the Mex subclass that carries the error of a query itself
  (`MexServerStatusCodeError`) was not caught by the library at all and was a bare `500`, and both are answered by
  their status now. What the library answered `false` for without asking WhatsApp, a channel the page does not hold and
  a channel the account owns when it unsubscribes, is still the `403` and sends nothing. The jobs make up a `423` and
  three `500`s themselves: the unsubscription job reports a suspended channel as a `423`, and the delete, the
  unsubscription and the mute and unmute each report an answer of the query that holds nothing as a `500` in their own
  words (`xwa2_newsletter_delete_v2 is null`, `unexpected-null-mex-response`, `unexpected_mex_mutation_response`),
  which is how WhatsApp can refuse an account that may not make the change. None is a status WhatsApp sent or a failure
  to retry, so all are the `403` too, matched by their exact text and status. A page without one of the jobs dies on it
  as the library's call did, and answers a bare `500`. The delete and the unsubscription read the channel through the
  helpers whatsapp-web.js installs in the page (`window.WWebJS`): a page that has `require` and not those helpers is
  reloading, and answers the retryable `409` before anything is asked of WhatsApp. Baileys maps `408` and `429` to a
  `503` and every other `4xx` to a `403`, and rethrows a `5xx` as it came.
- **Refused edits, reactions, pins and deletes.** Both engines refuse what they can judge locally: the target must be
  addressable inside the given chat, and an edit is refused for a message the account did not send, one with no text
  or caption to edit (a location, sticker, poll, contact card or audio), a forwarded one, and one sent more than 20
  minutes ago. WhatsApp acknowledges the last two like any other edit, and recipients drop them. Only whatsapp-web.js
  holds the edit of a channel post to its own rules, 30 days and none of a forwarded post, where Baileys leaves both
  to WhatsApp. whatsapp-web.js also refuses to add a caption to a photo, video or document sent without one, which
  Baileys sends and WhatsApp Web shows. On Baileys the edit of a channel post goes out without the post it quotes and
  without the channel it was forwarded from.
  Past those guards WhatsApp decides on both, and a change is applied to the stored copy and announced
  only once it was accepted. whatsapp-web.js reads what its page answers. WhatsApp Web changes its own copy of a
  message before it sends the edit, and whatsapp-web.js raises its edit event from that copy, so the adapter keeps the
  event of an edit it is sending until the page has answered: an edit the page says it did not send (`503`), or sent
  too late (`403`), is neither stored nor announced. The page keeps the new text all the same, so a history read
  from it shows that text, and a repeat of the edit may raise no event: the event kept back is announced once a
  repeat is sent. With no answer from the page the event of that call is announced, since the edit may have gone
  out, and one kept back earlier stays so until a repeat is reported sent. The page does not tell whose edit an
  event is, so the adapter sends one edit of a message at a time, and an edit of the same message made on another
  device meanwhile is taken for the one being sent: it is not announced when that one fails.
  Baileys resolves a send as soon as it is written, so the adapter sends the change under an id chosen ahead and waits
  for WhatsApp's acknowledgement of that id: its `error` is a `403`, or a `503` for `408`, `429` and a `5xx`, and no
  acknowledgement within 30 seconds is a `503` that says the change may have been applied. Repeating such a change is
  safe. WhatsApp refuses a change in a group the account has left that way, with the code `401`. Neither adapter
  checks the account's role before a pin. In a chat WhatsApp Web throws a reaction it did not send, which is a `500`;
  for a channel post it answers one, and a vote in a channel poll too: what it does not allow (an emoji the channel
  does not accept) is a `403`, and what WhatsApp did not take, or a post that has no server id yet, a `503`. On
  Baileys the library itself waits for the acknowledgement of an edit, deletion or reaction of a channel message, and
  the adapter answers `403` when WhatsApp refuses it, and `503` when no acknowledgement arrives within a minute (the
  change may have been applied) or, for an edit or a deletion, while an earlier change of that message still awaits
  one (nothing was sent). A deletion or a reaction also answers `503` when the gateway does not hold the post's server
  id, which WhatsApp gives with its acknowledgement of the post (nothing was sent): a post made before the gateway
  kept the id cannot be deleted or reacted to through the API.
- **Scheduled messages (baileys).** WhatsApp delivers a message a contact scheduled ahead of time, sealed, and sends
  its key at the scheduled time. The gateway reports the message then, with its content, and counts the chat unread.
  The sealed copy is kept in the session's auth folder (`scheduled-messages/`) until then, for up to 30 days,
  so a restart in between does not lose it. One scheduled before the session was linked comes with the history sync
  and is kept the same way, and so is one the account scheduled on its phone, which is reported as sent at its time.
- **`deleteMessage` and `starMessage` (wwjs) read what the page answers.** The library raises both as an event that
  returns nothing, so a deletion or a star that failed read as done. The adapter calls the functions behind that event: a
  message WhatsApp Web will not star (`canStarMsg()`) is a `403`, a change that did not go through a `503`. While one of
  them runs in a chat, WhatsApp Web drops the next of the same kind there and answers it with the outcome of the first, so
  the adapter waits for the running one. On a build without those functions the library's own call runs, which cannot
  tell a change that failed.
- **`archiveChat`, `pinChat`, `markUnread` and the labels of a chat (wwjs) answer once the page has stored the change.**
  The library raises these as events too and returns before WhatsApp Web has stored them, and an opposite change asked in
  between was dropped. The adapter waits for the running change and answers the state of the chat, so `false` is a change
  that did not take place. A label is added or taken off by itself, where the library replaces the whole set of the chat,
  and a label change WhatsApp Web did not store is a `503`.
- **Inbound edits and reactions (baileys).** WhatsApp sends a contact's edit, and a reaction in some
  chats, encrypted under the secret of the message it changes. The
  adapter reads them with the stored copy of that message (the session's message store, bounded by
  `BAILEYS_MESSAGE_STORE_LIMIT`), or, when the store holds none, with the secret Baileys keeps of every
  message it was handed, one of the history sync included (`message-secrets.json`, 10,000 messages of a
  session for 30 days). An edit or reaction of a message neither knows is not
  delivered. A message the session sent is held the same way as one it received, and an edit the
  account makes from its own phone is applied under the account's own id, plain or encrypted.
  An encrypted edit of an event or a poll is read only when it arrives together with it.
  whatsapp-web.js receives both already decrypted from WhatsApp Web.
- **Disappearing messages under `STORE_EPHEMERAL_MESSAGES=false` (baileys).** The flag also keeps the adapter's own
  copy of a message received in a disappearing-messages chat out of `baileys_stored_messages`, which has no age limit
  and is part of a backup. Without the copy, a reply to, forward of, edit of, reaction to, star of, pin or unpin of,
  delete of, vote on, button click on or quote of such a message answers `404`, a group read receipt that names one
  leaves it out, an encrypted edit, reaction or poll vote aimed at it is not delivered once the message has been
  processed, and an RSVP to an event it carries is not reported. A plain edit,
  reaction or delete of it is announced as before, and so is a message the account sent or typed on its phone in that
  chat, which keeps its copy, and a status. A redelivery of one is handed to the session again and dropped there.
  Rows written before the flag was turned off stay until the count cap evicts them. While such a message is a chat's
  newest, the chat is listed with an empty `lastMessage`, and its media is not downloaded. whatsapp-web.js has no
  store of its own to govern: WhatsApp Web holds the message until it expires, so `getChatHistory` and the chat
  list's `lastMessage` still return it there.
- **Click-to-WhatsApp ad attribution (`adReferral`) is Baileys only.** Baileys hands over the message's
  `contextInfo`, whose `externalAdReply` and `conversionSource` fields the adapter maps to `adReferral` on the first
  message a contact sends from a Meta ad or a promoted Facebook post (`sourceType` `post`). whatsapp-web.js 1.34.8
  exposes no such field on `Message` (0 hits for `externalAdReply`, `ctwa` or `conversionSource` in `src/` and
  `index.d.ts`), so on that engine the field is absent.
- **Messages of an AI agent (`isAiGenerated`).** Both engines flag a message WhatsApp marks as written by the AI
  agent of a business (Meta's Business AI), received or own. The mark was read from WhatsApp Web's scripts and not seen
  on a live session. Baileys takes it from the stanza or from the phone's record of the message (🔧²⁶), on an own
  message without looking at the recipient: whether WhatsApp also marks what a person sends to a business that runs the
  agent is not known. WhatsApp Web keeps the mark as `bizBotType`, and puts the same one on what it sends itself to
  such a business, such as a message forwarded through the API. So whatsapp-web.js looks the recipient of a marked own
  message up, and leaves the flag off when that is a business that runs the agent or one whose profile WhatsApp Web
  does not give, or when the lookup fails. The chat history judges by the profile at the time of the call: a message the
  account forwarded to a business that has switched its agent off since can come back with `isAiGenerated: true`, though
  its live `message.sent` had no flag. The mark of another company's automation (`biz_bot="3"`, `biz_3p`) is not passed
  on: WhatsApp shows no label on such a message.
- **Inbound poll votes (`poll.vote`).** The Baileys adapter reads a vote itself,
  with the library's `decryptPollVote` and the secret of the poll creation message in the session's
  message store (`BAILEYS_MESSAGE_STORE_LIMIT`), and names the selected options by the hashes the
  vote carries: the SHA-256 of the text, in every kind of poll.
  The account's own vote, from its phone or through `votePoll`, is reported like any other. A vote is
  not reported when its poll is no longer in the store, when it does not authenticate against that poll,
  when it names an option the poll does not have, or when it arrives in another chat than its poll
  (aside from a 1:1 vote on the account's own broadcast-list poll).
  A cleared vote that authenticates is reported with `selectedOptions: []`. Both engines cap
  `selectedOptions` at 32 entries and option texts and `pollName` at 1024 characters, matching
  inbound poll creation messages. Votes cast before the store held the poll are not backfilled.
  whatsapp-web.js receives votes already decrypted from WhatsApp Web.
- **`votePoll`.** Both engines match the options by their texts, leave out a text the poll does not offer, and answer
  `400` with the texts it does offer when none matches. whatsapp-web.js hands them to `Message.vote`, or in a channel to
  the page's own function. Baileys encrypts the vote with the secret the poll came with (`sendMessage` with `pollVote`),
  so the poll has to be in the message store: one of a history sync, or one past `BAILEYS_MESSAGE_STORE_LIMIT`, answers
  `404`. The vote is through, and reported as `poll.vote`, once WhatsApp acknowledged it, as any other change is. The
  library votes in one-to-one chats and groups only, and a poll in a channel, a status or a broadcast list answers
  `501`; one received from the broadcast list of a contact is voted on in the chat with that contact. More options than
  the poll lets a voter select answer `400`, where the library would send them all. The options are those the poll was
  posted with: one a member added later is not known to the gateway, so a vote for it answers `400` too, and one an edit
  of the poll removed still is, so a vote for it goes out and counts for nothing. On both engines a vote in a chat or a
  group on a poll that has ended answers `400`: WhatsApp Web sends none, and the Baileys library would.
- **`muteChat` addressing.** whatsapp-web.js resolves the chat before writing and answers `400` for a
  chatId it cannot resolve. Baileys keys the app-state patch to the id the session holds the chat under
  (the LID of a LID-migrated contact) and answers `200` for a chat it has never seen. A phone-number
  chatId for a chat held under a LID is confirmed first, through the persisted mapping or the USync
  query, and answers `400` when neither pairs the two. `pinChat` splits the same way. Either engine
  answers `400` for a malformed chatId (API specification, section 6.1).
- **`getChannelById` reach and payload.** Baileys resolves any channel by JID
  (`newsletterMetadata('jid', …)`), including one the account does not follow. whatsapp-web.js 1.34.x
  exposes no per-id lookup, so the adapter scans the subscribed-channel list and returns `null` (a
  `404`) for every channel the account is not subscribed to. The `Channel` payload differs too:
  Baileys fills `inviteCode`, `subscriberCount`, `verified` and `createdAt` from the newsletter metadata, while
  whatsapp-web.js fills none of them (its `Channel` keeps that data only inside `channelMetadata`, which the adapter
  does not read), so a channel there carries `id`, `name` and `description`. Neither
  engine fills `picture`: WhatsApp reports the channel picture as a media path, not a URL.
- **`starMessage` (baileys).** Needs the stored key's `fromMe` — the same id means different
  messages depending on direction.
- **The membership writes answer person by person.** `addParticipants`, `removeParticipants`, `promoteParticipants`,
  `demoteParticipants` and the two answers to join requests report the code WhatsApp gave each person in the HTTP
  `results` field, on both engines, by the id the caller named them by. Baileys knows only the ids in the answer, so
  somebody WhatsApp answers for under another number than the one given comes last there, by that number. A batch in
  which nobody got through is a `403`, whether WhatsApp turned everybody down or nobody could be asked about. A `421`
  is not a refusal: an account that is no admin added the person to a group that approves who joins, so WhatsApp made
  a join request for them. A request WhatsApp refused as a
  whole is a `503` for a rate limit or a timeout, on whatsapp-web.js also for a server error, else a `403`. Two kinds
  of people are left out of the request, because WhatsApp can refuse all of it for one of them: somebody an add names
  by a LID whose phone number the session does not know, a `400` of their own, and somebody who has no join request
  pending, a `404` of their own, for which Baileys lists the pending requests first. The request goes by the number,
  so it brings in whoever holds that number: Baileys takes the number of a LID only as WhatsApp reported it, not one
  that was only looked up nor one it reported for another LID too, and whatsapp-web.js leaves out a LID whose number
  the page or WhatsApp names another LID for. A pair that went stale with nothing reported since still counts. On
  Baileys an answer that names another LID than the one given is not counted as that person's, and a person WhatsApp
  said nothing of is an entry without a `status`, unless the list holds an answer under an id nobody was named by.
  The same holds for join requests: a request listed under another LID is not taken for that of the LID named, and
  a LID whose number Baileys does not take is asked about as given, as one with no number known always was. On
  whatsapp-web.js the adapter sends the requests in the page, with the jobs WhatsApp Web itself uses, and names
  everybody in one request, as Baileys does. The library sent an add and an answer to a join request person by person,
  and WhatsApp refuses (`429`) adds that closely follow each other, so only the first people were added. It also
  reported every member it had found as removed, promoted or demoted, turned the refusal of an add into a `400`,
  answered an approval that failed half way with an empty list, and let no account add people that is no admin, not
  even where the group lets every member add. A person already promoted or demoted counts as done, also when WhatsApp
  refuses the change of the others, and one without a `status` is one WhatsApp said nothing of. A participant whose
  privacy settings allow joining only by invitation (code `403`) is answered differently: whatsapp-web.js sends that
  person a private group invite message when WhatsApp allows one and the adapter reports `success: true` with a
  message saying the invite was sent once it went out (otherwise `success: false, status: 403`), while Baileys sends
  nothing and reports `success: false, status: 403`. The invite is sent through `sendGroupInviteMessage` of
  `WAWebChatSendMessages`, which the WhatsApp Web build the gateway selects today no longer exports (the function
  moved and takes one options object, where the library passes positional arguments), so there the participant is
  reported as `success: false, status: 403` as well.
- **`createGroup` (wwjs) loads the New group bundle and runs the create job itself.** On WhatsApp Web
  `2.3000.1056699981` `WAWebGroupCreateJob` is defined only once the bundle of the New group screen
  (`WAWebNewGroupFlowLoadable`) has loaded, so a page without it loads that bundle in the page, bounded at ten
  seconds, before anything is asked of WhatsApp. A load that fails or stays pending is the retryable `503`, marked as
  nothing sent, so a paced create gives its budget back; a build without that loadable, or a bundle that defines no
  such job, answers `501`. The adapter then calls the job in the page, not `Client.createGroup`. The library hands the
  job its `announce` and `restrict` options reversed, so a group it creates lets only admins write and edit the group
  info; one the adapter creates is open to its members, as one Baileys creates is. A person named by a LID goes out by
  the phone number behind it, where the library sent the LID as if it were the number, and one whose number the
  session does not know, or the page or WhatsApp names another LID for, is left out. Baileys names the person by the
  number WhatsApp reported for that LID and no other, or else by the LID. A participant whose privacy refuses the add
  is left out and not invited, as on Baileys, and `participantsCount` counts the members WhatsApp added, the account
  included. A refusal is a `403` and a rate limit (`423`, `429`) a `503`; neither created a group, so a keyed create
  frees its `Idempotency-Key`. A timeout or a server error (`408`, `5xx`) is a `500`, as a dead page is, since the
  group may exist. Measured live for #2186: the group was created with its participant added.
- **`forwardMessage`, `createCallLink`, `setProfileName` and `deleteStatus` (wwjs) load the bundle of a screen.** On
  WhatsApp Web `2.3000.1059955095` the page defines the function the library calls for each of them only once the bundle
  of the screen that uses it has loaded: `forwardMessages` of `WAWebChatForwardMessage` with the forward screen
  (`WAWebForwardMessageFlowLoadable`), `createEventCallLink` of `WAWebGenerateEventCallLink` with the screen that creates
  an event (`WAWebEventsCreateEventModalFlowLoadable`), `setPushname` of `WAWebSetPushnameConnAction` with the profile
  drawer (`WAWebProfileDrawerLoadable`) and `sendStatusRevokeMsgAction` of `WAWebRevokeStatusAction` with the status
  drawer (`WAWebStatusDrawerFlowLoadable`). On a page where nobody opened that screen the library's call died with a
  `TypeError` and the route answered a bare `500`. The adapter loads the bundle in the page first, bounded at ten
  seconds and before anything is asked of WhatsApp. A load that fails or stays pending is the retryable `503`, marked as
  nothing sent, so a keyed forward frees its `Idempotency-Key`; a build without that loadable, or a bundle that defines
  no such function, answers `501`. What the library answers before it needs the function does not depend on the
  bundle: a deletion that finds no such status keeps its `200`, a contact's status its `403`, and an account that may not
  change its name its `403`. WhatsApp Web also resolves a status deletion that did not go through, with a code such as
  `ERROR_UNKNOWN`, which the library passes on and the route answered with a `200`: it is a `503`. A forward that failed
  resolves too: when the chat holds no copy afterwards, nothing was sent, and the answer is a `500` `ENGINE_PAGE_ERROR`.
- **`deleteStatus` (wwjs) of a status posted before the session was linked.** WhatsApp Web sends the revoke to the
  receivers it has on record for the post, and of a post it read from the history it knows only those who viewed it, so
  the status stayed with everyone else. The adapter first has the page record the status audience as it is set now, the
  way WhatsApp Web does for a post of the account's other devices. Somebody removed from that audience since the post, and
  not on record, keeps the status until it expires. A build that cannot record them answers `501` for such a status.
- **`revokeGroupInviteCode` (wwjs) needs a WhatsApp Web build that has the reset job.** The adapter runs the
  job in the page: `resetGroupInviteCode` of `WAWebGroupInviteJob`, where the build keeps it, or of
  `WAWebGroupQueryJob` on a build that still does (the library's own `revokeInvite` reads only the second). Both
  take the same group id, built by `createWid` of `WAWebWidFactory`, and resolve the same `{code}`, and a refusal is the
  `403` as before. On WhatsApp Web `2.3000.1056699981` `WAWebGroupInviteJob` is defined only once the bundle of the
  invite link drawer (`WAWebGroupInviteLinkDrawerLoadable`) has loaded, so a page that answers neither job loads that
  bundle in the page, bounded at ten seconds, and runs the job again; a run that finds no job asked nothing of
  WhatsApp, so the second cannot rotate the code twice. A load that fails or stays pending past the bound is the
  retryable `503`, again before anything is asked of WhatsApp. A build without that loadable, a bundle that defines
  neither job, or a build without the factory answers `501` before anything is asked of WhatsApp, so the current code
  stays valid.
- **The group and profile writes (wwjs) need a WhatsApp Web build that has the job each one sends.** The subject and
  description go through `WAWebGroupModifyInfoJob` (the description also takes its id from `WARandomHex`), the group and
  profile picture through `sendSetPicture` of `WAWebContactProfilePicThumbBridge`, and the announce, locked and member
  add mode settings through `setGroupProperty` of `WAWebSetPropertyGroupAction`, and the leave through
  `WAWebExitGroupAction`, all with the group or account id built by `WAWebWidFactory`. A build without one answers `501` before anything is asked of WhatsApp. These writes used to fall
  back to the library's own call, which reads the same modules, so there it died in the page with a `TypeError` and the
  route answered a bare `500`. A page into which whatsapp-web.js has not installed its helpers (`window.WWebJS`, with
  `getChat` for the description, the settings and the leave and `cropAndResizeImage` for a picture) is a page that is reloading, and
  answers the retryable `409` whichever job it lacks. Every job exists on every build examined.
- **`getGroupInviteCode` (wwjs) needs a WhatsApp Web build that has the invite code job.** The adapter reads
  `fetchMexGroupInviteCode` of `WAWebMexFetchGroupInviteCodeJob` in the page and answers by the status WhatsApp gives.
  On WhatsApp Web `2.3000.1056699981` that module is defined only once the bundle of the invite link drawer
  (`WAWebGroupInviteLinkDrawerLoadable`) has loaded, so a page with no such job loads the bundle in the page, bounded at
  ten seconds, and reads again; a load that fails or stays pending past the bound is the retryable `503`, before
  anything is asked of WhatsApp. A page that still has no such job, because the build has no such loadable or the
  bundle defines none, runs the library's own `getInviteCode`, which reads the same module, so where that call fails
  for want of the job (the module answers `undefined`, lacks the call, or is not defined) the answer is `501`, before
  anything is asked of WhatsApp, where it was a bare `500`. A reload during the read is the retryable `409`.
- **`joinGroupViaInviteCode` (wwjs) needs a WhatsApp Web build that has the join job.** The adapter runs
  `joinGroupViaInvite` of `WAWebGroupInviteJob` in the page, calling it with the invite code alone as
  `Client.acceptInvite` does. That job is defined only once the bundle of the invite link drawer
  (`WAWebGroupInviteLinkDrawerLoadable`) has loaded on WhatsApp Web `2.3000.1056699981`, so a page with no such job
  loads the bundle in the page, bounded at ten seconds, and runs the join again; a run that finds no job asked nothing
  of WhatsApp, so the second cannot join twice. A load that fails or stays pending past the bound is the retryable
  `503`, before anything is asked of WhatsApp. A build without that loadable, or a bundle that defines no such job,
  answers `501`, before anything is asked of WhatsApp. The library's own call died in the page there, which the adapter
  read as a refused invite and answered `400`, so a valid link was reported as bad. A refused invite is still the `400`.
  A group that has an admin approve new members answers the join with a request, which the job reports as an unexpected
  response: the adapter tells it apart in the page and says that a request to join was sent and the account has not
  joined, still as a `400`, where it said the invite was invalid. Baileys reads the same answer as no group id, so it
  still answers the invalid-invite text. The status the job rejects with is read in the page too: a timeout, a rate
  limit or a server error (`408`, `423`, `429`, `5xx`) joined nothing and is the retryable `503`, where every status was
  the `400`, and any other status is the `400`. Baileys answers `503` for `408` and `429`, reads every other `4xx`,
  `423` included, as the invalid invite, and rethrows a `5xx` as it came (a `500`).
- **`getGroupJoinInfo` (wwjs) answers by WhatsApp's status.** The preview runs `queryGroupInvite` of `WAWebGroupQueryJob`
  in the page, as `Client.getInviteInfo` calls it, so that the status the job rejects with decides the answer: a timeout,
  a rate limit or a server error (`408`, `423`, `429`, `5xx`) is the retryable `503`, and any other status the `404` of an
  unknown invite, where every rejection was the `404`. The Mex job that a build runs in place of the IQ job makes up a
  `500` with no text at all when its query answers no group and no error: that is no status WhatsApp sent but an answer
  that holds no group, so it is the `404`, and a `500` with a text is the retryable `503`. Whether a revoked or unknown
  link reaches the page as that answer has not been observed on a live account. Baileys answers `503` for `408` and
  `429`, `404` for every other `4xx`, and
  rethrows a `5xx` as it came (a `500`). The adapter looks the job up first, as the revoke does: a build whose
  `WAWebGroupQueryJob` has no `queryGroupInvite` answers `501` before anything is asked of WhatsApp, where the
  library's call died in the page and every code, valid ones included, was the `404` of an unknown invite.
- **`deleteGroupPicture` and `deleteProfilePicture` (wwjs) need a WhatsApp Web build that has the picture delete job.**
  The adapter sends `requestDeletePicture` of `WAWebContactProfilePicThumbBridge` in the page, with the group id (or the
  account's own) built by `WAWebWidFactory`, and answers `501` where either is missing, before anything is asked of
  WhatsApp, where it would have been a bare `500`. Both exist on every build examined. The account's own removal used
  to run the library's `deleteProfilePicture`, which sends the same request only when the page's own copy of the
  picture allows it and reads every status as `false`; it now sends it whatever that copy says, as the group removal
  does, so a repeat is the same request. WhatsApp answering `200` for an account with no picture left, as it does for a
  group with none, has not been observed on an account.
- **`createChannel` (wwjs) answers by WhatsApp's status.** The adapter runs the calls of `Client.createChannel` in the
  page, because the library turns one form of a status into a fixed text and lets the other through as a bare `500`.
  The page sends the create up to four times on a `429` or a `500` and gives only the last answer, so a timeout, a rate
  limit or a server error (`408`, `423`, `429`, `5xx`) does not say that no channel was made: it is a `500`, not a `503`,
  since a client that repeats a `503` could make a second one.
  Any other status is a `403`, and so is an account that may not create channels, before anything is asked of WhatsApp.
  Baileys sends the create once and answers `503` for a `429`, a `500` for a `408` or a `5xx` and a `403` for the rest.
- **`getProfilePicture` (wwjs) tells an unanswered lookup from no picture.** The bridge WhatsApp Web asks through answers
  every status as a record. A record with an empty tag is a contact without a picture, or one that hides it from this
  account, and the answer is a `null` url; one marked stale with neither a tag nor a time is a lookup WhatsApp did not
  answer (a rate limit, a server error), which is a `503` as on Baileys. The library reads the address alone, so both were
  `null`.
- **`pinMessage` / `unpinMessage` (wwjs) need a WhatsApp Web build whose pin sender the adapter can call.** whatsapp-web.js
  calls `sendPinInChatMsg` of `WAWebSendPinMessageAction` with three positional arguments, which the builds up to
  `2.3000.1050403604` (15 October 2026) declare; the later builds checked (from `2.3000.1052565782`, 1 November, to the
  newest examined) take one options object instead, so the library's call died inside the page and both routes answered a
  bare `500`. The adapter asks the page which shape the sender has, calls it the way the build takes it (the page's own
  pin type and duration option, nothing of the page replaced), and leaves the call to the library on a build whose sender
  still takes positional arguments. A build with neither shape, or without the pin type, the duration mapper or the message
  collection, answers `501` before anything is sent. A send that did not go through is the `403` as before. The sender
  throws the same error for every send the page recorded as failed, a refusal, a rate limit and a timeout alike, and keeps
  nothing of why, so none of them can be told from the others and a rate limit of the send is a `403` too. Two failures
  come before the result of the send and are answered: a chat with a contact the account blocked, which the page refuses
  before it sends, is a `403` (it was a bare `500`), and the read of the group's metadata that the sender makes first,
  which WhatsApp Web repeats after a reconnect, is answered by the status it rejects with, the retryable `503` for `408`,
  `423`, `429` and `5xx` and a `403` for any other. The options call follows what the page's own pin dialog sends and has
  been run offline against the page's modules, not yet on a linked account.
- **Group owner and group event ids (wwjs).** whatsapp-web.js folds a group's participant list to the phone
  dialect, but the group `owner` (`getGroupInfo`, `getGroupJoinInfo`) and the actor and participant ids of group
  events reach the adapter as WhatsApp Web holds them, which on a LID-addressed group is `<lid>@lid` even when the
  phone is known. Baileys answers the phone form wherever it knows the phone (`ownerPn`, `authorPn`, a learned
  mapping).
- **`setGroupMemberAddMode` read side.** The engines disagree (Baileys boolean
  `memberAddMode`, wwjs raw WhatsApp strings — and wwjs's own type declares the opposite sense);
  both are normalized to `'all'|'admins'` at the adapter.
- **`deleteContact` addressing.** wwjs addresses by phone number
  (`deleteAddressbookContact`), Baileys by JID (`removeContact`) — the adapter converts.
- **`deleteMessage` (baileys, `forEveryone=false`).** Wired via `chatModify({deleteForMe})`.
  `forEveryone=true` on a message the account cannot revoke (not its own, and not in a group or a channel
  it administers, or, outside a channel, sent more than 2.5 days ago) falls back to that same delete-for-me,
  as whatsapp-web.js does. Recipients ignore such a revoke, so sending it would report a deletion that never
  happened. How old a channel post may be is left to WhatsApp.
  When the group's member list shows no row the gateway can identify as the account, admin status is
  unknown and the revoke is still sent.
- **Group sends (baileys) reuse the group's participant list.** Rather than query it for every
  message, the adapter keeps each group's list for `BAILEYS_GROUP_METADATA_CACHE_TTL_MS` (default 5
  minutes; `0` queries for every send, and for the first receipt of every group message the account
  sent, whose roster the delivered and read acks are judged against). A membership or settings event
  for the group, a refresh of the all-groups listing (Baileys runs one on its own and `GET /groups`
  another), a write to it through the API, and every reconnect drop the cached list early. A member
  added without the adapter receiving the event gets the group's messages once the entry expires or
  its client asks for a retry, which reads the group again, once per cached list, before it refuses
  somebody the message was not sent to. The same list backs the check of a member's delete of another
  member's message: with `0`, the delete of a settled message that is not provably the member's own
  makes one query (up to the 30 second query budget), and a delete of a message still being processed
  or stored is decided from the cached list alone and let through when it holds none. whatsapp-web.js
  has no counterpart: the page keeps the member list itself.
- **Baileys auth-store message secrets, event-buffer flush, and confirmed-only LID routing.**
  Message secrets (`message-secret` auth keys) are consolidated into a single bounded
  `message-secrets.json` per session (default 10,000-entry LRU / 30-day TTL), rewritten at most
  every 15 minutes and on stop, drain and the next connect; on startup, any legacy
  `message-secret-*.json` files are migrated into it and unlinked after it is written safely, a
  volume that refuses those writes no longer fails the connect, and a file that cannot be read at
  connect is left for the next connect to read. On transient
  connection closes (excluding intentional close and terminal `401`/`440`/`403`), the adapter
  flushes `sock.ev` before leaving `READY` so buffered offline catch-up messages are not dropped
  when `ev.destroy()` runs; on a stop, a shutdown, a handover, a terminal `440`/`403` and a logout
  WhatsApp did not acknowledge it flushes before its teardown, and every received message, edit,
  reaction and vote the teardown cuts short (not a buffered history sync, which the history path
  drops on the fence), buffered or still being processed, is kept in the recovery journal and read
  by the session's next engine once it is `READY` (up to seven days, within the receive lane's
  bounds); a delete for everyone of a message kept so is kept behind it, and a message deleted
  before the teardown cut it is not kept; a `401` or a completed logout keeps nothing. Chat-state
  routing and deletion marks resolve `@lid` to phone only through confirmed/reported mappings
  (`resolveConfirmedPhone`), keeping unreported display-only pairs strictly for display.
- **whatsapp-web.js group filtering, inbound media bounds, and IndexedDB startup logging.**
  `getGroups` leaves out a group whose loaded roster is empty, or is complete and names none of the
  account's ids while the account's id is known in every form the roster uses (phone and lid); any
  other group is listed, with `isAdmin` absent when the account is not found in its roster (matching
  Baileys `groupFetchAllParticipating` for every left group it can prove, and keeping groups whose
  metadata has not loaded yet). A community's own group that has not ended is left out only
  on an empty roster, since its roster names the community's admins and not its members, and
  a group WhatsApp Web marks as ended (WhatsApp answered that it no longer exists; its chat
  is kept with the roster it last had) is left out whatever that roster holds. WhatsApp Web
  sets that mark on a `404` to its group query and not on the `403` of a group the account
  merely left. `getGroupInfo` still reads a left or ended group, where Baileys answers
  `404`, and reports `isReadOnly: true` for an ended one, community or not, and for any
  other group whose roster passes the same test, a community's own group on an empty roster
  included. Inbound media downloads fetch directly first under
  `MEDIA_DOWNLOAD_MAX_BYTES` and `MEDIA_DOWNLOAD_TIMEOUT_MS` (passing an `AbortController` signal
  and `onProgress` cap to `downloadAndMaybeDecrypt`, measuring decrypted bytes before base64
  encoding so over-cap payloads never reach Node, and releasing the caller at
  `MEDIA_DOWNLOAD_TIMEOUT_MS`); WhatsApp Web's own `msg.downloadMedia()` resolve step runs only as
  a fallback after a failed fetch for media the page had not resolved, and for a file asked for whose
  address expired, whatever the page took it for (at most `INBOUND_MEDIA_CONCURRENCY` active steps on
  the page at once, and one for a file asked for), has no size bound or abort signal of its own, and
  holds its download slot until it settles. Transfers use an explicit MMS
  media-type allow-list (falling back to interactive header/mimetype extraction for composite types
  such as `hsm`, `buttons`, and `template`), expose outcome counts via
  `openwa_inbound_media_downloads_total{outcome=...}`, and emit a once-per-WhatsApp-Web-build
  warning summary when download errors occur. At each `initialize()`, the adapter emits a
  structured `idb_backend_selected` log line reporting whether Chromium launched with
  `leveldb_stage`, `legacy_sqlite`, or `custom_args`.
- **The file of an older message (`findMessageMedia`) is looked for in different places.** Both engines find the
  message by its id, refuse a file declared over `MEDIA_DOWNLOAD_MAX_BYTES` before anything is downloaded, ask the
  phone once to upload a file WhatsApp has dropped from its servers, and answer each outcome with an error of its own.
  whatsapp-web.js asks WhatsApp Web through `Client.getMessageById`, which reads its database for a message that is not
  loaded, so one of a history sync is found, and one beyond the 600 newest entries of its chat. Baileys reads the
  session's message store, as every action on a message does: the newest `BAILEYS_MESSAGE_STORE_LIMIT` messages the
  session received or sent. A message of a history sync never enters that store, so its file answers `404` there.

## 29.8 Snapshot summary

Recomputed from `engine-capability-matrix.ts`, `upstream-surface.snapshot.json`, and a scan of the
adapter sources — re-derive the same way when anything changes:

- **122** interface methods → **244** adapter cells: **212 ✅** / **32 ❌** (2 adapter-gaps, 30
  library-limitations, 0 uncertain), spanning **31** methods.
- Of the 212 ✅ cells, **7 wwjs cells carry an explicit patch dependency** (4 × 🔧² status send,
  1 × 🔧³ channel link preview, 1 × 🔧⁴ ready-sync (`initialize`, which also needs 🔧¹⁸), 1 × 🔧¹⁸
  signed-out login page (`requestPairingCode`)) and no baileys cell does;
  neither column carries a column-wide patch, and five
  cross-cutting Baileys patches (🔧¹² pairing guards, 🔧¹⁵ status stanza ack, 🔧¹⁶ event buffer merges, 🔧²³ receipts,
  🔧²⁶ AI agent mark)
  apply across sessions rather than to single interface rows.
- REST caller's view: **93** engine-neutral (91 + 2 store-backed status reads), **19** Baileys-only,
  **9** wwjs-only; `sendCatalog` (unavailable on both engines) is not exposed; four of the 93
  (`probeLiveness`, `getPhoneNumber`, `getPushName`, `checkNumberExists`) are ⚙️ internal and have no route.
- Full engine inventory (29.5), split by the exposure legend rather than lumped: Baileys **185**
  socket methods — 50 wired into interface methods, 8 internal wiring, 39 plumbing, **88 ❌ not
  exposed** (incl. the whole 23-method community cluster); wwjs **81** Client methods: 31 wired,
  4 internal wiring, 1 class plumbing, **45 ❌ not exposed** (25 real capabilities, 12 served in-page
  by an adapter page function, and 8 session/transport settings that are not WhatsApp capabilities).
  The backlog is the ❌ rows minus those 12 and those 8 settings; 🔩 plumbing is correctly never exposed.
- Events: Baileys **36** (18 consumed / 18 dropped), wwjs **31** (20 consumed / 11 dropped).
- **0** capabilities in 29.5.3: every capability with first-class symbols on both libraries is
  either wired or classified with evidence. Some are Baileys-only despite typed whatsapp-web.js
  symbols: `demoteChannelAdmin`, whose page function WhatsApp Web no longer provides;
  `transferChannelOwnership`, whose page function rejects locally against a subscriber list it
  cannot repopulate; and `rejectCall`, whose `Call.reject()` resolves while the caller's phone
  keeps ringing (all in 29.6.2). Each answers 501 on wwjs. `.d.ts` presence is not capability, and
  only a live call distinguishes the two.
- **17** install-time patches (9 whatsapp-web.js + 8 Baileys), all exact and self-disabling.
- **0 phantom-support rows** — every `not-available` cell throws at the adapter boundary.
- Remaining adapter-gaps (fixable in this repo, ranked): **#1** `getChannelMessages` (Baileys —
  fetch is one line, `BinaryNode`→`ChannelMessage` parser is the work); **#2** `subscribeToChannel`
  (wwjs — two-step `getChannelByInviteCode` → `subscribeToChannel`, needs live verification).

### Baileys 7.3.1 upgrade review

- `forgetGroupSenderKey` is an internal retry/session repair primitive. Not exposed via the API.
- `groupAllowAdminReports`, `groupFetchAdminReports` and `groupReportMessageToAdmins` are new group moderation operations. Deferred: they require independent authorization, DTOs and engine verification.
- Native-flow send is wired only for validated quick reply, copy code and HTTPS link. No arbitrary raw native flow; WhatsApp Web rendering varies. The 7.3.1 upstream history inflation limit replaces the retired history-size patch. The remaining pairing, event-buffer and receipts protections remain applied.
