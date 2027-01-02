# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Baileys: the four status posts take a `groupId` and post to that group as a group status, which
  `DELETE /api/sessions/{sessionId}/status/{id}` takes down again. The post waits for WhatsApp to accept it, and answers
  `403` when it is refused. whatsapp-web.js cannot post one and answers `501`. The SDK request types carry the field.
  Thanks @mi3lix9.

### Fixed

- Baileys: the chat list no longer shows a name a contact was renamed from or deleted with when the number behind the
  chat is learned later, or when a later part of the history sync brings that name again.
- Baileys: a chat held under a privacy id is no longer listed by the masked phone number WhatsApp sends for it once the
  number is known, and that masked number is no longer reported as the `pushName` of the contact.
- whatsapp-web.js: editing a message to a text or caption with a link works for an account that has link previews turned
  off in its privacy settings, and when WhatsApp Web fails to look the preview up. `POST /api/sessions/:sessionId/messages/edit`
  answered with an error then, and the message kept its old text. An edit no longer looks up a preview; the one
  it found never reached the message. Thanks @Asadulelah.
- whatsapp-web.js: a message deleted for everyone is cleared in the stored messages, and `message.revoked` names it in
  `revokedId`, also when another message changed on the page just before. The event then came without `revokedId`, and
  the deleted text stayed in `GET /api/sessions/:sessionId/messages`. Thanks @Asadulelah.
- Dashboard: a shared contact with several phones shows the number that is on WhatsApp, where it showed the first one
  listed, such as a landline. Thanks @iskhakovzak.

## [0.43.1] - 2026-12-30

### Added

- SQLite: the space of deleted messages goes back to the disk while the gateway runs, once more than 64 MiB of a
  database file is free. A file created by 0.43.0 or older only reuses it, until `SQLITE_COMPACT_ON_START=true` compacts
  it once at the next start ([#2489](https://github.com/rmyndharis/OpenWA/issues/2489)). Thanks @teguhwin8 for the
  request.
- `GET /api/infra/status` reports the size of the data database (`database.sizeBytes`) and how much of it a compaction
  would give back (`database.reclaimableBytes`). Dashboard > Infrastructure shows both, and the size of the locally
  stored media ([#2489](https://github.com/rmyndharis/OpenWA/issues/2489)). Thanks @teguhwin8 for the request.

### Fixed

- Baileys: the chat list titles a one-to-one chat by the name saved in the address book when there is one, as WhatsApp
  does. It showed the title the chat had when the device was linked, also after the contact was saved, renamed or
  deleted, and the profile name of a saved contact whose chat is held under a privacy id
  ([#2498](https://github.com/rmyndharis/OpenWA/issues/2498)). Thanks @teguhwin8.
- Baileys: a later part of the history sync no longer replaces the `pushName` of a contact with the title of its chat,
  which is often the saved name.
- SQLite: a start that builds an index over several million messages no longer fails with `SQLITE_FULL` under the shipped
  compose file, which caps `/tmp` at 512 MB. SQLite's temporary files go to the folder of the database, unless
  `SQLITE_TMPDIR` or `TMPDIR` is set.
- Bulk: `randomizeDelay` also varies the time between two items when the batch waits for the session's minimum gap or
  hourly cap. The longer wait swallowed the random part, and the items went out evenly spaced
  ([#2492](https://github.com/rmyndharis/OpenWA/issues/2492)). Thanks @7odaifa-ab.
- Bulk: on PostgreSQL, two batches of a session that wait for the minimum gap or the hourly cap no longer wait two
  seconds longer at each turn.
- whatsapp-web.js: a session that shows a QR, or is still initializing, reconnects when WhatsApp Web reloads its page
  and whatsapp-web.js cannot re-inject into it. It kept the QR of the old page until the next reload or a restart.
  Thanks @Asadulelah.

### Dependencies

- Update `@grpc/grpc-js`, which `dockerode` brings along, to 1.14.7
  ([GHSA-f596-whhp-79r4](https://github.com/advisories/GHSA-f596-whhp-79r4)). OpenWA runs no gRPC server, the part the
  advisory is about.

## [0.43.0] - 2026-12-29

### Upgrade notes (behavior changes)

- Baileys: `unreadCount` of a chat counts every message received since the chat was last read, where earlier versions
  gave the count of the last batch, mostly `1`. A client that adds up the values it sees has to take the last one. The
  first start after the upgrade still lists every chat as read.
- Baileys: after a restart, `GET /api/sessions/:sessionId/chats` also lists a chat that has something unread but no
  message the gateway still stores, with `timestamp` `0` and no `lastMessage`.
- The data database gets the column `chat_states.unreadCount`. Before a rollback to 0.42.1, revert that migration with
  the image of 0.43.0, as `docs/14-migration-guide.md` describes. Without that, the counts kept until then come back with
  the next upgrade.

### Added

- Send pacing: an opt-in minimum gap between two sends of a session, set by `SEND_PACING_MIN_GAP_MS` or the session's
  own `config.minGapMs`, with `SEND_PACING_ENABLED` on or off. A send that comes sooner is refused with
  `429 SEND_PACING_LIMITED`, `reason: min_gap` and the rest of the gap in `retryAfterSeconds`; a bulk batch waits for
  the gap instead. The five SDKs carry `minGapMs`
  ([#2384](https://github.com/rmyndharis/OpenWA/issues/2384)). Thanks @tuandtb0801.
- Send pacing: an opt-in hourly cap, set by `SEND_PACING_MAX_PER_HOUR` or the session's own `config.maxPerHour`, with
  `SEND_PACING_ENABLED` on or off. A send past that many of a session in any 60 minutes is refused with
  `429 SEND_PACING_LIMITED`, `reason: hourly_cap` and the wait in `retryAfterSeconds`; a bulk batch waits for its turn
  instead. The five SDKs carry `maxPerHour` ([#2384](https://github.com/rmyndharis/OpenWA/issues/2384)). Thanks
  @7odaifa-ab for the request.
- Baileys: `POST /api/sessions/:sessionId/messages/vote-poll` votes on a poll in a one-to-one chat or a group, and takes
  the vote back with an empty list. It answered `501`, which a poll in a channel still does.

### Changed

- Baileys: `PUT /api/sessions/:sessionId/presence` works right after a link, before the account's push name has synced.
  It answered `409` until then.
- Baileys: `group.update` is also sent when WhatsApp suspends a group or releases it, and when reports to its admins are
  switched on or off, with empty `changes`.
- whatsapp-web.js: a vote in a chat or a group on a poll that has ended answers `400`. WhatsApp Web sends no such vote.
- Baileys: `unreadCount` of a chat is the number of messages received since the chat was last read or cleared, here or on
  the phone. It was that of the last batch, `1` as a rule, and a read on the phone left it.
- Java SDK: the generated records `OpenApiSchemas.UpdateSessionConfigDto` and `SessionConfigResponseDto` take two more
  constructor arguments, `minGapMs` and `maxPerHour`. `SessionConfig` and `UpdateSessionConfigRequest` keep theirs.

### Fixed

- Baileys: the chat list keeps the unread count of a chat, and an unread mark set by hand, when the gateway restarts or
  another node takes the session over. Every chat was listed as read until its next message
  ([#2345](https://github.com/rmyndharis/OpenWA/discussions/2345)). Thanks @marcosilve95 for the report.
- Baileys: a message the phone hands over for one that reached the gateway without its content, as the first one from an
  ad does, counts as unread.
- Baileys: `POST /api/sessions/:sessionId/chats/read` undoes an unread mark set by hand on a chat that has received no
  message, as the one the account has with itself. It answered `success: false` and left the mark.
- Baileys: a chat marked unread through the API is listed so at once. In the first 30 seconds of a connection it could
  take that long, and a read in that time left the mark on the account.
- Baileys: an unread mark set or taken back on the phone is no longer lost when it reaches the gateway in one batch with
  a message, as after a reconnect.
- Baileys: an unread mark taken back on the phone goes from both rows of a contact listed under their number and their
  lid, and a history chunk no longer takes a mark away.
- Baileys: a chat deleted on the phone no longer stays listed when a message the deletion covers, a pin or a timer change
  reaches the gateway after it in one batch, as after a reconnect.
- Baileys: a contact deleted from the address book on the phone leaves `GET /api/sessions/:sessionId/contacts` at once.
  It was listed as saved until the gateway started again.
- Baileys: a vote is reported as `poll.vote` also when the gateway knew the voter or the author of the poll by number or
  by lid alone. It was dropped when the voter's phone had encrypted it for the other id.
- Baileys: an account that asked to appear offline stays so when its push name changes, the first sync of the name after
  a link included. It appeared online until the connection opened again.

### Dependencies

- Update `@whiskeysockets/baileys` to 7.3.1. A send to a large group no longer holds up the other sessions while it is
  encrypted, a message to a chat addressed by a privacy id no longer fetches new encryption keys each time the device
  list is read, the phone shows a device as connected as soon as it is linked, and a chat action WhatsApp takes back, as
  a mute or a deletion, is no longer applied again.

## [0.42.1] - 2026-12-28

### Added

- Chat list: `lastMessageFromMe` tells whether the account sent the message a chat is previewed with, so finding the
  chats that wait for an answer no longer takes a history request per chat. It is absent for a chat with no previewed
  message, and on whatsapp-web.js when the direction cannot be read. Thanks @fariskaya.
- Messages: `isAiGenerated` marks a message that WhatsApp labels "AI", written by the AI agent of a WhatsApp Business
  account. Webhooks, the WebSocket feed, the chat history and the `metadata` of the stored message carry it.
  Thanks @Genereux-akotenou for the report.
- Messages: `POST /api/sessions/:sessionId/messages/:chatId/:messageId/media` fetches the file of an older message from
  WhatsApp and stores it with the message, and the download button of the Dashboard uses it. Thanks @deependhulla for
  the report.
- Messages: a failed result of a bulk send carries `error.outcomeUnknown: true` when its message may have gone out all
  the same, as after a timeout, so a retry of the failed ones can leave it out.
- Dashboard: an Auto Reply page lists the automation rules of a session, and creates, edits, pauses and deletes them.
  Thanks @Sandeepsharmawagle.
- Dashboard: a button in the chat composer lists the saved templates with a search, and inserts the one picked at the
  caret. Thanks @Sandeepsharmawagle.
- Dashboard: the bulk mode of Message Tester shows what became of every recipient, inserts a saved template, and offers
  a random delay and a stop at the first failure. Thanks @Sandeepsharmawagle.

### Fixed

- whatsapp-web.js: in the chat history, an own message whose author is a device of the account carries the account's
  contact fields. The lookup asked for the device and failed, with a warning in the log on every history read that held
  such a message. Thanks @fariskaya.
- whatsapp-web.js: the `author` of an own message, and the `senderId` of its edit, name the account. Where WhatsApp Web
  recorded one of the account's devices as the author (`<lid>:<n>@lid`), the chat history, `message.sent` and
  `message.edited` carried the device.
- whatsapp-web.js: `from` and `to` of a message name the account where WhatsApp Web recorded one of its devices as the
  account's end. The chat history and the message events, `message.revoked` included, carried the device id.
- Dashboard: a deleted message that the chat history lists under the id of its delete notice is drawn once where its
  stored row names the sender by another id (a lid beside a phone number): an own message in any chat, and either
  party's in a one-to-one chat.
- Contacts: the profile picture of WhatsApp's own account (`0@c.us`) is answered as none at once. WhatsApp answers no
  lookup for it, so the request ended in `503` after 30 seconds on Baileys and 180 on whatsapp-web.js, and a batch
  lookup that named it took 8 seconds and left out the ids of the later chunks.
- whatsapp-web.js: a profile picture lookup WhatsApp does not answer, as for an id no account has, is given up after
  30 seconds and answered `503`, or after 60 for a phone number that is asked once more by its privacy id. It was held
  until the page call's own limit, 180 seconds by default.
- Baileys: a profile picture lookup for a malformed id, such as a number written with a leading 0 instead of its
  country code (`08123456789@c.us`), one written with a `+`, or `0@lid`, answers `400` at once, as on
  whatsapp-web.js. WhatsApp left most such lookups unanswered, so the request ended in `503` after 30 seconds; a
  privacy id of more than 15 digits answered `null`. A batch lookup answers that id `null`.
- Baileys: a route that names a group answers `400` at once for a malformed group id, such as `0@g.us`, as on
  whatsapp-web.js. The group's info, settings, membership requests, invite code and picture ended in `503` after 30
  seconds.
- Baileys: a send to a malformed group id answers `400` and sends nothing, as on whatsapp-web.js. It first asked
  WhatsApp for the group's members, a query WhatsApp leaves unanswered for such an id.
- Baileys: a send to a number with its country code written with anything but digits (`+628123456789@c.us`,
  `62-812-3456-789@c.us`) answers `400` and sends nothing, as on whatsapp-web.js. A lookup WhatsApp left unanswered
  held a text send to such an id for 60 seconds and ended it in `503`.
- Baileys: a send to a phone id that holds a letter or a sign that is no separator (`0812x3456789@c.us`) answers
  `400` and sends nothing, as on whatsapp-web.js. WhatsApp was asked about its digits alone, which can be another
  number.
- Baileys: the typing indicator answers `400` for a malformed id a send refuses, as on whatsapp-web.js. For a number
  written with a `+` it took 30 seconds and reported success. For a number in national form it is no longer sent.
- Baileys: a presence subscription to a malformed phone id (a leading 0, a `+`) answers `400` at once. It was held
  for a minute and then reported success for a subscription to nobody, or ended in `503` after 30 seconds for an id
  with a `+`. One to a malformed group id answers `400` too.
- Baileys: a send and the typing indicator answer `400` for a malformed privacy, channel or broadcast id and for an id
  on an unknown host, as on whatsapp-web.js, and so does a presence subscription. Each went to WhatsApp as written.
- Baileys: a chat mute, a chat pin, a chat label change and a read receipt answer `400` for a malformed chat id, as on
  whatsapp-web.js. All but a receipt that names no message went to WhatsApp under the id as written.
- Baileys: an unblock, a channel lookup or change, and the participants of a group change, a new group or a membership
  request decision answer `400` for a malformed id, such as a privacy id of more than 15 digits, as on
  whatsapp-web.js. So do the recipients of a status.
- Baileys: a chat mute, pin or label change and a read receipt for messages named by id drop whatever follows a `:` in
  the chat id, as a send does. An id such as `<group>:3@g.us` went to WhatsApp as written.
- Baileys: a read receipt for messages named by id resets the unread count of the chat it reached when the chat id
  carries such a suffix. The count stayed.
- Baileys: the typing indicator and a presence subscription drop whatever follows a `:` in the id of a channel or a
  broadcast list, as a send does.
- Baileys: a send refuses a malformed recipient before it fetches its media, reads the catalog for its product or
  looks up the message named in `quotedMessageId`. It did those first, and answered for the link, the product or the
  quoted message.
- Baileys: an action on a message, and an archive, a clear, a delete or an unread mark of a chat, whose chat id is a
  phone id that is no number with its country code (`08123456789@c.us`) answers without first asking WhatsApp for the
  privacy id of that number, a lookup it leaves unanswered for a number in national form.
- Plugins: `engine.getGroupInfo` answers `null` for an id that is no well-formed group id, without asking WhatsApp.
  On Baileys the call went to WhatsApp, which left it unanswered for 30 seconds; on whatsapp-web.js it threw.
- SQLite: a message sent from the phone is stored `delivered` or `read` when that ack comes while its media is still
  being fetched, on both engines. The ack found no row and was dropped, so the row stayed `sent` until a later ack.
  Thanks @fariskaya for the report.
- Events: the `message.ack` of an own message that is still being fetched, hooked or stored is dispatched after its
  `message.sent`. It went out first, to a webhook that had not been told of the message.
- Baileys: a channel post the account reads on another of its devices keeps its stored status and sends no
  `message.ack`. It was set to `read` and announced as if the account had sent it.
- Baileys: a receipt from one of the account's own devices no longer counts as a recipient's. A message to a broadcast
  list, an own status or a message to oneself could read `delivered` or `read`, with a `message.ack`, once another
  device of the account had received or opened it.
- Baileys: no `message.ack` reports a status below the one the stored message has. A linked device of the account that
  was off confirmed a message as `sent` after it had been `delivered` or `read`, and a refused copy, sent again to one
  device, reported it as `failed`, so whoever keeps the last status saw it go back.
- A message reported as `failed` that reaches its recipient after all moves on to `delivered` and `read`. Its stored
  status, and its mark in an open chat of the dashboard, stayed `failed`, while `message.ack` said otherwise.
- Baileys: the receipts of several recipients that WhatsApp puts into one stanza are read, for a message to a group, a
  status or a broadcast list. They were dropped, so a group message or a status had no `message.receipt` for them, and a
  group message could stay `sent` after all members had received or read it.
- Baileys: a viewer who could not read a status, or its deletion, gets it again. Their phone was answered without the
  key to it, their linked device outside the status, only the first viewer who asked was answered, and nobody after a
  reconnect.
- Baileys: a phone that could not read a message gets it again alone. Its request had the message sent to every device
  of the chat once more, in a group to all of its members.
- Baileys: a device that could not read a reaction, a pin, an edit or a delete for everyone gets it again, as it gets a
  message. As the second device of a contact, or after a reconnect, it got nothing, and a pin or a deletion came in a
  form WhatsApp Web ignores, so a message deleted for everyone could stay readable there.
- Baileys: a message or a status that the account deletes for everyone on another of its devices, or a group admin
  deletes, is no longer sent to a device that asks for it afterwards, and nor is the edit of any message deleted for
  everyone. The library's copy went out, with the text that had been taken back.
- Baileys: a device that asks for a message while its deletion for everyone waits for WhatsApp's answer gets it only if
  WhatsApp turns the deletion down. With no answer it gets nothing, until a restart. The stored copy went out, behind
  the deletion.
- Baileys: an edit, a deletion, a reaction, a pin or a member label is answered as soon as the connection it waits on
  ends. When the session was stopped, or WhatsApp ended the stream with an error, the call took 30 seconds.
- Baileys: a group message or a status is no longer reported as `failed` when WhatsApp refuses the copy sent again to
  one device that asked for it, unless nobody can have it: everybody it went to asked for one, and each was refused.
- whatsapp-web.js: the chat history, the chat list's preview and the events leave out a message scheduled on the phone
  before the session was linked until it is sent. An own one was listed with its text, as if it were already in the chat.
- Baileys: an event or a poll that reaches the gateway together with its own edit carries the time it was sent, and the
  votes on such a poll are read. It carried the time of the edit, and `poll.vote` never came.
- Baileys: a message that reaches the gateway together with its own edit, as after a reconnect, is reported with the
  time it was sent, and `message.edited` follows. It was reported as if sent with the new text at the time of the edit,
  a later encrypted edit of it was not read, and a photo whose caption was edited arrived without its media.
- Baileys: when receipts of an own message arrive together, as after a reconnect, the furthest one counts, and each
  member's of a broadcast list. The last one won, so the `sent` with which the account's own phone confirms a message
  hid a `failed`, or the `delivered` or `read` of its recipient: no `message.ack` told of it and the stored message
  stayed `sent`.
- Baileys: an edit or a reaction that comes while the history sync that brings its message is still being stored
  reaches the stored message and the chat preview, which kept the old text.
- Baileys: a contact's edit, and a reaction in some chats, of a message that only a history sync brought or that the
  message store no longer holds changes that message and is announced. WhatsApp sends both encrypted, and without the
  engine's own copy of the message they could not be read.
- Baileys: with `STORE_EPHEMERAL_MESSAGES=false`, an answer to an event received in a disappearing-messages chat is not
  reported, as documented. It came as an `event.response` to an event that was neither stored nor announced.
- Baileys: an edit that a stop cut short together with its message is handed back after it, whichever was cut first.
  Handed back before it, the edit was announced and then lost from the stored message.
- Baileys: a message deleted for everyone does not come back after a stop that had cut it short, and nor does the text
  of an edit of it. Its delete was announced, and the next start then stored and announced the message with its content.
- Baileys: on PostgreSQL an edit or a reaction of a message that a stop cut short is applied to it again after the
  restart, and announced once more behind it. It was announced, and then lost from the stored message.
- Baileys: a contact's status the database refused is stored and announced once the database answers, also while the
  session is stopped. It waited behind the engine's own copy of it, which is written only while the session runs, and
  was given up after 60 minutes.
- Baileys: an own message that a history sync brings is stored `delivered`, `read` or `failed` where the phone says so.
  Every one was stored `sent`.
- Baileys: a message edited before the account was linked is stored from the history sync, with its latest text and
  `metadata.edited`. It was left out.
- Baileys: a message deleted while the account was not linked is shown as deleted once a history sync reports it. Its
  stored row and the chat preview kept the text.
- Baileys: a message scheduled before the session was linked is reported when it is sent, an own one at most a minute
  early. A contact's never was, and one the account scheduled on its phone was stored at once, as if it had been sent.
- Baileys: a comment on a group message no longer comes out of a history sync as an `unknown` message without text.
- Baileys: the edit and the deletion of a channel post reach the stored message and are announced as `message.edited`
  and `message.revoked`. WhatsApp sends both under the id of the post itself, so an edit was skipped as a repeat of the
  post, or stored as a new one where the session did not have the post, and a deletion was skipped as a message without
  content.
- Baileys: a post the account makes in a channel on its phone or another device is stored as sent and announced as
  `message.sent`, and can be edited and deleted for everyone through the API. It was taken for a received message.
- whatsapp-web.js: a post the account makes in a channel on its phone or another device is stored and announced in that
  channel. It went to the account's chat with itself, where the posts stored so far stay.
- whatsapp-web.js: the log of a call in a group is stored and announced in the group, with the caller as its `author`.
  It went to the chat with the caller, where the logs stored so far stay.
- whatsapp-web.js: a copy of a broadcast list message sent from the phone is stored and announced by the recipient's
  lid, as the rest of the chat is. It could go to the phone number, where the copies stored so far stay.
- Baileys: the owner or an admin of a channel can delete any of its posts for everyone, as on whatsapp-web.js. A delete
  of a post somebody else made answered `200` and left the post in the channel.
- whatsapp-web.js: `message.sent` carries the message an own message quotes, the coordinates of a location and the
  detail of a call, as `message.received` does, and the stored row keeps the quote and the call. A reply written on the
  phone reached webhooks, plugins and the dashboard without its quote. Thanks @fariskaya.
- Sessions: with `AUTO_START_SESSIONS=true`, a session whose engine launch fails at boot is tried again on its reconnect
  backoff, and reads `initializing` with the reason in `lastError` meanwhile. It was tried once more at most, two seconds
  later, so on a host that came up before its network the session stayed `failed` or `disconnected` until someone
  started it. Thanks @fariskaya.
- Dashboard: a session card shows why a launch keeps failing while the session is `initializing`, on a session never
  linked too, and an open page picks the reason up within 30 seconds. It was shown only once the session was `failed`.
- whatsapp-web.js: on SQLite, a message is delivered without its sender's contact fields or the message it quotes
  when WhatsApp Web does not answer for them within `MEDIA_DOWNLOAD_TIMEOUT_MS`, as on PostgreSQL. It was held until
  the page call's own limit, 180 seconds by default.
- whatsapp-web.js: the message list of a channel holds as many posts as `limit` asks for, looking back over the
  channel's newest 500 entries. Deleted posts are left out but counted towards the limit, so a channel that deletes its
  posts answered with few or none.
- whatsapp-web.js: the chat history holds as many messages as `limit` asks for, looking back over up to 500 more entries
  of the chat. Album headers, notices and the other entries it leaves out were counted towards the limit, so a chat with
  many albums answered short.
- whatsapp-web.js: a reply, a forward, a reaction, an edit, a deletion, a pin, a star, a poll vote and the list of a
  message's reactions find the message among the newest 600 entries of its chat. They looked at the newest 100, album
  headers and notices included, so a message the chat history lists could answer `404`. One that only a history with
  `deep=true` reaches still does.
- whatsapp-web.js: a chat or channel history, and the lookup of the message a reply, a reaction or another action names,
  answers the retryable `409` when WhatsApp Web reloads its page meanwhile. It could answer an empty or short list, or
  `404`.
- whatsapp-web.js: an edit, a pin, a vote, a reaction, the reactions or receipts of a message and the deletion of a
  status answer that `409` too when the page reloads under them. They could answer `403`, `404`, an empty list or
  success with nothing done. A vote or a reaction can have gone through before the reload; a repeat changes nothing.
- whatsapp-web.js: the receipts of a message asked for in a group or a channel it is not in answer `404` without a
  request to WhatsApp for that chat. When WhatsApp refused it, they answered `500`.
- whatsapp-web.js: the receipts of a message sent before WhatsApp moved its chat to the contact's lid are found by the
  lid too. They answered `404`: only the phone number found them.
- whatsapp-web.js: such a message is found by the id stored for it, which names the phone number: for its receipts, as
  the `quotedMessageId` of a send, and to answer, forward, react to, vote in, pin, star, edit or delete it. Each
  answered `404`.
- whatsapp-web.js: the stored file of such a message is served by
  `GET /api/sessions/:sessionId/messages/:chatId/:messageId/media` under the id it has now too. It answered `404`:
  only the id it was stored under found the file.
- whatsapp-web.js: the stored copy of such a message follows its acks and an edit or a deletion of it, made in WhatsApp
  or through the API, and a reaction once the gateway knows the phone number of the lid. It kept its text and status.
- whatsapp-web.js: a webhook delivery of such a message still waiting to go out takes an edit or a deletion of it too,
  and waits for one the database refused. It went out with the earlier text.
- whatsapp-web.js: `message.ack`, `poll.vote`, `message.edited` and `message.revoked` of such a message name its chat by
  the lid, as its id does. They named the phone number, so a webhook filter or an API key for the lid missed them. One
  for the phone number misses them while the gateway does not know that the lid belongs to it.
- An edit kept from a database outage no longer replaces a newer edit or a deletion of its message in a webhook
  delivery still waiting to go out.
- A message deleted while an edit of it was still being written no longer gets a `message.edited` after its
  `message.revoked`. It brought the deleted text back.
- whatsapp-web.js: an edit made on the phone right after one through `POST /api/sessions/:sessionId/messages/edit` is
  kept when the request named the message by its key id alone. The gateway stored the text of the request a second
  time over it.
- A plugin that keeps a copy of the messages, as a search index does, no longer keeps the old text of a message that
  was edited or deleted while it was being stored. The change could reach the plugin before the message.
- Dashboard: a chat opened after a reconnect loads the messages it missed also when a new one, or older ones asked for
  before, came in first. Either counted as that load, and a new one took the retry of a failed load from an open chat.
- Dashboard: a chat that loads what it missed during a reconnect while its reader scrolls back for older messages gets
  both. The one asked for last took the place of the other.
- Dashboard: a chat or channel opened while WhatsApp Web reloads its page gets the messages only WhatsApp Web holds
  once the page is back, and one already open keeps them. A chat stayed without them, and a channel showed an error.
- Dashboard: a chat read while a message was still being sent shows it once, with its outcome. It appeared twice, and
  one of the two stayed pending until the thread was read again.
- Dashboard: a chat stays where its reader is, and opens again at the message they left, when a late history or a
  refresh changes what is above. It moved by as much, and one at the newest message no longer followed the next.
- Dashboard: a chat cleared while its reader is further back shows the messages that come next. They stayed below the
  fold.
- Dashboard: a message opened from a search or an alert, and the place a chat opens again at, stay in view when the
  contact panel opens, the window changes its size or a picture above fails to load. The chat moved away from them.
- Dashboard: a chat opened again near its end follows the next message. It came in below the fold.
- Dashboard: every video and voice note, in a chat and in the status tab, has a Download link under its player. The
  player of Chrome offers no download for a file it cannot play, so such a file could not be saved.
- Dashboard: the status tab stays at the newest post of a contact while their pictures, videos and voice notes load.
  It was left at the oldest one.
- Dashboard: on whatsapp-web.js a downloaded file that has no name of its own is saved with its file ending. Chrome
  and Safari took a part of the message's id for one and added none.
- Dashboard: messages below a voice note no longer move up in Firefox and Safari when its file has loaded.
- Dashboard: a chat opened by its number shows what the contact answers when WhatsApp keeps the chat under their lid.
  The answer appeared in the chat list alone.
- Dashboard: on whatsapp-web.js a message from before WhatsApp moved its chat to the contact's lid is drawn once. It
  showed twice, from the store and from the history.
- whatsapp-web.js: a status is deleted also while WhatsApp Web has not loaded the statuses of the account yet, as right
  after a start. The request answered `200`, and the status stayed.
- whatsapp-web.js: the status backfill of `STATUS_SEED_ON_READY` is repeated when WhatsApp Web reloads its page
  meanwhile. No status posted before the session was ready was imported then.
- whatsapp-web.js: a chat or channel history lists the messages of one second in the order WhatsApp Web holds them.
  WhatsApp dates a message to the second, and where the chat held more than `limit` they came out in reverse, a bot's
  reply ahead of the question. A chat read to its start is listed by time too, where a call could stand far from its
  place.
- whatsapp-web.js: a chat history with `includeMedia=true` inlines the newest media first. The budget of one answer went
  to the oldest, so in a chat with much media the newest came as `omitted`.
- whatsapp-web.js: a WhatsApp Business message with buttons or rows under its text arrives as type `text` with that text,
  as on Baileys. It was `unknown`, without a text or with the bytes of its picture as the text. The chat list, the
  chat history and a reply that quotes such a message carry the text too. A row stored as `unknown` keeps that type.
- whatsapp-web.js: a photo, video or document WhatsApp Web holds no file for keeps its caption, a location keeps the text
  a business sent under it, and a reply to a location no longer quotes the bytes of its map picture.
- whatsapp-web.js: the `body` of a shared product is the text it was sent with, else its title, as on Baileys. It was
  empty for a product sent without a text.
- whatsapp-web.js: the `body` of an order is the customer's note, else the title of the order, as on Baileys. It was
  empty.
- The text written with a live location, or with an invite to a group or a channel, arrives as its `body` on both
  engines. It was missing, and whatsapp-web.js left such an invite to a channel out.
- Baileys: a WhatsApp Business template that holds an interactive message arrives with its text and its reply buttons.
  Its `body` was empty and it had no `buttons`.
- Baileys: the picture, video, document or place above the text of a WhatsApp Business message arrives with it, such as
  an invoice in a template. Only the text was reported.
- An announcement of WhatsApp itself arrives with its picture or video, on both engines. WhatsApp keeps such a file at a
  static address alone: whatsapp-web.js took the message for one without a file, and Baileys did not read that address.
- Baileys: a product arrives with its picture, as on whatsapp-web.js.
- Dashboard: a picture or a video above the text of a WhatsApp Business message, or of a product, is shown as one. It was
  a document to download.
- Baileys: a file in the history WhatsApp sends after linking is reported with its kind, its name and its size, also one
  above the text of a WhatsApp Business message.
- A location that carries no coordinates is reported without `location`. On Baileys it was a place at 0, 0.
- Baileys: an instant photo or video, which disappears within a day, arrives as type `image` or `video` with its caption
  and its file, as on whatsapp-web.js. It was `unknown`, with neither.
- Baileys: a stored message that is forwarded, quoted or sent again to a device that asks for it keeps the values
  WhatsApp picks from a fixed set. They were lost, so a photo sent again no longer said it belongs to an album.
- Baileys: the edit of a caption reaches the recipients as the new caption. WhatsApp Web showed the photo, video or
  document with no caption at all after it, while the API answered `200`.
- Baileys: the `message.edited` of a caption edited through the API carries the type of the message and `hasMedia: true`,
  as for one edited on the phone. Its `type` was `text`.
- Plugins: a text message, a reply, an edit or a text status that a `message:sending` handler leaves without its text is
  refused with `400`, as a text item of a bulk send is. It went out empty.
- Dashboard: a picture that an earlier version stored as the text of a message is no longer printed as text in the chat,
  a quote or a search result, nor is the map of a location in a search result. The chat shows the text the history has
  for the message.
- Dashboard: a message with neither a text nor a file to show says in the chat what kind it is, such as `[Order]`. Its
  bubble was empty.
- Dashboard: a quote of a message without a text, such as a photo or a voice note, reads `[Message]`. Its box was empty.
- Dashboard: a channel without posts no longer invites to send the first message, which its pane has no field for.
- Dashboard: in forced colours the chat list and an open chat show their scrollbar. It was painted in the page colour.
- Plugins: the mark that keeps a `message:sent` hook from running for a message the hook itself sent no longer
  expires after five minutes, which a raised `MEDIA_DOWNLOAD_TIMEOUT_MS` on a page that does not answer could
  outlast.
- Development: on a checkout with CRLF line endings, `npm run check:sdk-coverage` no longer reports query parameters
  that are sent as missing, and `npm run check:chart` finds the setups `values.yaml` documents. Thanks
  @Sandeepsharmawagle.
- Dashboard: in Chrome, deleting a session, a webhook, a template or an API key that worked is no longer reported as
  failed.
- Dashboard: a number typed into a webhook filter and not added holds the save back, where it was left out of the
  filter without a word, and a list of ids is no longer taken as one id.
- Dashboard: a list is read again after a change the gateway did not answer in time, sessions, plugins, chats and groups
  included, so a second press no longer stores a webhook twice.
- Dashboard: a template, a plugin instance, a saved or blocked contact, and a posted or received status show up when they
  are made while their list is still loading. They were missing until the list was read again.
- Dashboard: the restart dialog names every container the restart stops. It could leave one out when the page was reading
  the configuration while it was saved.
- Dashboard: charts, statuses, channels, contacts and plugins stay on screen when a later read of them fails, under a
  line that says so. They gave way to an error.
- Dashboard: the Dashboard page and the templates say when a later read of them fails. With the gateway gone the page
  went on showing `Connected`.
- Dashboard: requests go out while the browser calls itself offline, since the gateway can be on the same machine or
  network.
- Dashboard: after a delete the keyboard focus stays near the deleted row.
- Dashboard: Message Tester holds Send while the same bulk send runs. It was free as soon as the gateway had taken the
  batch, and another press sent the whole list once more.
- Dashboard: a running bulk send keeps its progress and its Cancel button when another send is made or a file is
  refused.
- Dashboard: a send in Message Tester that got no answer is retried under the same key or batch ID, unless what it sends
  changed. A new one was used after any edit or once its session had been gone for a moment, and could reach the
  recipient twice.
- Dashboard: a bulk send that Message Tester repeats after a `429` keeps its batch ID. The browser can have made that
  request twice, and another press sent the whole list once more.
- Dashboard: a forward from a named chat goes out once in Message Tester when its answer got lost. With another group
  picked before the next press it went out again.
- Dashboard: a bulk send whose first answer got lost is followed in Message Tester. It was shown as failed, and another
  press sent the whole list once more.
- Dashboard: Message Tester keeps the chosen session while it is disconnected and holds Send. It switched to the next
  ready account without a word.
- Dashboard: the menu of a message no longer covers the download mark of a document or the volume of a voice note.
- Dashboard: the emojis of a message open once the pointer stays on the smiley. They opened under a pointer that passed
  over it, and its click sent a reaction.
- Messages: `completedAt` of a cancelled bulk batch is set once the message that was being sent has its result. It was
  set with the cancel, while that result could still come.
- Dashboard: why a session was not created stays above the list when the gateway's answer leaves that open. It was gone
  with its toast after a few seconds.
- Dashboard: after a proxy save that got no answer, the session's proxy dialog reads what the gateway stored before it
  takes another save, so a proxy switched on without an address is refused there instead of closing with nothing saved.
- Dashboard: a plugin's session override cleared without an answer from the gateway no longer leaves the cleared values
  in the form, where the next `Save override` stored them again.
- Dashboard: uninstalling a plugin asks in a dialog of the page, as the other deletions do, and the keyboard focus moves
  to the next plugin once the card is gone.
- Dashboard: where a request got no answer, pages, dialogs and warnings say in the chosen language that the server cannot
  be reached. They showed the browser's own `Failed to fetch`, or `HTTP 502`.
- Dashboard: a webhook stored with an address that has no `http://` or `https://` can be switched off and edited without
  correcting the address first.

### Security

- Baileys: a group message or a status is sent again only to somebody it went to, a member of the group, or another
  device of the account. Whoever knew its id could ask for it and have it sent to them (GHSA-x2pr-g2wh-m7pq). In a group
  whose members WhatsApp lists only in part, whoever knows the id is still answered.
- Baileys: an edit or a deletion by another member of a group no longer changes a message that reaches the gateway
  together with it, as after a reconnect. The message was reported and stored with that member's text under its
  author's name, or not reported at all.
- Update `ws` to 8.23.4, closing four high-severity advisories (GHSA-rx28-c24h-x234, GHSA-w7p6-25gg-jppr,
  GHSA-25qv-j4h4-x525, GHSA-8862-65x6-997w). A WebSocket client could make the gateway hold hundreds of megabytes,
  before its API key was checked.
- Update `brace-expansion` to 5.1.6 and 2.1.8, and `minimatch` to 11.0.28, closing a high-severity advisory
  (GHSA-6jwq-xf8q-xcwh) and four moderate ones (GHSA-69rp-mmxg-f33g, GHSA-x3pc-7mcg-p4r2, GHSA-p9q2-3w37-w9wr,
  GHSA-5r2g-5pfx-4x5m).
- Baileys: a part of the chat history is refused once it unpacks to more than 256 MB. It was unpacked without a
  limit, so a small one could fill the gateway's memory and take every session down (GHSA-9xf3-r85r-v86j,
  GHSA-mxpf-29q3-gxf6).
- Update `music-metadata` to 13.7.0, closing five moderate advisories (GHSA-3qqr-2q49-cv3f, GHSA-p977-rhcm-w8mg,
  GHSA-6fmh-662p-w6f5, GHSA-x53g-p3f6-2cwc, GHSA-5pwx-m48f-hw27). A crafted audio file could fill the memory of the
  process that reads its duration.
- Dashboard: update `i18next` to 27.2.17, closing two moderate advisories (GHSA-w4q2-6pcp-m7vr, GHSA-5xg9-f724-hv46).

### Documentation

- Troubleshooting (`docs/12`): how to reach WhatsApp from the container on a network that carries only IPv6. Thanks
  @Decipher369.

### Dependencies

- Update `@aws-sdk/client-s3` to 3.1197.0, the Bull Board packages to 9.15.1, the NestJS packages to 11.2.15 and
  `bullmq` to 6.9.1 in the gateway.
- Update `@tanstack/react-table` to 9.3.8, `lucide-react` to 1.96.0 and `react-i18next` to 18.0.5 in the dashboard.
- Update `vite` to 8.4.6 and `@vitejs/plugin-react` to 6.4.0 in the dashboard, `typescript-eslint` to 8.77.0 and
  `globals` to 17.15.1 in both, `phpstan` to 2.4.1 in the PHP SDK and `maven-source-plugin` to 3.5.0 in the Java SDK.
  These are used for development and builds only.

## [0.42.0] - 2026-12-25

### Upgrade notes (behavior changes)

- API: many calls that WhatsApp refused, rate-limited or failed answered `200` or `201`. They answer `403`, `500` or
  `503` now, and Fixed lists each case. A client or workflow that took every answer for a success has to handle them.
- whatsapp-web.js: `POST /groups` makes a group in which every member may send messages and edit its info. To keep a
  new group closed, send `announce` and `locked` as `true` to `PUT /groups/:groupId/settings` after creating it.
- Baileys: an edit, a deletion for everyone, a reaction, a pin, the deletion of a status and a member label can take
  up to 30 seconds to answer, so raise a client's request timeout above the SDKs' 30 s default.
- Baileys: the results of a member change and of answered join requests name each person by the id the request gave,
  where earlier versions gave the LID. `participantsCount` of a new group counts only the members that WhatsApp added.
- whatsapp-web.js: `GET /groups` lists a community's own group, as Baileys does, and no longer a group that no longer
  exists on WhatsApp. A workflow that addresses every listed group gets one more id per community: the one that the
  `linkedParentJID` of its groups names.
- whatsapp-web.js: a status post that carries `recipients` answers `501` and posts nothing, where earlier versions
  ignored the list and posted to the account's whole status-privacy audience. Baileys requires `recipients`, so send
  them only to a session that runs Baileys.
- `BIND_HOST` is now read by the gateway itself, which listens on that address. Outside Docker, a value left in the
  environment or in `.env` takes effect: `0.0.0.0` serves IPv4 only, and a value that is not an IP address stops the
  boot.
- Do not hand `BIND_HOST` to a container (`--env-file`, the Helm chart's `env`): a published port does not reach an
  app that listens on `127.0.0.1`. The compose files do not pass it in.

### Added

- `BIND_HOST` sets the IP address the gateway listens on when it runs outside Docker, for example `127.0.0.1` behind a
  reverse proxy on the same machine. Until now only the dev compose file read it. Unset, the gateway still listens on
  every interface. A value that is not an IP address stops the boot. Thanks @fariskaya.
- With `BASE_URL` unset, the startup banner and `general.apiBaseUrl` of `GET /settings` name the `BIND_HOST` address
  instead of `localhost`, which may not reach a gateway that listens on one address.

### Changed

- On Baileys, an edit, a deletion for everyone, a reaction, a pin, the deletion of a status and a member label wait for
  WhatsApp's answer, for up to 30 seconds. They answer `403` when WhatsApp refuses the change, and `503` when it
  rate-limits it, fails or does not answer. They answered `200` as soon as the request was written. A client that gives
  up after 30 seconds, as the SDKs do by default, never sees the `503` of an answer that did not come.
- whatsapp-web.js: a new group lets every member send messages and edit its info, as on Baileys. The library asks
  WhatsApp for the opposite, so in groups that earlier versions created only admins can do either, until
  `PUT /groups/:groupId/settings` opens them.
- whatsapp-web.js: a status post that carries `recipients` answers `501` and posts nothing. The list was ignored, and
  the status went to the account's whole status-privacy audience. Leave `recipients` out on that engine.

### Fixed

- whatsapp-web.js: forwarding a message, creating a call link, changing the profile name and deleting a status no longer
  answer `500` on the current WhatsApp Web build, which defines what they call only once a certain screen has loaded.
  The gateway loads it first; a load that fails is a `503`, and a build without the function a `501`, with nothing sent.
- whatsapp-web.js: the `statusId` that posting a status answers names that status, so deleting by it works. The ids that
  earlier versions answered name none: deleting by one of those still answers `200` and deletes nothing.
- whatsapp-web.js: deleting a status posted before the session was linked reaches the account's whole status audience,
  as it is set at the deletion. It reached only the contacts who had viewed the status.
- whatsapp-web.js: deleting a status answers `503` when WhatsApp Web reports that the deletion failed. It answered
  `200`.
- whatsapp-web.js: a status that WhatsApp Web could not post answers `500` with the name `StatusNotPosted`. It answered
  `201`.
- whatsapp-web.js: deleting or starring a message answers `403` when WhatsApp Web does not allow it, and `503` when it
  failed. Both answered `200`.
- whatsapp-web.js: several deletions, or several stars, sent to one chat together all take place. WhatsApp Web carried
  out the first and dropped the others, and every one answered `200`.
- whatsapp-web.js: an edit that WhatsApp Web could not send answers `503`, or `403` when the message had become too old.
  It answered `200`.
- whatsapp-web.js: such an edit is no longer stored, nor sent to webhooks and plugins, until a repeat of it is sent.
- whatsapp-web.js: a forward that failed answers `500` with the name `ForwardFailed`, and the same `Idempotency-Key` can
  be used again. It answered `201` with an empty `messageId`.
- whatsapp-web.js: a text, a template or a poll that WhatsApp refuses in a channel answers `403`, and `503` after a rate
  limit, a timeout or a server error. It answered `201`, with nothing published.
- whatsapp-web.js: a reaction to a channel post and a vote in a channel poll answer `403` or `503` when they were not
  sent. They answered `200`.
- whatsapp-web.js: for a phone number the session has no chat with, such as one that is not on WhatsApp, the chat
  history and the chat labels are empty and the message routes answer `404`. All of them answered `500`.
- whatsapp-web.js: archiving, pinning and marking a chat unread answer once WhatsApp Web has stored the change. An
  opposite change made right after it was dropped, and answered as done.
- whatsapp-web.js: label changes made to one chat in quick succession no longer undo each other, and one that was not
  stored answers `503`.
- Leaving a group answers `403` when WhatsApp refuses it, and on whatsapp-web.js `503` after a rate limit or a server
  error. It answered `200`.
- whatsapp-web.js: creating a group answers `403` when WhatsApp refuses it and `503` when it rate-limits it, and the
  same `Idempotency-Key` can be used again. Both answered `500` and kept the key.
- On Baileys, `participantsCount` of a new group leaves out the participants that WhatsApp did not add.
- whatsapp-web.js: removing, promoting and demoting members report what WhatsApp answered for each of them. One that it
  refused was reported as done.
- whatsapp-web.js: adding several members asks WhatsApp once for all of them. It asked for one at a time, and WhatsApp
  refuses requests that closely follow each other, so only the first members were added. Join requests are answered in
  one request too.
- whatsapp-web.js: adding members answers `503` when WhatsApp rate-limits the request, and names the code of one that
  WhatsApp refuses. Both answered `403`, with a `400` for each person.
- whatsapp-web.js: an account that is not an admin can add members to a group that lets every member add. It was refused
  with `403`.
- whatsapp-web.js: a participant given as `<lid>@lid` goes into a new group by the phone number behind it. The LID was
  sent as if it were the number. One whose number the session does not know, or whose number WhatsApp Web or WhatsApp
  names another LID for, is left out of a new group, and is a `400` of their own in an add, which failed as a whole
  with `500`. An add that names only such people answers `403`.
- On Baileys, a participant given as `<lid>@lid` is added, and goes into a new group, by the phone number WhatsApp
  reported for it. WhatsApp refuses an add that names a LID alone, so nobody was added and the answer was `403`. One
  whose number WhatsApp has not reported, or has reported for another LID too, is a `400` of their own in an add, and an
  add that names only such people still answers `403`.
- On Baileys, the results of a member change and of answered join requests name each person by the id the request gave.
  They gave the LID WhatsApp uses for the person, and an empty `id` with a `403` for a number that is not on WhatsApp,
  which is a `404` now.
- An account that is not an admin and adds people to a group that approves who joins gets `200`, with a `421` for each
  person WhatsApp made a join request for. On Baileys it got `403`, although the requests were made.
- whatsapp-web.js: approving and rejecting join requests report every person, each with a `status`. A failure half way
  hid the ones that had gone through.
- On Baileys, approving and rejecting join requests answer a `404` for each person who has no request pending, and deal
  with the others. WhatsApp can refuse the whole request for one such person, which was a `500`.
- whatsapp-web.js: creating a channel answers `500` after a rate limit, a timeout or a server error, because the channel
  may exist, and `403` when WhatsApp refuses it. The first could be a `403` and the second a `500`.
- whatsapp-web.js: a channel that WhatsApp created without answering its invite link is reported as created. It was a
  `500`.
- whatsapp-web.js: a profile picture lookup that WhatsApp rate-limits or fails answers `503`. It answered `url: null`,
  as for a contact without a picture.
- On Baileys, a message change that WhatsApp refuses is no longer stored, nor sent to webhooks and plugins.
- On Baileys, an edit of a forwarded message, or of one sent more than 20 minutes ago, answers `403`, as on
  whatsapp-web.js. Recipients drop such an edit, so only the stored text changed.
- On Baileys, a deletion for everyone of a message sent more than 2.5 days ago deletes it for this account alone, as on
  whatsapp-web.js. Recipients ignore one that late.
- On Baileys, marking a chat read with `messageIds` that are all the account's own messages answers `success: false`.
  WhatsApp is told nothing about those.
- whatsapp-web.js: the group list holds a community's own group, as on Baileys. It was left out unless the account
  administers the community.
- whatsapp-web.js: a group that no longer exists on WhatsApp is no longer listed.
- whatsapp-web.js: `isReadOnly` of a group is `true` once the group no longer exists on WhatsApp or the account has
  left it. It was `false` unless the group was announce-only.
- whatsapp-web.js: the media of a channel post is fetched as channel media. It was fetched as chat media, which
  WhatsApp Web refuses for a post that has no media key.
- Swagger "Try it out" fills in a request body that passes the route's validation. On many routes, such as the actions
  on a message, `POST /sessions` and a status image, video or voice, the body was refused with `400`, or held the word
  `string` as a value.
- Swagger "Try it out" fills in one field on the routes that update a group's settings, a session's config, an
  autoreply rule, a template or a plugin instance. The body held every field, so sending it as it stood rewrote the
  whole record.

### Documentation

- `POST /calls/link`: the API schema and docs/06 name the `503` that Baileys answers when WhatsApp rate-limits the
  request, and say that a start in the past or more than a year ahead gets no link and answers `403`.
- whatsapp-web.js: the API schema and docs/06 say that a reply and a forward answer `503` when the lookup of the message
  is not answered in time, and `PUT /profile/name` when the page dies during the change.
- Pinning a message: the API schema, docs/06, docs/18 and the SDK comments say that a group may let only its admins pin.
  They said that every group does.

## [0.41.5] - 2026-12-23

### Fixed

- whatsapp-web.js: a business message that WhatsApp withholds from linked devices, such as a one-time passcode, arrives as
  type `masked` with an empty body, as on Baileys. It was dropped.
- whatsapp-web.js: a round video note arrives as type `video`, as on Baileys. It was `unknown`, and `text` in the status
  feed.
- whatsapp-web.js: an instant photo or video, which disappears within a day, arrives as type `image` or `video`. It was
  `unknown`.
- whatsapp-web.js: the answer to a native-flow prompt and the greeting of a Click-to-WhatsApp ad arrive as type `text`
  instead of `unknown`. Rows earlier releases stored as `unknown` keep that type.
- The answer to a business's request to call, which WhatsApp Web shows nowhere, is no longer delivered as a message. It
  was a `text` on Baileys, and `unknown` on whatsapp-web.js when it carried a text.
- whatsapp-web.js: `mentionedIds` in the chat history lists ids, as documented. It listed objects of the library.
- whatsapp-web.js: the `businessOwnerJid` of a shared product ends in `@c.us`, as on Baileys and as documented. It ended
  in `@s.whatsapp.net`.
- Stopping a gateway with ten or more plugins enabled no longer logs a Node.js warning about a possible memory leak.
  Nothing leaked.

### Documentation

- The `503` of a reaction to a channel post no longer names an earlier change of the post as a cause: only an edit or a
  deletion waits for one.

## [0.41.4] - 2026-12-23

### Fixed

- An ingress route with the `standard-webhooks` scheme accepts every signature of a list joined with a comma and a
  space, as Supabase Auth sends it while its hook secret is rotated. The first one was refused with `401`.
- Send pacing: a plugin's answer to someone who wrote first is no longer counted as a new conversation, nor refused by
  `SEND_PACING_COLD_DAILY_CAP`, when it is sent before the message it answers is stored.
- Baileys: a document sent by URL without a `filename` arrives under the name in the URL, as on whatsapp-web.js. It
  arrived as `file`, without an extension, which is what every document sent by a plugin was called.
- Plugins: `ctx.storage.get` and `ctx.storage.list` reject when the storage cannot be read, as `set` and `delete` do. They
  answered "no value" and "no keys", so a plugin could write over data it had only failed to read.
- whatsapp-web.js: a send whose session disconnected before its second attempt, for a contact WhatsApp moved to a
  privacy id, answers that the message may or may not have been sent. It said only that the session is not connected, so
  the dashboard did not advise to check the chat before sending it again.
- Plugin config: two rows of a list with a secret column that are swapped and both edited in one save are saved without
  their secrets, to be entered again, instead of with each other's. The form of the dashboard cannot reorder rows; an API
  client or a plugin's own editor can.
- Dashboard: a plugin whose settings title or description is not text no longer takes down the Plugins page when its
  settings open, nor does a catalog entry whose translated name or description is not text. The text is left out.

### Documentation

- The API schema of the mark-read route says which message gets a receipt without `messageIds` after a restart: the
  newest received one the gateway stored.
- State that a document which arrives without a caption has its file name as `body` on whatsapp-web.js and an empty one on
  Baileys.

### Dependencies

- Update `es-toolkit` to 1.53.1 in the dashboard, which fixes a code injection in its `template` function
  ([GHSA-mc5p-3gj7-h877](https://github.com/advisories/GHSA-mc5p-3gj7-h877)), and `semver` to 6.3.2 in the build
  tools. The dashboard does not use `template`, and the 0.41.3 image does not hold it.

## [0.41.3] - 2026-12-23

### Added

- Send pacing: opt-in quiet hours. `SEND_QUIET_HOURS` (e.g. `22-7`) with `SEND_QUIET_HOURS_TZ`, or a session's own `config.quietHours` (`false` opts out), refuses every send inside the window, and creating a group or adding participants to one, with `429 SEND_PACING_LIMITED` and `retryAfterSeconds` until it ends, independently of `SEND_PACING_ENABLED`. Thanks @7odaifa-ab.
- Send pacing: a `429 SEND_PACING_LIMITED` names the rule that refused in `reason` (`daily_cap`, `cold_daily_cap`, `breaker_open` or `quiet_hours`), and a bulk message refused by pacing keeps `reason` and `retryAfterSeconds` in its result's `error`. The five SDKs expose `reason` on their API errors, and MCP tool errors carry it ([#2389](https://github.com/rmyndharis/OpenWA/issues/2389)). Thanks @7odaifa-ab.

### Changed

- On Baileys, a reaction to a channel post waits for WhatsApp's acknowledgement, and answers `403` when it is
  refused and `503` when it is not confirmed.

### Fixed

- On Baileys, the catalog routes and `send-product` read the account's own catalog over the API WhatsApp Web uses
  (`graph.facebook.com`): WhatsApp no longer answers the query they sent.
- On Baileys, a scheduled message is reported with its content at its scheduled time, also after a restart, instead
  of as an `unknown` message when it was scheduled.
- On Baileys, spoiler, group mention, question, question reply and bot messages, animated stickers, channel posts that
  were scheduled or show their admin, and polls of the newest kind, are reported as what they hold instead of as
  `unknown`.
- On Baileys, a group call is reported by `call.received` alone, no longer by an empty `unknown` message as well.
- On Baileys, key traffic, a chat's sharing setting, an option added to a poll and the notice that a status was shared
  on are no longer reported as empty `unknown` messages, nor counted as unread.
- On Baileys, a request for a bot's greeting no longer leaves the chat unread.
- On Baileys, the debug log names what a message reported as `unknown` holds, as it does on whatsapp-web.js.
- On whatsapp-web.js, a message that WhatsApp Web cannot read and hides is no longer reported as an empty `unknown` one.
- A status video that a phone sends in two encodings is stored and announced once instead of twice.
- `hdCopyOf` also marks a copy of a photo or video in another encoding or in the original quality, and whatsapp-web.js
  sets it too, so the dashboard shows an HD photo once on either engine. The five SDKs type it in the chat history.
- On Baileys, forwarding a message the gateway holds no readable content of answers `400` instead of `500`.
- On Baileys, RSVPs that arrive together with their event, as after a disconnect, are reported.
- On Baileys, a disappearing timer that was switched off no longer comes back from a message its sender wrote before
  learning of the change.
- On Baileys, the `from` of a call event is the caller as WhatsApp names them on the call: their phone number when
  WhatsApp has reported it to the session, else an `@lid`. The number given with a call is learned once WhatsApp
  confirms it, so the caller's next call carries it, and a call's outcome carries the `from` of its `call.received`.
- On Baileys, phone and LID pairs that an earlier version stored without a report from WhatsApp are deleted once, and
  asked for again when a send or a lookup needs them.
- A send retried with an `Idempotency-Key` first used on 0.40.0 or older replays the stored answer instead of
  sending the message again.
- PostgreSQL: the upgrade step that drops `IDX_messages_createdAt` gives up after 10 seconds of waiting for a lock,
  instead of holding up every query on `messages` on the nodes still serving. A start tries ten times.
- The conversation mappings of a deleted session or plugin instance are kept for `INGRESS_RETENTION_DAYS` from the
  deletion, instead of being pruned at once when they had not changed for that long.
- A force-kill, a reconnect or an engine failure no longer drops a message the engine had already handed over; each
  waits up to 3 seconds for it to be stored, and a start that follows an engine failure waits with it.
- A restore no longer leaves messages, queued webhook deliveries, batches or statuses of a session created while it
  ran and removed by it, nor a chat state a removed session was still writing.
- PostgreSQL: a restore no longer fails when a running session, a retention run or a handover writes the same rows
  meanwhile, nor do a handover, the daily prune and the deletion of a plugin or plugin instance fail each other.
- An automation reply that send pacing refuses no longer starts the rule's cooldown.
- An automation rule with no cooldown answers a photo or video that arrives with an HD copy once instead of twice.
- `migrate:main-to-postgres` no longer reports a revoked or expired key that only the target holds as drift.
- The container instructions run `migrate-main-sqlite-to-postgres.js` directly, because `node --run` turned its exit
  code `2` for drift into `1`.
- `backup.sh` and `restore.sh` trim spaces around path settings, as the application does.
- `backup.sh` and `restore.sh` stage in `/tmp`, with a warning, when the default place cannot hold symbolic links;
  `backup.sh` also does when `BACKUP_DIR` lies inside a directory it archives.
- Helm: `service.port` can be given as a string again, for example with `--set-string` (chart `0.1.51`).
- Dashboard: a bulk send retried after an unknown outcome keeps its batch ID when the retry is refused.
- Dashboard: a send answered with a `409` that says the message may or may not have been sent is shown as uncertain,
  not as failed.
- On Baileys, a message that cannot be read and cannot be kept for another attempt is logged as a warning.
- The boot refusal of a placeholder `API_KEY_PEPPER` says that changing it invalidates every stored API key.

### Documentation

- Upgrading to 0.41.0 or later: `docs/14` covers the order of the rolling upgrade from 0.39.x with
  `SESSION_PROXY_SECRET` set, the chart keys that are now refused, and the cost of replacing a placeholder pepper.
- Correct the memory figures of an idle or light `whatsapp-web.js` session and the wording of the Baileys one.

### Dependencies

- Update `@whiskeysockets/baileys` to 7.2.4, which no longer learns the phone number behind a LID from a call
  offer ([GHSA-gr39-hf76-ppfv](https://github.com/WhiskeySockets/Baileys/security/advisories/GHSA-gr39-hf76-ppfv)).
- Declare `music-metadata`, which reads the duration of an audio file and is no longer installed by Baileys.
- Update `@aws-sdk/client-s3` to 3.1193.0, `@modelcontextprotocol/sdk` to 1.32.3, the NestJS packages to
  11.2.14, `bullmq` to 6.7.16 and `ioredis` to 6.2.0 in the gateway.
- Update `@tanstack/react-query` to 5.108.9, `i18next` to 27.2.15, `i18next-browser-languagedetector` to
  8.3.2, `lucide-react` to 1.94.0, `react-router-dom` to 7.18.8 and `yet-another-react-lightbox` to 3.33.2
  in the dashboard bundle.
- Update `vite` to 8.4.4 and `jsdom` to 31.3.0 in the dashboard, `eslint` to 10.17.0, `prettier` to 3.10.3
  and `typescript-eslint` to 8.76.0 in both, and `typescript` to 7.1.2 in the JavaScript SDK; these are
  build, lint and test tools.
- Update the pinned digest of the `postgres` 16-alpine image in the bundled Compose file and the built-in
  database container.
- Image (amd64): update Chrome for Testing from 159.0.8154.107 to 159.0.8154.112. Both architectures use the
  current `node:22-slim` base image.

## [0.41.2] - 2026-12-20

### Fixed

- Database (PostgreSQL): double-quote `"sessionId"`, `"createdAt"`, and `"id"` in `BaileysMessageStoreService.enforceLimit()` so message-store eviction works on PostgreSQL instead of failing with `42703` once a session exceeds `BAILEYS_MESSAGE_STORE_LIMIT`.
- Database (PostgreSQL): prefer configured `options.schema` over `current_schema()` in `pg-schema-ddl`, schema-qualify raw DDL and `information_schema.columns` probes in `migrations-main/*` and recent data migrations, and schema-qualify `messages`, `openwa_unaccent`, and `idx_messages_body_trgm` in `BuiltInFtsProvider` alongside `MessageService`, `postgres-restore-lock`, `InfraDataService` post-restore migration helpers, `PluginInstanceService`, `main-connection`, and `migrate-main-sqlite-to-postgres` so custom-schema deployments do not depend on `search_path`.
- Sessions (HA): clear in-memory ownership synchronously before `COMMIT` in `SessionOwnershipService.releaseCaptured()` (restoring on `COMMIT` failure if unclaimed) so concurrent same-node starts or deletes arriving during `COMMIT` neither keep phantom ownership nor fail on a retired generation, and roll back or clean up superseded `claimOnce()` writes so cancelled claims never orphan a live lease.
- Webhooks & Integrations: filter `claimedAt` in `IngressReconcilerService.ensureDeadLetterRow()` so an actively claimed redrive row never suppresses writing a replacement dead letter, settle rebuilt preflight refusals and completed terminal-failure webhook queue jobs (`stopLostCopy` / rebuilt preflight refusal) as `'failed'` instead of `'dispatched'`, re-check unwritten copy state across async awaits in `WebhookOutboxService.changeUnwrittenForMessage()`, and serialize `PluginInstanceService.regenerateSecret()` on the per-plugin mutation chain.
- Infra import/export: guard `rollbackTransaction()` and `release()` during `InfraDataService.importData()` failure handling so secondary cleanup errors cannot mask the root failure, stop and forget sessions created between the pre-transaction read and `DELETE FROM sessions`, and parse `message_batches.created_at` in UTC without truncating PostgreSQL milliseconds.
- SDK docs: fix PHP (`status->...`, `groups->create`) and Java (`status.send...`, `groups.create`) property syntax in send-idempotency examples and align the OpenWA `0.40.0` server-version note across JavaScript, Python, Java, and PHP SDK READMEs.

## [0.41.1] - 2026-12-20

### Fixed

- Sessions (HA): clear `proofInFlight` on peer-proof invalidation and track invalidation on active probe records rather than an LRU-evictable epoch map, so invalidated in-flight probes re-verify once (or fail closed with `503`) instead of forwarding credentials on a stale proof.
- Database (PostgreSQL): schema-qualify raw `api_keys` and `lid_mappings` subqueries in `AuthService` and `MessageMutationProjector` with `qualifyPgTable` so custom-schema deployments do not depend on `search_path`.

## [0.41.0] - 2026-12-20

### Upgrade notes (behavior changes)

- Config (HA): boot validation now rejects `NODE_URL` values containing a query string (`?`) or fragment (`#`).
- Main database: `migrate:main-to-postgres` now exits 2 on any target drift across `api_keys`, `plugin_registry` (including removed config keys), and `plugin_kv` (including target-only rows), and skips unparseable non-empty `expiresAt` values instead of writing `NULL`.
- Webhooks: `POST /api/webhooks/delivery-failures/redrive` now returns `403 Forbidden` when the requested `sessionId` is outside the calling key's `allowedSessions` instead of `200 OK` with zero counts, and returns `503 Service Unavailable` when the per-session redrive queue is saturated.
- Sessions (HA): with `SESSION_PROXY_SECRET` set, live-owner cross-node session forwarding now verifies peer cluster membership via `GET /api/health/live` challenge/proof before relaying caller credentials (cached for 20 seconds per peer, invalidated on transport, 5xx, `401`, `409`, or `421` responses, and failing closed with `503` without local fallback). Upgrade every node to `>= 0.40.0` before enabling `SESSION_PROXY_SECRET`; if it is already set on `0.39.x`, upgrade every node to `0.40.x` first, or requests for a session a `0.39.x` node runs answer `503` until that node is upgraded. Continue using unique per-node DNS (`NODE_URL`) plus mTLS or an isolated private network. During a rolling upgrade from `0.40.0` on a path-prefixed `NODE_URL` with a trailing slash and `SESSION_PROXY_SECRET` set, upgraded nodes answer `503` when forwarding to `0.40.0` peers until those peers upgrade; forwards from `0.40.0` to upgraded nodes succeed after boot refresh.
- API & database: `SendIdempotencyKey` is now scoped per `(sessionId, apiKeyId, idempotencyKey)` across REST and MCP sends via migration `ScopeSendIdempotencyKeyByApiKey1793200000000` (pre-existing rows get `apiKeyId = ''`), so distinct API keys on the same session no longer collide on `Idempotency-Key`. Reverting the migration drops cross-key duplicates to the newest row per `(sessionId, idempotencyKey)`.
- Config: production boots (`NODE_ENV=production`) now reject placeholder `SESSION_PROXY_SECRET`, `API_KEY_PEPPER`, and `change-me-to-a-long-random-string` values across all production secrets (changing or removing the pepper invalidates every stored API key), and timeout environment variables above `MAX_TIMER_MS` (`2147483647` ms, `2147482647` ms for `KEEPALIVE_TIMEOUT_MS`, or `715827882` ms for `MEDIA_DOWNLOAD_TIMEOUT_MS`) are rejected at boot.
- API: `POST /api/sessions/:sessionId/messages/send-template` now requires `templates:read` in addition to `messages:send` on capability-restricted API keys.
- HTTP: uncompressed requests declaring `Content-Length > Number.MAX_SAFE_INTEGER` or a non-canonical/unparseable `Content-Length` (such as negative, fractional, or empty/whitespace without `Transfer-Encoding`) now receive `413` with `Connection: close`.
- WebSocket: `subscribe` now immediately disconnects with `UNAUTHORIZED` whenever any API key authorization field (`role`, `allowedSessions`, `allowedIps`, `allowedChats`, `deniedPermissions`, or `expiresAt`) has diverged since connection.
- Automation: `AutomationRulesService` now suppresses automated replies on chats whose conversation handover state is `'human'` or `'closed'`, replying only when state is `'bot'` or unset.
- Integrations: webhook ingress signature timestamps must now match `/^\d+$/`; non-numeric or whitespace-padded values are rejected.
- Engine (whatsapp-web.js): `collectStatuses` now enforces a configurable aggregate media decode budget (`STATUS_COLLECT_MEDIA_BUDGET_BYTES`) across a status listing call.
- Scripts: `scripts/backup.sh` now defaults staging to `$BACKUP_DIR` (`STAGE_ROOT="${TMPDIR:-$BACKUP_DIR}"`, `openwa-stage.*`) and `scripts/restore.sh` defaults staging outside `/tmp` (`OPENWA_RESTORE_SNAPSHOT_DIR` or the archive directory when writable, `openwa-restore-stage.*`).
- Helm: setting `replicaCount > 1` now requires `env.STORAGE_TYPE=s3` unless `storage.allowLocalWithMultipleReplicas=true` is explicitly set.
- Helm: keys the chart does not know under `image`, `service`, `persistence`, `storage`, `startupProbe`, `podDisruptionBudget` and `networkPolicy` are now refused instead of ignored.
- Database: migrations `AddOpenIntegrationDeliveryFailureUniqueIndex1793000000000`, `AddStatusUpdatesSessionExpiresAtIndex1793100000000`, `ScopeSendIdempotencyKeyByApiKey1793200000000`, and `DropMessagesCreatedAtIndex1793300000000` run at boot; `AddOpenIntegrationDeliveryFailureUniqueIndex1793000000000` deduplicates open unclaimed `integration_delivery_failures` rows before creating `UQ_integration_delivery_failures_open_delivery`, and reverting does not restore removed duplicate rows (see `docs/14-migration-guide.md`).

### Security

- HTTP body budget: reject uncompressed requests declaring `Content-Length > Number.MAX_SAFE_INTEGER` or a non-canonical/unparseable `Content-Length` without `Transfer-Encoding` with `413` and `Connection: close`.
- Webhooks: return `403 Forbidden` on `POST /api/webhooks/delivery-failures/redrive` before redrive execution or audit logging when `sessionId` falls outside `apiKey.allowedSessions`.
- Search: intersect `query.sessionId` with caller session scope in `SearchService`, exclude empty-matching `''::tsvector` queries in `BuiltInFtsProvider`, and treat zero-hit plugin responses with `offset < total` as untrusted in `PluginSearchProvider`.
- Plugins: allow concrete-scoped instances on `sessionScoped: false` plugins to invoke `allowConfigHosts` while keeping off-dispatch multi-tenant wildcard isolation intact.
- Config: reject placeholder `SESSION_PROXY_SECRET` and `API_KEY_PEPPER` values in `assertNoDefaultSecretsInProduction`.
- Messages: require `ApiKeyCapability.TEMPLATES_READ` alongside `ApiKeyCapability.MESSAGES_SEND` on `POST /api/sessions/:sessionId/messages/send-template`.
- Sessions (HA): verify live-owner relay targets with `SESSION_PROXY_SECRET` peer proofs (20-second bounded LRU cache, single-flight deduplication without cross-caller error leakage, 3-second probe timeout, invalidation on transport/5xx/`401`/`409`/`421`, failing closed with `503`).
- WebSocket: immediately disconnect with `UNAUTHORIZED` during `subscribe` whenever any API key authorization field has diverged since connection.
- Integrations: validate webhook ingress signature timestamps strictly against `/^\d+$/`.
- Docker: pass `$POSTGRES_USER` and `$POSTGRES_DB` via environment expansion in PostgreSQL container healthchecks instead of shell-interpolating config values.

### Added

- Baileys: download keyless WhatsApp channel (`@newsletter`) media over HTTPS through the session proxy dispatcher with Baileys URL/redirect checks, inbound size/timeout caps, and 32-byte `fileSha256` verification.
- Storage: log a boot warning when `MESSAGE_RETENTION_DAYS=0` is combined with inline database media (unless `MEDIA_DOWNLOAD_ENABLED=false`) or with `MESSAGE_INLINE_MEDIA=archive` and `CHAT_MEDIA_ARCHIVE_TTL_DAYS=0`.
- Helm: add opt-in `NetworkPolicy` template (with automatic same-release TCP 2785 peer egress when custom egress rules are set), `updateStrategy`, `topologySpreadConstraints`, `podDisruptionBudget.maxUnavailable` support, `TRUSTED_PROXIES` guidance, and `replicaCount > 1` `STORAGE_TYPE=s3` enforcement (chart `0.1.48`).
- CI & SDKs: add `pip-audit`, `composer audit`, and Trivy filesystem scans to workflows, PHPStan level-8 static analysis (`sdk/php/phpstan.neon`), Playwright dashboard smoke tests, and a PostgreSQL migration-vs-entity drift gate (`pg-migration-entity-drift.pg.spec.ts`).
- Status store: add `AddStatusUpdatesSessionExpiresAtIndex1793100000000` (`IDX_status_updates_sessionId_expiresAt`) and optional pagination parameters in `StatusStoreService.list()`.

### Changed

- Idempotency: scope `send_idempotency_keys` per `(sessionId, apiKeyId, idempotencyKey)` across HTTP routes and MCP send/group tools (`ScopeSendIdempotencyKeyByApiKey1793200000000`).
- Webhooks: serialize overlapping `POST /api/webhooks/delivery-failures/redrive` batches per session while running disjoint sessions concurrently, place unscoped batches behind an exclusive barrier, and reject saturated queues with `503`.
- Database: enforce partial unique index `UQ_integration_delivery_failures_open_delivery` on open unclaimed `integration_delivery_failures` rows (`AddOpenIntegrationDeliveryFailureUniqueIndex1793000000000`) and drop redundant standalone `IDX_messages_createdAt` covered by `IDX_messages_createdAt_direction_sessionId` (`DropMessagesCreatedAtIndex1793300000000`).
- Python SDK: remove unused private `_generated_schemas.py` from SDK generation and the package tree.
- Dashboard & engine: virtualize large chat lists in `ChatSidebar` and apply a configurable aggregate media decode budget (`STATUS_COLLECT_MEDIA_BUDGET_BYTES`) in `WwebjsStatus.collectStatuses`.

### Fixed

- Sessions (HA): strip trailing slashes on path-prefixed `NODE_URL` values during normalization, paired-node lookup, and forwarding so routing and membership proofs match consistently, guard `proofCache` population with an invalidation epoch so stale pre-invalidation probes cannot repopulate it, and protect `SessionOwnershipService.releaseCaptured` with transactional rollback and a post-commit `inUse` guard if a session becomes active mid-release.
- Sessions (HA): stop sending a second Express response after forwarding `204` or conditional `304` answers in `SessionProxyInterceptor`, eliminating `ERR_HTTP_HEADERS_SENT` error logs on forwarding nodes, and mention `NODE_URL` mismatches alongside version/secret mismatches in `503` proof-failure messages.
- Sessions: drain in-flight inbound commits on orderly `stop()` (up to 3 s) and process `shutdown()` (up to 2 s) before retiring engines, and log a warning whenever a retired inbound turn is dropped.
- whatsapp-web.js: clear the in-page `window.__openwaInboundResolveSteps` counter on abort or timeout so stalled fallback resolves do not block subsequent inbound media downloads until page reload.
- Database: `migrate:main-to-postgres` now compares `api_keys` (including `id`/`keyHash` conflicts and target-only revoked or deleted keys), `plugin_kv`, and removed `plugin_registry` config keys on re-runs, skips unparseable `expiresAt` values instead of writing `NULL`, tracks per-entry plugin write failures with exit 1 instead of silently exiting 0, inserts `--replace-plugin` rows if deleted before lock, and exits 2 on any drift.
- Database (PostgreSQL): schema-qualify raw SQL across `InfraDataService`, `PluginStorageService` (with schema-scoped advisory lock keys), `LidMappingStoreService`, and `SendPacingService`, clamp `DATABASE_CONNECTION_TIMEOUT_MS=0` to the 2 s control timeout in `pg-boot-migrations`, and fall back to `md5("metadata")` in `ChatMediaArchiveService` when metadata contains `\u0000`.
- Dashboard: classify plain `500` responses and truncated `2xx` bodies on keyed sends as uncertain outcomes across all five send surfaces (while keeping `501` definite), and preserve composer attachments when editing a caption after definite refusals such as `413` or `400`.
- Dashboard: reword the Arabic locale with a consistent technical glossary and fix stale and RTL-directional strings. Thanks @7odaifa-ab.
- Baileys: unwrap `audioStickerMessage` envelopes so inbound, history, and forwarded audio stickers map to `sticker` with their media and context, and fall back to the verified media URL when a channel `directPath` returns `404` or `410`.
- Webhooks: enforce `lastAttemptAt` cooldown filtering in `WebhookOutboxService`, propagate `countAttempt()` database errors so `WebhookReconcilerService` preserves its cursor and triggers outage grace, guard settled `dispatched` outbox rows against concurrent `failed` overwrites, close terminal failure paths with `'failed'` so durable failure records survive reconciliation races, schema-qualify raw PostgreSQL queries, and wire shutdown tracking in `WebhookProcessor`.
- Integrations: add pre-dispatch compare-and-swap transitions on all inline dispatch paths in `IngressReconcilerService`, snapshot open unclaimed DLQ rows before queue lookups and advance `attempts` on refresh so fresh dead letters are never retired, handle open-DLQ unique-constraint races cleanly across `IngressProcessor`, `IntegrationModule`, and `RedriveService`, add jittered exponential backoff on busy-key deferrals, and fix `ConversationMappingService.cleanupDeletedTargets()` PostgreSQL UUID casting, `sessionScoped: false` / wildcard `activeSessions` preservation, and `plugin_instances` join with `human > closed > bot` handover precedence.
- HA coordination & shutdown: republish restricted-socket invalidations after Redis reconnects in `WsRestrictedPresenceTracker`, drain active sweeps in `beforeApplicationShutdown` with abortable stagger and randomized session ordering in `SessionTakeoverService`, wait for connecting clients in `CacheService.isAvailable()`, and add randomized jitter across daily retention and prune timers.
- Data durability & backup restore: deduplicate open `integration_delivery_failures` rows during backup import and SQLite `synchronize`, clean up uncommitted restore batches inside the shared-connection hold before releasing it, release `export-snapshot` scans and PostgreSQL cursors when closed before the first read, replace turn-based transaction waiting with a wall-clock timeout in `shared-connection.ts`, and validate `sessionRepository.exists` with epoch tracking in `MessageRecoveryPark`.
- Shutdown & migrations: seal `videoStickerLimiter` and audio-probe limiters on shutdown (including active duration-probe subprocesses and non-POSIX kill fallback), bound `PendingMessageReaperService` and `MessageRetentionService` destroy waits to `SHUTDOWN_MAINTENANCE_WAIT_MS` and include `INBOUND_COMMIT_DRAIN_SHUTDOWN_MS` in `shutdown-budget.ts`, clear the `runBootstrapOrExit` close timeout timer in `finally`, bound `SendIdempotencyService.owedReleases`, and send `pg_cancel_backend` with bounded control-socket teardown on PostgreSQL migration lock loss.
- Baileys engine: move `inboundLimiter` inside `resolveInboundMedia` so text, edit, and revoke events are not queued behind media downloads, batch `BaileysAuthStore.keys.get`/`set`, coalesce concurrent `persistLidMapping` writes in `BaileysSessionStore`, and write `BaileysVersionResolver` cache atomically with proxy/405 invalidation.
- Messaging & automation: prune dominated prefixes safely in `SendPacingService`, respect `'human'` and `'closed'` handover states across async boundaries in `AutomationRulesService`, avoid swallowing `SsrfBlockedError` or locking idempotency keys when failure bookkeeping throws in `MessageSendService`, use `deleted.affected` in `MessageSendService.reconcileEchoTwins` and `await` echo lookups in `settleEchoTwin`, normalize database clock timestamps in `PendingMessageReaperService`, and strip bulk media payloads post-send while tracking `committedLength`.
- Engine & runtime operations: pass `sessionDataPath` and match `--user-data-dir` paths with spaces or trailing flags in `killOrphanedChromiumProcesses`, guard terminated workers before `v8.deserialize()` in `PluginWorkerHost`, strip `NODE_OPTIONS` alongside `process.execArgv` in SQLite reader/checkpoint and sandbox plugin workers (and handle non-zero checkpoint exits, post-await shutdown guards, and synchronous `postMessage` failures), honor `DATABASE_USERNAME`/`DATABASE_NAME` and explicit `:80` TCP ports in `DockerService`, and tighten `carriesFix` in `scripts/patch-baileys-event-buffer.js`.
- Storage & backups: default `scripts/backup.sh` staging to `$BACKUP_DIR` and `storage-transfer.ts` temp files to the data volume (falling back to `os.tmpdir()` on read-only mounts and sweeping stale export dirs), guard `scripts/restore.sh` against staging inside data or target directories before extraction (including explicit `TMPDIR`), hold `importInFlight` until `cleanupTmpDir()` settles, add a throttled `HeadBucket` probe for `/api/infra/status`, and destroy both `S3Client` instances on shutdown.
- Hygiene & performance: guard PostgreSQL `commitEntryChange` writes with `mustPersist`, add `--app-role` and warnings in `migrate-main-sqlite-to-postgres`, bound HTTP timeout env vars to `MAX_TIMER_MS`, harden `process-error-monitor` unhandled-rejection logging against poisoned error getters, make `exceedsBodyNesting` iterative, iterate `hasLocalRestrictedSocket` with `for...of` and gate `rooms.join` debug formatting behind `LOG_LEVEL`, retain SQLite BM25 scores for unrestricted `?sessionId=` queries, make `MetricsService` loop sampling lazy, skip no-op metadata writes in `ChatMediaArchiveService.dropArchivedMarkers`, migrate `engine-capability-matrix` parsing to the TypeScript AST, and fix `Chats.tsx` initial state hook, sidebar scroll preservation and focus restoration, and empty-page search pagination.

### Documentation

- Docs & Helm: add storage/retention guidance across `README.md`, `docs/10`-`docs/14`, and `charts/openwa/values.yaml` (10 GiB default PVC note), clarify `QUEUE_ENABLED` dashboard management in Compose and `scripts/lib-env.sh` as-written path keys, update `whatsapp-web.js` memory sizing in `docs/12` and `docs/13`, document HA status, live-owner credential/cookie forwarding, and Helm `existingSecret` limits, mark `docs/01` and `docs/02` as historical targets, and correct stale references in `docs/08`, `docs/15`, `docs/18`, `docs/29`, and `sdk/go/README.md`.

## [0.40.0] - 2026-12-17

### Upgrade notes (behavior changes)

- Sessions: boot auto-start and the takeover sweep skip a linked session whose stored credentials are missing on every install, not only in HA, with a warning in the log. `POST /api/sessions/:sessionId/start` returns `409 SESSION_CREDENTIALS_ON_OTHER_NODE` only on nodes with `NODE_URL` set, and there also for a session linked before `0.39.0` that has not reached `READY` since, on nodes without its credentials.
- Sessions (HA): `DELETE /api/sessions/:sessionId` of a stopped session answers `503` while the node holding its credentials is unreachable; to delete a session of a node that is gone for good, start it with `relink=true` on a live node, then delete it, and remove that node's session directory (or its retained volume) and the old linked device by hand.
- Sessions (HA): upgrade every node before relying on paired-node forwards. While versions are mixed, a node still on `0.39.2` answers `409` where an upgraded node answers `421`, and a `0.39.2` node relays an upgraded peer's `421` to the client; retry once every node runs this release.
- Sessions: migration `AddSessionPairedCredential1792900000000` adds the nullable `sessions.pairedCredential` and `pairedCredentialAt` columns. A node whose stored credentials differ from the set recorded at a session's last `READY` no longer starts it: auto-start and takeover skip it, and `POST /api/sessions/:sessionId/start` answers `409 SESSION_CREDENTIALS_SUPERSEDED` on nodes with `NODE_URL` that did not pair it. The record starts at each session's first `READY` on this release; before any failover, let each linked session reach `READY` on the node that last paired it. On a shared credential volume, a stopped session whose node is down can be deleted directly only after it has reached `READY` once on this release (until then `DELETE` answers `503`: start it with `relink=true`, then delete it). A rollback to an earlier release turns the record into unknown at that release's next `READY`, which admits the session as before.
- Sessions (HA): with `SESSION_PROXY_SECRET` set, `POST /api/sessions/:sessionId/start` and `DELETE /api/sessions/:sessionId` of a stopped session are forwarded to the node that paired it only after that node proves it holds the same secret; while some nodes still run an earlier release, such requests answer `503` on upgraded nodes. Without the secret, paired-node forwarding remains unverified and logs a warning at boot.
- Main database: `migrate:main-to-postgres` now exits 2 when it keeps a PostgreSQL plugin registry row that differs from the source, and 1 when the source `main.sqlite` does not exist; both exited 0 before.
- API (`Idempotency-Key`): five additional `POST` routes now accept the optional `Idempotency-Key` header: `POST /api/sessions/:sessionId/status/send-text`, `POST /api/sessions/:sessionId/status/send-image`, `POST /api/sessions/:sessionId/status/send-video`, `POST /api/sessions/:sessionId/status/send-voice`, and `POST /api/sessions/:sessionId/groups` (alongside the 14 existing single-recipient message send routes); reusing a key with a mismatched route or payload answers `422`.
- SDKs (`0.20.0`): client constructors across all five SDKs (Go, PHP, Python, Java, JavaScript) now trim `baseUrl`/`apiKey` and synchronously reject empty, unparseable, or hostless `baseUrl` values (without repeating credentials/URLs in errors), as well as `apiKey` values (all five SDKs) or `defaultHeaders` values (JavaScript, Python, Java, PHP) containing control or non-ASCII / non-Latin-1 characters.
- Plugins: capability calls from worker-threaded plugins enforce expanded argument budgets before host execution (up to `50,000` expanded nodes, nesting depth `32`, and `4 MiB`, or `128 MiB` for `ctx.net.fetch` and `ctx.conversations.send`), while `ctx.storage.set` admits up to `100,000` expanded nodes and depth `32` (bounded by `PLUGIN_STORAGE_MAX_BYTES`), rejecting larger arguments (`capability arguments rejected: ...`).
- Baileys: `message-secrets.json` flushes on a 15-minute debounce interval (`DEFAULT_MESSAGE_SECRET_FLUSH_DEBOUNCE_MS`) and on session stop rather than after every message; unreadable files are preserved instead of overwritten, and hard process kills (`SIGKILL`) between flushes can lose recent message-secret entries.
- Webhooks (0.39.2): migration `ScopeTerminalWebhookFailureIndexByEvent1792800000000` rebuilds an index on `webhook_delivery_failures`; reverting it deletes dead-letter rows (see `docs/14-migration-guide.md`).
- Config (0.39.2): the boot refuses, naming the key, integers beyond 2^53, `SESSION_LEASE_TTL_MS` above 36500 days, and whitespace-only secrets in production.
- Scripts (0.39.0): `scripts/restore.sh` needs free space for a second copy of each SQLite database.
- Scripts (0.39.2): `scripts/restore.sh` refuses a dangling symlink or a directory at a target path.
- Scripts (0.39.0, HA): `scripts/backup.sh` exits 1 instead of writing an archive without the PostgreSQL main database; `--allow-partial` writes it.
- Scripts (0.39.0): `scripts/backup.sh` exits 1 on an unknown argument.
- Baileys (0.39.0): message secrets move to one `message-secrets.json` and the `message-secret-*.json` files are deleted, so 0.38.0 cannot decrypt votes or edits on earlier messages after a rollback.
- API (0.39.2): an overlapping storage export and import answers `409 Conflict`.
- API (0.39.2): a catalog URL the SSRF guard blocks answers `400`.
- API (0.39.2, whatsapp-web.js): an audio-only video sticker answers `400`.
- API (0.39.2): bulk result `messageId` is cut at 255 characters and `pushName` at 100 code points.
- Plugins (0.39.0): at most 8 concurrent `ctx.net.fetch` calls per plugin.
- Plugins (0.39.0): `ctx.storage.set` refuses binary values.
- Helm (0.39.2): an explicit `null` for `terminationGracePeriodSeconds` renders `90`.
- Helm (0.39.2): `null` entries in `env` and `secretEnv` are left out.
- Go SDK (0.39.0): `DefaultRetryPolicy()` backs off from 1 s up to 10 s.

### Added

- API: five `POST` routes (all four status post endpoints: `send-text`, `send-image`, `send-video`, `send-voice`, plus group creation `POST /api/sessions/:sessionId/groups`) accept an `Idempotency-Key` header, so a retry after a timeout cannot post or create twice.

### Changed

- Docs: describe how the delivery-failure redrive counts a row whose message has a pending delete or edit.
- Docs: the HA limit for changes kept while the database is away now names the redrive and queued attempts.
- Webhooks: the delivery-failure redrive pages past held rows without a timestamp cursor.
- CI: the engine smoke refuses an arm64 image whose chromium major differs from the Dockerfile pin.
- CI: `docs-governance.spec.ts` requires a docs/14 hazards row for every new database migration.
- Image (amd64): update Chrome for Testing from 159.0.8154.59 to 159.0.8154.107, for the browser security fixes released since.

### Fixed

- API: status posts and group creation with an `Idempotency-Key` now release the key on pre-send rejections (unstarted or not-ready sessions, page reloads, missing Baileys recipients, and WhatsApp 4xx group-create refusals) instead of settling it as failed, so a subsequent retry succeeds.
- whatsapp-web.js: fetch inbound media directly instead of giving up when WhatsApp Web has not resolved it, which dropped stickers WhatsApp could still serve; the omitted-media warning now names the exit (its `answer` field becomes `exit`).
- whatsapp-web.js: inbound media WhatsApp Web had not resolved yet is now measured against `MEDIA_DOWNLOAD_MAX_BYTES` by the gateway's own first transfer, and WhatsApp Web's own resolve step runs only after that transfer fails, at most `INBOUND_MEDIA_CONCURRENCY` at once.
- Sessions: keep edits, reactions and received statuses restored from the recovery journal for up to one lease TTL after a restart under a new node id, instead of dropping them.
- Sessions: refuse a start for credentials on another node only when `NODE_URL` is set, so a recreated single-node container pairs again instead of answering `409`.
- Sessions (HA): refuse a start without local credentials for a linked session whose pairing node is not recorded, instead of pairing it fresh on whichever node received it.
- Sessions: a second start of a session already running or starting on this node answers `400` (`Session is already started` or `Session is already starting`) before checking credential placement.
- Sessions (HA): run a forwarded paired-node request on the node whose `NODE_URL` it was sent to when its hop verifies (with `SESSION_PROXY_SECRET` set), its normalized `NODE_URL` matches `pairedNodeUrl`, and it holds local credentials, answering `421` otherwise and falling back on the sender, so a node whose `NODE_ID` changed no longer answers `409` for its own stopped sessions.
- Sessions (HA): answer `503` to a `DELETE` whose paired node cannot be reached instead of deleting the session and leaving its WhatsApp login on that node.
- Sessions (HA): refresh `pairedNodeUrl` at boot for sessions paired to this node, store normalized `pairedNodeUrl` at `READY`, and log a warning at boot (`session_proxy_secret_missing`) on a node with `NODE_URL` and no `SESSION_PROXY_SECRET`.
- Sessions (HA): record a hashed fingerprint and `READY` timestamp for the active credential set (`pairedCredential`, `pairedCredentialAt`), refuse to start or adopt a session from a different credential set (or an untokened `whatsapp-web.js` profile against a current record), allow local `DELETE` fallback on a shared credential volume when the local set matches the recorded fingerprint, and purge the forwarding node's local auth directories after a relayed session `DELETE` removes the row.
- Infra: stop engines started during a data import for sessions the backup does not contain, instead of leaving them running without a row.
- Baileys: messages, edits, reactions and votes received during reconnect catch-up or still inside the adapter when a session stops, restarts or gets a 440/403 close are kept and delivered once it is ready again, for up to seven days.
- Baileys: stop failing a connect when the auth volume refuses the message-secret cleanup or migration, or the session folder cannot be listed; the upkeep is logged and retried by the next write.
- Baileys: never overwrite `message-secrets.json` from a connection that could not read it (EMFILE, EIO); the next connect reads it again.
- Baileys: rewrite `message-secrets.json` at most once every 15 minutes instead of after every message, and on stop.
- Docs: describe when the whatsapp-web.js group list leaves a group out, and that `isAdmin` is absent when the account cannot be found in its roster.
- Docs: say that `MEDIA_CONVERSION_CONCURRENCY` sizes the conversion endpoints and whatsapp-web.js video stickers separately, that a full sticker queue answers 503, and that a video sticker no longer needs an ffmpeg that takes `-vsync`.
- Metrics: say in the help text and docs/10 that `openwa_inbound_media_downloads_total` counts whatsapp-web.js downloads only and stays 0 on Baileys.
- Dashboard: bound requests on silence instead of total time, so a long export, media download or large page that keeps arriving is no longer cut, and report a request that got no answer in time as possibly applied.
- Dashboard: give a failed file send back to the composer with its Idempotency-Key, so an unchanged resend cannot send the file twice, and treat a lost connection, a proxy 502 and a send still in progress as an uncertain outcome.
- Dashboard: warn on sign-out unless the gateway itself confirmed it, since a proxy's 401, 404 or own page leaves the session cookie valid.
- Dashboard: show an uncertain status post or group creation as possibly done, and resend an unconfirmed bulk batch under its batch ID so the gateway refuses a duplicate.
- Dashboard: let a key that may post statuses but not read them reach the status composer.
- Dashboard: the relink confirmation says the credentials may be elsewhere and what relinking leaves behind.
- PHP and Python SDKs: remove the API key and default headers from the request attached to an exception, and drop call arguments from PHP SDK exception stack traces.
- JavaScript SDK: API errors report their SDK class name as a constant, so minified bundles keep it; a caller's own subclass of an SDK error now reports the SDK class name unless it sets its own.
- SDKs: refuse a base URL without a host, or one their URL parser rejects, at construction without repeating it (Go, PHP, Python, Java, JavaScript), redact the query after a quote or parenthesis in any URL of an error message, and find a password's `@` past a backslash in JavaScript; the WHATWG `https:/` and backslash forms are handled by the JavaScript SDK only.
- SDKs: redact URLs in error messages without rewriting them (case, encoding, port) or eating the punctuation after a query.
- SDKs: keep the transport error's class, clean cause chain, and stack frame line numbers when redacting a URL from it (JavaScript, Python, PHP).
- SDKs: make error-text URL redaction linear across all five SDKs and truncate error text above 64 KB at a word boundary so long transport messages do not stall callers.
- Config & scripts: a padded `SESSION_DATA_PATH` or `BAILEYS_AUTH_DIR` keeps using the directory earlier releases created while the trimmed one holds no sessions, the boot log says how to move it, and `scripts/lib-env.sh` (used by `backup.sh` and `restore.sh`) preserves `PLUGINS_DIR`, `PLUGIN_STATE_DIR`, `BOOTSTRAP_KEY_FILE`, and `RECOVERY_JOURNAL_PATH` as-written (`backup.sh` still archives padded `PLUGINS_DIR`, `PLUGIN_STATE_DIR`, and `BOOTSTRAP_KEY_FILE`, while `restore.sh` handles `RECOVERY_JOURNAL_PATH`) while trimming other runtime keys the way the app does.
- Database: `migrate:main-to-postgres` reports plugin registry rows it keeps because PostgreSQL already holds different settings, exits 2 in that case, adds `--replace-plugin <id>`, names an active Default Admin Key present only in PostgreSQL, and fails when the source `main.sqlite` is missing.
- Database: `migrate:main-to-postgres` also copies plugin storage keys saved in the format used before v0.7.9.
- Recovery journal: complete partial `writeSync` writes across both record appends and snapshot rewrites instead of leaving torn lines or truncated snapshots, and treat zero-byte writes as failures.
- Search: the contains index build now retries a busy or briefly unreachable database without limit and any other database error three times, 30 s apart, before reporting the index as failed.
- Export: read ingress events and integration delivery failures in byte-bounded chunks, like the webhook outbox.
- Docs: give the PostgreSQL key-recovery and pepper-reset commands in docs/04 with the `MAIN_DATABASE_*` connection settings, and say that key changes reach every node on a PostgreSQL main.
- Docker: an arm64 build from source warns instead of failing when Debian ships a new chromium major.
- Plugins: `ctx.storage.set` now takes values expanding to up to 100,000 nodes (up from 50,000) so large plugin buffers persist, and capability argument limits are documented in `docs/19-plugin-architecture.md` and `docs/30-plugin-sandboxing.md`.
- Plugins: an ingress handler that returns a non-string body or header, or a status outside 100-599, no longer fails a delivery it has already handled; the value is ignored, as before 0.39.2.

### Security

- Sessions (HA): when `SESSION_PROXY_SECRET` is set, send a caller's credentials to a stopped session's paired node only after that node proves it is a member of the cluster at the stored address.

### Documentation

- Docs (HA): require `NODE_URL` to be a per-node name that stops resolving when the node is gone, document `421` and `503` answers in OpenAPI, `docs/06-api-specification.md`, and SDK `delete` docstrings, and add a runbook for removing a session whose paired pod is gone.
- Docs (HA): state that per-pod volumes give linked sessions no failover, add a runbook for removing credentials left by a relink, document `409 SESSION_CREDENTIALS_SUPERSEDED` and `AddSessionPairedCredential1792900000000`, and clarify `SESSION_LEASE_TTL_MS` failover behavior in `.env.example`.

## [0.39.2] - 2026-12-16

### Added

- Plugins (HA): wire `PLUGIN_REGISTRY_RESYNC_INTERVAL_MS` to `plugins.registryResyncIntervalMs` so operators can tune the PostgreSQL registry resync fallback interval (default `15000` ms).

### Fixed

- Integrations: mark BullMQ-dead-lettered ingress events `failed` instead of `dispatched`, require a post-dead-letter `lastDispatchAt` before skipping redrive, and skip duplicate redrive jobs when a live or completed reconciler job already exists.
- Integrations: restore held events when queue inspection or enqueue fails or Redis is unreachable, preserve worker-settled `dispatched` rows during redrive, ignore actively claimed DLQ rows during `-requeued-*` dedup, and tolerate SQLite whole-second timestamps in `isEventAlreadyDispatched`.
- Webhooks: omit `replayData` on `fromKeptCopy` redrives, enforce `isMessageHeld` on direct delivery failures and operator redrive, re-check live outbox state before persisting replay-exhaustion payloads, and scope `webhook_delivery_failures` (`ScopeTerminalWebhookFailureIndexByEvent1792800000000`), backup import deduplication, failure clearing, reconciler checks, and `isLocallyPending` by `event` so Note-to-Self `message.sent` and `message.received` deliveries never collide.
- Webhooks: skip failure recording when replay-exhausted messages are held, deleted, or unreadable, fail closed on unreadable outbox checks in both direct delivery and `WebhookProcessor.replayCopy`, and advance redrive batches past held rows with an immutable snapshot keyset cursor.
- Plugins (HA): preserve built-in base config on PostgreSQL row-locked config updates, serialize per-session config writes with `SELECT ... FOR UPDATE`, fall back cleanly on malformed `updatedAt` values during legacy `registry.json` import, rethrow caller validation errors verbatim from durable config patches, preserve in-memory `sessionConfig` when a patch callback does not run, compare plugin configs independent of PostgreSQL JSONB key ordering, and reject NUL bytes in plugin manifests, archives, and all PostgreSQL registry writes without mutating in-memory state.
- Plugins & sandbox: enforce visited-node, depth, and expanded-byte budgets (including extra array properties and backing `ArrayBuffer` slices) on `cap`/`hook-result`/`search-result` IPC payloads, subscription log relays, and `DeliveryPreflight` JSON serialization while preserving large media hook payloads and streaming webhook send-dedup digests up to the capability byte limit, separate omitted-property caps from real JSON bytes and handle boxed primitives in plugin storage quota checks, fail fast on worker dispatches once `terminate()` starts, validate capability permissions and argument shapes before execution, catch `onConfigChange` failures, make `containsNul` iterative, and cap/whitelist `PluginSearchProvider` results.
- Baileys: strip all protocol noise keys including `senderKeyDistributionMessage` when forwarding messages, discard open prior auth stores on corrupt-creds quarantine inside the `creds.json` lock, preserve original write errors when atomic auth-store temp cleanup fails, and retain failed secret flushes for reconnect, remove only OpenWA listeners on socket detach so Baileys internal cleanup runs, skip first-sync settlement during unlink teardown, fence `BaileysSessionStore.markDeleted` and `ChatStateStoreService.forget` against session clears, decode plain serialized `Long` objects in edit timestamps and inbound media declared sizes, map profile, call-link, and blocklist IQ refusals and throttles, normalize sticker image MIME types case-insensitively, and respect `AbortSignal` in `BaileysVersionResolver`.
- Baileys: serialize `ChatStateStoreService.replayWrite` on the per-session write chain with generation checks and recheck socket generation after recording LID mappings on poll event responses.
- whatsapp-web.js: keep active LID-addressed groups in `getGroups` when self LID is unavailable or participant WIDs cannot be read, keep `@lid` self identities separate from phone numbers, return `undefined` for `isAdmin` when self cannot be matched, flip pairing markers on QR/`UNPAIRED` events, refused-link logouts, and partial `clearLocalAuth` failures, and convert video stickers through OpenWA's bounded `ffmpeg` runner with resilient temp-dir cleanup, MIME parameter stripping, and `400` classification for audio-only inputs.
- Sessions & database: verify linked Baileys `creds.json` (`me.id` and `account`) and `whatsapp-web.js` pairing markers in `EngineFactory.hasAuthCredentials`, defer `relink=true` `pairedNodeId` clearing until `initializeEngine` succeeds without racing `onReady`, post-`READY` disconnects, or pre-relink parked affinity, park and settle empty-phone `onReady` `pairedNodeId` updates without discarding parked unlinks or `pushName` writes, release stopped orphan sessions when `POST /api/infra/import-data` rolls back, preserve `allowUnowned` recovery writes across all session callsites while honoring `hasLostLease`, clamp `sessions.pushName` to 100 code points across entity writes and data imports, guard `MessageRecoveryPark.keepChange` against concurrent `releaseParked`, preserve the intact on-disk recovery journal on compaction or delete flush errors, use `IF EXISTS` in `AddMessageStatus` SQLite revert, and validate NUL bytes, JSON object structure, non-negative counts/byte sizes, non-empty IDs, `int32` bounds, and `varchar` lengths across all tables in `migrate-main-sqlite-to-postgres`.
- Infra, storage, catalog & metrics: map `SsrfBlockedError` to `400` in `CatalogService.sendProduct`, add mutual exclusion between storage export and import with atomic staged local writes that clean partial temp files on write errors, reserved `.openwa-tmp-*` keys, and boot temp cleanup, reject whitespace-only secrets in production and trim numeric, path, and selector env fields consistently across boot security, config loading, Redis options, ffmpeg, recovery journal, config saves, Docker specs, and CLI data sources, forward `MAIN_SQLITE_PATH` in Compose and `.env.example`, switch `MetricsService` cache and stale-stats deadlines to a monotonic clock, and stage private files atomically at mode `0600` with external symlink snapshots, dangling symlink and directory-target refusal, bare `..` tar checks, and exit temp cleanup in `scripts/restore.sh`.
- Bulk messaging & status: finish marking orphaned batches `FAILED` even when result flushes throw, clamp bulk `messageId` lengths to 255 characters, commit `cancelBatch` before updating active-batch state, validate status media payloads before entering the send circuit breaker, and URL-encode status `mediaUrl` segments.
- Dashboard: raise timeouts on slow session (`forceKill`, `stop`, `delete`, `logout`), bulk, media, plugin, and `contactApi.profilePictures` requests, add `?relink=true` confirmation (with automatic QR modal opening, concurrent-409/unmount/fetch-failure guards, and modal busy locks) for `409 SESSION_CREDENTIALS_ON_OTHER_NODE` and in-flight stop guards, stop reusing rejected `Idempotency-Key` values after `409`/`422`/`400` key errors, treat per-key `409` idempotency responses as non-refusal, restore reply targets on failed text sends without leaking them across unmounts or failed attachments, preserve per-group retry keys and uncertain alerts on partial multi-group sends, and lift `ChatThread` button locks into `useChatMessageActions` across room close and tab switches.
- Dashboard: add synchronous in-flight mutation locks and busy modal close locks across chat sends, message tester, API keys, templates, sessions, webhooks, plugins, plugin instances (including explicit-close one-time secret modals), chat row actions, group creation, status compose, backup/config/restart flows, and number checker, clear stale template delete targets across session switches, gate `contacts:read`, `groups:read`, `messages:read`, `channels:read`, `search:read`, `sessions:proxy`, `status:send`, live `.refetch()` calls, background number/chat lookups, and unblocked-key `PluginInstances` controls cleanly (with manual Baileys status recipients when `contacts:read` is denied).
- SDKs: clamp adjacent, delimiter-bearing, scheme-less, protocol-relative, multi-slash, WHATWG single-slash/backslash, opaque, userinfo-embedded (including `(`, `)`, and `'` before `@`), and extended-query URLs in linear-time redaction across all five SDKs, preserve valid UTF-8 URLs in PHP, drop dirty exception causes/notes/previous chains and custom transport errors in Java (including `SecurityException` and null causes), Python (including `httpx.DecodingError`, `__notes__`, `ExceptionGroup`, non-`RequestError` transport errors, and throwing descriptors/constructors), and PHP (including `TransferException`, `MalformedUriException`, non-public properties and cyclic/object `handlerContext`, safe public method checks, and `$timeout` validation), sanitize `AggregateError`, `DOMException`, non-string `name`/`stack`, prototype/non-enumerable/Symbol properties, `Map`/`Set`/`Headers`/`Request`/`Response`, and cross-realm errors in JavaScript, guard typed-nil direct and wrapped errors across URL redaction, request logging, timeout detection, and retry middleware, preserve outer request URL redaction, redact `url.Error.Op` and opaque URLs while preserving `net.Error` in Go, and strip multi-slash `baseUrl` tails in JavaScript and Java.
- Docker, Helm & docs: default Helm `terminationGracePeriodSeconds` (`90`), `podDisruptionBudget.minAvailable` (`1`), and `serviceMonitor` fields safely when unset or `null` while preserving explicit `0`, accept `null` optional `ingress`, `podDisruptionBudget`, `serviceMonitor`, and `serviceAccount` blocks cleanly across schema, templates, and `NOTES.txt`, probe `127.0.0.1` instead of `localhost` in container healthchecks, add `publishNotReadyAddresses: true` to the raw Kubernetes headless service example, update CI/CodeQL, database, and migration-guide docs, and correct paginated endpoint names in `docs/18-sdk-design.md`.
- Harden Puppeteer argument parsing and JavaScript SDK path trimming against quadratic regex backtracking, restrict dashboard group-picture uploads to JPEG/PNG/WebP, and tighten inline containment checks on filesystem and plugin path helpers.
- Config & infra: fall back to the default in `resolveRequestTimeoutMs` on whitespace-only `REQUEST_TIMEOUT_MS`, inherit `DATABASE_PORT` before `5432` when `MAIN_DATABASE_PORT` is invalid, require safe integers in `resolveNonNegativeIntEnv`, and trim bundled PostgreSQL username and schema defaults in config saves.
- Engine media & Baileys: reject negative, boolean, Symbol, and throwing `.toNumber()` inputs in `parseBaileysNumber` and `coerceDeclaredSize` so malformed protobuf sizes cannot throw or emit negative omitted-media markers.
- Plugins & sandbox: fail fast on paced `dispatchHook` calls after teardown, drain parked `roomWaiters` immediately on `terminate()` or worker exit, and validate `webhook-result` status, headers, and body bounds before resolving.
- SDKs: guard recursive typed-nil errors, multi-wrapped errors, cyclic slice/map errors, and panicking error methods in Go URL redaction and retry helpers, and sanitize boxed `String` objects and `URLSearchParams` in JavaScript transport errors.
- Helm: omit `null` entries in ConfigMap `env`, Secret `secretEnv`, and `NOTES.txt` `NODE_ENV` checks, and omit `resources` and container `securityContext` blocks in `StatefulSet` when set to `null`.
- Dashboard: guard the session `autoRejectCalls` toggle with a synchronous in-flight ref lock to prevent duplicate `PATCH` races.
- Config & infra: trim `REDIS_HOST`, `FFMPEG_PATH`, `NODE_ID`, `NODE_URL`, `S3_KEY_PREFIX`, `BASE_URL`, `DASHBOARD_URL`, `BOOTSTRAP_KEY_FILE`, `BAILEYS_LOG_LEVEL`, and infra config reads consistently so whitespace-only overrides fall back to configured defaults, and validate `DOCKER_HOST` TCP ports in `[1, 65535]`.
- Config & runtime env parsing: align remaining integer environment readers (including `WS_RATE_LIMIT_*` and `SEND_PACING_*`) and boot validation on strict safe-integer parsing with TCP port, `MAX_TIMER_MS`, and 36500-day date-cutoff bounds (covering `SESSION_LEASE_TTL_MS`, retention services, and grace windows), and skip invalid `statement_timeout` values in `postgresUtcExtra`.
- Sessions, recovery & Baileys: cap `RecoveryQueue.drain` wait timers at `MAX_TIMER_MS`, ignore non-numeric reconnect config types in `resolveReconnectConfig`, and route `BaileysPollEventResponses.toPollVoteTimestampMs` and `deviceLinkedAt` through `parseBaileysNumber`.

### Dependencies

- Override transitive `glob` to `^14.0.9` and update transitive `minimatch` to `11.0.13` in the server lockfile.

## [0.39.1] - 2026-12-15

### Fixed

- Release workflow: emit `registry:channel` keys from `promote` job outputs instead of full image refs containing the repository owner so GitHub Actions secret masking on `DOCKERHUB_USERNAME` does not drop the promoted tag list before anonymous verification.

## [0.39.0] - 2026-12-15

### Upgrade notes (behavior changes)

- Sessions (HA): migration `AddSessionPairedNode1792700000000` adds nullable `pairedNodeId` and `pairedNodeUrl` columns to `sessions`; in HA deployments, `POST /api/sessions/:sessionId/start` returns `409 Conflict` (`SESSION_CREDENTIALS_ON_OTHER_NODE`) instead of silently re-pairing when stored credentials live on an unavailable peer pod unless `relink=true` is passed.
- Main database: when moving an existing SQLite `main.sqlite` install onto `MAIN_DATABASE_TYPE=postgres`, run `node --run migrate:main-to-postgres:prod` (or `npm run migrate:main-to-postgres`) before first HA boot while keeping the same `API_KEY_PEPPER`.

### Added

- Sessions (HA): record per-node credential affinity (`pairedNodeId` / `pairedNodeUrl`) on `READY`, forward stopped-session `start` and `delete` requests to the paired pod, and add optional `relink=true` on `POST /api/sessions/:sessionId/start` (and matching options across all five SDKs) for explicit re-pairing on a replacement pod.
- Database: add an idempotent SQLite-to-PostgreSQL main migration helper (`npm run migrate:main-to-postgres` / `node --run migrate:main-to-postgres:prod`) copying `api_keys`, `audit_logs`, `plugin_registry`, and `plugin_kv` with `ON CONFLICT DO NOTHING`, plus a boot warning when PostgreSQL `main` starts alongside an unmigrated `main.sqlite`.
- Metrics & observability: expose `openwa_inbound_media_downloads_total{outcome}` (`ok`, `omitted_cap`, `omitted_error`, `omitted_timeout`) in `/api/metrics`, emit a once-per-WhatsApp-Web-build summary warning on inbound media download errors, and log `idb_backend_selected` (`leveldb_stage`, `legacy_sqlite`, or `custom_args`) at whatsapp-web.js startup.
- Dashboard: attach `Idempotency-Key` headers to single-recipient sends and surface uncertain send outcomes when the gateway responds `409 IDEMPOTENCY_OUTCOME_UNKNOWN`.
- CI & release: add `.github/workflows/codeql.yml` static analysis (`javascript-typescript`, `go`, `python`, `java-kotlin`), `release.yml` `workflow_dispatch` (`dry_run: true`) rehearsal mode, a two-node PostgreSQL + Redis HA smoke (`scripts/ha-ci-smoke.mjs`), and an arm64 `EXPECTED_ARM64_CHROMIUM_MAJOR` drift check in `security-scan.yml`.

### Changed

- Baileys: store `message-secret` auth keys in a single bounded `message-secrets.json` file per session (10,000-entry LRU, 30-day TTL, debounced atomic writes) and migrate/unlink legacy `message-secret-*.json` files on startup.
- Plugins: serialize cross-replica PostgreSQL `plugin_registry` wildcard and base config updates with `SELECT ... FOR UPDATE`, add a 15-second periodic resync fallback (`plugins.registryResyncIntervalMs`), reject binary payloads in `ctx.storage.set` before `JSON.stringify`, and enforce a per-plugin fair-share cap of 8 concurrent `ctx.net.fetch` calls within the global cap of 16.
- Scripts: make `scripts/backup.sh` exit non-zero (unless `--allow-partial` or `OPENWA_BACKUP_ALLOW_PARTIAL=1` is set) when `MAIN_DATABASE_TYPE=postgres` targets a separate PostgreSQL host/port/database/schema or `DATABASE_TYPE` is SQLite, and stage SQLite restores via `.restore-tmp` atomic rename with `ERR`-trap safety snapshot reporting in `scripts/restore.sh`.
- Go SDK: raise `DefaultRetryPolicy()` backoff to 1s base / 10s max with equal jitter and export typed group request structs (`ParticipantsRequest`, `GroupSubjectRequest`, `GroupDescriptionRequest`, `GroupMemberLabelRequest`).
- CI & Docker: deduplicate PostgreSQL specs behind `scripts/run-pg-specs.mjs`, re-check live registry channels in `release.yml` `promote` before moving `latest` or `X.Y`, validate `docker-compose*.yml` in `chart`, verify LevelDB IndexedDB creation in `scripts/smoke-test-engine-libs.sh`, and add network retry hardening to `Dockerfile`.

### Fixed

- whatsapp-web.js: resolve the MMS media type via `WAWebMmsMediaTypes.getMsgMediaType` (with `mediaData.type`, `interactiveHeader.mediaType`, and `mimetype` fallbacks) before calling `downloadAndMaybeDecrypt`, fixing inbound media downloads on WhatsApp Business `interactive` messages and other composite media types ([#2312](https://github.com/rmyndharis/OpenWA/issues/2312)). Thanks @robbie-thompson for the report.
- whatsapp-web.js: filter left groups from `getGroups`, expire cached phone-to-LID send IDs after 15 minutes, abort over-cap and timed-out inbound media transfers inside the page, and allow-list valid MMS media types before composite fallback.
- Baileys: flush `sock.ev` on transient connection closes before leaving `READY`, decode group and newsletter `<status>` stanzas in `scripts/patch-baileys-status-ack.js`, strip `messageContextInfo` when forwarding messages, restrict chat-state routing and deletion marks to confirmed LID mappings, restart the registration socket when pairing-code RPC fails, handle plain `Long` objects in `toUnixSeconds`, and suppress teardown limiter errors during inbound message handling.
- Sessions (HA): skip linked sessions without local auth credentials during boot auto-start and takeover sweeps, fence message projector revokes and journal-restored recovery writes on cluster ownership and boot recovery, guard orphan teardown starts, renew lapsed own leases with post-SQL claim generation checks, scrub ownership and `pairedNodeId`/`pairedNodeUrl` from backup exports while preserving destination affinity on in-place restores, and unify shared main-DB proxy checks.
- Plugins & integrations: await `PluginStorageService` hydration in `PluginLoaderService` and `EngineFactory` before boot scan and built-in engine registration, close the duplicate-delivery window between integration redrive and reconciler, use a monotonic clock for webhook deadlines, avoid phantom PostgreSQL base-host redirect sanitization on stale replicas, and bound sparse-array traversal during `ctx.storage.set` quota pre-checks.
- Data, search, storage & messaging: preserve inherited PostgreSQL `DATABASE_NAME` in `MAIN_DATABASE_NAME` when switching the data DB to SQLite, bound `webhook_outbox_events` export batch memory, preserve the recovery journal when boot rewrite fails, reject tar directory entries declaring non-zero size during storage import, skip redundant SQLite FTS boot checks while rethrowing non-corruption errors, persist bulk item results before progress checkpoints, preserve repeated query arrays for `400` validation, and drop the legacy cold-chat SQL fallback.
- Dashboard: add request/blob/auth timeouts, isolate modal pending state, surface failed sign-out with bounded logout wait, filter `hdCopyOf` previews, fit the API keys table cleanly at 1440px, and align `EngineHistoryMessage` with `ChatHistoryMessageDto`.
- SDKs: redact URLs and paths in Go and PHP errors, gate `Idempotency-Key` routes cleanly, align JavaScript and Python error and null-array formatting, and keep operation type bindings aligned.

### Dependencies

- Update `i18next` to 27.2.12, `lucide-react` to 1.90.0, and `minimatch` to 11.0.13 in the dashboard bundle.
- Update `protobufjs` to 7.6.6, `terser` to 5.51.4, `hono` to 4.13.27, and `@hono/node-server` to 2.1.12 in the server lockfile.

## [0.38.0] - 2026-12-14

### Upgrade notes (behavior changes)

- Image: global `npm`, `npx`, and `corepack` are removed from the production image; run in-container migrations with `node --run migration:run:prod` (and `migration:revert:prod` / `migration:show:prod`, plus the `:main:prod` equivalents for the main DB) instead of `npm run`.
- Main database: migration `CreatePluginRegistryAndKvTables1795000000000` adds `plugin_registry` and `plugin_kv` to the main database; before rolling back to `0.37.0` with `main.sqlite` kept, run `node --run migration:revert:main:prod` in the new image until `node --run migration:show:main:prod` lists it pending, or `0.37.0` refuses to boot with `MainSchemaMismatchError` (see `docs/14-migration-guide.md`).
- Bulk messaging: migration `AddMessageBatchResultsAndMessageIndexes1792600000000` stores new bulk item outcomes in `message_batch_results` instead of `message_batches.results`; before rolling back to `0.37.0` with the database kept, run `node --run migration:revert:prod` in the new image to copy results back into `message_batches.results` (see `docs/14-migration-guide.md`).
- Infra: `PUT /api/infra/config` and `GET /api/infra/storage/export` return `409 Conflict` when concurrent config writes or storage exports overlap.
- Baileys: image, product, and image status sends reject SVGs and images over 50M pixels with `400` before writing to the socket.
- Go and Java SDKs: `CreateCallLinkRequest.StartTime` / `CreateCallLinkRequest.startTime` changed from `float64` / `Double` to `int64` / `Long` to match the integer OpenAPI contract.

### Added

- Messages: on Baileys, the message a contact sends by tapping a Meta Click-to-WhatsApp ad carries `adReferral` (the ad's id, link, headline, click id and conversion source) in `message.received` and `metadata.adReferral`, so a client can tell which ad brought each contact ([#2301](https://github.com/rmyndharis/OpenWA/issues/2301)). Thanks @csura-jflores.
- Horizontal scaling: opt-in `MAIN_DATABASE_TYPE=postgres` stores `api_keys`, `audit_logs`, `browser_sessions`, `plugin_registry`, and `plugin_kv` in PostgreSQL with a dedicated `migrations_main` ledger.
- Horizontal scaling: Redis pub/sub propagates API key, browser session, plugin registry, and WebSocket evictions across replicas, and session proxy requests forward the `openwa_session` cookie.
- Helm chart: support `replicaCount > 1` with Downward-API `NODE_ID`/`POD_NAME`, headless `NODE_URL`, configurable `clusterDomain`, and 63-character-safe headless service naming.
- Bulk messaging: store per-item bulk send outcomes in child table `message_batch_results` instead of rewriting `message_batches.results` JSON on every send.
- Database: add composite and partial `messages` indexes (`IDX_messages_createdAt_direction_sessionId`, `IDX_messages_sessionId_chatId_direction_createdAt`, `IDX_messages_mediaPath_createdAt_id`) and drop the redundant `messages(status)` index.
- SDKs: add deterministic OpenAPI wire type generation (`scripts/generate-sdk-types.mjs`) across JavaScript, Python, Go, Java, and PHP with a CI drift check (`npm run check:sdk-types`), and replace the remaining inline `@ApiBody` schemas with `AddLabelDto` and `SubscribeChannelDto`.
- CI: add a scheduled `chrome-drift` check in `security-scan.yml` comparing the Dockerfile Chrome for Testing pin against Stable.

### Changed

- Baileys engine: upgrade `@whiskeysockets/baileys` 7.1.1 to 7.2.0 (`libsignal` 7.0.0 to 7.0.1, `baileys-core` 0.6.1, `protococktail` 3.x), retire `scripts/patch-baileys-ciphertext-retry.js` (now upstream), narrow `scripts/patch-baileys-pairing.js` to the QR-timer and closed-socket guards in `socket.js`, adapt `scripts/patch-baileys-status-ack.js` to the new `handleStatus` shape, and add `listIds` to `useAtomicMultiFileAuthState` for `message-secret` cleanup.
- Plugins: migrate local KV storage in `PluginStorageService` to per-plugin-queued async `fs.promises`, drain writes on teardown/uninstall, enforce symlink/realpath containment, and bound `PluginWorkerHost` `storage.*` queues with webhook timeout eviction.
- Image: strip global `npm`, `npx`, and `corepack` from the production stage and remove all 22 `node-tar` `.trivyignore` entries.
- Compose: pin `postgres:16-alpine` and `redis:7-alpine` by multi-arch digest in `docker-compose.yml` and cap `/tmp` tmpfs mounts to `512m` (`rw,noexec,nosuid,size=512m`).
- CI: verify `js-sdk-release.yml` npm/undici tarballs by SHA-512, build and smoke-test arm64 release images natively on `ubuntu-24.04-arm`, split `audit` from `lint` in `release.yml`, and paginate staging package cleanup.
- Build and tests: add `OPENWA_SKIP_DASHBOARD_POSTINSTALL` and shell-free dashboard installs in `scripts/postinstall.js`, and consolidate `test:docs` into `jest.docs.config.cjs`.
- Code structure: split `dashboard/src/pages/Chats.tsx`, `MessageProjectorService`, and `BaileysEvents` into smaller collaborator modules with no public API change.

### Fixed

- Baileys: close a reconnect-drop race during startup, abort reconnects on terminal 440/403 closes, run full local cleanup on pre-socket `logout()`, and fence/drain atomic auth-store writes across `disconnect()`, `destroy()`, `clearAuthState()`, terminal closes, `logout()`, and `EngineFactory.purgeSessionData()`.
- Baileys: preserve `429` throttling errors in `send()` and `sendProduct()`, map `groupMetadata()` failures in `deleteMessage()`, fence group ack aggregation on store generation, and drain `releasedChatUpdates` before emitting in the event-buffer patch.
- whatsapp-web.js: cancel in-flight onboarding probe timers, skip post-teardown dialog diagnostics on disconnect or destroy, and refund cold-reachout budgets when pre-write group checks hit dead-page transport errors.
- Webhooks: delay retries on transient Redis/DB errors instead of recording payload-less failures, consult stored message changes before stale `unwrittenChange` marks in `deliver()` and `replayCopy()`, and isolate Note-to-Self `message.sent` and `message.received` outbox rows.
- Webhooks: fix a `writeJobMarks` microtask race, clamp hold-wait delays to `[1000, 2147483647]` ms, and handle `BigInt`, invalid dates, and empty `statusId` in idempotency keys.
- Plugins: guard worker capability error replies against closed ports, coalesce concurrent send-dedup waiters without TTL bypass, cap `manifest.id` at 120 characters, CAS-gate dead-letter retirement, and retire malformed redrive rows.
- Integrations: withhold shared wildcard `plugin.config` from concrete instances, and retract both secret and non-secret keys when a wildcard instance is disabled, removed, or narrowed.
- Plugins (HA): apply atomic PostgreSQL `plugin_registry` patches, schema default seeding, and per-session `sessionConfig`/`activeSessions` deltas without clobbering peer writes, await durable registry writes on install/update, delete registry rows from PostgreSQL even on cold local replica caches, preserve extension defaults during remote sync, and fence remote reconciles behind active local lifecycle operations.
- Runtime: fix `SendPacingService` cold-cap double counting on repeat sends, select `echoOf` in `MessageSendService.rerunSentWrite()`, clear `MessageProjector` ack-reconcile timers on shutdown, and fence async inbound, history, status, and mutation paths on cluster ownership loss.
- Storage and infra: reject trailing-slash and case variants of `.fallback-sync-pending`, rebuild corrupted SQLite `messages_fts` tables when triggers already match, schema-qualify PostgreSQL `DROP INDEX`/`DROP TABLE` migrations on custom `search_path`, bound `openSqliteReader` busy timeouts to signed 32-bit integers, and cover `MAIN_DATABASE_TYPE=postgres` across secret validation, split-DB config saves, Compose Postgres init (including `MAIN_DATABASE_USERNAME` fallback), and host-pin restart guards.
- Auth, audit, and query validation: serialize replacement browser-session logins against cap races, prevent `ActiveKeyIndex` in-flight loads from resurrecting evicted credentials, evict only stale sockets on authorization sweeps, clamp `audit_logs` columns for PostgreSQL, reject non-scalar or NUL query filters across audit, webhook failures, messages, contacts, sessions, and search, and fix IPv4-mapped IPv6 CIDR and `%zone` matching.
- Dashboard: update `role`, `scoped`, and cached actor state on live WebSocket authorization eviction, preserve manually marked-unread (`-1`) chats on unseen leave or load error, fix cross-tab re-login races and `403` chat-restricted session probes, and resolve cached `@lid` phone numbers across row actions and the Unknown filter.
- Java SDK: serialize explicit `null` fields on generated `OpenApiSchemas.MuteChatDto` and `UpdateSessionProxyDto` payloads and reject literal backslash dot-segments in `Http.buildUrl`.

### Security

- WebSocket & MCP: short-circuit in-flight `subscribe` re-validation on evicted sockets before emitting, disconnecting, or joining rooms, and enforce `groupId` length caps on group write tools.
- Docker & Storage: enforce `STORAGE_IMPORT_MAX_BYTES` and `STORAGE_IMPORT_MAX_TOTAL_BYTES` on non-regular tar entries during archive import, canonicalize `SESSION_DATA_PATH` with `cd -P` before clearing Chromium `Singleton*` locks in `docker-entrypoint.sh`, and use `lstat` when sweeping stale import temp directories.

### Dependencies

- Update `helmet` to 9.0.0, `@aws-sdk/client-s3` to 3.1189.0 and `bullmq` to 6.7.13 in the gateway.
- Update `@fontsource-variable/*` fonts to 5.3.1, `@tanstack/react-query` to 5.108.7 and `lucide-react` to 1.89.0 in the dashboard bundle.
- Update `vite` to 8.4.2 and `jsdom` to 31.2.0 in the dashboard, `eslint-config-prettier` to 10.2.0 in the gateway, and `@types/node` to 22.20.8 and `typescript-eslint` to 8.75.0 in both; these are build, lint and test tooling only.
- Update `guzzlehttp/guzzle` to 8.7.0 in the PHP SDK lockfile (closing `GHSA-q8xj-qg45-4pvq`) and `maven-surefire-plugin` to 3.7.0 in the Java SDK; these touch development and test setups only.

## [0.37.0] - 2026-12-11

### Upgrade notes (behavior changes)

- The amd64 image moves from Chrome for Testing 158 to 159.
- An amd64 rollback to 0.36.0 or earlier deletes the stored whatsapp-web.js logins (Baileys sessions are unaffected) unless `sessions/` is restored from a backup taken before the first start on 0.37.0 (see `docs/11-operational-runbooks.md`).
- The arm64 image runs the chromium Debian ships when it is built, whose major can differ between releases.
- WebSocket: an `unsubscribe` that names `events` leaves only the rooms of those events, where 0.36.0 ignored the field and left every room of the session.
- WebSocket: an `unsubscribe` whose `events` is not an array or names no recognized event is rejected with `INVALID_EVENTS`.
- WebSocket: to leave every room of a session as before, send no `events`, or `"*"`.
- WebSocket: a chat-restricted key whose `"*"` subscription is narrowed by a blocked chat event joins one more room per allowed group or privacy id, for `chat.update`.
- WebSocket: such a subscription close to the 4096-room limit can therefore be refused with `TOO_MANY_SUBSCRIPTIONS`.
- Baileys: the migration `AddChatStateDeletionFloor1792500000000` adds a nullable `deletionFloor` column to `chat_states`; before a rollback to 0.36.0 that keeps the database, run `npm run migration:revert:prod` in the 0.37.0 image, or 0.36.0 lists a chat deleted on the phone or through the API and re-created by a message as an empty chat when the gateway holds none of its messages (see `docs/14-migration-guide.md`).
- Baileys: a rollback that imports a 0.37.0 data export into 0.36.0 skips `deletionFloor` and cannot be reverted, so restore the pre-upgrade backup without merging that export to avoid the empty chats (see `docs/14-migration-guide.md`).
- Baileys: editing or deleting a channel message can take up to a minute to answer, so raise a client's request timeout above the SDKs' 30 s default.
- Baileys: deleting a channel post made before 0.37.0 always answers `503`, since the gateway holds no server id for it.

### Added

- Dashboard: Chats can announce new incoming messages with a tone and a browser notification, turned on per session with the bell in the chat list header; a click opens the message in its session ([#2233](https://github.com/rmyndharis/OpenWA/issues/2233)). Thanks @nniejadlik.
- WebSocket: `unsubscribe` takes an optional `events` list and leaves only the rooms of those events, answering with the recognized events it named.
- WebSocket: an `unsubscribe` with `events` absent, `null` or empty still leaves every room of the session.
- Report a chat's mute and archive changes as a `chat.update` webhook and WebSocket event on both engines, with a `changedAt` time to order two updates that arrive out of order; the JavaScript, Python, Go and Java SDKs list the event name.

### Changed

- Baileys engine: `@whiskeysockets/baileys` 7.0.0-rc14 to 7.1.1 and `libsignal` 6.0.0 to 7.0.0; the media stream, media signal and app-state patches are removed, as the library carries those fixes ([#2251](https://github.com/rmyndharis/OpenWA/issues/2251)). Thanks @ulises2k and @Purushotham-Prajapati-24.
- Baileys: a send whose recipient lookup WhatsApp never answers fails with `503` within a minute, with nothing sent and a keyed send's `Idempotency-Key` freed.
- Baileys: editing or deleting a channel message waits up to a minute for WhatsApp's acknowledgement.
- Baileys: a channel message edit or delete answers `403` when WhatsApp refuses it and `503` when no acknowledgement arrives within a minute.
- Baileys: deleting a channel post the gateway holds no server id of, such as one made before 0.37.0, answers `503` without sending anything.
- Baileys: `scripts/patch-baileys-ciphertext-retry.js` lets a message that decrypts only on a retry update its chat and report its RSVP, which 7.1.1 skips as a repeat.
- Baileys: `scripts/patch-baileys-status-ack.js` replaces the `<status>` handler the library now registers, keeping one plain ack for every outcome.
- Baileys: `scripts/patch-baileys-sync-actions.js` passes on the date of each app-state chat action and the messages a chat deletion covered, which 7.1.1 drops.
- WebSocket: a chat-restricted key takes one room per allowed phone number instead of two, so its connection can follow twice as many.
- CI: the image is built once per architecture, on a native runner and alongside the other jobs; a `publish` job tags it `:<sha>` once every job has passed, and `:main` while the commit is the branch head.
- CI: a pull request that changes only documentation skips the dashboard, shell script, chart, build and image jobs.
- CI: the non-root and engine-library image smoke tests run on the arm64 build as well as the amd64 one.
- Image (amd64): update Chrome for Testing from 158.0.8127.107 to 159.0.8154.59, for the browser security fixes released since.

### Fixed

- Baileys: an RSVP from the event's own poster, the account's answer from its phone included, is reported as `event.response`; it was dropped in a 1:1 chat, and in a group when the RSVP did not name its poster.
- Baileys: the mute and pin a newly linked account syncs for a chat its recent history does not carry are kept, and so is its archive while the account keeps chats archived; the chat is listed with them.
- Baileys: a chat's mute, archive or pin change made while linking still synced is applied at once, not held until the chat's history arrives.
- Baileys: a history sync chunk no longer overwrites a chat's newer mute, archive or pin, including a change that arrives just before the chunk.
- Baileys: a contact's status no longer rewrites the stored lid pairing and session on every delivery, and a poster's new number is learned without a lookup.
- whatsapp-web.js: a chat deleted on the phone or through the API no longer comes back as an empty chat in the chat list.
- Baileys: a chat deleted on the phone while the session was unlinked is no longer listed after it links again, nor after a restart unless the read of its stored messages fails or takes over ten seconds.
- Baileys: a message the gateway cannot read, with no text, that came before a chat was deleted on the phone no longer lists the deleted chat again.
- Baileys: a message sent after the newest one a chat deletion removed or named re-creates the chat however late it arrives.
- Baileys: a chat deleted on the phone is listed again, with its state and without the messages the deletion covered, when a mute, archive, pin or unread mark is set on it afterwards.
- Baileys: once the gateway knows both holders of a reassigned phone number, deleting one holder's chat no longer hides or breaks the other's.
- Baileys: a chat deleted on the phone and re-created by a new message no longer lists its other spelling (phone or lid) with the last message from before the deletion, also after a restart and when the gateway learns of the deletion after that message.
- Baileys: an update dated before a contact's chat deletion no longer applies to the chat once a new message has re-created it.
- Baileys: a read mark, clear or delete of a re-created contact chat no longer keys a message from before its deletion.
- Dashboard: a read followed by a pin, archive, mute or rename of the chat no longer hides the unread count of a newer message.
- Dashboard: messages in a chat the list does not show reload the chat list at most once a minute, not once per message.
- Baileys: a send, reaction, edit, delete, pin, status post or status delete that failed before anything was written, after a reconnect or stop, no longer answers that it may have happened, and frees its `Idempotency-Key`.
- Sessions: deleting a session, or importing data that replaces the sessions, drops the state the gateway kept in memory for it (liveness probes, send pacing, cached webhook subscriptions, failing-receiver marks, edit marks), where each deleted session left a small entry until a restart.

### Security

- Baileys: a Signal session opened, closed or pruned is no longer printed to the process output.
- Baileys: a retry receipt is answered only with a message the account sent.
- Baileys: the Noise handshake checks that the server's certificate is for the key the server presents.
- Baileys: a downloaded media file is fetched from WhatsApp media hosts only, redirects included.
- Baileys: a downloaded media file that fails its MAC check or is cut short is not delivered with its message.
- Baileys on Windows: a backslash in a key id is mapped in the auth file name like a slash.
- Override `unzipper` to `^0.12.5` (0.12.5 installed), closing GHSA-2756-j7rr-9464, a path traversal on archive extraction.
- `whatsapp-web.js` 1.34.8 pins `unzipper` 0.12.3 for its `RemoteAuth` strategy, which OpenWA does not use.
- Image (amd64): the Chrome for Testing archive is checked against a pinned sha256 before it is unpacked.
- Image: Node.js 22.23.5 to 22.24.0, a security release for the `http`, `http2`, `https`, `tls`, `crypto` and `permission` modules.
- Image: patch npm's bundled Undici to 6.29.2 in the production image and the JavaScript SDK publishing toolchain, closing four advisories, three of them high-severity (GHSA-fgj4-8x8v-fqhm, GHSA-h5rf-4xrf-76mc, GHSA-5p8q-mfqp-v63m).
- Image: npm and the Undici copy it bundles are not on the request path.
- Image: CVE-2026-140118 and CVE-2026-140119 (`tar` 7.5.22) in the npm CLI's own bundle are accepted in `.trivyignore` until npm ships a fixed copy; npm is not on the request path.

### Dependencies

- Update `undici` to 8.14.1 in the gateway, closing the 13 advisories published for 8.13.1 on 2026-12-04, seven of them high-severity; it ships in the runtime tree.
- Update `@aws-sdk/client-s3` to 3.1185.0, `bullmq` to 6.7.12, `ioredis` to 6.1.1, `sharp` to 0.35.6 and `typeorm` to 1.1.4 in the gateway.
- Update `i18next` to 27.2.11, `lucide-react` to 1.88.0, `@tanstack/react-query` to 5.108.6 and `recharts` to 3.11.3 in the dashboard bundle.
- Update `vite` to 8.4.1 and `@vitejs/plugin-react` to 6.3.1 in the dashboard, `concurrently` to 10.1.0 in the gateway, and `eslint` to 10.16.0, `globals` to 17.15.0 and `prettier` to 3.10.2 in both; these are build, lint and test tooling only.
- Update `guzzlehttp/guzzle` to 8.6.2 and `guzzlehttp/psr7` to 3.6.1 in the PHP SDK lockfile; this touches development and test setups only.
- Update the pinned digest of the `tecnativa/docker-socket-proxy` 3.4 image in the bundled Compose file.

## [0.36.0] - 2026-12-08

### Upgrade notes (behavior changes)

- Uninstalling a plugin deletes its conversation mappings with its storage, where it kept their chat ids with no way left to remove them; an adapter that keeps its chat links only in `ctx.mappings` links each chat again after a reinstall.
- Plugins: the `message:sending`, `message:persisted` and `message:failed` hooks get a send's chat id as it is filed, and so do `message:sending` for an edit's chat and `message:sending` and `message:failed` for a forward's source chat (trimmed and in lower case, a phone, privacy, group, channel or broadcast id without anything after a `:`, a phone or privacy id also without the `.0` agent suffix, and a hosted one as its account's `<n>@c.us` or `<n>@lid`), where they got the id as the request wrote it.
- Bulk messages: each `messages[].chatId` is kept, and reported in the batch status, in the form a send first files it under, so entries that differ only in letter case or in a suffix the send drops, and a hosted id and its account's `@c.us` or `@lid` id, collapse as exact duplicates. A message to a number WhatsApp holds under other digits is filed under those digits, or on whatsapp-web.js under the contact's privacy id when WhatsApp answers only that, while its status entry keeps the requested number.
- Messages: a send to an id in upper case, with a suffix after a `:`, with the `.0` agent suffix or in its hosted form is filed under the id WhatsApp writes, where an earlier version filed it under the id as written. Read such a chat's history by that id; the messages an earlier version sent stay where it filed them, and send pacing does not count those left under a `.0` id as history of the number.
- whatsapp-web.js: a send to a phone, privacy, group, channel or broadcast id with a suffix after a `:` that WhatsApp Web refuses, such as `<n>:abc@c.us` or `<id>:5@g.us`, or to a hosted id without its `:99`, or to a phone or privacy id that repeats the `.0` agent suffix, such as `<n>.0.0.0@c.us`, goes to the chat the id names, as on Baileys, where it answered `400`, and so do an action on that chat or one of its messages, a read of its history or labels, a label change and a typing state; one naming an account, group or channel WhatsApp Web refuses still answers `400`.
- API keys: a key restricted to `<n>@c.us` or `<n>@lid` reaches `<n>.0@c.us` or `<n>.0@lid`, the `.0` written once or more, which name the same account, where it was refused with `403`.
- Contacts and messages: a phone id with a `.` or `_` in its user part besides the `.0` agent suffix, such as `62.812.3456.7890@c.us` or `<n>.1@c.us`, names no number: the number check and a Baileys send answer `400`, the LID and phone lookups `null`, and a contact card carries an empty `waid`. Write the number in digits only, such as `6281234567890@c.us`.
- Plugins: each start and each data import hands back a loaded plugin's takeovers in any session it no longer runs on, no instance of it binds and no other node still holds on a live lease once `SESSION_LEASE_TTL_MS` has passed, as an earlier version left them or a backup restores them, so those chats go back to the bot; a global plugin, and one that is not loaded, keep theirs. An earlier version wrote a narrower session list for a plugin that had none recorded, at a restart, a data import or an instance change with a session-restricted key, and that list is kept: before upgrading, read `activeSessions` in `GET /api/plugins/:id`, and to keep such a plugin and its takeovers on every session, send `PUT /api/plugins/:id/sessions` with `{"sessions": ["*"]}`.
- Plugins: a chat a plugin had taken over stays with the bot when the plugin comes back to its session, as when an instance moves away and back or `PUT /api/plugins/:id/sessions` drops the session and adds it again.
- Plugins: a takeover held by a plugin not installed on the gateway running the session, as one a version before 0.25.0 left at an uninstall, no longer keeps the other plugins from its chat; one held by a plugin installed but not running still does.
- Plugins: the conversation mappings an earlier version left at an uninstall count again once that plugin is installed again; install and uninstall it to delete them.
- Integrations: a restart or a data import keeps a plugin with no recorded session activation, as after a reinstall, on every session and adds its enabled instances' sessions, where it narrowed the plugin to those sessions; an import that restores no enabled all-sessions instance of such a plugin that had one leaves it only on the sessions its restored enabled instances bind, as deleting its all-sessions instances does.
- Integrations: an instance update or delete answers `409` and changes nothing while its plugin is installed but not loaded with its sessions or config recorded, where one without config was carried out and the plugin loaded again still bound to the instance's session and config.
- Integrations: an instance create, update, secret regeneration or delete sent while `POST /api/infra/import-data` runs waits for the import to end and rebind its plugins, then acts on the instances it left; an update, regeneration or delete of one the restore dropped, or moved off the key's sessions, answers `404`.
- Integrations: an instance create, update or delete whose plugin binding the database cannot serve answers `503` and puts the instance back as it was, or says that it could not, where it answered success with the binding applied only at the next start, and for a delete never retired.
- Plugins: on PostgreSQL, a `PUT /api/plugins/:id/sessions` sent while `POST /api/infra/import-data` runs that takes a plugin off a session where it holds a taken-over chat waits for the restore to commit, at most `DATABASE_STATEMENT_TIMEOUT_MS`, before it answers.
- Plugins: a config change that moves a host key while `POST /api/infra/import-data` runs holds the plugin's ingress routes, event dispatch and outbound requests until the restore has ended and the secrets that inherit the key are stripped.
- API keys: `allowedIps` holds at most 2000 entries, as `allowedChats` does; a create or update with more answers `400`, and the dashboard's key form names the limit before sending. A key that already holds more keeps working, and the startup log names it in a warning (`api_key_list_over_limit`); `PUT /api/auth/api-keys/:id` replaces its list only with one of 2000 entries or fewer. A key with blocked capabilities that holds more must name `allowedIps` for a key it creates, which cannot take its list, and the dashboard's key form asks for one.
- API keys: `allowedSessions` holds at most 2000 entries, as `allowedIps` and `allowedChats` do; a create or update with more answers `400`, and the dashboard's key form names the limit before sending. A key that already holds more keeps working, and the startup log names it as for `allowedIps`; `PUT /api/auth/api-keys/:id` replaces its list only with one of 2000 entries or fewer.
- PostgreSQL: a database restore and a session delete no longer run at once, where they could deadlock and fail either one: a restore asked for while a session is being deleted answers `409` (`IMPORT_SESSION_DELETE_RUNNING`), and a delete asked for while a restore replaces the database answers `503`; retry either.
- PostgreSQL: a data import and the takeover of a lapsed node's session could deadlock and fail either one. No such session is taken over while an import replaces the database now: a stop or delete of it answers `503`, a start does too unless the import ends while it still waits, and the takeover sweep tries again.
- Data export: an export that prepares for more than 20 s sends a space first, so a later failure cuts the connection instead of answering with a status. The 60-minute limit cuts it too: `503` `EXPORT_TIMED_OUT` is gone.
- Baileys: on SQLite with the data database in WAL mode, a session start whose read of its stored chats takes more than 10 s goes on without them, as on PostgreSQL, and the chat list fills as messages arrive, where the read held the whole gateway until it ended.

### Fixed

- SQLite: with the data database in WAL mode (the default), statistics, search, message lists, media downloads, batch status and the chat list after a restart read message rows on a worker thread, where the dashboard's statistics over a large history on a slow disk held the whole gateway for minutes.
- SQLite: with the data database in WAL mode, receipts, reactions, edits, deletes, history syncs, chat purges, session deletes, data restores and the chat media retention purge read the message and payload rows they change on a worker thread first.
- SQLite: the delivery failure, outbox, dead letter and ingress prunes and the chat media retention purge go through their rows in statements bounded by payload bytes, like the message prunes.
- SQLite: with the data database in WAL mode, webhook deliveries, the sweep of stranded deliveries and webhook redrives read their stored rows, inline media included, on a worker thread first.
- SQLite: a message edited or deleted no longer reads the payload of every other open webhook delivery of its session.
- Webhooks: a message edited or deleted finds what the engine reported for its failed deliveries by index, where it read every outbox row.
- Data export: while it prepares for more than 20 s, as with a large history on a slow disk, it sends spaces between the document's tokens, so a proxy or a browser waiting for bytes no longer gives the download up.
- Data export: a Baileys unlink whose rows are cleared while the export opens no longer leaves the previous account's rows in the archive.
- Sessions: on SQLite, a session delete, message retention and a chat clear remove rows that keep large media inline in smaller statements, and a chat clear pauses between them, so they no longer hold the gateway for long.
- whatsapp-web.js: a browser closed while the WhatsApp Web page loads no longer leaves an unhandled promise rejection.
- whatsapp-web.js: a browser handed over after its session was torn down mid-launch is killed, where it kept running and the next start was refused as already running.
- Data export: on SQLite the database is read on a worker thread, so an export of a large history no longer holds the gateway for seconds at a time.
- Data export: outside WAL mode the database copy is written in smaller steps while the disk is slow, so a step no longer holds the gateway for seconds.
- Sessions: a liveness probe that failed while the gateway itself was held up (a long synchronous database read, a suspended host) no longer counts against the session, where two of them disconnected a healthy one.
- Send pacing: the number WhatsApp resolved a written one to is kept across restarts, in the data database and its backup, where after a restart the next send to the written number could count as a new conversation; so is an id an earlier version filed sends under as written. One the database refuses is kept and stored once it answers.
- Sessions: a stop whose record PostgreSQL cancels on the statement timeout, as while a data import holds the session row, answers `503` where it answered `500`.
- PostgreSQL: any other request that had not acted yet when the database canceled its statement past `DATABASE_STATEMENT_TIMEOUT_MS`, as an integration instance change waiting for another gateway's data import, answers the retryable `503` where it answered `500`.
- PostgreSQL: a request whose transaction the database aborted on a deadlock answers the retryable `503` where it answered `500`.
- PostgreSQL: a write the gateway keeps while the database is away, as a received message or a chat purge, is kept too when the database aborts it on a deadlock, and tried again, where it was dropped at once or given up after three deadlocks.
- PostgreSQL: a write the gateway keeps while the database is away, as a received message or its receipt, a session's status or a chat purge, is kept too when the database cancels it past `DATABASE_STATEMENT_TIMEOUT_MS`, where it was dropped at once or after three canceled retries. While a data import runs, a canceled retry counts against nothing, though what has an age limit, as a received message, is still given up at that age; with no import running, a write whose retries are canceled for an hour is given up within three more tries.
- PostgreSQL: a message whose webhook lookup or commit the database cancels past `DATABASE_STATEMENT_TIMEOUT_MS` is tried once more, where it was stored without its webhook outbox rows.
- PostgreSQL: a date before year 1 or past year 9999 is read as UTC on a host in another time zone, like any other date, where it was read in the host's zone.
- PostgreSQL: a server, database or role whose default `DateStyle` is not ISO no longer has every timestamp read as null: each connection sets the ISO style along with its time zone.
- Integrations: on PostgreSQL, an ingress event whose read the database cancels past `DATABASE_STATEMENT_TIMEOUT_MS` is read again when the reconcile walk comes back to it, where it was set aside for an hour.
- Webhooks: on PostgreSQL, a stranded delivery whose read the database cancels past `DATABASE_STATEMENT_TIMEOUT_MS` is read again by the next sweep, where it was left out for an hour.
- Recovery: a kept write that left the queue while a try of it was failing, as when its session was deleted meanwhile, no longer stays in memory until the gateway stops.
- Recovery: a newer refused write of the same row or chat that replaces a kept one goes on with its failed and canceled tries, where each replacement counted afresh and a write that kept failing for a reason of its own was never given up.
- Recovery: what the shutdown pass leaves in the journal for the next start is no longer tried once the pass's budget is spent, where a pass still under way, or the shutdown pass behind it, counted the database closing under it and could give up a kept change and take it out of the journal.
- Recovery: a pass counts a kept write's failure once, however many of its steps fail, where a kept revoke or edit whose outbox step failed for a reason of its own was counted for that step and again for its try, three times in the first pass after an outage, and could be given up in that one pass, leaving a revoked message's text in the API, and the text from before the change in its pending webhook deliveries.
- Recovery: a kept write given up while a try of it is under way is logged as lost only if that try fails or has not ended by exit, where it was logged as lost though the try stored it.
- Sessions: a session row write the database refuses right after a kept write of the same column landed, before the session's claim is handed back or at start, is kept until it lands, where it was dropped unwritten.
- Integrations: shutdown waits up to a second for an ingress retention prune under way, where on PostgreSQL its statement was cut when the database closed and logged an error.
- Chats: when two clears or deletes of the same chat overlap, the removal kept to run later goes up to the later of their cutoffs, where the one ending last could leave in the API the messages the other removed.
- Chats: a kept removal of a cleared chat's messages gets its try in the shutdown pass and none after it, where on PostgreSQL the database closing under it counted against it and could give it up, leaving those messages in the API after the restart.
- Data import: a `409` raised after `stopOrphans` had stopped engines now names them, any whose teardown failed, and the starts and relaunches it cancelled.
- whatsapp-web.js: the `400` for a refused group, privacy or channel id, or a chat id written without its server, no longer explains the format of a phone id, which only a phone id needs.
- Channels: both channel reads answer `404` again for an id that is not a channel id, without asking the engine (whatsapp-web.js answered `400` for a bare id), and every channel route takes `@newsletter` in any case.
- whatsapp-web.js: the phone lookup answers a privacy id written in upper case or with a device suffix with its account's phone, where one in upper case or with a suffix WhatsApp Web refuses answered `null`.
- whatsapp-web.js: channel admin demote and ownership transfer answer `400` for an id WhatsApp Web refuses.
- Plugins: `ctx.engine.checkNumberExists` answers `false` for a group, channel or privacy id without asking WhatsApp, where whatsapp-web.js asked about its digits as a phone number, as Baileys did for all of them but a privacy id ending in lower-case `@lid`.
- Contacts and messages: a phone id with the `.0` agent suffix (`<n>.0@c.us`) names the number `<n>`, not `<n>0`, in number checks, LID lookups, contact cards and sends, where whatsapp-web.js sent to `<n>0` when WhatsApp held that number and Baileys could answer `400` as not registered, and the phone lookup answers `<n>` on both engines.
- Contacts: a phone id repeating the `.0` agent suffix, such as `<n>.0.0@c.us`, names the number `<n>` in number checks, LID lookups and contact cards, where they read `<n>00`, and the phone lookup answers `<n>` on both engines.
- Contacts: a phone id naming an agent other than `.0`, such as `<n>.1@c.us` or `<n>_1@c.us`, names no number: the number check answers `400` and the LID and phone lookups `null` without asking WhatsApp, where the number check, the LID lookups and the whatsapp-web.js phone lookup read it as `<n>1`, and a contact card gives it an empty `waid`.
- Contacts: a contact read and its profile picture take a bare number as `<n>@c.us`, as the contact writes do, where whatsapp-web.js answered `400` and Baileys found no contact or picture.
- whatsapp-web.js: a contact read and its profile picture take a hosted id as its account's `<n>@c.us` or `<n>@lid`, as the contact writes do, where one without its `:99` answered `400`.
- A phone or privacy id with the `.0` agent suffix, written once or more, names the account without it in chat filters, `allowedChats`, stored LID mappings and chat and message actions, and contact, group member, channel admin and mention routes take it where they answered `400`.
- Messages: a send to a phone, privacy, group, channel, broadcast list or status id in upper case or with a suffix after a `:`, or to a phone or privacy id with the `.0` agent suffix or in its hosted form, is filed and paced under the id WhatsApp writes, so the chat's history shows it.
- Baileys: a message, reaction, edit, delete, pin or unpin addressed to a group, channel or status id in upper case no longer goes out as a one-to-one message, and sends, message actions, typing states and presence subscriptions hand WhatsApp a group, channel, broadcast list or status id in lower case however it is written.
- Baileys: chat actions, contact picture and phone lookups and plugin group reads reach a phone, group or privacy id written in upper case.
- Baileys: the phone lookup answers a phone id with the number it names, and `null` for one that names none, as whatsapp-web.js does, where it answered the id's local part as written, such as `+6281234567890` for `+6281234567890@c.us`.
- Dashboard: for an admin key with blocked capabilities and its own IP list or expiry, the API key form says a key must stay within them, that a new key left without either takes them and that an edit cannot clear them, instead of promising any address or no expiry.
- Dashboard: under such an admin key, the API key form holds Save while an edit empties a key's IP list, and names the admin's expiry as the limit for an edit that removes a key's expiry and for a key or edit that expires later, where it sent requests the gateway refuses with `403`.
- Dashboard: under an admin key with blocked capabilities and an expiry, the API key editor no longer offers Remove expiry, which the gateway refuses with `403`.
- Dashboard: under an admin key with blocked capabilities and its own IP list or expiry, the API key list offers Edit, Revoke and Delete only on keys within that list and expiry, and on the signed-in key, where it offered them on keys the gateway refuses with `403`.
- Dashboard: under such a key with its own IP list, the key forms name an address outside that list and hold Create and Save, where they sent a request the gateway refused with `403`.
- Dashboard: where the expiry field and Remove expiry do not both fit the key editor, the button moves below the field, where it ran past the dialog's edge on phones and, in Indonesian, on desktops.
- Dashboard: the API key editor drops repeated ids from a key's session list and names an id the gateway refuses, as a blank or padded one, holding Save until it is unticked, where a change to such a list, as a key written before 0.23.4 can hold, answered `400`.
- API keys: a `403` refusing a capability-restricted admin's key create, update, revoke or delete is audited as `api_key_auth_failed`, naming the target key of an update, revoke or delete, as the guard's refusals are.
- API keys: when a capability-restricted ADMIN key creates, updates, revokes or deletes a key, that key's `allowedIps` are matched against the networks of the admin's own list by prefix length; the answers are unchanged.
- MCP: `TemplateCreate` takes a null `header` or `footer` as none, as the REST route does, where it refused the whole call.
- Taking a plugin off a session, by moving, narrowing, disabling or deleting an integration instance or with `PUT /api/plugins/:id/sessions`, hands back the chats it had taken over there unless one of its instances, enabled or not, still binds that session or another node still holds it on a live lease once `SESSION_LEASE_TTL_MS` has passed; a plugin that keys its conversation mappings by session, as chatwoot-adapter does, kept every other plugin silent on those chats.
- Integrations: an instance created, moved, disabled or deleted with an unrestricted key no longer takes a plugin with no recorded session activation off the sessions of its other enabled instances until the next restart.
- Integrations: an instance update that changes neither its session nor whether it is enabled, such as a config edit in the dashboard, no longer narrows a plugin running on all sessions to its instances' sessions, as it did with a key not restricted to sessions.
- Integrations: editing, moving or deleting a disabled instance leaves its plugin on the sessions it runs on, where it took the plugin off the instance's session and narrowed a plugin running on every session to its enabled instances' sessions, or took it off every session when none was enabled.
- Integrations: a plugin binding that fails during an instance create or delete is audited as `integration_instance_created` or `integration_instance_deleted`, where it was always `integration_instance_updated`.
- Integrations: deleting an instance named like a session it does not serve no longer hands back the takeovers a plugin that keys its rows by session, such as chatwoot-adapter, holds on that session.
- Integrations: deleting or moving an instance while another request creates or moves it, or while a data import rebinds the plugins, no longer leaves the plugin running on a session the instance has left, with the instance's config.
- Infrastructure: an integration instance created, updated, deleted or given a new secret while `POST /api/infra/import-data` runs waits for the import to end and acts on the instances it left; on PostgreSQL one created or moved meanwhile left its plugin running on the instance's session, with its config, after the restore dropped it.
- Infrastructure: a plugin config change that moves a host key while `POST /api/infra/import-data` runs strips the secrets of the instances the import restores, where it could write the config it had read before the restore over one of them.
- Plugins: a config write that points a `net.allowConfigHosts` key at another origin answers the retryable `503` when the database cannot serve the clearing of the secrets the plugin's instances inherit from it, where it answered `500`.
- Plugins: a config write that points a `net.allowConfigHosts` key at another origin clears the secrets the plugin's instances inherit in one transaction, so a failure part way changes no instance, where those cleared before it lost their secrets though the write was refused.
- Infrastructure: `POST /api/infra/import-data` names in a notice, with `restartRequired: true`, a plugin that is installed but not loaded when the restore drops, changes or adds the scope or config of one of its enabled instances, which cannot be applied to it, where it said nothing.
- Integrations: an instance update with `"config": null` answers `409` while its plugin is not loaded, as any config write does, where it cleared the instance's config once the plugin was uninstalled.
- Integrations: on PostgreSQL, an instance update, secret regeneration or delete, and a host key move's secret strip, take the instance table as a data import's restore does, so one that overlaps a restore acts on the rows the restore left.
- Infrastructure: when `POST /api/infra/import-data` cannot re-apply the plugin bindings, its notice names `PUT /api/plugins/:id/config/:sessionId` with `{"config": {}}` to clear the config, secrets included, that a dropped instance left on a session, where it named no route that can.
- Infrastructure: `POST /api/infra/restart` starts or stops a profile it names twice once, where it did so for each mention.
- Dashboard: a marker pair with nothing between them, such as `**` in `a ** b`, stays as text in a chat bubble, where it rendered as an empty bold, italic or strikethrough span and its two characters disappeared. Thanks @SelmanBoray.
- Dashboard: two backticks, or two triple backticks, with nothing between them stay as text in a chat bubble, where they rendered as an empty code span or block and disappeared.
- Dashboard: every session list and picker, the webhook list and the Message Tester's group list load every page, where they showed only the first 1000 sessions, webhooks or groups.
- Storage: an archive import whose store refuses an entry before reading it, such as one whose path leaves the storage root, counts the entry as failed, where it could end the gateway process.
- Storage: an archive import that cannot create its temporary directory closes the archive file, where it left it open, and no longer ends the process when that file cannot be opened either.
- Storage: an archive import into S3 counts an entry whose temporary file fails to read as failed at once, where a read error of that file, before or during the upload, ended the gateway process.

### Security

- Integrations: an instance created, moved, disabled or deleted with a session-restricted key no longer narrows a plugin with no recorded session activation, which the API lists as `["*"]`, to that key's session or takes it off every session; it stays on every session, as with an explicit `["*"]`.
- Integrations: an instance deleted with a session-restricted key hands back only the takeovers in that key's sessions, where it reached those of any session filed under the instance's id.
- Integrations: a session-restricted key's update, secret regeneration or delete of an instance, sent while another request moves the instance off that key's sessions, answers `404`, where it was carried out.

## [0.35.0] - 2026-12-03

### Upgrade notes (behavior changes)

- An ADMIN key with blocked capabilities (`deniedPermissions`) is refused with `403` when it revokes or deletes a key that does not carry all of its limits, clears or widens its own `allowedIps`, clears or extends its own `expiresAt`, or creates or updates a key that reaches outside either. A key it creates takes its IP list and expiry when the request names none. Keys that block no capability are unaffected.
- A phone id or number starting with 0 or 10, or with more than 20 digits, is refused with `400` wherever a request names a person (group participants and membership requests, a channel admin to demote or a new owner, `mentions`, contact block and addressbook writes, status `recipients`, where fewer than 5 digits is refused too); Baileys passed them on, so a request naming one alongside valid ids now fails as a whole.

### Added

- whatsapp-web.js: a warning when an inbound message reaches the gateway more than 60 s after it was sent (`action: inbound_message_late` with `lagSeconds`, then `inbound_messages_late` with `count` and `maxLagSeconds`, at most two lines a minute), so a session that receives its messages late while it still reads connected leaves a trace ([#2174](https://github.com/rmyndharis/OpenWA/issues/2174)).
- whatsapp-web.js: once a session is ready, every change of WhatsApp Web's own connection state is logged (`action: wa_state_changed` with `state`), which tells a dropped connection from messages that arrive late while it stays up ([#2174](https://github.com/rmyndharis/OpenWA/issues/2174)).
- MCP: five tools manage message templates with the fields, length caps and OPERATOR role of the REST routes, though a cap counts Unicode code points as the published schema does, so an emoji's variation selector counts where REST skips it, and `TemplateCreate` refuses a null `header` or `footer` that REST takes as none: `TemplateFindAll` and `TemplateFindOne` on the default read-only mount (25 to 27 tools), and `TemplateCreate`, `TemplateUpdate` and `TemplateDelete` on a write mount (53 to 58) ([#2200](https://github.com/rmyndharis/OpenWA/issues/2200)). Thanks @saraivaruas.

### Changed

- whatsapp-web.js: a new browser profile stores IndexedDB in LevelDB instead of the SQLite backend Chrome for Testing selects, where one long write held inbound messages back for every chat ([#2174](https://github.com/rmyndharis/OpenWA/issues/2174)).
- whatsapp-web.js: a session linked before this release keeps its SQLite store until it is logged out and linked again.
- whatsapp-web.js: an inbound message no longer makes the page send the whole chat to the gateway and read it back for the library's `unread_count` event, which OpenWA does not use (about 250 kB per message, measured on a small group) ([#2174](https://github.com/rmyndharis/OpenWA/issues/2174)). Thanks @hamzaswed for the report.
- The amd64 image's Chrome for Testing 158.0.8127.91 to 158.0.8127.107, the current Stable; the arm64 image keeps the chromium package Debian ships.

### Fixed

- Dashboard: the Number Checker shows the number WhatsApp answered when it differs from the digits typed (a number entered without its country code can come back under the full one), instead of the typed digits behind a `+` ([#2208](https://github.com/rmyndharis/OpenWA/issues/2208)). Thanks @pmhksteve for the report.
- Contacts: digits that can be no phone number with its country code (a leading 0 or 10, fewer than 5 digits or more than 20) answer `lid: null` on `GET /api/sessions/{sessionId}/contacts/{number}/lid` without a query, and on whatsapp-web.js `exists: false` on `GET /api/sessions/{sessionId}/contacts/check/{number}`. whatsapp-web.js answered `500` for them, and the LID lookup on Baileys `503` after 30 seconds for a number with a leading 0.
- whatsapp-web.js: an id WhatsApp Web refuses (a phone id starting with 0 or 10, of fewer than 5 or more than 20 digits or holding a `+`, space or hyphen, a privacy id over 15 digits or starting with 0, a malformed group or channel id) answers `400` before anything reaches WhatsApp, where most routes answered a `500` naming only a minified error, which on a send counted toward the send breaker and held the `Idempotency-Key`, and a few `404`, `503` or `200`; a plugin's read of such an id rejects where it answered null.
- whatsapp-web.js: an id in upper case or with surrounding spaces is handed to WhatsApp Web trimmed and in lower case, as the gateway reads it elsewhere. Neither this nor the `400` above covers the channel admin demote and ownership transfer, or the phone lookup (`GET /api/sessions/{sessionId}/contacts/{contactId}/phone`), which answers a phone id with its digits without asking WhatsApp Web, refused or not, and `phone: null` for a privacy id in upper case or one WhatsApp Web refuses and for an id of any other kind.
- whatsapp-web.js: a plugin's number check asks about the digits of a number, as the REST route does, instead of failing inside WhatsApp Web on a `+`, space or hyphen; it also asks about the digits of a privacy, group or channel id, which the REST route refuses.
- Baileys: a send to a number written with a leading 0 no longer waits on a LID lookup WhatsApp leaves unanswered, 60 seconds with typing simulation on (the default), otherwise 30 seconds and then `503`; the recipient check answers at once, `400` when WhatsApp holds no account for the digits. Typing and presence requests skip the lookup too.

### Security

- API keys: a capability-restricted ADMIN that manages keys is held to all of its own limits. It could revoke or delete keys less limited than itself, including an unrestricted admin, and could drop its own IP list and expiry or create keys without them.

## [0.34.1] - 2026-12-02

### Added

- Docs: a Grafana dashboard for the Prometheus metrics at `GET /api/metrics`, `docs/examples/grafana/openwa-overview.json`, with import and provisioning notes in its README ([#2189](https://github.com/rmyndharis/OpenWA/pull/2189)). Thanks @saraivaruas.
- Tests: `docs-grafana-dashboard.spec.ts` (in `test:docs`) checks every query of that dashboard against the series `MetricsService` emits, so a renamed metric no longer leaves a panel empty. Thanks @saraivaruas.

### Changed

- The amd64 image's Chrome for Testing 158.0.8127.88 to 158.0.8127.91, the current Stable; the arm64 image keeps the chromium package Debian ships.

### Fixed

- Media: a `url` that answers with a redirect, as Chatwoot attachment links do, is followed instead of refused, up to five hops, each checked like the first URL; a hop to a blocked address still answers `400` `Destination address is not allowed` ([#2187](https://github.com/rmyndharis/OpenWA/issues/2187)). Thanks @BabyLoves for the report and the fix.
- Media: a redirect chain of more than five hops, an `https` to `http` hop (unless `PLUGIN_DOWNLOAD_ALLOW_INSECURE_REDIRECTS=true`) or a redirect to a URL with credentials answers `400` with a fixed text.
- Groups: on whatsapp-web.js, reading the invite code, revoking it and joining by code load the invite link bundle when the page has not, instead of answering `501` on a fresh page, and answer `503` when that load fails ([#2190](https://github.com/rmyndharis/OpenWA/issues/2190)).
- Groups: creating a group works on whatsapp-web.js again, loading WhatsApp Web's New group bundle when the page has not; a participant whose privacy settings refuse the add is left out, as on Baileys ([#2186](https://github.com/rmyndharis/OpenWA/issues/2186)). Thanks @FluX-de-creator for the report.

### Security

- Image: the `tar` 7.5.22 advisories in the npm CLI's own bundle (CVE-2026-140252 and the 16 published with it) are accepted in `.trivyignore` until npm ships a fixed copy; npm is not on the request path.

### Dependencies

- Override `ws` to `^8.23.0` in the dashboard (8.23.1 installed), closing GHSA-37g9-w4hg-h9qr there; `engine.io-client` 6.6.8 still pins `ws` to 8.21.x.

## [0.34.0] - 2026-12-01

### Upgrade notes (behavior changes)

- A source install that runs the Chrome Puppeteer downloads (no `PUPPETEER_EXECUTABLE_PATH`) moves from Chrome 157 to 158 with Puppeteer 25.19.0, so a rollback to 0.33.0 or earlier crosses a browser major and deletes the stored whatsapp-web.js logins unless `sessions/` is restored from a backup taken before the first start on this release (see `docs/11-operational-runbooks.md`); this update does not change the browser in either image, and Baileys sessions are unaffected.

### Added

- Messages: `send-album` sends 2 to 30 photos as one WhatsApp album to a contact or group on Baileys, also over MCP (`MessageSendAlbum`) and as `sendAlbum` in the five SDKs ([#2138](https://github.com/rmyndharis/OpenWA/issues/2138)). Thanks @rivenash for the report and the library investigation.
- Messages: a Baileys photo or video that belongs to an album carries `album.id` in `message.received`, `message.sent` and `metadata.album`.
- Messages: on Baileys, an HD copy of a photo or video carries `hdCopyOf`, the id of the message it copies, so a client can skip it.
- Sessions: the liveness watchdog logs `watchdog_probe_slow` with `durationMs` when a live answer to its probe takes 5 s or more, so a slow stretch leaves a trace before any probe fails ([#2174](https://github.com/rmyndharis/OpenWA/issues/2174)). Thanks @hamzaswed for the report.

### Changed

- Groups: later pages of one walk of `GET /api/sessions/{sessionId}/groups` or the `GroupFindAll` MCP tool reuse the list its first page read, for 5 s, as chat and contact lists do, instead of reading every group again; a group change or chat deletion made through the gateway drops it.

### Fixed

- Docs: the plugin guide no longer says a single send honours a `chatId` rewritten by a `message:sending` handler; since 0.32.0 the gate puts the caller's value back.
- Tests: the session row park spec waits on time, not event loop turns, so a slow PostgreSQL runner no longer fails it.
- Tests: the lid mapping schedule walk runs as three spec files, so jest can run its parts side by side.
- Tests: each unit-test file releases the `AsyncLocalStorage` instances earlier files in its worker used, which had slowed the lid mapping walk past its timeout late in a run.
- Dashboard tests: the search hit test for a chat that is still loading now releases the held history only once it has been requested, so a slow runner no longer fails it.

### Dependencies

- Update `engine.io` to 6.6.13, `socket.io-adapter` to 2.5.9 and `ws` to 8.23.1, closing high-severity advisories in Engine.IO (GHSA-v775-f652-7rv6) and `ws` (GHSA-37g9-w4hg-h9qr). All three ship in the runtime tree.
- Update `cross-spawn` to 7.1.2 in the gateway and dashboard lockfiles, closing its Windows command and argument injection advisories (GHSA-ghv9-86vm-4v8m, GHSA-w3gc-668g-rf8f, GHSA-m6qr-m48x-3xhh).
- Update `puppeteer` to 25.19.0 (see Upgrade notes), `ioredis` to 6.1.0, `bullmq` to 6.7.10, `undici` to 8.13.1, `@bull-board/api`, `@bull-board/express` and `@bull-board/nestjs` to 9.14.0, `@aws-sdk/client-s3` to 3.1178.0, and `@nestjs/common`, `@nestjs/core`, `@nestjs/platform-express`, `@nestjs/platform-socket.io`, `@nestjs/websockets` and `@nestjs/testing` to 11.2.12 in the gateway.
- Update `i18next` to 27.2.9, `lucide-react` to 1.82.0, `@tanstack/react-query` to 5.108.4, `react-router-dom` to 7.18.7 and `recharts` to 3.11.1 in the dashboard bundle.
- Update `vite` to 8.4.0 in the dashboard, `vitest` to 5.1.2 in the JavaScript SDK, `typescript-eslint` to 8.74.0 in the gateway and the dashboard, and `eslint-config-prettier` to 10.1.9 in the gateway; these are build, lint and test tooling only.
- Update `guzzlehttp/guzzle` to 8.6.0 in the PHP SDK lockfile; this touches development and test setups only.

## [0.33.0] - 2026-11-29

### Upgrade notes (behavior changes)

- `GET /api/infra/export-data` runs one export at a time (a second answers `409` `EXPORT_IN_PROGRESS`) and ends a download that has not finished after 60 minutes.
- On SQLite with `SQLITE_JOURNAL_MODE=DELETE`, `GET /api/infra/export-data` reads from a copy of the database written beside it and needs as much free space as the database plus a tenth of it, at least 256 MiB (`507` `EXPORT_NO_ROOM_FOR_SNAPSHOT` otherwise); a stop while the copy is written removes it and answers `503` `EXPORT_STOPPED`.
- `POST /api/infra/import-data` refuses a backup above `25mb` that is larger than the free heap divided by 2.5 (about 411 MB on a 1 GiB heap), or by 4 when it holds any character outside Latin-1, such as an emoji (about 259 MB), with `413` `IMPORT_TOO_LARGE`; use `scripts/backup.sh` and `scripts/restore.sh` for a larger database.
- A message a `message:received` or `message:sent` handler filed under another chat before the upgrade no longer takes a revoke, edit or reaction held for a repeated or failed delivery of it, or by an engine retiring as it commits; such a row keeps no record of the chat the engine reported, except a whatsapp-web.js message whose id and `from` or `to` still name it.
- Webhooks: a delivery not yet sent when its message is revoked is withdrawn, with no POST and no delivery-failure row, and one whose message is deleted through the API carries the placeholder (`type: "revoked"`, empty `body`).
- Webhooks: during a database outage long enough to drop kept copies past their bound, a `message.received`, `message.sent` or `message.edited` delivery whose copy was dropped is recorded as a delivery failure instead of being sent; the row keeps its data for a redrive only while `WEBHOOK_FAILURE_PAYLOAD_RETENTION_HOURS` is set and no revoke, delete or edit of the message came after the drop.
- A stop (SIGTERM, a restart, a rollout) during a SQLite restore through `POST /api/infra/import-data` rolls the restore back within 500 rows and answers `503` `IMPORT_STOPPED`, instead of waiting for it to commit; the data stays as it was, so restore again once the gateway is back.
- A send to a number WhatsApp holds under other digits (a Brazilian, Mexican or Argentine mobile written in its other spelling) is stored under the number WhatsApp resolved, no longer under the `chatId` of the request, also when it went out to the contact's `@lid`. Read its history and follow up with the id `GET /api/sessions/{sessionId}/contacts/check/{number}` returns, and name that id in `allowedChats`: a key scoped to the other spelling no longer reads the rows of its own sends. Rows stored before the upgrade keep their chat id.
- On whatsapp-web.js, a send whose number lookup answers the contact's `@lid` is stored under that `@lid`, not under the `chatId` of the request, whatever digits it names; the phone number's chat, and a key scoped to it, list it through the pair the send reports, which is not reported over another number already reported for that `@lid`.
- On Baileys, an API send that went out to a contact's `@lid` is stored under the phone id it was addressed to in both orders of the gateway's writes, so the `@lid` chat lists it only once WhatsApp reports the pair; a key scoped to that phone id sees the `@lid` as the reactor id of a reaction to its own send.
- The first boot builds an index on `messages` without `CONCURRENTLY`, and on PostgreSQL holds the table until its migrations commit; on a large table run the migrations first, or build the index beforehand as the docs/14 upgrade hazards show.
- Plugins: a sandboxed plugin's `message:persisted` and `message:deleted` handlers are queued, at most 16 at a time and those of one message in order, and their result no longer stops the hook chain or changes what later handlers see; past 10,000 or 64 MiB waiting, a `message:persisted` is refused.

### Added

- SDKs: `npm run check:sdk-coverage` compares the query keys each SDK call sends with the parameters the contract declares, so a renamed or dropped query parameter fails CI instead of leaving a client on the old key.
- Audit: `browser_session_created` and `browser_session_ended` rows record which key opened or ended a dashboard browser session, with the client IP and user agent.
- Recovery: what the database refused, and a cleared chat's deletions not yet handed to plugins, are kept in a journal (`RECOVERY_JOURNAL_PATH`, default `./data/recovery-journal.jsonl`), so a restart or a crash no longer loses them.
- Scripts: `restore.sh` moves the recovery journal aside when it replaces or stages the data store, so the restored app does not replay it.
- API keys: an optional `deniedPermissions` blocklist refuses chosen capabilities, such as sending or reading messages, across REST, the `/events` stream and webhooks; MCP and the queue dashboard refuse a key that has one. Thanks @ziyadfazyan.

### Changed

- The app and the JavaScript, Python, Java and PHP SDK release workflows refuse a tag whose commit `main` does not hold, so unmerged code cannot publish `latest` or one of those SDKs.
- The release workflow fails before promotion when the exact `X.Y.Z` image tag already serves another digest, so a second full run of a published version cannot re-point it.
- Engines: `deleteMessage` resolves `{ id?, engineChatId? }` and `editMessage` results carry `engineChatId`, the chat the engine found the message in; an engine plugin that resolves the id alone keeps working.
- Engines: send results carry `engineChatId` when the message went to another chat than the one named, and `replyToMessage` takes an optional `{ quotedChatId }`, the chat its quoted message is checked in.
- `GET /api/health/ready` keeps answering `200` while a SQLite restore runs, since its database check reads no table.

### Fixed

- whatsapp-web.js: `GET /api/sessions/{sessionId}/messages/{chatId}/history` answers `503` when the page dies mid-read, media downloads included, and `409` when WhatsApp Web reloads its page mid-read, where it returned what it had read as a complete list.
- Infrastructure: keep a storage or session data path already in effect outside `./data` (such as the `./uploads` v0.2.0 to v0.7.3 saved) instead of answering `400` to every configuration save; only a changed path must be inside `./data`.
- Baileys: inbound media whose download address has expired (404 or 410 from the media host) is requested again from the sender and downloaded, instead of always arriving as the omitted marker.
- Baileys: refusing a QR scan by another number no longer wipes the bound account's stored message copies and chat states.
- Baileys: a number refused by a session bound to another has its credentials removed even when its unlink fails, so the next start shows a QR (that phone may still list the device).
- Dashboard: say so on the login form when the browser does not keep the session cookie (API on another site, blocked cookies), instead of returning to the form with no message.
- Dashboard: the Logs page moves to its last page when old entries were pruned under it, instead of staying on an empty page past the end.
- Plugins: reject a `ctx` call still in flight when its webhook dispatch times out instead of leaving it unanswered, which held every later capability call of the plugin after 64 such timeouts.
- Plugins: a sandboxed plugin that mirrors messages through a capability call no longer misses most `message:deleted` events of a cleared chat or `message:persisted` events of a reconnect backlog; they reach it at most 16 at a time, those of one message in order.
- Webhooks: the settled outbox prune runs again a minute after a pass that hit its 100,000-row cap, so an installation settling more rows a day no longer grows `webhook_outbox_events` without bound.
- Database: on SQLite, a failed audit log, API key, dashboard session or ingress dead-letter insert no longer rolls back writes other requests made on the shared connection while it was open.
- Docs: correct the SQLite WAL default, dashboard cookie sign-in (a separately hosted dashboard must share the API's site), plugin secret export, CORS headers, webhook job retention, dashboard coverage floors, session row fences, ingress order on a busy key, data a session delete keeps, routes without `Idempotency-Key` and the whatsapp-web.js star caveat, and list the WAL, `DOCKER_HOST`, index, sidecar limit and Helm `/tmp` changes in the 0.32.0 upgrade hazards.
- Database: when SQLite cannot switch a database to WAL, log a boot warning naming the mode in effect and keep `synchronous = FULL` instead of the WAL-only `NORMAL`.
- Scripts: the `backup.sh` hint for an unwritable `BACKUP_DIR` asks Helm installs for `TMPDIR=/app/data/backups` too, since the chart caps `/tmp`.
- Audit: `GET /api/sessions/{sessionId}/qr` writes one `session_qr_generated` row per QR code and reader (API key and client address) instead of one per read, so a polling pairing dialog no longer fills the audit log.
- Auth: a failed revoke of a key's dashboard browser sessions, on key revoke or delete, is now logged as a warning naming the key instead of being silently dropped.
- Auth: the first dashboard sign-in forwarded as `https` by a proxy not in `TRUSTED_PROXIES` logs a warning that its session cookie was issued without `Secure`, naming `TRUSTED_PROXIES` and `DASHBOARD_SESSION_COOKIE_SECURE`.
- Docker: the bundled Redis runs with `--maxmemory 256mb` under its 512 MB limit, so a full queue refuses new jobs (delivered directly) instead of being OOM-killed on every restart.
- WebSocket: while Redis refuses writes, and just after it takes them again, chat-restricted subscribers on another replica keep receiving chat events.
- Queue: finished jobs past their declared retention age are removed every five minutes, so a Redis at its memory ceiling takes jobs again without manual cleanup.
- Baileys: confirm a contact's LID with WhatsApp after an API send to its phone number, so the sent message shows in the chat listed under that `@lid` without waiting for the contact to reply. Thanks @juanbracamonte for the report.
- Messages: store a send to a number WhatsApp holds under other digits (a Brazilian ninth digit) under the number WhatsApp resolved, not under the `chatId` of the request, so it shows in the same chat as the contact's replies.
- whatsapp-web.js: store a send whose number lookup answers the contact's LID under that LID, where the contact's replies arrive; a row under the digits written fell out of every thread of the contact once WhatsApp's own number for the LID was reported.
- Messages: store an API send that went out to the contact's LID under the chat it was addressed to whichever write lands first, and let reactions, edits and revokes naming the LID reach it; an API delete for everyone naming the LID left the text stored.
- Messages: react, edit, delete, star, pin, unpin and forward through the API naming the phone id of a Baileys send that went out to a LID act on it, which answered `404`.
- whatsapp-web.js: a send to another spelling of a number keeps the phone another source reported for the contact's LID, which a key scoped to that number lost the LID's chat to.
- Messages: keep an API send's media, quote or poll when merging it onto the row its own-send echo stored first fails, and let the pending reaper's sweep finish the merge; the message stayed in its thread twice.
- Messages: announce `message:deleted` for the row an API send merges onto its echo row only once that row is gone, where a failed delete left it to be marked `failed`.
- Messages: write the SENT state of a send WhatsApp accepted once the database answers, kept in the recovery journal meanwhile, with the receipts and changes that reach it first; the pending reaper marked it `failed` and dropped its media, and a bulk item was never stored.
- Send pacing: find a contact's history under either spelling of a Brazilian, Mexican or Argentine mobile number, and under a number an earlier send showed WhatsApp resolves it to, so a send to a known contact is not counted as a new conversation.
- Messages: store inbound messages and own-send echoes when the session's webhooks cannot be read; since 0.32.0 a failed webhook lookup dropped them from history.
- Messages: store a message on its own when it cannot be committed together with its webhook outbox rows; since 0.32.0 a failed outbox write dropped it from history.
- Messages: store a message whose id the engine could not read once when its insert is tried again; an attempt that followed a commit that had landed stored it twice.
- Messages: store a message revoked or edited while its insert is tried again as that change left it; `message:persisted` and the media archive were handed the earlier text once.
- Messages: clear the stored row of a message revoked just before its commit when the engine retires in the same moment; the row kept the taken-back text and media.
- Messages: write an edit, a reaction or a delivery receipt that reached a message in flight to its row when the engine retires as the commit lands; the row kept the text from before the edit, and the sweep delivered it.
- Messages: write a revoke or an edit that reached a message in flight to the row a commit stored before reporting an error, once the database answers; the row kept the earlier text, and the sweep delivered it.
- Messages: take back a message in flight when a delete through the API names the list id of a broadcast-list message received on Baileys; it was stored and delivered with the deleted text.
- Messages: clear the stored row of a message revoked just before its commit when a `message:received` or `message:sent` handler filed it under another chat; the row kept the taken-back text and media.
- Messages: a delete or edit through the API reaches the stored row when the engine keeps the message under another form of the named chat, such as the sender of a Baileys broadcast-list message deleted by its list id, or the lid of a contact named by phone number; the row kept the text.
- Messages: a revoke, edit, reaction, receipt or history tombstone naming the chat the engine reported reaches a message a `message:received` or `message:sent` handler filed under another chat, direction or author, and one naming the chat the handler chose no longer does; such changes were dropped, announcement included.
- Messages: on whatsapp-web.js, a revoke, edit, reaction, delete or history tombstone naming the chat a message id names reaches a message a handler filed under another chat before the upgrade; it was dropped.
- Messages: a delete or edit through the API naming the engine's chat reaches the stored row of a message a handler filed under another chat; the row kept the text.
- Plugins: a deleted message a handler filed under another chat reaches `message:received` with no content when it is delivered again; it carried the deleted text.
- Webhooks: a delete or revoke of a message a handler filed under another chat redacts or closes its pending outbox row; the sweep could deliver the deleted text.
- Webhooks: close the pending outbox row of a message revoked just before its commit when the engine retires before the commit's failure is handled; the sweep delivered the taken-back text afterwards.
- Messages: keep a revoke, edit, reaction or receipt the database refused and write it once it answers; it was dropped, or written to a row it was not judged against.
- Messages: store a message received while the database refused writes once it answers; its webhook went out but no row was written, so history and search missed it.
- Messages: keep a Baileys encrypted edit or reaction, poll vote or RSVP whose message could not be read while the database was down, and apply it once it answers; it was dropped as unreadable.
- Messages: keep the Baileys copy of a message received or sent while the database was down and write it once it answers; later edits, reactions, votes and RSVPs of the message were dropped as unreadable.
- Messages: keep a delete or edit of a Baileys message copy refused while the database was down and apply it once it answers; a delete left the taken-back text in the copy, to quote, forward or resend.
- Messages: keep a delivery or read ack the database refused and advance the message once it answers; the status stayed behind for good.
- Baileys: keep a clear of an unlinked account's stored messages and chat states the database refused, and run it once it answers, hiding those rows until then; the next account to link the session saw them.
- Backups: leave out an unlinked account's stored messages and chat states while their clear is pending; a restore handed them to the next account.
- Baileys: keep a chat's pin, mute, archive or deletion mark the database refused and write it once it answers unless a newer one landed; it was lost, and a deleted chat came back after a restart.
- Messages: keep history messages the database refused and store them once it answers; they were lost and never synced again.
- Chats: keep the removal of a cleared or deleted chat's stored messages the database refused and run it once it answers; they stayed in the API.
- Baileys: keep the removal of a stored copy a conflicting delivery left, refused by the database, and run it once it answers; the copy judged the real message's changes.
- Statuses: keep a received status, or its poster's delete, the database refused and apply it once it answers; the status was never stored, or a deleted one stayed listed until it expired.
- Messages: keep the replace of a forward placeholder by its send's echo, refused by the database, and run it once it answers; the row stayed a forward with no content.
- Sessions: write a session's status changes in the order they happen; on PostgreSQL one could land after the next and leave a stale status, such as `ready` on a session that had dropped.
- Sessions: keep a status write the database refused and write it once it answers, at the next start before the boot reset; a lost FAILED stayed until the next status write, and the reset and auto-start acted on the stale one.
- Sessions: keep the row a READY writes, its number included, when the database refused it, and write it once it answers, at the next start before auto-start reads it; a restart first left the session without its number, and auto-start skipped it.
- Sessions: keep the clear of a session's number after WhatsApp unlinked it, or after a logout, when the database refused it, and write it once it answers; the old number stayed, auto-start brought the session back to a QR, and linking another number was refused.
- Sessions: keep the stop a force-kill or a stop during a start records, and the clear of a failed delete's record, when the database refused it, and write it once it answers; the next boot or a takeover started the stopped session again, or a failed delete kept it down.
- Bulk: fail the batches a vanished node left unfinished once the database answers, when it refused that reap as this node took the session over; on SQLite they stayed processing until the next restart.
- Webhooks: keep an event whose webhooks could not be read or whose outbox rows could not be written, and dispatch it once the database answers under the same idempotency key; it was lost.
- Webhooks: a revoke withdraws the queued, retrying and kept deliveries of the message and its `message.edited` deliveries, and clears the copy a failure row keeps for a redrive; they delivered the taken-back text.
- Webhooks: a delete through the API, or an edit, reaches the queued, retrying and kept deliveries of the message; they delivered the original text.
- Webhooks: hold a message's deliveries while a change of it is kept, so the sweep, a retry or a queued job does not send the copy that change withdraws or rewrites.
- Webhooks: a retry or a queued job that cannot read its outbox row waits without spending an attempt.
- Webhooks: record a message delivery whose kept copy was dropped past its byte bound during a database outage as a delivery failure instead of sending it, with none of its data once its message was revoked, deleted or edited; a later revoke could not reach its text.
- Messages: clear the row of a group member's revoke naming a phone when the row is stored as the revoke is written and its LID author's failed write was forgotten past `LID_MAPPING_CACHE_MAX`; the row kept the taken-back text.
- Plugins: keep the gateway's `from`, `to`, `fromMe`, `timestamp`, `type`, `author`, `isLidSender` and `ephemeralDuration`, and the chat's `isGroup` and `kind`, when a `message:received` or `message:sent` handler leaves them out, returns them as `null` or in another type, or removes them from the message it was handed; such a message was not stored.
- Plugins: keep one handler's redaction when a later `message:received` or `message:sent` handler removes the `id` or `chatId` of the message it was handed; the original text and media were stored and delivered.
- Infrastructure: `GET /api/infra/export-data` streams the backup from one snapshot of the database, a batch of rows at a time, instead of building it in memory, so a large table no longer fails with `Invalid string length` or exhausts the heap.
- Infrastructure: one data export runs at a time (`409` `EXPORT_IN_PROGRESS`), a download is ended after 60 minutes or 10 idle minutes, and a failure after the first byte resets the connection instead of ending the body.
- Infrastructure: `POST /api/infra/import-data` refuses a backup the process has no memory to parse instead of running out of heap on it (a 483 MB body ended a gateway with a 1 GiB heap).
- Infrastructure: during a SQLite restore a request with a body waits unread ahead of the in-flight body budget, at most 256 at once, so a parked upload holds neither its whole body nor a budget reservation; one whose client left is dropped.
- Infrastructure: request validation no longer copies every row of a backup posted to `POST /api/infra/import-data`, which held the gateway for about 4 s per 45,000 messages on SQLite and PostgreSQL alike.
- Infrastructure: a SQLite restore through `POST /api/infra/import-data` writes on a connection of its own, 500 rows at a time, so health checks, websockets and WhatsApp sessions keep being served while other data requests wait for it.
- Database: SQLite in WAL mode cuts the `-wal` file back to 64 MiB once the log starts over, instead of keeping the size a long read such as a data export let it reach.
- Dashboard: the backup download saves the export as received (compact JSON) instead of parsing and re-serializing it, which copied a large backup twice in the browser, and reports a download that was cut short instead of saving it.
- Audit: stop writing an `api_key_auth_failed` row for the dashboard's signed-out `GET /api/auth/session` check on every login-page visit; a rejected key or session cookie is still recorded.
- Plugins: a webhook delivery whose handler awaits a `ctx` call when the dispatch budget runs out always fails as a dispatch timeout (504), no longer sometimes with the handler's error.
- Dashboard: an Escape pressed the moment a dialog or a hovered filter popover appears closes it, instead of being lost until its key handling was bound.
- Sessions: when the status write for a ready, QR or terminal failure fails with a database error, the `session.authenticated` and `session.qr` notifications, their hooks, the ready follow-ups and the `session:error` hook still run while the node owns the session, instead of being dropped.
- Sessions: a failed ownership read no longer drops the restriction, operator-action reason or reconnect-loop notice of a session this node runs.
- API: a request the database cannot serve, such as one PostgreSQL refuses a connection for, answers `503` instead of `500`.
- Integration: a redrive takes each delivery before it dispatches it, so neither the reconciler nor another redrive sends it again meanwhile; a take left unsettled by a stopped node or a failed database write is taken again after five minutes.
- Integration and webhooks: a redrive that fails part way is audited with the deliveries it re-sent and the error; it left no audit row.
- Messages: a keyed send that never reached the engine frees its `Idempotency-Key` when the database refused it, or once its request has stalled for ten minutes, so the retry sends it once instead of answering `409`.
- whatsapp-web.js: a session that is not linked yet gets a QR code again on WhatsApp Web's `/login/` page, where the start failed with `auth timeout`. Thanks @pycriador for the fix, and @ebnhatem, @JBrito19 and @JosueAshton for the reports.
- Sessions: a logout during a database failure marks the session `disconnected` once the database answers, where it could stay `ready` with no engine.

## [0.32.1] - 2026-11-24

### Fixed

- Plugins: clear worker `dispatchId` synchronously before posting hook and webhook results so queued microtasks do not send expired dispatch contexts.
- Plugins: preserve `allowConfigHosts` for floated hook `ctx.net.fetch` calls via host-bound `netScopeId`, and accept an explicit active `sessionId` for off-dispatch background calls.

## [0.32.0] - 2026-11-24

### Upgrade notes (behavior changes)

- `WWEBJS_WEB_VERSION` defaults to native WhatsApp Web (`off`) instead of fetching remote HTML from GitHub.
- Exact remote `WWEBJS_WEB_VERSION` pins require a 64-character hex `WWEBJS_WEB_VERSION_SHA256` or `WWEBJS_WEB_VERSION_ALLOW_UNVERIFIED=true`, while `auto` and `latest` remote modes require `WWEBJS_WEB_VERSION_ALLOW_UNVERIFIED=true`.
- `docker-proxy` in `docker-compose.yml` is now opt-in under `--profile docker-proxy`, and local Docker Unix socket fallback requires `DOCKER_ALLOW_LOCAL_SOCKET=true`.
- `GET /api/sessions/{sessionId}/proxy` now requires an unscoped `ADMIN` key, matching `PATCH`.
- `GET /api/sessions/stats/overview` omits `memoryUsage` for non-admin and session-scoped keys; Go SDK `SessionStatsOverview.MemoryUsage` is now `*MemoryUsage` (`nil` when omitted).
- `GET /api/infra/export-data` redacts plugin instance `secret`, `verifyToken`, and `secret: true` config fields by default; pass `?includePluginSecrets=true` when migrating credentials.
- MCP `GroupGetInviteCode` moved from the `read` tier to the `write` tier and is omitted when `MCP_READONLY=true`.
- `MCP_MAX_RESULT_BYTES` defaults to `100000` bytes (100 KB); set `MCP_MAX_RESULT_BYTES=0` to restore unlimited results and base64 resource offloading.
- Dashboard authentication uses an `HttpOnly; SameSite=Strict` `openwa_session` cookie stored in `main.sqlite` (`browser_sessions`) instead of `sessionStorage`.
- Non-safe dashboard cookie requests require `X-Requested-With: OpenWA-Dashboard` and same-origin verification, and cross-node forwarding returns `409` for cookie-only requests.
- Raise `stop_grace_period` (Docker) and `terminationGracePeriodSeconds` (Kubernetes) to 90 s to accommodate the 82 s forced teardown limit.
- Helm `replicaCount` values above 1 fail template rendering because a single session data volume does not support concurrent replicas.
- Forwarded inter-node `POST`, `PUT`, and `PATCH` requests with non-JSON or non-form content types whose bodies are rejected unread now return `400` instead of forwarding synthesized `{}` as `application/json`.

### Added

- Browser session cookie endpoints (`POST`, `GET`, `DELETE /api/auth/session`) backed by `browser_sessions` in `main.sqlite`, configurable via `DASHBOARD_SESSION_TTL_MS` and `DASHBOARD_SESSION_COOKIE_SECURE`.
- `HOOK_PRE_EGRESS_FAIL_CLOSED` opt-in fail-closed mode for `message:sending` and `webhook:before` hooks, releasing send idempotency keys and recording undelivered webhook failures on hook error.
- Optional `Idempotency-Key` support on `POST /api/sessions/{sessionId}/messages/click-button` across the REST API, `openapi.json`, and all five SDKs.
- Opt-in `?includePluginSecrets=true` query parameter on `GET /api/infra/export-data` and a matching dashboard checkbox across all 15 locales.
- `SQLITE_JOURNAL_MODE` (`WAL` default, `DELETE` opt-out for network filesystems), automatic `0600` database permissions before enabling WAL, and shutdown `wal_checkpoint(TRUNCATE)`.
- High-volume composite and retention indexes across `messages`, `webhook_delivery_failures`, `message_batches`, and `integration_delivery_failures` (`1791900000000-AddHighVolumeQueryIndexes.ts`).
- Per-session enabled automation rule cache with invalidation on mutations, session retirement, and data imports.
- `SESSION_PROXY_SECRET` opt-in HMAC-SHA256 authentication for inter-node forwarded hops so owning nodes skip double-throttling.
- Helm `secretChecksumAnnotation` toggle (default `true`, automatically omitted when `existingSecret` is set) so operators can opt out of Secret digest pod annotations.
- Install-time Baileys patch `scripts/patch-baileys-media-signal.js` forwarding `options.signal` into `getHttpStream` so timed-out or capped inbound downloads abort immediately.

### Changed

- MCP tool outputs carrying user-authored WhatsApp text are framed in per-response randomized nonce boundary tags that survive truncation.
- Bundled `postgres`, `redis`, `minio`, and `docker-proxy` sidecars drop Linux capabilities and enforce memory and PID limits.
- Bundled `redis` supports optional `REDIS_PASSWORD` authentication via `--requirepass`.
- Restrict `PUPPETEER_ARGS` to an explicit Chromium flag allowlist in boot validation and `PUT /api/infra/config`.
- Enforce `./data` subdirectory containment on dashboard-configured local storage and session paths.
- JavaScript, Python, Go, PHP, and Java SDKs make `SessionStatsOverview.memoryUsage` optional and add an optional idempotency key to `clickButton`.
- Baileys caches positive `onWhatsApp` resolutions on outbound 1:1 sends (5,000-entry LRU, 15-minute TTL) to avoid repeated `usync` round-trips.
- `EventsGateway` caches unmapped 1:1 chat lookups for 5 seconds with immediate local invalidation when a mapping is learned.
- `EventsGateway` tracks chat-restricted WebSocket replicas in Redis to skip unnecessary `lid_mappings` lookups when no restricted client is connected.
- Retire superseded `whatsapp-web.js` install-time patchers (`patch-wwebjs-201832.js` with `wwebjs-201832.patch`, and `patch-wwebjs-group-description.js`) and remove the `wwebjs-backport-check.ts` startup check.
- Remove the unused GNU `patch` package from the production Docker image.
- Exclude `src/engine/engine-capability-matrix.ts` from production `tsconfig.build.json` output while keeping it for documentation parity checks.
- Run dashboard `npm run test:cov` in CI and release workflows.
- Add a PHP syntax check step for PHP SDK sources in SDK CI.
- Document HTTP/HTTPS session-proxy DNS rebinding exposure and required egress ACLs alongside `SESSION_PROXY_URL_FETCH`.
- Reject non-scalar `?code` query arrays and objects on `GET /api/sessions/{sessionId}/groups/join-info` with `400`.
- Bound plugin webhook delivery capability timeouts to the dispatch deadline with retry deduplication, scope `ctx.net.fetch` allowlists outside active dispatches, and check symlink containment recursively across plugin package installs.
- Enforce `replicaCount <= 1`, valid `terminationGracePeriodSeconds` and `tmpVolumeSizeLimit` inputs, and disallow `PORT` overrides in Helm `values.schema.json`, bound `/tmp` `emptyDir.sizeLimit` in the chart template, and harden `scripts/restore.sh` path containment and pre-restore checks.
- Exclude `*.sqlite-wal` and `*.sqlite-shm` (alongside existing `.db-wal`/`.db-shm`) patterns from Docker build contexts in `.dockerignore`.
- The amd64 image's Chrome for Testing 158.0.8127.36 to 158.0.8127.88, picking up the browser security fixes released since; the arm64 image keeps the chromium package Debian ships.

### Fixed

- Baileys: release inbound limiter slots before waiting on preparation room so slow message preparation cannot stall unrelated chats.
- Baileys: fence generation timers and detach socket listeners with proxy agent teardown on disconnect and terminal close.
- Baileys: make `BaileysSessionStore` LRU eviction and batched state twin lookups linear.
- `whatsapp-web.js`: guard disconnect, auth-failure, and stuck-auth lifecycle races across adapter generations.
- Engine: resolve self LID admin status in LID groups without caching null lookups permanently.
- Plugins: strip secrets across base, env, session, and instance configs whenever `allowConfigHosts` targets redirect.
- Plugins: serialize per-plugin instance mutations so concurrent updates cannot interleave.
- Plugins: scope `ctx.net.fetch` allowed hosts to the active session and dispatch context.
- Plugins: restrict config-UI CSP `script-src` to `'unsafe-inline'` and skip noncing external SVG scripts.
- Plugins: memoize config-UI HTML hardening to avoid reparsing on every request.
- Plugins: propagate `AbortSignal` into sandbox capability calls so timed-out or terminated workers cancel in-flight `net.fetch` requests promptly.
- Plugins: probe idle sandbox workers periodically to detect and reclaim event-loop spins without incoming dispatches.
- Plugins: suppress hook re-execution on own-send `message:sent` echoes while keeping persistence, WebSockets, and webhooks intact.
- Security: reject credentialed or malformed SSRF redirect locations and redact IPv6 endpoints in SSRF errors.
- Security: block deprecated ORCHID and non-public Teredo IPv6 addresses in SSRF host validation.
- Security: enforce per-object key limits and NUL-byte sanitization on `ImportDataDto` imports.
- Security: verify realpath symlink containment and use `O_NOFOLLOW` on local storage and storage-import writes.
- Automation: require explicit positive chat-kind opt-in for channel, broadcast, and status chats on automation rules.
- Messages: isolate `message:sending` hook payloads while pinning caller routing and status recipient fields.
- Messages: archive outbound echo media even when already merged as `DELIVERED` or `READ`.
- Messages: harden `BulkMessageService` media handling, abortable delays, shutdown drains, and atomic result persistence.
- Messages: align idempotency expiry checks to `<=` and drain pending idempotency writes on shutdown.
- Sessions: preserve `x-request-id`, bodyless `DELETE`, and form-urlencoded bodies in `SessionProxyInterceptor`.
- Sessions: evaluate PostgreSQL session leases on the database UTC clock (`clock_timestamp() AT TIME ZONE 'UTC'`) and SQL-fence status and metadata writes on `{ id, nodeId }`.
- Sessions: explicitly delete `automation_rules` rows during session deletion and full data restore instead of relying on SQLite foreign-key cascades.
- Queue: set `socketTimeout` (1500 ms) and disable `autoResendUnfulfilledCommands` on the Redis producer so silent peers fail fast without replaying stale commands.
- Queue: defer busy ingress ordering keys via `DelayedError` instead of holding BullMQ worker slots so one hot conversation cannot block unrelated keys.
- Webhooks: commit persisted message rows and pending `webhook_outbox_events` rows atomically in one transaction so a crash cannot drop webhooks for saved messages.
- Webhooks: mark outbox rows queued before BullMQ enqueue with rollback on enqueue failure.
- Webhooks: prune legacy `NULL`-state outbox rows and close outbox entries for deleted webhooks on worker failure.
- Webhooks: guard PostgreSQL redrive JSON predicates safely across PostgreSQL 12 through 18.
- Storage: await S3 bucket initialization before purges and fail closed on `deleteFile` when configured S3 is unavailable.
- Reliability: isolate throwing shutdown listeners and add cooperative bounded shutdown drains across maintenance loops.
- Reliability: cap in-memory `resolvedSendIds` and `failingWebhooks` maps and clear idle `sessionWrites` and deleted webhook IDs.
- Events: accept Origin-less same-origin Socket.IO polling handshakes via `Sec-Fetch-Site: same-origin` and same-origin `Referer` validation.
- Search: read PostgreSQL `datctype` when probing existing trigram indexes on replicas so C/POSIX databases enforce ASCII constraints.
- Search: route chat-restricted `SEARCH_PROVIDER=auto` requests to `builtin-fts` when a search plugin is enabled.
- Database: name unnamed entity `@Index` decorators to match existing migrations and eliminate main-connection schema drift.
- Dashboard: match own chat reactions by exact session phone or `me` across cached message slices.
- Dashboard: stabilize `ChatThread` scroll listeners and isolate composer draft state to eliminate keystroke re-render churn.
- Dashboard: cap unbounded list pagination and percent-encode dynamic API path segments.
- Dashboard: serve inline document downloads through inert `application/octet-stream` Blobs with deferred URL revocation.
- Dashboard: parse balanced search highlight marks safely with dataset scroll matching.
- Dashboard: exclude shimmed non-code assets and bound concurrency during coverage runs.
- PHP SDK: forward `Idempotency-Key` headers, reject empty API keys, and serialize boolean query parameters as `true`/`false` in `Client::request()`.
- PHP SDK: return an empty array instead of `null` from `WebhooksResource::deliveryFailures()` on empty responses.
- Python SDK: pin `asyncio_default_fixture_loop_scope = "function"` in test configuration.
- Tests: raise bulk orphan-sweep Jest timeouts to 30s.
- Tests: close PostgreSQL import test `DataSource` pools in `try/finally` blocks.
- Config & Security: track chunked request body byte budgets incrementally as chunks arrive, bound in-memory throttler fallback maps, add 10s SOCKS connect timeouts with abort cancellation, cap plugin upload multipart counts, and apply MCP rate limits without dropping tool errors.
- Storage & Data: stream storage archive transfers with bounded temporary directories, resolve S3 local-fallback recovery sync races, keep SQLite media archive CAS predicates UTF-16 safe, and export PostgreSQL snapshots inside `REPEATABLE READ` transactions.
- Search, Messages & Webhooks: prevent NULL SQLite FTS indexing corruption, normalize FTS trigger comparisons, isolate PostgreSQL connection cleanup, use UTC midnight quota bounds, cap automation rule cooldown maps, generate unique integration redrive keys, and drain periodic webhook prunes on shutdown.
- Engines & Lifecycle: prevent regional JID `ephemeralExpiration` leaks on non-content sends, close inbound limiters on logout, fence adapter and LID store teardowns, separate session renewal DB passes from `onLeaseLost` teardown, serialize mid-boot signals, and redact sensitive keys in logs.
- Dashboard & SDKs: isolate cross-tab and cross-actor query caches, lock active modals and search navigation during loading or saves, add Go retry backoff jitter, reject scalar 2xx payloads across PHP `HttpExecutor` calls, and clarify unsigned webhook headers vs signed bodies in docs.

## [0.31.0] - 2026-11-21

### Added

- `GET /api/sessions/{sessionId}/chats` lists `phone` for a Baileys privacy-id chat the session can map, and the JavaScript, Python, Go and Java SDK types carry it (#2134). Thanks @juanbracamonte.
- Dashboard: an open chat's header has a search button for that chat's stored messages, by text and optionally by day; a day alone jumps to its first loaded message. A hit older than the loaded messages is not scrolled to: the bar asks you to scroll up first (#2129). Thanks @juanbracamonte.
- MCP: every tool is advertised with a `title`, the name a client shows: the tool name split into words, or the `title` its descriptor sets (#2098). Thanks @sudipta-prodevs.
- MCP: `MCP_MAX_RESULT_BYTES`, an opt-in cap for clients that put a whole tool result in the model's context. When set, every result, an error answer included, is one text item, cut at that many bytes with a note of its full size, and none is offloaded as a base64 resource; unset or `0`, the default, changes nothing (#2100). Thanks @sudipta-prodevs.
- Dashboard: a message typed in a chat but not sent is listed on that chat's row, after a `Draft:` label, in place of the last message until the chat is opened again (#2125). Thanks @juanbracamonte.
- Dashboard: `/name` typed in the chat composer offers the session's templates by name, and Enter or a click puts the chosen one in the message field, to be sent like any other message; a template that still holds a placeholder is not sent until its text is edited (#2123). Thanks @juanbracamonte.
- whatsapp-web.js: the `409` answered while WhatsApp Web reloads its page carries `code` `ENGINE_PAGE_RELOADING` and `retryAfterSeconds`, the interval to ask again at, so a client can tell it from other conflicts and retry (#2139).

### Changed

- Baileys: `GET /api/sessions/{sessionId}/chats` lists `name` as `""` for a privacy-id chat that has no name, where it was the id's own digits (see Upgrade notes) (#2134). Thanks @juanbracamonte.
- Baileys: a chat's `name` in `GET /api/sessions/{sessionId}/chats` is trimmed, and a blank one of a chat not held under a privacy id lists the contact's name or the id's digits, where it was listed as it came (see Upgrade notes).
- whatsapp-web.js: block and unblock use the library's own LID handling, so an unblock no longer also removes an entry the same person holds under a second id, such as a phone-keyed block from before the LID migration (see Upgrade notes), and a number WhatsApp holds no privacy id for answers `400`. The install-time block patch is retired.
- The MCP `MessageList` tool lists a media message without its payload unless the call sets `inlineMedia: true`, where it carried the base64 inline up to the 8 MiB budget, so one photo made the result larger than an MCP client takes.
- Dashboard: a document in a chat shows as a card with its file name, its size where known and a PDF mark, and a click still downloads it; one left out of the message list showed only `Media` (#2105). Thanks @mbdali.
- Dashboard: the message field of a chat is multi-line and grows with its draft: Enter sends, Shift+Enter breaks the line (#2123). Thanks @juanbracamonte.
- The amd64 image's Chrome for Testing 157.0.8103.78 to 158.0.8127.36, picking up the browser security fixes released since; the arm64 image keeps the chromium package Debian ships.
- The SSRF guard also refuses the documentation and benchmarking address ranges and the 6a44 relay anycast address `192.88.99.2` in webhook, media, plugin download and plugin request urls (see Upgrade notes).
- The local media store (`STORAGE_LOCAL_PATH`, `./data/media` by default) is owner-only: its root is set `0700` at every boot when the gateway owns it, and a warning is logged when it does not; new directories and files are written `0700` and `0600`, as the databases and the engine auth directories already are (see Upgrade notes).
- The storage export archive is written `0600` in a `0700` `data/exports`, where it was `0644` in `0755`, so it is as private as the media it copies; the next boot closes the directory of an archive an earlier version left.
- whatsapp-web.js: the `409` answered while WhatsApp Web reloads its page says to retry every few seconds for up to a few minutes, where it said to retry in a few seconds (#2139).

### Fixed

- Dashboard: an unnamed chat WhatsApp holds under a privacy id is titled by its phone number, in the list and in the header, where both showed the privacy id's own digits (#2134). Thanks @juanbracamonte.
- Dashboard: the chat search and the webhook chat filter find a chat by its number typed with spaces, a plus sign or parentheses, and an unnamed privacy-id chat by the phone that titles it; the filter's chip and suggestions call that chat by it (#2134). Thanks @juanbracamonte.
- Dashboard: opening a chat with a mouse click on its row, or from the New chat panel, puts focus in the message field, where typing first needed a click on it; a tap, or a row selected with the keyboard, does not move focus (#2124). Thanks @juanbracamonte.
- Dashboard: starting an audio or video message pauses the one already playing, where both kept playing at once (#2106). Thanks @mbdali.
- Baileys: `POST /api/sessions/{sessionId}/chats/read` sets the chat's `unreadCount` back to `0` when the receipt names the chat's newest received message, and undoes an unread mark set by hand (`chats/unread` or on the phone) on every record of the chat, also when a message received after the mark put its count in its place; the count and the mark used to stay, so the dashboard's unread badge came back on every reload (#2109). Thanks @juanbracamonte.
- Dashboard: a shared contact shows as a card with its name and phone, in the thread, the chat list and a quoted reply, where the raw `BEGIN:VCARD` text was printed (#2110). Thanks @juanbracamonte.
- whatsapp-web.js: a message that shares several contacts had an empty `body`; it now holds their vCards, newline-joined as on Baileys. The chat list preview and a quote of such a message carry them too.
- whatsapp-web.js: block asks WhatsApp for a number's privacy id when the page holds none, so a number the session never talked to can be blocked.
- Baileys: a contact's encrypted edit, encrypted reaction, pin, keep-in-chat toggle, album header, event RSVP, encrypted comment or lone fast-ratchet sender-key distribution no longer lists the chat as unread on its own, lists no chat the session holds no record of, and no longer brings back a chat WhatsApp deleted; the engine counts each as a received message. Two or more of them for one chat that reach the socket in one batch, as after a reconnect, are recognised the same way when no message of its own came in that batch.
- Baileys: such a message merged into a history chunk that counts only that message no longer dates a chat that has a time of its own or brings back a deleted one, and a chat the session holds no other time for is listed at the time the phone gave it; the count it adds stays in the chunk, and a chunk that counts more is left as before.
- Baileys: a message whose decrypted parts include a fast-ratchet sender-key distribution is typed and announced by its content, and its media is downloaded, its buttons clicked and its text quoted as for any other message; a history sync skips such a distribution when it stands alone, where either reached consumers as an `unknown` message.
- Baileys: a history sync's chat title that is only a privacy id no longer replaces the saved, verified or push name a contact holds, so `GET /api/sessions/{sessionId}/contacts` and the chat list keep the name.
- Baileys: encrypted edits and reactions of one message are applied in the order they arrived, where the older one could end as the final text or emoji after an offline replay on PostgreSQL.
- Baileys: a pin, mute, archive, read mark or timer change synced under the other spelling (lid or phone) of a chat shows on its row instead of a second row at the epoch.
- Baileys: a lid-keyed chat with a pinned, muted or archived state no longer lists a second row under its phone.
- Baileys: a contact whose only name is its privacy id's digits no longer reports them as its push name or saved name in contact reads, the contact list or a status's poster name.
- whatsapp-web.js: `POST /api/sessions/{sessionId}/messages/send-sticker` answers `400` for a video ffmpeg refuses and `503` when the host ffmpeg is missing or cannot run, where both were a `500` that counted toward the session send breaker and kept the `Idempotency-Key`.
- whatsapp-web.js: `GET /api/sessions/{sessionId}/groups/join-info` answers `501` on a WhatsApp Web build with no invite preview job, where every code, valid ones included, was the `404` of an unknown invite. A page reload that lands on the call answers the retryable `409` with `code` `ENGINE_PAGE_RELOADING`.
- whatsapp-web.js: deleting a channel or unsubscribing from one on a page that has not installed the library helpers answers the retryable `409`, where it was a bare `500`.
- Baileys: a reaction, edit, delete or poll vote no longer keeps about 1 KB of memory until the account is unlinked.
- Answer `503`, not `500`, when the database drops the row read a stop, delete, logout or force-kill makes, the write that records a stop or delete, or the check a stop record makes after a missed write; nothing was stopped, deleted, logged out or killed.
- Log that another node holds a session only when a live peer does, not on every start or delete of a missing session.
- whatsapp-web.js: a send, reply, forward or status post that a page reload cuts while it runs answers a `409` that says it may or may not have gone out, where it was a bare `500` that counted toward the session send breaker; a keyed send keeps its `Idempotency-Key`.
- Baileys: a media send or product send that fails before the message reaches WhatsApp (the media host refusing the upload, a failed catalog lookup) frees its pacing admission and no longer counts toward the send breaker, and a media send also frees its `Idempotency-Key`.
- Baileys: a connect, reconnect or session start no longer leaves a key cache and its ten-minute timer running for the life of the process.
- Baileys: a group's second and later settings changes, the lid to phone pairs of a history sync and every answer to an event that the library buffers in one window are delivered, through a new install-time patch, `scripts/patch-baileys-event-buffer.js`.
- Baileys: a link preview built from a fetched page cuts its title to 256 and its description to 1024 characters, as a supplied preview is held to, where a page could put hundreds of thousands into the message.
- Plugins: an install or an update answers `400` naming the field for a manifest whose `ingress` is not a list, whose hmac-sha256 `contentTemplate` is not a string or whose `header` or `timestampHeader` (hmac-sha256 and shared-secret routes), `dedupHeader` or `conversationId.header` is not a string, where an update stopped the running plugin first and every delivery failed after it loaded; the boot scan refuses the same manifests.
- Plugins: `ctx.storage` no longer reads or deletes the plugin's own `manifest.json` or `package.json` through the keys `./manifest`, `./package` or a spelling the filesystem folds to them, which made the plugin stop loading at the next boot.
- Plugins: a reinstall into the surviving plugin directory that fails after an entry replaced a stored file puts that file back, where the rollback deleted it.
- Plugins: the boot scan no longer renames or deletes a dot-directory such as `.cache.bak` or `.tmp.new` in the plugins directory unless it holds that plugin's package, where it treated it as an interrupted update's leftover.
- Plugins: the boot scan logs a warning when a plugin directory is a symbolic link, which it does not follow, where it skipped it without a line in the log.
- MCP: a tool's `sessionId` takes letters, digits and hyphens, at most 128 characters, as the REST routes do, where any non-empty string reached the lookup.
- Webhooks: the OpenAPI schema and the Python and JavaScript SDK types of the update request declare that a `null` `secret` clears it, as the route has always accepted.
- Dashboard: a whatsapp-web.js chat whose stored-message read is refused for a reason that may pass (no answer, a timeout, a limit, the gateway down) shows a failed load, which loads again when the chat is opened again or the window is focused, where it showed the engine history alone as the whole thread until a reconnect.
- Dashboard: after a failed refresh of a loaded thread, the strip is a button that refreshes the newest page, where the retry it offered fetched an older page, which ended the failure and left the messages of the gap missing.
- Dashboard: a chat is read once its thread has shown, where opening it sent the read at once: while the thread loads or after it fails the chat stays unread, its badge comes back when the thread fails or the chat is left before it showed, and the read goes out when the thread loads.
- Dashboard: the Message Tester keeps a gap between a result label and a value that wraps.
- Dashboard: the Number Checker names the WhatsApp Web page reload when a stopped run carries `ENGINE_PAGE_RELOADING`, where it said the session is not connected.
- Dashboard: the webhook form counts a chat id entry over 128 characters as incomplete and says so, where Save sent it and the gateway answered a bare `400`, and a webhook stored with one could not be saved.
- Dashboard: a long group name or an unbroken token in a failed send no longer widens the Message Tester past a phone screen, and a long plugin name ends with an ellipsis on a plugin card.
- Dashboard: the error row of a session card keeps the start of the message in Arabic and Hebrew, where the end was kept and the start cut.
- Dashboard: the plugin instance, webhook secret, template name, API key, Number Checker and BullMQ URL copy buttons show a failure toast when neither clipboard path works, as the chat id button does, where they did nothing.
- Dashboard: the pairing QR image has an alt text in the page language, where it read "QR" in English.
- whatsapp-web.js: a start no longer waits on a `ps` or a stale lock removal that never returns, such as one stuck on a hung volume; each gets five seconds.
- whatsapp-web.js: the onboarding fallback moves a session to `action_required` on the click that follows five clicks which left the modal in place, where a flow of five screens that each landed tripped it on the fifth.
- whatsapp-web.js: the chats of a label carry `lastMessage`, as the chat list does.
- whatsapp-web.js: a group invite join that a reload cut answers the `503` that says it may or may not have been applied, whatever text the failure carries, where a failure with another text answered the `400` of an invalid invite code.
- whatsapp-web.js: a reply or forward whose chat read a page reload cut answers the retryable `409`, once the page has kept reloading past its grace, where it answered a `500` that counted toward the send breaker and kept the `Idempotency-Key`.
- The startup line for missing install-time patches gives a command for each patch and offers a reinstall only for an install that ran with `--ignore-scripts`.
- Drop the restriction, error, presence and claim state of sessions an infra data import removes, so the restricted-sessions gauge stops counting them and no false lost-claim warning follows.
- `backup.sh` and `restore.sh` read a `PLUGINS_DIR` exported empty as the app does, as unset to its default directory, where they took the directory `./.env` named.
- Baileys: a poll vote on the account's own broadcast-list poll is reported only when it arrives in a 1:1 chat, as documented; a vote from a group, the list or the status chat was reported too.
- Baileys: with `STORE_EPHEMERAL_MESSAGES=false`, a message received in a disappearing chat leaves no copy in `baileys_stored_messages` and no text as the chat's `lastMessage`, and its media is not downloaded, where its content stayed in the database, in backups and in the chat list (see Upgrade notes).
- Overlapping updates of one privacy id's phone mapping are written in the order they were made; the older one could land last and stay in `lid_mappings`, on a PostgreSQL pool or when both were made in the same turn.
- The in-memory privacy id mapping reloaded after a data import skips an id whose write is still under way, where it could keep answering the phone that write cleared or replaced.
- An id whose re-map is being written answers no phone until the write lands, also after its cache entry was evicted or the mapping reloaded, and after a failed re-map until the id is reported again, a negative clears its row (not for an id whose failure was forgotten, see below) or the mapping reloads or the gateway restarts, where it answered the phone the write replaces.
- More failed writes than `LID_MAPPING_CACHE_MAX`, which also bounds the failed-write marks, make the oldest forgotten: that id, and a small share of the others (0.5 percent after 5000 forgotten), answer no phone while they have no cache entry, until each is reported again or the mapping reloads or the gateway restarts, and a negative does not end it; a warning names the bound. A forgotten id that is reported again answers its row again; past the same bound of such ids the oldest, once it has no cache entry, answers no phone again until it is reported again, the mapping reloads or the gateway restarts.
- A display lookup whose write failed refuses only a row that names another phone than its own, until the same events end it, so a repeated lookup of the stored phone no longer hides the id; another gateway's later report of the id does not end the refusal.
- While the database cannot be read, the readers that answer from the in-memory mapping judge its entry as they judge a stored row, so an id with a failed write no longer answers the phone the write replaces.
- whatsapp-web.js: the writes that are safe to repeat (contact, profile, channel, group setting, label and message reaction, edit, delete, star, pin and vote, status delete), and the reads of channels, labels, message reactions, receipts and history, a group's invite code and join requests and a chat's labels, answer `503` when WhatsApp Web does not answer within the protocol timeout, where they answered `500`; sends, status posts and the other writes keep their answer, except for a timeout in the group lookup and in the check for the invitation sender made before a group write, which answers `503` as nothing has been applied.
- whatsapp-web.js: `message.ack` is no longer announced for an entry the account sent of a kind the gateway does not list, with no text or media; it has no `message.sent`.
- whatsapp-web.js: `DELETE /api/sessions/{sessionId}/groups/{groupId}/picture` sends the delete to WhatsApp itself and answers by WhatsApp's status: `200` also for a group with no picture left, so a repeat converges, and a retryable `503` for a rate limit, a timeout or a server error. All three answered `403` naming missing admin rights, and a picture WhatsApp Web had not loaded was not deleted. A WhatsApp Web build with no job to remove a group picture answers `501`. A page reload that lands on the call answers the retryable `409` with `code` `ENGINE_PAGE_RELOADING`.
- A media `url` that carries a user name or password is refused with `400` on every route that fetches one, where it answered `500`, counted toward the send breaker and held the `Idempotency-Key`; `send-bulk` refuses a batch holding one at creation, where it accepted the batch and failed the item.
- A plugin install `url`, `PLUGIN_CATALOG_URL` or webhook `url` that carries a user name or password fails with `URL must not contain credentials (userinfo)`, where the answer or the stored delivery failure repeated the URL, credentials included.
- A media, plugin install, plugin catalog or webhook `url` with a user name or password that cannot be parsed (a bad port or host) is refused with the same text, where the log line of the refusal and a stored delivery failure named the URL, credentials included.
- `PUT /api/auth/api-keys/{id}` with `role: null` on the only admin key no longer answers `409` when the update changes no role.
- Dashboard: the Revoke and Delete confirmation of an API key shows a name that holds `{{name}}` as it was typed, where the name came back inside itself, and the Key column shows the `(master key)` marker of a bootstrap key without the `****` mask.
- The status posts and the profile and group picture routes answer `400`, not `500`, for a media `url` that resolves to an internal address, does not resolve or redirects.
- Webhook events for messages whose id the engine could not read (an empty id on whatsapp-web.js) each get their own `X-OpenWA-Idempotency-Key` and outbox record, where they shared one, so a receiver that deduplicates on the key kept only the first.
- `scripts/restore.sh` refuses an archive that holds the SQLite data store while `DATABASE_TYPE` is `postgres`, before it writes anything; it wrote the file to a path named after the database, where the app never reads it, and answered `Restore complete` (see Upgrade notes).
- A failed `PUT /api/infra/config` write answers with the overlay path relative to the working directory and the error code, where it carried the filesystem error that named the host data directory; the full error is in the server log.
- `PUT /api/infra/config` answers `400` for a `database.poolSize` above 9007199254740991, where an environment-pinned pool size let a value such as 1e21 be saved as `1e+21`, which the next boot refuses.
- whatsapp-web.js: `POST /api/sessions/{sessionId}/groups/{groupId}/invite-code/revoke` asks the job that resets an invite code where the current WhatsApp Web build keeps it, and answers `501` on a build with none, where it answered `500` and the link was not rotated. A page reload that lands on the call answers the retryable `409` with `code` `ENGINE_PAGE_RELOADING`.
- whatsapp-web.js: `GET /api/sessions/{sessionId}/groups/{groupId}/invite-code` answers `501` on a WhatsApp Web build that has no job to read the code, and `403` when WhatsApp gives no code, where it answered a bare `500`.
- whatsapp-web.js: `PUT /api/sessions/{sessionId}/profile/status` answers `501` on a WhatsApp Web build that no longer has the call the library uses to set the About text, where it answered `500`. A page reload that lands on the call answers the retryable `409` with `code` `ENGINE_PAGE_RELOADING`.
- whatsapp-web.js: `POST /api/sessions/{sessionId}/messages/pin` and `/messages/unpin` call the page's pin sender the way the WhatsApp Web build takes it, where they answered a bare `500` on every build from 2.3000.1052565782 on; a build with no sender the adapter can call answers `501`. A page reload that lands on the call answers the retryable `409` with `code` `ENGINE_PAGE_RELOADING`.
- whatsapp-web.js: `POST /api/sessions/{sessionId}/groups/join` answers `501` on a WhatsApp Web build with no group join job, where it answered `400` for every code; a group that has an admin approve new members says a request to join was sent, where it said the invite was invalid. A page reload that lands on the call answers the retryable `409` with `code` `ENGINE_PAGE_RELOADING`.
- whatsapp-web.js: the group subject, description, picture, announce, locked and member add mode writes and `PUT /api/sessions/{sessionId}/profile/picture` answer `501` on a WhatsApp Web build with no job to send them, and the retryable `409` on a page whatsapp-web.js has not installed its helpers into, where they answered a bare `500`.
- whatsapp-web.js: adding participants no longer fails as a whole with `500` on a WhatsApp Web build where the library's invite sender moved; a participant who can only be invited is a `403` of its own, no invitation is sent there, and the others keep their outcome.
- whatsapp-web.js: a read, a write that is safe to repeat, the invite code revoke and the check made before adding participants answer the retryable `409` when they reach a document WhatsApp Web has not booted yet, where they answered `500`, or `404` for a group, contact or label lookup.
- whatsapp-web.js: the group subject, description, picture, announce, locked and member add mode writes, the account's profile picture, the invite revoke and the invite code read answer `503` for a rate limit, a timeout or a server error from WhatsApp and `403` for a refusal, where every status answered `403` naming missing admin rights; a refused announce or locked write answered `200`, and an account that may not set them a bare `500`.
- whatsapp-web.js: `DELETE /api/sessions/{sessionId}/profile/picture` answers the retryable `503` when WhatsApp rate-limits, times out or fails the removal (408, 423, 429 or 5xx), where it answered `403`, and `501` on a WhatsApp Web build with no job to send it. A page reload that lands on the call answers the retryable `409` with `code` `ENGINE_PAGE_RELOADING`.
- whatsapp-web.js: `POST /api/sessions/{sessionId}/chats/mute` answers `400` for a channel id, which is muted through its own route, where the mute and the unmute answered a bare `500`.
- whatsapp-web.js: `DELETE /api/sessions/{sessionId}/profile/picture` sends the removal whatever WhatsApp Web's copy of the picture holds, so a repeat answers what WhatsApp answers and no longer a local `200`; WhatsApp's answer for an account with no picture has not been observed.
- whatsapp-web.js: `POST /api/sessions/{sessionId}/channels/{channelId}/delete`, `POST /api/sessions/{sessionId}/channels/{channelId}/mute` and `DELETE /api/sessions/{sessionId}/channels/{channelId}` answer a `503` that says the operation may or may not have been applied when WhatsApp reports a timeout, a rate limit or a server error (408, 423, 429 or 5xx), where they answered `403` or, for an error of the query itself, a bare `500`; a suspended channel (423) and an answer of the query that holds nothing (a 500 the page's own job makes up) stay `403`.
- whatsapp-web.js: `POST /api/sessions/{sessionId}/groups/join` and `GET /api/sessions/{sessionId}/groups/join-info` answer the retryable `503` when WhatsApp rate-limits, times out or fails the request (408, 423, 429 or 5xx), where a good invite code was answered `400` or `404`; a preview that gets neither a group nor an error back from WhatsApp still answers `404`.
- whatsapp-web.js: `POST /api/sessions/{sessionId}/messages/pin` and `/messages/unpin` answer `403` for a chat with a contact the account blocked, and by its status (`503` for 408, 423, 429 or 5xx) when WhatsApp fails the read of the group in front of the send, where both were a bare `500`.
- A request body value that is an object with its own `toString` (JSON `{"toString":"x"}`, a form key such as `name[toString]=x`) answers `400` on every route that takes a body, where it answered `500` and logged a stack.
- Deleting a session no longer logs that another node took it, and no longer leaves a stop mark behind for the deleted id, when the heartbeat ticks between the removal of the row and the end of the credential purge.
- The second of two overlapping `DELETE /api/sessions/{sessionId}` requests answers `404` when the first one removed the session, where it answered `409` that the session was no longer owned by this node.
- Starts, deletes and stops of one session that reach a node together, however many, answer `409` "running on another node" only when another node holds the session; a delete is no longer left undone and a duplicate start answers `400` as documented.
- A delete or a start of a session that overlaps a stop, logout, force-kill or failed start of it, or two other requests for it, no longer answers `409` "no longer owned by this node" or is refused as stopped while no other node holds the session.
- A node that takes a session over from a node whose lease lapsed fails the dead node's unfinished bulk batches even when two requests for the session overlapped, where they stayed `pending` or `processing` until the node restarted.
- A media conversion and a bulk item whose `url` the SSRF guard refuses leave the reason in the server log, as a send does; the log had no line for either.
- Creating, changing and deleting a webhook write `webhook_created`, `webhook_updated` and `webhook_deleted` audit rows with the key, the session, the URL host, the events and the `active` flag, and the previous host when the URL changed, never the secret, headers or URL path and query; they wrote none.
- Retention prunes (webhook outbox, delivery failures, integration dedup log and dead letters, audit log, send idempotency keys, messages) remove a backlog 500 rows at a time, with a pause between statements on SQLite, where one statement held the whole process for as long as it ran (about 2 s for 400,000 outbox rows) and, on PostgreSQL, one past `statement_timeout` was cancelled on every run.
- An acknowledged ingress delivery whose queue job Redis loses (a restore from an earlier snapshot, a failover to a replica that was behind, a restart without persistence) is replayed from its event row, which keeps its payload until the delivery settles; the job was its only copy and the delivery was dropped (see Upgrade notes).
- Sandboxed plugins: a loop that never yields no longer stalls the gateway or grows its memory when it logs on each pass or calls a capability without awaiting it; the worker sends at most 198 `ctx.logger` lines per 10 s, has at most 64 capability calls unanswered and holds up to 10000 further calls until a reply frees a slot, refusing the next with a thrown `Error`, and a send still held after the hook handler that made it has returned is refused; it also tells the host about a webhook route once.
- Plugin config: saving a list of rows with a secret column that removes one row and adds another no longer gives the new row the stored secret of a kept row (see Upgrade notes).
- Plugin config: a save of a list of rows with a secret column keeps each stored secret on at most one row, and, in a save in which a row moved, never on a row with other fields than its stored row, where rows that differ only by their secret, a row whose secret was cleared or typed over, or a row renamed to another row's fields could take another row's secret.
- Plugin storage: a `ctx.storage` key that holds a lone UTF-16 surrogate (half of an emoji left by `slice`) is refused, where every such key at one place named the same file (see Upgrade notes).
- Plugins: an update to a package whose ingress declaration the host refuses (an unsigned route with `ALLOW_UNSIGNED_INGRESS` off, an unsupported `sdkVersion` major, a missing `webhook:ingress` permission) is answered `400` before the running plugin is stopped, where it ran `onDisable`, unloaded the plugin and rolled back; an install is refused before anything is written.
- `scripts/backup.sh` and `scripts/restore.sh` read an environment value of only blanks as unset, as the app does; a `DATABASE_TYPE` of spaces no longer makes the backup of a PostgreSQL install archive its old SQLite file.
- Under the bundled compose files, `scripts/restore.sh` refuses a plugin-state path from the archive's `.env.generated` outside the data directory, as documented since 0.26.0, where `PLUGIN_STATE_DIR` forwarded empty skipped the refusal.
- Declare the `automation` and `media` tags in `openapi.json`, so the API explorer describes both groups.
- Publish the integer request fields of the session config, automation rule, webhook, webhook redrive, group settings, label and infrastructure config (`database.poolSize`, also as `GET /api/infra/config` returns it) routes as `integer` in `openapi.json`; they said `number` although the routes refuse a fraction.
- Dashboard: a message search hit on a shared contact shows its name and phone, where it listed the raw `BEGIN:VCARD` lines.
- Dashboard: text fields, selects and textareas draw a border at 3:1 contrast in the light and dark themes, where it was the 1.2:1 card hairline.
- Dashboard: a focused field draws a 1px ring in the focus colour beside its border, and a hovered select draws that colour, where hover was fainter than the border at rest in the light theme.
- Dashboard: the config field of a plugin instance resizes downwards only, where dragging it sideways pushed it out of its dialog.
- Stop the dashboard's language list announcing itself as a menu to screen readers: it is a plain list of buttons that marks the language in use as current.
- Let the dashboard's tab rows (Number Checker, QR pairing, plugin install and configuration, chat sidebar, group info) take the arrow keys, Home and End, with the selected tab as the row's one Tab stop.
- Say that the search or status filter emptied the dashboard's Sessions list instead of telling the operator, a viewer included, to create a session.
- Underline the documentation link on the dashboard's sign-in card at rest, as its colour alone does not set it apart from the sentence.
- Show the dashboard's empty Sessions Overview message on one centred line instead of wrapping it inside the first table column.
- Mark `event.response` and the `call.accepted`, `call.rejected` and `call.missed` webhook events as Baileys only in the dashboard's event list, as they never fire on whatsapp-web.js.
- Warn in the dashboard's Revoke and Delete confirmations of an API key that the dashboard is signed in with that key and the action signs the operator out.
- Dashboard: picking an emoji, pressing Escape on one, removing a staged file, closing the reply banner and starting a reply from a message menu put focus back in the message field (not after a tap, which would raise a phone's keyboard), where it fell to the page and what was typed next went nowhere.
- Dashboard: the emoji button of the message field tells screen readers whether its panel is open.
- Dashboard: Show more in the sidebar message search keeps the hits already listed and adds the next page under them, where it replaced the list with a loading line and took the reader back to the first hit.
- Dashboard: typing in the sidebar message search shows the loading line at once, where the hits of the text before stayed listed and clickable until the new search started.
- Dashboard: in forced-colors mode (a Windows contrast theme) the focused search box and composer, the selected tab, row and toggle, the custom switches and the filled buttons stay visible, where they were drawn like their peers or not at all.
- Dashboard: the box that shows a new API key and the one in the webhook delete dialog draw their fill, where a style read an undefined property and left them bare.
- Dashboard: the sign-in language select draws one focus frame under keyboard focus, where its box and the select each drew one.
- Dashboard: the warning icon of the note shown when the dashboard is signed in with the key being edited is 4.9:1 on its tint in the light theme, where it was 2:1.
- Dashboard: the Hebrew locale writes the term Session in Latin script throughout, where some values spelled it in Hebrew script.
- Dashboard: the current page of the Logs pager and the open template of the Templates list are marked for screen readers, where only a style told them apart.
- Dashboard: in Arabic and Hebrew, text a person or a plugin author wrote (names, template bodies and previews, found messages, plugin descriptions) and every text field read in their own direction, except the JSON configuration of a plugin instance, which reads left to right as code does, where a Latin sentence showed its full stop on the wrong end and an Arabic preview read its clauses in the wrong order.
- Dashboard: the Infrastructure switches keep their full width beside a long description, so the knob of an on switch stays inside its track at 1100 to 1920px.
- Dashboard: in Arabic and Hebrew, the chat id in the save-contact dialog and in the webhook chat filter reads `15550001111@c.us`, not `c.us@15550001111`, and the `@g.us`, `@c.us` and `@lid` suffixes in the API key chat hints and the save-contact hint read as they are typed, not `g.us@`.
- Dashboard: the audit log table fits a window from about 1100px, where its Severity column was cut off below about 1340px, and a long session, key or address ends in an ellipsis instead of overprinting the next column.
- Dashboard: the API keys table keeps its row actions in view at any width, where they were cut off on windows up to about 1480px wide (about 1540px for a key with limits in German); its cells take less padding so it fits from about 1440px, and below that the columns beside the actions scroll into view.
- Dashboard: a sidebar label or the brand name that the browser's text size makes too long ends in an ellipsis at its own end (a label also carries its text in a title), where the row cut it mid-letter from about 120% text size in Spanish, French and Portuguese and from about 150% in English, and the brand name lost its start in Arabic and Hebrew.
- PHP SDK: an empty request body is sent as `{}` instead of `[]`, which the gateway refused with `400` on config, proxy, webhook and template updates.
- Java SDK: an API error with a JSON body can be Java-serialized, where it threw `NotSerializableException` for the Gson body.
- PHP SDK: the `mentions`, poll `options`, status `recipients`, webhook `events` and `filters`, webhook redrive `ids` and mark-read `messageIds` lists are sent as JSON arrays when their keys have gaps (`array_filter`, `array_unique`), which the gateway refused with `400`.
- Python SDK: the call link `startTime` is typed `int`, as the gateway refuses a fraction with `400`; the PHP docblock and the Go, Java and JavaScript field comments say a whole number.
- Python SDK: the source distribution ships `tests/conftest.py`, so the tests run from the unpacked archive.
- whatsapp-web.js: a send or forward that met a page reload after its first attempt had run answers a `409` that says the message may or may not have been sent, where it said to retry; a forward refused there keeps its send pacing admission, as it keeps its `Idempotency-Key`.
- whatsapp-web.js: a session promoted to `ready` after its `ready` event was missed no longer answers the page reload `409` for up to a minute when WhatsApp Web had navigated while it authenticated; the promotion closes the window the probe has just found the helpers through, unless another navigation landed meanwhile (#2139).
- Webhooks: a recovery pass that does not fill its batch starts again at the oldest stale delivery, so one whose queue job was lost is replayed while newer stale deliveries keep arriving, where it waited for that backlog to clear.
- Webhooks: a stranded delivery whose stored payload cannot be read (an imported or hand-edited row on SQLite) stays out of the recovery pass for an hour, where the pass read its page again and logged the row on every pass.
- MCP: a tool error carries `retryAfterSeconds` beside its `code` when the REST answer has one (`ENGINE_PAGE_RELOADING`, `SEND_PACING_LIMITED`), where only the code came through.
- Baileys: a send, status post, status delete, reaction, edit, message delete or pin whose connection was replaced or stopped while it was being written answers a `409` that says it may or may not have been sent, published, removed or applied, where it said the session was not connected.

### Documentation

- Say in the OpenAPI `ErrorResponse.code` description that `POST /api/infra/restart` answers `409` with `RESTART_DATABASE_NOT_STARTED` or `RESTART_ALREADY_RUNNING`.
- Say in the OpenAPI document, the engine interface and the five clients that `ChatSummary.phone` is Baileys only: whatsapp-web.js lists none and lists an unnamed privacy-id chat under its id.
- Say in the `engineLoaded` description of the session response that `stop` still answers `200` and records the stop while no engine is loaded, where `logout` and `force-kill` answer `400`.
- Say in the API reference and the OpenAPI text of the routes that reach an engine that a send whose first attempt had already run answers a `409` with no `code`, which says the message may or may not have been sent, where they called every such `409` a refusal before WhatsApp that is safe to retry.
- Say in the `limit` description of the MCP tools that answer a bare list (`SessionFindAll`, `SessionGetChats`, `ContactFindAll`, `GroupFindAll`, `WebhooksList`) that a call returns at most 1000 rows, also when `limit` is omitted, so a full page may not be the whole list.
- Correct the 0.27.0 rollback hazard in the migration guide: run `migration:revert:prod` until `migration:show:prod` lists `AddChatStateDeletedAt1791700000000` as pending; it said once, which since 0.28.0 only drops the status media index.
- Say in the docs that `INGRESS_DISPATCH_TIMEOUT_MS`, `SANDBOX_HOOK_TIMEOUT_MS` and `SANDBOX_SEARCH_TIMEOUT_MS` are fixed budgets and not settings, and give the ingress `202` text in `openapi.json` the 5 s figure in place of the name.
- Name 0.16.0, the first release without `ENABLE_SWAGGER=true` in `.env.example`, in the `SECURITY.md` note on a copied `.env`.
- State in the API reference how long a session `restriction` stays: a stop, start or logout keeps it until the engine reports a lift, the link reaches `ready`, its `expiresAt` passes or the session is deleted.
- Say in the API reference that a cross-form reaction, like an edit or delete, needs a reported pairing and is otherwise neither stored nor announced.
- List the message receipts route among the chat-scoped routes in the API reference.
- Say in the API reference and the troubleshooting FAQ that a media `url` that answers with a redirect is refused with `Destination address is not allowed`, and that `SSRF_ALLOWED_HOSTS` does not lift it.
- Say in the API reference and the engine caveats that the stored `body` of an API-sent contact card, poll, location or captionless document differs by engine.
- Say in the API reference and the engine caveats that under `STORE_EPHEMERAL_MESSAGES=false` the whatsapp-web.js history read and chat list still return a disappearing message, which WhatsApp Web holds until it expires.
- State in the integration guide that the reconciler's sweep goes on past unreadable pending ingress rows however many there are, and that with more than about a thousand of them the retention hand-off does not dead-letter the healthy rows behind them until the unreadable ones are repaired or deleted.
- Say in the API reference and the OpenAPI text that any member of a group whose info is not restricted to admins may edit its subject, description and picture, not only an admin.
- Say in the API reference that deleting a session leaves its stored media files in the media store until the orphan sweeps remove them, one to two hours later with the defaults, and longer after a restart or when `statuses/` or `chat-media/` holds more than 100000 unreferenced files, one more sweep for each further 100000.
- Say in the migration guide that the `restore.sh` refusal of a SQLite archive under `DATABASE_TYPE=postgres` is cleared by changing `DATABASE_TYPE` and `DATABASE_NAME` where they are set, as an environment value (a compose `environment:` entry, a Helm ConfigMap) outranks `./.env`.
- Add `chatName` to the `topChats` entries of the two statistics examples in the API reference.
- Correct the API reference and the API collection on a plugin's config UI, which the dashboard shows alone in place of the generated form, with an error when its bridge does not start within 5 s, and show the secret mask as `***`, as the gateway returns it.
- Say in the API reference and `.env.example` that a send by `url` holds the whole body in memory, at least twice its size at the peak and on whatsapp-web.js more while the page call is in flight, and that only the per-key rate limit bounds how many run at once.
- List the local media store and the storage export archive in the at-rest table of the security design: plaintext files, owner-only (`0600` in `0700` directories).
- Say in the MCP `SessionGetChats` and `MessageSearch` descriptions, the plugin guide, the `ChatSummary.name` comment, the typed SDKs and the PHP client that a Baileys privacy-id chat with no name of its own lists `name` "" and, when the session can map the id, a `phone` to show instead.
- Say in the security design that a host other users can log in to should run the gateway with `TMPDIR` set to a directory only its user can enter, since the engine libraries stage the media of an upload in the temporary directory.
- Say in the API reference that, while the database cannot be read, the chat match of a chat-restricted key falls back to the gateway's in-memory mappings, which do not see a mapping another gateway node has changed since.
- Say in the API reference and the troubleshooting guide how long the whatsapp-web.js page reload `409` can last, that no event marks its end, and how to retry on it (#2139).
- Correct the migration guide: the 0.15.0 reload row no longer says to wait for a `ready` event that nothing announces, and the import troubleshooting rows describe the shipped import, which replaces everything, restores in a fixed order and rolls back whole.
- Correct the troubleshooting guide's messaging entry (a send answers `201`, the engine failure log line, no message queue, a history check both engines serve).
- Point the migration guide at the CHANGELOG upgrade notes, which name the behavior changes of a release, where it named a Breaking marker that recent releases do not use.
- Correct the API reference: the plugin search provider shows as `plugin:<pluginId>` and `SEARCH_PROVIDER` never takes a plugin id, `byType` of the message statistics has `text` and counts only messages with a body or metadata, an empty `url` beside `base64` of a status post is accepted, the import example carries its notice, the seeded key lists `(master key)`, the chats of a label answer `404` for a missing label only, and `message.received` names its optional fields.
- Correct the troubleshooting guide's database locked step, which ran a command that checked nothing, to name the process that holds the file.
- Say in the troubleshooting guide that an `onboarding_dialog_unrecognized` warning beside the page reload `409` means the "What's new" screen of WhatsApp Web is open in a language the gateway does not recognise.
- Say in the troubleshooting guide that an icon with no text prints under its icon name (`ic-close`) in the lists of an `onboarding_dialog_unrecognized` warning, and that it is not the label to add.

### Dependencies

- Update `whatsapp-web.js` to 1.34.8, which carries the message-id fix OpenWA backported, the media-id fix and a LID-aware block and unblock, and ends its wait for the page's connection to WhatsApp after `WWEBJS_AUTH_TIMEOUT_MS` (see Upgrade notes); the ready-sync patch now keeps only the `eventsAttached` marker.
- Update `@aws-sdk/client-s3` to 3.1169.0, `bullmq` to 6.7.6, `@bull-board/api`, `@bull-board/express` and `@bull-board/nestjs` to 9.13.1, `typeorm` to 1.1.3, `puppeteer` to 25.17.0, `dotenv` to 18.0.10 and `@nestjs/common`, `@nestjs/core`, `@nestjs/platform-express`, `@nestjs/platform-socket.io`, `@nestjs/websockets` and `@nestjs/testing` to 11.2.10 in the gateway.
- Update `better-sqlite3` to 13.2.0 in the gateway, which bundles SQLite 3.54.1.
- Update `i18next` to 27.1.1, `react-i18next` to 18.0.1 and `lucide-react` to 1.73.0 in the dashboard bundle. react-i18next 18 ignores `shouldUnescape`, so the API key confirmation no longer passes it.
- Update `vite` to 8.3.8, `@vitejs/plugin-react` to 6.3.0 and `jsdom` to 31.0.1 in the dashboard, `prettier` to 3.10.1, `typescript-eslint` to 8.72.2 and `eslint` to 10.15.0 in the gateway and the dashboard, and `concurrently` to 10.0.7 and `supertest` to 7.3.2 in the gateway; these are build, lint and test tooling only.
- Update `guzzlehttp/guzzle` to 8.5.0 in the PHP SDK lockfile; this touches development and test setups only.
- The image's Node.js 22.23.4 to 22.23.5, a security release for the `http`, `http2`, `https`, `tls`, `permission` and `zlib` modules.
- The built-in S3 storage image `pgsty/silo` RELEASE.2026-09-16 to RELEASE.2026-11-12, a security release; an existing `openwa-minio` container keeps its image until it is recreated (see `docs/14-migration-guide.md`).
- The dashboard and SDK audits run the same per-advisory gate as the gateway's.

### Upgrade notes (behavior changes)

- An MCP `MessageList` call that does not set `inlineMedia` returns each media message with an `{ omitted, sizeBytes }` marker in place of its payload, where it returned the base64 inline; pass `inlineMedia: true` to get the bytes. `GET /api/sessions/{sessionId}/messages` still inlines by default.
- A source install that runs the Chrome Puppeteer downloads (no `PUPPETEER_EXECUTABLE_PATH`) moves from Chrome 156 to 157 with Puppeteer 25.17.0, and the amd64 image moves from Chrome for Testing 157 to 158, so a rollback to 0.30.3 or earlier crosses a browser major and deletes the stored whatsapp-web.js logins unless `sessions/` is restored from a backup taken before the first start on this release (see `docs/11-operational-runbooks.md`); the arm64 image runs the chromium Debian ships when it is built, whose major can differ between releases; Baileys sessions are unaffected.
- whatsapp-web.js 1.34.8 ends its wait for the page's connection to WhatsApp to open after `WWEBJS_AUTH_TIMEOUT_MS` (30000 ms unless set), where 1.34.7 waited with no limit of its own; a start on a host where that connection takes longer now fails, and a session that ends `failed` is not started again at boot by `AUTO_START_SESSIONS`. Raise `WWEBJS_AUTH_TIMEOUT_MS` there and start the session (see `docs/12-troubleshooting-faq.md`).
- A whatsapp-web.js unblock (`DELETE /api/sessions/{sessionId}/contacts/{contactId}/block`) now unblocks only the entry under the number's privacy id; 0.26.0 to 0.30.3 also unblocked an entry the same person held under a second id, such as a phone-keyed block from before the LID migration. A contact that stays blocked after an unblock needs that entry unblocked on the phone.
- `scripts/restore.sh` exits `1` before it writes anything when the archive holds the SQLite data store and `DATABASE_TYPE` is `postgres`; 0.30.3 exited `0` after writing a file the app never reads (see `docs/14-migration-guide.md`).
- With `STORE_EPHEMERAL_MESSAGES=false`, Baileys no longer keeps incoming disappearing messages, so a reply, forward, reaction, star, pin, unpin, delete by id, button click or quote of one, a group read receipt that names one, and an encrypted edit, reaction or vote aimed at it, no longer work, an RSVP to an event posted there is not reported, and the chat list carries no `lastMessage` text for one. Rows stored before the upgrade stay until the store's count cap evicts them.
- The SSRF guard refuses the documentation and benchmarking blocks (`192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24`, `2001:db8::/32`, `3fff::/20`, `2001:2::/48`, also in their 6to4, NAT64 and IPv4-mapped spellings) and the 6a44 relay anycast address `192.88.99.2`, as it already refused `198.18.0.0/15`; a webhook, media or plugin url that points into one is refused, and a receiver on such an address needs `SSRF_ALLOWED_HOSTS`.
- With the queue on, an ingress event row stays `pending`, with its payload, until the worker settles it, where it was marked `dispatched` with its payload cleared as soon as its job was queued; while Redis cannot be asked, the reconciler replays nothing inline, where it used to; with the queue off, a pending ingress row, like a stranded webhook outbox row, is replayed inline whatever Redis still holds, so a job left in the ingress or webhook queue runs again when the queue is turned back on: let both queues drain before turning it off (see `docs/25-integration-fabric.md`).
- In a plugin config list with a secret column, a save of the same length in which a row matched by its other fields, whatever its own secret, changes position, such as removing a row ahead of a kept one and adding another, or reordering rows, saves a row renamed in place, with its mask untouched, without its secret; enter that secret again (see `docs/19-plugin-architecture.md`).
- An installed plugin whose manifest declares `ingress` that is not a list, an hmac-sha256 `contentTemplate` that is not a string, or a `header`, `timestampHeader` (hmac-sha256 and shared-secret routes), `dedupHeader` or `conversationId.header` that is not a string no longer loads at boot (status `error`, and the log names the route and the field), where 0.30.3 loaded it and failed that route on every delivery; correct the field and update the plugin.
- A `ctx.storage` key that holds a lone UTF-16 surrogate is refused: `set` and `delete` reject it as an unsafe key and `get` answers `null`; a record an earlier version wrote under one stays reachable through the key spelled with `U+FFFD`.
- A process that reads the local media directory or the storage export archives as a user other than the one the gateway runs as, such as a static file server or a backup job under another uid, loses access: the media root becomes `0700` at the next boot, whatever `STORAGE_TYPE` is, `data/exports` becomes `0700`, and new files are `0600`. Files written earlier keep their mode but sit under the `0700` root. A media directory the gateway does not own keeps its mode and a warning is logged at boot. Run such a reader as the gateway's user (the image runs as `openwa`). With `STORAGE_TYPE=s3` the directory matters only while it still holds files: those stored before the move to s3 and the fallback written while the bucket was unreachable.
- Baileys lists `name` as "" for a chat held under a privacy id that has no saved, verified or push name, with its `phone` when the session maps the id, where 0.30.3 listed the id's own digits: title such a chat by `phone`, else by `id`. This reaches `GET /api/sessions/{sessionId}/chats`, the MCP `SessionGetChats` tool and a plugin's `getChats`. Every Baileys chat `name` is also trimmed, and a blank name of any other chat lists the contact's name or the id's digits, where 0.30.3 listed it as it came.
- In a plugin config list with a secret column, a row that differs from another only by its secret, and was edited or removed in a save of the same length in which a row moved, is saved without its secret; enter that secret again (see `docs/19-plugin-architecture.md`).
- The `409` a whatsapp-web.js session answers while WhatsApp Web reloads its page has a new message ("Retry every few seconds: this can last a few minutes.") and carries `code` `ENGINE_PAGE_RELOADING` and `retryAfterSeconds`. A client that matched the old text, "Retry in a few seconds.", must match the `code`.

## [0.30.3] - 2026-11-16

### Added

- Session config key `linkPreview`: the default for a `send-text` or `send-template` that sets neither `linkPreview` nor `customLinkPreview`; a value in the request wins (#2080). Thanks @arraisfilho.
- List the `linkPreview` session config key in the JavaScript, Python, Go and Java SDK types.
- whatsapp-web.js: log the raw type of a message kept as an empty `unknown` (`wwebjs_keep_unmapped`, at `LOG_LEVEL=debug`), so a kind the gateway does not map can be named.
- Log how many linked sessions stay disconnected because `AUTO_START_SESSIONS` is off, and how to start them: at boot, and when a session a vanished node left behind is marked disconnected (`action=auto_start_disabled`) (#2082). Thanks @arraisfilho.

### Fixed

- A `message:sending` plugin that rewrites a `send-text` to carry both `linkPreview: false` and `customLinkPreview` now gets the `400` the same request gets directly; Baileys sent it with the preview.
- whatsapp-web.js: the header of an album no longer arrives as an empty `unknown` message, live, in the chat history or as a chat's last message; its photos and videos arrive as their own messages, as on Baileys (#2076).
- whatsapp-web.js: the chat history (REST, MCP and plugin reads) returns a message deleted for everyone under the id of its stored row when its delete notice names the chat, or in a group the author, in the other id form (phone number or lid) and the gateway knows the two to be one person (#2076).
- Dashboard: a message deleted for everyone is shown once when its history entry and its stored row name the chat or the author in different id forms, phone number and lid (#2076).
- `PATCH /sessions/{sessionId}/config` no longer writes the characters of a string or the items of an array back as keys when the stored config is JSON but not an object, as a restored backup can hold.

## [0.30.2] - 2026-11-15

### Added

- Report poll votes as `poll.vote` on Baileys, as whatsapp-web.js already does. A vote is read while the poll's creation message is still in the session's message store (`BAILEYS_MESSAGE_STORE_LIMIT`); earlier votes are not backfilled (#2063). Thanks @Shreyas1702003 for the report.

### Fixed

- whatsapp-web.js: an entry WhatsApp Web keeps in a chat that nobody sent (a group or security notice, or a kind the library does not list that carries neither text nor media) is no longer stored or announced as an `unknown` message, returned by the chat history, seeded as an empty status or reported as a chat's last message (#2076). Thanks @OneArmArmy for the report.
- whatsapp-web.js: the chat history returns a message deleted for everyone under the id the message had, where it returned the id of the delete notice, so it no longer shows beside its stored copy (#2076).
- whatsapp-web.js: `GET /sessions/{sessionId}/channels/{channelId}/messages` no longer returns a deleted channel update as an entry with an empty `body` (#2077). Thanks @OneArmArmy for the report.
- Dashboard: a message deleted for everyone is shown once in the chat window of a whatsapp-web.js session, where the stored row and WhatsApp Web's own placeholder for it were both drawn (#2076).
- Dashboard: an entry with nothing to show no longer draws an empty bubble: an `unknown` message with no text, media or quote in the chat window, or a channel update with neither text nor media in the Channels tab (#2076, #2077).
- Dashboard: a message known only from WhatsApp Web's history no longer shows read ticks, since the history carries no delivery status.
- `ctx.mappings.get` and `ctx.mappings.getByProvider` report the handover a plugin instance holds for a chat across its `@lid` and phone rows (`human`, else `closed`, else `bot`), so a plugin reading one row no longer misses a takeover recorded under the other.
- Store the contact statuses WhatsApp delivers to some Baileys accounts as a top-level `<status>` stanza, which 0.30.1 acknowledged and dropped: `scripts/patch-baileys-status-ack.js` now decodes a stanza shaped as the status message it replaces, so it reaches the status list and the `status.received` webhook. A status that fails to decrypt is dropped, not retried (#2064). Thanks @damar-glh for the report.
- A Baileys message or status that decrypts only in part and is left with no content is no longer stored or announced as an empty `unknown` message, so a redelivery that carries the content is not skipped as a duplicate.
- A status the account posted is no longer listed among contact statuses on Baileys when WhatsApp names its poster by the account's lid.
- Cap `poll.vote` at 32 `selectedOptions` of 1024 characters each and `pollName` at 1024 characters on both engines, as an inbound poll already is.
- Read a contact's encrypted edit or reaction on Baileys when its key names one party by lid and the other by phone number without the alternate id, using the pairing the session already holds.

## [0.30.1] - 2026-11-14

### Added

- Log when an unlink clears the stored messages and chat states of a Baileys session, where only a failed clear was logged, and document that a reply, forward or reaction to a message from before the unlink answers `404` from then on (#2061). Thanks @rivenash for the report.

### Changed

- The amd64 image's Chrome for Testing 157.0.8103.50 to 157.0.8103.78, the current Stable; the arm64 image keeps the chromium package Debian ships.

### Fixed

- Acknowledge the top-level `<status>` stanza that WhatsApp now sends some Baileys accounts in place of a status message, so the server stops closing the stream about 50 minutes later with `Stream Errored (ack)`: a new install-time patch, `scripts/patch-baileys-status-ack.js`, acknowledges and drops it, and a status delivered this way still does not reach the status store (#2064). Thanks @damar-glh for the report.

## [0.30.0] - 2026-11-10

### Added

- Say how far a Baileys connection had got when it closed: the `baileys_connection_dropped` log line carries `stage` and `aliveMs`, and `lastError` of a reconnect-looping session ends with a sentence naming the stage.
- Warn once per connection when WhatsApp asks for a passkey to finish a Baileys link (`action=baileys_passkey_required`); the link stalled with no word of why (#560).
- Report a passkey request on a Baileys link as a `passkey_required` restriction: it reaches `GET /api/sessions/{sessionId}`, the `session.restriction` webhook and the dashboard with no status change, and is lifted when a link reaches `ready`.
- List the `passkey_required` restriction kind in the JavaScript, Python, Go and Java SDK types.
- Accept `inlineMedia` on the MCP `MessageList` tool, so an agent can list messages without the base64 of their media, as `inlineMedia=false` does on `GET /api/sessions/{sessionId}/messages`; unset keeps the media inline.
- Accept an `idempotencyKey` on the eleven MCP send tools, as `Idempotency-Key` works on the REST send routes: a retry with the same key and arguments returns the first result instead of sending again.
- Accept the REST message-list filters `after`, `direction`, `type`, `since`, `until`, `orderBy` and `messageId` on the MCP `MessageList` tool, and `type` on `MessageSearch`.

### Changed

- Log the restart WhatsApp asks for right after it accepts a Baileys link (close `515`) as `baileys_link_restart`, where it was logged as a dropped connection.
- The MCP `SessionGetPresence` tool answers `observedAt` as an ISO date-time, as `GET /api/sessions/{sessionId}/presence/{chatId}` does, where it answered unix milliseconds.
- Refuse an MCP tool argument the tool does not name, an unknown key inside `customLinkPreview` included, with `Unrecognized key: "x"`, where it was dropped and the call ran without it; the published input schemas now say `additionalProperties: false`.
- Carry the `code` of an HTTP error, such as `IDEMPOTENCY_KEY_IN_PROGRESS`, in an MCP tool error, which returned only its name and message.
- Show a session restriction on the dashboard card of a session that is waiting for a scan or a pairing code, where the pairing placeholder showed none.
- The amd64 image's Chrome for Testing 157.0.8103.38 to 157.0.8103.50, picking up the browser security fixes released since; the arm64 image keeps the chromium package Debian ships.
- Refuse an MCP tool call whose arguments hold more than 10,000 array items and object keys before validating them, where a map of tens of thousands of entries with one wrong value was answered with an issue per entry, megabytes of text.
- Refuse a `from` filter of more than 255 characters on the MCP `MessageList` and `MessageSearch` tools, as `chatId` already is.

### Fixed

- Stop an abandoned or cut-off Baileys inbound media download from crashing the gateway with `TypeError: terminated`, by tying the response body to its decrypting stream in a new install-time patch (#2034). Thanks @voidm4p.
- Cut the text of an MCP tool error and its log line at 4096 characters, so a long id a caller sent (a group id, a webhook id, a phone number) no longer comes back whole.
- Accept `linkPreview` on the MCP `MessageSendTemplate` tool, as send-template does over REST, and say in both text tools that Baileys attaches a preview only for `true`.
- Answer 404 for an MCP `GroupFindAll` call on an unknown session, as `GET /api/sessions/{sessionId}/groups` does, where it answered 400 `Session is not started`.
- Return an MCP tool result of up to 32 KiB as text, where anything over 4 KiB was offloaded to a base64 resource that Claude Code saves to a local file and shows the model only as a path.

### Documentation

- Add a troubleshooting entry for a Baileys link that is accepted and never becomes `ready`: what a first login does, and how to tell which step fails.
- State in `CONTRIBUTING.md` and `docs/08-development-guidelines.md` that the dashboard unit tests need Node.js 22.22.2+ on 22, 24.15+ on 24 or 26+ (jsdom), above the Node.js 22.19 floor of the gateway.
- Document in `docs/24-mcp-integration.md` how an MCP result over the inline limit and a long tool error are shaped and that tool calls are not forwarded between nodes.
- Say in the README and `.env.example` that `MCP_READONLY` mounts only the read tools unless set to `false`.
- Name the fields of a `GroupFindAll` entry in the MCP tool description.
- Correct `docs/24-mcp-integration.md`: with MCP disabled only the MCP module and SDK are skipped, the tool registry is still built.
- Correct the MCP result limit (32 KiB) and the argument rule in `docs/06-api-specification.md`, and list the changes to MCP answers in the upgrade hazards of `docs/14-migration-guide.md`.

### Dependencies

- Update `undici` to 8.12.4, which fixes six advisories in its cache and redirect interceptors and in `fetch` integrity checks; the gateway uses none of those features.
- Update `@aws-sdk/client-s3` to 3.1163.0, `bullmq` to 6.7.1, `@bull-board/api`, `@bull-board/express` and `@bull-board/nestjs` to 9.11.0 and `@nestjs/swagger` to 11.4.8 in the gateway.
- Update `@tanstack/react-query` to 5.107.1, `i18next` to 26.7.2, `i18next-browser-languagedetector` to 8.3.0, `lucide-react` to 1.70.0, `react-i18next` to 17.1.13 and `yet-another-react-lightbox` to 3.33.0 in the dashboard bundle.
- Update `jsdom` to 31.0.0 in the dashboard tests; the restart progress test compares the bar width numerically, since jsdom now rounds style numbers to six digits.
- Update `eslint` to 10.14.0 and `globals` to 17.14.0 in the gateway and the dashboard, `vite` to 8.3.6 and `@vitejs/plugin-react` to 6.2.1 in the dashboard and `vitest` to 5.1.0 in the JavaScript SDK; these are build, lint and test tooling only.

### Upgrade notes (behavior changes)

- An MCP tool call that carries an argument the tool does not declare, an unknown key inside `customLinkPreview` included, is refused with `Unrecognized key: "x"`, and the published input schemas say `additionalProperties: false`; before, the argument was dropped and the call ran without it, so a misspelled `quotedMessageId` sent the message unquoted.
- MCP arguments that were dropped before now take effect: `idempotencyKey` on the eleven send tools (a key reused for a different send answers `IDEMPOTENCY_KEY_REUSED`, and a retry after a failure that may have sent answers `IDEMPOTENCY_OUTCOME_UNKNOWN`), `linkPreview` on `MessageSendTemplate`, the filters `after`, `direction`, `type`, `since`, `until`, `orderBy` and `messageId` on `MessageList`, and `type` on `MessageSearch`. Send a fresh key for each intended send and drop a filter the caller did not mean to apply.
- An MCP call whose arguments hold more than 10,000 array items and object keys, or a `from` filter of more than 255 characters on `MessageList` or `MessageSearch`, is refused; before, neither had a limit.
- The MCP `SessionGetPresence` tool answers `observedAt` as an ISO date-time, as `GET /api/sessions/{sessionId}/presence/{chatId}` does, where it answered unix milliseconds.
- The MCP `GroupFindAll` tool answers `NotFoundException` for an unknown session, as `GET /api/sessions/{sessionId}/groups` does, where it answered `BadRequestException` (`Session is not started`); a session that exists and is not started still answers that.
- An MCP tool result of up to 32 KiB arrives as one `text` block, where anything over 4 KiB was an embedded base64 `resource`; a larger result is still offloaded. A tool error carries the `code` of an HTTP error, and its text is cut at 4096 characters.
- A new restriction kind, `passkey_required`, reaches `GET /api/sessions/{sessionId}`, the `session.restriction` webhook and socket event, the dashboard, the `openwa_sessions_restricted` gauge and an audit row when WhatsApp asks a Baileys link for a passkey, where nothing was reported. The status does not change and a link that reaches `ready` lifts it; a stop, start or logout does not, so delete the session or restart the gateway to drop it. A client with a closed list of kinds must accept the new value.
- The close WhatsApp asks for right after it accepts a Baileys link (code `515`) is logged as `baileys_link_restart`, not `baileys_connection_dropped`; that line gains `stage` and `aliveMs`, the `reconnect_loop` warning gains `stage` and `statusCode`, and the `lastError` of a reconnect-looping session ends with a sentence on where the last connection closed. A filter or alert on `action=baileys_connection_dropped` no longer matches the restart, and a consumer should match the start of `lastError`.

## [0.29.1] - 2026-11-07

### Added

- Mark a forwarded message with `isForwarded: true` and, when positive, `forwardingScore` on `message.received` and `message.sent` on both engines, and on the whatsapp-web.js chat history (#2029). Thanks @visualpathpaulpraksh.

### Fixed

- Pin the next settled WhatsApp Web build from the registry read that named a logged-out page, so a second registry read that fails no longer leaves the session unpinned (#1997). Thanks @Mr4sR.
- Stop a Baileys session start from blocking the whole process for seconds to tens of seconds on default SQLite when the account has many stored chats it only ever sent to: the chat-name lookup scanned every stored incoming message instead of seeking by chat.

## [0.29.0] - 2026-11-06

### Changed

- The amd64 image's Chrome for Testing 156.0.8078.80 to 157.0.8103.38, picking up the browser security fixes released since; the arm64 image keeps the chromium package Debian ships.

### Fixed

- A whatsapp-web.js session whose proxy asks for a username and password failed every start after the first with `net::ERR_INVALID_AUTH_CREDENTIALS`, because WhatsApp Web's service worker, registered in the saved profile, took the page's requests out of reach of the proxy login; the page now ignores the service worker for such a session (#819). Thanks @gudge25 and @lHumanizado for the report.
- Refuse a WhatsApp Web build whose registry page is the logged-out landing page and pin the next older settled build instead (up to three are tried, warning `web_version_html_rejected`); every whatsapp-web.js session start used to fail with `Cannot read properties of null (reading 'Socket')` until the process restarted (#1997). Thanks @ScalingMBA for the report.

### Upgrade notes (behavior changes)

- The amd64 image moves from Chrome for Testing 156 to 157, so an amd64 rollback to 0.28.0 or earlier crosses a browser major and deletes the stored whatsapp-web.js logins unless `sessions/` is restored from a backup taken before the first start on the new image (see `docs/11-operational-runbooks.md`); Baileys sessions are unaffected.

## [0.28.0] - 2026-11-06

### Added

- Add `GET /api/sessions/{sessionId}/messages/{chatId}/{messageId}/receipts`, which lists who received, read and played a message the account sent on whatsapp-web.js (Baileys answers `501`), and `messages.receipts` in all five SDKs (#1748). Thanks @Purushotham-Prajapati-24, and @berodcdev for the request.
- Plugin ingress routes can set `dedupBodyMismatchAsNew` to treat a repeated delivery id with a different body as a new delivery; a mismatch is logged and counted in `openwa_ingress_dedup_body_mismatches_total` either way.

### Changed

- Log the page visibility, the H.264/AAC playback answer and the browser version when a whatsapp-web.js video send or video status post times out in WhatsApp Web's 20 second video load, and document how to read that timeout (#1902). Thanks @benjaminb10 for the report.
- The Docker image no longer ships the TypeScript compiler and ts-node, about 24 MiB less per architecture; nothing loads them at run time.
- Refuse `POST /api/sessions` with `400` for a `config` over 16384 bytes as JSON; the limit applies at creation, and a stored session above it still loads and takes `PATCH /api/sessions/{sessionId}/config`.
- Answer `404`, not `400`, for an id of letters, digits and hyphens (up to 128 characters) that is not a UUID and that no session has, including a session name, and say the routes take the id.
- `SESSION_PROXY_TIMEOUT_MS` covers only the first 4 MiB of a session owner's answer, so a larger one is no longer cut by it, and an owner failure once the relay of such an answer has begun cuts the connection instead of answering `502`.
- Answer 400, before the session's engine is looked up, for an id that names no group on the group read, settings, subject, description, leave, invite code, participants and membership request routes and their MCP tools (such an id reached the engine and was reported as its refusal, 403 or 404), and give the engine the id as `<id>@g.us`.
- List a Baileys session's stored chats right after a restart, groups included, with their newest stored message as preview and time and the contact's pushname (#1978). Thanks @farresyh.
- Record a session's `lastActive` at most once every 30 seconds instead of on every message, so it can lag the latest message by up to that long.
- A `PUT /api/plugins/{id}/config` write to a built-in plugin merges nested objects into the stored config instead of replacing them, and a `null` clears a key at any depth.
- Add a partial index on `status_updates.mediaPath`, created by a migration when the gateway starts, for the status orphan sweep's lookups.

### Fixed

- Install Trivy for the release and scheduled image scans from its GitHub release against a pinned SHA-256, since the action's own installer needs a host that no longer resolves.
- Stop storing, listing and announcing (`status.received`) a whatsapp-web.js story that arrives already deleted, live or in the backfill made on connect.
- Ignore a Baileys edit, delete, reaction or RSVP that carries a lid and the sender's own number when it names a message of another chat or author.
- Share one lid table lookup between the events of a chat when the gateway expands it for chat-restricted delivery (Redis fan-out on, or a chat-restricted socket connected to the node), and reuse a lookup that found a mapping for 5 seconds.
- Print no part of an `API_MASTER_KEY` in the startup banner: the first boot names the key file, and later boots show no fingerprint of a key seeded from it by this release or still configured.
- Hold Create and Save in the webhook form for a URL with whitespace, `<`, `>` or an underscore in the host name, which the gateway refuses, and show the standard URL hint.
- Drop the 00 exit code from international numbers of any length in the Message Tester, Number Checker and bulk recipients.
- Stop the new-chat privacy-id lookup when the API key is removed or replaced, the selected session changes or the panel is closed.
- Keep a search result that waits for the session list from overriding a session, chat or newer result chosen meanwhile, or from raising a notice after the page is left.
- End a search result's privacy-id phone lookups when the page is left or another session, chat or result is chosen.
- Report a Message Tester send that the gateway accepted with an empty message id as sent instead of failed.
- Show a stored plugin choice that the field no longer lists as the selected option, and a null choice as a blank one, so the form saves what it shows.
- Use the theme text and card colors for chart legends and tooltips so they stay readable in the light and dark themes.
- Keep the Infrastructure Save Configuration button clear of the notification stack.
- whatsapp-web.js: a reloaded page whose event listeners fail to attach is no longer counted as recovered, so the watchdog restarts the session instead of leaving it READY without inbound messages.
- whatsapp-web.js: an `auth timeout` or browser network error behind a SOCKS proxy URL with credentials now says in `lastError` that Chromium cannot send them.
- Metrics scrapes that arrive together share one render, so the cached event-loop delay no longer reads zero after an overlap.
- Treat the phone and lid forms of a chat as one contact in send pacing when the gateway holds a reported phone pairing for the lid, so replies and group adds for a contact known by its lid are no longer charged as new conversations.
- Keep the payload of a media send the pending reaper failed while it was in flight when the own-send echo already holds its message id.
- Answer `503`, not `500`, when a transient database failure interrupts a read a start, stop or delete makes before it acts (the cap check, the ownership check, a delete's row read, the read after a refused claim); nothing was started, stopped or deleted.
- Answer `503`, not `500`, when a transient database failure interrupts the owner lookup a node with `NODE_URL` makes before routing a session request; nothing was done.
- Report `delivered` and then `read` through `message.ack` for a Baileys group message once every member has received or read it, instead of leaving it at `sent`; a status post still stays at `sent`.
- List a key seeded from `API_MASTER_KEY` as `(master key)` instead of its first 12 characters; keys seeded by earlier releases keep their stored prefix until replaced.
- Key Baileys chat writes and read receipts to the newest stored message of the account the session is linked to, so a session relinked to another number no longer names the previous account's messages.
- Warn when a session delete removes only a symlinked auth directory and leaves the WhatsApp login at its target, instead of logging it as purged.
- Report the chat id of a whatsapp-web.js `message.reaction` as a string if WhatsApp Web sends it as an object.
- Clear the stored body, media and metadata of a message deleted on whatsapp-web.js by its bare key id, which stayed in place before.
- Fold a whatsapp-web.js mention given as a padded, upper-case, `@s.whatsapp.net`, `:device` or hosted id to the neutral id before it reaches WhatsApp Web, in text, media, sticker, reply and edit sends, as Baileys already does.
- Cap the chat media and status orphan sweeps at 100,000 tracked files per pass, so a session delete or a retention run over a large archive no longer grows memory with the number of files left behind.
- Remove a status, with its media file, from `GET /status`, `GET /status/:id` and the status media route when its poster deletes it, instead of serving it until it expires.
- List a built-in Redis, MinIO or PostgreSQL under `removal.errors` instead of `removal.stopped` when a restart could not ask Docker for its container.
- Keep a working directory `.env` out of the e2e and unit boots, which read the environment their harness sets; a `.env` that cannot be read still stops the boot, and the error names the file.
- Stop the boot, naming the file, when `data/.env.generated` exists but cannot be read (a directory where a bind mount found no file, or a file the app user cannot open), instead of starting on the defaults without the database and storage settings saved there.
- Stop the migration CLI, naming the file, when `.env` or `data/.env.generated` exists but cannot be read, instead of migrating without that file's settings.
- Keep a Baileys receipt from another chat from advancing or announcing an own message whose row is still being written.
- Preview each Baileys chat from its own history message when two chats' messages share an id.
- Store a Baileys history-sync admin delete of the account's group message as the account's deleted message, and clear a member's own group message deleted in another history chunk.
- Make the forwarded-message spec wait for the ack to be stored instead of a fixed pause, so it no longer fails intermittently on the PostgreSQL lane.
- Stop announcing `message.ack` for the acks of whatsapp-web.js system notices, which are no longer delivered as messages.
- Stop delivering whatsapp-web.js system notices (a changed security code, the encryption notice, business and broadcast notices) as `unknown` messages on `message.received` and `message.sent`, so they are no longer stored, passed to the message hooks or answered by automation rules (#1864). Thanks @dwimnofan.
- Compile a chat-restricted key's allowlist once per request instead of once per chat id.
- Return keyboard focus to the chat list row, or the search field, when the open chat, channel or status is closed.
- Keep focus in the Number Checker phone field during and after a single check.
- Keep dialogs that open over the phone navigation drawer usable and release the page scroll lock when they close.
- Return keyboard focus to Save Configuration after the restart prompt is put off or a save is refused.
- JavaScript SDK: `client.request()`, `requestBytes()` and `buildUrl()` send the entries of a `URLSearchParams` or `Map` query instead of sending the request without them.
- Allow typing time in queued plugin webhook dispatch while keeping inline and hook limits at five seconds.
- Synchronize plugin registry replacements before acknowledging required writes.
- Reject plugin storage keys longer than 184 UTF-8 bytes before writing files.
- Delay plugin missing-code warnings until all package directories have been scanned.
- Use .env PUPPETEER_HEADLESS and PUPPETEER_ARGS instead of defaults for omitted keys in existing partial puppeteer config on the next start after upgrade, without another save.
- Remove group and other access from existing plugin directories without granting owner permissions.
- Take any restored session id (letters, digits and hyphens, up to 128 characters) on the `/api/sessions/{sessionId}` routes, which answered `400` for a non-UUID id and left a restored session impossible to stop, log out or delete; a restore refuses an archive whose session id is longer.
- Relay a session owner's answer over 4 MiB as it arrives, so concurrent media downloads through another node no longer hold a full copy each in memory.
- Stop `GET status/{id}` from returning the statuses of the phone before the first `@` for an id with a second `@` or for a group or channel id.
- Refuse a group, channel, privacy or two-@ id, and a value with no digits, with 400 in the number check (REST and MCP), and query WhatsApp with the digits of the number only.
- Read the thumbnail, duration and waveform of a Baileys video or audio send, or a video or voice status, only after the recipient, quote and status recipients checks pass, so a refused send no longer spawns the ffmpeg and parser child processes.
- Make the dashboard restart-modal focus spec wait for the dialog to take focus and for the page to restore it instead of reading both at once, so it no longer fails intermittently.
- Refuse a Baileys retry receipt from another chat for a message received under a lid with its sender's number.
- Webhook writes refuse more than 27 events, and webhook and automation rule writes refuse id filter values over 128 characters.
- Stored webhook rows and backups past these limits are kept as they are; an edit that resends them is refused until they fit.
- Integration redrive reads one payload at a time, and an exhausted webhook replay budget keeps the event data on the failure row.
- Stop announcing and storing `ready` for a link the session's account binding refuses; the session goes straight to `failed`.
- Record a WhatsApp unlink that arrives after a stop, delete or shutdown retired the engine, or whose session read fails during shutdown, so another number can link the session.
- Stop a start right after a logout, or a reconnect after a WhatsApp unlink, from keeping the old number and refusing the account that scans next.
- Keep the account a reconnect attempt linked bound when that attempt then fails, so the retry refuses a different number.
- A request body with an array of more than 10,000 items, an object of more than 1,000 keys or more than 250,000 items and keys in all is refused with 400 before validation instead of holding the process for seconds to minutes; the data restore and routes that read the body without a DTO are exempt.
- An upload the in-flight body budget drops mid-stream is logged with its reason and counted as 408 or 503 in `http_requests_total`.
- Pretty log output escapes control characters, so a value holding a newline cannot start a forged log record.
- `GET /api/health/ready` shares its database probes between concurrent requests and reuses the verdict for one second, so a flood no longer queues probes ahead of application queries on PostgreSQL.
- A request whose client left while the gateway was working on it is counted as 499 in `http_requests_total` instead of the status set before the handler ran.
- Queue whatsapp-web.js label writes per chat whichever id names it, so adding two labels to one chat by its phone id and by its lid at the same time no longer removes one of them.
- Ignore a SIGHUP that arrives while a stop is already running, so a terminal closing during the teardown no longer cuts it short.
- Drain on SIGHUP like on SIGTERM and SIGINT, with the readiness 503, the request gate and the force-exit budget, also when the terminal that sent it has closed.
- Raise a WebAssembly out-of-bounds access as a catchable error instead of spinning the process.
- End the process on a crash in native code instead of leaving the gateway spinning at full CPU and answering nothing, so a restart policy brings it back.
- Leave SIGQUIT and SIGABRT to their default action, so they can take a core dump of a gateway whose event loop is blocked.
- Leave SIGUSR2 to Node, so `--report-on-signal` and `--heapsnapshot-signal=SIGUSR2` write their file and no longer stop the gateway; name a writable directory such as `/app/data` with `--report-directory` or `--diagnostic-dir`.
- Hold the pacing admission of a bulk item or product send for the usual window when the engine answers not-ready, unreachable or not found after the send may already have gone out, instead of handing it back at once.
- Keep the forwarded type and caption of a forward of a message the gateway has no stored copy of, instead of the `[Forwarded]` placeholder.
- Ignore a Baileys group delete of another member's message, or of the account's, from a member the group roster shows is not an admin.
- Keep the chat preview of a Baileys group message when a member known by a paired lid edits or deletes the message of a member known by a lid with no pairing.

### Documentation

- The community integrations page lists `openwa-n8n-workflows`, an import-ready n8n workflow that answers `message.received` webhooks with a local AI model. Thanks @Abhishekrajpurohit.
- The API reference says that whatsapp-web.js system notices are not messages.
- The Helm notes and the security guide say the admin key is read from the key file when `API_MASTER_KEY` is set.
- Explain that schema defaults remain stored across plugin updates.
- Explain how hooks and webhook handlers can start reply sends without awaiting them, with error handling.
- Describe plain-text storage and masked reads for retained integration instance secrets.
- Scope the ten second Baileys stored-chat read bound to PostgreSQL; on SQLite the read holds the event loop until it ends.
- The API reference says how to count the viewers of a Baileys status post from `message.receipt`, and that a status post reports no `delivered` or `read` ack.
- Explain redirect and blocked-destination delivery errors in the n8n troubleshooting guide.
- API reference and troubleshooting guide: a SOCKS proxy cannot log in on whatsapp-web.js; use a proxy that admits the gateway by IP or an HTTP or HTTPS proxy with credentials.
- `GET /api/infra/status`: `engine.webVersion` is the build the gateway resolves for sessions to pin, not the build every session ran.
- `GET /api/infra/status`: `engine.headless` and `engine.browserArgs` are the environment values; a stored whatsapp-web.js plugin config overrides them for sessions.
- The in-flight body budget reservation ends once the body has been read, and the status label of `http_requests_total` lists what a dropped or abandoned request counts as.
- `.env.example` says pooled clients must expire idle connections before `KEEPALIVE_TIMEOUT_MS`.
- The scaling guide says that a node booting while a peer's lease has just lapsed resets that peer's session, and that only one node is supported.
- The operational runbooks list what each signal does to the gateway, the output directory Node's diagnostic flags need in the image, and the exit status a native crash leaves.
- Describe VIEWER avatar and metadata lookups alongside OPERATOR number and LID checks.
- Link SDK users to per-route role requirements and describe optional error fields.
- Use stable dependency file and symbol references in engine capability evidence.
- Explain resolved LID send addressing and limits of per-recipient receipt lists.
- State the glibc 2.34 requirement and startup remedies for Linux glibc source installs on x64/arm64.
- Describe PHP empty-response behavior for coalescing, nullable and required-body methods.
- The FAQ says that a media send by `url` holds its download in memory until the send finishes, and that nothing limits how many run at once.
- The database design lists every step that still runs at boot on a SQLite database with `DATABASE_SYNCHRONIZE=true`.
- The development guidelines list `SearchModule` among the global modules, and a check keeps the list equal to the source.
- The API reference says where the app version is visible without a key.
- The security design and architecture diagrams no longer show an encryption layer the gateway does not have.

### Dependencies

- Update `@aws-sdk/client-s3` to 3.1160.0 and `bullmq` to 6.5.1 in the gateway.
- Update `@tanstack/react-query` to 5.105.0, `i18next` to 26.5.11, `i18next-browser-languagedetector` to 8.2.3, `lucide-react` to 1.65.0, `react-i18next` to 17.1.9 and `react-router-dom` to 7.18.5 in the dashboard bundle.
- Update `typescript-eslint` to 8.72.1, `guzzlehttp/guzzle` to 8.3.1 in the PHP SDK lockfile and `maven-surefire-plugin` to 3.6.1 in the Java SDK; these touch development and test setups only.
- Update the transitive `@smithy/core` to 3.38.1, which npm no longer marks deprecated for a bug in custom logger data redaction; the gateway passes no custom logger to the AWS SDK.

### Upgrade notes (behavior changes)

- A Baileys group message now produces `message.ack` events (`delivered`, then `read`) and advances its stored status, which stayed at `sent` before; a webhook or socket client that expected no ack for a group message will receive them. The ack payload carries no `isGroup`, so a webhook filter on `isGroup` cannot tell them from direct ones; filter on `kind` or `chatId` instead.
- The Docker image no longer contains `typescript` or `ts-node`. A plugin that required either from the gateway's `node_modules` without bundling it must now ship its own copy.
- After a restart, Baileys `GET /api/sessions/{sessionId}/chats` also returns the chats with stored messages, and groups carry their newest message's time instead of `0`, so the list is longer and its pages change; a chat deleted on the phone before 0.27.0 or before an unlink is listed again while its messages are stored.
- SIGQUIT, SIGABRT and a bare SIGUSR2 now end the process at once with no teardown; a process manager that restarts with SIGUSR2, such as nodemon's default, should send SIGTERM.
- SIGHUP now drains and exits 0 (1 on a failed or overrun teardown) instead of dying by SIGHUP, so Docker's on-failure restart policy no longer restarts after `docker kill -s HUP`.
- `POST /api/sessions` answers `400` for a `config` over 16384 bytes as JSON; a stored session above it still loads and takes `PATCH /api/sessions/{sessionId}/config`.
- An id of letters, digits and hyphens (up to 128 characters) that is not a UUID answers `404` on the `/api/sessions/{sessionId}` routes when no session has it, where it answered `400`; a session restored under such an id can now be stopped, logged out and deleted. A data import refuses an archive that holds a session id longer than 128 characters, which it imported before.
- A session start, stop or delete whose read before acting meets a transient database failure (a lost or refused connection, a lock, a connection limit), and a session request on a node with `NODE_URL` whose owner lookup does, answer `503` where they answered `500`; nothing was done, so the request can be repeated.
- `SESSION_PROXY_TIMEOUT_MS` covers only the first 4 MiB of a session owner's answer; a larger one, such as a media download through a node that does not own the session, is relayed as it arrives, and an owner that fails after that cuts the connection where it answered `502`.
- The group read, settings, subject, description, leave, invite code, participants and membership request routes and their MCP tools answer `400`, before the engine is asked, for an id that names no group, where the engine's refusal came back as `403` or `404`.
- The number check (REST and MCP) answers `400` for a group, channel, privacy or two-@ id and for a value with no digits, and `GET /api/sessions/{sessionId}/status/{id}` no longer returns the statuses of the phone before the first `@` for an id with a second `@` or for a group or channel id.
- A request body with an array of more than 10,000 items, an object of more than 1,000 keys, or more than 250,000 items and keys in all answers `400` before validation; the data import and routes that read the body without a DTO are exempt.
- `http_requests_total` counts a request whose client left while the gateway worked on it under `499`, and a request body the in-flight body budget drops under `408` or `503`, where it counted the first under the status set before the handler ran (usually 200 or 201) and the second as a 200 (a 500 on a multipart route): a dashboard that sums 2xx loses those requests and a 5xx alert sees the `503` drops. `GET /api/health/ready` can answer with a verdict up to one second old.
- Webhook writes answer `400` for more than 27 events, and webhook and automation rule writes for an id filter value over 128 characters; stored rows past these limits are kept, and an edit that resends them is refused until they fit.
- The first boot with `API_MASTER_KEY` set no longer prints it: the banner names the key file, and later boots show no fingerprint of it. A key seeded from it is listed as `(master key)` instead of its first 12 characters; keys seeded by earlier releases keep their stored prefix until they are replaced.
- whatsapp-web.js system notices (a changed security code, the encryption notice, business and broadcast notices) are no longer delivered as `unknown` messages on `message.received` and `message.sent`, so they are no longer stored, passed to the message hooks or answered by automation rules, and their acks are no longer announced; rows stored earlier stay.
- A WhatsApp unlink that arrives after a stop, delete or shutdown retired the engine, or whose session read fails during shutdown, is now recorded: it writes its audit row and sends `session.disconnected`. A link the session's account binding refuses goes straight to `failed` without a `session.status` `ready`.
- A bulk item or product send that the engine refuses as not ready, unreachable or not found after the message may already have gone out keeps its pacing admission for 10 seconds, which can refuse one follow-up send near a cap that would have been admitted before.
- On Baileys, a group delete of another member's message, or of the account's, from a member the group roster shows is not an admin is ignored: the stored copy, the chat preview and `message.revoked` are left alone. The roster comes from the cached group metadata (`BAILEYS_GROUP_METADATA_CACHE_TTL_MS`, 5 minutes by default, dropped on promote and demote events), so a delete from an admin whose promotion it has not seen is ignored until it refreshes. An edit, delete, reaction or RSVP that carries a lid and the sender's own number is ignored when it names a message of another chat or author, and so is such a retry receipt.
- `PUT /api/plugins/{id}/config` on a built-in plugin merges nested objects into the stored config instead of replacing them, and a `null` clears a key at any depth. A stored partial `puppeteer` override takes `PUPPETEER_HEADLESS` and `PUPPETEER_ARGS` from the environment for the keys it omits, from the first start after the upgrade. Plugin storage keys longer than 184 UTF-8 bytes are rejected, and existing plugin directories lose group and other access.
- The boot stops, naming the file, when `data/.env.generated` exists but cannot be read (a directory where a bind mount found no file, or a file the app user cannot open), where it started on the defaults without the settings saved there; `npm run migration:run` and `migration:run:prod` stop when `.env` or `data/.env.generated` cannot be read.
- A session's `lastActive` is written at most once every 30 seconds instead of on every message, so it can lag the latest message by up to that long.
- A status its poster deletes is removed from `GET /status`, `GET /status/:id` and the status media route (which answers `404`) when the delete reaches the session, instead of being served until it expires.

## [0.27.1] - 2026-11-02

### Added

- Add `GET /api/sessions/{sessionId}/contacts/{number}/lid`, which looks up the `@lid` WhatsApp holds for a phone number without sending a message and needs an OPERATOR key, and `contacts.lid` in all five SDKs (#1969). Thanks @farresyh for the report.
- Python SDK: `client.request()` takes an `idempotency_key`.

### Fixed

- Answer `GET /api/sessions/{sessionId}/contacts/{contactId}/phone` for a phone id from the id itself on whatsapp-web.js, which no longer asks WhatsApp whether the number exists and so no longer works as a number check for keys below OPERATOR.
- Answer `503`, not `500`, to `GET /api/sessions/{sessionId}/contacts/check/{number}` when WhatsApp rate-limits, refuses or drops the query on Baileys, or the whatsapp-web.js page does not answer in time.
- Read a whatsapp-web.js group whose refresh fails one of WhatsApp Web's own invariants from the metadata the page already holds, so `GET /api/sessions/{sessionId}/groups/{groupId}` and `/labels/{labelId}/chats` no longer answer 404 for it, and the chat lookups behind its group setting, chat action, chat label and message routes use that metadata too (#1962).
- Reload the active API key index after seeding the first admin key, so a failed first read no longer leaves body admission without it until the next refresh. Thanks @Purushotham-Prajapati-24.
- Stop sending `message.edited` on the webhook and socket for an edit that reaches a message already deleted, for everyone or, through `POST /api/sessions/{sessionId}/messages/delete`, for this account only, which handed consumers new text for a message that was already gone. Thanks @rupeshreddynagolu.
- Keep the `@lid` and `@s.whatsapp.net` previews of one Baileys chat in step when a history-sync revoke, or a live edit or revoke, names the chat under the other id.
- Keep a Baileys chat preview cleared when an edit reaches a message already deleted for everyone, so `GET /api/sessions/{sessionId}/chats` and the dashboard sidebar no longer show the deleted text.
- Refuse a Baileys send or status post with `409`, rather than sending on a replacement socket, when its connection changes during the media fetch, quote or recipient lookup, preview upload or product lookup; a send cut off by reconnect backoff now answers `409`, where it answered `503`.
- Answer `503` (not sent) instead of `500` for a Baileys product send whose catalog lookup is cut off by a closed connection, and hand back its pacing admission.
- Stop an old engine's disconnect report, sent while a reconnect tears it down, from using up a second reconnect attempt.
- Record and announce a WhatsApp unlink whose session row could not be read when the session is stopped, logged out or deleted, or the gateway shuts down, instead of dropping it.
- Stop a disconnect read retry that is still re-reading from overwriting a session that has become READY and tearing down its recovered engine.
- Make a session delete wait for a logout that is still waiting on the session's initial status, instead of purging its data while the logout runs.
- Reject chat and group ids with more than one `@` or an empty local part, in the API and in the API Keys form.
- Pass the canonical `groupId` to the engine on the `/groups/{groupId}/picture` routes, which forwarded an upper-case, padded or device-suffixed id as sent.
- Answer `404` to a malformed `channelId`, a bare `@newsletter` or an id with more than one `@`, on the channel delete, mute, unsubscribe, admin demote and owner transfer routes; demote and transfer passed any value to the engine, the others accepted such an id.
- Answer `400` to a boolean `limit` in `POST /api/webhooks/delivery-failures/redrive` instead of redriving one delivery.
- Retract the secrets of retired or rolled-back wildcard plugin instances from the plugin base config and `registry.json` when an infrastructure backup is imported, on the node that runs the import.
- Keep a valid key's `GET /api/health` check from freeing the limiter slot of a newer failed attempt.
- Log an unreadable API key store on `GET /api/health`, at most once a minute, instead of recording it as an `API_KEY_AUTH_FAILED` credential failure.
- Stop throttled dashboard media downloads from retrying after the API key changes or is cleared.
- Keep the dashboard chat composer's in-flight send state per conversation, so a slow send in one chat no longer disables Send in another.
- Restore keyboard focus to the Export data, Import data or Download backup first control after a backup finishes, without scrolling the page.
- Refuse `.` and `..` path segments, percent-encoded ones too, in raw Python and PHP SDK `request` paths, as the JavaScript, Go and Java SDKs do.
- Keep the first segment of a raw Python SDK `request` path that starts with `//`, which httpx read as a host name and dropped.
- Type `GroupInfo.owner` as a non-null JID in the JavaScript SDK, and `ChatHistoryMessage.mentionedIds` and `MessageContact.labels` as `list[str]` in the Python SDK.
- Answer `503` instead of `500` when the Baileys connection drops under a group or channel request (a create excepted), a catalog, label, contact, profile, block, chat or call request.
- Answer `404` instead of `500` when WhatsApp refuses a Baileys group read with a 4xx code other than the ones already mapped.
- Answer `503` instead of `500`, with nothing sent and a keyed send's `Idempotency-Key` freed, when the identity check behind a Baileys reply, forward, button click, reaction, edit, delete, star, pin or unpin is rate-limited or loses its connection; the chat writes and read receipts that run the same check answer `503` too.
- Free a keyed Baileys sticker send's `Idempotency-Key` when sharp cannot load, and keep that failure out of the send breaker.
- Refuse with `403` a Baileys edit of a message that has no text or caption, as whatsapp-web.js does, instead of answering `200` and rewriting the stored body.
- Send a Baileys contact card with its display name.
- Clear a Baileys message and its chat preview when a contact's delete for everyone reaches history sync in a later chunk than the message.
- Stop recording a Baileys history-sync group delete, for a message the session does not hold, as a deleted message sent by the account.
- Answer `409` to a Baileys pairing-code request when the session stops or reconnects while the code is being requested, instead of returning a code nothing can link or a `500`.
- Answer `GET /api/sessions/{sessionId}/presence/{chatId}` for a chat id written with `@s.whatsapp.net`, a `:device` suffix or in upper case, and on Baileys for a contact whose presence WhatsApp reports from its `@lid` once that pairing has been reported, all of which answered `null`.
- Keep a whatsapp-web.js session `READY` when a WhatsApp Web reload cuts a page call short, which marked it disconnected and forced a full reconnect; a read cut short this way answers the retryable reload `409`, where it answered `503`.
- Apply whatsapp-web.js chat label adds and removes addressed by a contact's `<phone>@c.us` id to its chat when WhatsApp Web keys that chat by `@lid`, which answered `200` and changed nothing.
- Free the `Idempotency-Key` of a whatsapp-web.js send refused before anything was sent (an unknown chat or quoted message; a reply, location or contact card to a channel, status or broadcast list; a poll or sticker to a status or broadcast list; media to a channel; a custom link preview), which a retry answered with `409` outcome unknown.
- Answer `503` (not sent) instead of `500` when the chat read before a whatsapp-web.js reply or forward outruns the page's protocol timeout.
- Answer `400` (not sent) to a whatsapp-web.js sticker whose type is neither an image nor a video, instead of a `500` the send breaker counted.
- Resolve a whatsapp-web.js send to `<phone>@s.whatsapp.net`, an upper-case `@C.US` or a `:device` id like its `<phone>@c.us` form, so a contact WhatsApp addresses by `@lid` is reached instead of refused with `500`.
- Answer `503` instead of `500` when the whatsapp-web.js blocklist read outruns the page's protocol timeout.
- Answer `403`, where it answered `200` or `500`, to whatsapp-web.js participant remove, promote and demote, to the membership requests read, and to approving or rejecting every pending request, for an account that is not an admin of the group, as the routes document.
- Pin the browser locale on whatsapp-web.js Chromium args stored through the plugin config API, as on the built-in defaults.
- Retry a whatsapp-web.js pairing code request that lands on a freshly reloaded QR page instead of answering `500`.
- Kill the Chromium a whatsapp-web.js stop or delete left launching once the init deadline force-destroys the engine, instead of leaving it running on the session's profile.
- Detect whatsapp-web.js onboarding dialogs drawn with `position: fixed`, which the onboarding probes never saw.
- Keep `contact.id` in whatsapp-web.js contact details (`WEBHOOK_CONTACT_DETAILS=true`) on a WhatsApp Web build that renamed its id field.
- Refuse with `400` a start sent while a whatsapp-web.js reconnect waits for the same profile removal, which launched a second engine and left the reconnect's running where stop, force-kill, delete and shutdown could not reach it.
- Keep a whatsapp-web.js session's push name when it becomes ready while its account info cannot be read, instead of blanking it.
- Store the forwarded message's type, text and media on the row `POST /api/sessions/{sessionId}/messages/forward` writes, instead of a `[Forwarded]` placeholder that the message list, the dashboard and search kept showing; a new forward is no longer typed `forward` in `?type=forward` and in the `byType` statistics.
- Read unfinished bulk batches one at a time when failing them at startup, on a session takeover, delete or data import, so a restart after a crash mid-run no longer loads every batch's media payloads at once, nor a live peer's.
- Answer `400` to `POST /api/sessions/{sessionId}/messages/send-template` when the template renders to an empty text (header, body and footer included), as `send-text` does, instead of storing and sending an empty message.
- Hand back a bulk item's or product card's send-pacing admission when the engine marks its failure as raised before anything was sent, whatever the status, and stop counting any send failure marked that way toward the send breaker.
- Delete expired finished bulk batches 500 at a time under `MESSAGE_RETENTION_DAYS`, so a large backlog no longer holds SQLite's single writer in one statement.
- Keep a session `initializing`, with the timeout as `lastError`, while a reconnect whose relaunch hit the engine init deadline waits for its next attempt, instead of reporting `disconnected` with no `lastError`.
- Keep another node's lapsed claim when `POST /api/sessions/{sessionId}/logout` or `/force-kill` cannot read the session, so the takeover sweep can still adopt it.
- Answer `503` instead of `500` when `POST /api/sessions/{sessionId}/start` cannot claim the session because of a database error.
- Accept a form-encoded `muteUntil` on `POST /api/sessions/{sessionId}/chats/mute`; clearing a mute still needs a JSON `null`.
- Refuse `POST /api/infra/restart` with `409` (`RESTART_DATABASE_NOT_STARTED`) when the built-in PostgreSQL it was asked to start does not start, instead of restarting into a boot loop; nothing is stopped, a configuration saved since the server started is put back when it can be written, and the refusal is recorded in the audit log.
- Answer `409` (`RESTART_ALREADY_RUNNING`) to a restart requested while another is running or once the server is restarting, where two could race for the same containers and roll a saved configuration back under the restart that won.
- Refuse a `POST /api/infra/import-data` archive whose session `config`, webhook `headers`, plugin instance `config`, conversation mapping `metadata` or message batch JSON does not parse, which restored rows that failed every later read, `GET /api/sessions` included.
- Enforce a plugin's session activation when its manifest declares `sessionScoped` as `0` or `""`, which the API already showed as session-scoped, so a plugin limited to some sessions, as an integration instance provisioned for one session is, no longer runs for the others.
- Keep the Plugins page working when an installed manifest declares its description, author, provides tags or localized text as something other than text; those values are dropped.
- Keep a long plugin `ctx.storage` key writable after many writes, instead of failing with `ENAMETOOLONG` once the gateway has written often enough.
- Report a sandboxed plugin healthy on `GET /api/plugins/{id}/health` only when its health check returns `healthy: true`.
- Take a sandboxed plugin's search-provider declaration once per worker, so a repeated one cannot retake the active provider.
- Keep a later webhook failure's event data on the delivery's earlier terminal failure row while payload retention is on, so the event can still be redriven.
- Keep an S3 media download open for a slow client when the store took more than 3 seconds to send its headers; such downloads were cut after about 30 seconds instead of the 10 minutes a stalled reader is allowed.
- Rank and highlight `match=contains` hits on the first 4,096 UTF-16 units of each message, so a search over long received messages no longer blocks every session for seconds; a hit whose terms appear only past that point scores 0 and gets a snippet without `<mark>`.
- Count API requests answered before routing (the shutdown `503`, the in-flight body budget's `503`/`413`/`415`, an encoded-NUL `400`, malformed or too deeply nested bodies) in `http_requests_total` and `http_request_duration_seconds` under the `(unmatched)` route, together with CORS preflights.
- Log a failing Redis check of the rate limiter once per outage, and once more when Redis answers again, instead of three warnings for every request while it lasts.
- Stop warning at every boot that `WEBHOOK_SHUTDOWN_DRAIN_MS` is shorter than `WEBHOOK_TIMEOUT` when both are at their defaults; a changed value that leaves them crossed still warns.
- Return at most `limit` hits from a plugin search provider that answers with more.
- Count the files of an S3 store for `GET /api/infra/storage/files/count` without holding every bucket key in memory.
- Mark the `ids` query of `GET /api/sessions/{sessionId}/contacts/profile-pictures` optional in the OpenAPI contract; the route already answers `{ "pictures": {} }` without it.
- Put the text of a dashboard chat message the gateway refuses back in that chat's message field.
- Hold a dashboard chat message past 4096 characters, or a caption past 1024, and say so under the field.
- Close the dashboard status form when its session is deleted and the next one opens, which posted the status through the other account.
- Stop the dashboard asking a newly selected session about the previous session's open chat, open channel and chat list.
- Keep the dashboard status viewer where its reader scrolled when a message for another chat arrives or the search changes.
- Show a message sent from the dashboard at the gateway's time when its live echo arrives before the send's answer.
- Share one dashboard session list read among the status pushes of a moment, so a burst of reconnecting sessions no longer trips the route's rate limit on the Sessions page, and retry a refused read after the wait its `Retry-After` names.
- Open no QR dialog after starting a stopped dashboard session that is still linked.
- Give the dashboard's API key Revoke action its own word in Arabic, Hebrew and Telugu, where it read the same as Cancel.
- Disable the dashboard's Restart Now while a backup export or import is running.
- Drop the Error option from the dashboard Logs severity filter, since the audit log records failures as warnings.
- Send a Message Tester recipient written as a chat id, such as a lid, as written instead of reading its digits as a phone number.
- Drop a leading `00` exit code from Message Tester and bulk recipient numbers, as the Number Checker does.
- Hold the Message Tester's Send until the recipient or forward target holds a digit or a chat id, and stop requiring the phone field for a forward from a named chat.
- Check template name, body, header and footer lengths in the dashboard and name the field, instead of a bare `Bad Request`.
- Check a webhook URL's scheme and length in the dashboard and say what is wrong, including a stored URL saved before the scheme was required.
- Report a failed sessions read on the Number Checker instead of claiming no session is connected, and show the gateway's reason when the webhook list is refused for a key whose role allows webhooks.
- Preview a template placeholder named like `constructor` or `toString` as written, as a send leaves it.
- Keep the dialog showing a new API key open until its Close button is pressed, so Escape or a stray click cannot lose the key.
- Leave a `QUEUE_ENABLED` pinned by the environment out of a dashboard Infrastructure save, which wrote the pin into the saved config and could drop a stored bundled Redis.
- Keep the plugin instance create and regenerate dialogs open until the one-time secret arrives.
- Refuse a dashboard sign-in on a `200` answer that does not say the key is valid, such as a misrouted proxy page.
- Refresh the dashboard overview's sessions and session statistics every 30 seconds while it stays open and they can be read.
- Keep keyboard focus out of the page behind the dashboard's open phone drawer, and return it to the language button when the language menu closes from inside it.
- Go SDK: retry a POST answered `503` under `WithRetry` only when it carries an `Idempotency-Key` or the `503` carries `Retry-After`, since a Baileys send or status post that WhatsApp timed out may already have been delivered; an unkeyed POST now gets its first `503` back.
- Java SDK: refuse a `SendLocationRequest` built without a latitude or longitude, which sent a pin at 0,0; `build()` now throws.
- Java and Go SDKs: stop sending `sessionId` on the cross-session webhook list, which ignores it.
- PHP SDK: send the `groups->create` participant list and the `sendBulk` messages list as JSON arrays when their keys have gaps, which the gateway refused with `400`.
- JavaScript SDK: encode the route segment of `OpenWAClient.sendMedia`, and reject an id holding a lone surrogate instead of throwing synchronously.
- SDKs: refuse an id with a `.` or `..` part between slashes, which a reverse proxy that decodes `%2F` sent to another route.
- Say, when `restore.sh` refuses a `psql` too old for the dump's `\restrict`, that a load into the built-in `openwa-postgres` container runs that container's `psql`, and that running the restore in the image gets past the check.
- Warn in the Helm chart's install notes that an API key revoked or narrowed on one replica stays valid on the others.
- Document in the Helm chart's `values.yaml` that `serviceMonitor.bearerTokenSecret.key` must be `METRICS_TOKEN` when it names the chart's own Secret or `existingSecret`.
- Apply the whatsapp-web.js message-id backport through `git apply` on a source install whose `patch` is BusyBox's applet, which refused its options and failed `npm install`.
- Say to reinstall `@whiskeysockets/baileys`, instead of to re-evaluate upstream, when an interrupted install left the Baileys pairing backport half applied.

### Documentation

- The API reference says how the socket `data` of an event differs from its webhook payload, including `qrCode` on `session.qr`, and uses session ids rather than names in its examples.
- The API reference says the LID lookup needs an OPERATOR key and lists `quotedMessageId` and `ptt` in the shared media table.
- The migration guide lists the 0.27.0 `DATABASE_SYNCHRONIZE` boot refusal and the `restore.sh` and scoped-backup client floors as upgrade hazards.
- The SDK design doc names the Baileys `409` of a logout with no linked device.
- The security design states the `chatId` format check and lists the `phone_second_lid_reported` audit row.
- `.env.example` and the plugin search guide say a search plugin is chosen by enabling it, since `SEARCH_PROVIDER` takes no plugin id.
- The troubleshooting FAQ lists the `501`, `502` and `504` answers and the common causes of a `503`.
- The phone-number pairing guide gives the Baileys pairing code window.
- The API reference and the global search guide say that the built-in `match=word` `score` is lower for a better hit on SQLite (FTS5 bm25) and higher on PostgreSQL (`ts_rank`), and that on PostgreSQL the early stop of `match=contains` at its 1,000 newest matches needs version 13.
- The SDK READMEs say a client timeout does not stop the gateway, what the base error class does not cover, and that webhook receivers should dedupe on `idempotencyKey`.

### Security

- Make the preview of a Baileys video send or video status through the gateway's bounded ffmpeg run, instead of letting Baileys run ffmpeg on the caller's bytes with no protocol or format whitelist, deadline or limit, which let a crafted video make ffmpeg connect to an address of the caller's choosing outside the SSRF guard; the video goes out without a preview when ffmpeg is missing or takes over 10 seconds.
- Deliver an ingress request that carries its content in the query string of an empty body with `verified: false` on `hmac-sha256` and `standard-webhooks` routes, including a delivery recorded as verified by an earlier release that is retried or redriven, since no signature covers the query and one captured signature on an empty body vouched for any query.
- Answer `400` to a `send-bulk` entry that is itself an array, which the chat fence and the 100-entry cap did not see.
- Stop printing the first characters of an `API_MASTER_KEY` in the startup banner on every boot after the first.

## [0.27.0] - 2026-10-31

### Added

- Add a session switcher to the dashboard Chats page that lists every session with its state, picture, push name and number, and lets only a ready one be selected. Thanks @rjsebening.
- Add a contact info panel to the dashboard chat room with the contact's picture, name, number and copyable chat id. Thanks @rjsebening.
- Add Today, Yesterday and date separators to the dashboard chat thread. Thanks @rjsebening.
- Add `match=contains` to `GET /api/search`, which needs `SEARCH_CONTAINS_ENABLED=true`: case- and accent-insensitive substring search on a trigram index (FTS5 on SQLite, `pg_trgm` and `unaccent` on PostgreSQL) that ranks the 1,000 most recently stored matches, so `total` is at most 1,000 in this mode; `match=word` stays the default and the SDKs accept `match` (#1899). Thanks @luisffm.
- Add the `MessageSearch` MCP tool, which runs the global message search for agents, with `match=contains` by default only when `SEARCH_CONTAINS_ENABLED=true` (#1899). Thanks @luisffm.
- Add `PUT /api/sessions/{sessionId}/groups/{groupId}/member-label` to set this account's member label in a group on Baileys; whatsapp-web.js answers `501`, and `setMemberLabel` in all five SDKs (#1918). Thanks @xwork1 for the report.
- Add `thumbnailUrl` and `thumbnailBase64` to `customLinkPreview` on Baileys for an image that renders the large preview card, at most 5 MiB, also in the typed SDKs (#1917). Thanks @lrissatto.
- Add a warning log and a `phone_second_lid_reported` audit row, filed under the reporting session, when a session reports a privacy id the gateway did not hold, or held only outside its mapping cache, for a phone number the lid table already maps to another reported id.
- Add a hint to the dashboard API Keys form that an `@lid` chat entry also admits the phone number mapped to it.

### Changed

- Redesign the dashboard Chats page in a WhatsApp Web style, full height without the page header, with its own light and dark palette, a patterned wallpaper behind the thread, coloured avatars, tailed bubbles and a single-pill composer; every existing chat feature stays (#1887). Thanks @rjsebening.
- Show the dashboard Chats page's message search behind a toggle in the chat list header, still hidden for read-only keys. Thanks @rjsebening.
- Show the raw chat id of a dashboard chat in its contact info panel instead of the room header. Thanks @rjsebening.
- Show a dashboard chat message's time and delivery ticks inside its last line of text, with the delivery status still named for screen readers. Thanks @rjsebening.
- Show dashboard chat list times as the clock today, Yesterday, the weekday within the last week and a short date before that. Thanks @rjsebening.
- Move the dashboard sidebar's collapse button from the sidebar edge into its header, beside the logo or under it when collapsed, with a panel icon mirrored for right-to-left languages. Thanks @rjsebening.
- Offer Clear chat and Delete chat in the dashboard on Baileys sessions too, now that the phone applies both (#1891).
- Show each audit row's message under its action on the dashboard Logs page.

### Fixed

- List a whatsapp-web.js group from the metadata the page already holds when WhatsApp Web fails one of its own invariants while refreshing it, so one such group no longer turns `GET /api/sessions/{sessionId}/groups` and `/chats` into a permanent 500 (#1950). Thanks @Bhavikg27.
- Index a Baileys clear, delete, archive or unread by the same chat jid as its message key, so the phone applies it (#1891). Thanks @rjsebening.
- Key Baileys chat writes and read receipts to the gateway's newest stored message when the session holds none in memory (#1891). Thanks @rjsebening.
- Send a Baileys archive or mark unread without a range for a chat the session knows but holds no message for, where it answered `success: false` (#1891). Thanks @rjsebening.
- Group dashboard phone numbers in threes and fours, so `+49 157 333 4 4455` now reads `+49 157 3334 4455`; 10-digit numbers keep their shape (#1940).
- Make the deleted-message and omitted-media labels in outgoing dashboard chat bubbles readable in dark mode.
- Match the dashboard New chat search against contact numbers only when the query reads as a phone number, so a name with a digit no longer lists every contact whose number holds that digit.
- Read the dashboard Chats page's session list again when the page is shown, so a session deleted elsewhere no longer stays open.
- Draw group sender names in dashboard chat threads in colours that clear 4.5:1 on the incoming bubble in light and dark themes.
- Draw links inside a quoted dashboard chat message in the chat link colours, which clear 4.5:1 on the quote in light and dark themes.
- Draw the selection check in the dashboard New group list dark on its green fill, where white measured under 3:1.
- Name the buttons that remove a staged file and close a reply above the dashboard chat composer for screen readers.
- Announce the unread badges on dashboard chat list rows to screen readers, including the dot of a chat marked as unread.
- Mark dashboard chat messages as tappable on touch screens, so iOS reveals their reply, react and delete actions on a tap as hover does with a mouse.
- Fit the dashboard chat room's menu to the room's height, scrolling its entries, so a short window no longer cuts off the last ones.
- Keep a member's name and number at the start edge of the dashboard group dialog in right-to-left languages, where a Latin name and every number sat at the left.
- Name an unnamed dashboard chat by its formatted number on its list row, in its menu, dialogs and toasts and on the reply banner, instead of the bare digits of its id.
- Close the connection of a refused `/events` handshake, or of a subscribe refused because its key is no longer valid, which stayed open with no namespace.
- Name the refused API key in the audit row of a WebSocket refusal, and answer a key store that cannot be read with `INTERNAL_ERROR` instead of a refused key.
- Show the caption of a Baileys photo, video or document, the text of a disappearing or view-once message, and the button label of a native-flow reply, in the chat list preview instead of a blank line, and the native-flow label and envelope text in `quotedMessage.body` of a message quoting it.
- Keep a Baileys chat list preview from taking an edit or delete sent by someone other than the message's author; in a group a delete from any member still counts, as an admin may delete.
- Report `message.ack` only for messages the account sent, so reading a received message on the phone no longer marks it read (both engines).
- Answer `409` "nothing to unlink" for a logout of a Baileys session with no linked device, instead of a `502` that asked to retry.
- Show a QR on the next start of a Baileys session whose pairing code was never entered.
- End the wait for a Baileys pairing code nobody enters after 5 minutes and show a new QR.
- Bound the Baileys group invite-code read and revoke at 30 s like the other group calls.
- Answer `503` (not sent) for a Baileys send or status post cut off by a closed connection, instead of an opaque `500`, handing back its pacing admission and a keyed send's `Idempotency-Key`.
- Free a keyed send's `Idempotency-Key` when it was refused before anything was sent: its media could not be fetched, its session was not ready or its WhatsApp Web page was reloading, or, on Baileys, its sticker or preview image could not be read, its recipient is not registered, its quoted or forwarded message is not stored or is stored under another chat, or its connection was replaced or stopped before the write, so the retry is sent instead of answering `409 IDEMPOTENCY_OUTCOME_UNKNOWN`.
- List a Baileys chat again, with its unread count, when a message arrives in the same second as its deletion.
- Keep a Baileys receipt from one chat off another chat's message with the same id.
- Answer the engine error instead of `400` "not on WhatsApp" for a whatsapp-web.js send whose recipient lookup did not answer, without counting it toward the send breaker.
- Recycle a whatsapp-web.js session whose page reloaded without re-injecting its helpers once it has gone 3 minutes that way, without recycling a slow reload that did re-inject.
- Skip the whatsapp-web.js message-id backport of a `--best-effort` install on a read-only tree it never wrote to, instead of failing it.
- Keep a session start or reconnect that lost its claim to another node from marking that node's session disconnected.
- Link the number that scans the reconnect QR after WhatsApp unlinks a session, also when a reconnect was already pending, instead of logging it out and failing the session.
- Say a session with reconnect disabled was marked failed when it drops.
- Return `reconnectBaseDelay` as an integer from session config, so the Go and Java SDKs decode a value stored with a fraction before validation.
- Run the graceful drain on one Ctrl+C or stop signal under npm or the Nest CLI, which delivered it twice and forced exit 130; a repeat 1 s or more later still forces the exit.
- Write the env loader's boot lines at the configured `LOG_LEVEL` and format, after `.env` is read.
- Name an unknown `LOG_FORMAT` at boot, with the format used instead.
- Log a failed chmod of the generated env or bootstrap key file through the structured logger, at the configured `LOG_LEVEL` and after the env loader's first-run line, instead of a raw console line.
- Boot through PgBouncer in session mode: the PostgreSQL statement timeout and a custom schema's search path are set after connect, as the time zone already was, instead of in the startup packet.
- Back up only the configured non-public `POSTGRES_SCHEMA` with its search extensions, and pgcrypto when it lives in that schema, so a database shared with other applications no longer fails the backup or comes back with their schemas on restore.
- Stream chat and status media downloads from the store instead of reading the whole file into memory.
- Drop the `archived` marker of media that retention deletes under `MESSAGE_INLINE_MEDIA=archive`.
- Stop holding every S3 key in memory during the chat-media orphan sweep.
- Remove conversion temp directories a killed process left behind, at start.
- Emit `message:persisted` again when an edit changes a stored message's text, so plugin search indexes see the edit.
- Store the account JID as `from` of a message sent through the API, as on phone-sent ones; `from` filters also match rows stored with the bare number.
- Stop listing a delivery failure of a deleted webhook as `replayable`.
- Hand a plugin config saved while the plugin was starting to the running plugin.
- Refuse a plugin config, activation, enable or disable change the plugin registry cannot store, instead of reporting it applied and losing it at the next restart.
- Empty a plugin's registry entry before its uninstall, so an entry the registry could not drop no longer hands its config, secrets and enable decision to a reinstall of the id after a restart.
- Refuse a plugin config, per-session config or activation change with `409` while an uninstall of that plugin is unloading it.
- Publish the `limit` and `offset` query parameters of the list routes as integers in `openapi.json`.
- Declare the `503` of `DELETE /api/sessions/{sessionId}` in the OpenAPI document.
- Say in the API reference, the OpenAPI schema and the JavaScript SDK that a contact's or group participant's `number` for a `<lid>@lid` id can hold the lid's digits or an empty string rather than a phone number.
- Java SDK: attach the Gson failure as the cause of the `OpenWAError` for a 2xx body it cannot read, now worded `Unexpected response body for <method> <path>` instead of `Non-JSON response`.
- Keep nested dependency and build trees and a legacy `uploads/` directory out of the Docker build context.
- Keep a Baileys chat deleted on the phone out of the chat list when a mute or pin sent through the API echoes back, until a new message re-creates it, and apply a disappearing-timer change made while it is deleted (#1949).
- Keep a Baileys chat's disappearing timer from being set back by a history record or message older than the change, and keep two chats of a recycled number from reading or overwriting each other's timer.
- Accept `PUT /api/sessions/{sessionId}/presence` on a newly linked Baileys session once its push name has synced, where it answered `409` until a restart.
- Store a newly linked Baileys account's push name on its session once WhatsApp syncs it, instead of leaving it empty until the next reconnect.
- End a Baileys media upload through a session proxy that stops answering, where a media send, status post or preview image waited for good.
- Answer `409` (reloading) instead of `500` for whatsapp-web.js operations on a reloaded page the liveness probe found without its helpers, without counting them toward the send breaker.
- Refuse a whatsapp-web.js mark read or unread, clear or delete chat, block or unblock, or channel mute with `409` when the session stops during its lookup, instead of sending it.
- Keep an engine init timeout from marking a session disconnected on a row another node took over meanwhile.
- Mark a session disconnected when its start or takeover adoption fails before an engine exists, instead of leaving the status a vanished node wrote.
- Audit a WhatsApp unlink, send `session.disconnected` for it and clear the session's phone binding also when its session row cannot be read while a reconnect is armed or running or a read retry is pending.
- Reconnect a session whose new engine drops while a retry of its replaced engine's failed session read is pending, instead of leaving it disconnected with no reconnect armed.
- Refuse a status or chat media download on S3 storage with `503` and `Retry-After: 1` at once when 50 are already open; the dashboard retries it for archived chat media, status media and the download button of an omitted attachment.
- Cut an S3 media download, file read or export entry whose store sends nothing for 30 s or whose reader takes nothing for 10 minutes, and an S3 listing page after 30 s, so a stalled store or a client that stopped reading no longer holds its download for good or stops the orphan sweeps until a restart.
- Report a bulk voice note as type `voice` to the `message:sending` and `message:failed` plugin hooks, as its stored row and a single voice send are.
- Refuse a group id with more than one `@` on the group picture and member-label routes with `400`.
- Dispatch every ingress delivery carried only in its query string (a GET callback, a bodiless POST) without a dedup header, where all but the first were acknowledged and dropped.
- Keep a built-in engine's `.env` settings in effect when the masked config `GET /api/plugins/{id}` returns is sent back to `PUT /api/plugins/{id}/config`.
- Let `null` for a built-in engine key in `PUT /api/plugins/{id}/config` remove the stored override, so the key takes its `.env` value again, where the null was stored and hid `.env` on every boot.
- List plugins when a plugin manifest declares a `configSchema` property as `null` or another non-object value, where `GET /api/plugins` answered `500` for every plugin.
- Stop writing a lost-binding warning to the audit log for each instance of a global ingress plugin at every boot and on every create, change or delete of one.
- Report a plugin package that fails boot validation as invalid, not as missing code with advice to reinstall it.
- Refuse to boot with a `DATABASE_SYNCHRONIZE` other than `true` or `false`, which read as `false`.
- Stop `restore.sh` before it writes anything when the `psql` on `PATH` cannot load the archive's PostgreSQL dump, and name the psql versions the load needs.
- Stop a PostgreSQL 12 migration that needs `pgcrypto`, when it lives in a schema off the connection's `search_path`, with a message that names the schema and the `ALTER EXTENSION` that moves it, instead of `function gen_random_uuid() does not exist`.
- PHP SDK: send the participant list of the group participant and membership-request methods as a JSON array when its keys have gaps (`array_unique`, `array_filter`), which the gateway refused with `400`.
- PHP SDK: raise a `TransferException` for a response body cut before its `Content-Length` on Guzzle 7's stream handler, which returned a cut media download as the whole file.
- Open the listed privacy-id chat when a saved contact is picked in the dashboard New chat panel, instead of an empty chat beside it.
- Keep a dashboard draft with the chat it was typed in, so it no longer follows into another chat or session and gets sent there.
- Open a dashboard search hit stored under another spelling of its chat id, at the message, and say when its chat could not be found in the list.
- Open an inline image or sticker in the dashboard media viewer, also from the keyboard.
- Redraw only the dashboard chat rows that change, so typing stays fast on accounts with many chats.
- Refuse a phone number longer than 15 digits in the dashboard Number Checker, bulk recipients, webhook filters, Message Tester and group member field, such as two numbers typed on one line, which was looked up or sent as one number.
- Fetch no dashboard preview for archived media that retention already deleted.
- Name the dashboard's icon-only copy and chip remove buttons, expose webhook and filter tag states and plugin dialog tabs to screen readers, and keep webhook filter suggestions usable from the keyboard.
- Show refused webhook test statuses and API key role names in the dashboard language.
- Translate the API key role names and the S3 access and secret key labels of the Hebrew dashboard, the viewer role and S3 key labels of the Indonesian one and the S3 key labels of the Italian one, which showed in English.
- List and preview legacy single-brace placeholders on the dashboard Templates page, as the gateway still fills them.
- Keep dashboard message search results open when focus returns within a moment.
- Show the gateway's reason when a dashboard unlink of a Baileys session with no linked device answers `409`.
- Show a warning, until it is closed, on the dashboard Plugins page when an uninstall could not drop the plugin's registry entry.
- Clear a dashboard pairing code once Baileys ends its unused five-minute wait and shows a new QR.
- Retry a dashboard live-feed subscribe the gateway could not check or rate-limited, read again what it missed once it joins, and show the connection banner when it keeps failing.
- Keep the dashboard media viewer on the image it opened when another image leaves the thread or a send it shows is confirmed, and closed once its own image is deleted.
- Keep the dashboard message field focused through a send made with Enter or a focused Send button, so the next message can be typed at once.
- Keep a dashboard dialog and its form open when Escape cancels the text an input method is composing.
- Keep the dashboard from acting on the Enter that commits an input method composition in the New Session name, pairing phone, Number Checker, New chat search and webhook contact fields.
- Let the keyboard reach the dashboard's plugin .zip chooser and the Import data backup chooser, which Tab skipped.
- Name the dashboard plugin update chip by the version it shows, so voice control and screen readers get it too.
- Address the reader as du in ten more German dashboard strings.
- Name the dashboard sidebar theme and language buttons by the text they show and then their action, the Logs and Sessions filters by what they filter as well as the value shown, and the status composer's Text and Image toggle by its pressed state.
- Say why a dashboard webhook filter number longer than 15 digits is not added.
- Close the dashboard webhook filter popover on Escape, and keep it open while the pointer moves onto it.

### Dependencies

- Update Chrome for Testing in the amd64 image from 156.0.8078.47 to 156.0.8078.80; the arm64 image keeps Debian's chromium package.

### Upgrade notes (behavior changes)

- A Baileys logout of a session with no linked device answers `409` instead of `502`.
- A Baileys send or status post cut off by a closed connection answers `503` where it answered `500`; a keyed send frees its `Idempotency-Key`, so a retry with the same key is accepted and sent, where the key stayed held.
- A keyed send refused before anything was sent frees its `Idempotency-Key`: its media could not be fetched, its session was not ready (`409`, both engines) or its WhatsApp Web page was reloading, or, on Baileys, its sticker or preview image could not be read, its recipient is not registered, its quoted or forwarded message is not stored or is stored under another chat, or its connection was replaced or stopped before the write; a retry with the same key is sent where it answered `409 IDEMPOTENCY_OUTCOME_UNKNOWN`.
- A whatsapp-web.js send whose recipient lookup does not answer answers `500` (`ENGINE_PAGE_ERROR`), or `409` when a page reload cut the lookup short, instead of `400`.
- A plugin change the plugin registry cannot store answers `success: false` (config, per-session config, enable, disable) or `500` (`PUT /plugins/{id}/sessions`, and an uninstall, which then leaves the plugin running) where it answered success.
- The `/events` gateway answers `INTERNAL_ERROR` when it cannot read the key store, where it answered `UNAUTHORIZED` and audited a failed key; a subscribe answered so joins nothing and keeps the socket, so send it again, and a handshake still disconnects.
- A backup of a non-public `POSTGRES_SCHEMA` holds only that schema and needs pg_dump 14 or newer; restore it with the load `restore.sh` prints. Archives made earlier restore as before.
- A message sent through the API stores `from` as `<phone>@c.us` instead of the bare number; rows stored earlier keep their value and `from` filters match both.
- Dashboard number fields refuse an entry of more than 15 digits, which they looked up or sent as one number; the bulk recipients list leaves such a line out.
- On Baileys, `GET /api/sessions/{sessionId}/qr` answers `400` from 60 s after a pairing-code request until the new QR, where it served the QR from before the request, which could no longer link.
- `message.ack` webhooks and socket events, and the plugin `message:ack` hook, no longer fire for a received message, and reading one on the phone no longer moves its stored status to `read`.
- An uninstall that fails part-way (`400`) leaves the plugin installed but disabled, with its config, session activation and enable decision cleared, where it kept them; it is audited as `plugin_uninstalled` with `partial: true`.
- `message:persisted` fires again, with the same `id`, when an edit changes a stored message's text; upsert by `id`.
- A second stop signal within 1 s of the first is ignored as the same stop; send it 1 s or more later to force exit 130.
- Chat and status media downloads are streamed: `Content-Length` is sent only when the store reports a size, and a store failure after the first byte aborts the connection instead of answering `500`.
- A Baileys chat deleted on the phone or through the API stays out of `GET /chats` until a new message re-creates it, also one re-created during the reconnect that synced the deletion; `chat_states` gains a `deletedAt` column.
- Rolling back to 0.26.0 with the database kept lists every Baileys chat deleted since the upgrade again; with the app stopped, run `npm run migration:revert:prod` once in the new image before the swap, or restore the pre-upgrade backup.
- `restore.sh` exits `1` before it writes anything when the archive's PostgreSQL dump opens with `\restrict` and the `psql` on `PATH` is older than 13.22, 14.19, 15.14, 16.10 or 17.6 (or any 12), which cannot load it.
- `DATABASE_SYNCHRONIZE=True`, `TRUE`, `1` or `yes` now refuses to boot, where it read as `false`; set `true` or `false`.
- On S3 storage, a status or chat media download answers `503` with `Retry-After: 1` while 50 others are still being read, where 0.26.0, which read each file whole before sending it, queued it; a download whose store sends nothing for 30 s, or whose client takes nothing for 10 minutes, is cut.
- On Baileys, a send addressed only to a phone number the gateway maps to more than one lid carries no disappearing timer, where it carried the timer of one of those chats.
- On the built-in engines (`whatsapp-web.js`, `baileys`), `null` for a top-level key in `PUT /api/plugins/{id}/config` removes the stored key, so it takes its `.env` value again, where the null was stored over `.env`; a running session keeps its launch options until it restarts. A registry that froze the engine settings by sending back the masked config is repaired by sending those keys as `null`.
- whatsapp-web.js operations on a reloaded page the probe found without its helpers, and chat, contact and channel writes whose session stops during their lookup, answer `409` where they answered `500`, `503` or succeeded.
- A whatsapp-web.js re-inject that fails after a page reload is logged as a `page_reinject_failed` warning naming the session and no longer counts in `openwa_unhandled_rejections_total`.
- An ingress delivery carried only in its query string with no dedup header gets a new delivery id, so one its provider retries across the upgrade is dispatched once more.
- The `message:sending` and `message:failed` plugin hooks report a bulk voice note as `voice`, where they said `audio`.

### Security

- Pin the bundled Compose `docker-socket-proxy` image by digest as well as tag.

## [0.26.0] - 2026-10-28

### Added

- Report poll votes as a `poll.vote` webhook and WebSocket event on whatsapp-web.js: the poll, chat, voter, the option texts now selected (`[]` when the vote is cleared), the poll question when WhatsApp Web still holds the poll, and the time of the change in seconds and in milliseconds (`timestampMs`, which orders a voter's changes within one second); the JavaScript, Python, Go and Java SDKs list the event name from SDK 0.7.0 ([#1922](https://github.com/rmyndharis/OpenWA/pull/1922)). Thanks @laviniarochaprec.
- Add Number Checker page in dashboard for single and bulk WhatsApp recipient pre-validation, in every dashboard language (#1865). Thanks @Purushotham-Prajapati-24.
- Add the opt-in `message.receipt` event for per-recipient group and status receipts on Baileys, sent to the webhooks and `/events` subscribers that name it (#1748); the JavaScript, Python, Go and Java SDKs list the event name from SDK 0.7.0. Receipts are bounded per webhook: a quarter of `WEBHOOK_DISPATCH_CONCURRENCY` deliveries run at once, shared by a session's receipt webhooks, three quarters of `WEBHOOK_DISPATCH_MAX_QUEUED` events wait for each, and further receipts are dropped and counted in `openwa_webhook_delivery_failures_total`. Thanks @KGMA74, and @berodcdev for the request.
- Record plugin install, update, uninstall, enable, disable, configuration and session activation changes in the audit log.
- Add `QUEUE_PREFIX` to set the Redis key prefix of the BullMQ queues, so deployments that share a Redis stop taking each other's webhook and ingress jobs; it covers the queues only, not the rate-limit store or the WebSocket fan-out, and a value that is not 1 to 64 letters, digits, dots, underscores or hyphens starting with a letter or digit fails the boot.
- Add All, Unread, 1:1, Groups and Unknown quick filters to the dashboard chat list. Thanks @rjsebening.
- Add a New chat panel to the dashboard Chats page that opens a chat with a saved contact or a number WhatsApp confirms, and on Baileys creates a group. Thanks @rjsebening.
- Add chat and contact menus to the dashboard Chats page: pin, mute, archive, mark unread, save, rename and block a contact, leave a group, and clear or delete a chat on whatsapp-web.js only until #1891 is fixed. Thanks @rjsebening.
- Add an Archived view to the dashboard chat list; archived chats no longer appear in the main list unless searched, and pinned chats lead it. Thanks @rjsebening.
- Add a group info dialog to the dashboard Chats page that edits a group and manages its participants. Thanks @rjsebening.

### Changed

- Upgrade Puppeteer to 25.16.0 with Zod 4, preserving whatsapp-web.js browser teardown.
- Update fast-uri to 3.1.9 and ip-address to 10.7.4.
- Update dashboard validation tooling to Zod 4.6.7.
- Support Guzzle 8 in the PHP SDK while retaining Guzzle 7 compatibility, from PHP SDK 0.7.0 (#1870).
- Reject empty PHP SDK `defaultHeaders` lists before sending requests, from PHP SDK 0.7.0; use `''` for an empty header value (#1870).
- Convert legacy message types in a one-time migration instead of on every boot, which read the whole messages table before the HTTP port opened.
- Open the HTTP port after at most 60 s of plugin restore; plugins still restoring finish in the background.
- Apply the hooks of a plugin still restoring only once it is up, and answer 409 to enabling, disabling, updating, uninstalling or reinstalling it until then.
- Track a plugin's storage use as a running total instead of rescanning every stored key on each write.
- Request only the profile pictures the dashboard chat list does not hold yet, and keep the current ones on screen while the rest load.
- Remove the unused `STORAGE_LIST_MAX_FILES` setting; a leftover value is ignored instead of validated at boot.
- Remove the `INFO` permission from the bundled Docker socket proxy; nothing used it, and `GET /info` through the proxy is now refused.
- Drop the `archiver` dependency; the storage export writes its tar.gz with `tar-stream` and `zlib`.
- Remove a stored plugin secret when a config write sends `null` for it, where `null` used to keep it; an empty string still keeps it.
- Send `null` for a cleared secret field in the plugin config form of the dashboard, which removes the stored secret.
- Reuse the participant list of a Baileys group for up to 5 minutes (`BAILEYS_GROUP_METADATA_CACHE_TTL_MS`, `0` queries for every send) instead of querying it for every group message.
- Close a `/events` WebSocket connection that sends a client frame over 8 KiB, where Socket.IO's default allowed 1 MB; the subscribe frames of the dashboard and the SDKs are under 1 KB.
- Cut an inbound poll to 32 options and 1024 characters per option and for the question, far above WhatsApp's own limits, so a malformed poll cannot bloat stored rows, webhooks or socket frames.
- Refuse a JSON boolean or object in a string field of a request body with 400; they used to be converted to text, so `{"text":{"a":1}}` sent the customer `[object Object]`. A JSON number is still converted.
- Refuse an array where a request body expects an object (bulk options, `customLinkPreview`, bulk item content and media, infrastructure config sections, status media sources) and an object where it expects a list with 400; they were stored as defaults or as an empty list.
- Refuse a request body nested more than 100 levels deep with 400; a body a few thousand levels deep used to answer 500 with a stack trace in the error log.
- Refuse a `muteUntil` above 9007199254740991 on `POST /api/sessions/{sessionId}/chats/mute` with 400; larger values are not exact integers, and from 2^63 they wrapped the Baileys int64.
- Mark the fields the gateway always sends as required in the JavaScript, Python and Go SDK response types and drop the `null` it never sends; `ParticipantsResult` no longer extends `SuccessResult` in the JavaScript and Python SDKs, and the key validation `role` is typed `admin`, `operator` or `viewer` in the JavaScript and Python SDKs, from SDK 0.7.0.
- Hold the dashboard automatic mark-as-read while the browser tab is hidden and send it when the tab is visible again.
- Acknowledge, when the dashboard opens a chat on Baileys, up to the 100 newest loaded incoming messages it has not acknowledged yet, where it acknowledged only the newest.
- Add `builtInSet` to the `database`, `redis` and `storage` sections of `GET /api/infra/config`, true when the saved configuration states the built-in mode; a host pinned by the environment now decides `builtIn`.
- List `message.receipt` among the webhook events of the Webhooks page and say in the description of `*` that it does not deliver `message.receipt`.
- List in `envPinned` of `GET /api/infra/status` any of the 31 settings a save of the Infrastructure page writes that the environment pins, where 0.25.0 listed eight, and report the storage `endpoint` there in S3 mode; the page names each pinned setting beside its field and its restart warning follows the pinned value.
- Add `running` to the `database`, `redis` and `storage` sections of `GET /api/infra/status`, true while a bundled container OpenWA created runs and this instance's built-in flag is set, whether or not the service uses it, and false for one Docker Compose created; it is absent while Docker is unreachable.
- Accept a `database` or `storage` section without `type` on `PUT /api/infra/config`, keeping the stored type.
- Serve every page after the first of `GET /api/sessions/{sessionId}/chats` and `GET /api/sessions/{sessionId}/contacts` from the list the engine returned within the last 5 s, so walking a large account costs one engine read instead of one per page.
- Name the Go SDK status font constants after the WhatsApp protocol (`StatusFontSystemText`, `StatusFontFBScript`, `StatusFontMorningBreezeRegular`, `StatusFontCalistogaRegular`, `StatusFontExo2ExtraBold`, `StatusFontCourierPrimeBold`), from Go SDK 0.7.0; the old names, which did not match the font each id selects, stay as deprecated aliases.
- Refuse to start with `REDIS_TLS=true` or a `REDIS_USERNAME` other than `default` beside the built-in Redis, which serves plain TCP and only its default user, where every Redis connection failed; the Infrastructure page refuses to save that combination.
- Log an error at start for `STORAGE_TYPE=s3` with an `S3_ENDPOINT` that is not an absolute `http://` or `https://` URL, where every S3 call failed and media went to local disk, and refuse a save from the Infrastructure page that changes it or newly selects S3 beside it.

### Fixed

- Update multer to 2.5.0 and undici to 8.12.3 to prevent request teardown and response decoding failures.
- Patch npm's bundled Undici to 6.29.1 in the production image and JavaScript SDK publishing toolchain.
- Keep deleted sessions free of late message, status and bulk writes, and of the `message:failed` event of a bulk item whose session was deleted before it was sent.
- Retain sending limits while hooks or preparation are pending, including across UTC midnight.
- Preserve whatsapp-web.js readiness when an earlier QR render completes.
- Cancel stale Message Tester actions after logout, key changes or leaving the page.
- Load every page of the chat list in the dashboard; an account with more than 1000 chats saw only the first 1000.
- Cut a long chat name in the dashboard on the side its own script ends, so a Latin name on an Arabic or Hebrew page no longer loses its first letters.
- Shorten the id of an unnamed group on the dashboard Top chats chart to its first and last digits, and fit the Number Checker phone placeholder in every language.
- Keep the dashboard charts left to right on right to left pages, where the Top chats labels were drawn across their bars.
- Bound Redis cache commands and discard expired operations during reconnect.
- Read the top chats of `GET /api/stats/messages` on SQLite through the `createdAt` index, where it scanned the whole messages table (3 s over 59,000 messages for a one-day window, with every request waiting), and skip the row lookup for group messages in the top chats of `GET /api/stats/sessions/{sessionId}`.
- Preserve literal request values in custom ingress acknowledgments.
- Honor inclusive millisecond lower bounds in built-in search.
- Stop the dashboard from asking Baileys for live chat history on every chat it opens; Baileys answers 501 to it, which logged a failed request each time.
- Preserve replacement plugin search providers during worker recovery.
- Answer 409 instead of a bare 500 when WhatsApp Web reloads its page under a running whatsapp-web.js read, and no longer report a group, contact, label or invite lookup cut short that way as not found (404); accepting an invite answers 503 because the join may have landed.
- Answer 409 naming the path and the cause on `GET /api/infra/storage/files/count` and `/export` when the local storage directory holds a symbolic link, a directory the app cannot read or one nested 20 levels deep, instead of silently leaving those files out of the count and the archive.
- Normalize CRLF line endings in SDK contract parsers so Windows checkouts do not produce false contract mismatches (#1885). Thanks @Purushotham-Prajapati-24.
- Exclude local repository metadata from Java SDK Maven Central bundles built with Maven 3.10 (#1879).
- Bound a silent Redis connection in the rate-limit store with a socket timeout, so only the first request waits out a timeout.
- Delete a session's messages, webhook outbox events and webhook delivery failures in batches, with a new index on outbox events by session, so removing a session with a large history does not hold the database in one statement.
- Answer 503 instead of 500 when WhatsApp answers a Baileys message send, reaction, edit, delete, pin or status post with a throttle (429) or timeout (408) code, and free the idempotency key of a throttled send.
- Match a built-in search chat or sender filter against every stored form of the id (`@c.us`, `@s.whatsapp.net`, lid), and a group message's author for the sender.
- Probe a whatsapp-web.js session that awaits operator action, so the watchdog tells a live page from a dead one.
- Answer 409 instead of 500 or 503 for a whatsapp-web.js send, status post, profile, group, label, mute or pin request that races a session teardown.
- Reload the dashboard chat list at most once at a time per session when live events arrive in a burst.
- Keep storage export entry names identical to the stored keys; a backslash, a doubled slash or a leading `name:` segment used to rewrite them.
- Leave S3 folder placeholders (keys ending in `/`) out of the storage export.
- Keep the chat media and status media orphan sweeps from overlapping when a pass outlasts its interval.
- Answer 400 for a media conversion `url` that is not an absolute http(s) address instead of the blocked-address message; the answer names `url` outside production or with `VALIDATION_ERROR_DETAIL=true`.
- Stop an automation rule edit from undoing an overlapping edit or bringing back a rule deleted meanwhile.
- Make one direct attempt per further stranded webhook outbox row once its receiver has failed in the same sweep, so an unreachable receiver does not hold the sweep for a full retry schedule per row.
- Keep a session start that worked when the database fails a read after the engine came up, which made the retry answer "already started".
- Answer a session delete normally when handing back its claim fails after the delete committed.
- Clear a logged-out session's phone before the status write, so a failed write cannot leave it in the boot auto-start query.
- Log a failed wipe of the stored messages and chat states when a Baileys session is unlinked.
- Answer the number check with the phone id (`<phone>@c.us`) on whatsapp-web.js for a contact migrated to LID addressing, as Baileys does.
- Read a list of lid allowlist entries from the database in one query instead of one per unseen entry first.
- Keep a plugin hook handler that outlives the hook timeout inside the re-entrancy guard, so its late sends no longer re-fire the event and dispatch the handler again.
- Complete a data import on PostgreSQL when clearing a large messages table outlasts the statement timeout.
- Create the built-in PostgreSQL container with the saved `DATABASE_PASSWORD`, so a custom password saved with the built-in database no longer fails the next boot; a data volume that already exists keeps the role password it was created with.
- Serialize a plugin upload with an uninstall or update of the same plugin id.
- Show hours for a session active within the last day on the Sessions page, as the Dashboard does.
- List a whatsapp-web.js contact held under both its LID and its phone once in the contacts and blocked lists, and give it the phone as `number` in the contacts list and by id, where the first copy carried the LID digits.
- Clear both entries when unblocking a whatsapp-web.js contact blocked under its phone number and its LID; it stayed in the blocked list after a successful unblock.
- Show a localized edited indicator in Chats for observed edits before or after storage, including after reload; deleted messages retain their placeholder (#1905). Thanks @yederlv.
- Store messages delivered already deleted as empty tombstones and clear earlier history and search content; suppress repeated content in hooks and events when a stored tombstone can be read.
- Answer 409 to a start of a session whose delete is still running; it started an engine that stayed registered for the deleted session.
- Preserve a pending session delete's lease fields when another stop arrives.
- Stop an older delete before its next removal transaction after ownership changes; a failed claim write answers 503 without removing data.
- Keep a session create, a session delete and a plugin instance delete on SQLite out of another request's open transaction, whose rollback could undo a write already answered as done and bring a deleted session back after a `204`; each waits up to 10 s for that transaction to end.
- Stop two session creates or plugin instance deletes at the same moment on SQLite from leaving every later data import refused with `409` until a restart.
- Save a webhook or automation rule without a transaction, so on SQLite one that fails because its session was just deleted no longer undoes the writes other requests made meanwhile.
- Preserve pending start retries when a session delete is refused before removal, while retaining independent operator stops.
- Prevent in-flight session starts and expired-owner renewals from undoing an accepted stop.
- Prevent overlapping session reconnects from leaking engines or retiring their replacements.
- Commit successful expired-owner batch cleanup with the ownership transition, so delayed cleanup cannot fail a later owner's new batches.
- Remove the auth directories a deleted session's name keyed before 0.23.5 on PostgreSQL too; a failed id lookup left the old WhatsApp login on the volume.
- List a Baileys contact blocked under both its LID and its phone once in the blocked list, as whatsapp-web.js does.
- Hold a queued ingress delivery and a reconciler replay for a plugin still restoring after startup without spending a retry attempt, instead of dead-lettering it; held deliveries wake together, which keeps their order apart from the limits docs/25 states.
- Answer 400 for a `GET /api/search` `dateFrom` or `dateTo` outside the safe integer range and publish that range in the schema; on PostgreSQL a value past about 9.2e21 answered 500.
- Answer an empty page instead of 500 for a list `offset` of 2^63 or more on the audit, session, webhook, delivery failure and message lists.
- Stop a Redis that stops answering or answers slowly from making the WebSocket publish client hold every event in memory: a connection silent for 10 s is dropped, events raised while it is down and during its reconnect backoff of up to 5 s are dropped for clients on other replicas instead of replayed late, and a slow Redis is held to about 12,000 unanswered events plus roughly 2 s of traffic.
- Ping the Redis subscriber connection of the multi-replica WebSocket fan-out every 15 s and replace it after 30 s without an answer, so a connection a proxy holds open after Redis stopped answering costs other replicas' events for about 45 s at most instead of until it closes.
- Count in `GET /api/infra/storage/files/count` only the keys the export carries, leaving out S3 folder placeholders and unsafe keys.
- Fall back to the 5000 ms default for a negative `SIMULATE_TYPING_MAX_MS`, which cut the typing pause to about 1 ms.
- Never fail a log call on metadata that holds a circular reference, a BigInt or a throwing getter, and redact secret-named keys at any depth instead of the first five levels, including on an object with its own `toJSON`.
- Bound the copy of log metadata: below the fifth level at most 1000 more objects and arrays are written and an array or object that does not fit what is left of that budget is written as `[Truncated]`; an array, Map or Set of more than 1,000,000 entries is `[Truncated]` at any level.
- Bound one copy of log metadata to 2,000,000 entries (object keys and array lengths, three to a Map's pair) and 2^26 characters (string values, key names and BigInt text, a digit counted sixteen times), a shared value counted at every use, and write what does not fit as `[Truncated]`; a few references to one large value expanded into a copy or a line of unbounded size.
- Write an Error in log metadata as its name, message and stack, a Date as its ISO text, a boxed string, number or boolean as its value, a Map or Set as an array of its entries and a Buffer or typed array as its type and length; they were written as `{}` or one field per byte or character.
- Redact credentials at any depth in the Baileys wire log (`BAILEYS_LOG_LEVEL`) and copy nested errors before they are written.
- Leave functions out of log lines; a function with its own `toJSON` used to be written.
- Write a plugin log call whose meta is a string, array, boxed string, typed array, Map, Date, Error or class instance as one `meta` field instead of one field per character or index.
- Measure the log metadata of a sandboxed plugin as the logger writes it, a credential value as `[REDACTED]` included, and replace one that exceeds 8192 values and characters by the size marker without building its text first, so it can no longer pass the cap and a large or heavily shared object no longer blocks the host.
- Relay a non-string log message of a sandboxed plugin as `[non-string log message]`.
- Stop `ctx.logger.error` called without an error from writing the trace `undefined`.
- Stop an in-process plugin's `ctx.logger` call from throwing on a message, error or meta it cannot read, such as a Symbol, a revoked Proxy or a throwing `toString`; the line is written with `[Unprintable]` or `[Unreadable]` in its place.
- Apply a delete for everyone, an edit or a reaction that reaches a whatsapp-web.js message on SQLite while its contact or media is still being fetched, instead of hooking, storing and announcing the message with its deleted or unedited content.
- Store a Baileys reaction to a message that is still downloading its media with the message on SQLite, as on PostgreSQL, and announce it and an edit of the same window once the gateway has the message.
- Keep Baileys chat pin, mute and archive state from reverting, or coming back for a deleted or unlinked chat, or reading as defaults for a lid-addressed contact, when a restore, a session start or a chat-list read overlaps a change; a change written under a contact's lid while its state is merged onto the phone number, or in the same millisecond as the phone entry, is no longer lost.
- Refuse a chat id that is not in the form `localpart@host` in the MCP tools `SessionSubscribePresence`, `SessionMarkChatRead`, `SessionMarkChatUnread` and `SessionSendChatState`, as their REST routes do.
- Send the method of a raw `client.Do` (Go) or `client.request` (JavaScript) call in upper case, so a lowercase verb no longer reaches the gateway as `patch` and answers 400, from SDK 0.7.0.
- Refuse every spelling of `/` (`//`, `/.`, `/..`, a link to `/`, `<link to />/..`) for `OPENWA_DATA_DIR`, the state directories, `MAIN_DATABASE_NAME`, `DATABASE_NAME` and `BOOTSTRAP_KEY_FILE` in `scripts/restore.sh`, and resolve `..` after a symlink as the kernel does; run as root, its safety snapshot could copy the filesystem into itself.
- Describe the 400 of `POST /api/sessions/{id}/messages/react` and `/delete` as `Session not active or invalid request` in the OpenAPI schema; a missing message answers 404.
- Keep the Infrastructure page from reverting a database, Redis, queue or storage switch that was saved and awaits a restart, and from deleting the stored credentials of the backend it switched away from, on the next save.
- Seed the Use Built-in toggles of the Infrastructure page from the saved configuration, add a pending-restart note per card and warn in the restart dialog for a switch between a bundled and an external service or to another S3 bucket or endpoint; settings typed beside a switch awaiting a restart were discarded on save.
- Stop a save of the Infrastructure page from writing an untouched database type, storage type or Redis switch that the environment pins over the stored choice.
- Treat a host that reaches a bundled container by its container name, another letter case or a trailing dot as that container in `GET /api/infra/status` and on the Infrastructure page, whose Use Built-in toggles, notes and switch warnings follow it.
- Preserve saved bundled database and S3 connection details beneath host pins, including PostgreSQL TLS when the built-in choice is omitted.
- Disable PostgreSQL TLS when an Infrastructure save selects the bundled database for the next boot.
- Keep saved PostgreSQL and S3 credentials with their selected service host; inactive SQLite and local-storage settings no longer seed a newly selected service.
- Clear supported legacy S3 credential aliases when switching to local storage.
- Start a built-in container at boot only for a datastore in use whose host the environment does not pin elsewhere; a restart from the Infrastructure page, whose dialog names each container it stops, stops the built-in Redis when Redis is switched off and neither the queue nor the cache uses it, and a container the dashboard created whose host the environment now pins to another server. A leftover flag started a container nothing used.
- Allow saving the Infrastructure page with the PostgreSQL pool size field emptied, which sent null and answered 400.
- Allow saving a plugin config whose secret field declares a pattern, which the stored mask failed.
- Stop the Webhooks and Templates pages from sending operator-only reads with a viewer key.
- Stop the Sessions and Plugins pages from showing "No sessions found" or "No plugins installed" under the error banner when the first list read failed.
- Keep the dashboard chat thread where the reader is: reopen a chat left at the bottom at its newest message, keep a saved position while images decode, scroll to new messages the account sent elsewhere, and key the saved position by session and chat.
- Keep a dashboard chat reader on their message when several images above it decode at once, when images decode above it while older messages load, and when they open another chat and come back while those messages load or after they arrived.
- Scroll a message sent while its chat or an older page is still loading into view, keep a reader at the bottom of the chat when an image decodes as their sent message is confirmed, and open a chat at its own saved position when an image of the previous chat was still decoding.
- Keep keyboard focus on the Copy button after a copy where the Clipboard API is missing (plain HTTP), on the API keys, webhooks, templates, plugins and Infrastructure pages.
- Fix the dashboard layout on phones, short and half-screen windows: the Dashboard sessions table, Sessions cards, login screen, API key names, install dialog header, webhook filter rows and popover, Infrastructure, Plugins and Templates columns, page headers, Infrastructure card titles and the Chats search scope in longer languages, the Plugins rail and its config dialog's tab strip, the Templates session select, the closed navigation drawer's edge, the language menu, icons at larger text sizes and the page height under a phone browser toolbar.
- Improve dashboard keyboard focus, text contrast and right-to-left layouts, and honor reduced motion.
- Stop the Message Tester multi-group send when the session is not running or the gateway cannot be reached, instead of recording one failure per remaining group.
- Read phone numbers typed in native digits in the Message Tester, bulk list, webhook filter, pairing field, the chat, channel and status searches, the status recipient search and the chat access list of an API key.
- Keep the database, Redis and S3 secret fields of the Infrastructure page from being filled by a browser's password manager with the saved dashboard key.
- Keep an error toast above an open image in Chats; it was painted under the lightbox backdrop.
- Style the Instances tab of the Plugins page: its action buttons, the delete dialog and rows that wrap.
- Colour the status pill of the session details dialog for every session status.
- Fix the phone navigation drawer: it no longer shows icons only after the sidebar was collapsed on a wider window or covers its close button, it closes with Escape and leaves the tab order while closed, and its menu button announces Close and its expanded state.
- Keep icons from shrinking in flex rows at a larger browser text size.
- Release the database connection of a data import on PostgreSQL when its transaction cannot begin.
- Answer 400 instead of 500 for a template or bulk variable that has no text form.
- Report as `message.ack` a delivery or read of a one-to-one message the account sent, or a server rejection, that Baileys folds into the message's own upsert when the two land within about 100 ms of each other; it was dropped and left the message at `sent`.
- Send the stored author as the sender of a Baileys group read receipt for a message the engine no longer holds, and leave out an id with no known author; such a receipt carried no sender and still answered `success: true`.
- Read a Baileys inbound poll sent under the `pollCreationMessageV4` or `pollCreationMessageV5` content key as a poll with its question and options instead of an empty unknown message.
- Stop whatsapp-web.js from announcing `message.edited` and overwriting the stored caption when WhatsApp Web only replaces a media thumbnail or a location preview.
- Retry a whatsapp-web.js profile picture asked for by phone id under the contact's LID when the phone form answers nothing or fails, for a contact WhatsApp keys by LID.
- Stop a session that cannot see a contact's number from erasing the number another session stored for that contact's lid, so a key restricted to that number keeps the chat; the number is cleared by the session that stored it, or by any session once that one is deleted, logged out or unlinked.
- Retry failed LID mapping writes on fresh observations without replaying cached answers as new reports (#1058).
- Keep LID lookup expiry independent of system clock changes.
- Refresh cached missing LID numbers on the first message after five minutes.
- Use shared reported LID mappings consistently for single-chat and chat-list access checks, and withhold stale local aliases after a failed identity change.
- Preserve LIDs as message and listing IDs, with display phone numbers separate.
- Require an engine-reported LID/phone pair for alias matching in routing, filters and message changes; distinct LIDs remain separate.
- Wait for the message writes still in flight for the sessions a data import removes, so no message row is left for a removed session; an import that does not commit fails the unfinished bulk batches of those sessions.
- Name each font in the dashboard status composer (System, System text, Script, Bold, Morning Breeze, Calistoga, Exo 2, Courier Prime) instead of its number, offer only ids 0 to 7 on whatsapp-web.js, which posts 8 to 10 in the default font, and draw a received status with font 1 in the system face instead of a serif one.
- Throw `OpenWATimeoutException` from the PHP SDK on a host without ext-curl when the gateway stays silent past `timeout`, instead of a Guzzle exception, from PHP SDK 0.7.0.
- Keep a reopened proxy editor open on the Sessions page when an earlier save of the same session answers late.
- Keep a template draft and a newer delete confirmation on the Templates page when an earlier delete answers late.
- Keep a new-session draft on the Sessions page when an earlier create answers late.
- Keep a pasted phone number whole in the pairing field of the Sessions page; a native 15-character cap cut "+62 812-3456-7890" and could request a code for the wrong account. A paste with more than 15 digits, or with text other than digits, a plus and phone separators, is refused with the field error instead of requesting a code.
- Keep Shift+Tab inside a dashboard dialog when focus is on the dialog itself.
- Announce a refused sign-in and a failed first load of the Dashboard to screen readers.
- Count the sessions on the Dashboard from the session list while the statistics are unavailable, where the overview read "Showing 3 of 0 sessions" and the Connected Sessions card read 0.
- Show a failed session read on the Chats page with a Retry button instead of "No connected sessions".
- Keep a banner with a Retry button on the Chats page when the chat list cannot be read, instead of "No chats".
- Fix a slow API key save closing the editor of another key opened meanwhile.
- Fix a single number check answering after sign-out, a key change or leaving the page.
- Name a pinned `REDIS_TLS` or `REDIS_USERNAME` on the Redis card of the Infrastructure page.
- List in the restart dialog the bundled containers a disabled datastore leaves behind when its host is pinned to the bundled name.
- Fix the Number Checker joining a tab-separated index column into the number.
- Fix the Plugins page showing install state from an older catalog read.
- Stop a bulk number check at the first 403 instead of failing every number.
- Fix the restart dialog staying on the waiting screen when the readiness request never answers.
- Fix an old QR reply replacing a newer code or closing a reopened pairing dialog.
- Fix the reading position jumping after a chat switch while images were still loading.
- Fix quoted chat ids in an uploaded recipients CSV being dropped from a bulk send.
- Retry a hung readiness check during a restart and report a restart request that never answers within five minutes as outcome unknown.
- Check the plugin instance secret in the dashboard against the 16 to 512 character bounds of the API, counting characters rather than UTF-16 units.
- Fix a backup restore continuing under a different API key after sign-out.
- Show the Portuguese dashboard to browsers set to European or generic Portuguese.
- Remove the hidden field of the clipboard fallback and return focus when copying throws.
- Keep Tab inside a dialog that has no focusable control, such as the restart progress view.
- Rebuild the SQLite message search index when it no longer matches `messages`, so a search stops returning other messages.
- Bound the PostgreSQL UTC session setup with the connection timeout, so a database that accepts a connection and then stalls fails the connection instead of hanging the boot.
- Keep chat mute, archive and pin state with its session when the re-key migration meets a session named after another session's id.
- Fix Baileys chat mute, pin and archive state being lost after a failed database write.
- Fix a Baileys contact lookup answering with a contact of another identity kind that shares the same digits.
- Fix Baileys replies carried by contact cards, polls, live locations and orders, and history messages, losing their quoted message and mentions.
- Fix the Baileys chat list previewing the first of two messages sent in the same second.
- Fix Baileys call outcomes being lost or misreported when a call ended while its rejection was pending.
- Stop a Baileys session stopped or deleted while the library loads from creating its auth directory again.
- Keep phone and LID identities apart when Baileys finds the account's own row in a group, so a member whose LID digits read like the account's number no longer decides `isAdmin` and `isReadOnly`.
- Fix two label changes to one chat made at the same time undoing each other on whatsapp-web.js.
- Fix a page reload during a liveness probe closing the reload grace window early on whatsapp-web.js.
- Fix a failed phone-to-LID mapping write on whatsapp-web.js not being retried until restart.
- Answer 409 instead of 503 for a whatsapp-web.js message or group picture write that races a session stop.
- Fix `GET /api/sessions/{sessionId}/channels/{channelId}/messages` answering 404 on whatsapp-web.js for a channel whose id the channel list spells another way.
- Stop reading a link preview body at its byte cap, so a title past the cap no longer becomes the preview.
- Stop the batch profile-picture lookup after one times out, so no more than five engine lookups run at once; the ids it skips are left out of the answer.
- Refuse a boolean `startTime` on `POST /api/sessions/{sessionId}/calls/link` instead of reading it as 1.
- Fix approving or rejecting group join requests acting on every pending request when the body was a JSON list or was sent with a content type other than JSON or form encoding; both now answer 400.
- Fix saving a contact with a null last name sending the null to WhatsApp Web on whatsapp-web.js.
- Fix creating a channel with a null description answering a null description on whatsapp-web.js.
- Fix a group add or create charging a bare number and its `@c.us` form as two new contacts against the daily cold allowance.
- Keep the SQLite database file path when the Infrastructure page saves SQLite.
- Write `data/.env.generated` through a staged file and a rename, so a failed save keeps the previous configuration; where a rename cannot replace the file, or the directory refuses the staged file, such as on a single-file mount or in a directory the app cannot write, it is written in place, and a symlink is written through to its target.
- Refuse a configuration save that the next boot would reject, with the boot validation message, instead of persisting it.
- Reset `REDIS_TLS` and clear `REDIS_USERNAME` when the Infrastructure page selects the built-in Redis.
- Stop a bundled container on restart once its datastore is switched off, even when a pinned host still names it.
- Prepare the storage export directory before starting the archive and destroy the archive on every failure path.
- Count the template variables a bulk media field names in the data export media budget.
- Restore a data backup onto a PostgreSQL schema that lacks an optional table instead of failing with a 500.
- Start the selected built-in containers once Docker answers after a failed first connection, and report an unreachable Docker inventory as unknown.
- Bound the Docker image and container inspections with the deadline of the other short calls, and pull an image only when the daemon says it is absent.
- Wait at most 2 s for the database statistics in a metrics scrape; a late read is kept and served for up to 5 minutes, and the series are omitted only when a read failed or none is recent.
- Record a `session_stopped` audit log entry for each session an import with `stopOrphans` stops, including when the import does not commit.
- Fix the Python SDK raising `ValueError` instead of the API error when a response carries an oversized numeric `Retry-After`, from SDK 0.7.0.
- Fix the Python SDK API and timeout errors failing to unpickle or copy, so they survive a worker process boundary, from SDK 0.7.0.
- Ignore a `Retry-After` beyond the number range in the JavaScript SDK, which read it as Infinity seconds, from SDK 0.7.0.
- Cap an oversized `Retry-After` in the Go and PHP SDKs instead of wrapping to a short or negative wait, from SDK 0.7.0.
- Keep the API error in the Java SDK when a `Retry-After` date is out of range, where an `ArithmeticException` replaced it, from SDK 0.7.0.
- Treat a final 1xx response as an error in the Python, Go and PHP SDKs instead of returning it as a success, from SDK 0.7.0.
- Keep the query values of a raw path that carries a fragment in the Go, Java and PHP SDKs, where they were sent inside the fragment, from SDK 0.7.0.
- Send the `Idempotency-Key` on a Go SDK raw send path that carries a query or a fragment, from Go SDK 0.7.0.
- Fix the Go SDK treating a 429 whose body could not be read as retryable, and reporting a stalled 429 body as an API error instead of a timeout, from Go SDK 0.7.0.
- Fix the PHP SDK sending template variables, bulk variables and bulk options as a JSON list when the map has numeric keys or is empty, from PHP SDK 0.7.0.
- Fix the PHP SDK failing with a `TypeError` when the gateway answers a typed call with a body that is not JSON; it now throws `OpenWAException`, from PHP SDK 0.7.0.
- Read the response of a PHP SDK injected client that sets `stream` to `true` inside the timeout handling, so a stalled body is a timeout, from PHP SDK 0.7.0.
- Stop media conversion from starting new ffmpeg work once shutdown has begun.
- Fall back to `url` in `POST /api/sessions/{sessionId}/media/convert/*` when `base64` holds only a data URI prefix.
- Use the saved proxy for media conversion by URL in a restored session whose id is not a UUID.
- Drop media supplied through `variables` from finished bulk batches.
- Accept a placeholder in `content.mentions` of `send-bulk` and validate the rendered WIDs per item.
- Keep send admissions counted across UTC midnight, including bulk and product sends still waiting on the engine.
- Hold the typing pause to `SIMULATE_TYPING_MAX_MS`, jitter included.
- Drop expired statistics memo entries as new results are stored, so the memo no longer grows with every deleted session.
- Update only the supplied fields on `PUT /api/sessions/{sessionId}/templates/{id}` and answer 404 for a template deleted meanwhile, where an overlapping edit was undone or the template came back.
- Report a status whose row was removed while its media was written as not stored, and delete its file.
- Accept an empty `url` next to `base64` in status posts and media conversion.
- Write each dependency file the postinstall scripts rewrite, except the whatsapp-web.js diff patch, to a temporary file and rename it over the original, so a write that fails part-way, such as on a full disk, leaves the file unchanged; a best-effort patch is then skipped, and any other install fails instead of keeping a truncated file.
- Keep the `latest` and `X.Y` image tags from moving to an older release when an older tag is released or re-run.
- Create the GitHub Release from a notes file, so a CHANGELOG section containing a line that is exactly `EOF` no longer breaks it.
- Mirror the PHP SDK to `openwa-php` only from `main` and only while its content matches `main`, so a manual run from another branch or a re-run of an older push no longer replaces a newer mirror.
- Tell numeric from string enum members in the SDK shape check.
- Remove the temporary directory of `npm run openapi:export` after a usage error or a failed bootstrap.
- Forward `S3_ACCESS_KEY` and `S3_SECRET_KEY` in `docker-compose.dev.yml`, as `docker-compose.yml` does, so an older `.env` keeps its storage credentials.
- Fix deleting a session on PostgreSQL removing the login of another session whose imported id equals the deleted name.
- Fix a session start that was waiting for its claim relaunching the session after a logout.
- Fix a stopped or deleted session announcing INITIALIZING after its stop when the first status write replied late.
- Fix a start that timed out on engine initialization overwriting the status of the engine a restart launched meanwhile.
- Fix a delete during a reconnect leaving the re-created auth directory of the deleted session on disk.
- Fix the liveness watchdog recycling an engine that left READY while a probe was in flight.
- Fix requests for imported sessions with non-UUID ids not being forwarded to the node that runs them.
- Fix `PUT /api/sessions/{sessionId}/presence` re-applying its value on the replacement engine when the call outlived the engine it published to.
- Fix a reconnect that found its session stopped keeping the session counted as running, so its lease was renewed and its `MAX_CONCURRENT_SESSIONS` slot stayed taken.
- Fix a message that arrived while its session was being deleted surviving the delete.
- Stop sending `status.received` for a status that expired before it was stored.
- Fix a revoke event without a readable message id erasing an unrelated message that was still arriving.
- Fix a message reaction not reaching webhooks and the socket when its stored copy could not be written.
- Cap the receipt deliveries of one session to a quarter of the shared webhook dispatch slots in total, however many of its webhooks name `message.receipt`.
- Read an ingress route's `conversationId` JSON pointer by RFC 6901 tokens: `~1` and `~0` escapes, empty keys and array indexes only.
- Store the `webhook-signature` header of a Standard Webhooks ingress delivery as `[redacted]` in events, queue jobs and dead letters.
- Stop a WebSocket subscribe overtaken by an unsubscribe from joining its rooms afterwards; it answers `SUBSCRIPTION_CANCELLED`.
- Rank a webhook delivery-failure redrive that a plugin cancels behind untried rows, so it no longer heads every batch; the row keeps its payload.
- Dead-letter a queue job as stall exhaustion only when BullMQ failed it for stalling, not for any handler error that carries the stall text.
- Retry an ingress delivery whose dispatch error reads `bullmq:rateLimitExceeded` within its attempt budget instead of re-running it without limit.
- Bound the wait for the queue producer when ingress dead-letter recovery re-queues a job.
- End the idempotency key of recurring webhook events (edits, reactions, session and group changes) in a per-dispatch id instead of a timestamp, so two occurrences in one millisecond no longer share a key.
- Refund the WebSocket handshake attempt that succeeded, not the newest attempt of its address.
- Fix archived and status media keys embedding Object constructor source text when a sender used the mimetype subtype "constructor".
- Fix the production default-secret check refusing a built-in PostgreSQL or MinIO addressed by its container name, another letter case or a trailing dot.
- Keep API key usage counts when a use is recorded while the shutdown flush awaits its write.
- Fix the storage export skipping its import-limit warnings for files whose size the store does not report.
- Stop an MCP MessageHistory read when the client disconnects or cancels.
- Accept base64 media with an empty or non-http `url` on the MCP media send tools, as the REST routes do.
- Offload MCP tool results larger than 4 KB of UTF-8, not 4096 UTF-16 units.
- Accept a fractional `timeoutMs` in a plugin's `net.fetch`.
- Honor an error returned with data from a sandboxed hook handler, as the host chain does.
- Give hook registrations made in the same millisecond separate ids.
- Keep plugin storage keys apart: a legacy key spelled like another key's encoded filename no longer reads or deletes that key, and `list()` returns only keys that `get`, `set` and `delete` accept.
- Keep a plugin's registry entry until its uninstall has removed its files, so a failed uninstall can be repeated.
- Carry a plugin's stored data into the new tree before an update swaps it in.
- Refuse a plugin catalog entry whose id, name, version or text fields are not text, and accept null in its optional fields.
- Log at start the position and reason of each `SSRF_ALLOWED_HOSTS` entry that never matches a host: a scheme, credentials, port, path or wildcard, or an IP address not written as the URL parser prints it (`127.0.0.1`, not `127.1`); at most 20 entries are listed, and a value the URL parser rejects is named as such.
- Run every `message:sending` handler, a moderation veto included, for a send that a hook handler schedules after its own call has ended; it was skipped as re-entrant.
- Redrive only the dead letters written under an ingress instance's current session binding.
- Drop a null optional field from plugin catalog entries instead of answering it.
- Fix the JavaScript SDK raw requests with a fragment in the path dropping their query parameters.
- Cap the JavaScript SDK `retryAfterSeconds` at 2147483 seconds, the longest delay `setTimeout` accepts once multiplied by 1000.
- Report the database name to the Infrastructure form only under PostgreSQL, and drop a stored SQLite file path when a PostgreSQL save sends no name.
- The message list no longer answers an empty page when its `after` row is deleted while the page is being read.
- The message list reads its page rows by primary key on SQLite, which cuts a 100 row read of a 300k row session from about 70 ms to 5 ms.
- Fix the PHP SDK reading a `Retry-After` header of 309 or more digits as 0 seconds; it is now capped like a smaller oversized value.
- Do not mark a patch release on an older line as the GitHub Latest release, which the update check reads.
- Answer a body over `BODY_SIZE_LIMIT`, malformed JSON, a body nested past the bound and an undecodable path parameter under `/api` and `/mcp` with 413 or 400 when the bundled dashboard is served, where they answered `404 Cannot POST` ([#1921](https://github.com/rmyndharis/OpenWA/issues/1921)). Thanks @ScalingMBA for the report.
- Answer a `chatId` that is not `localpart@host` on a send or message-action body, and on the MCP message tools, with `400` instead of `500`; a bare phone number reached the engine, and every such request counted against the session's send breaker.

### Dependencies

- `body-parser` 2.3.0 to 2.4.0 for safe compressed-request error handling in the HTTP server.
- `i18next` 26.4.2 to 26.4.4 in the dashboard tree, closing a regular-expression denial of service in its nested-translation parser. It ships in the dashboard bundle.
- The image's Node.js 22.23.3 to 22.23.4, a security release for the `http`, `dns`, `tls`, `permission` and `crypto` modules.
- The image's npm CLI 12.1.0 to 12.2.1, clearing CVE-2026-102276, CVE-2026-102278 (brace-expansion) and CVE-2026-19534 (undici) in its own bundled tree; npm only runs for the documented migration commands, and the three Trivy exceptions for them are gone.
- The amd64 image's Chrome for Testing 153.0.8010.36 to 156.0.8078.47, picking up the browser security fixes released since; the arm64 image keeps the chromium package Debian ships.

### Upgrade notes (behavior changes)

- Source installs using Puppeteer's downloaded browser move from Chrome 146 to 156; back up `SESSION_DATA_PATH` (default `data/sessions/`) before starting and restore it before downgrading Chrome. An explicit `PUPPETEER_EXECUTABLE_PATH` keeps selecting that browser.
- ⚠️ **Breaking (config).** A production boot refuses a `METRICS_TOKEN` that is the `.env.example` placeholder or a known weak value such as `test` or `change-me`, since the scrape endpoint is public; set a long random token, or leave it unset to keep the endpoint disabled.
- The HTTP port now opens after at most 60 s of plugin restore. Until a plugin still restoring is up, the hooks it owns (a send moderation veto, for one) do not run, an enable, disable, update, uninstall or reinstall of it answers `409`, an ingress route with a response contract answers `503` with `Retry-After`, and other ingress deliveries are held and dispatched once it is up (with the queue off, by the reconciler after `INGRESS_RECONCILE_GRACE_MS`); do not rely on a plugin veto for requests in the first minute after a boot with slow plugins.
- An explicit `null` for a secret field of a plugin config removes the stored secret, where 0.25.0 kept it; a client that sends `null` for "not provided" must leave the key out.
- A client that connects to the Socket.IO root namespace `/` is refused; connect to `/events`.
- Baileys group sends reuse a cached participant list for up to 5 minutes; set `BAILEYS_GROUP_METADATA_CACHE_TTL_MS=0` to query for every send as before.
- `GET /info` through the bundled Docker socket proxy is refused; a client of your own that reads it needs `INFO: 1` on the proxy.
- Changing `QUEUE_PREFIX` on a live deployment leaves the jobs queued under the old prefix unprocessed.
- The first boot on PostgreSQL converts the legacy message types in one statement inside the boot transaction, about 1 minute per million legacy rows while the port stays closed; raise `startupProbe.failureThreshold` or run the migrations first (docs/14, section 14.5).
- Session deletion commits bounded batches before the final transaction. Earlier removals survive a later failure; repeat DELETE to finish, or explicitly start the remaining session. Size client and proxy timeouts for large histories (docs/14, section 14.5).
- During rolling upgrades, 0.25.0 nodes can explicitly start or take over sessions marked `deleting` or `deleting-stopped` without clearing those records. Upgrade every node before relying on delete holds, removal fences or serialized batch cleanup.
- LID mappings inherited from older versions or backups without report-origin data no longer authorize phone aliases until an engine reports the pair. Upgrade every reader together; Baileys now returns LIDs with display phone numbers separate.
- On SQLite, `POST /api/sessions`, `DELETE /api/sessions/{sessionId}` and `DELETE /api/integration/plugins/{pluginId}/instances/{instanceId}` wait for another open database transaction and answer `503` when it stays open for 10 s: the create stores nothing and the instance delete deletes nothing; a session delete may already have committed earlier batches. Retry after the transaction ends.
- A storage export or file count now answers 409 on a symbolic link inside the local storage directory (replace it with the real directory or a bind mount), on a directory the app cannot read and on one nested 20 levels deep.
- Request validation is stricter: a JSON boolean or object in a string field, an object for a list or an array for an object, a body nested over 100 levels and a `muteUntil` above 9007199254740991 answer `400` where they were accepted or answered `500`; a client that posts a number for a string field is unaffected.
- ⚠️ **Breaking (SDK types only, no gateway change).** From SDK 0.7.0, the JavaScript, Python and Go SDKs type the response fields the gateway always sends as required and no longer allow the `null` it never sends, the Go response fields marked required no longer leave a zero value out when marshaled, `ParticipantsResult` no longer extends `SuccessResult` in the JavaScript and Python SDKs, and the key validation `role` is typed `admin`, `operator` or `viewer` in both; code that builds these objects by hand or tests those fields for `null` needs updating.
- From SDK 0.7.0, the PHP SDK throws from the constructor for an empty list as a `defaultHeaders` value, which 0.6.0 accepted; use `''` for an empty header value.
- `restore.sh` stops before it copies anything, naming the key, when a path from the archive's own `.env.generated` leads out of the data directory, passes through a link that does not resolve, or lies inside or around another directory the restore refills; set that key in the environment or `./.env` to restore there. The default paths and a leftover `./uploads` restore as before.
- The amd64 image moves from Chrome for Testing 153 to 156, so an amd64 rollback to 0.25.0 or earlier crosses a browser major and deletes the stored whatsapp-web.js logins unless `sessions/` is restored from a backup taken before the first start on the new image (see `docs/11-operational-runbooks.md`); Baileys sessions are unaffected.
- A `POSTGRES_BUILTIN`, `REDIS_BUILTIN` or `MINIO_BUILTIN` flag starts its container at boot only while the datastore is in use (PostgreSQL selected; Redis, the queue or the cache on; S3 storage) and its host is not pinned to another server; a container nothing used is no longer started, and a restart from the Infrastructure page stops one the dashboard created whose host is pinned elsewhere.
- `envPinned` of `GET /api/infra/status` can list any of the 31 settings a save of the Infrastructure page writes, where 0.25.0 listed eight; a client that reads it must expect the database, Redis and S3 keys and the built-in flags too.
- The dashboard status composer offers only fonts 0 to 7 on whatsapp-web.js, which posts 8 to 10 in the default font; the API still accepts every font id.
- A boot with `REDIS_TLS=true` or a named `REDIS_USERNAME` beside the built-in Redis (`REDIS_BUILTIN=true` with the bundled host) is refused; set `REDIS_TLS=false` and clear the username, or use an external Redis.
- A boot with `STORAGE_TYPE=s3` and an `S3_ENDPOINT` without `http://` or `https://` (for example `minio:9000`) still starts, on the local media directory, and logs an error; add the scheme.
- `POST /api/sessions/{sessionId}/groups/{groupId}/membership-requests/approve` and `/reject` answer `400` for a JSON list body or a content type other than JSON or form encoding; they used to act on every pending request. Send `{}` or no body for that.
- On whatsapp-web.js, `POST /api/sessions/{sessionId}/pairing-code` answers `409` for a number that is the stored phone of another session of the gateway.
- On SQLite the first boot checks the message search index against all stored text and rebuilds it when they differ, so a large database starts more slowly while the port is closed.
- The idempotency key of recurring webhook events ends in a random id minted per dispatch instead of an ISO timestamp; a receiver that reads its last segment as a time must dedupe on the whole key.
- An ingress route's `conversationId` JSON pointer is read by RFC 6901 tokens, so a trailing or doubled slash names an empty key; a delivery such a pointer no longer resolves takes the per-instance lane.
- A boot with `DATABASE_SSL=true` beside the built-in PostgreSQL (`POSTGRES_BUILTIN=true` with the bundled host) is refused; set `DATABASE_SSL=false`, or use an external PostgreSQL.
- `GET /api/sessions/{sessionId}/contacts/profile-pictures` leaves out an id it skipped after another lookup timed out, where an id without a picture or with a failed lookup stays `null`; a client that indexes the answer by every requested id must handle a missing key.
- A plugin catalog with an entry whose `id`, `name`, `version` or text field is not text is refused with `400`, naming the entry; the default catalog is unaffected, and a private `PLUGIN_CATALOG_URL` catalog must correct the entry.
- `POST /api/integration/instances/{pluginId}/{instanceId}/redrive` replays and counts only the dead letters written under the instance's current session binding; rows of an earlier binding stay in the dead-letter table.
- A per-session plugin config or an integration instance that sets a `net.allowConfigHosts` key (for example `baseUrl`) to another origin than the layer beneath no longer inherits that layer's `secret` fields, and a list holding one is not inherited either; put the secret in that config or instance, or the plugin reaches the new host without it. A deployment that shared one token across per-session hosts must copy the token to each. A host key that holds a list, an object or a number counts as another origin, and a write to an override or an instance that moves a host key to another origin no longer gets the stored secret back for `***` or an empty string; send the secret with it. An instance row loses its own secrets while a per-session override has moved a host key the row leaves unset away from the base config, and a config `PATCH` of an instance whose plugin is not loaded answers `409`.
- A send or message-action body whose `chatId`, `fromChatId` or `toChatId` has no domain (`6281234567890` instead of `6281234567890@c.us`), or is a JSON number, answers `400`; it answered `500` before and never sent.

### Security

- `scripts/restore.sh` refuses, before it copies anything and naming the key, a path from the archive's own `.env.generated` that leads out of the data directory, passes through a link that does not resolve, or lies inside or around another directory the restore refills; an archive someone else built or altered could make it replace directories and files outside the data directory. A key set in the environment or `./.env` is honored as before.
- Template and bulk sends measure the rendered length before building the text: a template send past `TEMPLATE_RENDER_MAX_CHARS` answers `400`, a bulk item whose text or caption would pass it fails, and a bulk media item that would render past the media size limit is refused; a placeholder repeated through the text made the server build the whole text first, which could exhaust its memory.
- Socket.IO connections to the root namespace `/` are refused, where an unauthenticated client stayed connected outside the handshake and per-key socket limits; only `/events` accepts clients.
- An object sent for `allowedChats`, `allowedSessions` or `allowedIps` when an API key is created or updated answers `400`; it was stored as an empty list, which means no restriction, so the key reached every chat, session or address.
- The secrets of a wildcard integration instance are removed from the plugin config when the instance is deleted, disabled, moved to one session or saved without them; they stayed in use after that.
- A pairing code request on whatsapp-web.js for a number that is the stored phone of another session answers `409`; a key restricted to one session could have WhatsApp revoke the login of another through it. The refusal also tells such a key that a number it tries is held by another session.
- A session-restricted ADMIN key that creates, moves, disables or deletes an integration instance no longer retires the plugin's all-sessions activation, which silenced the plugin on sessions the key cannot see.
- A queued or replayed ingress delivery keeps the verified flag recorded when it was accepted, so a plugin update that makes an unsigned route sign no longer labels a payload nobody authenticated as verified.
- An ingress delivery admitted for one session fails when its instance moved to another session while it waited, where it reached the handler with the other session's config.
- Disconnect a WebSocket whose API key's stored expiry stops parsing, as REST already refuses it.
- The message list no longer returns a row that was replaced between page selection and read and no longer matches the requested chat, time window, direction or type; for a chat-restricted key it could be another chat's message.
- `scripts/restore.sh` also refuses an archive configuration that puts the admin key file, `.env.generated` or `database.sql` on a directory the restore refills, where a link planted in the archive made the copy write outside the data directory.
- A per-session plugin config or an integration instance that points a `net.allowConfigHosts` key at another origin than the layer beneath no longer receives that layer's secrets, where a session-restricted admin key could send the operator's stored tokens to a host of its choosing.

## [0.25.0] - 2026-10-15

### Added

- Allow chat-restricted API keys to subscribe to chat WebSocket events.
- Allow chat-restricted MCP keys to read and send within their chat allowlist using the REST authorization rules.
- Carry `chatId` in `message.ack` and `message.failed` payloads so a webhook `chatId` or `kind` filter scopes delivery events per chat.
- Filter stored messages by time, direction, type or message reference, with stable message-time pagination; the JavaScript, Python, Java and Go SDKs take these filters from SDK 0.6.0, and the PHP SDK already forwards any query key.
- Scope built-in message search and group detail/settings to a chat-restricted key's allowed chats; reject plugin search for these keys.
- Expose poll choices and selection mode in message events, stored messages and history, and poll choices in dashboard chats; the SDKs type the poll of a live history message from SDK 0.6.0.
- Expose optional last-message types in chat lists and, from SDK 0.6.0, in the SDKs.
- Add bounded webhook failure redrive with optional payload retention; the SDKs expose it from SDK 0.6.0.
- Add `startupProbe.periodSeconds` and `startupProbe.failureThreshold` to the Helm chart's values, defaulting to the 5 s and 60 the chart rendered before, so a large messages table can be given a longer boot budget.
- Expose caller-supplied send idempotency keys in all five SDKs from SDK 0.6.0; the 0.5.1 JavaScript and PHP packages ignore the extra argument.
- Add optional 24-hour idempotency keys to twelve single-recipient send routes.
- Add opt-in archive-only chat media with dashboard previews.
- Report RSVPs to WhatsApp events as an `event.response` webhook and WebSocket event on Baileys; the JavaScript, Python, Go and Java SDKs list the event name from SDK 0.6.0 (#1788, thanks @jelasus).

### Changed

- On PostgreSQL, inbound media that waits `2 x MEDIA_DOWNLOAD_TIMEOUT_MS` without a free slot arrives with the omitted marker instead of being downloaded.
- On PostgreSQL, a chat's messages are stored in arrival order, so a text waits for earlier media in its chat.
- On PostgreSQL with whatsapp-web.js, a held message's contact and quoted-message lookups wait at most `MEDIA_DOWNLOAD_TIMEOUT_MS`.
- The JavaScript SDK release job runs `npm audit` over the SDK tree before it installs, tests and publishes.
- The JavaScript SDK CommonJS build no longer sets `moduleResolution` node10, which TypeScript 7 removed; the built output is unchanged.
- JavaScript SDK CI and release jobs install with `--engine-strict` wherever they run the tests, so an unsupported Node fails at install.
- The JavaScript SDK smoke check sends requests through both built clients, so the Node 18 CI lane covers the request path.
- Retire the whatsapp-web.js download-mimetype install patch; inbound media downloads now pass the mimetype themselves.
- A whatsapp-web.js inbound media download the page answers with nothing logs a warning, and one WhatsApp Web rejects is logged with the rejection's name, message and WhatsApp Web build instead of the minified `t: t`.
- A status post the engine refuses is logged with its session and type, as a failed chat send already is.
- Storage import abort messages name the `STORAGE_IMPORT_MAX_BYTES` or `STORAGE_IMPORT_MAX_ENTRIES` setting that stopped them.
- CI and the weekly security scan run `npm audit` over the JavaScript SDK, and Dependabot watches its lockfile.
- The Baileys linked-device name defaults to `Ubuntu` instead of `OpenWA`, because some accounts reject a non-standard name on phone-number pairing (#1857, thanks @yoosufhaffejee; reported in #1471 and #1666, thanks @ImPabl0 and @Muhammad-Suban).
- The `/events` WebSocket echoes a `requestId` only when it is a string of at most 128 characters; any other value is dropped from the reply.
- A `/events` WebSocket `unsubscribe` whose `sessionId` is neither `*` nor a session id of at most 128 letters, digits and hyphens answers `INVALID_SESSION`, as `subscribe` does.
- The Baileys engine refuses SVG input to its image decoder, so a sticker, profile picture or group picture sent as an SVG answers `400` and an outbound image's thumbnail skips it; raster images convert as before.
- The ffmpeg runs of the gateway itself (media conversion and the voice note waveform) start with only `PATH`, `LD_LIBRARY_PATH`, `DYLD_LIBRARY_PATH`, `HOME`, `TMPDIR`, `TEMP`, `TMP`, `LANG`, `LC_ALL` and `SystemRoot` from the gateway's environment, so no secret reaches them or a wrapper script behind `FFMPEG_PATH`.
- The release workflow keeps its staging image when a gate fails on a good build, so a re-run of the failed jobs finds it; an abandoned release leaves one stray tag.
- The PHP SDK release runs its tests in a job without the mirror token, and a second job tags the mirror with git hooks disabled; the mirror workflow pushes with hooks disabled too.
- The JavaScript SDK release builds, tests and packs the tarball in a job without the publish credential, and a second job publishes that tarball; the Java SDK release runs its tests in a job without the Maven Central token and the signing key.
- The release workflow reads the version it extracts the release notes for from the environment instead of interpolating it into the script.
- Dependabot watches the Python, Java, PHP and Go SDK manifests.

### Fixed

- Bound each webhook and ingress queue command at 2 s once Redis has connected, so a Redis that stops answering falls back to direct delivery and inline dispatch instead of holding every dispatch and ingress request.
- Keep the dashboard chat's scroll-to-bottom button in view while the reader is scrolled up, where it moved with the thread and was off screen.
- Land the dashboard chat's scroll-to-bottom button at the bottom when an older page arrives meanwhile, where the animated jump could end far above it.
- Keep the dashboard's reaction popover inside the thread, where the emoji nearest one of its edges was clipped and could not be picked.
- Keep the dashboard chat's content still while an older page loads and lands, where the loading row pushed it down by its height and back up.
- Refuse to save a local `storage.localPath` the app cannot create or write, where the next start refused to boot and the dashboard that could undo the save was down.
- Answer `400` for a send route's or a product send's `chatId`, or a bulk `batchId`, over 255 characters, where PostgreSQL answered `500` once the value passed its index entry limit.
- Answer `400` for a `chatId` over 255 characters in the request body of a chat action, as the send routes do, instead of handing it to the engine.
- Use the body hash as the delivery id of an ingress request whose dedup header is longer than 255 characters, where PostgreSQL answered `500` once the value passed its index entry limit.
- MCP tools refuse a `chatId`, `fromChatId` or `toChatId` over 255 characters, as the send routes do, where PostgreSQL answered an internal tool error.
- A start that fails while another start of the same session is in flight leaves the claim to that start, so its engine is no longer left on a row no node holds.
- Uninstalling a plugin hands the chats it had taken over back to the bot, so other plugins are no longer silent there.
- A `CORS_ORIGINS` entry written with a path or a trailing slash is used as the origin it names, and a warning at boot lists it, where it matched no `Origin` header.
- Index ingress dead letters by delivery id, so the reconciler's per-delivery checks stop scanning every dead letter of an instance; the first boot builds the index.
- Replay stranded ingress events past one whose stored payload is not valid JSON, instead of failing every sweep on it, and past a whole batch of such rows, which no longer head every sweep.
- Replay stranded webhook deliveries and redrive ingress dead letters past a row whose stored payload is not valid JSON, instead of failing every pass on it.
- Hand a chat back to the bot when the plugin instance that took it over is deleted, instead of silencing every other plugin on it.
- Keep the sessions of a plugin's other enabled instances active when creating, disabling or deleting a session-scoped instance retires an operator-set `*`.
- Omit the name, push name, caption, background colour and font of a received status that has none from `GET /status` instead of returning `null`, as the schema declares.
- Bound the inbound media a PostgreSQL session holds before storing it to `INBOUND_MEDIA_CONCURRENCY` payloads, keeping each chat's arrival order.
- Warn at storage export when a file is larger than the per-entry import cap `STORAGE_IMPORT_MAX_BYTES`.
- Refuse a `PORT` with surrounding whitespace at boot instead of binding a port the image healthcheck cannot probe.
- Skip or cancel the Baileys version lookup of a session stopped while it connects, so no proxy dispatcher outlives it.
- Stop a request left over from before logout from reloading the dashboard login form.
- Stop a dashboard Logs export from downloading rows after sign-out when its last page was throttled.
- Stop reopening a just-saved dashboard template from loading its old values, which a second save wrote back.
- Reach a chat message's reply, react and delete actions from the keyboard in the dashboard, with the message bubbles as one tab stop and the arrow keys moving between them.
- Stop an operator ingress dead-letter redrive at its next row on shutdown, leaving the rows it did not reach unchanged.
- Run a plugin's `onDisable` once when shutdown, uninstall or an update overlaps a disable already in progress.
- Answer `503` and keep the previous version when shutdown begins before an update of a plugin the operator switched on has applied.
- Disable plugins whose enable is still running at shutdown, after the running ones, and refuse new plugin enables during teardown.
- Refuse session starts with `503` once shutdown begins, including one already past its checks.
- Leave a session start that shutdown interrupts for the next boot instead of marking it failed.
- Destroy session engines at shutdown before waiting on a boot auto-start launch, and bound that wait, so a stalled launch no longer holds teardown past the kill deadline.
- Stop taking ingress queue jobs once shutdown begins after SIGTERM, SIGINT or an admin restart, instead of running them against stopped sessions.
- Retire the ingress replay sweep's duplicate dead letter when it races another dead-letter write, and stop logging an event a redrive delivered meanwhile as dead-lettered.
- Fall back instead of hanging when an ingress, webhook or infra status queue call runs before Redis has ever connected.
- Drop whatsapp-web.js inbound media over `MEDIA_DOWNLOAD_MAX_BYTES` in the page when the sender understates its size.
- Set `PGSSLMODE` in the `psql` import command `restore.sh` prints when `DATABASE_SSL=true`.
- Use the `OPENWA_DATA_DIR` volume's `media/`, even before it exists, for a leftover `STORAGE_LOCAL_PATH=./uploads` in host-side `backup.sh` and `restore.sh` runs, instead of the working directory's `./uploads`.
- Read the `./data` database defaults and `./data/...` paths in `./.env` under `OPENWA_DATA_DIR` in host-side `backup.sh` and `restore.sh` runs, instead of the working directory's `./data`.
- Stop `backup.sh` and `restore.sh` with an error when `./.env` or `.env.generated` exists but the running user cannot read it, instead of using the default data paths.
- Probe the configured `PORT` in the Docker image healthcheck instead of a fixed 2785.
- Cap the total bytes one storage import extracts at `STORAGE_IMPORT_MAX_TOTAL_BYTES`.
- Close the Baileys session proxy's fetch dispatcher when the session disconnects, logs out or is destroyed.
- Java SDK (0.6.0): the request timeout also bounds the response body, so a stalled body raises `OpenWATimeoutError`.
- Java SDK (0.6.0): the default transport speaks HTTP/1.1, so calls to a gateway over plain `http://` no longer fail with `HTTP/1.1 header parser received no bytes`.
- Keep a new dashboard template draft when an earlier template save finishes.
- Stop the dashboard Chats page from marking the open chat read on a newly selected session.
- Refuse bulk batches once shutdown begins, and answer `503` for a batch saved during shutdown instead of sending it.
- Stop in-flight webhook replay, ingress replay and pending-message sweeps at shutdown, waiting a bounded time for a replay in hand.
- Close queue workers before plugins shut down, waiting up to 10 s for running jobs and then abandoning a close still pending, so no new job is taken against stopped plugins and a stalled close cannot hold up the database close.
- Answer new requests with `503` once teardown begins after SIGTERM, SIGINT or `POST /api/infra/restart`, except health probes, the dashboard's HTML pages and CORS preflights; a Socket.IO handshake is still admitted until the server closes.
- Disable plugins in parallel at shutdown, capping the whole plugin phase, including waits for enables in progress, at 10 s.
- Exit with status 1 when teardown runs 67 s past the shutdown delay, so a stalled close no longer runs into the kill deadline or hangs `POST /api/infra/restart`.
- Destroy open HTTP connections and WebSocket clients when the server closes at shutdown, so an open request cannot hold up the database close.
- Settle a failed or hung queue producer close within 2 s per queue at shutdown, so a Redis outage or network partition no longer skips the database close.
- Raise `stop_grace_period` and `terminationGracePeriodSeconds` from 45 to 75 s to cover the worst-case teardown.
- Stop dashboard multi-page loads and a pending chat mark-as-read from sending requests after logout.
- Keep a new dashboard login signed in when a request sent with the previous API key fails afterwards.
- Enforce the plugin package size limit before reading `manifest.json`, and reject archive entries whose path starts with `/`.
- Refuse Baileys sticker conversions of more than 500 animation frames and run at most two conversions at once.
- Stop pending webhook deliveries from holding over-cap inline media already omitted from their payload.
- Resolve `./data/...` paths from `.env.generated` under `OPENWA_DATA_DIR` in host-side `backup.sh` and `restore.sh` runs.
- Stop `backup.sh` and `restore.sh` on an env line they cannot parse instead of falling back to a default path.
- Verify the PostgreSQL server certificate in `backup.sh` when `DATABASE_SSL=true`, as the app does.
- Leave no truncated archive in `BACKUP_DIR` when the final tar step of `backup.sh` fails, for example on a full volume.
- Dead-letter undispatched ingress events instead of deleting them when they age out of the dedup window.
- Keep a re-sent ingress delivery redrivable when an earlier dead letter for its id was already redriven.
- Apply a contact's message edit and a reaction that WhatsApp sends encrypted on Baileys, which were dropped, so `message.edited` and `message.reaction` fire for them and the stored message takes the edited text.
- Deliver Baileys API edit and revoke events to webhook and WebSocket consumers.
- Emit Baileys API reaction updates, including reaction removal.
- Apply current receiver configuration and session ownership to every webhook delivery attempt.
- Clear revoked Baileys history messages from storage, previews, quoted replies, and plugin indexes.
- Preserve pending message mutations when REST storage wins an own-send echo.
- Refresh Baileys pairing secrets and prevent stale QR renders during linking.
- Fix Baileys first-contact addresses and reject phone numbers reported as unregistered before sending.
- Stop a reaction from overwriting metadata written to the same message concurrently.
- Keep sent media when merging onto an echo row fails.
- Enforce chat media size limits using decoded payload bytes.
- Keep narrow chat panes scrollable and prevent message actions from shrinking previews.
- Forward container shutdown signals after dropping process privileges in Compose and Helm.
- Preserve webhook outbox payloads until delivery or durable failure storage succeeds.
- Keep one terminal webhook failure per receiver idempotency key.
- Reject poll votes with no matching options while preserving explicit vote clearing.
- Name who reacted in a Baileys 1:1 reaction, whose sender id came out empty so the two parties overwrote each other's reaction, and flag a 1:1 message from a lid-only sender as `isLidSender`.
- Read the duration of an outgoing Baileys audio file in a separate process and a voice note's waveform through ffmpeg, status voice notes included, so a crafted file can no longer abort or exhaust the gateway.
- Bound `GET /api/search` to 1000 characters and 32 words, punctuation counted as a separator and a symbol or emoji that stands apart as a word, and run a whitespace-separated word said again once, so one request can no longer hold the event loop on SQLite for seconds.
- Print the startup banner's API Docs URL only when Swagger is served, so a production boot no longer points at a `404`.
- Decode numeric and common named character references in a Baileys link preview's title and description, so `&#8217;` and `&eacute;` no longer reach the recipient as written.
- Log an error at whatsapp-web.js start when the message-id backport is only partly applied, naming the files it did not reach.
- Have the whatsapp-web.js patcher refuse a partly patched tree, whichever file the interrupted install stopped at, instead of reporting version skew and leaving `.rej` files.
- Handle an engine disconnect again when the session row read fails, so the session reconnects instead of staying registered with no reconnect armed.
- Show the error a sandboxed plugin's worker threw before it died in the plugin's status and the log, instead of only its exit code.
- Exit with status 1 when a failed boot's teardown stalls, where the process exited 0 once nothing else held the event loop open.
- Fail the Docker availability calls after 10 s, so a daemon or socket proxy that accepts the connection and never answers no longer holds boot and every status poll.
- Answer `400` from `PUT /api/infra/config` for a database or Redis port outside 1-65535 or a negative or fractional pool size, which the next boot refused.
- Store a blank database host or user from `PUT /api/infra/config` as its default, where the next boot refused it.
- Load a media conversion's input inside the ffmpeg concurrency gate, so parallel conversions by URL no longer hold every download in memory before the surplus is refused with `503`.
- Keep a failed release of the session claims at shutdown from skipping the remaining shutdown steps; the claims lapse with their lease.
- Stop a unique-constraint conflict on a webhook outbox, conversation mapping, status, template, bulk batch or message insert from rolling back other writes on SQLite's shared connection.
- Show the media of a contact's statuses in turns and retry a rate refusal, so the newest items no longer read "Media unavailable".
- Show an API key's name as text in its delete and revoke confirmation, where a name with a styled tag took the dashboard to its error screen.
- Keep the dashboard's QR and pairing dialog open when its status read fails transiently, instead of closing it mid-scan.
- Stop a dashboard backup export or media download answered after sign-out from saving its file.
- Parse a dashboard message made of many code spans or code blocks in linear time, so one long message no longer freezes the tab for seconds.
- Render a dashboard message body over 4096 characters without links, so link detection no longer freezes the tab on a very long body.
- Python SDK (0.6.0): an error with an empty body names the response's status text instead of `None`.
- Python SDK (0.6.0): a `timeout` of `None`, 0 or infinity means no timeout, a four-value tuple takes the same for each element, an `httpx.Timeout` is passed to httpx as given, and a negative, NaN or non-number raises `ValueError`.
- Python SDK (0.6.0): `WebhookFilterCondition` and `CustomLinkPreview` require the keys the gateway requires.
- JavaScript and PHP SDKs (0.6.0): printing or dumping a client no longer shows its API key, and the PHP client keeps its default header values out of a dump, an export and a cast as well.
- Python and PHP SDKs (0.6.0): the API key is trimmed, and one with a control or non-ASCII character is refused when the client is built, without repeating it.
- JavaScript SDK (0.6.0): the API key is trimmed, and a key or default header value with a control or non-Latin-1 character is refused when the client is built, naming the header and never repeating the value.
- Go SDK (0.6.0): the API key is trimmed, and one with a control character is refused when the client is built, without repeating it.
- Python and PHP SDKs (0.6.0): a default header value with a control or non-ASCII character is refused when the client is built, naming the header and never repeating the value.
- Java SDK (0.6.0): a connection failure names its exception class and keeps it as the cause instead of ending in `null`.
- Java SDK (0.6.0): a key or default header value with a control or non-ASCII character is refused when the client is built, naming the header and never repeating the value.
- Java SDK (0.6.0): a logged `HttpRequestData` shows neither the key nor the body.
- Go SDK (0.6.0): `WithIdempotencyKey` sends the header only on the twelve routes that honor it, so a request to any other route is no longer re-sent by `net/http` after a dropped connection.
- Go SDK (0.6.0): an error answer from a proxy reads its own `message` or the status text.
- PHP SDK (0.6.0): an omitted participant list in `approveMembershipRequests` and `rejectMembershipRequests` goes out as `{}`.
- PHP SDK (0.6.0): an error body whose `error` is not a string maps to the SDK's exception instead of raising a `TypeError`.
- Every SDK package ships the MIT license text from SDK 0.6.0.

### Documentation

- The integration docs say `integration_delivery_failures` is written only for failed inbound deliveries.
- The API reference, database design, runbook and glossary describe when the webhook outbox copy is retired after a sweep replay or a redrive, and which rows neither path recovers.
- Document the memory media messages and parked webhook deliveries hold during a media burst, and the settings that limit it.
- The storage migration guide says to check the store size and file count against the import caps before switching backends, and how to re-run an aborted import.
- The README and architecture docs describe the Local/S3 storage backend as the live media store, not a backup target.
- Document how to recover a lost admin API key without revoking the other keys, on source, Compose and Helm installs.
- The webhook runbook documents the ADMIN delivery-failure redrive and no longer says failed deliveries retry on their own.

### Dependencies

- `handlebars` 4.7.9 to 4.7.10, closing two critical advisories in which a crafted template could inject JavaScript into compiled output. It reaches the root tree only through `ts-jest`, so it is dev-only and nothing that ships changes.
- `vitest` 2.1 to 5 in the JavaScript SDK tree, closing its dev-only advisories, and `typescript` 5.9 to 7. Its unit tests now need Node 22.12+; the published package still supports Node 18.
- `@modelcontextprotocol/sdk` 1.30.0 to 1.32.1, closing a high-severity advisory in its OAuth client (GHSA-6qxp-vccf-f47h). It ships in the runtime tree, which uses only the server side.
- `sharp` ^0.35.4 to ^0.35.5, closing a high-severity advisory in its bundled librsvg (GHSA-wq5f-xc86-pv6w). It ships in the runtime tree.
- `@nestjs/*` 11.2.5 to 11.2.7: the WebSocket adapter logs a reply it cannot serialize instead of ending the process, and a plugin upload under an unexpected field name answers `400` instead of `500`.
- `shell-quote` override raised from ^1.10.0 to ^1.11.0, closing a critical command-injection advisory in `quote()` (GHSA-pqg4-j6r4-53mv). It reaches the root tree only through `concurrently`, so it is dev-only.
- `music-metadata` 11.13.0 to 11.16.1, the parser Baileys uses to read an outgoing audio file's duration. It closes two advisories in which a crafted audio file could abort the process or exhaust memory (GHSA-5gfj-9q3v-qfp3, GHSA-8j4c-6x6g-rq3j).
- `proxy-addr` 2.0.7 to 2.0.8, closing a critical advisory in IPv4-mapped IPv6 trust-subnet matching (GHSA-jqcg-44mw-7w3h). It ships through `express`, which OpenWA runs with `trust proxy` off, so no OpenWA behavior changes.
- `source-map-js` 1.2.1 to 1.2.2 in the dashboard tree, validating indexed source-map offsets. It is dev-only.

### Upgrade notes (behavior changes)

- Set `stop_grace_period` (Docker) or `terminationGracePeriodSeconds` (Kubernetes) to at least 75 s if you pinned your own 45 s value, plus the excess of `SHUTDOWN_DELAY_MS` over 3 s and of `WEBHOOK_SHUTDOWN_DRAIN_MS` over 5 s.
- A stop that runs 67 s past the shutdown delay now exits with status 1 instead of being killed (137), which matters if you alert on exit codes.
- A sandboxed plugin's `onDisable` now shares one 10 s cap with all other plugins at shutdown, and a worker still running then dies with the process.
- `docker-compose.dev.yml` now waits up to 75 s on a stuck stop instead of Docker's 10 s default.
- Queue workers now stop taking jobs at shutdown, the ingress worker when it begins and the webhook worker when teardown starts, and each waits at most 10 s for running ones; a job still running then is re-run after the next start, so webhook receivers must deduplicate on `X-OpenWA-Idempotency-Key` and plugin ingress handlers on the delivery id.
- Boot fails on a `PORT` with surrounding whitespace or a whitespace-only `PORT`; remove the padding.
- Boot fails on a `WEBHOOK_SHUTDOWN_DRAIN_MS` that is not a non-negative integer (for example `30s`) instead of silently using 5000.
- Aged undispatched ingress events are dead-lettered instead of deleted; some may already have been delivered, so check before redriving them.
- Java SDK (0.6.0): the request timeout (default 30 s) also bounds the response body; raise it for large media downloads.
- With `OPENWA_DATA_DIR` set, `backup.sh` and `restore.sh` read the default SQLite databases and `./data/...` paths in `./.env` under it; pass a path in the environment to keep it in the working directory.
- A storage import stops at `STORAGE_IMPORT_MAX_TOTAL_BYTES` (default 10 GiB); raise it before importing a larger export.
- ⚠️ **Breaking (API).** Creating or updating an API key with more than 2000 `allowedChats` entries answers `400`; a stored longer list keeps working on the REST routes, but over `/events` a subscribe that would hold more than 4096 rooms (the subscribed events times the key's chat ids, two per phone number) is refused with `TOO_MANY_SUBSCRIPTIONS`, so shorten it.
- ⚠️ **Breaking (API).** `GET /api/search` answers `400` for a `q` over 1000 characters or with more than 32 words (punctuation separates words and a symbol or emoji that stands apart is a word); a whitespace-separated word said again counts once.
- On SQLite, `GET /api/search` leaves `score` out of the hits of a key restricted to sessions or chats, because it is computed over the whole index; the hits stay in relevance order.
- Without an ffmpeg binary (`FFMPEG_PATH`), a Baileys voice note goes out with flat waveform bars instead of its real ones; the official image ships ffmpeg.
- With `DATABASE_SSL=true`, the PostgreSQL certificate is now verified against `DATABASE_HOST` even when it is an IP address (`pg` 8.23.1). A certificate that names only `localhost` stops matching a connection by IP: use the certificate's DNS name as the host or add the IP to its subject alternative names. `DATABASE_SSL_REJECT_UNAUTHORIZED=false` remains the escape hatch.
- The first boot builds three indexes on `messages` (`IDX_messages_session_timestamp_id`, `IDX_messages_session_chat_timestamp_id` and `IDX_messages_session_direction_timestamp_id`) not concurrently, and the table with its indexes grows by about 240 MB per million messages. On PostgreSQL writes to that table wait until the boot migrations commit, after all three builds, and the Helm chart's startup probe (about 295 s) restarts a pod whose boot outlasts it, so on a large table run the migrations first (migration guide, section 14.5) or raise `startupProbe.failureThreshold`.
- ⚠️ **Breaking (API).** Baileys answers `400` for an animated image of more than 500 frames that it has to convert to WebP; an animated WebP is sent unchanged.
- ⚠️ **Breaking (API).** Baileys answers `400` for an `image/svg+xml` sticker, profile picture or group picture, which 0.24.0 accepted; convert it to PNG or WebP before sending.
- New Baileys pairings show `Ubuntu` instead of `OpenWA` as the device name in Linked Devices; set `BAILEYS_BROWSER_NAME=OpenWA` to keep the old name. Linked sessions are unaffected.
- `backup.sh` and `restore.sh` exit with status 2 when `./.env` or `.env.generated` sets a key in a form they cannot parse, or exists and the running user cannot read it; fix the line or the permissions, or pass the key in the environment.
- With `DATABASE_SSL=true`, `backup.sh` now fails against a PostgreSQL server whose certificate the app would reject; trust a private CA through `NODE_EXTRA_CA_CERTS` or `PGSSLROOTCERT`, and give `DATABASE_URL` the host name the certificate carries or set `PGSSLMODE`.
- ⚠️ **Breaking (API).** Baileys answers `400` for a phone number WhatsApp reports as unregistered, where it answered `201`, and `503` when the recipient lookup gets no answer; every send to a phone number without a known LID now makes one lookup first.
- ⚠️ **Breaking (API).** `vote-poll` on whatsapp-web.js answers `400` `POLL_OPTION_NOT_FOUND` when none of the option texts match, where it answered `200` and cleared the vote; an empty `options` list still clears it.
- ⚠️ **Breaking (API).** Once teardown begins, every request except `/api/health`, `/api/health/*`, the dashboard's HTML pages and CORS preflights answers `503` with `Connection: close`, `GET /api/infra/health` included, while a new `/events` handshake is still admitted until the server closes; probe `/api/health/live` for a check that survives teardown.
- A compose file or pod spec of your own that drops all capabilities and starts the container as root must add `KILL` to the `CHOWN`, `DAC_OVERRIDE`, `FOWNER`, `SETGID` and `SETUID` that 0.24.0 shipped, or a stop never reaches the app: it runs out the grace period and exits `137`.
- On Helm, upgrade with `--reset-then-reuse-values` (Helm 3.14 or later) or with `-f values.yaml`: plain `--reuse-values` keeps the 0.24.0 chart defaults (a 45 s grace period and no `KILL`), so every pod stop ends in `SIGKILL`.
- Rolling back to 0.24.0 while webhook outbox rows are in state `queued` strands them: 0.24.0 never replays that state and prunes it after `WEBHOOK_OUTBOX_RETENTION_DAYS` (default 7). The upgrade also deletes duplicate terminal `webhook_delivery_failures` rows, which a rollback does not restore.
- ⚠️ **Breaking (API).** `PUT /api/infra/config` answers `400` for a database or Redis port outside 1-65535, a negative or fractional pool size and a local storage path the app cannot create or write, which it used to store and the next boot refused.
- An `FFMPEG_PATH` wrapper script that reads an environment variable outside `PATH`, `LD_LIBRARY_PATH`, `DYLD_LIBRARY_PATH`, `HOME`, `TMPDIR`, `TEMP`, `TMP`, `LANG`, `LC_ALL` and `SystemRoot` no longer sees it; set what it needs inside the script.

### Security

- Drop a Baileys edit, revoke or reaction from another chat, an edit from the wrong author, or a one-to-one revoke from the other side, aimed at a message still being downloaded, on SQLite too; a contact who knew the id could trigger `message.edited`, `message.revoked` or `message.reaction` for someone else's message while it downloaded.
- Drop a Baileys edit, revoke or reaction that the stored message proves foreign (another chat, or a one-to-one change by the other party), also when the engine's own message store no longer holds the original; a contact who knew the id of a history-synced message, or one older than the newest `BAILEYS_MESSAGE_STORE_LIMIT` messages, could rewrite or erase it.
- Drop a Baileys message that reuses the id of one still being downloaded under another chat or sender, so it cannot take the id or stand in for the original when a later delete is judged.
- Drop the stored copy of a Baileys message that reuses the id of a message the gateway already holds under another chat, sender or direction, and hold an edit, delete or reaction that reads as foreign to that copy until the gateway has settled the message, so the real message's change is no longer ignored as foreign; a reusing message deleted by its sender while it downloads on SQLite, or skipped as ephemeral, is never settled and keeps its copy.
- Baileys: a revoke from the chat of a delivery that reuses the id of a message stored under another chat, or sent by the account in a one-to-one chat, no longer clears that stored message or announces `message.revoked` for it; a contact who knew the id could erase it, on SQLite and PostgreSQL.
- Baileys: a message whose insert lost to the stored row of another message under the same id no longer writes its pending revoke, edit, reaction or ack onto that row; a contact who reused the id could clear, edit or react to a message of another chat.
- Baileys: the REST message delete and edit no longer clear or edit a stored message of another chat that holds the same id; a call naming a chat where a contact had reused the id could reach it.

## [0.24.0] - 2026-10-03

### Added

- `MESSAGE_RETENTION_DAYS` deletes stored messages, and finished bulk batches, older than that many days, at startup and then daily; the default `0` keeps them forever, and a value above 36500 fails the boot.
- `INBOUND_MEDIA_GLOBAL_CONCURRENCY` caps concurrent inbound media downloads across all sessions of one process, on both engines; `0` (default) turns it off, and media that waits past `MEDIA_DOWNLOAD_TIMEOUT_MS` for a slot arrives without its payload (`media.omitted: true`).
- `S3_KEY_PREFIX` sets the key root objects are stored under in the S3 bucket (default `media/`), so deployments with separate databases can share a bucket under prefixes that do not overlap.
- `REDIS_TLS=true` connects the cache, rate limiter, queue and WebSocket fan-out to Redis over TLS, for managed Redis services that require it; a private CA goes in `NODE_EXTRA_CA_CERTS` in the launching environment, not `.env`; the built-in Redis serves plain TCP only.
- `GET /api/metrics` exports event-loop delay (`openwa_event_loop_delay_p99_seconds`, `openwa_event_loop_delay_max_seconds`), unhandled promise rejections by `kind` (`openwa_unhandled_rejections_total`) and, with `QUEUE_ENABLED=true`, webhook and ingress queue job counts by state (`openwa_queue_jobs`).
- Dashboard Webhooks: the create and edit forms set a signing secret (with Generate and Copy) and custom delivery headers, which stay write-only, and refuse a header the gateway sets itself, such as `User-Agent` or `X-OpenWA-*` ([#1723](https://github.com/rmyndharis/OpenWA/issues/1723)). Thanks @xcode-it for the report.
- Dashboard API Keys: create and edit set a key's expiry, allowed IPs, role and, for operator and viewer keys, allowed chats, with each IP or chat line checked inline, and the list shows each key's restrictions ([#1634](https://github.com/rmyndharis/OpenWA/issues/1634)). Thanks @bhavyachopra99 for the report.
- From the next SDK release after 0.5.0, all five SDKs verify a webhook delivery's `X-OpenWA-Signature` against the raw body (`verifyWebhookSignature`, `verify_webhook_signature`, `VerifyWebhookSignature`, `WebhookSignature.verify`, `WebhookSignature::verify`), and the JavaScript, Python, Go and Java SDKs type the delivery body as `WebhookDelivery`.
- From the next SDK release after 0.5.0, all five SDKs' API errors carry the body's error `code`, a retry delay from the body's `retryAfterSeconds` or a `Retry-After` header, and the response headers.
- The Docker image can start as a non-root uid, such as `docker run --user 997:997` or a Kubernetes `runAsUser`, when `/app/data` is writable by it, and stops with an error naming the fix when it is not; the default root start is unchanged.
- Helm chart: a `podSecurityContext` value (empty by default) sets the pod security context; `values.yaml` documents a non-root profile with uid, gid and `fsGroup` 997 and an opt-in `RuntimeDefault` seccomp profile.
- Indonesian (Bahasa Indonesia) dashboard locale, selectable from the language picker. Thanks @qwerty0999999.
- `POST /api/auth/validate` reports `scoped`, true for a key restricted to selected sessions; from the next SDK release after 0.5.0, the JavaScript, Python, Go and Java SDKs' `AuthValidateResponse` carries it.

### Changed

- `POST /api/sessions/:sessionId/messages/send-product` passes the `message:sending` plugin gate with type `product`; a plugin veto answers `400`, and a rewritten `chatId` is ignored.
- `POST /api/integration/instances/:pluginId/:instanceId/redrive` answers `409` for a deleted or disabled instance instead of re-dispatching its dead-lettered rows.
- `POST /api/infra/storage/import` reports a `failed` count and answers `imported: false` when entries failed and none was written.
- The webhook filters contract accepts an empty `conditions` list, which means no filter, as the gateway already did.
- The main (auth/audit) database runs its migration chain at every boot instead of TypeORM synchronize; an existing `main.sqlite` is adopted in place with its rows kept and missing columns added.
- Boot stops with an error naming the migration or column when `main.sqlite` was migrated by a newer release or lost a recorded column to an older one, instead of starting on it; the error points to the restore steps in the docs.
- Setting or clearing a session's egress proxy (`proxyUrl` on `POST /api/sessions`, `PATCH /api/sessions/:sessionId/proxy`) requires an ADMIN key; in the dashboard only admin keys can edit it.
- A valid API key refused by its `allowedSessions` or `allowedIps` gets `403` instead of `401` on REST and `/api/admin/queues`; `401` stays for a missing, unknown, revoked or expired key.
- `GET /api/sessions/:sessionId/contacts/check/:number` and the MCP `ContactCheckNumber` tool require an OPERATOR key.
- A key restricted to selected chats can read stored messages through `GET /api/sessions/:sessionId/messages` on both engines by passing an allowed `chatId`; without `chatId` it gets `403` ([#1634](https://github.com/rmyndharis/OpenWA/issues/1634)). Thanks @bhavyachopra99 for the report.
- A key restricted to selected chats can call `GET /api/sessions/:sessionId/groups`, `GET /api/sessions/:sessionId/contacts` and `GET /api/sessions/:sessionId/labels/:labelId/chats`, which return only its allowed chats; the group and contact lists are filtered before `limit` and `offset` apply ([#1634](https://github.com/rmyndharis/OpenWA/issues/1634)). Thanks @bhavyachopra99 for the report.
- A plugin whose manifest `minOpenWAVersion` is newer than the running OpenWA, or is not a `MAJOR.MINOR.PATCH` version, is refused at install with `400`, and at boot is skipped with a `plugin_load_failed` error log and left out of `GET /api/plugins`.
- The plugin loader logs a warning for `hmac-sha256` ingress routes that declare no `timestampHeader` and for `shared-secret` routes, unless the route sets `dedupOn: "body"`.
- Info-level logs no longer carry third-party chat ids or phone numbers: the whatsapp-web.js per-action lines and the automation reply line moved to `debug`, and the incoming-call line drops the caller's number.
- Baileys: the chat-state cache logs a warning naming `BAILEYS_CHAT_STATE_CACHE_MAX` the first time it evicts a state.
- A built-in PostgreSQL, Redis or MinIO container that runs a different image than the one this release pins logs a warning when OpenWA starts or re-enables it, naming both images and how to recreate it.
- `scripts/backup.sh` adds an `ENGINE-STATE-NOTE` to the archive, and logs a warning, when a whatsapp-web.js profile held a Chromium lock, Baileys state was present, or engine auth files changed during the copy; `scripts/restore.sh` prints it, and `--strict` still refuses only a possibly torn database.
- The Docker image is built on a refreshed `node:22-slim` base image.
- Dashboard: fonts ship in the build instead of loading from Google Fonts, and the CSP no longer allows `fonts.googleapis.com` or `fonts.gstatic.com`, so the Bull Board queue UI at `/api/admin/queues` falls back to system fonts.
- `proxyType` on `POST /api/sessions` is marked deprecated in the OpenAPI contract and, from the next SDK release after 0.5.0, in the JavaScript, Python, Go and Java SDKs; it was always ignored, since the `proxyUrl` scheme selects the proxy protocol.
- Statistics requests no longer write a `sessions:stats` key to Redis that nothing reads.
- Webhook filters and automation rule conditions refuse with `400` a key other than `conditions`, or a condition key other than `field`, `operator`, `value` and `caseSensitive`; such keys were stored and ignored.
- A group create or participant add naming more new contacts than a whole day's cold-reachout allowance answers `400` naming the batch size to split into, instead of a `429` whose `retryAfterSeconds` never lets it through.
- `POST /api/sessions` refuses a `config.maxReconnectAttempts` outside 0 to 20, a `config.reconnectBaseDelay` outside 1000 to 300000 ms or a non-boolean `config.autoRejectCalls` with `400`, as `PATCH /api/sessions/:sessionId/config` does, instead of storing it and clamping it at start.
- `GET /api/settings` reports `notifications.webhookAlerts` as `false`, since there is no webhook alert feature.
- The Docker image build fails when a Baileys upgrade moves `lib/Socket/chats.js` or `lib/Socket/newsletter.js`, instead of shipping without the app-state or channel-create patch.

### Fixed

- A plugin `configUi` editor receives the dashboard language as `locale` in `config:value`, and the `schema` it gets carries field titles and descriptions localized from the manifest `i18n` block, as the generated form already showed. Thanks @probably-ABHINAV, and @TreIngenia for the proposal.
- whatsapp-web.js: `GET /api/sessions/:sessionId/contacts` no longer fails with `500` when WhatsApp Web cannot read one contact (`getAlternateUserWid - Invalid get call using deviceWid`). That contact is skipped and counted in a warning, and the rest of the list is returned; when no unblocked contact, or no contact with a readable id, is left, the route answers `500` naming the counts and the first error ([#1720](https://github.com/rmyndharis/OpenWA/issues/1720)). Thanks @onepay-ye for the report.
- `PUT /api/sessions/:sessionId/presence` is re-applied once each time the engine's connection opens, so an `available: false` survives a Baileys transient reconnect instead of being replaced by the connect-time announcement. It is still dropped when the gateway replaces the engine. On Baileys the route answers `409` while the account push name has not synced, where it answered `200` and sent nothing. Thanks @gabrielmmoraes1999.
- The container no longer crash-loops at start when `/app/data` is a bind mount that refuses to change a symlink's owner, such as Docker Desktop file sharing: the entrypoint re-owns `/app/data` without touching or following symlinks, so a Chromium lock left by an unclean stop, under any session path, no longer stops it. Thanks @Nexiler for the report.
- whatsapp-web.js: `GET /api/sessions/:sessionId/contacts`, `GET /api/sessions/:sessionId/chats` and `GET /api/sessions/:sessionId/groups` answer `503` instead of `500` when the read outruns the Puppeteer protocol timeout.
- whatsapp-web.js: a forward no longer reports the id of another message sent to the same chat in the same second.
- whatsapp-web.js: inbound media downloads work again on current WhatsApp Web builds, where media the page had not downloaded before arrived as the `omitted` marker and the media route answered `404` ([#1739](https://github.com/rmyndharis/OpenWA/issues/1739)). Thanks @orezraey for the report.
- whatsapp-web.js: an inbound media download whose caller already gave up is skipped, so messages that arrive after a burst keep their media.
- whatsapp-web.js: a document sent from a URL without a filename is named after the percent-decoded URL basename.
- whatsapp-web.js: listing chats or groups on a large account no longer blocks the page long enough for the liveness watchdog to disconnect a healthy session ([#1501](https://github.com/rmyndharis/OpenWA/issues/1501)).
- whatsapp-web.js: `GET /api/sessions/:sessionId/contacts` no longer lists one contact twice and leaves another out when the contact list changes while it is being read.
- whatsapp-web.js: a send or status post that WhatsApp Web throws on inside the page answers `500` with `code: ENGINE_PAGE_ERROR`, a `pageError` carrying the thrown `name` and `message`, and the WhatsApp Web `build` when the page reports it, instead of a bare `Internal server error`; the error message names the build too, so the `message:failed` hook and bulk batch results carry it.
- whatsapp-web.js: a group write that hits a dead browser page reports the session disconnected so it reconnects; the subject, description, settings and picture writes and the invite-code read answer `503` instead of `500`, as does any group write whose group lookup finds the page dead.
- whatsapp-web.js: a `WWEBJS_ONBOARDING_CONTINUE_LABELS` label copied from the `onboarding_dialog_unrecognized` warning now matches a button whose text spans several elements or lines or holds a non-breaking space ([#1679](https://github.com/rmyndharis/OpenWA/issues/1679)). Thanks @DavidgFernandes for the report.
- whatsapp-web.js: the pinned WhatsApp Web build's HTML is downloaded with a 10 s limit before the browser starts; when it cannot be downloaded or is not a WhatsApp Web page, the session starts unpinned with a `web_version_html_unavailable` warning instead of hanging or silently loading the live build.
- whatsapp-web.js: a session restored from saved credentials that stays `authenticating` for 90 s is marked `failed` with its credentials kept, instead of having them deleted.
- whatsapp-web.js: an engine config saved with `PUT /api/plugins/whatsapp-web.js/config` whose `puppeteer` object has no `args` launches Chromium with the four default flags (including `--disable-dev-shm-usage`) and `--lang=en-US`, instead of only `--no-sandbox` and `--disable-setuid-sandbox`.
- Baileys: poll votes, in-chat pins, keep-in-chat toggles, album headers, encrypted reactions, event RSVPs, event edits and encrypted comments no longer arrive as empty `unknown` messages on the live or history path ([#1568](https://github.com/rmyndharis/OpenWA/issues/1568)). Thanks @berodcdev for the report.
- Baileys: a message received through a sender's broadcast list is filed under the sender's chat, as WhatsApp lists it: `chatId`, `from` and `author` name the sender and `kind` is `individual`.
- Baileys: round video notes arrive as `video` messages with their media, quote and mentions instead of empty `unknown` messages.
- Baileys: a connection that keeps dropping within 5 minutes of its previous drop keeps backing off (1 s up to 60 s) and raises `session.reconnect_loop`, instead of redialing every 1 to 2 s.
- Baileys: history sync no longer clears a chat's stored pin, archive and mute state ([#1724](https://github.com/rmyndharis/OpenWA/issues/1724)). Thanks @gLeW7 for the report.
- Baileys: after a start, a full chat-state cache evicts the oldest pin, archive or mute state first instead of the most recently changed one, which the next chat list showed as cleared ([#1724](https://github.com/rmyndharis/OpenWA/issues/1724)). Thanks @gLeW7 for the report.
- Baileys: `GET /api/sessions/:sessionId/chats` lists a contact known by both phone number and lid once instead of twice, with the newest message under either id and the unread count of the more recently active record ([#1724](https://github.com/rmyndharis/OpenWA/issues/1724)). Thanks @gLeW7 for the report.
- Baileys: a pin, archive or mute WhatsApp syncs under a contact's lid shows on that contact's chat in `GET /api/sessions/:sessionId/chats` and survives a restart, and a later change under either id wins ([#1724](https://github.com/rmyndharis/OpenWA/issues/1724)). Thanks @gLeW7 for the report.
- Baileys: right after a restart, `GET /api/sessions/:sessionId/chats` lists each chat with a stored archive, pin or mute state, up to `BAILEYS_CHAT_STATE_CACHE_MAX`, instead of leaving it out until its next message.
- Baileys: `GET /api/sessions/:sessionId/chats` no longer runs one database query per chat with no stored archive, pin or mute state, after a start or once chats outnumber `BAILEYS_CHAT_STATE_CACHE_MAX`, while the stored states themselves fit in that cache.
- Baileys: `GET /api/sessions/:sessionId/contacts/:contactId/phone` and the inbound `senderPhone` read an `@lid`'s stored mapping, then Baileys' key store, when the in-memory cache misses, instead of answering `null`; with `RESOLVE_LID_TO_PHONE=true` that `null` was also written over the stored mapping.
- Baileys: with `RESOLVE_LID_TO_PHONE=true`, an incoming `@lid` sender that nothing maps to a phone is looked up again at most once a minute instead of being recorded as having none.
- Baileys: a status or broadcast-list message maps its sender's lid to the sender's phone number instead of to `status` or the list id.
- Baileys: session auth files are written atomically, and a `creds.json` that does not parse, including an empty or `null` file, is moved with the session's key files into a `corrupt-<ms>-<suffix>/` folder in its auth directory and logged as an error before the new QR link, instead of being silently replaced.
- Baileys: storing a message no longer sorts the session's stored messages to enforce `BAILEYS_MESSAGE_STORE_LIMIT`; a new `(sessionId, createdAt, id)` index serves the trim.
- A session that drops shortly after reaching READY keeps backing off and raises `session.reconnect_loop` on schedule, instead of retrying at the base delay forever; time the engine spends reconnecting on its own, as Baileys does, no longer counts as READY.
- A session that kept failing to reconnect for about 84 hours no longer falls from the 5-minute backoff cap to a retry every 5 seconds.
- A stop that answers `502` `SESSION_STOP_INCOMPLETE` releases the session claim, so another node's takeover no longer restarts the stopped session.
- A node that adopts a session no longer marks FAILED the bulk batches it started itself while the adopted engine was still initializing, or a batch that finished while the reap was reading it.
- When a stop and start, or a reconnect, replaces an engine that is still starting, the old start's timeout or failure no longer untracks or tears down the new engine, or marks the session `disconnected` or `failed`.
- An engine whose graceful shutdown fails is force-killed instead of left running with no handle when its node loses the session's claim, `POST /api/infra/import-data` stops orphan engines, or a stop or delete retires a start or reconnect.
- With `AUTO_START_SESSIONS=true`, a session stopped with `POST /api/sessions/:sessionId/stop` or `POST /api/sessions/:sessionId/force-kill` stays down across restarts and is not adopted by another node until `POST /api/sessions/:sessionId/start`; a stop, delete or force-kill whose session read fails records no stop.
- Two gateway processes sharing one `NODE_ID` (by default the hostname, as with host networking or pm2 cluster mode) log a `duplicate_node_id` error while either holds a session; give each process its own `NODE_ID`.
- An inbound message, or one the account sent outside the API, is inserted once more after a transient database error (a SQLite lock, a dropped connection, a PostgreSQL pool timeout or connection limit), instead of reaching webhooks with no stored row.
- Messages in one chat are stored, emitted over the WebSocket and handed to webhook dispatch in arrival order, even when a plugin's `message:received` or `message:sent` handler is slower on an earlier one. Webhook deliveries themselves can still arrive out of order.
- A delivery ack, reaction, edit or deletion that arrives before its message is stored is applied once the message is stored.
- A message deleted for everyone before it is stored no longer goes out as `message.received` or `message.sent` with its deleted content after `message.revoked`; one deleted through `POST /api/sessions/:sessionId/messages/delete` in that window goes out as `revoked` with an empty body, and one edited in that window with the edited body, to automation rules too.
- The lid-to-phone cache no longer keeps an empty reverse entry for every phone it evicted or re-mapped, so its memory stays within the cache bound.
- A lid-to-phone mapping restored by `POST /api/infra/import-data` resolves even when the store's reload after the import fails, instead of staying unresolved until a restart.
- Webhook custom header values with characters outside Latin-1 are rejected with `400`; they were accepted and made every delivery to that webhook fail.
- The webhook outbox replay no longer delivers an event the webhook has since been unsubscribed from.
- A webhook delivery that succeeds removes the delivery-failure rows filed under its idempotency key, so an event the outbox replay delivers after a shed or shutdown refusal is no longer listed as lost.
- The delivery-failure row of a shed or shutdown-refused webhook delivery takes the reason its replay failed with, and the attempt count once the replay was sent.
- The `openwa_webhook_delivery_failures_total` help text and the metrics reference say it also counts webhook deliveries that were never sent.
- `POST /api/sessions/:sessionId/webhooks/:id/test` sends a fresh `X-OpenWA-Idempotency-Key` on every call, so a deduplicating receiver runs each test.
- Webhook custom headers whose names differ only in case are rejected with `400`, and a custom `User-Agent` in any spelling is dropped at delivery; the HTTP client joined such names into one comma-separated value.
- With the queue off, each webhook retry, and a first attempt that waited behind the `WEBHOOK_DEGRADED_SESSION_CONCURRENCY` cap, re-reads the webhook: it uses the current URL, headers and secret, and stops without a delivery-failure row once the webhook is deleted, disabled or unsubscribed from the event.
- With the queue off, webhook retries back off exponentially from `WEBHOOK_RETRY_DELAY`, doubling per retry, as documented; they backed off linearly.
- A failing webhook receiver no longer takes every delivery slot for new work: once a webhook's last attempt has failed, a session's further deliveries to its failing webhooks run at most `WEBHOOK_DEGRADED_SESSION_CONCURRENCY` at a time per node, by default a quarter of `WEBHOOK_WORKER_CONCURRENCY`, or of `WEBHOOK_DISPATCH_CONCURRENCY` with the queue off; deliveries already admitted when it fails are not capped.
- With the queue off, a webhook retry waiting out its backoff no longer holds a delivery slot.
- A WebSocket `message` frame with no payload answers `INVALID_MESSAGE` instead of a generic exception.
- On PostgreSQL, boot no longer runs FTS schema DDL when the `body_ts` column and its index already exist, so a restart no longer queues every read and write on `messages` behind the open ones.
- Two plugins with the same instance id no longer serialize each other's ingress deliveries.
- A sandboxed plugin whose worker stays blocked after a hook, webhook or search call times out is stopped and set to `ERROR`, instead of making every later event wait out the 5 s hook timeout; a worker that answered while the gateway's own event loop stalled is kept.
- Storage file count, export and import answer `503` when `STORAGE_TYPE=s3` and the bucket has not been reachable since boot, instead of silently using the local fallback directory; after that, an outage answers `500`, or `imported: false` for the import.
- With `STORAGE_TYPE=s3`, a bucket still missing when S3 becomes reachable after boot is now created, instead of leaving storage on the local fallback until a restart.
- Built-in S3 storage (the compose `minio` and `full` profiles and the Dashboard > Infrastructure built-in option) runs `pgsty/silo`, a maintained MinIO fork pinned by release tag and digest, because `minio/minio` can no longer be pulled ([#1729](https://github.com/rmyndharis/OpenWA/issues/1729)).
- A built-in PostgreSQL, Redis or MinIO container is created from the image already on the host instead of pulling it every time, so it still starts when the registry is unreachable.
- `POST /api/infra/import-data` retires the plugin bindings of instances the restored backup drops or disables and re-applies the restored ones, so a dropped session-scoped instance no longer keeps receiving message hooks with its old endpoint and credentials.
- `POST /api/infra/import-data` re-keys `chat_states` rows from a backup taken before 0.23.5, so their mute, archive and pin state is read again.
- `POST /api/infra/import-data` applies the 0.24.0 cleanup to the rows it restores: revoked messages lose their media, quote and reactions, and lid mappings stored with `status` or a broadcast-list id as the phone are dropped.
- Concurrent group creates and participant adds can no longer together exceed the send-pacing cold-reachout daily allowance, and a create or add whose outcome is unknown, such as a timeout, stays charged, while one that WhatsApp rate-limited is refunded.
- `GET /api/sessions/:sessionId/contacts/profile-pictures` answers `409` when the engine is not ready, instead of `200` with every picture null.
- Listing messages (`GET /api/sessions/:sessionId/messages` and the `MessageList` MCP tool) reads a page in size-bounded chunks, so a page of large inline media no longer holds every payload in memory at once.
- `GET /api/infra/export-data` reads stored messages and bulk batches in size-bounded chunks, so an export no longer holds every inline media payload in memory before the inline media budget drops the ones that do not fit.
- Listing one chat's messages (`GET /api/sessions/:sessionId/messages?chatId=`) and counting its `total` no longer scan the whole session's history; a new `(sessionId, chatId, createdAt)` index serves them.
- `POST /api/sessions/:sessionId/messages/send-product` answers `400` for an empty `chatId` or `productId`, a `productId` over 255 characters or a `body` over 4096 characters.
- The received-status purge deletes expired statuses in batches, so a backlog after downtime no longer makes every purge fail while the table keeps growing.
- The received-status and `CHAT_MEDIA_ARCHIVE_TTL_DAYS` purges no longer stall behind files they cannot delete, and an S3 delete that never answers is abandoned after 30 s.
- SQLite writes wait up to 30 s for an online `scripts/backup.sh` copy to finish, instead of failing after 5 s; the gateway does not serve requests while a write waits.
- A timed-out media conversion kills ffmpeg's whole process group and releases its stderr pipe at once, so an `FFMPEG_PATH` wrapper script that does not `exec` ffmpeg no longer leaves it running outside the conversion limit, and conversions still running when the gateway exits are killed.
- Statistics requests and metrics scrapes that arrive while the statistics memo is empty or expired share one database aggregation instead of each running their own.
- An `api_key_auth_failed` audit row for a revoked or expired API key, or one refused by its `allowedIps` or `allowedSessions`, names that key on REST, `/api/admin/queues`, `GET /api/health` and MCP; it recorded only the client IP.
- The `api_key_created` audit row records the new key's allowed IPs, sessions and chats and its expiry, as `api_key_updated` already does.
- The OpenAPI contract declares `401` and `403` on every operation that takes an API key and gives each documented error response an `ErrorResponse` body schema.
- `SEARCH_LIMIT_MAX`, `INGRESS_MAX_ATTEMPTS`, `INGRESS_RETRY_DELAY_MS`, `WEBHOOK_WORKER_CONCURRENCY`, `INGRESS_WORKER_CONCURRENCY`, `REDIS_CACHE_DB` and `SSRF_DNS_TIMEOUT_MS` are validated at boot; a typo no longer falls back to the default in silence, and a negative or fractional `SEARCH_LIMIT_MAX` no longer reaches the search provider.
- An invalid environment value stops the boot before the storage root is created or the built-in PostgreSQL container is started, and is logged once instead of twice.
- Nest framework log lines, including the stack of an unhandled `500`, and the modules that logged through Nest's own logger now follow `LOG_LEVEL` and `LOG_FORMAT` and carry the request id; their debug lines printed at every level.
- `docker-compose.dev.yml` no longer pins `QUEUE_ENABLED=false`, so enabling the queue in Dashboard > Infrastructure takes effect on the Quick Start stack.
- `docker-compose.yml` and `docker-compose.dev.yml` forward `REDIS_CACHE_DB` from `.env`; it never reached the container, so the cache stayed on Redis database 1.
- `docker-compose.yml` checks the API container with `curl` against `/api/health/ready`, like the image and `docker-compose.dev.yml`, instead of a `node -e` one-liner.
- The container entrypoint re-owns only the paths under `/app/data` that `openwa` does not already own, so a restart no longer rewrites the metadata of every session, media and plugin file.
- Helm chart: the startup, liveness and readiness probes time out after 5 s instead of the kubelet's 1 s, and liveness allows 6 consecutive failures instead of 3, so a CPU-throttled pod is not restarted over a slow answer.
- PHP SDK (next SDK release after 0.5.0): `sessions->create()` sends an empty `config` as `{}`; it sent `[]`, which the gateway rejected with `400`.
- Java SDK (next SDK release after 0.5.0): a response enum value newer than the SDK decodes to the enum's `UNKNOWN` constant instead of `null`, except for `WebhookEvent`, `ProxyType` and `MessageDirection`, which requests also carry.
- Dashboard Plugins: the config editor frame and the uninstall toast use the localized plugin name.
- Dashboard: the restart dialog shows the server's reason when a restart is refused, says the outcome is unknown when a reverse proxy answers `502`, `504` or `520` to `527` without a gateway error code, and lists built-in services that failed to start or stop instead of reloading over them; its progress bar follows the server's estimated restart time, its failure message no longer claims a 30-second wait, and leaving the page stops its polling and reload.
- Dashboard: the WebSocket dials only the origin of `VITE_WS_URL`, else of `VITE_API_URL`, so a split-origin build reaches the API and a trailing slash or path no longer breaks live events.
- Dashboard: Safari's `Load failed` collapses into the single connection-lost toast.
- Dashboard Message Tester: bulk progress polling stops and shows the server's message when the batch answers `404` or `403`.
- Dashboard: the home page loads the analytics charts and `GET /api/stats/overview` only for an admin key without a session restriction and `GET /api/webhooks` only for an operator or admin key, so other keys no longer download the chart bundle or add refused requests to the audit log.
- Dashboard: the Infrastructure backup hint says webhook signing secrets, custom webhook headers and proxy credentials are left out of the data export, and that integration instance secrets and settings are included in plaintext.
- Dashboard Webhooks: Create and Save stay disabled while the URL is blank, no event is selected, a filter condition has no value or the filters exceed the gateway's limits of 20 conditions, 100 values per condition and 1000 characters of text, with a hint, and a double click on Save sends one update.
- Dashboard API Keys: an expired key is listed as Expired instead of Active, Create stays disabled for a name shorter than 3 or longer than 100 characters, counted as the gateway counts them, and at exactly 768 px wide a key card no longer shows a stray Last Used date above its name.
- Dashboard: the Headless Mode, Session Data Path, Browser Arguments and Storage Path fields show the environment-pin note when a variable supplies them, and `GET /api/infra/status` lists `PUPPETEER_HEADLESS`, `SESSION_DATA_PATH`, `PUPPETEER_ARGS` and `STORAGE_LOCAL_PATH` in `envPinned`.
- A release tag with any `-` suffix is marked prerelease on GitHub as well, so it can no longer become the release the update check reads as latest.
- The release workflow deletes the GHCR staging image version only when promote never ran, so a stale registry read can no longer unpublish the release tags.
- The `ghcr.io/rmyndharis/openwa:main` image tag moves only after the image passes the CI smoke tests and only while its commit is still the head of `main`, so overlapping merges can no longer leave it on an older build.
- Revoking, deleting or setting an expiry on an admin API key answers `409` unless another active, unexpired admin key with no session or chat restriction lasts at least as long, so admin access can no longer run out when the remaining key expires; pushing an existing expiry later is still allowed.
- Revoking, deleting or restricting an API key can no longer leave no usable unrestricted admin key when a concurrent update made it the last one.
- API key usage counts no longer lose uses when two requests land at the same stats window boundary.
- Updating a webhook re-checks its URL only when the URL changes, so a webhook whose host no longer resolves or is now blocked can still be deactivated or re-filtered.
- Webhook create and update answer `400` for a URL longer than 2048 characters instead of `500` on PostgreSQL.
- With `WEBHOOK_SSRF_PROTECT=false`, webhook create and update answer `400` for a URL that is not an absolute `http://` or `https://` URL instead of storing one that fails every delivery.
- `POST /api/sessions/:sessionId/status/send-text` answers `400` for an empty or whitespace-only text instead of posting a blank status.
- A template or automation rule name, a webhook URL or signing secret, or a session proxy URL longer than its column in code points, such as one of emoji with variation selectors, is refused with `400` instead of failing with `500` on PostgreSQL.
- An API key name is bounded at 100 code points like the other name fields, so a longer one, such as one of emoji with variation selectors, is refused with `400` instead of being stored as given.
- `POST /api/sessions/:sessionId/messages/send-bulk` answers `429` instead of `400` when the node already runs `BULK_MAX_CONCURRENT_BATCHES` batches, so clients retry it.
- A bulk batch whose run failed before processing started, or whose process died first, ends `FAILED` instead of staying `PENDING`, a run that fails partway keeps the results of the items it sent, and batches failed by the startup or takeover reap report `completedAt`.
- Starting or stopping a session whose node's lease lapsed, with `POST /api/sessions/:sessionId/start` or `POST /api/sessions/:sessionId/stop`, fails that node's unfinished bulk batches, as the takeover sweep does; before, they stayed `PENDING` or `PROCESSING` until a node restarted.
- A bulk batch failed by the node that took over its session stays `FAILED`: a node still running it stops at its next progress save and records only the items it sent, instead of writing its own outcome over it.
- A bulk batch cancelled from another node just as its run finishes keeps the run's results, and its counters no longer report items that were delivered as cancelled.
- A node that shuts down marks its unfinished bulk batches `FAILED`, instead of leaving them `PENDING` or `PROCESSING` until the node that next starts the session restarts.
- A running bulk batch saves its progress after every item, so batch status and a cancel answer are no longer up to nine items behind, and a cancel from another node stops the run at the next item.
- `SEND_PACING_COLD_DAILY_CAP=0` or `off` turns the cold-reachout cap off; a blank value set in the container environment could not, because the boot drops blank container variables.
- A session stopped while it was starting or reconnecting no longer reads `initializing` until the next restart.
- A stop and start issued while a reconnect was still tearing down the old engine no longer leaves a second engine running on the same account.
- Stop, logout, force-kill and delete no longer fail with `500` when the session's pending `initializing` status write hit a database error.
- `POST /api/sessions/:sessionId/force-kill` answers `502` with `code: SESSION_FORCE_KILL_INCOMPLETE` when the engine could not be killed, instead of reporting a clean kill; the session is still marked `disconnected`, and the dashboard shows the gateway's advice to restart the node.
- A session stopped or restarted during a lease heartbeat is no longer reported as a lost lease, which could tear down its restarting engine.
- A WhatsApp restriction imposed again after the previous one expired raises `session.restriction` again, with its WebSocket event and audit row.
- Engines write session credentials under `SESSION_DATA_PATH` or `BAILEYS_AUTH_DIR` even when an engine config saved with `PUT /api/plugins/:id/config` names another path, so the owner-only permissions and the session-delete purge cover them.
- A WebSocket client that subscribes as soon as it connects is no longer disconnected with `API key is no longer valid` while its handshake is still being checked.
- A WebSocket `unsubscribe` frame without a `sessionId` answers `INVALID_SESSION` instead of a success that did nothing.
- During a Redis outage, WebSocket event broadcasts through the Redis adapter no longer each log an unhandled promise rejection.
- Request bodies refused before they are parsed (malformed JSON `400`, oversized `413`, budget `503`, compressed `415`) carry the CORS, security and `X-Request-ID` headers, so a browser client on an allowed origin can read them.
- A request body declared larger than the in-flight body budget, the caller's share or the unkeyed pool answers `413` without `Retry-After` instead of a retryable `503`.
- Boot validates `PLUGIN_DOWNLOAD_MAX_BYTES`, `PLUGIN_STORAGE_MAX_BYTES`, `PLUGIN_CAP_TIMEOUT_MS`, `TEMPLATE_RENDER_MAX_CHARS`, `STORAGE_IMPORT_MAX_BYTES`, `STORAGE_IMPORT_MAX_ENTRIES`, `STORAGE_LIST_MAX_FILES`, `BAILEYS_MESSAGE_STORE_LIMIT`, `SHUTDOWN_DELAY_MS` and the webhook and ingress retention days as positive integers (non-negative for `SHUTDOWN_DELAY_MS`, any integer for the retention days); a unit suffix such as `5mb` or `30s` was read as its leading digits.
- Boot refuses `0` for `RATE_LIMIT_SHORT_TTL`, `RATE_LIMIT_MEDIUM_TTL`, `RATE_LIMIT_LONG_TTL` and `INGRESS_INSTANCE_TTL`, which turned that rate-limit tier off.
- Boot refuses a retention window above 36500 days for audit logs, archived chat media, webhook delivery failures, the webhook outbox, ingress dead letters and ingress dedup; on SQLite such a value deleted every row.
- Boot refuses a timer value past Node's 2147483647 ms limit, including `SSRF_DNS_TIMEOUT_MS` and the PostgreSQL connection and idle timeouts, a quarter of it for `PLUGIN_CAP_TIMEOUT_MS` and an eighth for `WEBHOOK_RETRY_DELAY`; Node fired such timers after 1 ms. A `DATABASE_STATEMENT_TIMEOUT_MS` past that limit, which PostgreSQL refused on every connection, is refused too.
- Boot accepts only `true` or `false` for `CSP_UPGRADE_INSECURE_REQUESTS`, `ENABLE_SWAGGER`, `VALIDATION_ERROR_DETAIL`, `PLUGIN_INSTALL_REQUIRE_PIN` and `WEBHOOK_SSRF_REDIRECTS`; another spelling silently fell back to the default.
- First boot no longer logs a spurious chmod `ENOENT` warning when it creates `data/.env.generated` or the bootstrap key file.
- A PostgreSQL connection dropped while boot waits for or holds the migration lock no longer crashes the process; the boot is retried.
- Startup no longer logs a `LegacyRouteConverter` warning for `/api/*`.
- MCP no longer logs an info line on every request, and logs a tool call refused with a `4xx` as a one-line warning instead of an error with a stack.
- Video conversion no longer fails on an odd-width input such as a GIF, and fits its output inside 1280x720, or 720x1280 for portrait, so square and 4:3 inputs also stay within the H.264 level older Android clients play.
- Media conversion answers `503` instead of `400` when ffmpeg cannot be started, and a failed ffmpeg availability check is retried on the next call instead of disabling conversion until a restart.
- Video conversion caps the frame rate at 30 fps, so a 60 fps clip no longer comes out above the H.264 level its file declares.
- A plugin search provider's fractional `tookMs`, `total` or hit `timestamp` is returned as a whole number, so the Go and Java SDKs can decode the search reply.
- `GET /api/infra/export-data` and `POST /api/infra/import-data` answer `409` while the other runs; on SQLite an export taken during an import could archive a half-restored database.
- A data export taken while a session is being created no longer produces a backup whose restore rolls back on an orphaned child row.
- A storage export fails with `500` when a listed file cannot be read or the S3 bucket is gone, instead of reporting success with a partial archive, and a failed export no longer leaves its partial archive in `data/exports`.
- A storage import skips directory and link entries and strips a leading `./` from entry names, so an archive built with `tar -C media .` no longer writes empty files over media.
- A storage import that aborts partway is recorded in the audit log with the number of entries it wrote before the abort.
- Ingress routes answer `415` for a body whose `Content-Type` is not `application/json` or `application/x-www-form-urlencoded`, instead of accepting it as empty and dropping later deliveries as duplicates.
- Deleting or disabling a session-wide (wildcard) integration instance no longer silences enabled instances bound to specific sessions until a restart.
- Plugin install from a URL accepts single-label and underscore hosts, so a host listed in `SSRF_ALLOWED_HOSTS` is no longer refused with `400`.
- The plugin catalog offers a final release as an update over an installed prerelease of the same version.
- A plugin manifest whose `permissions`, `sessions`, `hooks`, `net.allow` or `net.allowConfigHosts` is not a list of strings is refused at install and boot instead of being matched by substring.
- A plugin `ctx.net.fetch(url, null)` call no longer holds one of the 16 process-wide plugin fetch slots forever.
- A sandboxed plugin that posts a malformed message, such as a log line with an unknown level, no longer crashes the gateway process.
- A sandboxed plugin whose hook result or log metadata cannot be cloned no longer crashes its worker or sets the plugin to `ERROR`, and an error log keeps its error text, also when its metadata is too large to relay or cannot be serialized.
- A sandboxed plugin's capability call with an argument that cannot be cloned no longer leaves a pending call behind for the life of its worker.
- Plugin storage `list()` in a package directory no longer reports the plugin's own JSON files as keys, which a clear-all loop could delete.
- Uninstalling a plugin removes its copy in the legacy `./plugins` directory, including one that failed to load or that `./data/plugins` also holds, so it no longer comes back after a restart.
- A plugin handover state other than `bot`, `human` or `closed` is refused instead of being stored with no effect.
- A built-in PostgreSQL, Redis or MinIO container that fails to start reports a create or start failure instead of telling the operator to use `docker-compose`.
- `docker-compose.yml` no longer bind-mounts itself into `openwa-api`, which nothing read and which left an empty `docker-compose.yml` directory when the stack ran from a renamed compose file.
- `scripts/backup.sh` no longer fails when the app deletes or renames a file during an online copy, on hosts in any language; it logs the torn copy and goes on, while a permission or disk-full error still fails the run.
- `scripts/backup.sh` warns about a missing Baileys auth directory when Baileys was selected in the dashboard.
- `scripts/backup.sh` and `scripts/restore.sh` use the built-in default for a key left blank in `./.env`, and read a quoted value or one followed by a comment, as the app does, instead of the value in `data/.env.generated`; a quoted value followed by a comment, even one ending in a quote, gets a warning and the default.
- `scripts/backup.sh` no longer fails with `database is locked` while the gateway writes to its SQLite databases, or deletes a complete archive as missing its databases when the archive holds thousands of files.
- The OpenAPI contract declares the `400`, `404`, `409`, `429`, `502` and `504` responses the API key, integration instance, plugin, session, stats, webhook, bulk send, force-kill and data export routes return, the `400` of every route that takes a body and of the channel, contact, group, label, chat history and reaction routes for a session that is not started, the `413` of an oversized plugin upload and the `503` of `GET /api/health/ready` while the node drains; it marks `expiresAt: null` as clearing an API key's expiry and the chat presence read's `200` body as nullable.
- The OpenAPI contract says a Baileys group or channel `503` can also mean WhatsApp rate-limited or timed out the request, and declares the `503` of group and channel create.
- The OpenAPI contract publishes the bounds the server enforces on API key names, session `proxyUrl`, the pairing-code `phoneNumber`, integration instance fields, channel descriptions, contact first names, mentions, poll options, bulk messages, media filenames, custom preview URLs, the call-link `startTime`, the chat `muteUntil` and the search `limit` and `offset`.
- Two concurrent creates of one integration instance id answer `201` and `409` instead of both succeeding with only the last secret valid, a `PATCH` racing a delete or a secret regeneration no longer re-creates the instance or restores the old secret, and a `PATCH` or regeneration of an instance deleted mid-request answers `404`.
- An ingress delivery replayed by the reconciler, or redriven from a dead-letter row the reconciler wrote, keeps its HTTP method instead of arriving as `POST`.
- A queued ingress delivery whose dead-letter row cannot be written, such as during a database outage, is queued again and retried instead of lost; while that copy is pending, the ingress reconciler neither replays nor dead-letters it.
- A webhook update racing a delete answers `404` instead of re-creating the deleted webhook, and an update no longer reverts fields it did not set.
- A stored webhook whose `events` or `filters` is malformed, such as one from a hand-edited backup, is skipped on its own instead of stopping delivery to every webhook of its session or failing the outbox replay, and `POST /api/infra/import-data` refuses to restore one. One whose `filters.conditions` is not a list no longer receives every subscribed event unfiltered.
- A stored automation rule whose `conditions` is malformed, such as one from a hand-edited backup, is skipped on its own instead of stopping every rule of its session from replying, and `POST /api/infra/import-data` refuses to restore one. One whose `conditions.conditions` is not a list no longer replies to every inbound message.
- `POST /api/infra/import-data` restores an automation rule whose `conditions`, or a queued webhook delivery whose `payload`, is a JSON object rather than a string, as it does a webhook's `filters`, instead of rolling back on SQLite.
- Two `presence.update` events for one group in the same millisecond get distinct idempotency keys, so a deduplicating receiver no longer drops the second.
- Parallel sends can no longer together exceed the send-pacing daily and cold-reachout caps, and an edit is checked against the caps without being counted as a send; a refusal caused only by sends still in flight, including one for a group create or participant add, carries a `retryAfterSeconds` of 10 or less.
- Overlapping `PATCH /api/sessions/:sessionId/config` requests no longer drop each other's keys; one that keeps losing the race answers `409`.
- `MAX_CONCURRENT_SESSIONS` counts a session waiting to relaunch after a failed reconnect, so another start can no longer run one engine over the cap, and a start the cap refuses, from a takeover, boot auto-start or `POST /api/sessions/:sessionId/start`, including either of two concurrent starts for the last slot, leaves a lapsed session for a peer with room instead of down and reporting the dead node's status.
- A failed reconnect attempt no longer arms another attempt that tears down the next attempt's engine, which repeated until the session ended `failed`.
- A failed write of an engine-reported session status, such as on a disconnect or when reconnects run out, is logged as a warning instead of raising an unhandled promise rejection.
- `POST /api/infra/import-data` with `stopOrphans: true` refuses a backup with no rows, or with a session, webhook, automation-rule or template row it would reject, before stopping any engine, where it stopped the running sessions missing from the backup first.
- A stop, a force-kill that finds a running engine to kill, or a `stopOrphans` data import that lands while a start of the same session is still waiting makes that start launch nothing (`POST /api/sessions/:sessionId/start` answers `409`), instead of starting the session it took down or removed.
- On a multi-node deployment, a stop, logout or force-kill that finishes while a start of the same session is still claiming it no longer releases that start's claim, which let its engine be torn down as a lost lease and a peer start the session a second time.
- A full-replace `POST /api/infra/import-data` treats a session waiting to relaunch after a failed reconnect as a running engine, instead of deleting it while its relaunch is pending.
- Dashboard Infrastructure: saves are no longer refused with `400` when external PostgreSQL or S3 credentials come from the project `.env` or use the legacy `S3_ACCESS_KEY` and `S3_SECRET_KEY` names, and the config read no longer reports those S3 credentials as unset.
- Dashboard Infrastructure: a key left blank in the project `.env` counts as blank in the save check and the config read, as it does at boot, so a save whose credential the next production boot would refuse as empty answers `400`.
- S3 requests time out against a store that accepts connections but never answers, after 5 s to connect or 30 s without data, and a bucket probe is abandoned after 10 s, so media reads and writes and `GET /api/infra/status` no longer hang and S3 recovers without a restart.
- Outbound media archived from both the engine echo and the REST send at once no longer leaves a second copy in storage.
- Lowering or raising an automation rule's `cooldownSeconds` applies to a quiet period already running in a chat, also on a gateway tracking 10,000 or more chats, and such a gateway no longer rescans every tracked chat on each automated reply.
- `POST /api/sessions/:sessionId/calls/link` answers `400` for a `startTime` past the largest date JavaScript can hold, instead of `403` or `500`.
- Channel delete, mute and unsubscribe answer `404` for an id that is not a channel; on whatsapp-web.js delete and unsubscribe created a chat for it and failed with `500`.
- Group and profile picture writes and media sends answer `400` for a non-string `base64` sent next to a `url`, and `send-template` for a non-string `templateId` or `templateName` sent next to the other, instead of `500`.
- `POST /api/sessions/:sessionId/groups/join` trims whitespace around the invite code, as the join preview does.
- A request whose path or query string contains `%00` is refused with `400`, the unauthenticated ingress route included, instead of failing with `500` on PostgreSQL.
- A request body holding a NUL character is refused with `400` instead of failing with `500` on PostgreSQL, except a backup sent to `POST /api/infra/import-data` and an ingress delivery.
- An MCP tool input holding a NUL character gets a tool error saying so instead of `Internal error` on PostgreSQL.
- On PostgreSQL, a NUL character in received message text, a status, an archived media type or a dead-letter error is dropped when stored instead of failing the write, so a history sync no longer loses the rest of its batch.
- On PostgreSQL, a NUL character in the account's own profile name is dropped when a session turns ready, instead of failing the write that binds its phone number.
- `POST /api/infra/import-data` drops a NUL character from the message, status, profile-name, dead-letter, template and automation-rule text it restores, so a SQLite backup with one in that text restores on PostgreSQL instead of rolling back.
- An ingress delivery whose plugin error holds a NUL character is dead-lettered on PostgreSQL instead of being re-queued or replayed without end.
- A replica that starts while Redis is unreachable subscribes to cross-replica WebSocket events once Redis returns, instead of missing them until a restart.
- Status media received without a type is served as `application/octet-stream` instead of answering `404` on the `mediaUrl` it was advertised with.
- SQLite search no longer returns other messages after `DATABASE_SYNCHRONIZE=true` rebuilt the messages table; the next boot rebuilds the search index.
- `GET /api/search` applies a `dateTo` or `dateFrom` of `0` instead of returning every match.
- With the dashboard served, a mis-cased API path such as `GET /API/sessions` reaches the API instead of answering the dashboard page.
- A lid re-mapped to a new phone number no longer resolves to the previous one from cache when a table read raced the new mapping's write.
- `GET /api/metrics` no longer logs a Content-Type warning for every refused scrape.
- Boot and the migration commands no longer print dotenv's `injected env` line, and the env loader's boot lines, such as the `DATABASE_SSL` override warning, go through the logger, so production logs them as JSON with a level.
- An unhandled promise rejection whose reason cannot be turned into a string is logged instead of exiting the process.
- On PostgreSQL 14 and newer, boot migrations no longer fail on every retry when `idle_session_timeout` is set on the role or database.
- Boot refuses a `BODY_SIZE_LIMIT` of `0` or with a unit it does not know, such as `50M`; `0` refused every request body and an unknown unit fell back to `25mb`.
- Boot refuses a negative or non-integer `MESSAGE_REAPER_INTERVAL_MS`, `WEBHOOK_RECONCILE_INTERVAL_MS` or `INGRESS_RECONCILE_INTERVAL_MS`, which kept the sweep running, and a `MESSAGE_REAPER_GRACE_MS`, `WEBHOOK_RECONCILE_GRACE_MS` or `INGRESS_RECONCILE_GRACE_MS` that is not a non-negative integer of at most 36500 days; on SQLite a larger grace window acted on fresh rows.
- The startup banner names the bootstrap key file's actual path instead of `data/.api-key` or the dashboard, which never shows a full key.
- The production warning for a missing `API_KEY_PEPPER` says to set it before the first boot and names the two recoveries, instead of advising a key re-issue that a new pepper makes impossible.
- A plugin manifest whose ingress route has no `signature`, an unknown signature scheme or an encoding other than `hex` or `base64` is refused when it loads, naming the route, instead of loading and rejecting every delivery.
- A sandboxed plugin whose `onConfigChange` throws synchronously has the error logged instead of its worker crashing and the plugin landing in `ERROR`.
- A plugin registry that cannot be read is moved aside to `registry.json.corrupt-<ms>` at boot instead of being overwritten, which lost every plugin's config, secrets and enable state.
- Saving a built-in engine plugin's config with `PUT /api/plugins/:id/config` stores only the keys it sets, instead of every environment-derived engine setting, which then ignored later `.env` changes; settings an earlier release already stored stay, see Upgrade notes.
- MCP: `LabelUpsert` is marked destructive, so clients that auto-approve non-destructive tools ask before it replaces a label.
- Helm chart: the pod no longer gets Kubernetes service-link variables, so a Service named `redis` or `database` in the namespace no longer fails boot validation on `REDIS_PORT` or `DATABASE_PORT`.
- Helm chart: the install notes warn when an ingress without TLS would serve a blank dashboard and name `ingress.tls` or `env.CSP_UPGRADE_INSECURE_REQUESTS="false"` as the fix, and `values.yaml` notes the same opt-out.
- whatsapp-web.js: group info returns `createdAt` as Unix seconds instead of an ISO date string, which the Go and Java SDKs could not decode, and reports `isAnnounce`, with `isReadOnly` true only when the group is announce-only and the account is not an admin.
- whatsapp-web.js: a stop and start during stuck-login recovery no longer races the removal of the session's browser profile.
- whatsapp-web.js: a send whose retry to a lid address hits a dead browser page reports the session disconnected, as the first attempt does.
- whatsapp-web.js: `message.revoked` names the peer or group as `chatId` when the account deletes its own message in a lid chat or group, instead of the account's own lid.
- whatsapp-web.js: mute, unmute, pin, unpin and `PUT /api/sessions/:sessionId/presence` answer `503` instead of `500` when the page dies or times out during the write, and a dead page reports the session disconnected.
- whatsapp-web.js: revoking a group invite code without admin rights answers `403`, and approving or rejecting membership requests for an unknown or non-group id answers `404`, instead of `500`.
- whatsapp-web.js: a stop, delete or force-kill while the session is still launching no longer marks it `failed`, sends a failed status webhook or runs the `session:error` hook.
- whatsapp-web.js: a session waiting for operator action (`action_required`) no longer returns to `ready` on its own after a page reload.
- whatsapp-web.js: a `STATUS_MEDIA_MAX_BYTES` above `MEDIA_DOWNLOAD_MAX_BYTES` no longer raises the status media download cap, per item or in total, above it.
- Baileys: with `STORE_EPHEMERAL_MESSAGES=false`, product, poll, contact, live-location, order and event messages in a disappearing chat are skipped like the chat's other messages instead of being stored and dispatched.
- Baileys: deleting or editing a message from a contact known by both phone number and lid updates the chat preview in `GET /api/sessions/:sessionId/chats`.
- Baileys: a send, status post or status delete interrupted by a session stop or logout answers `409` instead of `500`, and a send or status post no longer counts toward the send breaker.
- Baileys: link previews follow redirects, so bare-domain, `http://` and short links get one, and their titles and descriptions are no longer cut at an apostrophe or quote.
- Baileys: API sends no longer go out as disappearing messages after the chat turns them off, and follow a changed timer at once.
- Baileys: a contact's `profilePicUrl` is no longer the picture-change marker `changed` or `removed`; only a URL is reported.
- Baileys: a profile-picture lookup whose connection drops, that WhatsApp rate-limits or times out (code 429 or 408), or that WhatsApp answers with a server error (code 500 or above), answers `503` instead of `200` with a null `url`.
- Baileys: a WhatsApp refusal on the catalog routes answers `403` instead of `500`, an account without a catalog gets the documented empty answer, and a refused product lookup in `send-product` no longer counts toward the send breaker.
- Baileys: a group, channel or catalog call that WhatsApp rate-limits or times out answers `503` instead of a `403` permissions error or a `500` (`404` for the group invite preview, `400` for a group join), except a timed-out group or channel create, which may have succeeded and so answers `500` instead of a retryable `503`.
- Dashboard Chats: reopening a chat after switching sessions or leaving the Chats page shows the messages that arrived meanwhile, also when the live event feed is unavailable.
- Dashboard Chats: a chat marked unread shows an unread badge in the sidebar and keeps it when a new message arrives.
- Dashboard Chats: sending while a picked file is still loading no longer discards the file or sends the file it replaced.
- Dashboard Chats: a document sent by URL opens in a new tab instead of navigating the dashboard away.
- Dashboard Chats: a channel search with no match shows an empty-state message instead of a blank list.
- Dashboard Chats: a search hit in the chat already open scrolls to the message at once, a hit whose chat is not in the session's list no longer opens that chat later on its own, leaving a chat opened from a hit while it loads no longer reopens it, and a hit in another session opens its chat when the same chat was open in the current one.
- Dashboard Chats: keys that cannot search messages are no longer offered message search, and the search's load-more button reads `Show more (N of M)`.
- Dashboard Chats: a message that arrives as the chat list renders no longer triggers a refetch that discards its preview and unread count, and one that arrives while the list refreshes, such as after a reconnect, keeps them.
- Dashboard Chats: the chat list refreshes after a WebSocket reconnect, and the open chat is marked read once the refreshed list loads.
- Dashboard Chats: switching to a chat that is not cached opens it at the newest message instead of the oldest, and a message deleted for everyone no longer stays as its chat's preview.
- Dashboard Chats: a channel post that holds only media shows the Media unavailable placeholder instead of an empty bubble.
- Dashboard: a long incoming message full of unmatched `*`, `_` or `~` markers no longer freezes the chat view.
- Dashboard Status: the recipient picker lists every contact instead of the first 1000, or shows a load error when the gateway keeps throttling the list, and an image over 18 MiB is refused before upload without posting an earlier pick.
- Dashboard Status: a picked image is posted with its own type, such as PNG or WebP, instead of as `image/jpeg`.
- Dashboard Status: posting while a newly picked image is still loading no longer sends the image it replaced.
- Dashboard: the home page offers Disconnect for every session with a running engine, as the Sessions page does.
- Dashboard: a key restricted to selected sessions is no longer offered New Session or a proxy Save, and an admin one is no longer shown API Keys, Infrastructure or Plugins, is sent to the home page when it opens one by URL, and no longer requests the release update check, so it stops adding refused requests to the audit log.
- Dashboard Webhooks: removing a filter condition no longer moves its unsent chip text into the next condition.
- Dashboard Webhooks: testing one webhook no longer re-enables another's Test button mid-flight, and a double click on the delete confirm sends one request.
- Dashboard Sessions: a late auto-reject toggle or proxy save answer no longer changes, closes or locks another session's modal, and a toggle stays locked while its own save is pending, also after its modal is reopened.
- Dashboard Sessions: a refused create's error banner clears once a later create succeeds, an older list read no longer turns a just-started session back to Start, and a double click on the delete or force-kill confirm sends one request.
- Dashboard Audit Logs: the table no longer ends in an empty column, the search box keeps focus while typing on a later page, the severity badge is translated, a severity filter that matches nothing says no logs were found, a failed load no longer also says no logs exist, and the search is trimmed before it filters the table and the CSV export.
- Dashboard Message Tester: Send stays disabled while a bulk batch cancel is in flight, so a new batch keeps its progress panel, and an email column in an uploaded CSV no longer becomes recipients.
- Dashboard Plugins: the Catalog tab shows a failed load with Refresh instead of an empty catalog, and refreshes its Installed and update state after a `.zip` install or an uninstall.
- Dashboard Plugins: a config schema without `properties` no longer crashes the page, and a config editor that fails to start no longer points to a schema form that is not shown.
- Dashboard Templates: the first-load spinner is centered and shows until the first session's templates load instead of a brief No templates saved, a search with no match says so, and deleting the selected session elsewhere moves the page to another session.
- Dashboard Infrastructure: the Browser Arguments placeholder shows the four-flag default.
- Dashboard: the theme button cycles Light, Dark and System, so following the OS color scheme can be picked again.
- Dashboard: Hebrew and Arabic text renders in the Heebo and Noto Sans Arabic fonts, and the login form aligns right in both; the body font and a selector that never matched overrode them.
- Dashboard: a browser language the dashboard does not ship no longer forces English over a supported later preference.
- Dashboard: a slow startup key check no longer changes the role of, or signs out, a session that signed in with another key meanwhile.
- Dashboard: a sign-in key pasted with surrounding spaces is stored trimmed, so the API Keys page warns before you edit the key you are signed in with.
- Dashboard: a lazy page chunk that keeps failing to load shows the error instead of reloading the page endlessly.
- Dashboard: closing a parent dialog before its nested one no longer leaves the page unable to scroll.
- Dashboard: a remote `ws://` `VITE_WS_URL` logs the same insecure-transport warning as a remote `http://` URL.
- Dashboard: in Hebrew and Arabic, the closed mobile sidebar no longer covers the page, the collapse chevron points the right way, and at exactly 768 px wide the content no longer slides under the sidebar.
- Dashboard: in Hebrew and Arabic, the API key table headers, the Chats pane divider and quote and reply bars, the Templates column dividers and the Sessions pairing steps and error values sit on the correct side.
- Dashboard: dark-mode error text on error-tinted pills and buttons meets WCAG AA contrast.
- Dashboard: the Infrastructure database card says migrations run at startup instead of claiming the schema is auto-synchronized, the Redis settings list what Redis backs instead of session storage, and a plugin save no longer asks for a server restart.
- Dashboard: the login page reports a gateway or proxy outage, such as a `502` during a restart, as a connection error instead of an invalid API key.
- Dashboard: the home page colors every session status pill and no longer shows 0 Webhooks Configured while the webhook list loads.
- Dashboard: global search no longer lists a hit twice when messages are indexed between pages.
- Dashboard Webhooks: a create, save or delete dialog stays open until its request finishes, so a slow request no longer clears another webhook's draft, and the Status toggle shows keyboard focus.
- Dashboard API Keys: the create dialog cannot be closed while the key is being created, so its one-time secret is no longer lost.
- Dashboard Message Tester: a single send keeps Send disabled until a media URL is a full `http` or `https` address and every field is within the gateway's limits, and sends the URL trimmed.
- Dashboard: emoji-heavy text pasted into Message Tester, or a status text or caption, is no longer cut short of the gateway's length limit; Send or Post is held instead once over it.
- Dashboard: a Message Tester, status or API key name field over the gateway's length limit shows a hint with the limit and its current length, and a bulk text message over the limit holds Send like a single one.
- Dashboard Plugins: number fields with a minimum or maximum accept fractional values, and a card's buttons stay disabled while its own action runs when another plugin's finishes first.
- Dashboard Infrastructure: a save no longer warns of a database switch when the external PostgreSQL host, port or name came from the environment, and Save with Restart Later shows the pending-restart note at once.
- Java SDK (next SDK release after 0.5.0): `health.ready()` no longer fails with `Non-JSON response` against a healthy gateway; `HealthReadyDetails` holds `DependencyStatus` records.
- Java SDK (next SDK release after 0.5.0): `ClientConfig` copies `defaultHeaders` when built and rejects a null header name or value with `IllegalArgumentException`.
- Go SDK (next SDK release after 0.5.0): a timeout while reading a response body is a `*TimeoutError`, and one caused by the caller's context deadline no longer names the client timeout.
- Go SDK (next SDK release after 0.5.0): `&WebhookFilters{}` sends `{"conditions":[]}` instead of `{"conditions":null}`, which the gateway refused with `400`.
- JavaScript SDK (next SDK release after 0.5.0): the package entry exports the list query types (`ListSessionsQuery`, `ListChatsQuery`, `ListContactsQuery`, `ListGroupsQuery`, `WebhookListQuery`, `DeliveryFailureQuery`) and `encodeSegment`.
- Python SDK (next SDK release after 0.5.0): `ChatSummary.timestamp` is typed `int`, as the gateway sends it, and the SDK requires httpx 0.27.1 or newer, since older releases sent a `%` in a query value unescaped.
- All five SDKs (next SDK release after 0.5.0): a raw request keeps a query string written in the path when query values are also given; the JavaScript, Go and Java SDKs sent a second `?` and the PHP SDK dropped the path's query.
- SDKs (next SDK release after 0.5.0): a catalog info or product read returns `null` on the gateway's empty `200`, when there is no catalog or no such product. The PHP SDK threw a `TypeError` there, the Go SDK returned a zero-valued record, and the JavaScript and Python SDKs now type both reads as nullable.
- SDKs (next SDK release after 0.5.0): batch cancel returns `BatchCancelResponse` (`batchId`, `status`, `progress`) in the JavaScript, Python, Go and Java SDKs instead of `BatchStatusResponse`, whose `results` the route never sends.
- JavaScript SDK (next SDK release after 0.5.0): a timeout while reading an error response body rejects with `OpenWATimeoutError` instead of an `OpenWAApiError` with an empty body, and a per-request header replaces a default header whose name differs only in case.
- Go SDK (next SDK release after 0.5.0): `Channels.Create`, `Channels.Delete`, `Channels.Mute`, `Chats.SubscribePresence`, `Groups.JoinInfo`, `Labels.Upsert` and `Labels.Delete` return a nil result with an error instead of a zero-valued one.

### Documentation

- The API reference says `send-bulk` collapses only exact duplicate entries, lists all eight audit actions that are never emitted, says when the `maxReconnectAttempts` count restarts, describes `author` as the sender of group, status and broadcast-list messages, and documents `Authorization: Bearer` keys, the `BODY_SIZE_LIMIT` ceiling on base64 media sends, the fields media sends accept, `envPinned` and `browserArgs` in `GET /api/infra/status`, the `RATE_LIMITED` WebSocket code, each event's idempotency key and the SSE replies of `POST /mcp`.
- Rate-limit windows are documented as counted per REST route handler and client IP, with all three tiers enforced; `/mcp` and `/api/admin/queues` have their own per-IP throttle (`MCP_IP_RATE_LIMIT_MAX`, `MCP_IP_RATE_LIMIT_WINDOW_MS`) instead.
- `API_MASTER_KEY` is documented as a first-boot seed; rotate it by minting a new ADMIN key and revoking the seeded one.
- The worker-pool docs say ingress and webhook workers are shared across conversations and webhooks, with sizing guidance for `INGRESS_WORKER_CONCURRENCY` and `WEBHOOK_WORKER_CONCURRENCY`.
- The send-pacing docs count Baileys product sends into the daily cap and say that clearing or deleting a chat gives back its share of both daily caps, and the metrics docs say the database-derived series can lag an outage by up to `STATS_CACHE_TTL_MS` plus 5 s.
- The devops environment excerpt and the development and architecture env profiles no longer pin dashboard-owned keys, drop Chromium's default flags or ship a sample key pepper.
- README points per-session send limits at `SEND_PACING_ENABLED`, and CONTRIBUTING, the community guide and the docs index set up with `npm ci` and `npm run dev` without copying `.env.example`, which ran the dev server in production mode.
- The migration guide checks that both queues are drained with a header-authenticated Bull Board call, confirms `s3Available` before a storage migration, has Compose users turn off the built-in Redis in the dashboard instead of setting `REDIS_BUILTIN`, and copies session auth through the workstation instead of a remote-to-remote `rsync`.
- The migration guide's external Redis recipe sets `REDIS_TLS` and names every `REDIS_*` key Compose forwards, and its upgrade steps run the main migration chain in the image with `migration:run:main:prod`.
- `SECURITY.md` says the bundled Docker Compose files are affected by a legacy `ENABLE_SWAGGER=true` in `.env`, and lists plugin activation and the session proxy route among the routes fenced from session-scoped keys.
- Java SDK: clear a webhook's filters with `new WebhookFilters(List.of())`; `filters(null)` leaves them unchanged.
- The webhook runbook reads delivery failures with an ADMIN key and says a URL the SSRF guard blocks only at delivery time is recorded there.
- The API reference documents the error body and its `code` field, which it said did not exist, lists the stable `code` values some refusals carry, including `EXPORT_IN_PROGRESS` and `SESSION_FORCE_KILL_INCOMPLETE`, and gives the full error lists of the bulk, contact, group, session, infra and ingress routes.
- The OpenAPI schema for `PUT /api/sessions/:sessionId/webhooks/:id` says an omitted `filters` keeps the stored filters; send `null` or `{ conditions: [] }` to clear them.
- The engine capability matrix marks `getPhoneNumber` and `getPushName` as internal, since no route calls them, and it and the `GET /api/sessions/:sessionId/chats` reference say that after a restart Baileys lists a 1:1 chat with no stored archive, pin or mute state only once its next message arrives.
- The MCP guide says that message text, names and group subjects in tool results are written by other WhatsApp users, lists the settings that limit what an agent can do with them, says `POST /mcp` answers in SSE frames and needs `Accept: application/json, text/event-stream`, and sets up clients with a dedicated scoped key instead of the bootstrap admin key.
- The plugin docs describe plugins loaded from disk as fully trusted and the worker as fault containment, matching `SECURITY.md`, list what a loaded plugin can still reach, point to the Compose override that disables `docker-proxy`, and say a plugin refused at boot is left out of `GET /api/plugins`, per-session config is deep-merged, `ctx.storage` is not session-scoped, and a `configUi` editor under the System theme should watch `prefers-color-scheme`.
- The plugin search-provider guide describes backfill on whatsapp-web.js through `ctx.engine.getChats` and `getChatHistory` (at most 100 recent messages per chat, keyed by WhatsApp id), started per session from a `session:ready` hook so an interrupted backfill resumes and later-linked sessions are covered, and says a Baileys provider indexes live traffic only; its complete example registers as a provider as written, and it names the `storage:use` permission and says provider health is not exposed on a search route.
- The SDK docs list what the 0.5.0 registry builds lack: `getProxy`, `updateProxy` and `clickButton`, the webhook signature helpers and `WebhookDelivery` types, the API error code, retry-delay and headers accessors, the Java `UNKNOWN` fallback, the `sessions.list` `name` filter, the refusal of an empty, `.` or `..` id and of a raw request path that does not begin with `/`, the PHP `sessions->create()` empty-`config` fix and the PHP `catalog` null return; each SDK README names the ones its 0.5.0 build lacks.
- The horizontal-scaling and deployment guides and the Helm chart README describe API keys and the audit log as kept per node, give the real lease clock-skew margin and two-engine overlap bound, and no longer call session claims unimplemented.
- The horizontal-scaling guide's hand-applied StatefulSet gets the chart's probe timeouts and startupProbe, checks liveness on `/api/health/live`, and sets `fsGroup: 997` instead of 1000; the guide says a forwarded request shares the owner's throttle bucket only when the peer is in `TRUSTED_PROXIES`, and its Docker Swarm example persists all of `/app/data` instead of only the sessions directory.
- The quick rollback restores `main.sqlite` and the admin key file from the same backup as the data store and loads a PostgreSQL dump into an empty database, and its `rollback.sh` checks out the target version before restoring config, stops at the first failure, and stops on an external PostgreSQL server instead of restoring into a new local container.
- The migration guide says the data import is one request bounded by `BODY_SIZE_LIMIT`, refused with `413` above it or above the caller's in-flight body share, and that the export carries no webhook secrets, custom headers or proxy credentials but does carry integration instance secrets in plaintext.
- The database design doc lists every data and main migration and the `session_rebind_rejected` audit action, no longer calls message history optional, points backups at `scripts/backup.sh` instead of a bare copy of `./data/*.sqlite`, and describes the delivery-failure and outbox rows as they are kept.
- The deployment and architecture docs say which media the configured store holds: status media always, chat media only with `CHAT_MEDIA_ARCHIVE_ENABLED=true` ([#1707](https://github.com/rmyndharis/OpenWA/issues/1707)). Thanks @justinkruit for the report.
- The backup runbook says engine auth state is copied live, so stop the sessions first for a copy that restores without re-pairing, and that a SQLite write waiting on the copy stalls the whole gateway for up to 30 s.
- The backup docs no longer show encryption, an S3 upload or a retention schedule that `scripts/backup.sh` does not perform.
- The Helm restore runbook runs its helper pod as the app user (uid 997), so a namespace enforcing Pod Security `restricted` admits it.
- The devops guide quotes the real Dockerfile's install, healthcheck and entrypoint lines instead of a stale hand-written copy, and the healthcheck FAQ targets `/api/health/ready`.
- README and the risk guide say that WhatsApp's passkey linking step blocks new links on both engines for the accounts that get it, so switching engine does not help ([#560](https://github.com/rmyndharis/OpenWA/issues/560)). Thanks @adampalli for the report.
- README and the docs index say where to find the first admin API key, and README shows a Compose override that runs the published image instead of building it.
- The README, release guide, migration guide and upgrade runbook give published-image Compose deployments `docker compose pull openwa-api && docker compose up -d --no-build` as the upgrade command, run after updating the checkout so compose changes and newly forwarded variables apply.
- README, the SDK READMEs and the SDK package descriptions say OpenWA is not affiliated with WhatsApp or Meta.
- The contributor docs describe the single-`main` branch flow and the labels in use, and the risk guide drops its placeholder trend chart, the maintainer measures that are not in place and the paging, on-call and status-page escalation the project does not run.
- The development guide drops its `forwardRef` and request-ID interceptor samples and describes the request-ID middleware and one-directional module wiring the code uses; its tsconfig, DTO and e2e samples compile, and it and CONTRIBUTING require Node.js 22.19 or newer.
- The dashboard README requires Node.js 22.22.2 or 24.15 and newer, which its jsdom unit tests need, and npm for the lockfile's security pins.
- The roadmap and the migration guide's upgrade matrix say that from 0.24.0 breaking changes and Upgrade notes ship only in a minor release, and list the earlier patch releases that carried them.
- The troubleshooting FAQ no longer links a Discord server or a Stack Overflow tag the project does not run, describes the per-key in-flight body budget and the fixed 30 s SQLite busy timeout, and its examples use a real session id, the fields `message.received` carries and tools the image ships; its issue template renders again.
- Both rollback procedures say a rollback below 0.23.6 loses API key chat scopes, to revoke chat-scoped keys before one, and how to recover on source, Compose and Helm installs.
- The architecture doc shows sends going straight to the engine, the real webhook payload and event names, lowercase session statuses, session owner leases with request forwarding, and a Redis cache that no request path reads.
- The security design lists the bootstrap key file and integration instance secrets among stored secrets, says one tenant can exhaust `INGRESS_IP_LIMIT` for every tenant on a shared provider IP, and documents the `413` for a body the in-flight budget can never admit.
- The API collection notes that creating a session needs an unscoped key, lists `allowedChats` on key updates, says the delivery-failures route also lists unsent deliveries, and says `POST /mcp` answers in SSE frames and needs `Accept: application/json, text/event-stream`.
- The testing strategy and the release guide's pre-tag checklist list every test suite and CI gate the release runs.
- The devops guide's example stacks bind datastore and monitoring ports to `127.0.0.1` and require a Grafana password, the Alertmanager example reads its Slack URL from a file, and the health and metrics sections say `version` needs an API key and repeated bad metrics tokens get `429`.
- The runbooks say sessions reconnect after a restart only with `AUTO_START_SESSIONS=true`, start sessions again after stopping them for a backup, save the pairing QR as a PNG, run webhook steps with an OPERATOR key, and no longer prune Docker volumes or flush Redis.
- `.env.example` corrects the Redis, cache and shutdown-delay notes and says the session proxy works on both engines, the bundled Compose files do not forward `WEBHOOK_SSRF_PROTECT`, only ingress keeps per-conversation order, `SEND_PACING_COLD_DAILY_CAP=0` or `off` disables the cold cap, and which numeric values fail the boot.
- The dashboard design doc marks the Logs page admin-only and corrects its theme and test-harness notes.
- The SDK READMEs show how to verify a webhook delivery's signature, the quickstarts in the SDK overview and the SDK READMEs link the account before sending, and the SDK error docs say a `403` can also mean WhatsApp refused the operation and a `503` relayed from the owner node does not prove a write was not applied.
- The integration fabric doc says the ingress route accepts any HTTP method and refuses a body it cannot parse with `415`, and that a sandboxed plugin's webhook call has a bounded timeout whose failure is retried or dead-lettered.
- The search guide warns that snippet text is not HTML-escaped and points backfill at `ctx.engine.getChats` and `getChatHistory`.
- The docs index lists the Catalog / Product API as Baileys only, and the examples explain Baileys' connect-time history backfill, send the n8n appointment confirmation with its `chatId`, and mark the pairing device-name fix Baileys-only.
- The OpenAPI descriptions give `keyPrefix` as 12 characters, stats timestamps as zone-less UTC text, `chatName` as the sender's push name, the chat history `senderPhone` as never set, `isReadOnly` as an announce-only group without admin rights, the integration instance secret mask as `***` with the plaintext returned once, the ingress `503` as refusing only a session whose engine is not running or has failed, the contact number check as accepting sends to a number not on WhatsApp only on Baileys, and the delivery-failure list as including unsent deliveries (only shed or shutdown-refused ones are replayed).
- The API reference and the OpenAPI contract say `profilePicUrl` is never set on whatsapp-web.js and that its absence does not mean the contact has no picture.
- The API reference says link-preview fetches are always SSRF-guarded whatever `WEBHOOK_SSRF_PROTECT` says, that Baileys block and unblock answer `400` for an id with no phone or lid mapping, and that an unreachable `proxyUrl` makes a start answer `504` only on whatsapp-web.js, while a Baileys start succeeds and keeps retrying; the OpenAPI `proxyUrl` description, the API collection and the dashboard proxy hint say the same.
- The JavaScript and Java SDKs describe `MessageRecord.chatName` as the sender's push name, `author` as the sender of a group, status or broadcast-list message, and `StatusMediaInput.mimetype` as defaulting to the route's type.
- The API reference says `PUT /api/plugins/:id/config` merges the keys sent over the stored config, and that each stored key overrides a built-in engine plugin's `.env` setting on later boots.

### Dependencies

- `engine.io` 6.6.9 to 6.6.11, closing a high-severity denial-of-service advisory in the Socket.IO transport. It ships in the runtime tree.
- `@grpc/grpc-js` 1.14.4 to 1.14.5, closing a high-severity advisory in which `getAuthContext` could report an unauthorized certificate as authorized, and a low-severity one in which method-handler error messages reached the client in status messages. It reaches the runtime tree through `dockerode`.
- `brace-expansion` 5.0.9 to 5.0.12 via the overrides in both trees, with the root tree's `minimatch` 3, 5 and 9 copies pinned to the patched 1.1.21 and 2.1.7 lines, closing two high-severity and one moderate-severity denial-of-service advisories. The root copies ship in the runtime tree.
- `multer` 2.3.0 to 2.4.0 via an override, closing a denial-of-service advisory in which aborted uploads leave orphaned disk writes. It ships in the runtime tree.
- `qs` 6.15.2 to 6.16.0, closing two moderate-severity advisories, an array-limit bypass and a denial of service. It ships in the runtime tree.
- `ip-address` 10.4.0 to 10.7.2 via an override, closing four moderate-severity advisories. It reaches the runtime tree through `socks` and `express-rate-limit`.
- `hono` 4.13.0 to 4.13.11, closing four moderate-severity advisories. It reaches the runtime tree through `@modelcontextprotocol/sdk`.
- `js-yaml` 5.2.2 to 5.4.2 via an override, closing a moderate-severity CPU denial-of-service advisory. It reaches the runtime tree through `@nestjs/swagger`.
- `fast-uri` 3.1.7 to 3.1.8 via an override, closing a moderate-severity host-normalization advisory. It reaches the runtime tree through `@modelcontextprotocol/sdk`.
- `@humanfs/node` 0.16.7 to 0.16.8 in the dashboard tree, closing a moderate-severity advisory. Dev-only, so nothing that ships changes.
- The image's npm CLI 12.0.2 to 12.1.0, clearing four advisories in its own bundled dependencies. npm is not on the request path; it runs only for the documented migration commands.

### Upgrade notes (behavior changes)

- Baileys: poll votes, in-chat pins, keep-in-chat toggles, album headers, encrypted reactions, event RSVPs, event edits and encrypted comments no longer produce `message.received` or `message.sent` events or stored rows.
- With a finite `maxReconnectAttempts`, a session whose gateway reconnect keeps dropping within 5 minutes of READY now spends its budget and ends `failed` instead of retrying forever; a Baileys transient drop is still retried inside the engine without a cap, and that time no longer counts as READY.
- A plugin whose `message:sending` handler refuses sends now also blocks `send-product`.
- Webhooks already stored with a header value outside Latin-1 keep failing until their headers are updated.
- `docker-compose.dev.yml` no longer forwards `QUEUE_ENABLED` from the host `.env`, the same as `docker-compose.yml`; turn the queue on in Dashboard > Infrastructure.
- `TRUSTED_PROXIES` and `allowedIps` entries that are not a valid IP or CIDR (a leading-zero octet, an empty or padded prefix) are ignored, with a boot warning for `TRUSTED_PROXIES`.
- An IPv6 range already stored in an API key's `allowedIps` (possible only for keys created before v0.4.3) now matches, and a stored IPv6 address matches however it is written; before, a range never matched and an address matched only when written exactly as the client address.
- A restore that drops a session-wide (wildcard) plugin instance leaves that instance's settings in the plugin's base config; overwrite them with `PUT /api/plugins/:id/config`.
- Status and chat media are served with their base type only (`audio/ogg; codecs=opus` becomes `audio/ogg`), and a stored status media type that is not one well-formed image, video or audio type is served as `application/octet-stream`.
- `MAIN_DATABASE_SYNCHRONIZE` now defaults to `false` in every environment, so the main (auth/audit) database runs its migrations at boot and the first boot adopts an existing `main.sqlite`; `true` no longer skips the migrations but adds a synchronize pass after them, with a warning under `NODE_ENV=production`.
- Roll back `main.sqlite` together with the image: from this release on, boot refuses a `main.sqlite` whose migration ledger names a migration it does not ship, or that lacks a column whose migration is recorded, until the file is restored from the backup taken before the upgrade or downgrade.
- ⚠️ **Breaking (API).** An OPERATOR key that sets `proxyUrl` on `POST /api/sessions` or calls `PATCH /api/sessions/:sessionId/proxy` now gets `403`; use an ADMIN key.
- ⚠️ **Breaking (API).** Session-scope and IP allow-list refusals answer `403 Forbidden` instead of `401 Unauthorized` on REST and `/api/admin/queues`, and the SDKs raise their forbidden error for them; on MCP an `allowedIps` refusal gets `403` from `POST /mcp`, and a tool call outside `allowedSessions` returns `ForbiddenException` instead of `UnauthorizedException`.
- ⚠️ **Breaking (API).** A VIEWER key now gets `403` from `GET /api/sessions/:sessionId/contacts/check/:number` and a `ForbiddenException` result from the MCP `ContactCheckNumber` tool; use an OPERATOR key.
- ⚠️ **Breaking (API).** MCP clients must send the API key on every request: `initialize` and `tools/list` without one now get `401`, and a `tools/call` with a missing or invalid key gets `401` instead of an `isError` result.
- An `openwa-minio` container created by an earlier release keeps the `minio/minio` image, and a Dashboard-created one its `127.0.0.1:9000` and `9001` ports, until it is recreated. Compose: with `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` set in the `.env`, run `docker compose --profile minio pull minio && docker compose --profile minio up -d minio`. Dashboard built-in: `docker rm -f openwa-minio`, then restart OpenWA. The `openwa_minio-data` volume and its media are kept.
- The compose `minio` service (profiles `minio` and `full`) no longer starts without an S3 secret in the `.env` next to `docker-compose.yml`; set `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` there to the pair OpenWA uses.
- `DELETE /api/sessions/:sessionId/chats/:chatId/messages` and `POST /api/sessions/:sessionId/chats/delete` now also remove the chat's stored messages from the gateway (rows, inline and archived media, search entries) and send plugins `message:deleted` for each; on Baileys the engine's own message store keeps its copies until its cap evicts them or the session is deleted. Export the history first if you need it.
- Baileys: a message received through a contact's broadcast list arrives with the sender's `chatId` and `from` and `kind: individual` instead of the list id and `kind: broadcast`, as do its edits, revokes and reactions; an automation rule without a `kind` condition now answers it, and messages stored earlier keep the list id.
- The image's `openwa` user is pinned at uid and gid 997: a volume for a non-root start must be writable by 997, and a Kubernetes `fsGroup` should be 997, not the 1000 the horizontal-scaling guide gave; the default root start re-owns `/app/data` as before.
- whatsapp-web.js: sessions keep the pinned build's HTML, including the default auto-resolved pin, in `<SESSION_DATA_PATH>/.wa-web-cache/` (`./data/sessions/.wa-web-cache/` by default), which `scripts/backup.sh` archives with the sessions; a build no session has started on for 7 days is deleted, and if the directory cannot be written the session starts unpinned with a `web_version_html_unavailable` warning.
- whatsapp-web.js: a `WWEBJS_WEB_VERSION` that is not a build number (it must start with a digit and contain only letters, digits, `.`, `_` and `-`) is dropped with a `web_version_html_unavailable` warning, and the session starts unpinned.
- Baileys: a session whose `creds.json` exists but cannot be read (for example a permission or I/O error) now ends `failed` with that error at start instead of asking for a new QR link; fix the file and start the session again.
- whatsapp-web.js: a restored session stuck at `authenticating` no longer comes back with a fresh QR on its own; it ends `failed`, so restart it, or delete the session and create it again to pair anew.
- With `AUTO_START_SESSIONS=true`, a session stopped with `POST /api/sessions/:sessionId/stop` or `POST /api/sessions/:sessionId/force-kill` is no longer auto-started on boot or adopted by another node until `POST /api/sessions/:sessionId/start`; a session stopped before the upgrade still auto-starts once, and only a backup taken on this release restores the stopped state.
- The upgrade clears the media, quote and reactions still stored on messages already deleted for everyone, and the chat-media orphan sweep then removes their archived files; this migration does not run on SQLite with `DATABASE_SYNCHRONIZE=true`.
- Plugins receive `message:persisted` again, with the same row `id`, when a stored message is deleted for everyone or through `POST /api/sessions/:sessionId/messages/delete`; the emitted row is the cleared one (`type: 'revoked'`, empty `body`, null `metadata`).
- The first boot builds two indexes, `(sessionId, chatId, createdAt)` on `messages` and `(sessionId, createdAt, id)` on `baileys_stored_messages`, not concurrently; on a large table boot takes longer, and on PostgreSQL writes to that table wait until the build finishes.
- Baileys: `chat_states` gains a nullable `observed` column, and a row stored under a contact's lid moves to the contact's phone JID on that chat's next state update.
- Baileys: the upgrade removes lid-to-phone mappings that earlier releases stored with `status` or a broadcast-list id as the phone, so those contacts resolve to their real number from new traffic; this migration does not run on SQLite with `DATABASE_SYNCHRONIZE=true`.
- A deployment that sets `SEARCH_LIMIT_MAX`, `INGRESS_MAX_ATTEMPTS`, `WEBHOOK_WORKER_CONCURRENCY`, `INGRESS_WORKER_CONCURRENCY` or `SSRF_DNS_TIMEOUT_MS` to anything but a positive integer, or `INGRESS_RETRY_DELAY_MS` or `REDIS_CACHE_DB` to anything but a non-negative integer, now fails to start instead of running with the default or the raw value.
- A deployment that sets `PLUGIN_DOWNLOAD_MAX_BYTES`, `PLUGIN_STORAGE_MAX_BYTES`, `PLUGIN_CAP_TIMEOUT_MS`, `TEMPLATE_RENDER_MAX_CHARS`, `STORAGE_IMPORT_MAX_BYTES`, `STORAGE_IMPORT_MAX_ENTRIES`, `STORAGE_LIST_MAX_FILES` or `BAILEYS_MESSAGE_STORE_LIMIT` to anything but a positive integer, `SHUTDOWN_DELAY_MS` to anything but a non-negative integer, or `WEBHOOK_FAILURE_RETENTION_DAYS`, `WEBHOOK_OUTBOX_RETENTION_DAYS`, `INGRESS_RETENTION_DAYS` or `INGRESS_DEDUP_RETENTION_DAYS` to anything but an integer, now fails to start instead of running with the default.
- `SEND_PACING_COLD_DAILY_CAP=0` or `off` now turns the cold-reachout cap off; before, either value silently fell back to the default ramp (5 to 100 a day). Unset the key to keep the default ramp.
- Nest framework log lines (route mapping, unhandled exception stacks) now use the OpenWA format: JSON when `LOG_FORMAT=json`, or with it unset under `NODE_ENV=production`, and `[OpenWA]`-tagged text otherwise; a log parser keyed on the `[Nest]` prefix needs updating.
- Log lines changed: `Incoming call from <number>` is now `Incoming call`, `Session ready: <phone>` is now `Session ready` with `phone` in its metadata, the whatsapp-web.js contact, label, message, group-invite and channel-unsubscribe action lines and `Automation rule replied` log at `debug`, and the startup banner and boot advisories go through the OpenWA logger without their emoji.
- ⚠️ **Breaking (API).** `POST /api/sessions/:sessionId/messages/send-product` refuses a `body` over 4096 characters with `400`, the same cap as `send-text`.
- Webhooks already stored with header names that differ only in case keep sending the joined value until their headers are updated.
- Deliveries to a webhook whose last attempt failed now queue per session: with the queue on, a job over the cap returns to the delayed set without spending an attempt, waiting twice as long on each return up to 64 times `WEBHOOK_RETRY_DELAY`; with it off, a session's backlog past a quarter of `WEBHOOK_DISPATCH_MAX_QUEUED` is recorded as a delivery failure with `attempts: 0` and replayed by the outbox.
- An installed plugin whose `minOpenWAVersion` is malformed or newer than the running OpenWA, or whose `permissions`, `sessions`, `hooks`, `net.allow` or `net.allowConfigHosts` is not a list of strings, or whose ingress route has no `signature`, an unknown signature scheme or an encoding other than `hex` or `base64`, no longer loads; fix the manifest or upgrade, and it loads again with its settings.
- A sandboxed plugin whose worker answers nothing for 5 s after one of its calls timed out is now stopped and set to `ERROR`; re-enable it once fixed.
- An upload slower than its size divided by `REQUEST_TIMEOUT_MS` (about 85 KiB/s for a 25 MiB body at defaults), counted after a 15-second grace, is now dropped instead of held until the request timeout.
- Each active API key gets one half-share of the in-flight body budget however many addresses use it, where each client IP had its own half.
- Behind a reverse proxy, set `TRUSTED_PROXIES`: without it every request without an API key, ingress deliveries included, draws on one address's share of the unkeyed body pool (25 MiB at defaults).
- ⚠️ **Breaking (API).** `DELETE` requests to `/api/...` paths ending in `/` now answer `404`; drop the trailing slash. Paths under `/api/ingress/` are exempt.
- ⚠️ **Breaking (Java SDK).** From the next SDK release after 0.5.0, `SessionStatus`, `DeliveryStatus`, `BatchMessageStatus`, `BatchLifecycleStatus`, `PresenceState`, `AccountRestrictionKind`, `MemberAddMode` and `MembershipRequestMethod` gain an `UNKNOWN` constant, so a `switch` expression over one of them needs a `default` or `UNKNOWN` branch; code that tested these fields, `MessageType` or `ChatKind` for `null` to spot an unrecognised value now sees `UNKNOWN`.
- ⚠️ **Breaking (API).** Revoking, deleting or setting an expiry on an admin API key now answers `409` unless another active, unexpired admin key with no session or chat restriction lasts at least as long; to retire an admin key that never expires, first create another admin key without an expiry. Pushing an existing expiry later is always allowed.
- ⚠️ **Breaking (API).** `POST /api/sessions/:sessionId/messages/send-bulk` answers `429` instead of `400` when `BULK_MAX_CONCURRENT_BATCHES` batches are already running.
- ⚠️ **Breaking (API).** `POST /api/sessions/:sessionId/force-kill` answers `502` with `code: SESSION_FORCE_KILL_INCOMPLETE`, and writes no success audit row, when the engine could not be killed; it answered `200`.
- ⚠️ **Breaking (API).** whatsapp-web.js: group info `createdAt` is Unix seconds instead of an ISO date string, and `isReadOnly` is true only for an announce-only group where the account is not an admin.
- ⚠️ **Breaking (SDK types only, no gateway change).** From the next SDK release after 0.5.0, the Java, JavaScript and Python SDKs type each `health.ready()` dependency as a `{ status }` object instead of a string, and the Python SDK types `status` and `details` as always present; code that compared a dependency to a string needs updating.
- A deployment with a unit suffix or fraction in an integer setting, `0` in a rate-limit window, a `BODY_SIZE_LIMIT` of `0` or with an unknown unit, a negative reaper or reconciler interval (set `0` to turn a sweep off), a retention or grace window above 36500 days, a timer value past Node's limit, or a boolean flag such as `ENABLE_SWAGGER` spelled other than `true` or `false` now fails to start; the boot error names the key.
- ⚠️ **Breaking (API).** Webhook filters and automation rule conditions with a key other than `conditions`, or a condition key other than `field`, `operator`, `value` and `caseSensitive`, are now refused with `400`, and `POST /api/infra/import-data` refuses a backup holding such a webhook or automation rule; remove the extra keys.
- ⚠️ **Breaking (API).** A group create or participant add naming more new contacts than a whole day's cold-reachout allowance gets `400` without `retryAfterSeconds` instead of `429`; split the batch.
- ⚠️ **Breaking (API).** Media conversion answers `503` instead of `400` when ffmpeg cannot be started, and on Baileys a rate-limited or timed-out group, channel or catalog call answers `503` instead of `403` (`404` for `GET /api/sessions/:sessionId/groups/join-info`, `400` for `POST /api/sessions/:sessionId/groups/join`), except a group or channel create that WhatsApp times out (code 408), which may have succeeded and answers `500` instead of `403`; a profile-picture lookup whose connection drops, that WhatsApp rate-limits or times out (code 429 or 408), or that WhatsApp answers with a server error (code 500 or above), answers `503` instead of `200` with a null `url`; a client that branched on the old code needs updating.
- Media conversion on a source install needs ffmpeg 4.4 or newer: an older binary fails every video conversion with `400`.
- A request with `%00` in its path or query, or with a NUL character in its body, now answers `400` on SQLite too, and an MCP tool input holding one gets a tool error; only a backup sent to `POST /api/infra/import-data` and an ingress delivery may still carry one in the body.
- On SQLite too, a NUL character is now dropped when stored from received message text, statuses, contact names, archived media types, the account's own profile name and dead-letter errors, and from that text, template names and content and automation-rule text in a restored backup; a backup holding two templates of one session whose names match once NUL is dropped is refused by `POST /api/infra/import-data`, so rename one before restoring.
- ⚠️ **Breaking (API).** `POST /api/sessions` refuses an out-of-range or mistyped `config.maxReconnectAttempts`, `config.reconnectBaseDelay` or `config.autoRejectCalls` with `400` instead of storing it; a string such as `"true"` or `"5"` is still accepted and stored typed.
- `PATCH /api/sessions/:sessionId/config` answers `409` when concurrent updates to the same session keep conflicting; retry it.
- ⚠️ **Breaking (API).** API key create and update refuse with `400` an `expiresAt` that is valid ISO 8601 but not a date the gateway can read, such as the week form `2026-W40-1`, and a key already stored with such an expiry is treated as expired; give it a new expiry with `PUT /api/auth/api-keys/:id`.
- ⚠️ **Breaking (SDK types only, no gateway change).** From the next SDK release after 0.5.0, batch cancel returns `BatchCancelResponse` instead of `BatchStatusResponse` in the JavaScript, Python, Go and Java SDKs, and the JavaScript and Python SDKs type catalog info and product reads as nullable; code that names the old cancel type, reads `results` from a cancel, or reads a catalog result without a null check needs updating.
- ⚠️ **Breaking (Go SDK).** From the next SDK release after 0.5.0, the Go SDK's `Catalog.Info` and `Catalog.Product` return `nil` without an error when there is no catalog or no such product, instead of an empty record; check for `nil` before reading the result.
- From the next SDK release after 0.5.0, the Python SDK requires httpx 0.27.1 or newer.
- From the next SDK release after 0.5.0, the Python SDK's `client.request` raises `ValueError` for a path that does not start with `/`, such as `api/health`, which httpx used to resolve against the base URL; add the leading slash.
- An engine credential path set through `PUT /api/plugins/:id/config` (`sessionDataPath` for whatsapp-web.js, `baileys.authDir` for Baileys) is no longer used; before upgrading, move those session folders to `SESSION_DATA_PATH` or `BAILEYS_AUTH_DIR`, or point the variable at them, or the sessions need a new link.
- A config saved with `PUT /api/plugins/whatsapp-web.js/config` or `PUT /api/plugins/baileys/config` before 0.24.0 stored every environment-derived engine setting of that time, such as the `puppeteer` settings, which still override `.env`; with OpenWA stopped, remove the keys you did not set on purpose, or the whole `config`, from that plugin's entry in `plugins/registry.json` under `PLUGIN_STATE_DIR` (default `./data`).
- whatsapp-web.js: a session whose stored proxy URL is not a supported proxy URL now ends `failed` at start instead of running without the proxy; fix or clear it with `PATCH /api/sessions/:sessionId/proxy`.
- Baileys: with `STORE_EPHEMERAL_MESSAGES=false`, product, poll, contact, live-location, order and event messages received in a disappearing chat no longer produce `message.received` events or stored rows.
- ⚠️ **Breaking (API).** Ingress deliveries whose `Content-Type` is not `application/json` or `application/x-www-form-urlencoded`, including JSON sent as `text/plain` or an `application/*+json` type, now get `415` instead of being accepted with an empty body.
- ⚠️ **Breaking (API).** With `WEBHOOK_SSRF_PROTECT=false`, webhook create and update now refuse a URL without an `http://` or `https://` scheme, such as `example.com/hook`, with `400`.

### Security

- A REST, queue-dashboard or MCP request with a missing or unknown API key writes at most 10 audit rows per client IP per minute, and every audit row caps the stored path and user agent at 500 characters; on those surfaces a rejected stored key and every `403` are still recorded each time.
- A `TRUSTED_PROXIES` entry with an empty prefix (`127.0.0.1/`) trusted every IPv4 peer and is now ignored. IPv6 addresses and CIDR ranges match, and a port on an `X-Forwarded-For` hop no longer changes the resolved client IP.
- Queued, retried, inline and redriven ingress deliveries are no longer dispatched to a plugin instance disabled or deleted after the delivery arrived; a deleted instance's delivery ran with the plugin's base configuration.
- From the next SDK release after 0.5.0, all five SDKs refuse an empty, `.` or `..` id before sending, instead of sending a request that resolved to the parent route; the JavaScript, Go and Java raw-request methods also refuse a `.` or `..` path segment (also written `%2e`) and still send a trailing or double slash as written.
- Status media stored with a mixed-case `image/svg+xml` type, or several comma-joined types, is served as `application/octet-stream`.
- Queued webhook jobs no longer copy the webhook's custom headers and signature into Redis, where the queue dashboard displayed them.
- The JavaScript SDK release job pins npm 12.1.0 instead of installing `npm@latest` while it can mint a publish credential.
- The Python SDK release workflow builds and tests in a job that cannot mint the PyPI publish credential; the publish job only downloads the built files and uploads them.
- MCP: every `POST /mcp` request, including `initialize` and `tools/list`, needs a valid API key; a missing, unknown, revoked or expired key gets `401`.
- `GET /api/health` looks up at most 30 failing API keys per client IP per minute; past that, the client gets the answer without `version` whatever key it sends.
- Requests without a body, health probes included, are no longer refused with `503` when the in-flight body budget already tracks its maximum of 10,000 clients.
- A request body that falls behind the pace needed to arrive within `REQUEST_TIMEOUT_MS` is dropped after a 15-second grace, releasing its in-flight body budget.
- Request bodies without an active API key, ingress deliveries included, share a pool of a quarter of the in-flight body budget or twice `BODY_SIZE_LIMIT`, whichever is larger (half the budget at defaults), so requests carrying an active key keep the rest.
- A `DELETE` to an `/api/` path ending in `/` answers `404`, except under `/api/ingress/`.
- An `hmac-sha256` ingress route's declared signature header is stored, and passed to the plugin, as `[redacted]`, as `shared-secret` routes already were.
- The ingress per-instance rate limit (`INGRESS_INSTANCE_LIMIT`) counts only deliveries that pass signature verification; unknown-instance, challenge, oversized and unverified requests count against the per-client-IP limit (`INGRESS_IP_LIMIT`) alone.
- `DELETE /api/sessions/:sessionId` also removes the session's webhook outbox rows, webhook delivery-failure records and integration dead-letter rows.
- Once WhatsApp accepts it, clearing a chat's messages or deleting a chat also removes the gateway's stored message rows for that chat, their inline and archived media and their search entries; messages stored while the call runs are kept, and on Baileys the engine's own message store keeps its copies until its cap evicts them.
- A message deleted for everyone, or through `POST /api/sessions/:sessionId/messages/delete`, is stored without its media, quote or reactions; a later edit no longer restores its text, a later reaction no longer adds reactions back, and `GET /api/sessions/:sessionId/messages/:chatId/:messageId/media` answers `404` for it.
- `PUT /api/sessions/:sessionId/groups/:groupId/settings` no longer returns the engine's internal error text for a partly applied change; a failure that is not an HTTP error reads `internal error` and is logged, and the failed and applied fields are still named.
- Media conversion (`POST /api/sessions/:sessionId/media/convert/voice` and `POST /api/sessions/:sessionId/media/convert/video`) stops ffmpeg once its output passes `MEDIA_CONVERSION_MAX_OUTPUT_BYTES`, instead of writing the whole output before refusing it with `400`.
- The compose `minio` service no longer starts when no S3 secret is set, instead of starting with the server's default credentials.
- The MinIO container that Dashboard > Infrastructure creates for built-in storage no longer publishes ports 9000 and 9001 on the host's `127.0.0.1`; OpenWA reaches it over the Docker network.
- Release images on GHCR and Docker Hub carry a signed build provenance attestation from the release workflow; verify one with `gh attestation verify oci://ghcr.io/rmyndharis/openwa:<version> --repo rmyndharis/OpenWA --signer-workflow rmyndharis/OpenWA/.github/workflows/release.yml --source-ref refs/tags/v<version>`.
- Image: CVE-2026-102276 and CVE-2026-102278 (`brace-expansion` 5.0.9) and CVE-2026-19534 (`undici` 6.28.0) in the npm CLI's own bundle are accepted in `.trivyignore` until npm ships fixed copies; npm is not on the request path, and the application tree already resolves the fixed versions.
- whatsapp-web.js: a session whose stored proxy URL is not a supported `http`, `https`, `socks4` or `socks5` URL ends `failed` with the fix named, instead of starting without the proxy.
- Baileys: unlinking a session no longer lets an in-flight chat-state write list the old account's chats, with their pin, mute or archive state, under the next linked account, or a message still being processed be stored after the unlink cleared the message store.
- Deleting a session while one of its bulk batches runs no longer brings the batch row, with its recipients and texts, back as `CANCELLED`.
- Chat media is served with its base type only, so a sender-declared type with parameters can no longer add a second type to `Content-Type` or fail the request with `500`.
- Plugin install refuses a package whose entries repeat a path after path normalization, Unicode normalization or case folding, so the manifest that loads is always the one that was validated, also on macOS and Windows file systems.
- From the next SDK release after 0.5.0, the raw request methods of all five SDKs refuse a path that does not start with `/`, which could send the request and its API key to another host, and the Go SDK's request and retry logs redact a password in the base URL.
- The JavaScript SDK release publishes the `dist/` its tests and smoke check ran against, instead of rebuilding it during `npm publish`.
- Baileys: inbound media is downloaded only over `https` from WhatsApp hosts on the default port; a received message that points its media at any other address gets the omitted media marker instead of a fetch from the server.
- The SSRF guard refuses a `64:ff9b` NAT64 address outside the `64:ff9b::/96` and `64:ff9b:1::/96` layouts, which could carry an internal IPv4 address past it.
- A key restricted to selected chats is no longer admitted for an id with the same digits under another domain, such as `@bot`, and message reads and stored-chat purges for such an id no longer match the phone chat's rows.
- An API key `expiresAt` that is valid ISO 8601 but does not parse as a date, such as `2026-W40-1`, is refused with `400` instead of being stored as an expiry that never arrives, and such a stored expiry counts as expired for authentication and the request-body budget, and API key responses and the dashboard show it as expired.
- The WebSocket gateway writes an `api_key_auth_failed` audit row when it refuses a key restricted to selected chats, or a key revoked, expired or refused by `allowedIps` after it connected.
- When a different number scans a bound session's QR, the messages and history that account delivers before its logout completes are no longer stored or sent to webhooks under the session.
- A plugin granted a host through `net.allowConfigHosts` reaches it only over `https` on the configured port, instead of over any scheme and port.
- The plugin sandbox log relay caps log metadata and non-string messages at the 8192 characters it already allowed a string message.
- A media conversion that ffmpeg refuses no longer names the server's temp directory in its `400` reason.

## [0.23.7] - 2026-09-25

### Added

- Hindi (हिन्दी) dashboard locale, selectable from the language picker. Thanks @probably-ABHINAV.
- `POST /api/auth/validate` returns `engineType`, the engine the gateway runs, so every role can read it.

### Fixed

- A reply, button click or quoting send made from a `message:received` plugin hook stores the text of the message it quotes, so the dashboard shows that quote instead of an empty box.
- Baileys: replies to and forwards of an edited message carry the edited text instead of the original.
- Baileys: a message deleted for everyone answers `404` on reply, quoted send, forward, react, edit, star, pin, unpin and click-button; a reply or forward of it sent the deleted content back to the chat.
- Baileys: a message deleted for everyone before the gateway finished processing it (while its media downloads, or replayed together with its delete on reconnect) is no longer announced with its content after `message.revoked`, and does not become the chat preview.
- Baileys: an edit that arrives while its message is still downloading is no longer lost: `message.received`, the stored copy and the chat preview carry the edited text.
- The dashboard dev server proxies only `/api/` paths, so a full reload of the API Keys page (`/api-keys`) loads the dashboard instead of being forwarded to the backend.
- The dashboard Chats thread renders an `@<digits>` mention as `@FirstName` when that participant has posted in the loaded thread and their id matches the digits in the body. This covers whatsapp-web.js, where the author id and the mention carry the same digits. On Baileys the author is normalized to the phone number when the lid mapping is known while the body keeps the lid digits, so those mentions stay as WhatsApp sent them, as does any mention of someone who has not posted. The resolved name renders inside its own `<bdi>` element, outside Linkify's `ignoreTags`-respected walk, so a push name can never become a clickable link, however it's spelled. Thanks @TanmayChachra.
- The dashboard Plugins page shows a plugin's status and type in the selected language; they rendered as raw English values (`installed`, `extension`) in every locale.
- On Baileys, quoting, reacting to, forwarding, editing or deleting a message the moment it arrives or is sent no longer fails intermittently with `Message <id> not found`: a lookup of a message whose store write is still in flight now waits for that write.
- On Baileys, a message WhatsApp re-delivers while its first copy is still being stored is no longer dispatched twice.
- Baileys: an edit, revoke or reaction that WhatsApp delivers inside a wrapper message is no longer dropped, so `message.edited`, `message.revoked` and `message.reaction` fire for it.
- Baileys: a WhatsApp-side unlink clears the session's stored messages and its persisted chat mute, archive and pin state, and an API logout now clears that state too, so a re-linked account no longer inherits the previous account's flags.
- Baileys: a failed chat-state read no longer resets a chat's persisted mute, archive and pin flags, and a chat list no longer queries the database once for every chat that has no stored state.
- Baileys: a chat muted "Always" reads as muted indefinitely instead of unmuted.
- Baileys: marking read or unread, clearing, archiving and deleting a chat WhatsApp addresses by the contact's lid work with the `@c.us` id `GET /chats` returns, instead of answering `success: false`.
- Baileys: `POST /api/sessions/:sessionId/chats/read` without `messageIds` acknowledges the chat's newest received message and answers `success: false` when none is known; after a reply sent from the phone it sent no receipt and still answered `success: true`.
- Baileys: muting, pinning, labelling, starring and deleting for me a chat WhatsApp addresses by the contact's lid target that chat; mute and pin added a second row for it to `GET /chats`.
- Baileys: a chat deleted through the API or on the phone leaves `GET /chats`, and its stored mute, archive and pin state is cleared.
- Baileys: a session start reloads its chats' mute, archive and pin state from the database, so a change made on another node shows up.
- Baileys: a document sent from a URL whose host sends no Content-Type goes out as `application/octet-stream` instead of `application/pdf`.
- Baileys: a call whose rejection failed can be rejected again instead of answering `404`, unless the session was disconnected meanwhile.
- Baileys: two quick archive, mute or pin changes to a chat no longer lose one of the two.
- Baileys: `GET` channel and channel subscribe return the channel's name, description, invite code, subscriber count and verified flag, with `createdAt` as a number; only `id` and a string `createdAt` came back.
- Baileys: delete for everyone on a message the account cannot revoke (another sender's message in a 1:1 chat, or in a group it does not administer) deletes it for the account only, as on whatsapp-web.js, instead of reporting success and deleting nothing. When the group's member list shows no row the gateway can identify as the account, the revoke is still sent.
- Baileys: the group list and group info recognise the account by its own lid in a lid-addressed group, so `isAdmin` and `isReadOnly` are right there, and an admin's delete for everyone in such a group is sent as a revoke.
- Baileys: the chat preview follows an edit or a delete of the chat's last message, including one made through the API and an inbound revoke.
- An image, video or audio sent by URL whose host answers with no Content-Type, or a generic `application/octet-stream` one, goes out as `image/jpeg`, `video/mp4` or `audio/mpeg` instead of under that generic type, which whatsapp-web.js delivered as a document.
- Baileys: a message sent through the API becomes the chat's last message, so chat lists sort and preview by it.
- Baileys: `DELETE /api/sessions/:sessionId/status/:id` addresses the revoke to the recipients the status was posted to; it was addressed to nobody before.
- Baileys: `BAILEYS_LOG_LEVEL` diagnostics keep an error's message and stack instead of logging `err: {}`.
- Baileys: a catalog product listed without a price omits `price` and `priceFormatted`, and one without a currency omits `currency`, instead of returning `null` or a `NaN` price, and a product card for it no longer sends `NaN`.
- whatsapp-web.js: stopping, deleting or logging out a session while Chromium is still launching no longer leaves a logged-in browser running that nothing owns.
- whatsapp-web.js: a session that reported connected keeps its credentials when the readiness deadline fires right after the event-bridge reload, instead of being forced to pair again.
- whatsapp-web.js: a chat history read with a zero, negative or non-numeric limit returns the default 50 messages instead of every loaded message, and a plugin's `ctx.engine.getChatHistory` coerces a non-numeric limit the same way.
- whatsapp-web.js: button, list and template-button replies arrive as type `text`, as on Baileys, instead of `unknown`, and rows stored with the old tokens are backfilled at boot. Rows earlier releases stored as `unknown` keep that type.
- whatsapp-web.js: posting a status no longer downloads its own media a second time from the echo event.
- whatsapp-web.js: the auto-resolved WhatsApp Web pin is refreshed daily instead of held for the life of the process, where it eventually pointed at a build the registry had deleted.
- A `WWEBJS_AUTH_TIMEOUT_MS` above about 24.8 days no longer fails every session start with `504`.
- The lid-to-phone cache keeps the most recently written mappings after a restart instead of evicting them first.
- `GET /api/infra/engines` lists channels, status updates and catalog among the Baileys features.
- A session named after another session's id no longer moves that session's WhatsApp credentials onto itself at boot.
- A session with a reconnect base delay above about two minutes now reconnects while the liveness watchdog keeps reporting its wedged engine, instead of having the reconnect pushed back on every report.
- A session that recovers on its own after the liveness watchdog scheduled a reconnect is no longer torn down when that reconnect fires.
- A `null` `maxReconnectAttempts` or `reconnectBaseDelay` in a `POST /api/sessions` config means the default (unlimited attempts, 5000 ms) instead of turning auto-reconnect off.
- Message history keeps a revoke or edit that arrives while the `message:received` hook chain is still running, instead of storing the original content.
- `API_MASTER_KEY` is trimmed before the first admin key is seeded, so a trailing newline no longer seeds a key that can never authenticate.
- On a multi-node deployment, `GET /api/sessions` and the MCP session tools report `engineLoaded: true` for a session another live node runs, so the dashboard offers Stop, Logout and Force-kill for it instead of Start. With `NODE_URL` set on every node those actions are forwarded to the owner; without it only the owner can act on the session.
- With `RESOLVE_LID_TO_PHONE=true`, one transient lookup failure no longer stops a sender's phone from ever being resolved again.
- Bulk media sent as base64 without a mimetype is stored with the mimetype it was sent with, so the media endpoint serves it, and a bulk media URL without a mimetype takes the fetched Content-Type instead of a hardcoded one.
- Bulk sends pass the recipient `chatId` in the `message:sending` and `message:failed` hook input, as single sends do.
- Deleting a session during a large history sync no longer leaves orphan message rows, and deleting a session removes its stored statuses and chat mute, archive and pin state at once.
- `GET /api/sessions/:sessionId/presence/:chatId` answers JSON `null` when nothing is reported, as documented, instead of an empty body.
- Forwarding to a node whose `NODE_URL` has a path prefix keeps the prefix.
- Product sends count toward the send failure breaker like every other send.
- `GET /api/plugins/:id/health` reports a sandboxed plugin whose worker crashed, failed to enable or is disabled as unhealthy.
- Removing a row from a plugin config array of masked secrets keeps each remaining secret on its own row. Where the rows cannot be told apart without their secrets (bare secrets, or rows that differ only by a secret), a removal is refused with a request to re-enter the remaining values, instead of keeping the removed secret and dropping a kept one. Deleting one row and adding one in the same save keeps the list's length and is still read as an in-place edit.
- With `QUEUE_ENABLED=true`, ingress deliveries that share a provider delivery id across instances or plugins are no longer dropped as duplicates.
- The ingress reconciler no longer stalls on pending rows of a disabled or deleted instance, and an ingress job failed by BullMQ stall exhaustion writes a dead-letter row and fires `ingress:error` instead of being lost.
- The ingress reconciler no longer counts a stranded delivery as delivered when its queued job had already failed; the dead-letter row stays redrivable.
- An integration instance created without a `verifyToken` gets a generated one, as documented, so a GET verification handshake can succeed; the dashboard shows it once when the instance is created.
- `ctx.storage.list()` no longer returns the plugin package's `manifest` and `package` files as storage keys, and an in-place plugin update keeps legacy (pre-encoding) storage files.
- `GET /api/plugins/catalog` answers `400` instead of `500` for a catalog with a non-object entry.
- A plugin instance PATCH whose config is rejected, or whose save fails, changes nothing, instead of leaving `enabled` changed.
- `PUT /api/sessions/:sessionId/webhooks/:id` answers `400` instead of `500` when `url`, `events`, `headers`, `active` or `retryCount` is null.
- Webhook deliveries drop connection-level custom headers (`Connection`, `Content-Length`, `Expect`, `Keep-Alive`, `TE`, `Trailer`, `Transfer-Encoding`, `Upgrade`); `Expect`, `Keep-Alive`, `Transfer-Encoding`, `Upgrade` or a wrong `Content-Length` made every delivery fail.
- Values saved from Dashboard > Infrastructure that contain `#`, quotes or leading or trailing spaces are written so the next boot reads them unchanged; a database, Redis or S3 password with a `#` was truncated, which could keep the gateway from starting.
- Restoring a data backup reloads the cached chat mute, archive and pin state instead of serving and later rewriting the pre-restore values.
- Switching from external S3 to built-in MinIO creates MinIO with the credentials the restarted gateway uses.
- With Redis-backed rate limiting, `Retry-After` reports when the block lifts instead of the full block duration.
- The REST API, Bull Board, `GET /api/health` and MCP accept the `Bearer` scheme in any letter case.
- PostgreSQL boot migrations no longer inherit `DATABASE_STATEMENT_TIMEOUT_MS`, so a long migration during an upgrade is not cancelled at 30 seconds.
- `PUPPETEER_ARGS` keeps a comma inside a flag value, such as `--window-size=1280,720`.
- Boot validation catches `MAIN_DATABASE_NAME` pointing at the data database's default SQLite file.
- The production weak-secret refusal names `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` instead of the legacy variable names.
- Boot fails on a non-integer `STORAGE_EXPORT_TTL_MS` or `STORAGE_EXPORT_SWEEP_MAX_AGE_MS` and on a timer above 2147483647 ms for `STORAGE_EXPORT_TTL_MS`, `MESSAGE_REAPER_INTERVAL_MS`, `WEBHOOK_RECONCILE_INTERVAL_MS` and `INGRESS_RECONCILE_INTERVAL_MS`; such values deleted export archives within milliseconds or fired every millisecond.
- Updating an automation rule with a `null` `name`, `replyText`, `cooldownSeconds` or `enabled`, or an integration instance with `enabled: null`, answers `400` instead of `500`.
- `GET /api/audit` answers `400` for a repeated or unknown `action` or `severity`, and breaks `createdAt` ties by id so pages never overlap.
- The top-chats statistics no longer label a group with one member's name; a group's `chatName` is `null`.
- Automation rules without a `kind` condition no longer auto-reply to channel posts, broadcast-list messages or status updates.
- `scripts/restore.sh` works on the compose named volume and the Helm PVC: `OPENWA_RESTORE_SNAPSHOT_DIR` moves the pre-restore snapshot off the read-only container root, and the restore runbook gives the in-image commands.
- `scripts/restore.sh` takes every pre-restore snapshot before it writes anything, and copies what a symlinked data dir points at; the snapshot of a symlinked data dir was a link to the live data the restore then overwrote.
- `scripts/restore.sh` restores a state directory that is its own mount point in place, instead of emptying it and then failing to re-create it.
- `scripts/restore.sh` removes leftover SQLite `-wal`, `-shm` and `-journal` files before restoring a database; a stale write-ahead log brought the replaced rows back.
- `scripts/restore.sh` places databases, sessions, media and plugins where the archive's `.env.generated` points, since that file replaces the target's.
- `scripts/backup.sh` archives a symlinked sessions, Baileys, media or plugins directory by its content, and `scripts/restore.sh` refills it through the link instead of replacing the link.
- The Helm chart renders whole-number `env` and `secretEnv` values from a values file as integers instead of exponent notation such as `5.24288e+07`.
- `scripts/backup.sh` and `scripts/restore.sh` read `.env` lines with CRLF endings or spaces around `=` as the app does, follow the app's fallback from a leftover `STORAGE_LOCAL_PATH=./uploads` to `./data/media`, handle the admin key at `BOOTSTRAP_KEY_FILE`, and warn about missing media and legacy `./plugins` code the archive does not carry.
- `scripts/restore.sh` stops before replacing any database when a target it would write cannot be written, instead of leaving a half-restored install.
- The bundled compose files forward `DATABASE_SSL` and `DATABASE_SSL_REJECT_UNAUTHORIZED`, so TLS to a managed PostgreSQL set in `.env` takes effect.
- `docker-compose.dev.yml` publishes the API on `API_PORT`, as `.env.example` documents.
- Dashboard Chats no longer shows the previous session's chat list when that list arrives after a session switch, and changing the UI language no longer resets Chats to the first session or closes the open chat.
- Dashboard Chats: a message sent or received while a chat's first page is loading no longer disappears when the page lands, and text typed next to an audio attachment stays in the input instead of showing as sent, since audio carries no caption.
- Dashboard Chats offers no reply, react or delete on a message that is not sent yet, which could only fail.
- Dashboard Chats lists a chat as soon as its first message arrives instead of after a reload, and a failed background refresh of the chat list keeps the list on screen instead of emptying it.
- Dashboard Chats: a document's caption shows in its bubble, a file the browser cannot type is sent as a document instead of failing with `400`, sends without a message id no longer replace each other, a send that finishes after a session switch no longer reorders the other session's list, and a search result in a session that is not connected shows a warning instead of an empty, mislabeled session.
- Dashboard: message types and chat kinds read as words in the selected language in the reply banner and quote, the chat list, the messages-by-type chart, and the webhook filter tags and summary; a chat whose newest message is media no longer reads "No messages yet".
- Dashboard: the media viewer saves an image under its file name instead of its caption, and the chat header shows the right country code for three-digit codes and for +7 numbers.
- Dashboard: the audit CSV export retries a briefly throttled page, exports at most the newest 10,000 rows with a warning when there are more, keeps the rows fetched so far and asks to wait when the gateway keeps throttling the walk, and shows an error instead of quietly downloading only the current page.
- Dashboard: Infrastructure holds its form until the saved config has loaded, so Save can no longer overwrite the stored database, S3 and engine settings with defaults, and saving a built-in Postgres or Redis no longer stores a password the bundled container never receives.
- Dashboard: clearing a plugin instance's session scope returns it to all sessions instead of silently keeping the old scope, and a per-session plugin override the gateway rejects shows the error instead of "Saved".
- Dashboard: a newly linked session's card shows its phone and last-active time without a reload, and a slow QR answer no longer reopens a closed QR modal or replaces another session's QR.
- Dashboard: a failed background refresh keeps the last overview on screen instead of replacing the page with an error, and cancelling a bulk batch in Message Tester no longer flips back to Processing when a progress poll answers late.
- Dashboard: the new-session form refuses names shorter than 3 characters, and pressing Enter twice no longer sends two create requests.
- Dashboard: clearing an optional plugin config field clears the stored value, and the API Keys page shows a load or permission error instead of an empty list when the keys cannot be read.
- Dashboard: clearing a plugin's per-session override shows the Global values, so the next Save override no longer restores the cleared ones.
- Dashboard: turning off a built-in Postgres, Redis or MinIO on the Infrastructure page and restarting stops its container.
- Dashboard Sessions: an older list response no longer overwrites a newer status, the session detail modal follows status changes while open, and a pairing code no longer lands in a modal opened for another session.
- Dashboard: double-clicking Create no longer registers a webhook twice, an audit export whose search matches nothing says so, and call, order and product slices in the messages-by-type chart get their own colors.
- Dashboard: operator and session-scoped keys can post a status and open Channels, which depended on the admin-only engine route.
- Dashboard: Infrastructure keeps the form and the restart dialog on screen when a background status refresh fails, Templates and Message Tester report a failed sessions or groups read instead of an empty state, and the webhook Create button stays disabled until a session and URL are set.
- Dashboard: a search hit from another session opens that session's chat, a failed 'load more' in global search keeps the results already shown, a session status push right after a create or delete no longer drops or revives a card, and the audit export no longer repeats a row written during the walk.
- Dashboard: relative times use the singular or plural the count needs ("1 hour ago"), and Arabic status counts of 100 or more use the grammatical singular.
- Dashboard: the page search boxes show keyboard focus, the Infrastructure storage badge is translated, and the signed-in role is kept per browser tab with its API key instead of in storage shared by every tab.
- Dashboard: the session proxy settings are translated in 11 locales and the partial-export media warning in 10, together with the proxy Save button and the webhook chat-kind filter, the Telugu status composer and channel messages are translated, and counts that are exact multiples of a million render in the plural in French, Spanish, Italian and Portuguese.
- Dashboard: the Templates sidebar item is translated in Arabic, Hebrew, Telugu and both Chinese locales.
- JavaScript SDK: requests no longer fail with "Illegal invocation" in browsers and Workers, with or without an injected fetch; `timeoutMs` 0 or `Infinity` turns the timeout off instead of aborting every request after 1 ms, and a value that is not a non-negative number (an empty variable, `30s`) throws a `TypeError`; and an error body without the usual envelope is shown as JSON instead of `[object Object]`.
- SDKs: a caller header that differs only in letter case from `X-API-Key` or `Content-Type` no longer goes out next to the SDK's own value.
- PHP SDK: the readiness `503` throws `OpenWAServiceUnavailableException` instead of an "Array to string conversion" error, and an `http://` base URL is logged with `error_log()` instead of raising a PHP warning; `allowInsecureHttp` silences it.
- Java SDK: `CatalogProduct.price` is a nullable `Double`, so a product without a price no longer breaks `catalog.products()`.
- Go SDK: a `429` or `503` whose `Retry-After` outlasts the remaining timeout is returned at once instead of sleeping into a `TimeoutError`.
- Go SDK: `CatalogProduct.Price` is nil for a product without a price instead of reading as 0.
- Go SDK: the opt-in retry policy does not retry a `429` whose body carries `code: "SEND_PACING_LIMITED"`.
- PHP SDK: the insecure-http warning fires for an upper-case `HTTP://` base URL and no longer fires for `http://LOCALHOST`.

### Documentation

- An n8n example forwards incoming WhatsApp messages to a Discord channel with n8n's built-in Webhook and HTTP Request nodes, without the OpenWA community node. Thanks @probably-ABHINAV.
- The API reference covers `engineLoaded` on multi-node deployments, the new `403`, `404`, `429` and `501` answers, the connection headers dropped from webhook deliveries, the WebSocket subscribe limits, `sessionScope: null` on instance PATCH, optional product price and currency, the production validation error body, the webhook delivery id and idempotency key shapes, node-local stats, and pinned install and catalog URLs.
- The webhook signature snippets return `false` on a missing or malformed signature header instead of throwing.
- README and the migration guide say a compose profile only starts its container and list the settings that point OpenWA at it, and the migration guide's permission advice, legacy PostgreSQL steps and rollback pointer are corrected.
- The troubleshooting guide no longer suggests running the container as a non-root user, maps a session that is not ready to `400` or `409`, and no longer says the shipped compose file includes a TLS proxy; the n8n guide reads delivery-failure rows correctly.
- The engine capability matrix says `ENGINE_TYPE` selects one engine for the whole deployment and records the Baileys delete fallback, the Baileys status revoke `403` and the whatsapp-web.js `501` refusals.
- The scaling guide says which session list and stats fields reflect the answering node, and the plugin guide documents the recipient `chatId` in bulk send hook input and the install pin rule.
- The SDK READMEs and SDK reference create a session and pass its id, not its name, and `.env.example` says a malformed or non-positive value for a boot-validated setting stops the gateway.
- The maintenance runbook and the backup FAQ back up inside the container under the production compose, the version rollback reloads a PostgreSQL data store from the pre-upgrade dump, and the migration guide covers an upgrade from an image without `scripts/backup.sh`.
- The rollback and restore runbooks load a PostgreSQL dump into an empty database inside the built-in `openwa-postgres` container, and the backup docs keep the password out of `DATABASE_URL` and say the local media directory is archived under `STORAGE_TYPE=s3` too.
- The SDK READMEs name the transient statuses, and the Go README states that a `POST` or `PATCH` is never retried after a network error and only on `429` or `503`.
- The SDK docs say the rate limiter's `429` carries its delay only in `Retry-After` and that a `SEND_PACING_LIMITED` refusal waits `retryAfterSeconds`, and describe `engineLoaded` on multi-node gateways; the metrics reference lists its `401`, `404` and `429` in one place; the backup runbook and script headers give the real path order; and the upgrade hazards cover PostgreSQL upgrades from 0.19.0 to 0.21.x images, which ship no `pg_dump`.
- The migration guide's SQLite-to-PostgreSQL script copies `chat_states` and `webhook_outbox_events`, the storage export `download` field is documented as a server-side path, the retention docs cover `webhook_outbox_events`, live chat history is documented as oldest first, and the `GET /api/infra/engines` example shows real feature tokens.

### Upgrade notes (behavior changes)

- Baileys: `DELETE /api/sessions/:sessionId/status/:id` answers `403` for a status this session did not post in the last 24 hours (one posted from the phone or from another node, or before the session's engine was last created by a restart, a stop and start, or a reconnect the gateway runs itself), because its recipients are unknown; it answered `200` without revoking anything.
- whatsapp-web.js: a reply, location or contact card to a channel or a status/broadcast list, and a poll or sticker to a status/broadcast list, answer `501` where they answered `500`; nothing is sent, and the send breaker no longer counts them.
- whatsapp-web.js: adding a label id the account does not have answers `404` where it answered `200`.
- `POST /api/sessions` refuses a `config` that is not a JSON object with `400`.
- Boot fails on a `DATABASE_TYPE`, `ENGINE_TYPE` or `STORAGE_TYPE` with surrounding whitespace; on a malformed, zero or negative value for the chat-media, status and S3 re-probe settings (a negative `CHAT_MEDIA_ARCHIVE_TTL_DAYS`; 0 still means keep forever); and on a timer above 2147483647 ms for the chat-media and status orphan sweeps, `S3_REPROBE_INTERVAL_MS` and `MEDIA_CONVERSION_TIMEOUT_MS`. Boot and `migration:run` also fail on SQLite when `MAIN_DATABASE_NAME` names the data database file, including the default `./data/openwa.sqlite` when `DATABASE_NAME` is unset; point one of them at a separate file. `migration:run` applies the same `DATABASE_TYPE` rule.
- whatsapp-web.js: button, list and template-button replies are type `text` instead of `unknown` in webhooks, storage and message-type filters, and stored rows with the old tokens are rewritten at boot. Rows earlier releases stored as `unknown` keep that type.
- Baileys: reply, quoted send, forward, react, edit, star, pin, unpin and click-button on a message deleted for everyone answer `404` where they answered `200`.
- Java SDK: `CatalogProduct.price` is a nullable `Double` instead of a `double`; recompile against it and check for `null` before unboxing. JavaScript SDK: `CatalogProduct` `price`, `currency` and `priceFormatted` are optional.
- Go SDK: `CatalogProduct.Price` is a `*float64` instead of a `float64`; check for nil before dereferencing.
- An automation rule that should answer channel, broadcast-list or status messages needs an explicit `kind` condition; a rule without one skips those chats.
- `scripts/restore.sh` refuses an archive whose state directory was stored as a symlink by an older `backup.sh`; take the backup again with this version.
- With `BOOTSTRAP_KEY_FILE` set, `scripts/restore.sh` writes the admin key there and refuses to start when that path cannot be written.
- Baileys: delete for everyone on a message the account cannot revoke now deletes it, with its media, for the account only and still answers `200`; it used to change nothing.
- Sessions deleted on 0.23.5 or 0.23.6 left their auth directories on the data volume, and upgrading does not remove them: delete the directories under the session data path and the Baileys auth dir whose session id no longer exists, drop backups that carry them, and remove the device under Linked Devices on the phone.
- `GET /api/plugins/:id/health` reports a sandboxed plugin that is disabled or whose worker crashed as unhealthy, so health-based alerting also fires for a plugin disabled on purpose.
- `NODE_URL` keeps its path when a request is forwarded, so the path must be only a reverse-proxy prefix: a `NODE_URL` ending in `/api` now forwards to `/api/api/...`.
- With `QUEUE_ENABLED=true`, ingress job ids change format. Let pending ingress rows drain (no row pending for `INGRESS_RECONCILE_GRACE_MS`) before upgrading, or a delivery replayed across the upgrade can be dispatched twice.
- Integration instances created without a `verifyToken` before this release still have none; recreate one to get a generated token.
- Compose installs whose `.env` came from a template older than 0.18 may still carry uncommented `DATABASE_SSL=false` and `DATABASE_SSL_REJECT_UNAUTHORIZED=true`. Compose now forwards both, so they override TLS settings saved in the dashboard; comment them out or delete them. The gateway logs a warning at boot when a forwarded value differs from the one saved in the dashboard.
- A WebSocket `subscribe` whose `sessionId` is not `*` or a session id of at most 128 safe characters answers `INVALID_SESSION`, and a connection can hold at most 4096 subscriptions (`TOO_MANY_SUBSCRIPTIONS`).
- `GET /api/metrics` answers `429` after 10 failed token attempts from one client within a minute.

### Security

- Baileys: an inbound edit, revoke or reaction that targets a stored message from another chat, or an edit or 1:1 revoke from someone other than the author, is dropped. Any contact who knew a message id could rewrite or erase the stored copy of a message and trigger `message.edited` or `message.revoked` for it. The check needs the original in the Baileys message store, so it does not cover messages imported by the history sync at link time or older than the newest `BAILEYS_MESSAGE_STORE_LIMIT` messages, and a group revoke is checked for the chat only, since an admin may revoke anyone's message.
- Baileys: a message retry request is no longer answered with a stored message from a different chat; a requester whose lid neither the session nor Baileys can map to a phone number is still answered.
- A WebSocket `subscribe` with an oversized `sessionId` retained about 20 MB of room names per frame, so any valid API key could exhaust the gateway's memory; the id is now validated and subscriptions per connection are capped.
- Baileys: link previews scan the fetched page in linear time; a crafted page could stall the whole process for over a minute.
- `GET /api/metrics` bounds failed `METRICS_TOKEN` attempts per client, so the token can no longer be guessed at full speed.
- Plugin log metadata can no longer overwrite a log line's level, context, message, timestamp or trace.
- Backup archives under `./backups` and restore snapshots (`*.pre-restore-*`) are ignored by git and kept out of the Docker build context; they hold the admin API key, WhatsApp credentials and database copies.
- Deleting a session removes its whatsapp-web.js and Baileys auth directories; they stayed on the data volume, and in every later backup, still linked to the WhatsApp account.
- Baileys: a text status containing a URL no longer reaches the library's own link-preview fetcher.
- The audit CSV export quotes a bare carriage return and neutralizes cells that start with a tab or carriage return as formula triggers.

## [0.23.6] - 2026-09-23

### Added

- API keys can carry an `allowedChats` allowlist next to `allowedSessions`, scoping a key to a chosen set of groups and contacts (omit or leave empty for unrestricted). A restricted key is refused with `403` on every route not explicitly marked safe, and on a marked route each chat it names is checked against the allowlist, with identity resolved through the `lid_mappings` table so a phone entry also matches its resolved `@lid` form; of the list routes only `GET /sessions/:sessionId/chats` is usable, and it filters before paginating. Thanks @bhavyachopra99 and @lasithadilshan.
- Baileys inbound button, template quick-reply, list-row and native-flow replies arrive as `type: "text"` with a structured `button { id, text? }` on `message.received` (whatsapp-web.js still has no interactive reply fields). The REST chat-history route is whatsapp-web.js only and does not carry these fields. Thanks @gabrielmmoraes1999.
- Baileys inbound business prompts that offer clickable buttons (or list rows) also carry `buttons: [{ id, text }, …]` on `message.received` (URL/call CTAs are omitted, since they cannot be clicked), so choices like Sim/Não are no longer flattened away into `body` only. Thanks @gabrielmmoraes1999.
- `POST /api/sessions/:sessionId/messages/click-button` sends a structured button/list reply against a stored WhatsApp Business prompt on Baileys (whatsapp-web.js returns `501`). Classic `buttonsMessage` / `templateMessage` / `listMessage` prompts are supported; native-flow `interactiveMessage` replies are unverified. The SDKs expose it as `messages.clickButton` (JavaScript, Java, PHP), `messages.click_button` (Python) and `Messages.ClickButton` (Go). Thanks @gabrielmmoraes1999.
- The dashboard Chats thread shows a quote preview and call detail on history-loaded messages, which previously rendered on live messages only. Thanks @gabrielmmoraes1999.
- The dashboard Chats thread renders inbound Baileys prompt `buttons` and taps them through `POST .../messages/click-button`; prompt choices are also kept in persisted message `metadata` so they survive reload for rendering. Clicking still requires the prompt to be in the engine store, so an evicted prompt 404s. Thanks @gabrielmmoraes1999.
- Webhook and automation filters accept a `chatId` condition, so a webhook can be scoped to specific groups or chats instead of only to a sender ([#1634](https://github.com/rmyndharis/OpenWA/issues/1634)). Thanks @krishshah9944 and @bhavyachopra99.
- The dashboard Message Tester sends to several groups at once: the Group dropdown is now a searchable checkbox list, and each selected group is messaged in turn ([#1650](https://github.com/rmyndharis/OpenWA/pull/1650)). Thanks @C24212.
- The dashboard Templates list has a delete button on each row, so a template can be deleted without opening it in the editor first. Like the editor's delete button, it shows only for keys that can write templates. Thanks @C24212.
- On the dashboard Chats page, Escape closes the open chat, channel or status viewer and returns to the list. It leaves the key alone while a dialog, a menu or the media viewer is open, since those handle Escape themselves. Thanks @C24212.
- The dashboard Message Tester's Bulk mode can attach a file or a media URL, sent as image, video, audio or document, with the message text as the caption of an image, video or document; audio carries none, so text next to audio is refused. An inline file too large to repeat for every recipient is refused before sending. Thanks @C24212.
- The dashboard sidebar tells admins when a newer OpenWA release exists, as a link to its release notes next to the version. `GET /api/infra/update-check` (ADMIN) reads the latest published GitHub release through the SSRF-guarded fetch and caches it for six hours, and a failed check never surfaces as an error; `UPDATE_CHECK_ENABLED=false` turns the request off ([#988](https://github.com/rmyndharis/OpenWA/issues/988), [#1678](https://github.com/rmyndharis/OpenWA/issues/1678)). Thanks @voosam and @OneArmArmy for the request.
- whatsapp-web.js sessions log the WhatsApp Web build their page actually runs when they reach `ready` (`web_version_running`), and warn with both builds when it is not the pinned one (`web_version_pin_not_applied`), since a pin is not guaranteed to hold ([#1679](https://github.com/rmyndharis/OpenWA/issues/1679)). Thanks @DavidgFernandes for the report.

### Changed

- Baileys `listMessage`, `buttonsResponseMessage`, `templateButtonReplyMessage` and `listResponseMessage` now classify as `type: "text"` (they previously fell through to `unknown`). Consumers filtering on `type` will see those shapes as text. Thanks @gabrielmmoraes1999.
- The PostgreSQL data connection is pinned to UTC: parameters bind as UTC, naive timestamps read back as UTC, every pooled connection sets its session `TimeZone`, and boot fails when the effective zone is not UTC year round.
- Credentials on a `socks4://` session proxy are reported at session start as unauthenticatable: SOCKS4 sends the user name as the connect request's user id and drops the password.
- whatsapp-web.js clicks a `WWEBJS_ONBOARDING_CONTINUE_LABELS` label only on a button inside a visible dialog. It matched any visible button with that exact text anywhere on the page, and every click counts toward the limit that moves a ready session to `action_required` ([#1679](https://github.com/rmyndharis/OpenWA/issues/1679)). Thanks @DavidgFernandes for the report.
- The `session:created` plugin hook carries the session in the REST API shape, without `proxyUrl` or `config`, as `session:deleted` already did.
- `POST /api/plugins/{id}/disable` on the engine `engine.type` selects answers `success: false` instead of reporting a disable that never took effect.
- whatsapp-web.js sessions with no WA Web version pin no longer read or write `./.wwebjs_cache/`, so they always load WhatsApp's live build.

### Fixed

- The dashboard Chats page drops a staged reply when another chat or session is opened, so a text send there no longer fails with `404` and a media send no longer quotes the previous chat's message.
- whatsapp-web.js chat history resolves each message's sender through `getContact()`, as the live `message` handler already does, so a group participant outside the account's contacts gets a sender label in history too. Thanks @TanmayChachra.
- A WebSocket client that emits without an ack callback now receives command replies at all. The gateway answered by returning a frame, which Socket.IO delivers through the ack callback and nowhere else, so a client written to the documented `message` event saw no subscribe confirmation, no pong, and none of the refusals, including the session-scope denial. Replies now go out on `message` as well as through the ack.
- A Baileys message the account sent from its phone is no longer lost when the message store cannot be read. The repeat-delivery check threw on a locked database or an unparseable row and the message was dropped with it, and WhatsApp does not re-deliver one it has already acked; the check now fails open, so at worst such a message is reported twice rather than never.
- Baileys `editMessage` answers with the edited message's id and original send time instead of the edit envelope's. The id named a message no route could address, and both fields disagreed with the whatsapp-web.js engine, which reports the message rather than the edit.
- Deleting a Baileys message for yourself works again. `DELETE /api/sessions/:sessionId/messages/:messageId` with `forEveryone=false` builds the request from the stored message's send time, and the message store returns that field as a string rather than the number its type promises, so every such call failed with `500` before anything reached WhatsApp.
- Saved Baileys contacts are no longer evicted by peers seen once in a group or a broadcast. Both populations shared one capped map, so a busy session answered `GET /api/sessions/:sessionId/contacts` with fewer and fewer of the contacts the account actually saved. `BAILEYS_SESSION_STORE_MAX_ENTRIES` now bounds the peer side of that map; the saved side is bounded by the account's own address book.
- A Baileys business prompt no longer offers a call-to-action as a clickable choice. A button that opens a URL or dials a number reached `buttons[]` on `message.received` and was accepted by `POST /api/sessions/:sessionId/messages/click-button`, although WhatsApp has no reply form for it.
- A webhook or automation filter written against an `@lid` chat or sender keeps matching once the gateway learns that identity's phone number. Only the event side was resolved through the lid mapping, so an exclusion started delivering the chat it was meant to keep off the wire, and an inclusion stopped delivering, with the rule still reading correctly in the dashboard.
- An ingress delivery whose dedup header is present but blank is keyed on the body hash instead of on the empty string. Every such delivery shared one key, so all but the first were dropped with no job enqueued and no dead-letter row, while each provider was answered with the route's success ack.
- `POST /api/sessions/:sessionId/automation-rules` answers `404` for a session that does not exist, instead of letting the foreign key surface as `500`.
- A session proxy whose credentials contain a bare `%` is refused by `POST /api/sessions` and `PATCH /api/sessions/:sessionId/proxy` when it is set, instead of being stored and then failing every later start and every proxied URL fetch with an opaque `URI malformed`.
- A WebSocket handshake whose transport closes while the key is being validated no longer burns a slot of the per-key connection cap for the life of the process.
- A repeated query parameter on an ingress verification challenge is read as its first value instead of answering `500`: the value arrives from Express as an array and reached a constant-time compare that accepts only strings.
- A plugin's declared ingress ack can no longer write the response headers that decide how a browser treats its own reflected body, set a cookie on the gateway's origin, or take over how the response is framed and decoded. A declared content encoding described bytes the ack does not carry, so the provider failed to decode it and retried a delivery already queued; a declared transfer encoding re-framed a body the host had already given a length; and a declared `Trailer` made Node refuse to write the response at all. The declared content type still applies, through the allowlist that already governed it.
- An ingress route whose manifest declares a non-string ack body or header value is refused at install and at boot, naming the field, instead of loading and then answering every delivery with that part of the ack silently missing. An already-installed plugin with such a manifest stops loading on upgrade and is recorded in error until the manifest is corrected, which is the same treatment every other manifest fault gets.
- Uploading a zip whose trailer parses but whose directory does not answers `400`, not `500`.
- A `socks5://` or `socks4://` proxy at an IPv6 literal connects: the brackets `URL` keeps were going on the wire as part of a hostname.
- A Baileys session whose credentials carry no LID of their own no longer reports a `group.join` for a group it created itself: every LID comparison answered false, so the creator was never recognised. The session's own LID mapping settles it instead.
- Starting a session that turns out to be linked already no longer opens a QR modal over it, which then polled for a code that could never arrive. The decision now reads the list the dashboard re-reads after the start, not the state it held before it.
- `GET /api/sessions/:sessionId/contacts/:contactId` answers with the saved contact when the same person occupies two store entries, one keyed by LID and one by phone number. Only one of the two carries the saved name, and the lookup returned whichever it reached first, so a saved contact could answer with no name and `isMyContact: false`. A contact reached through its LID also carries its `number` now, read from the resolved id rather than from the LID key, and `GET .../contacts` lists such a person once instead of twice when both entries carry the saved name.
- A QR code that arrives while the dashboard is asking the server about a disconnect no longer has its modal closed underneath it. The handler blanks the displayed code, re-reads the session list, and closed the modal when the answer said no engine was left; a reconnect completing inside that window had already pushed a fresh, scannable code.
- Escape dismisses the Chats emoji picker instead of closing the whole conversation behind it.
- A click on a WhatsApp Business prompt quotes the prompt in the stored reply, so the dashboard renders the question above the answer instead of an empty quote box.
- A send that quotes a message stores the quoted text, whatever the send is. Only replies did: an image, video, document, location, contact, poll or text sent with `quotedMessageId` stored the quoted id with an empty body, and the dashboard drew a blank quote box above it. A quoted message that has no text of its own, a caption-less image for instance, still renders as an empty box; only its text is recovered here.
- A template prompt that numbers only some of its buttons no longer answers the bot with an index belonging to a different button. A template that carries its own numbering is answered with it, one that carries none is answered by position, and a choice left unnumbered inside a numbered template is answered by id alone, with no index at all. Such a choice is still offered in `buttons[]` and still accepted by the click route.
- Baileys sessions list the saved address book again after a process restart. WhatsApp sends neither history nor an app-state snapshot to a device that has synced once, and the contact store is in memory, so a restarted gateway answered `GET /api/sessions/:sessionId/contacts` with only the peers it had seen since. Each session now re-pulls the snapshot of the app-state collection that carries saved contacts, once per engine start. That also repairs a PARTIAL address book, which is the usual shape: during the initial sync the library's event buffer folds the saved-contact updates into the history batch it is already holding, where their names are stripped as chat titles, so the store keeps plenty of contacts with the saved ones missing. The list is also the address book only: a peer known by pushname alone is no longer listed, while `GET .../contacts/:contactId` still resolves it with `isMyContact: false`, and a chat title from history sync no longer overwrites a saved name. Thanks @gabrielmmoraes1999.
- whatsapp-web.js sessions send media again on the WhatsApp Web builds rolled out on 2026-09-17: the library spread the media model into the outgoing message after its id, and the model's private `__x_id` clobbered it, so every image, video, audio, document and status media send failed with `Data passed to getter must include an id property` while text kept working. An install-time patch carries upstream's one-line fix until a whatsapp-web.js release ships it ([#1643](https://github.com/rmyndharis/OpenWA/issues/1643), [#1636](https://github.com/rmyndharis/OpenWA/issues/1636)). Thanks @15874611923 and @Magnarks for the reports.
- An ingress route can declare `dedupOn: "body"` to key provider retries on the raw body instead of the delivery-id header. A provider that mints a fresh delivery id on every retry attempt, as supabase/auth does inside its hook retry loop, was never deduplicated when an ack was lost, so the contact received the message twice; routes that do not declare it keep the header ([#1641](https://github.com/rmyndharis/OpenWA/issues/1641)).
- Baileys sessions record a message the account sent from its phone while the gateway was down, and dispatch `message.sent` for it, as they already did for one sent while the gateway was online. The offline replay carried the same `append` tag as the library's echo of an API send, which the upsert handler dropped wholesale; it now skips only the ids this session sent itself, and the phone's reactions, edits and revokes from that window are replayed the same way ([#1667](https://github.com/rmyndharis/OpenWA/issues/1667)).
- Baileys sessions no longer drop the inbound messages WhatsApp queued while they were down. The offline replay is tagged `append`, which the upsert handler treated as history and skipped for anything older than the reconnect, so every message sent during an outage was never stored and never dispatched ([#1660](https://github.com/rmyndharis/OpenWA/issues/1660)). Thanks @fransarni for the report.
- A whatsapp-web.js session that comes up without its page-side call hook says so in the log instead of silently never reporting an incoming call. The library installs the hook only when the page's call-collection module exposes an `on` method, so a WhatsApp Web build that keeps the module but drops that method leaves calls undetected while messages keep working. The check stays quiet when it cannot tell, and is skipped entirely when the `patch-wwebjs-ready-sync` install-time patch is missing, since a session can then reach ready before the hook is installed and the warning would be false ([#1655](https://github.com/rmyndharis/OpenWA/issues/1655)).
- Stopping, unlinking or force-killing a session announces `session.status: disconnected` after the engine is released, not while it is still tearing down, so a dashboard tab or a webhook consumer no longer learns the session is down in the one moment the API still reports its engine as loaded. On whatsapp-web.js that window lasted as long as Chromium took to close, and left an open QR modal on a dead code with the started actions still offered ([#1649](https://github.com/rmyndharis/OpenWA/issues/1649)).
- The dashboard blanks a session's displayed QR code as soon as the session disconnects, so a code minted by a connection that is gone is never left on screen to be scanned ([#1649](https://github.com/rmyndharis/OpenWA/issues/1649)).
- A pairing-code request whose retry budget runs out on a reloading WhatsApp Web page answers `503` instead of `500`, so a client can tell a retryable transport failure from a broken gateway ([#1654](https://github.com/rmyndharis/OpenWA/issues/1654)).
- A re-delivery of an already-persisted ingress event is answered with the route's declared ack, with the same status and headers the first delivery received (a body template renders from the retry), instead of a hardcoded `200 duplicate` that bypassed the ack entirely. A provider that validates the ack no longer fails on the retry path dedup exists for ([#1638](https://github.com/rmyndharis/OpenWA/issues/1638)).
- The `session-alive` preflight's `503` carries a `Retry-After`, so a provider that retries a 503 only when that header is present comes back instead of failing the call; the rejection writes no dedup row, so the retry is treated as a new delivery ([#1639](https://github.com/rmyndharis/OpenWA/issues/1639)).
- A `429` from a rate-limit window carries a plain `Retry-After` in seconds alongside the existing `Retry-After-<window>`, which no HTTP client reads. The suffixed names stay, since they are what identify which window shed the request ([#1639](https://github.com/rmyndharis/OpenWA/issues/1639)).
- An ingress route's declared ack `content-type` of `application/json` or `text/plain` reaches the provider instead of being overwritten with `text/plain`, so a provider that requires `application/json` on a 200 or 202 accepts the ack; any other declared type is still sent as `text/plain` ([#1637](https://github.com/rmyndharis/OpenWA/issues/1637)). Thanks @wesamdev for the report.
- Restoring a data archive into PostgreSQL from a gateway that does not run in UTC no longer shifts every timestamp by the host offset, and no longer shifts it again on each further restore ([#1624](https://github.com/rmyndharis/OpenWA/issues/1624)).
- Retention sweeps on PostgreSQL delete the rows their window names instead of taking up to the host's UTC offset of younger rows with them, and the `today` message counts cover the host's local day.
- Session leases on PostgreSQL compare as instants across nodes in different time zones and across a daylight-saving change.
- Live WebSocket sockets are re-validated against the API-key table once a minute, so a key deleted, revoked, expired or narrowed on another node or by a direct database write drops its sockets there too, and a socket that connected while its key was being revoked no longer keeps that authorization for the life of the connection ([#1625](https://github.com/rmyndharis/OpenWA/issues/1625)).
- A WebSocket subscribe whose socket is evicted while it is in flight no longer registers its rooms after the disconnect.
- The dashboard no longer opens a QR modal after a start that left the session without an engine.
- A failed start in the dashboard that left no engine shows the gateway's error in a toast.
- The dashboard closes a session's QR modal when the session fails, or disconnects with no engine left, instead of leaving it spinning.
- The dashboard disables a session's Start and Reconnect buttons while its start request is in flight.
- whatsapp-web.js sessions no longer report a call rejection that did not stop the call: the call reject route answers `501` and `autoRejectCalls` logs a failed auto-reject.
- A Baileys session added to or joining a group emits `group.join`, as whatsapp-web.js already did.
- A send that fails inside the engine logs a warning carrying the session, chat, message id and the engine's error, where only Nest's generic `[ExceptionsHandler]` line recorded it before ([#1679](https://github.com/rmyndharis/OpenWA/issues/1679)). Thanks @DavidgFernandes for the report.
- A whatsapp-web.js send that fails inside the page reports what the page threw and the WhatsApp Web build that was running, in the failure log, the bulk batch result and the `message:failed` hook, instead of the minified `t: t` ([#1679](https://github.com/rmyndharis/OpenWA/issues/1679)). Thanks @DavidgFernandes for the report.
- whatsapp-web.js sessions reach ready in the Docker image, Compose and Helm when no WA Web version is pinned; the library's local HTML cache tried to write to the read-only app directory.
- A stopped built-in `openwa-postgres` container is started before the data connection dials it, instead of the gateway crash-looping at boot.
- `POST /api/infra/import-data` on PostgreSQL answers `imported: false` with the rejected row's database error instead of `500`.
- A fresh Baileys link pulls the saved address book once its initial sync ends, instead of keeping a partial one until the next reconnect.
- Baileys: a reaction made from the account's phone in a 1:1 chat is attributed to the account instead of overwriting the contact's reaction.
- Baileys: a re-delivered inbound message no longer reaches the `message:received` plugin hook a second time.
- Baileys: a refused channel follow or unfollow answers `403`, and an unknown channel or invite code `404`, instead of `500`.
- Baileys: a write to a group that no longer exists, picture changes included, answers the documented `404` instead of `403`; a group the account left still answers `403`.
- whatsapp-web.js: reply and forward on a chat the session cannot resolve answer `404` instead of a `500` that counted toward the send breaker.
- whatsapp-web.js: an unknown label id answers `404` instead of `500`, and adding or removing a label on an unknown chat answers `404` instead of reporting success.
- whatsapp-web.js: deleting a contact's status answers `403` instead of `500`.
- whatsapp-web.js: a browser command timeout on group, invite, label, contact and chat operations answers `503` instead of a false `404`, `400` or `success: false`.
- A media send by URL whose download fails answers `400`, or `413` over the size cap, instead of `500`, and no longer counts toward the send breaker; a failure before any response through a session proxy answers `503`.
- Media send, status, profile picture and group picture routes and the MCP send tools refuse a media `url` that is not an absolute http(s) URL, instead of sending it as garbled base64; a bulk item's `url` is checked after `variables` are applied.
- MCP tools refuse an empty `chatId`, `messageId` or `quotedMessageId`, as the REST routes do.
- `GET /api/stats/messages` counts `byType` within the selected period only.
- `POST /api/sessions/{sessionId}/templates` for a missing session answers `404` instead of `500`.
- `GET /api/search` refuses an `offset` above 100000 with `400` instead of returning the wrong page.
- A bulk batch whose `batchId` is `history` or contains `/`, `?` or `#` can be read and cancelled; `.` and `..` are refused with `400`.
- Bulk sends persist each item's own media and caption instead of the first media key in its content.
- Queued webhook deliveries use the webhook's current URL, headers and secret, and are dropped once the webhook is deleted, disabled or unsubscribed from the event.
- A `webhook:before` hook that returns a payload that is not an object no longer fails the delivery; its result is skipped, keeping any earlier hook's rewrite.
- A request forwarded to the node that owns the session is labelled `application/json`, so a form-encoded request no longer fails there with `400`.
- Filtering messages or statuses by phone or by `@lid` finds rows stored under the other form after the lid mapping has left the cache, and accepts an upper-case or `@hosted.lid` id.
- A human takeover keeps silencing bot plugins after the chat's lid resolves to a phone number.
- whatsapp-web.js group participant operations accept mixed-case and device-suffixed ids instead of reporting a member as not a member.
- A sandboxed plugin's send from an ingress handler or a timer no longer skips other plugins' `message:sending` vetoes and `message:sent`/`message:failed` hooks while one of its own hooks is pending.
- A sandboxed plugin's hooks run at the lowest priority its handlers ask for; a priority that is not a finite number runs at the default 100.
- A `message:received` or `message:sent` hook that returns `null` or a non-message no longer erases the message; its result is skipped, so the message and any earlier hook's rewrite are kept.
- An ingress ack `Content-Type` with malformed parameters is sent as its bare media type instead of answering `500` after the delivery was stored.
- Ingress manifests with an ack header value Node cannot send, a non-final ack status, a non-numeric `toleranceSec`, or a route that cannot travel as one URL path segment are refused at load, and minted ingress URLs percent-encode the route.
- `GET` and `DELETE /mcp` answer `405` instead of `404`, so Streamable HTTP clients stop reporting an SSE error on connect.
- A mixed-case or padded `POSTGRES_SCHEMA` is refused at boot, by the init script, by the migration CLI and on the Infrastructure page, instead of splitting the tables across two schemas.
- `backup.sh` fails before staging anything when `BACKUP_DIR` is not writable, such as the default on the container's read-only root, and names the `BACKUP_DIR` to use inside the container, plus the `TMPDIR` under docker compose, whose `/tmp` is memory-backed.
- Dashboard: the multi-group send refuses an empty message or a missing media source and stops on a `409` instead of repeating the failure for every group.
- Dashboard: the Message Tester follows a selected session that drops out of the ready list instead of sending to it.
- Dashboard: a bulk send no longer starts polling its progress after the page is left.
- Dashboard: the Chats search popup keeps Escape to itself, stays open while loading more, closes on a pick, works from the keyboard, and searches the text shown when refocused.
- Dashboard: read-only keys are no longer offered reply, react, delete, prompt buttons, Post a status or Disconnect, and send no mark-as-read.
- Dashboard: a failed session stop is reported on the home and Sessions pages instead of only in the console.
- Dashboard: the Webhooks page says why the list failed to load instead of also claiming none are configured, and every event in Available Events has a description.
- Dashboard: the API Keys show toggle, which could never reveal a key, is gone.
- Dashboard: the message chart shows hourly buckets in local time and labels daily buckets as UTC.

### Documentation

- The troubleshooting FAQ covers the two linking failures reported most often: the passkey step WhatsApp now requires on some accounts, which neither engine library implements and no client-side change escapes ([#560](https://github.com/rmyndharis/OpenWA/issues/560)), and a Baileys pairing code answered with "Couldn't link device", which `BAILEYS_BROWSER_NAME` resolves ([#1666](https://github.com/rmyndharis/OpenWA/issues/1666)). Thanks @adampalli and @Muhammad-Suban for the reports.
- The pairing-code route, the phone-pairing example and the dashboard's phone tab warn that on whatsapp-web.js a code requested for a number that already has a linked session can end with WhatsApp unlinking that device; the capability matrix records the measurement ([#1653](https://github.com/rmyndharis/OpenWA/issues/1653)).
- The docs and the OpenAPI field descriptions scope `maxReconnectAttempts` and `reconnectBaseDelay` to the gateway's own reconnect: on Baileys that is only the reconnect after a logged-out close, since the engine retries every other drop itself, with a fixed 1s to 60s backoff and no attempt cap ([#1651](https://github.com/rmyndharis/OpenWA/issues/1651)).
- The docs, the README, the OpenAPI field descriptions and the dashboard's auto-reject hint mark call rejection, `autoRejectCalls` and the call outcome events as Baileys only, and `call.received` as not reliable on whatsapp-web.js ([#1118](https://github.com/rmyndharis/OpenWA/discussions/1118)). Thanks @etondeengole for the report.
- The FAQ, `.env.example` and the whatsapp-web.js unrecognised-dialog warning describe the onboarding-modal language correctly: `--lang=en-US` is appended automatically, WhatsApp Web can still render the modal in the account's language, and a label in `WWEBJS_ONBOARDING_CONTINUE_LABELS` plus a restart of OpenWA covers it ([#1679](https://github.com/rmyndharis/OpenWA/issues/1679)). Thanks @DavidgFernandes for the report.
- The FAQ and the phone-pairing example say that `BAILEYS_BROWSER_NAME` takes effect after a restart of OpenWA, not of the session, since the name is read at boot ([#1666](https://github.com/rmyndharis/OpenWA/issues/1666)). Thanks @Muhammad-Suban for the report.
- docs/06: a re-delivered ingress event gets the route's ack with the retry's `{timestamp}`, and every media route lists the URL-fetch `400` and `413`.
- docs/06 and the OpenAPI text: webhook `retryCount` counts total attempts, `GET /labels` answers `200 []` on a personal account, and the reconnect cap is the per-session `maxReconnectAttempts`.
- docs/06: a filter condition on a field the event lacks passes the event for `isNot` and for a boolean `false`.
- A URL fetch through an HTTP or HTTPS session proxy is not DNS-rebind pinned; the docs and `.env.example` say so.
- docs/17 lists which dashboard components ship no stylesheet.

### Dependencies

- `socks` (^2.8.10) is now a direct dependency: the undici dispatcher that routes a caller-supplied URL fetch through a session's SOCKS proxy speaks the protocol itself, since undici ships no SOCKS4 transport and its experimental SOCKS5 agent hands the proxy percent-encoded credentials.

### Upgrade notes (behavior changes)

- A repeat ingress delivery is no longer distinguishable by its response. A route with no declared `response` answers `202 accepted` where it answered `200 duplicate`, and a route with a declared ack answers that ack, including a non-2xx one, so a provider retrying such a route no longer stops after the first retry. The `ingress_events` dedup row remains the record of which deliveries were repeats.
- A client that honours `Retry-After` now sees one on every rate-limit `429`, where before it saw only the suffixed `Retry-After-<window>` and typically ignored it. When the `long` window sheds a request that value can be up to an hour, so a client that sleeps for it will now wait rather than retry immediately.
- PostgreSQL deployments: the data connection issues `SET TIME ZONE 'UTC'` per connection and verifies the result at boot. A deployment where that cannot hold (a pooler that drops session state) now fails to start, naming the effective zone; set the default instead with `ALTER DATABASE "<database>" SET TimeZone='UTC'`. SQLite deployments, and any gateway already running in UTC, are unaffected and no data moves.
- PostgreSQL deployments whose **gateway** ran outside UTC before this release: the twelve columns the app writes itself hold that host's local wall time and now read as UTC, so they appear shifted by the offset. They are `sessions.connectedAt`, `sessions.lastActiveAt`, `sessions.claimedAt`, `sessions.leaseExpiresAt`, `webhooks.lastTriggeredAt`, `webhook_outbox_events.lastAttemptAt`, `ingress_events.lastDispatchAt`, `message_batches.started_at`, `message_batches.completed_at`, `lid_mappings.updatedAt`, `chat_states.updatedAt` and `baileys_stored_messages.createdAt`. The last three carry a `DEFAULT now()` that never fires, because their only writer passes the value. With the gateway stopped, convert each with the host's old zone, which resolves daylight saving per row: `UPDATE sessions SET "connectedAt" = ("connectedAt" AT TIME ZONE 'Asia/Jakarta') AT TIME ZONE 'UTC' WHERE "connectedAt" IS NOT NULL;`. `claimedAt` and `leaseExpiresAt` are cluster runtime state: clear them, do not convert them, with every node stopped and before the first start on this release, or the lease reads shifted by the old offset and the session is unusable until it lapses. East of UTC it reads hours into the future, so every node treats the session as held elsewhere and `POST /sessions/{id}/start` answers `409`; west of UTC it reads already lapsed, so a peer can adopt a session that is still running. `UPDATE sessions SET "nodeId" = NULL, "claimedAt" = NULL, "leaseExpiresAt" = NULL, "nodeUrl" = NULL;`. Leaving `lid_mappings.updatedAt` and `chat_states.updatedAt` unconverted also mis-ranks the boot preload of both caches, which orders by that column under a cap.
- The remaining eighteen `createdAt`/`updatedAt` columns are written by PostgreSQL itself (`DEFAULT now()`) in the **server's** zone, not the gateway's. On a UTC server, which is the image default and what the bundled Compose file starts, they are already correct and must not be converted; convert them only if the server itself ran outside UTC, with the server's old zone.
- `messages.createdAt` is the exception among those eighteen and must not be converted in bulk. A live message takes the server default, but a row written by the Baileys history backfill carries the message's own time, bound by the gateway, so on a gateway that ran outside UTC that column holds both conventions at once and nothing in the row says which. The residual skew affects only the backfilled rows, and it shows up in chat ordering, the `today` counters and the media retention window for them.
- A table that has had an archive from a **SQLite** gateway restored into it holds those rows in correct UTC while the app wrote its own in local time. The two are indistinguishable within the column, so a blanket `UPDATE` would move the rows that are already right; correct such a column row by row against a known archive, or leave it as it is.
- An archive a **PostgreSQL** gateway outside UTC exported before this release carries the columns the app wrote at their true instant but every `DEFAULT now()` column one offset behind: the export read each value back as local time, which undoes the local-time bind only for the columns the app wrote. A restore binds that text as it stands, and each further export and restore before this release took the whole table one more offset back. On a table holding nothing but restored rows, apply the inverse to each timestamp column once per restore of a pre-release archive, `UPDATE sessions SET "createdAt" = ("createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta';`, then whatever conversion above the column takes anyway. The two cancel once for the twelve app-written columns, so after a single restore those are already correct and take no update, while on a UTC server the `DEFAULT now()` columns take the inverse once per restore. The exception is `sessions.claimedAt` and `leaseExpiresAt` on a session any node held when the restore ran: the restore keeps the live values rather than the archive's, so they take no inverse, only the treatment above. `messages.createdAt` splits the same way between backfilled and live rows, so it still takes no bulk update. Where the table also holds rows written after the restore, no blanket conversion is safe.
- Re-export after upgrading for an archive whose stamps are the instants they claim; a pre-release archive restored after upgrading still carries its shift in, and counts as one restore above.
- A WebSocket client can now be disconnected with an `UNAUTHORIZED` frame up to a minute after its key changed, where before only the node that processed the change disconnected it; reconnect and resubscribe on that frame. A rename, and the key's usage counters, evict nobody.
- WebSocket command replies are pushed on the `message` event as well as returned through the ack callback. A client that passes an ack AND listens on `message` therefore sees each reply twice from this release; handle it in one place.
- A caller-supplied URL leaves through the session proxy from this release. Set `SESSION_PROXY_URL_FETCH=false` when a session proxy is a WhatsApp-only route that cannot reach arbitrary media hosts.
- Baileys: `GET /api/sessions/{sessionId}/contacts`, the MCP `ContactFindAll` tool and a plugin's `engine.getContacts` list only contacts with a name saved on the phone. A peer known by pushname alone is no longer listed, though `GET /api/sessions/{sessionId}/contacts/{contactId}` still resolves it with `isMyContact: false`; whatsapp-web.js still lists unsaved chat partners.
- whatsapp-web.js: `POST /api/sessions/{sessionId}/calls/{callId}/reject` answers `501` instead of a `200` that did not stop the call from ringing.
- whatsapp-web.js: a `WWEBJS_ONBOARDING_CONTINUE_LABELS` label is clicked only on a button inside a `[role="dialog"]` or `[aria-modal="true"]` container, the same scope the `onboarding_dialog_unrecognized` warning reports labels from.
- The gateway makes an outbound request to `api.github.com` when an admin opens the dashboard, to find the latest release. The answer is cached for six hours, or fifteen minutes after a failure. Set `UPDATE_CHECK_ENABLED=false` where that egress is not wanted.
- A plugin that read `proxyUrl`, `config` or other raw entity fields from the `session:created` payload now receives the REST session shape.
- With `QUEUE_ENABLED=true`, deliveries queued for a webhook that is then deleted, disabled or unsubscribed are dropped; after a URL or secret change they go to the new URL, signed with the new secret.
- A media `url` that is not an absolute http(s) URL answers `400` on every send route; a bulk item whose rendered `url` is not one fails that item only.
- Media conversion refuses an input that is not a single-file media container with `400`.
- An installed plugin whose ingress manifest declares a route that is not one URL path segment, a non-numeric `toleranceSec`, a `1xx` ack status or an ack header value Node cannot send now fails to load at boot and stays in the error state until the manifest is fixed.
- A mixed-case or padded `POSTGRES_SCHEMA` now fails the boot, naming the rule.
- A takeover or a resolved conversation left on a chat's lid form before the upgrade also silences bots on its phone form from now on; hand the chat back to the bot through the plugin that holds it to release it.
- A number WhatsApp recycled keeps its earlier owner's lid mapped to it, so a handover decision on either owner's chat applies to both.
- IPv6 clients in one /64 now share every per-client rate-limit bucket; where several reach the gateway from one IPv6 network, raise the `RATE_LIMIT_*`, `INGRESS_IP_LIMIT`, `WS_RATE_LIMIT_HANDSHAKE_MAX` and `MCP_IP_RATE_LIMIT_MAX` limits, and `INFLIGHT_BODY_BUDGET_BYTES` for concurrent uploads.

### Security

- `adm-zip` moves to `0.6.1`, which bounds the memory a declared uncompressed size can ask for (GHSA-7q85-xj36-vmfc) and stops extraction following symlinks out of the target directory. The plugin installer reads entries one at a time under its own byte cap rather than extracting the archive, so neither vector was reachable there.
- Baileys sessions with a SOCKS4 proxy fetch through it instead of connecting direct: inbound media, the WhatsApp Web version lookup, the initial-sync payloads and a product card's image URL, which 0.23.5 routed through HTTP, HTTPS and SOCKS5 proxies only ([#1626](https://github.com/rmyndharis/OpenWA/issues/1626)).
- A media URL passed to a send route or to `POST /api/sessions/{sessionId}/media/convert/voice` or `.../convert/video`, and the link preview of a text send, are fetched through the named session's egress proxy on both engines, instead of leaving from the gateway's own address ([#1626](https://github.com/rmyndharis/OpenWA/issues/1626)).
- A proxy password no longer reaches the log. A failed SOCKS connect carries the whole proxy config as the error's only property, and `BAILEYS_LOG_LEVEL=debug` wrote it to stdout verbatim. Logs written at that level by an earlier release may hold the password; rotate it.
- Media conversion runs only the ffmpeg demuxers of single-file media containers, so an operator key can no longer make a crafted input read other local files on the host ([GHSA-c9fv-6j9g-8p98](https://github.com/rmyndharis/OpenWA/security/advisories/GHSA-c9fv-6j9g-8p98)).
- The MCP pre-auth per-IP limit counts each message of a JSON-RPC batch, so one request can no longer run more unauthenticated key lookups, or write more audit rows, than `MCP_IP_RATE_LIMIT_MAX` allows.
- Per-client rate limits key an IPv6 client on its /64, so rotating addresses inside one allocation no longer escapes them ([#1686](https://github.com/rmyndharis/OpenWA/issues/1686)). Thanks @Saksham-official.
- The MCP, Bull Board and WebSocket pre-auth limiters, the WebSocket rate-limit audit sampler, the per-client upload body budget and the health route's auth-failure audit limiter key an IPv6 client on its /64 as well ([#1695](https://github.com/rmyndharis/OpenWA/issues/1695)).

## [0.23.5] - 2026-09-15

### Security

- The group invite-code read, over REST or the MCP `GroupGetInviteCode` tool, requires the OPERATOR role; the code is a transferable join capability, so a VIEWER key can no longer extract it ([GHSA-45fh-xj7x-vj2x](https://github.com/rmyndharis/OpenWA/security/advisories/GHSA-45fh-xj7x-vj2x)). Thanks Matija Petronijević for the report.
- The amd64 image ships Chrome for Testing 153.0.8010.36 instead of 146.0.7680.31, picking up the browser security fixes released since (the arm64 image uses the Debian chromium package).
- The `session.qr` WebSocket event reaches only OPERATOR and ADMIN keys, matching `GET /api/sessions/{sessionId}/qr`; a VIEWER key subscribed by name or through a wildcard no longer receives the pairing QR ([GHSA-m427-j4h4-9qwj](https://github.com/rmyndharis/OpenWA/security/advisories/GHSA-m427-j4h4-9qwj)).
- An integration ingress route verified with `shared-secret` no longer stores the instance secret from its declared header; the value is redacted in the persisted event, the queued job, the dead-letter row and the `ingress:error` hook payload.
- Baileys sessions with an HTTP, HTTPS or SOCKS5 proxy fetch through the proxy instead of connecting direct: inbound media, the WhatsApp Web version lookup, the history-sync and app-state payloads of the initial sync, and a product card's image URL. With a SOCKS4 proxy, which the HTTP client cannot use, inbound media is skipped and arrives as the omitted marker, the version lookup falls back to the bundled version, and the initial-sync payloads and product image are still fetched directly.

### Added

- Inbound commerce messages arrive typed `order` and `product` instead of a bodyless `unknown`, on both engines, and are accepted by webhook and automation-rule message-type filters ([#1547](https://github.com/rmyndharis/OpenWA/pull/1547)). Thanks @m7fz7.
- The JavaScript, Python, Go and Java SDKs type the `order` and `product` message types, and the Python `ChatHistoryMessage` carries their blocks with required fields and enums matching the contract.
- `GET /api/sessions` accepts a `name` query parameter that returns only the session with that exact name, also on the MCP `SessionFindAll` tool and the JavaScript, Python, Go, Java and PHP SDKs ([#1594](https://github.com/rmyndharis/OpenWA/issues/1594)). Thanks @rivenash for the request.

### Changed

- The Italian (`it`) dashboard translates the session proxy Save button, the webhook chat-kind filter label and the warning shown when a backup export leaves out media ([#1583](https://github.com/rmyndharis/OpenWA/pull/1583)). Thanks @albanobattistella.
- `webhooks.deliveryFailures` returns a typed `WebhookDeliveryFailure` list in the JavaScript, Python, Go and Java SDKs; Go and Java callers that handled the old untyped value must update.
- From-source minimum Node.js rises from 22.13 to **22.19**, the floor of the bundled `undici`.

### Fixed

- Engine auth directories are named after the session id instead of the session name, so two sessions whose names differ only in letter case no longer share one WhatsApp login, or wipe each other's, on a case-insensitive filesystem such as macOS APFS, Windows, or a Docker Desktop bind mount of either ([#1597](https://github.com/rmyndharis/OpenWA/issues/1597)). Existing directories are renamed at the first boot after the upgrade.
- The Baileys live path drops a message made only of sender-key distributions or message-history notices instead of delivering it as a bodyless `unknown` `message.received`; other messages it cannot type still arrive as `unknown` ([#1568](https://github.com/rmyndharis/OpenWA/issues/1568)). Thanks @berodcdev for the report.
- A Baileys reconnect loop is observable through `lastError` on the session, a `session.reconnect_loop` webhook every fifth attempt and reconnect metrics; a QR left unscanned is not reported as one ([#1546](https://github.com/rmyndharis/OpenWA/issues/1546)). Thanks @OdaiAhmed99 for the report.
- A Baileys connection attempt refused at the WebSocket upgrade is closed and retried instead of leaving the session at `initializing` ([#1546](https://github.com/rmyndharis/OpenWA/issues/1546)). Thanks @OdaiAhmed99 for the report.
- The dashboard session card keeps the phone number, session id and last-active time while a linked session reconnects, instead of the pairing placeholder ([#1546](https://github.com/rmyndharis/OpenWA/issues/1546)). Thanks @OdaiAhmed99 for the report.
- The Sessions page reports a dead live-event feed. When the feed recovers from a gap, the Sessions page re-reads its list and the Chats page refetches the open thread and contact statuses; a feed that never connected counts as a gap only once it has failed and shown the reconnect banner.
- A Baileys media download aborted at `MEDIA_DOWNLOAD_MAX_BYTES` reports the bytes received as `sizeBytes`, and a timed-out one its declared size, instead of the cap.
- The webhook docs state that at the default limits media above about 768 KiB reaches webhooks as the omitted marker, and how to raise both limits ([#1569](https://github.com/rmyndharis/OpenWA/issues/1569)). Thanks @Magnarks for the report.
- The takeover sweep marks as disconnected any session left `ready`, `initializing`, `authenticating` or `action_required` by a node that never returned, regardless of `AUTO_START_SESSIONS`.
- The takeover sweep also marks a lapsed `qr_ready` session with no phone as disconnected; one with a phone keeps its status.
- Reconnect on a dashboard session card that reads `initializing` or `qr_ready` with no engine loaded starts the session, instead of opening a QR modal that never receives a code.
- Branch Docker images (`:main`, sha tags) rebuild the production stage without the build cache, so they cannot serve stale OS packages.
- The Docker image upgrades the Debian packages inherited from the digest-pinned `node:22-slim` base at build time, so security fixes published after the base snapshot reach them; this clears CVE-2026-86145 and CVE-2026-89161 in `libpcre2-8-0`.
- The Message Tester's bulk-recipients file picker refuses files over 2 MB before reading them.
- `restore.sh` refuses to overwrite a live database without `--force` even when the operator's sqlite3 rc file changes its output format.
- A misspelled `LOG_LEVEL` fails the boot naming the accepted values, instead of silently logging at info.
- Dependabot can open better-sqlite3 13.x patch and minor updates again; the freeze now starts at v14.
- A request forwarded to the node that owns its session answers `504` or `502`, not `503`, when the forward times out or breaks after the request was sent, so a client retrying on `503` no longer repeats a send the owner may have carried out; `503` remains for an owner that could not be reached at all.
- The dashboard Logs page and its sidebar entry are shown to admin keys only, matching the ADMIN-only `GET /api/audit` it reads.
- The dashboard Sessions page hides Show QR for viewer keys, since the QR is operator-only.
- The dashboard Sessions page re-reads the session list once after a failed read, as soon as live updates are connected, and regains that retry after a successful read, instead of keeping the error until a reload.
- The dashboard Templates page shows a load or permission error when the template list cannot be read, instead of "No templates saved".
- The dashboard Webhooks Configured card shows a placeholder instead of 0 when the webhook list cannot be read.
- Dashboard message search ignores a response that arrives after a newer query, so stale results no longer replace the current ones.
- A session whose automatic reconnect fails to relaunch the engine (a network, DNS or browser launch error) keeps retrying with backoff instead of stopping in `failed` until restarted by hand; an authentication failure or a stale browser profile still ends in `failed` ([#1580](https://github.com/rmyndharis/OpenWA/issues/1580)).
- The `504` a start returns when the engine does not finish initializing names every possible cause, an unreachable WhatsApp Web, network or session proxy and a browser stalled during startup, instead of ruling the network out ([#1601](https://github.com/rmyndharis/OpenWA/issues/1601)).
- A session that runs out of reconnect attempts fires the `session:error` plugin hook when it lands in `failed`.
- A session that runs out of reconnect attempts keeps the last attempt's failure reason in `lastError` and in the `session:error` hook, after the attempts message.
- A stop during the retry delay after a transient start failure is no longer undone by the retry; a stop or delete the ownership fence refused leaves the retry alone.
- In a multi-node deployment, a start cut short by a concurrent stop releases its claim, so a peer no longer adopts and restarts the stopped session.
- A stop or delete that fails on a database error no longer blocks the session's next automatic reconnect or makes a later start answer "already started".
- A logout or force-kill refused as "not started" leaves the session's claim untouched, so a crashed node's session stays visible to the takeover sweep.
- `GET /api/sessions/:sessionId/presence/:chatId` returns `null` once the session has no running engine, instead of the last presence reported before a stop, logout, force-kill or failure.
- An explicit `maxReconnectAttempts` is honoured and the reconnect delay is capped at 5 minutes; the budget used to restart once the backoff passed 5 minutes, so a limit above about 6 attempts was never reached and the documented 1-hour cap never applied.
- The webhook delivery reconciler no longer replays a delivery that is still waiting for a dispatch slot or retrying on the node that dispatched it, which sent a duplicate outside `WEBHOOK_DISPATCH_CONCURRENCY` and could close a slow delivery as failed while it was still running.
- `session.reconnect_loop` webhooks carry an idempotency key salted per occurrence, so an alert from a later outage that reaches the same attempt count is no longer deduplicated onto the earlier one or left without a delivery record.
- A bulk batch sends each message through the session's current engine, so a reconnect or restart mid-batch no longer fails every remaining message.
- `POST /messages/send-bulk` answers 400 for an item with an empty `chatId`, a text item without text, or a media item without a `url` or `base64` under its type; such items used to be accepted with 202 and fail later.
- `POST /messages/send-bulk` answers 400, not 500, when a concurrent request already created the same `batchId`.
- `PUT /templates/:id` answers 400, not 500, for a `null` `name` or `body`.
- `GET /api/search` answers 400, not 500, for a fractional `limit` or `offset`.
- `POST /messages/send-template` without `templateId` or `templateName` answers 400 instead of 404.
- The label upsert documentation no longer says omitted fields are kept: the write replaces the whole label, so an omitted name or colour is not preserved.
- Restoring a PostgreSQL backup into SQLite stores creation and update timestamps in SQLite's own format, so restored pending webhook deliveries and ingress events are replayed on the day they were created instead of from the next UTC day.
- The `POST /api/infra/import-data` schema and the API docs state 16 migration tables, including the `chatStates` and `webhookOutboxEvents` keys the restore already clears.
- `GET /api/infra/storage/export` streams files into the archive one at a time instead of loading the whole media store into memory first, so exporting a large local or S3 store no longer exhausts memory.
- A Baileys session behind an HTTP(S) proxy that never answers CONNECT no longer leaves an open connection to the proxy on every reconnect attempt.
- A Baileys inbound media download that passes `MEDIA_DOWNLOAD_TIMEOUT_MS` before its stream opens stops instead of buffering in the background outside `INBOUND_MEDIA_CONCURRENCY`.
- `BAILEYS_CHAT_STATE_CACHE_MAX` is listed in `.env.example` and forwarded by both bundled Compose files, so the Baileys chat-state cache cap can be raised from `.env`.

### Dependencies

- `multer` 2.2.0 to 2.3.0 via an override, closing three high-severity multipart denial-of-service advisories. It ships in the runtime tree.

### Upgrade notes (behavior changes)

- whatsapp-web.js: back up `sessions/` before upgrading. A rollback to an image with an older browser major deletes the stored WhatsApp logins unless `sessions/` is restored from that backup, and a session first paired after the upgrade must be paired again (see `docs/11-operational-runbooks.md`). Baileys sessions are unaffected.
- Back up `sessions/` and `baileys/` before upgrading. The first boot renames each session's auth directory from the session name to its id; a rollback to 0.23.4 or earlier looks for the name-keyed directory, finds nothing, and starts every session on both engines at a QR code unless both directories are restored from that backup (see `docs/11-operational-runbooks.md`).
- whatsapp-web.js on a non-container install: confirm no Chromium survived the stop before starting 0.23.5. The orphan sweep matches the session id from this release on, so a browser orphaned by a hard kill of the older version is no longer recognised and would hold the same profile as the one launched next to it.
- The amd64 image moves from Chrome for Testing 146 to 153, so every amd64 rollback to 0.23.4 or earlier crosses a browser major; the arm64 image runs the chromium Debian ships at build time, whose major can differ between releases.
- A `LOG_LEVEL` other than `error`, `warn`, `info`, `debug` or `verbose` now stops the boot instead of logging at info.
- Multi-node deployments run the lapsed-status correction even with `AUTO_START_SESSIONS` off, so every node needs a synced clock and, on PostgreSQL, one time zone without daylight saving (`TZ=UTC` recommended); otherwise live sessions can be marked disconnected (see `docs/13-horizontal-scaling.md`).
- A session with an explicit `maxReconnectAttempts` now stops in `failed` once the gateway's reconnect attempts run out during an outage; before, a limit above about 6 at the default base delay was never reached and the session retried indefinitely. On Baileys this covers only the reconnect after a logged-out close: every other drop is retried inside the engine, with its own backoff and no cap.
- A dashboard or client signed in with a `VIEWER` key no longer receives the pairing QR over the `/events` WebSocket, matching the OPERATOR role `GET /api/sessions/{sessionId}/qr` already required.
- Installing from source now needs Node.js 22.19 or newer; the published Docker image is unaffected.
- Python SDK: `ChatHistoryMessage` marks the keys the contract always sends as required and narrows `type` and `kind` to literals, so a hand-built partial dict or a plain `str` assigned to either no longer type-checks.

## [0.23.4] - 2026-09-05

### Added

- `GET /sessions/{sessionId}/chats` reports `muteExpiration`, the epoch-ms instant a mute ends
  (`0` = indefinite), alongside `muted` ([#1473](https://github.com/rmyndharis/OpenWA/issues/1473)).
  Thanks @usmancynosure and @purnamcommunity.
- The dashboard Message Tester loads bulk recipients from a `.txt` or `.csv` file, one entry per line,
  appended to the Recipients box. Thanks @harry0x.
- `GET /sessions/{sessionId}/messages` accepts `inlineMedia=false`, omitting inline media payloads
  while keeping each row's `{ omitted, sizeBytes }` marker and the media endpoint
  ([#1516](https://github.com/rmyndharis/OpenWA/issues/1516)).
- `GET /sessions/{sessionId}/messages` accepts `after`, a keyset cursor on the previous page's last
  `id`, so a message arriving mid-walk cannot repeat or skip a page; `offset` is unchanged
  ([#1479](https://github.com/rmyndharis/OpenWA/issues/1479)).
- Each engine names the install-time patches its library is missing at startup, not only the
  message-id backport. Diagnostic only; startup continues. See docs/12.
- The dashboard API Keys page can scope an operator or viewer key to chosen sessions, on creation and
  after; an empty picker keeps access to every session. `allowedSessions` was already in the REST API.
  Thanks @sebathi.
- `PUPPETEER_PROTOCOL_TIMEOUT_MS` raises the per-browser-command budget on whatsapp-web.js for large
  accounts hitting `Runtime.callFunctionOn timed out`; unset keeps Puppeteer's default. See docs/12.
  Thanks @JuanGalzerano.
- `GET` and `PATCH /api/sessions/{sessionId}/proxy` read and update a session's egress proxy;
  credentials are never returned and changes apply on the next start
  ([#1474](https://github.com/rmyndharis/OpenWA/issues/1474)). Thanks @vitusan.
- Sessions dashboard: set a proxy when creating a session, and view, change or clear it afterwards.
  Thanks @vitusan.
- The dashboard chat room loads older history as you scroll up, paged by DB rows already fetched and
  holding the reading position when a page is prepended. Thanks @JuanGalzerano.
- Webhook filters and automation rules can match on chat `kind` (`individual`, `group`, `channel`,
  `status`, `broadcast`, `unknown`), separating channel traffic the `isGroup` boolean could not
  ([#1500](https://github.com/rmyndharis/OpenWA/issues/1500)).
- `GET /sessions/{sessionId}/chats` and `.../labels/{labelId}/chats` report each chat's `archived`,
  `pinned` and `muted` state; the archive/pin/mute actions existed but the list never reported the
  result back.

### Changed

- `ChatSummary` gained three required fields (`archived`, `pinned`, `muted`). Every producer and the
  SDK types set them, but a hand-built `ChatSummary` fixture, mock or stub must supply the three.
- A whatsapp-web.js protocol timeout is no longer classified as a dead page. Behaviour is unchanged on
  the current Puppeteer; the guard pins the intent against a future bump.
- `GET /sessions/{sessionId}/contacts` declares and answers `503` when the whatsapp-web.js page dies
  mid-read, instead of a bare `500`. Thanks @Deyvis17GY.
- All five clients document the 16-character minimum on a webhook `secret`, and that an empty string
  clears it on update. The constraint is unchanged; until now only the gateway named it.

### Fixed

- Baileys chat `muted`, `archived` and `pinned` state now survives a reconnect or process restart.
  WhatsApp does not re-deliver it, so it is persisted per chat and rehydrated on boot.
- Paged lists tiebreak on `id`, so a walk returns every row once. On PostgreSQL a non-unique sort key
  could repeat and drop rows across pages, on the message, session, webhook and delivery-failure lists
  and `GET /search`. `offset` still shifts under concurrent writes.
- `PUT /sessions/{sessionId}/groups/{groupId}/description` no longer answers a bare `500` on
  whatsapp-web.js. A new install-time patch (🔧⁹, docs/29) calls `setGroupDescription` with the
  options object the library now expects; an empty description still clears. Thanks @purnamcommunity.
- whatsapp-web.js contact reads resolve the renamed `$1` serialized-id field, so contacts keep their
  `id` on a WhatsApp Web build that renamed it; an unreadable entry is skipped and logged.
  Thanks @Deyvis17GY.
- Inbound media whose download fails keeps the `media` envelope with `omitted: true` and the declared
  size on both engines, instead of dropping the field.
- Webhook filters and automation rules gated on `hasMedia` now match those omitted-media messages.
- Baileys logs a failed inbound media download at `warn`, not `debug`, so it is visible by default.
- The webhook `secret` example in Swagger and the API reference now meets the 16-character floor, so
  pasting it back no longer answers `400`; both webhook routes publish the length rule
  ([#1491](https://github.com/rmyndharis/OpenWA/issues/1491)). Thanks @onepay-ye.
- `STORAGE_TYPE=s3` missing `S3_ACCESS_KEY_ID` or `S3_SECRET_ACCESS_KEY` warns at startup and names
  the unset one, instead of silently writing every file to local disk. Thanks @onepay-ye.
- Six whatsapp-web.js contact operations (blocked list, number lookup, addressbook save and delete,
  block, unblock) answer the `503` their routes document when the page dies, not a bare `500`
  ([#1476](https://github.com/rmyndharis/OpenWA/issues/1476)). Thanks @onepay-ye.
- Fifteen more whatsapp-web.js operations answer `503` not `500` when the page dies mid-request: the
  group list and membership queue, four label reads and writes, and nine message operations. Twelve
  had no error handling on that path. The message sends keep `500` deliberately, since `503` is
  replay-safe in the clients and would duplicate a message.
- The seven routes that answer the media byte cap's `413` now declare it: the five media sends,
  `send-bulk` and the group picture. `docs/06` had called it `400` on two. Behaviour is unchanged.
  Thanks @onepay-ye.
- `.env.example` no longer calls an oversized base64 send a `400` (it is `413`), and no longer implies
  `MINIO_BUILTIN=true` fills the S3 credentials. Thanks @onepay-ye.
- A caller-supplied message id can no longer be read as a dead browser page. The whatsapp-web.js
  transport classifier matched its pattern against the gateway's own not-found errors, so a request
  naming a message id of `Target closed` tore the session down and answered `503` instead of `404`.
  Gateway-constructed errors are now excluded.
- The four whatsapp-web.js status posts, the channel create and the call-link create answer `500`, not
  `503`, when the page dies: `503` is replayed for a POST and could publish twice. `DELETE` on a
  status keeps `503` and now declares it.
- An `allowedSessions` entry that is empty, whitespace-padded, comma-bearing or duplicated is refused.
  The column stores a comma join, so `[""]` read back as "every session", and a key meant to be scoped
  could reach everything.
- Messages sharing one second come back in arrival order on SQLite, the default database. The
  tiebreaker was a random uuid, so a burst, bulk send or backfill rendered shuffled; it is now the
  stored insertion sequence. PostgreSQL keeps the uuid order.
- A send reconciling against its own echo no longer overwrites the delivery state. A `delivered` ack
  arriving before the send's second save was pulled back to `sent`.
- `GET /sessions/{sessionId}/messages` treats a blank `after` as absent, like a blank `limit` or
  `offset`, instead of `400`; the `400` for a cursor naming no row is deliberate and now declared.
- The dashboard holds a reader's position when an image finishes decoding above them. The correction
  measured its baseline after the decode was already in layout, so it never ran.
- The bulk-recipients upload reads a CSV column as one recipient; a row like `1,628123456789` had its
  columns concatenated into a different, plausible-looking number.
- The four media knobs (`MEDIA_DOWNLOAD_MAX_BYTES`, `MEDIA_DOWNLOAD_TIMEOUT_MS`,
  `INBOUND_MEDIA_CONCURRENCY`, `CHAT_HISTORY_MEDIA_BUDGET_BYTES`) refuse a unit-suffixed value at boot;
  `50mb` had resolved to a 50-byte cap with nothing naming the cause.
- `GET /api/infra/export-data` strips the userinfo from a session's proxy URL, as it already did for
  webhook secrets; scheme and host survive so a restore cannot silently connect direct.
- `GET /sessions/{sessionId}/contacts/{contactId}` declares the `503` it answers when the page dies,
  distinct from the `404` for an absent contact.
- `SessionProxyResponseDto.proxyType` admits `null`, so the ordinary "no proxy" response no longer
  contradicts its own schema.
- `check:audit` and `check:contract-shapes` run from a checkout path that needs URL escaping; both had
  exited `0` having run nothing, so the jobs behind them reported a false pass. Thanks @JuanGalzerano.
- docs/29 names the Baileys build the tree installs, and the counts spec binds both engine library
  versions to the pins.
- An unusable `sharp` no longer fails the gateway at boot. It backs one Baileys sticker route but was
  imported at the top of a module both engines load, so a native binary that could not load took the
  process down. It now loads lazily and only that route degrades
  ([#1459](https://github.com/rmyndharis/OpenWA/issues/1459)).
- whatsapp-web.js `requestPairingCode` no longer hangs when it lands during a QR-page reload. The
  in-page call ran against a destroyed context and hung until Puppeteer's protocol timeout; it is now
  bounded per attempt and the navigation and timeout shapes are retried, so a code returns instead of
  "Creating pairing code..." forever ([#1543](https://github.com/rmyndharis/OpenWA/issues/1543)).
  Thanks @emadhashem0.

### Dependencies

- `browserslist` 4.28.2 to 4.28.8 in both trees, closing two high-severity advisories. Dev-only and
  transitive, so nothing that ships changes.
- `fast-uri` 3.1.5 to 3.1.7 via an override, closing four high-severity advisories (two host-confusion,
  two SSRF). It reaches the runtime tree through `@modelcontextprotocol/sdk`, so this one ships.
- Force `@puppeteer/browsers` to 3.x through an override, dropping the vulnerable `extract-zip` and
  closing `GHSA-jmr9-qjv8-65gv`, while keeping Puppeteer 24 in place. The amd64 image installs `unzip`
  for `@puppeteer/browsers` 3's Chrome for Testing extraction. Thanks @raoulmusci.

## [0.23.3] - 2026-08-24

### Added

- A previously linked session that comes back asking for a QR now logs a warning (`relink_required`) naming the
  likely causes, since an unlink that happened while the engine was down can leave no other trace.

### Changed

- `GET /search` declares the plugin provider's failure answers in the contract: `502` for an invalid result
  shape and `503` when the provider does not answer; the built-in provider never returns either.
- `POST /sessions/{sessionId}/pairing-code`: the 409 description in the OpenAPI contract and API reference
  now says to wait for `qr_ready`, not `ready`, which on this route means the session is already linked, and
  to wait for `ready` once a code was accepted.
- `GET /sessions/{sessionId}/qr` no longer declares the engine-not-ready 409: the route reads the engine's
  cached QR and never answers one. Its 400 already covers the not-ready case.

### Fixed

- Session auto-start no longer runs twice at boot. The plugin port for `SessionService` was a factory returning
  the same instance, which made Nest dispatch its lifecycle hooks twice: two auto-start loops raced, each
  session logged `Auto-start failed` with `Session is already starting`, and the 2 s launch stagger was lost.
- Baileys: requesting a pairing code before the session reaches `qr_ready` answers the documented 409 instead
  of a 500 with a `Connection Closed` stack trace, the same guard the whatsapp-web.js engine already carried.
  Thanks @m7fz7.
- Baileys: once WhatsApp accepts a QR scan or pairing code the session leaves `qr_ready` (`authenticating`,
  then `initializing` across the restart WhatsApp requests) and ignores the QR refreshes Baileys keeps
  emitting until then, so a repeat pairing request answers 409 instead of overwriting the linked identity.
- Baileys: a QR that finishes rendering after its socket dropped is discarded instead of marking the session
  `qr_ready`.
- A WhatsApp-initiated unlink now clears the session's `phone` the way an operator logout does, so a restart
  no longer relaunches the unlinked session into a QR nobody asked for; the next successful link sets it
  again.
- Baileys: a pairing request on a socket that has already begun closing answers the documented 409 instead of
  a 500, and no longer writes a half-registered identity into the session's stored credentials.
- Both engines drop the cached QR as soon as its socket or page dies, so `GET /sessions/{sessionId}/qr`
  answers its documented 400 instead of 200 with a code that can no longer be scanned.

### Documentation

- The upgrade runbook and the migration guide state the `docker-compose.dev.yml` caveat before the first
  `docker compose` command instead of after it, and name the `openwa` service substitution it needs.
- `GET /api/health` is documented consistently as withholding `version` from unauthenticated callers.

### Dependencies

- `@bull-board/{api,express,nestjs}` 8.6.1 to 9.3.2 (major), plus a minor/patch group (NestJS 11.2.1,
  BullMQ 6.2.0, AWS SDK) and a dashboard group (Vite 8.2.2, i18next 26.4.0, lucide-react 1.33).

### Upgrade notes (behavior changes)

- The queue dashboard's obliterate action gained a **force** option in Bull Board 9. Forcing it deletes
  active jobs as well as queued ones, so those deliveries never reach a final attempt and no
  `webhook_delivery_failures` row is written for them. Bull Board 8 refused outright while jobs were
  active. The route stays ADMIN-only behind `BullBoardAuthMiddleware`.

## [0.23.2] - 2026-08-23

### Fixed

- Baileys: an inbound shared contact card's vCard now populates the message `body` instead of being silently
  dropped, matching what whatsapp-web.js returns for its `vcard` type. Several contacts shared
  together (`contactsArrayMessage`) are newline-joined into one multi-vCard body, in the order they were
  shared. Thanks @memarius.
- The message-type filter on webhooks and automation rules accepts `poll`. The dashboard offered the option but
  saving was refused as invalid.
- Baileys: inbound poll questions, shared event names and business button-reply selections now fill the message
  `body` instead of arriving empty. Webhook filters, search and the dashboard see this text on both engines now.
- Baileys: quoting a contact card or poll keeps its text in the quoted-message preview instead of an empty
  string; the quote reuses the same body extraction as the live message.
- `docker compose up -d` builds from a Windows clone again. Git's default `core.autocrlf=true` gave the committed
  PGDG signing key CRLF endings and the build failed with `NO_PUBKEY 7FCC7D46ACCC4CF8`. The key is now pinned to LF
  and the build strips CR, so a clone already on disk needs no re-clone. Thanks @ATZ-Jordan.

## [0.23.1] - 2026-08-21

### Fixed

- The dashboard chat room shrinks within its layout instead of overflowing it, so a long contact or group name no longer pushes the send button out of reach. Thanks @rainerigius.
- The chat composer shrinks with its pane, so the send button stays reachable. It sat outside the layout's clip below a 1015px viewport with the navigation expanded, and on any phone 403 CSS px or narrower.
- The channel and status pane heading truncates with an ellipsis and carries its full text in a tooltip. A long title previously ran past the panel edge, cut mid-glyph with nothing to signal it.
- The Chats page shows one pane at a time from 769px to 889px with the navigation expanded, where two panes left the room narrower than the composer and pushed the send button out of the panel. The message field now keeps a floor rather than shrinking to nothing.
- The reply banner's quoted name truncates with an ellipsis, and a location message's map preview is bounded by its bubble. Both previously painted outside the chat panel when the room was narrow.
- API examples and test fixtures use synthetic identifiers throughout, so the published schema and the specs no longer carry values copied from a live account.

## [0.23.0] - 2026-08-20

### Added

- `POST /sessions/{sessionId}/chats/read` takes an optional `messageIds` array (up to 100) naming which messages to acknowledge. Baileys acknowledges individual messages, so without it a burst left its earlier messages unread. Ids resolve through the message store, so a group receipt carries its `participant`. Available on the agent tool and all five clients; ignored by whatsapp-web.js. Thanks @m7fz7.

### Changed

- The agent tools accept `mentions` on every send whose engine carries it (text, the four media sends, sticker, template and reply) and `customLinkPreview` on the text send, matching the REST routes. A tool schema is not strict, so an agent that passed either field before had it dropped without an error.
- `mentions` reaches every route whose engine can carry it: `reply`, `edit`, `send-template` and each `send-bulk` item, alongside the send routes that already had it. `send-template` also gained `linkPreview`. On `edit` the tags are re-applied rather than preserved, because an edit replaces the message content. Thanks @Magnarks for the report.
- `POST /sessions/{sessionId}/chats/unread` publishes its own `MarkChatUnreadDto` rather than sharing `MarkChatReadDto`. The body is unchanged (`chatId` alone), but a generated client sees the schema under a new name.
- ⚠️ **Breaking (Go, Java and typed Python callers).** `markRead` and `subscribePresence` each take their own request type rather than the shared `MarkChatRequest`, which now serves `markUnread` alone. Go and Java need the swap at both call sites; typed Python only at `markRead`, its `subscribePresence` body being structurally identical. The wire body is unchanged, and JavaScript and PHP are unaffected.

### Fixed

- `POST /messages/send-sticker` applies the `mentions` it accepts. The route shares `SendMediaMessageDto` and docs/06 lists it among the media sends that take the field, but both adapters built the sticker content without a tag list, so a documented capability did nothing on either engine.

- `POST /chats/read` answers 400 for `"messageIds": null` instead of 500. `@IsOptional` skips every validator for null as well as undefined, so the value reached the Baileys adapter and was dereferenced there. The published schema now carries `minItems` too, so it no longer advertises an empty array the server refuses.
- A read receipt goes only to the chat the caller named. A message id belonging to another chat in the same session carried that chat's address out of the message store, so the receipt landed there while the route reported success for the chat in the path.
- The Go client can express an empty `messageIds` again. `omitempty` on a plain slice dropped it, so a caller asking for nothing to be acknowledged silently acknowledged the newest message; the field is a pointer, so absent and empty are distinct on the wire.
- The dashboard CSP nonce is substituted at every occurrence in the served document, not only the first. One placeholder exists today, so a second would have been left reading the literal text and its script refused by the browser.
- Outbound webhook deliveries survive a hard crash. Fan-out was fire-and-forget, so a crash between persisting a message and completing its POST lost the delivery, against a documented at-least-once contract. Deliveries are now recorded before they are attempted, and a bounded sweep replays whatever is stranded under its stored idempotency key.
- A stranded webhook delivery now gets the replay budget it was promised. The reconciler read success from a call that cannot fail, so a replay that never delivered was retired as dispatched on the first sweep and its payload dropped. Delivery reports an outcome instead, and a failed replay stays pending.
- Restoring a backup no longer aborts when the target already holds the outbound delivery records. The table has no session foreign key, so the replace never cleared it and every overlapping row collided, rolling the whole import back.
- Settled outbound delivery records are pruned after `WEBHOOK_OUTBOX_RETENTION_DAYS` (default 7). A record that can still be replayed is never pruned on age, and a non-positive window falls back to the default rather than letting the table grow without bound.
- `PLUGIN_STATE_DIR` moves the plugin registry and per-plugin storage off the default `./data`. It was the one piece of state with no path knob, so a test run rewrote the developer's own registry.
- `backup.sh` and `restore.sh` follow `PLUGIN_STATE_DIR`. Both hardcoded the plugin state under the data dir, so with the knob set the archive carried neither the registry nor any plugin's persisted storage, and a restore put nothing back. The knob's own note now spells out which files to carry across when the knob changes.
- The e2e lane sweeps the throwaway state roots it creates. Each suite gets its own, nothing removed them, and the temp directory accumulated hundreds of entries over a few days of runs.
- e2e assertions are no longer answered by unrelated processes on the host. supertest binds its per-request listener to the wildcard address and then dials 127.0.0.1, which on macOS lets a process holding that port on 127.0.0.1 answer instead. Each suite's server now listens on loopback during init, which supertest reuses.
- A stalled `apt-get` can no longer hold a CI run open. The scripts-smoke job installed sqlite3 and shellcheck unbounded, so a slow mirror held two main runs past an hour with every other job already green. Both steps now time out and skip the install when the runner already ships the tool.

### Tests

- The production HTTP stack is assembled by one `configureApp` that `main.ts` and the e2e suites both call, so the nonce, body caps, CORS and the SPA document handler are executed by tests instead of only in production.
- The serve-static suite drops its own copy of the document handler, which omitted the nonce injection, and exercises the real one.

## [0.22.0] - 2026-08-19

### Fixed

- `isReadOnly` on a group answers for the calling account rather than repeating the group setting, so an admin of an announce-only group is no longer told they cannot post.
- `isMyContact` reflects whether the contact is actually saved, instead of reporting `true` for every contact the Baileys engine has seen.
- Listing membership requests for an id that is not a group is refused instead of answering an empty list, which read as a group with nothing pending.
- Three Baileys operations answer the refusal they were hiding: leaving a group and unsubscribing from a channel map WhatsApp's rejection like their sibling writes already did, and labelling a channel is refused outright instead of reporting success while nothing was labelled.
- A message's delivery status is announced, not only coloured. `delivered` and `read` render the same double check and differed only by a blue that measured 2.13:1 on the outgoing bubble, so the distinction reached neither screen readers nor colour-blind readers.
- Text rendered in a brand or status colour meets AA on the light theme. As foregrounds they measured 1.98:1 (brand), 2.15:1 (warning), 2.28:1 (success) and 3.76:1 (error); darkened `-text` twins now carry text and icons while the originals stay the fill colour. Each clears 4.5:1 against the tint its own badges paint behind it, not just against white. Dark theme is unchanged.
- The filter builder's three selects, the status image picker and the templates session picker expose accessible names, so a screen reader no longer announces unnamed comboboxes on those surfaces.
- The plugin session picker exposes an accessible name, and a required array field's asterisk renders in the error colour. The caption lives outside `.form-group`, so the rule that colours the mark never matched it.
- Baileys forwards `mentions` on an audio send. The route accepts the field and whatsapp-web.js sent it, so the same request tagged group participants on one engine and silently did not on the other.
- Baileys no longer fetches URLs through the library's own preview generator on the reply and edit routes. Only the text-send path installed the vetted generator, so a reply or an edit containing a link reached `link-preview-js`, which carries an unfixed SSRF advisory, with a caller-supplied URL.
- Replying with a quoted id that does not belong to the target chat is refused on Baileys with the same `404` whatsapp-web.js already answered. It was the last stored-message path with no chat check, so a reply could quote another conversation.
- Forwarding a message whose id is not in `fromChatId` is refused on Baileys with the same `404` whatsapp-web.js already answered. The parameter was accepted and then ignored, so any stored id forwarded from any claimed source.
- The Baileys engine resolves its WhatsApp Web version through a fallback chain instead of one call: an operator pin (`BAILEYS_WA_VERSION`), the two library endpoints, a disk cache of the last known-good version, then a built-in default. Each remote tier is bounded and rides the session proxy, and a stale answer is neither cached nor used. Thanks @giovanni-orciuolo.
- The Go and Java SDKs can @mention on an audio send. `SendAudioRequest` was flattened off the shared media type and lost the field, so the typed path could not set it while every other client could.
- Three routes declare the `409` they can answer: a duplicate template name on create or rename, and an integration instance id that already exists. Clients generated from the contract modelled those calls as unable to conflict.
- `DOMAIN` is dropped from `.env.example`. Nothing read it, so an operator setting it to their real hostname changed nothing.
- Plugin config fields bind their caption to the control for every field type, not just booleans. Clicking the caption of a text, number, secret, enum or textarea field focused nothing, and screen readers announced those inputs with no name.
- Dashboard toggles expose an accessible name and, for the message-type and recipient groups, their selected state. Their captions sit outside the control, so a screen reader announced anonymous checkboxes and unlabelled buttons.
- The PostgreSQL signing key is committed instead of fetched during the image build, so the one build input nothing pinned is now reviewable and diffable, and a release build makes one fewer uncached network call.
- The image ships the PostgreSQL client, so `backup.sh` and `restore.sh` work in-container with `DATABASE_TYPE=postgres`. Neither `pg_dump` nor `psql` was present, so the backup exited 1 and the restore printed an import that could not be run.
- A session launch that fails on a locked database is retried. The classifier looked for `SQLITE_BUSY` in the error message while the driver carries it on `code`, so the session stayed down until a restart.
- Meta-hosted ids (`@hosted`, `@hosted.lid`) normalize to the dialect they name. They parsed as unknown before, so a chat surfaced with kind `unknown` and the same id was then refused with a `400` on any write.

- 19 Python request types marked a field optional that the server requires, so a body missing `chatId` or `text` type-checked and then failed at the API. `UpdateWebhookRequest` no longer derives from the create type, whose `url` is required only on create.
- The Go client types six request enums that were plain strings and numbers, and the Java client three, so an invalid proxy scheme, call kind, membership method, chat state, pin window or status font fails to compile rather than returning a 400. Assigning a bare string or number to one of those fields no longer compiles.
- The webhook response declares the event vocabulary it returns instead of a bare string array, which is what every client already models.

### Tests

- The client shape gate covers request bodies on the Python, Go and Java clients, not only responses: 152 new pairs, and the per-client mapping floors rise with them.
- The gate reads vocabularies it previously skipped, so a wrong wire value fails instead of passing unread: numeric `Literal` and const-block enums, Java enum constants by their `@SerializedName`, and enum members carried inside a list.
- The gate no longer loses a Java component to its own spelling: a package-qualified generic, a boxed numeric and a generic carrying a comma each resolved to something uncomparable, so the field counted as present with its type unchecked.
- Coverage floors are re-derived from measured coverage: 23 scopes ratchet up and 10 relax, so every floor leaves room for two newly uncovered units that a flat five-point margin cannot guarantee.
- The coverage ignore list is gated against the test lane partition it mirrors, so a spec dropped from one and not the other fails loudly instead of quietly leaving the denominator.

### Documentation

- The API reference and capability matrix record where the two engines differ on calls both support: read receipts, edit, pin and unpin, the profile writes, mute, and the channel lookup.
- The per-client half of the in-flight body budget is documented: one IP is refused with `503` past it even while the gateway has room, and without `TRUSTED_PROXIES` every caller shares that half.

## [0.21.0] - 2026-08-18

### Fixed

- The JavaScript SDK narrows two request types to the values the contract declares: a webhook filter `operator` and a status `font`. A `string` or `number` variable assigned to either now fails to compile.
- whatsapp-web.js block and unblock work again. WhatsApp Web removed the contact resolver both calls used, so every id answered an opaque `500`; its replacement helpers are modal-driven UI wrappers that block nothing headless, and the server now refuses a phone-keyed block because individual chats are keyed by LID while the library folds every id back to a phone number. An install-time patch resolves through the chat-owning identity and calls the block action directly.
- block and unblock accept a privacy id (`@lid`), the only id a contact without a known phone number has. The blocklist read answers those ids verbatim, so refusing them on the write left such a contact listed as blocked with no way to unblock it; ids that name no individual (group, newsletter, broadcast, free text) are still refused with `400`.
- whatsapp-web.js `deleteChannel` classifies a dead browser page as the documented `503` plus an early death signal, like every other channel call; it reached the client directly, so a crash there answered an opaque `500` while the session still reported READY.
- Baileys block/unblock answer `400` when WhatsApp cannot map the id between the phone-number and privacy-id dialects (no mapping either way, or an id that is neither). The library refuses those with a Boom the gateway could not classify, so a well-formed request got an opaque `500`; whatsapp-web.js already answered `400` for the same cause.
- docs/06 states that editing another account's message answers `403`, not `500`. Both engines raise the refusal as `EngineRefusedError`, and the published contract already declared `403` with no `500` on that route.
- The migration drift gate compares the chain-vs-entity diff against a pinned snapshot of the full statement text instead of classifying statements by shape. On SQLite a new column is applied as a table rebuild and a new index as a bare `CREATE INDEX`, the same shapes the known column-type drift produces, so the shape filters passed both: an entity change shipped without a migration stayed green and only surfaced as a `no such column` 500 on a synchronize-disabled deployment.
- The plugin config editor derives a per-field id: a hardcoded one collided on any schema with two boolean fields, so the second field's label toggled the first field's checkbox. Six more multi-line labels in MessageTester are associated with their controls.
- Dashboard accessibility: 55 form labels are associated with their controls (`htmlFor`/`id`, no duplicates or orphans), the muted-text token meets AA on both themes (4.76:1 light, 5.71:1 dark), and the primary button uses dark text on the green (9.0:1, from 1.98:1).
- The chain-boot e2e sets `MAIN_DATABASE_SYNCHRONIZE=false` explicitly: the variable's absence defaults to synchronize=true, so the main connection's migration chain was never actually exercised. The shared delivery recorder also strips the raw error before the persistence spread, and the coverage ignore-pattern list deduplicates.
- The direct and queued webhook delivery paths share one POST-and-classify core (`postWebhookPayload`) and one terminal-failure recorder, instead of two line-for-line copies that an outbox would have tripled.
- Test and DB infrastructure: the 23 file-reading specs are excluded from the unit coverage denominators (spec files were counted as 0%-covered source, ~994 lines inflating every floor), an e2e boots the production SQLite schema from scratch through both full migration chains (the path the other suites' synchronize=true never touches), and a drift gate derives the chain-vs-entity diff so a missing index, column, or constraint fails while the known column-type rebuild is pinned as a visible baseline.
- The ingress route's rate bound is the per-instance limit alone: the global per-IP medium tier (100/min, below the instance default of 120/min) used to 429 every tenant of a shared-egress-IP provider before the instance bound ever fired.
- The in-flight body budget gives each client IP its own share (half the aggregate by default, keyed through TRUSTED_PROXIES): four trickle connections from one source now exhaust only that source's share instead of 503ing every body-bearing request for everyone.
- The lifecycle fences (teardown chaining, fail-closed 409, identity-checked initial-status waits, force-destroy eviction) and the status broadcaster (persist-then-mirror, transition de-dup, clear-on-delete) carry their own unit specs instead of being reachable only through the session-service suite's white-box pokes.
- Follow-ups: the transient-launch classifier rejects every HttpException up front (the 504 no-retry no longer rests on message wording) and recognizes ECONNRESET; the sendTemplate 404 description names only the template; import-status normalization comments and the parity-fence failure messages state their exact scope.
- GET /contacts/:id/phone keeps its documented 400/409 answers (not-started, not-ready) and nulls only genuine lookup failures, logging them at debug; the boundary swallow had absorbed the deliberate errors too.
- A transient session-launch failure (dead page at initialize, a database hiccup) gets one bounded retry that keeps the claim held; adopt and boot auto-start used to release the claim and leave the session down until a restart.
- The twelve hand-rolled "Session is not started" guards in the session service route through the engine registry's `require()` (wire contract unchanged), and three routes drop an OpenAPI 404 declaration no code path can produce.
- import-data restores an active session status from the backup as `disconnected` (scoped to claimable rows; a notice counts them), so migrated sessions are startable without a process restart.
- The engine parity gate reads any single-quoted throw literal (a parenthesized site like sendText(customPreview) escaped the identifier-only regex), rejects construction sites it cannot see (template literals, variable arguments, literals naming no method), and pins conditional refusals in an explicit list; docs/29 states the refinements.
- The Baileys adapter builds one shared host object for its nine delegates instead of nine overlapping closure bags; a new cross-cutting member is added once. No behavior change.
- A transient whatsapp-web.js lid-to-phone lookup failure (dead page, rate limit) no longer overwrites a valid stored mapping with a definitive null; the engine method rejects on failure and the HTTP boundary keeps its null-on-failure contract.
- Nine whatsapp-web.js group routes answer `404` (`GroupNotFoundError`) when the id is not a group or is unknown, like the guarded settings writes; they previously threw a bare error that surfaced as an opaque `500`.
- The cold-reachout budget is charged only after the group engine call resolves; a createGroup that 501s (whatsapp-web.js, always) or an add the engine refuses no longer burns the day's allowance for participants never contacted.
- block/unblock refuse ids that do not name a person (400, both engines): whatsapp-web.js silently returned false for a group id (answered 200 "blocked" with nothing blocked) and Baileys surfaced an opaque 500 for an unresolvable jid.
- whatsapp-web.js profile, status and channel operations classify a dead browser page as the documented `503` plus an early death signal instead of an opaque `500` while the session still reports READY, matching the split the chat operations already made.
- docs/06 repair pass over the Errors lines: the ingress `401` is the signature failure (not an API-key error), label writes have no `404`, the catalog product lookup answers `200` empty (not `404`), search's `501` names the no-provider case, multi-line Errors blocks were re-joined (no severed sentences, duplicate codes, or `· ·` separators), and the gate now reads wrapped blocks.
- docs/14 corrects four hazard-table release labels (instance-config is 0.18.0, the reload `409` is 0.15.0, the group-summary retypes are 0.14.6, Baileys 5xx is 0.14.5), docs/03 drops a duplicated `health/`, and docs/10's scaling note matches docs/13's "still deploy replicas: 1" stance.
- docs/06's audit section scopes the always-null columns correctly (`userAgent`/`statusCode` always null; `method`/`path` populated on auth-failure, key-lifecycle and queue-board rows), the Chats quote box renders identically under system-dark and explicit dark, and the Logs empty state gives server-filter guidance when only the severity filter is active (13 locales).
- The Go, Python and Java clients' media/audio sends declare `mentions` (only the JS client could type-safely mention on media), and the contract-shape gate compares numeric enum unions for real (member-level, both sides sorted numerically) instead of skipping them.
- All five SDKs expose `deleteProfilePicture` (the contract's `DELETE /profile/picture` shipped in none of them), and the SDK coverage gate now checks verbs on multi-verb paths, not just path reachability.
- The typed SDKs' message-list records declare `chatName`, `author`, `mediaPath` and `mediaMimetype` (the wire carried all four; every typed client missed them), and the contract-shape gate now maps `MessageRecord` in all four SDKs, including the Python functional-TypedDict form.
- The dashboard's manual WebSocket retry re-registers the message handler on the fresh socket; the handler effect only re-ran on events changes, so a reconnect left the new socket silent while reporting connected.
- The Chats page honours the system dark theme: four dark-palette rules (outgoing bubble, document media, quote box, action menus) only matched an explicit data-theme and left the default 'system' theme rendering light popups inside a dark thread.
- The Logs page resets to page 1 on a new search and its empty state distinguishes "no matches on this page" (search filters the fetched page only) from "no logs yet".
- Chat, channel and status entries in the Chats sidebar are keyboard-activatable (role, focus, Enter/Space) instead of click-only divs, and docs/17 states the accessibility posture honestly (AA target, known label/contrast gaps listed) instead of claiming certified compliance.
- docs/06 documents every route-specific status code the contract declares (409/413/415/422/429/501/502/503; 153 missing code mentions across ~90 sections), corrects the catalog routes to Baileys-implements, the profile refusals to 403, scope violations to 401, and the phantom channel 422; a spec now derives the required codes from openapi.json.
- docs/06 scopes the audit log honestly: message/webhook actions are never emitted (their tables own that data), the request-actor columns are documented as null, and the OpenAPI example uses a real snake_case action.
- docs/30 states the plugin sandbox's memory-kind boundary: the worker heap cap does not cover Buffer/native allocations, which grow host RSS up to the container limit.
- docs/25 documents the known wildcard-instance config residue: per-instance isolation covers ingress dispatch only; wildcard/null siblings still merge into the plugin base config.
- docs/14's Known Upgrade Hazards table covers every breaking change since 0.12.0 (15 missing rows across 0.14-0.20, including both v0.20.0 config opt-outs); the Redis switch steps now name the real queues.
- docs/10 refreshed: the CI table lists the chart job and the full lint/test lanes, the illustrative Dockerfile no longer models the full-/app chown and missing USER the real image rejects, and the scaling note matches the implemented claim/lease design.
- `message.received` / `message.sent` WebSocket events shed inline media over `WEBHOOK_MEDIA_INLINE_MAX_BYTES` with the same omitted marker as webhooks; a large blob was broadcast in full to every subscribed socket (and across Redis pub/sub in multi-node).
- The chat-media orphan sweep's `mediaPath IN (...)` lookup is served by a new partial index (`WHERE mediaPath IS NOT NULL`); it was a full messages-table scan per chunk.
- `GET /api/health` audits a presented-but-invalid API key (`API_KEY_AUTH_FAILED`) like every other key-validation surface, rate-bounded per IP; probing through the unthrottled health route was invisible to the audit log.
- PHP SDK: an empty `headers` map (webhook create/update), an empty `vars` map (send-template), and empty per-item `variables` (send-bulk) encode as JSON `{}`; they serialized as `[]`, which the gateway rejects for map-typed fields.
- JS SDK: the exports map carries per-condition `types` entries, so a CommonJS TypeScript project under `node16`-family resolution resolves the CJS declarations instead of failing with TS1479.
- The release (tag) workflow runs `check:contract-shapes` and `test:docs` like the branch CI, and a spec locks every ci.yml lint/test gate command into the release path; both ran only on branches.
- docs/06 qualifies the at-least-once webhook promise with its crash boundary, and the glossary no longer claims a webhook DLQ manual redrive that does not exist.
- Both bundled Compose files forward every documented runtime knob; `WEBHOOK_SSRF_REDIRECTS`, `PLUGIN_INSTALL_REQUIRE_PIN` and ~75 other `.env` settings were unreachable in the container. A spec now derives the required list from `.env.example`.
- Ingress delivery ids BullMQ refuses at enqueue (numeric, `redrive:<uuid>`, `0:`-led) are hashed to a legal job id, namespaced by plugin/instance; the old refusal read as a Redis failure and silently degraded the delivery to inline dispatch with no retry.
- One precise unique-violation predicate (`23505`, `SQLITE_CONSTRAINT_UNIQUE`/`_PRIMARYKEY`): the old prefix match treated every SQLite constraint failure (FK/NOT NULL/CHECK) as a duplicate, swallowing genuine persistence failures and answering misleading 409s.
- A one-time warning fires when a proxied request arrives with an empty `TRUSTED_PROXIES`: every client then shares one rate-limit bucket keyed on the proxy. The nginx FAQ recipe now tells operators to set it.

### Security

- The SQLite database files are tightened to owner-only (`0600`, plus `-wal`/`-shm`/`-journal`) on every boot; they hold plaintext webhook/plugin secrets and were group/world-readable while sibling secret files were `0600`.
- `PUT /sessions/{sessionId}/webhooks/{id}` now enforces the same 16-character webhook-secret floor as create; an empty string still clears signing.
- The ingress route enforces a second rate-limit window keyed on the client IP (`INGRESS_IP_LIMIT`, default 1200 per window). Its per-instance window is keyed on the caller-supplied `:pluginId/:instanceId`, so varying those segments minted a fresh bucket per request and left this unauthenticated route with no effective bound.

## [0.20.0] - 2026-08-16

### Fixed

- The OpenAPI contract now describes the webhook `filters` shape on all three DTOs — `conditions` with its 1..20 bounds — instead of a bare object schema. Runtime validation is unchanged.
- `GET /infra/config` now resolves each field with boot precedence — host env, then project `.env`, then `data/.env.generated` — so Compose-set `ENGINE_TYPE`/`DATABASE_TYPE`/`REDIS_ENABLED` no longer read back as first-run defaults (#1313, #1082).

### Security

- Status media is served as an inert download: `image/svg+xml` in any form becomes `application/octet-stream` with `Content-Disposition: attachment`, matching the chat-media route.
- Session credential directories (engine profiles, Baileys auth state) are created `0o700` and re-tightened on every start.
- Webhook HMAC secrets require 16+ characters when set (existing secrets keep working; re-saving a short one fails); ingress event payloads persist credential and signature headers redacted; delivery-failure errors redact host:port; the ingress reflections answer `text/plain`.
- ⚠️ **Breaking (config).** With `WEBHOOK_SSRF_PROTECT=false`, deliveries no longer follow redirects — set `WEBHOOK_SSRF_REDIRECTS=true` for a receiver behind a 3xx; `SSRF_ALLOWED_HOSTS` entries are now pinned to their resolved addresses (and must resolve at registration time).
- ⚠️ **Breaking (config).** Plugin installs from a URL require a `#sha256=<64 hex>` pin when `NODE_ENV=production` (the compose default). Action required: catalog installs without a pin fragment now fail — pin the URL or set `PLUGIN_INSTALL_REQUIRE_PIN=false`; SECURITY.md documents the plugin trust model.

### Added

- Weekly scheduled security scan (`security-scan.yml`): re-runs the dependency audits and scans the published `latest` image on both architectures; also dispatchable on demand.
- Client wire-shape gate (`check:contract-shapes`, CI lint job): checks the JavaScript, Python, Go and Java clients' and the dashboard's wire types against the OpenAPI schemas, field by field — 113 pairs gated. Two Go wire bugs it surfaced are fixed: `WebhookResponse.Events` and `ChatHistoryMessage.MentionedIds` were modelled as strings where the wire carries arrays.

## [0.19.0] - 2026-08-15

### Security

- ⚠️ **Breaking (config).** Production boot now refuses a set `API_MASTER_KEY` shorter than 32 characters; unset stays allowed (first boot generates one). Action required: strengthen a short key before upgrading — the boot error names the fix.
- Plugin installs over plain `http:` now require a `#sha256=<hex>` fragment, verified fail-closed against the downloaded bytes before anything is installed; `https:` URLs are unchanged.
- `/api/health` only includes the running `version` for callers presenting a valid API key; the endpoint itself stays public.
- `GET /api/infra/export-data` no longer exports webhook `secret` and `headers`; redacted archives restore as unsigned webhooks.
- Webhook registration rejects URLs embedding credentials (`user:pass@host`) with a `400`, on create and update.
- Boot now warns when `NODE_ENV` is unset on a publicly bound listener, and the MCP fallback body parser carries a size limit.
- The webhook SSRF guard classifies addresses with `net.BlockList` subnet math and now blocks every IPv6 literal outside the global-unicast range (`2000::/3` — the reserved space below it, multicast, and the blocks above it that the old prefix list never matched); embedded-IPv6 forms (NAT64, 6to4, mapped) still deliver when the inner address is public, and unrecognized literals still block.
- The last-admin guard runs inside the same statement as the write, so demoting, deleting or revoking the last usable admin key is refused even when the requests arrive through different processes.

### Added

- Dashboard, Plugins page: installed plugins whose catalog lists a strictly newer version now carry an update chip on their card, and the Install button shows a pending-update count — both driven by a silent on-mount catalog fetch, so an update is visible without opening the Install drawer. The chip opens the drawer's catalog tab pre-filtered to that plugin, where the update flow lives.

### Fixed

- Creating a webhook for a nonexistent session answers `404` instead of a `500`.
- Postgres boot migrations serialize across replicas: concurrent boots queue on a session-scoped advisory lock instead of racing DDL transactions, and a crashed boot releases its lock automatically.
- `GET /api/infra/export-data` can no longer silently miss a table: the export/import table set is validated against the entity metadata in both directions, and a spec fails when a new entity ships without a backup decision.
- `scripts/restore.sh` refuses to restore over a live database unless `--force` is passed.
- Dashboard: upload size is pre-checked before reading the file, login reuses the validated role, socket subscriptions are memoised, and restart-flow timers clear on unmount.
- Engine/session lifecycle: a floating `saveCreds()` rejection is handled, the listener cleanup list covers `group.join-request`, and duplicated helpers (`clampNumber`, `extFromMimetype`, `resolveLid`) are single-sourced.
- `POST /sessions/:sessionId/stop` escalates to a force-destroy when the graceful disconnect fails and answers a retryable `502` (`code: 'SESSION_STOP_INCOMPLETE'`, session left `disconnected`, no success audit) only when both fail — a wedged browser no longer leaks until the next start. The `502` is documented in the API reference and all five SDKs.
- The status and chat-media stores share one orphaned-file reconciliation sweep, and the integration module reads the engine registry and session table through narrow dependencies instead of importing the session module.
- Removed unused code, dead DTO types and three dev dependencies, plus dead dashboard API helpers.
- The release workflow now runs its two Postgres-gated specs in band, matching the CI job it mirrors: jest's default file-parallelism ran them simultaneously against the one shared postgres service, racing their schema resets — the first v0.19.0 tag attempt failed its own release gate on the boot-migration advisory-lock spec (`relation "messages" already exists`) over a tree CI had passed minutes earlier, because the CI job already passes `--runInBand` for exactly this reason.

### Removed

- ⚠️ **Breaking (API).** `POST /sessions/:sessionId/messages/send-catalog` is removed — it answered `501 not supported` on every engine since it shipped. The catalog reads and `send-product` are unchanged; the five SDK `sendCatalog` methods went with it.
- ⚠️ **Breaking (API).** `PUT /api/settings` is removed — it always answered `501`. Settings remain readable via `GET /api/settings`.

### Changed

- The runtime image sets `NODE_ENV=production`; it previously ran unset, which several code paths treat as development. The production install step also skips package install scripts and consumes native prebuilds at runtime, leaving the stage toolchain-free and the image roughly 900 MB smaller.
- Base image is digest-pinned (`node:22-slim`) with `npm@12` pinned, `@types/node` moved to `^22`, `whatsapp-web.js` pinned exactly, and the backup/restore scripts now ship in the image.
- The session routes' path parameter is uniformly `{sessionId}` (22 routes previously mixed `{id}`). The URLs are unchanged — OpenAPI path templates, reference tables and Prometheus route labels respell only.
- Major dependency bumps, each landed separately behind the full suite plus a live-Redis queue run: bullmq 6 (with `@nestjs/bullmq` 11.0.5), ioredis 6 (RESP3 connections by default — no configuration change required), better-sqlite3 13 (N-API prebuilds ship in the package), and https-proxy-agent 9 / socks-proxy-agent 10 for the Baileys proxy path.
- Dashboard: `@tanstack/react-table` moves to v9 — the API keys table migrates to the new `useTable`/`tableFeatures` registration model, registering only column visibility. No behavior change; the responsive column hiding works as before.
- Internal reorganization behind unchanged public surfaces: the webhook delivery engine, the message send path, and the plugin loader's installer/sandbox each split into dedicated services; the engine interface is composed of fourteen capability slices; the wwebjs adapter delegates lifecycle, reconciliation, stuck-auth and call tracking; the engine capability matrix is derived from the interface with curated exceptions; plugin host services resolve core-defined ports instead of reaching into feature modules.

### Documentation

- API reference backfilled (five missing routes plus collection gaps) and 2xx JSON response schemas published for the remaining schemaless operations.

### Tests

- Coverage floors ratcheted; new specs for the message send endpoints, catalog, label delegation and session lifecycle edges; e2e wall-clock waits replaced with poll-for-condition.
- `npm test` now runs the unit lane only: the 22 repo-file drift-gate specs moved to `npm run test:docs`, which CI runs as its own step — both lanes together are the former suite, and a gate spec keeps the two lane lists identical. The automation-rule controller gained a direct route spec, and per-scope coverage floors were re-derived around the split.

## [0.18.0] - 2026-08-13

### Added

- ⚠️ **Breaking (config).** `NODE_ENV` outside `production`, `development` and `test` now fails boot with a named error instead of silently selecting the permissive branch of every production hardening (CORS, Swagger, error detail, default-secret guard). Unset remains legal. Action required: a deployment running e.g. `NODE_ENV=staging` must set `production` or leave the variable unset.

### Fixed

- The Baileys message-store round-trip test now carries binary fixture data and pins the encoded wire form, so a BufferJSON regression can actually fail it.
- ⚠️ **Breaking (Go SDK).** `UpdateWebhookRequest.Secret`/`.Headers` and `UpdateTemplateRequest.Header`/`.Footer` become pointers, plus a `ClearFilters` flag, so Go callers can send the values that clear a field (`omitempty` marshalled them away). Action required: take the address of a variable, or leave nil to keep the stored value. The Java client still cannot emit `filters: null` — pass an empty `WebhookFilters` instead.
- The addressbook write guard now validates the id itself (`isIndividualWid`), not just its domain, so free text like `NOT A USER@c.us` no longer reports as a saved contact.
- `POST /api/infra/import-data` answers `400` for a malformed archive (non-array table, non-object row) instead of a `500`.
- README no longer inverts the shipped MCP posture: it states the 25 read-only default tools and names `MCP_READONLY=false` as the opt-in for all 51; a gate derives both counts. The Ports table also states the condition under which `/api/docs` is served.
- `POST /api/infra/storage/import` publishes its real request-body schema instead of `{"type":"string"}`; a gate now rejects any JSON body published as a bare primitive.
- Baileys group metadata now reads the phone-number twins (`ownerPn`, `participants[].phoneNumber`), so `owner`, `participants[].id` and `isAdmin` are correct before the lid→phone mapping is learned.
- Baileys contact reads report the account's real blocklist state in `isBlocked` (was a literal `false`); the answer is memoised on arrival and one in-flight query is shared between callers.
- Five whatsapp-web.js chat operations (mark-read, clear, archive, mark-unread, delete) now report a dead browser as the documented `503` instead of `200 {success:false}`; `chats/mute` and `chats/pin` likewise answer `503` rather than a mislabelled `400`.
- The cross-node takeover sweep no longer adopts sessions while the process is shutting down.
- `GET /infra/storage/export` walks the uncapped file iterator, so the documented local→S3 migration no longer silently leaves media behind; the `files/count` pre-check uses the same list.
- An ingress route omitting `maxBodyBytes` falls back to the process-wide body limit instead of being unbounded; the gap is logged once per route.
- A `message:sending` plugin reply without a usable `input` now fails that send with a named `400` instead of turning every outbound send on the session into a `500`.
- The `openwa_sessions_restricted` gauge now follows restrictions that lapse on their own instead of reporting the pre-expiry count indefinitely.
- Both compose files forward the inbound-media knobs (`MEDIA_DOWNLOAD_*`, `INBOUND_MEDIA_CONCURRENCY`); a gate binds all four in both files.
- `GET /api/metrics` no longer `500`s when the data database is unreachable; database-derived series are omitted rather than zeroed, and a new `openwa_stats_available` gauge says which happened. The metrics reference now lists every emitted series, gated against the renderer.
- An authorization denial now records which API key was denied — post-authentication `403`s previously stamped `apiKeyId`/`apiKeyName` as null.
- The three group-picture routes `400` an id naming the account itself instead of replacing or deleting the account's own avatar.
- `GET /sessions/:sessionId/messages` and the MCP `MessageList` tool bound inline media via `MESSAGE_LIST_INLINE_MEDIA_BUDGET_BYTES` (8 MiB default); past the budget a payload becomes an `{omitted:true, sizeBytes}` marker, still fetchable per message, and the newest payload always passes. The dashboard placeholder downloads on click.
- Bulk send caps rendered template output at `TEMPLATE_RENDER_MAX_CHARS` (64 KiB), matching single-send; an over-cap item fails by name instead of inflating heap without bound.
- The published image's drop to the `openwa` user is now verified in CI — the smoke test previously ran in no workflow.
- The root tree's dependency audit applies its `high` threshold per advisory (`npm run check:audit`) instead of all-or-nothing; `GHSA-jmr9-qjv8-65gv` (`extract-zip`, via `puppeteer-core` ← `whatsapp-web.js` — no patched release, reachable only at image-build time) is allowlisted by id, and an entry whose advisory has disappeared fails the job.
- The dashboard's dependency tree is now audited on the PR and tag paths; `socket.io-parser` and `brace-expansion` are overridden to patched releases.
- `.env.example` no longer ships uncommented the five keys the Infrastructure dashboard owns (they pinned the running value while the dashboard reported success); `.env.minimal` unpins the built-in datastore toggles too.
- ⚠️ **Breaking (behavior).** Two enabled instances of one integration plugin sharing a session scope no longer collapse onto a single config; per-session overrides now apply only with a single enabled instance. Action required: move shared keys onto each instance when provisioning a second one on the same session. Retiring an instance clears that scope's slice, so the survivor falls back to the plugin defaults.

## [0.17.0] - 2026-08-12

### Added

- Turkish (`tr`) dashboard translation. Thanks @codedByCan.
- ⚠️ **Breaking (config).** `AUDIT_RETENTION_DAYS` is validated at boot as a plain integer; `0` and negatives remain documented switches that disable pruning. Action required: values like `30d` or `90.5`, previously truncated silently, now refuse to boot — set a plain integer.
- Specs now pin the stored-media download's security headers (`nosniff`, `attachment`), its passthrough declaration and the returned bytes.
- Optional `quotedMessageId` on the nine single-message `send-*` endpoints and their MCP tools, so a reply can carry media, a location, a contact or a poll; an unresolvable id fails the send. Thanks @nirizr for the report.
- All five SDKs expose `quotedMessageId` on their send request types.

### Changed

- ⚠️ **Breaking (plugins).** Plugins must declare a `storage:use` permission to reach `ctx.storage`; the four storage verbs previously dispatched with no check. Action required: upgrade official plugins to `chatwoot-adapter` 0.9.1, `chat-flow` 1.1.2, `group-translate` 1.3.1, `gsheets-logger` 0.3.3, `http-action` 0.2.2, `typebot-connector` 0.2.2 and `voice-transcription` 1.2.3 (or add the permission to first-party manifests) BEFORE upgrading the gateway — a plugin below these is denied at its next storage call.

### Fixed

- Capability denials now name the `permissions` array and the plugin's `manifest.json`, not just the missing permission; a spec binds the docs to the thrown string.
- Dashboard locales load on demand instead of bundling all thirteen into one 476 KB preloaded chunk, and a failed locale no longer leaves the dashboard right-to-left around English copy.
- Python SDK: fifteen annotations named `list[...]` inside classes defining a `list` method, resolving to the method instead of the builtin; the package ships `py.typed`, so its CI now runs mypy.
- `check:sdk-routes` now accepts every quote style in the JavaScript client — nine routes, including `/api/health/ready`, were never compared to the contract.
- The JavaScript, Python, Go and Java SDKs add `contact`, `call` and `ephemeralDuration` to their chat-history message type.
- `POST /api/infra/import-data` takes a real DTO: a missing `tables` answers `400`, unknown keys are refused, and `force`/`stopOrphans` accept only real booleans (the inline type erased at runtime, bypassing the ValidationPipe).
- The engine parity gate attributes unprefixed adapter modules explicitly instead of blaming whatsapp-web.js by default; shared modules are marked shared, and a misattributed refusal now fails by name.
- Replying with an attachment in the dashboard composer no longer silently drops the quote.
- An unresolvable `quotedMessageId` answers `404` on both engines (was `500` on whatsapp-web.js) and no longer counts against the send breaker.
- The Java SDK exposes `quotedMessageId` on send-audio, the one send with a separate model.
- The `docs/19` denial-message spec now covers the full message, not only the sentence naming the fix.
- The chat-media backlog test carries a timeout matching its work; it timed out only on full-suite runs.

### Documentation

- `.env.example` gains thirteen missing runtime knobs (incl. `SERVE_DASHBOARD`, `DOCKER_HOST`, `PLUGIN_CATALOG_URL`, `VALIDATION_ERROR_DETAIL`), all commented out, with a spec binding the file to the maintained key lists.
- `docs/06-api-specification.md` is now compared against `openapi.json` in both directions by a new spec; the integration redrive route is documented.
- `RESOLVE_LID_TO_PHONE` and `WEBHOOK_CONTACT_DETAILS` are documented in the event catalog and troubleshooting docs, and the chat-history example no longer advertises a `senderPhone` field the route never returned.
- Six places that claimed webhook `secret`/`headers` are never returned by any API now scope the claim to the webhook routes and name `GET /api/infra/export-data` as the exception.

## [0.16.0] - 2026-08-11

### Added

- `POST /sessions/:id/chats/pin` pins/unpins a chat on both engines; `success: false` reports WhatsApp's three-pin cap, observable only on whatsapp-web.js.
- `POST /sessions/:id/chats/mute` mutes until an epoch-milliseconds timestamp or unmutes with an explicit `null`, on both engines.
- `POST .../channels/:channelId/owner/transfer` hands a channel to a new owner on Baileys (irreversible; whatsapp-web.js answers `501`), and `POST .../channels/:channelId/admins/demote` demotes a channel admin to subscriber on Baileys (`501` on whatsapp-web.js).
- `POST /sessions/:sessionId/calls/link` creates a shareable WhatsApp call link on both engines; a WhatsApp-side failure answers `403`.
- `DELETE /sessions/:sessionId/profile/picture` removes the account avatar on both engines; removing an absent one is a no-op.
- All five SDKs expose the pin/mute routes, `PUT /sessions/:id/presence`, the three group membership-request routes, `GET .../contacts/blocked`, `POST .../calls/link` and the two channel administration routes.
- `docs/29-engine-capability-matrix.md` now covers all 152 Baileys socket methods, 81 whatsapp-web.js Client methods, all library events and the seven install-time patches; companion specs bind the counts and exposure marks to the adapters.
- Unrecognized onboarding modals are logged once (`onboarding_dialog_unrecognized`) with heading and button labels, so they can be covered via `WWEBJS_ONBOARDING_CONTINUE_LABELS`. Refs #1072.
- New gates: `check:sdk-events` (SDK webhook event lists vs contract), `check:sdk-docs` (SDK docs vs shipped surface), `check:sdk-coverage` (contract routes no client exposes, per SDK), `check:chart` (rendered-chart behavior `helm lint` cannot see).

### Changed

- ⚠️ **Breaking (behavior).** `POST /sessions/:sessionId/groups` answers `501` on the whatsapp-web.js engine: its page code reaches a WhatsApp Web internal that no longer exists, so every call already failed as an opaque `500`. Action required: create groups through the Baileys engine, which is unaffected.

### Fixed

- `chats/pin` and `chats/mute` answer `400` for an unresolvable chat on whatsapp-web.js instead of an undeclared `500`; Baileys writes app state without resolving first and still answers `success: true`.
- `check:sdk-coverage` no longer passes when a client drops a route whose wildcard builder stood in for its siblings.
- The Go SDK no longer approves/rejects every pending join request on an empty participant list (`omitempty` dropped the empty slice); a nil slice still means every request.
- Approving or rejecting a join request by bare phone number works on whatsapp-web.js instead of answering `500`. Refs #1220.
- An inbound media burst no longer loses media past the eighth item on either engine: the Baileys download queue is unbounded, and on whatsapp-web.js the wait for a slot is bounded by `MEDIA_DOWNLOAD_TIMEOUT_MS`.
- A webhook's `filters` and `lastTriggeredAt` are published as nullable, matching what the route stores and accepts; an invariant now fails when a documented-nullable property does not publish it.
- The two channel administration routes reject a user id that does not name an individual with `400`, qualifying bare phone numbers like the group participant writes.
- The chart's optional ServiceMonitor selects on a new `openwa.io/scrape-target` label, scraping one target per pod instead of two — check anything keyed on the `service` label.
- The Helm chart gains a startup probe allowing 295s of boot where liveness allowed 50s, and `env`/`secretEnv`-only upgrades now restart pods via ConfigMap/Secret checksums (with `existingSecret`, still `kubectl rollout restart`).
- Participant ids with a recognised domain but a nonsense user-part (`NOT A USER@c.us`) are rejected with `400` across the group writes, the `mentions` validator and the membership-request routes. Fixes #1220.
- Messages predating the full-text index are indexed on the next boot and can be edited and deleted again; the `messages_fts` emptiness guard is now a rowid-level completeness check.
- A WhatsApp-level refusal of a group participant write on Baileys answers `403` instead of an unhandled error. Refs #1220.
- whatsapp-web.js participant remove/promote/demote now report who WhatsApp actually acted on: naming only non-members answers `403`, a mixed request reports untouched entries as `404`. Refs #1220.
- Creating a channel on Baileys no longer answers `500` while leaving an orphan newsletter behind; an install-time patch reads the create response defensively.
- A failed profile-picture lookup on whatsapp-web.js answers `503` instead of the `{"url": null}` the route documents as "no picture"; the batch route stays best-effort.
- Promoting an already-admin or demoting a non-admin answers `200` on whatsapp-web.js; the install-time patch skips participants whose status already matches.
- The JavaScript, Python, Go and Java SDKs list `group.join_request`, an event the gateway has accepted and dispatched all along.
- The group-list and status routes no longer appear twice in the OpenAPI contract under different path-parameter names (`{sessionId}` for groups, `{id}` for status read/delete). URLs are unchanged; regenerate typed clients.
- `/api/metrics` and the `/api/health*` probes are no longer throttled despite being documented as exempt; all four are public — rate-limit them at your proxy if internet-facing.
- The chat-media retention purge and orphan sweep now run while `CHAT_MEDIA_ARCHIVE_ENABLED` is off; the sweep deletes files unreferenced for `CHAT_MEDIA_ORPHAN_GRACE_MS` (1h default).
- A plugin whose code went missing is recoverable: reinstalling writes over its surviving storage instead of `409`, uninstalling an unloaded id no longer `404`s, and legacy-directory plugins enable, uninstall and update normally.
- A Baileys sticker send converts `image/*` to a 512×512 WebP, passes genuine WebP through, and refuses the rest with `400`.
- The engine parity check no longer skips optional interface members (`probeLiveness?()` went unmatched).
- `.env.example` and the FAQ no longer name a withdrawn WhatsApp Web build to pin with `WWEBJS_WEB_VERSION`, and an unresolvable build is now reported (`web_version_resolve_failed`) with the reason and remedy.
- `POST /sessions/:id/pairing-code` answers `409` while a whatsapp-web.js session is still starting, instead of a `500`; codes are accepted only from `qr_ready`.
- The JavaScript SDK reports why a production gateway rejected a request instead of ending its error message in `[object Object]`.
- Stopping or deleting a nonexistent session no longer leaks an entry into the teardown-mark set, which nothing could clear.
- Auto-starting previously authenticated sessions no longer delays the HTTP listener past the liveness budget and `HEALTHCHECK`.
- `docs/29`'s patch counts are now derived from `scripts/`, and `docs/09` §9.6 lists the gates CI actually runs.

### Security

- An advisory usage-statistics write no longer persists the whole API-key row — a key deleted, revoked or narrowed mid-request was re-inserted in its old form. The write is now scoped to the two usage columns.
- `.env.example` no longer ships `ENABLE_SWAGGER=true` uncommented alongside `NODE_ENV=production`, which served the schema and running version at `/api/docs` outside the API-key guard. Bare-metal operators who already copied it should check their own `.env`.

## [0.15.0] - 2026-08-09

### Added

- `CHAT_MEDIA_ARCHIVE_OUTBOUND` gives media this account sent the same durable file copy, S3 portability and TTL retention as inbound media; a sub-flag of `CHAT_MEDIA_ARCHIVE_ENABLED`, off by default. Refs #1165.
- Group membership requests on both engines: `GET`/`POST .../groups/:groupId/membership-requests[/approve|/reject]`, plus a `group.join_request` webhook and socket event. Refs #1164.
- `PUT /sessions/:id/presence` sets the account's own global presence on both engines, so an always-online headless bot can hand the phone's notifications back with `available: false`; connection-scoped, so re-issue after a reconnect. Refs #871.
- `GET /sessions/:sessionId/contacts/blocked` returns the blocklist as a bare array of neutral contact ids on both engines; on Baileys an unanswered query answers `503` rather than an empty list.
- `scripts/check-upstream-surface.mjs` (in `test:scripts`) diffs the installed engines' Client/socket methods and event maps against a reviewed snapshot, so an engine bump that ships new capabilities fails CI until the delta is reviewed.
- `GET /messages/:chatId/:messageId/media` falls back to the inline copy on the message row when no archived file exists, covering outbound messages and inbound ones whose archived file has been purged.

### Changed

- ⚠️ **Breaking (behavior).** Engine operations during a WhatsApp Web page reload answer the documented retryable `409` naming the reload instead of a raw `500`; the six chat write routes (`read`/`unread`/`archive`/`unarchive`/`typing`/clear) previously answered `200 {success:false}`. Retry after the session re-emits `ready`. Typed 4xx no longer count toward the send breaker, so a reload cannot latch its 15-minute cooldown.
- `GET /sessions/{id}/chats` now answers the `503` a dead page transport deserves, splitting it out of the raw `500` exactly like its sibling reads.
- 125 routes now document a status they could already answer: `409` on 91 unconnected sessions, plus `400` on six sends, `403` on six group and channel writes, `404` on eleven and `501` on eleven more.
- Five routes now document a `503` they have answered for releases: the four group participant writes since 0.14.5 and listing chats by label since 0.14.0.

### Fixed

- A URL-based send no longer discards bytes the gateway already downloaded, which rendered a whatsapp-web.js URL send as a bare marker after a reload.
- A bulk media send no longer loses its attachment when the engine echo wins the persist race; the batch collided on `UNIQUE(sessionId, waMessageId)` and now merges onto that row like the single-send path.
- A WhatsApp Web page reload during the first injection no longer parks a starting session in `FAILED`; the launch is retried once within the init deadline, on start and on reconnect alike.
- The liveness watchdog no longer tears down a session that is healing itself; the probe grants a bounded post-navigation grace, never for a logout and capped per episode.
- Three shared status descriptions were wrong on the routes that borrowed them: `send-text`'s `501` is a caller-supplied `customLinkPreview`, `POST /channels/subscribe`'s `404` is an unresolvable invite, and the `400` on six sends omitted body validation and an inactive session.
- Four contract corrections: the `409` fires on an engine that is not ready, `send-bulk` no longer declares a `409` it cannot produce, the nine catalog and status routes declare their `404`, and the logout example clears only `phone`.
- Fifteen comments, a test name and an architecture sketch still described the own-send echo by its pre-0.10.0 behaviour.
- The `allowedSessions` example showed ids that can never match, scoping a key to nothing; it now shows real UUIDs.
- Seven published examples showed values the API cannot produce: a `sess_`-prefixed session id `ParseUUIDPipe` rejects, two truncated UUIDs, a logout example missing `engineLoaded`, and a readiness probe keyed on `database` rather than `mainDatabase`/`dataDatabase`.

## [0.14.6] - 2026-08-08

### Added

- All five SDKs now cover `GET`/`PATCH /sessions/{id}/config`, `GET /webhooks` and `GET /webhooks/delivery-failures`; `sdk/README.md` is scoped to the exclusion list the SDK design doc states.

### Fixed

- The Go and Java SDKs can now send the explicit `null` the session-config route needs; Go's `omitempty` and Gson's default both dropped it, so restoring `maxReconnectAttempts` to unlimited was unreachable. Both carry explicit `clear*` flags.
- Three SDK response types dropped fields the API sends: the per-participant group result omitted `message`, the product-send response omitted `timestamp`, and Python's 503 error class was missing from the package root.
- `/api/docs` now serves the same schema-valid document as `openapi.json`; the validity pass ran in the export script only.
- Two statements in the codebase were not true: a comment claimed PostgreSQL would 500 on a malformed id against a uuid column, though `sessions.id` is `varchar` on both dialects; and the webhook event table called all 22 events engine-agnostic when four are Baileys-only.
- All five SDKs now give `503` an error type of its own; it fell through to the base class while `501` had one, inverting usefulness.
- ⚠️ **Breaking (SDK types only, no gateway change).** `POST /groups` answers the summary shape `{id, name, participantsCount, isAdmin?, linkedParentJID?}`, but the four typed SDKs declared the detail type `get()` returns, so `participants`, `description`, `owner` and `createdAt` were typed as present.
- Four SDKs could not paginate the session list; `GET /api/sessions` takes `limit` and `offset` and only the Go SDK exposed them.
- A post-connect group-name hydration WhatsApp never answered now logs its outcome; it shared the empty-result ambiguity bounded in 0.14.5 but said nothing, so group chats stayed unnamed with no explanation.
- The published OpenAPI document is schema-valid again; `@nestjs/swagger` expanded the ingress `@All()` route over `search`, which the 3.0 Path Item Object cannot express, so the export now drops such operations.
- ⚠️ **Breaking (SDK types only, no gateway change).** Three response shapes decoded into the wrong type: the four group membership writes return a per-participant `results` array declared as `{success, message}`, `ContactRecord` declared `pushname` for `pushName`, added an `isBusiness` the API never sends and omitted `isBlocked` and `profilePicUrl`, and `send-product` answers `id`, not `messageId`. Action required: `addParticipants`/`removeParticipants`/`promoteParticipants`/`demoteParticipants` now return `ParticipantsResult`, a superset, so existing reads of `success`/`message` keep compiling; `ContactRecord.pushname` becomes `pushName` and `isBusiness` is gone; `sendProduct` returns `ProductMessageResponse { id }`.
- A webhook a smart filter drops now leaves a trace; a `sender` filter silently suppressed every `message.ack`, `message.failed` and `message.reaction`, whose payloads carry no such field. Suppression is logged at debug and documented.
- Two webhook payload descriptions did not match what is sent: `session.qr` carries a PNG data URL, not the raw QR string, and the filter field list did not say its fields exist on only some message events.
- Ten gaps where the contract said less than the API accepts or returns: eleven operations had a path template with no parameter, the plugin upload published no request body, the statistics window selector was undocumented, two routes published a `200` with no media type, five plugin operations returned an unnamed `PluginDto`, and six nullable properties published as `type: object`.

## [0.14.5] - 2026-08-08

### Added

- Auto-reject calls can be turned on from the session detail panel; `call.received` still fires and no restart is needed.
- `PATCH /api/sessions/{id}/config` sets `autoRejectCalls`, `maxReconnectAttempts` and `reconnectBaseDelay` on a running session; all three were fixed at creation before, so changing one meant another QR scan.

### Fixed

- ⚠️ **Breaking (behavior).** A dead socket is no longer reported as a permissions problem. The helper deciding whether a Baileys failure was a refusal or a transport death guarded on `data !== undefined`, but Boom defaults `data` to `null`, so a `Connection Closed` (428) was classified as a 4xx: group and channel writes answered `403`, joining by invite `400`, and reading invite info `404`, all for a socket that was down. Transport failures now propagate as 5xx. Action required: if you branch on those codes, treat 5xx as retryable transport failure and keep 4xx handling for genuine refusals. The three profile writes were never affected.
- The channel-refusal contract tests now use a shape the engine can produce; built with a numeric IQ code that path never emits, they stayed green while channel refusals regressed from `403` to an opaque `500`.
- Four response schemas published values the API cannot emit: search results documented `direction` as `inbound`/`outbound` where hits carry `incoming`/`outgoing`, audit entries `warning` where the code writes `warn`, the search example named a non-existent provider id, and group detail advertised the list-only `participantsCount` and `isAdmin`.
- The published image now carries the app-state resync fix; the patcher was missing from the Dockerfile's hand-written lists, so every image shipped unpatched. A derived check now fails the build if the lists diverge.
- A channel refusal answers `403` again, not a bare `500`; the `w:mex` surface reports a refusal inside a successful IQ, which the narrowed classifier missed.
- A profile picture lookup WhatsApp never answered now answers `503` instead of `200` with `url: null`; the batch lookup is unchanged, where a per-id failure stays `null`.
- The last fifteen writes that reported success without confirmation now answer `503` when WhatsApp does not confirm: the addressbook saves, block/unblock, archive/unread/clear/delete chat, delete-for-me, star, the four label writes and a call rejection.
- A dead connection is no longer reported as a bad invite code (`POST /groups/join`) or a permissions refusal; both now answer `503`.
- Marking a chat read no longer answers a bare `500` when WhatsApp stays silent; it shares the 30-second budget and answers `503`. The media send path is deliberately unchanged.
- The channel lookup, invite lookup, subscribe, unsubscribe, delete and mute/unmute share the same 30-second budget and answer `503`; creating a channel stays unbounded, being non-idempotent.
- `GET /groups/{id}` and `GET /groups/join-info` spend the same 30-second budget and answer `503`, and creating a group maps a genuine refusal to `403`.
- A group list WhatsApp never answered is no longer served as an empty `200`; `GET /sessions/{id}/groups` answers `503` on the same budget.
- Twelve group and profile writes no longer report success for a change WhatsApp never confirmed; `groupLeave`, the subject/description/settings/picture/member-add-mode/disappearing-timer writes and the three profile writes each have a deadline and answer `503`.
- A post-connect app-state resync can no longer spin for the life of the session, re-asking every sixty seconds; a postinstall patch ends `resyncAppState` on an empty decode.
- `GET /contacts/check/{number}` no longer answers "not on WhatsApp" when WhatsApp did not answer; only the absent answer raises `503`, a genuine miss still reports `exists: false`.
- A group invite code now says why it could not be read; Baileys let the refusal escape as a bare `500` while whatsapp-web.js served `{"inviteCode":"undefined"}` behind a `200`. Both answer `403`, and an unanswered query `503`.
- `GET /catalog` and `/catalog/products` no longer stall and then report an empty catalog; the walk spends one 30-second budget across all pages, answers `503`, and no longer loops on a repeated page cursor.
- A benign whatsapp-web.js `framenavigated` re-injection now logs at `WARN` rather than `ERROR`; the session reaches ready unaided.
- A slow whatsapp-web.js attach is no longer mistaken for a dead one; the event-bridge self-heal could fire two seconds after `authenticated` and fail the session, and now waits out the upstream attach budget.
- A data export now reports the media it left behind via `omittedInlineMedia` alongside `skippedTables`, and the dashboard warns after a download that dropped anything.
- A node that has observed the loss of its session lease no longer writes `FAILED`, which both the boot reset and the takeover sweep exclude by design.
- Thirteen settings that never reached the container now take effect (`BAILEYS_MARK_ONLINE_ON_CONNECT`, `BAILEYS_SYNC_FULL_HISTORY`, `WEBHOOK_CONTACT_DETAILS`, `ALLOW_UNSIGNED_INGRESS`, `STORE_EPHEMERAL_MESSAGES`, `RESOLVE_LID_TO_PHONE`, `SIMULATE_TYPING`, `MCP_ENABLED`, `SEARCH_ENABLED`, `SERVE_DASHBOARD`, `CACHE_ENABLED`, `DATABASE_LOGGING`, `MAIN_DATABASE_SYNCHRONIZE`); the MCP server could not be enabled and `SEARCH_ENABLED=false` did not disable the search route.

### Changed

- Twenty-eight routes now document their new `503`, and three the `501` they always answer on one engine; the batch avatar lookup also said three concurrent lookups where the code runs five.
- Health, profile, statistics, media, settings, audit, calls, metrics and search now publish their response shapes — the last nine modules without one; `/api/metrics` is typed as Prometheus text, and `PUT /api/settings` answers `501` by design.
- The labels, channels and status endpoints now publish their response shapes; the status media route is typed as a binary stream and a status timestamp as an ISO-8601 string.
- The catalog endpoints now publish their response shapes, including `POST /messages/send-product` answering `{id, timestamp}` where every other send answers `{messageId, timestamp}`. `send-catalog` keeps no success schema: no engine can send a catalog link.
- The twelve infrastructure endpoints now publish their response shapes, and `GET /infra/storage/export` no longer claims to stream a tar.gz when it answers JSON naming an archive under `data/exports/`.
- The ten contacts endpoints now publish their response shapes, stating that `GET /contacts/{contactId}/phone` returns `null` for an unresolvable id and the batch picture lookup answers `null` per id.
- The eighteen group endpoints now publish their response shapes, including the per-participant `results` array and the fact that a partial refusal is reported inside a `200`.
- Fourteen more boolean environment variables are validated at boot; a spelling like `DATABASE_SSL=require` silently configured the opposite. `MCP_READONLY` and `PUPPETEER_HEADLESS` stay tolerant, both failing toward the safe state.
- The API description now documents the `415` middleware returns for a compressed request body and the `503` with `Retry-After` when too much body data is in flight.
- The Helm chart now states the reason `replicaCount` must stay 1 that actually applies today; a session lease and per-pod volumes already prevent the corruption it described.

### Documentation

- The webhook troubleshooting runbook denied that a delivery-log API exists and sent operators to grep container logs; it now carries `GET /api/webhooks/delivery-failures`, names the fields that gate dispatch (`active`, `events`, `filters`), and notes that `lastTriggeredAt` is never set by the Test button.
- The n8n trigger event table advertised `call.accepted`, `call.rejected` and `call.missed` with no engine caveat; they are now marked Baileys only, and the troubleshooting section names n8n's test-versus-production webhook URL, which delivers one event then stops.

## [0.14.4] - 2026-08-07

### Fixed

- The Infrastructure page's "saved, but not applied yet" notice no longer disappears for the rest of the session after the first successful save.
- A dashboard save no longer overwrites the saved engine with a stale running one; the engine radio now seeds from the saved configuration rather than the engine resolved at boot.
- The send-pacing documentation now matches the code: a refused bulk item is checked against the warm-up cap without being counted into it.

## [0.14.3] - 2026-08-07

### Added

- A WhatsApp-initiated unlink now leaves a durable audit record; the reason reached only the log, the webhook and the socket, so after a restart it was indistinguishable from a network drop. Transient drops stay unaudited.
- The Go SDK has its first semantic version, `sdk/go/v0.2.0`; the module proxy served only pseudo-versions, so callers could not pin a release.
- `rmyndharis-openwa` 0.2.0 on PyPI, the first release through the trusted-publishing workflow.
- `rmyndharis/openwa` 0.2.0 on Packagist, the first versioned PHP release since June; Composer users on a stable constraint were pinned to 0.1.0.

### Changed

- An API request body with a `Content-Encoding` other than `identity` is now refused with `415`; the in-flight body cap counts wire bytes, so a compressed body was admitted small and inflated past that bound.

### Fixed

- A reconnect now force-kills a wedged browser before relaunching; an unresponsive Chromium could still hold the profile, so the relaunch failed on the very condition it was recovering from.
- Saving the Infrastructure page no longer overwrites a saved engine with an environment-pinned one, so unsetting `ENGINE_TYPE` restores the operator's choice.
- A WhatsApp-initiated unlink now clears stored credentials once rather than twice; whatsapp-web.js can raise the logout event repeatedly, and the repeats raced a still-open browser into `ENOTEMPTY`.
- A reaction to an unstored message no longer vanishes; the `message.reaction` webhook and the dashboard stream were gated on the stored row, so a reaction to an ephemeral or pre-session message was dropped silently.
- `MEDIA_DOWNLOAD_ENABLED` is now validated at boot; it was read as anything other than `false`/`0`/`no`, so a typo left inbound media base64-inlined into every message row.
- A data export now bounds the inline media it carries via `EXPORT_INLINE_MEDIA_BUDGET_BYTES` (8 MiB by default); base64 inflates a 50 MiB attachment past the import's body limit, so a backup could export cleanly and fail `413` on restore.
- A data import now carries each session's ownership lease by remaining time, not original deadline; a long restore committed claims as expired, including ones held by other nodes whose engines never stopped.
- A refused data import no longer offers a retry that stops live engines; only the destructive refusal carries `IMPORT_WOULD_ORPHAN_ENGINES`, which the dashboard now matches positively.
- A data import is refused with `409` when another transaction holds the connection; on SQLite it nested inside that transaction, so a restore reported as successful vanished with that transaction's rollback.
- A second data import while one is running is refused with `409`, for the same SQLite reason.
- A replace-all data import no longer disturbs the engines it left running; the restore dropped each session's ownership lease, so a renewal tore down engines that had never stopped.

## [0.14.2] - 2026-08-06

### Added

- The JavaScript SDK publishes to npm from CI via Trusted Publishing (OIDC) on a `js-sdk-v*` tag — no npm token exists anywhere, and every release carries build provenance. First release: `@rmyndharis/openwa@0.2.0`.
- The Python SDK publishes to PyPI from CI via Trusted Publishing (OIDC) on a `py-sdk-v*` tag, matching the JavaScript SDK's release path.
- The PHP SDK cuts versioned releases from CI on a `php-sdk-v*` tag; the Packagist mirror previously only ever tracked `dev-main`.
- The Go SDK documents how it is released: tags must carry the `sdk/go/` module prefix, so a bare `v*` app tag never publishes it.

### Fixed

- The Java SDK release guide described the opposite of what the workflow does; it promised a missing publish secret makes the run a harmless no-op, while the guard is a hard failure by design.
- A whatsapp-web.js session failing with `Execution context was destroyed` now carries a short advisory on the session card, naming the likely stale browser profile; it previously went only to the server log.
- Infrastructure reported "Pinned by an environment variable" for any unapplied change without naming the variable; it now reports which settings a higher-precedence layer supplies, and the Engine card gained the notice it never had.

## [0.14.1] - 2026-08-05

### Added

- Plugins can ask for a link preview: `ConversationSendEnvelope` gained `linkPreview`, forwarded on a plain text send and ignored on media, location and quoted sends.

### Fixed

- Swagger "Try it out" called `http://localhost:2785` instead of the host that served the docs, failing with `Failed to fetch` anywhere else; a relative server is now listed first.
- Sending to a number WhatsApp cannot resolve answers a terminal `400` naming the recipient and both possible causes, instead of `500`, on the whatsapp-web.js engine; callers that retried the old 500 should stop.
- Swagger "Try it out" on `send-text` always returned `400` because the sampled body paired `linkPreview: false` with a `customLinkPreview`; the operation now ships explicit request-body examples.
- Swagger "Try it out" on the media routes uploaded the literal string `"string"`; each route now ships an explicit example with a single media source.
- A malformed `mentions` entry answered an undiagnosable `500`; entries are now validated as individual WIDs (`@c.us`, `@s.whatsapp.net`, `@lid`) and rejected with a `400`.
- Documentation understated the MCP surface: the tool count is 51 rather than ~39, labels and automation-rule reads ship by default, and the Session row lists both presence tools.

## [0.14.0] - 2026-08-05

### Added

- Autoreply rules: per-session single-message autoreplies under `/api/sessions/:id/automation-rules`; conditions use the webhook filter format, and `fromMe`/freshness/per-chat-cooldown guards bound reply loops.
- Message and chat management: pin/unpin and star/unstar messages, archive/unarchive chats, clear a chat without deleting it, and vote on polls (whatsapp-web.js).
- Contacts, groups and channels: save/edit/remove addressbook contacts; read/set/remove a group picture; the `memberAddMode` group setting; preview a group from its invite code before joining; create/delete/mute channels.
- Labels: create, rename, recolour and delete labels, plus eight label agent tools for MCP (four read-only, four write).
- Presence and calls: subscribe to presence (`presence.update`, online/typing) and receive call-outcome events (`call.accepted`, `call.rejected`, `call.missed`).
- Send options: a `linkPreview` toggle on `send-text`, plus a caller-supplied `customLinkPreview` on Baileys.
- Media and status: server-side media conversion (audio→Ogg/Opus, video→MP4) via `ffmpeg` (`MEDIA_CONVERSION_ENABLED`); post an audio status as a voice note; archive chat media to the file store and fetch it back after delivery (`CHAT_MEDIA_ARCHIVE_ENABLED`).
- Opt-in send pacing (`SEND_PACING_ENABLED`): warm-up ramp, daily caps, a failure breaker, and a cold-reachout budget that also bounds group participant adds; enforcement is recorded in the audit log.
- WhatsApp-imposed account restrictions now appear on the session (API, `session.restriction` webhook, dashboard badge) instead of a generic error.
- The JavaScript, Python, Go, Java and PHP SDKs gained this release's new calls; autoreply rules stay REST-only.
- Horizontal-scaling groundwork (opt-in): a renewed lease records a session's owner so two replicas cannot both start it, dead nodes' sessions are adopted once it lapses (`SESSION_TAKEOVER_SWEEP_MS`), session-scoped requests forward to the owner when every node sets `NODE_ID`/`NODE_URL`, and WebSocket events fan out across replicas under `REDIS_ENABLED=true`.

### Changed

- ⚠️ **Breaking (behavior).** Eager status backfill on session ready is now opt-in (`STATUS_SEED_ON_READY`, default off): the immediate `status@broadcast` read could make freshly paired whatsapp-web.js accounts lose the companion. Statuses posted before a session connects are no longer backfilled unless you set it; live status events are unaffected. Thanks @duckvhuynh.
- ⚠️ **Breaking (behavior).** Link previews are opt-in on the Baileys engine. A send carrying a URL goes out without a preview card unless it passes `linkPreview: true` or a `customLinkPreview`, restoring the documented engine default.
- Built under the full TypeScript `strict` family, with per-module test-coverage floors across the codebase.
- The official Docker image now installs `ffmpeg` unconditionally (~210 MB larger) even though `MEDIA_CONVERSION_ENABLED` defaults to off; it is the Debian package, so codec CVEs arrive through the usual security stream.
- `session.restriction` is now socket-subscribable as well as webhook-delivered, and the dashboard session card picks up a restriction or its lift live.

### Fixed

- Status posting works again on the whatsapp-web.js engine; current WhatsApp Web had broken text and media status outright, and the postinstall patcher restores both.
- A whatsapp-web.js session whose event bridge never attached is no longer promoted to "ready" with a dead inbound pipeline after a warm restart; the page reloads once, then the start fails loudly, keeping credentials.
- Baileys delete-chat, mark-unread and delete-for-me silently did nothing on 1:1 chats; the neutral id was not folded to the engine form used as the app-state key.
- Voice notes on the Baileys engine now carry a waveform.
- The webhook producer enqueues idempotently, and the bundled Redis is pinned `--maxmemory-policy noeviction` so queued jobs are not silently dropped.
- A media-storage root the app cannot write to is caught at boot with a clear error, instead of failing on the first write (#1066).
- The `postinstall` hook no longer aborts with `EALLOWSCRIPTS` under npm 11 when the user's `.npmrc` sets `allow-scripts=true`. Thanks @configurowebmax.
- The bundled `docker-compose.yml` now forwards the `SEND_PACING_*`, `MEDIA_CONVERSION_*`/`FFMPEG_PATH` and session-ownership variables, which previously could not be enabled from `.env` at all.
- The four label write tools (`LabelUpsert`, `LabelDelete`, `LabelAddToChat`, `LabelRemoveFromChat`) answered `Internal error` over MCP after a successful write, prompting agents to retry a completed operation; they now return `{ success: true }`.
- Boot validation covers the lease and routing knobs: a heartbeat not comfortably under half the lease TTL, a scheme-less `NODE_URL` or one carrying credentials, a non-integer `AUTOMATION_MAX_PER_SESSION` and a non-positive media-conversion knob are now boot errors.
- Autoreply rules gained a per-session cap (`AUTOMATION_MAX_PER_SESSION`, default 32, `0` = unlimited), mirroring `WEBHOOK_MAX_PER_SESSION`.
- Security (multi-node routing only): the session forwarder could be aimed at any origin via an absolute-form request target; it is now rebuilt from the owner's origin plus path and query. Deployments without `NODE_URL` were unaffected.
- `stop` and `delete` are now fenced against a live peer's session and answer `409`; only `start` was claim-checked, so a request landing on the wrong node could delete a peer's row and credentials.
- Multi-node ownership races closed: a `stop` mid-`start` no longer hands the claim back under a live engine, a failed start no longer pins its session to that node, and a teardown after the owner's lease lapsed stays down.
- The send breaker only counts failures that reached WhatsApp, so bad requests can no longer 429 every send on a healthy session; applied to single sends, bulk batches and status posts alike.
- `send-sticker` with a video mimetype works in the official image, which now carries the `ffmpeg` binary whatsapp-web.js needs for animated WebP.
- Backup/restore covers `automation_rules`; the table was in neither the export nor the import while the restore's session wipe cascade-deletes it, so a backup→restore destroyed every autoreply rule.
- Media conversion answers 400, not 500, for a blocked, unreachable or oversized input URL; `POST /api/sessions/:sessionId/channels/:channelId/mute` refuses a non-channel id; listing a label's chats and previewing an unknown group invite answer 404 on whatsapp-web.js; a refused disappearing-message change answers 403; voice-status media is served as audio; `PUT /labels/:id` treats explicit `null` fields as an empty body; and addressbook writes qualify a bare phone number before it reaches Baileys.
- A small correctness batch: the cold-reachout history probe matches both user-id spellings, an expired account restriction stops badging the session, ending a ringing call clears its live handle, `PUT /labels/:id` refuses an empty body, and addressbook writes refuse group/newsletter/broadcast ids.
- SDK fixes: the Go SDK encodes a nil poll-vote `options` as `[]`, the Java `GroupSettings` and `SendVoiceStatusRequest` records keep back-compat constructors, and all five SDKs expose the voice-status `backgroundColor`.
- The dashboard status viewer plays a voice status with an audio player instead of a broken image, and the JS SDK's `StatusRecord.type` includes `'voice'`.
- Fetching a status's media that S3 retention already removed answers 404 instead of 500; server-side media conversion is bounded to `MEDIA_CONVERSION_CONCURRENCY` (default 2) concurrent `ffmpeg` processes, and saturation answers 503.
- Baileys message-action targeting: star/pin/unpin/react/delete now verify the stored message belongs to the requested chat, where a mismatched pair previously answered success while writing under the wrong conversation. They also resolve LID-migrated contacts.
- whatsapp-web.js raw-id extraction now goes through one helper accepting the renamed property, so a minified WA Web build no longer breaks listing a label's chats, the channel list, channel creation, group-invite preview, the number check or group participant resolution.
- Baileys refusals answer their documented statuses instead of 500: an invalid or expired group invite previews as 404, and admin-refused group and channel writes answer 403, matching whatsapp-web.js. Transport failures still propagate unchanged.
- Multi-node request routing hardening: forwarded requests carry the client address in `x-forwarded-for` so `allowedIps` and per-IP throttling see the real client once peers are listed in `TRUSTED_PROXIES`, a malformed session id no longer 500s on Postgres in routed mode, and a marked request landing on a live non-owner answers 409.
- Send pacing accounting: forwards now pass through the cold-reachout gate, replying to someone who wrote first today no longer spends the cold budget, and a pacing 429 inside a bulk batch is recorded as `SEND_PACING_LIMITED` rather than `SEND_FAILED`.
- Multi-node: a session claim could outlive its engine, pinning the session to one node forever; claims are now released on every teardown path. Starting a nonexistent session answers 404 instead of 409.
- Corrected column names in `docs/05-database-design.md`.
- Documentation refresh: capability-matrix and MCP tool counts, the `sessions` ownership columns and the `automation_rules` table, the socket-subscribable event list, and the wording for send-pacing scope and failover engine-overlap.

### Security

- Resolved five advisories in the production dependency tree via transitive bumps (`brace-expansion`, `fast-uri`, `hono`, `ip-address`, `socket.io-parser`); no direct dependency changed.

## [0.13.0] - 2026-08-03

### Added

- `BAILEYS_MARK_ONLINE_ON_CONNECT=false` keeps phone push notifications alive while a Baileys gateway is connected (default `true`). (#871)
- Catalog endpoints now work on the Baileys engine: `GET /catalog`, `GET /catalog/products`, `GET /catalog/products/:id` and `POST /messages/send-product`; `send-catalog` stays `501`, whatsapp-web.js unchanged. (#905)
- Helm chart for Kubernetes deployments under `charts/openwa/`. Closes #695.

### Fixed

- A definitive `null` resolution from the engine now overwrites a stale `lid -> phone` mapping so a contact who hides their number is no longer attributed to the old number. (#1058)
- API keys are now trimmed once in `validateApiKey`, so a key pasted with a stray space authenticates on the WebSocket as well as REST.
- Production image build now chowns only `./data` instead of all of `/app`, eliminating the slow full-`node_modules` chown. (#1045)

## [0.12.5] - 2026-08-03

Internal decomposition follow-up to 0.12.4 with no user- or API-visible change; `openapi.json` is identical (129 paths, 68 schemas).

### Changed

- Finished decomposing three oversized units: `infra-data.controller.ts` 997→467, `infra-config.controller.ts` 703→487, and `mapMessage` 186→44 lines.
- Dashboard `Infrastructure.tsx` reduced from 17 to 1 piece of component state and `Sessions.tsx` from 20 to 10, moved into custom hooks with no child components extracted.
- Added dedicated specs for `MessageProjector` and `BaileysEvents`, and a load-time completeness check for the data-import descriptor table; backend suite 4,051→4,070, dashboard 266→272.

## [0.12.4] - 2026-08-02

Large internal decomposition (~30,000 lines, mostly code motion); the HTTP contract is unchanged (129 paths, 68 schemas identical to 0.12.3). The largest single method shrank from 8,366 to 4,819 characters.

### Changed

- Renamed 12 `operationId` values in `openapi.json` after splitting `InfraController` into `InfraStatusController`, `InfraConfigController`, `InfraDataController` and `InfraStorageController`; URLs and schemas are byte-identical, only generated-client method names change.
- A file attached but not yet sent in Dashboard > Chats is now dropped when opening a different conversation or switching session; reopening the same room still keeps it.

## [0.12.3] - 2026-08-01

### Fixed

- `POST /api/plugins/{id}/disable` now clears the boot-enable decision when the plugin is not loaded instead of answering 404, so a plugin with missing code can be switched off.
- `clearBlankEnv` now clears the eight blank-forwarded settings that had drifted from `docker-compose.yml` (`AUTO_START_SESSIONS`, `BODY_SIZE_LIMIT`, `API_MASTER_KEY`, `TRUSTED_PROXIES`, `CSP_UPGRADE_INSECURE_REQUESTS`, `WWEBJS_WEB_VERSION`, `WWEBJS_WEB_VERSION_REMOTE_PATH`, `WWEBJS_AUTH_TIMEOUT_MS`), so they take effect from `data/.env.generated`. (#981)
- The Infrastructure restart modal now polls `GET /api/health/ready` instead of `/api/infra/health` and derives its deadline from the server estimate, so it reloads only once the new process is serving. (#1019)
- `backup.sh` now resolves paths through environment, `./.env`, then `<data dir>/.env.generated` (skipping and reporting values containing a quote or `#`), so a dashboard-configured install is backed up at its real paths.
- `.env.example` now comments out the 23 blank-forwarded settings the dashboard owns, so copying it no longer pins them; a test derives the set from both compose files. (`POSTGRES_BUILTIN`, `REDIS_BUILTIN`, `MINIO_BUILTIN`, `DATABASE_SSL`, `DATABASE_SSL_REJECT_UNAUTHORIZED` are still pinned.)
- A link posted to a Channel gets a sharp preview thumbnail again on the whatsapp-web.js engine, applied as a strict dependency patch. (#1006)

## [0.12.2] - 2026-08-01

### Changed

- The running engine map moved from `SessionService` to `EngineRegistry` (exported from `EngineModule`), so ten feature services reach the live engine through a narrow port and eight modules no longer import `SessionModule`; `openapi.json` unchanged.
- Lifted six self-contained concerns out of `SessionService` (`SessionLidResolver`, `decideReconnect()`, `SessionLivenessWatchdog`, `KeyedMutationQueue`, `MessageProjector`, `SessionErrorStore`), shrinking `initializeEngine` from 801 to 324 lines and adding 69 tests; behaviour unchanged.
- Moved the engine-init timeout parse and derivation into `engine/engine-init-timeout.ts` so the session lifecycle no longer imports the whatsapp-web.js adapter for it; derived deadline identical.
- `data/.env.generated` path and parse now owned by `generated-env.ts` instead of being rebuilt at three `InfraController` readers; pure code motion.

### Fixed

- `PLUGINS_DIR` now defaults to `<dataDir>/plugins`, matching the registry tree, with the old `./plugins` kept as a compatibility fallback when unset; fixes plugin code vanishing on Docker recreate.
- The boot scope reconciler is now additive: it only adds a row's scope and never overwrites the sessions an operator bound via `PUT /api/plugins/{id}/sessions`; a scope matching no session is logged once (`scope_binding_session_missing`).
- Plugin last-hook-error is now cleared where a worker generation starts, so plugin health no longer reports an error inherited from a dead worker.
- A rolled-back `POST /api/infra/import-data` now reports the orphan engines it actually stopped instead of hardcoded empty arrays; response shape and `openapi.json` unchanged.
- A missing dashboard asset now returns 404 instead of the SPA shell (`ServeStaticModule` catch-all disabled), also fixing client-side routes 404ing when the install path contains a dot-segment.
- `scripts/smoke-test-non-root.sh` had its UTF-8 BOM removed and both smoke-test scripts got the executable bit; CI shellcheck now covers every script in `scripts/`.
- Bootstrap key-file operations now have one owner (`bootstrap-key-file.ts`) honouring a `BOOTSTRAP_KEY_FILE` override, so an e2e run no longer rewrites the developer's `data/.api-key`.
- Opening or closing the QR modal no longer rebuilds the session start/stop/logout handlers (functional updater removes the `qrData` dependency).
- A message for a chat the sidebar lacks now refetches the chat list once, not twice under StrictMode; sidebar reducers moved to `utils/chatList.ts`.
- A stray directory under `data/plugins` without a `manifest.json` now logs a clearer skip message; the `manifest_missing` action key is unchanged.
- `.env.example` now records that `AUTO_START_SESSIONS` began taking effect under Docker Compose in v0.12.0.

### Removed

- `scripts/openwa.sh`, an orchestration helper superseded by the in-process Docker orchestration on `/api/infra`.

### Security

- ⚠️ Four unfixed arm64-only Chromium CVEs (`CVE-2026-16804`, `-16805`, `-16806`, `-16807`) are accepted in the `linux/arm64` image; no fixed Debian package exists yet, recorded in `.trivyignore` with the removal condition. The amd64 image is unaffected.
- Registering a plugin search provider now requires the new `search:provide` permission; a plugin without it is refused before reaching the registry and logs `sandbox_search_provider_denied`. Action required: add `"permissions": ["search:provide"]` to search-provider plugin manifests.

## [0.12.1] - 2026-07-30

### Added

- The session payload now reports `engineLoaded` (whether the gateway holds a live engine); the dashboard derives Stop/Unlink/Force-Kill/Start from it. Added to `openapi.json` and the JavaScript, Python, Go and Java SDKs as a new optional field.
- The whatsapp-web.js onboarding modal can be dismissed on a non-English WhatsApp Web: Chromium launches with a pinned `--lang`, and `WWEBJS_ONBOARDING_CONTINUE_LABELS` accepts additional confirm labels.

### Fixed

- A session in `action_required` is now probed by the liveness watchdog, but the result is observed only and never triggers reconnect or a disconnect; the warning is emitted once per unresponsive stretch.
- A delete refused with `409 SESSION_NAME_TEARDOWN_PENDING` now reconciles the surviving row to `disconnected` before the refusal propagates.
- A WhatsApp-initiated logout arriving during an unrelated teardown now surfaces its credential removal before the latch check, so a following `start()` cannot have its fresh credentials deleted.
- The dashboard now applies the authoritative start response as returned instead of fabricating `status: 'connecting'`.
- Removed two session statuses the gateway never emits (`connecting`, `idle`) and their dead branches.
- Internal tidying with no behaviour change: a caller-initiated logout no longer registers its credential removal twice, and a redundant engine-ownership check in the pre-initialize window was removed.

## [0.12.0] - 2026-07-30

The session-lifecycle security hardening release: lifecycle and logout operations enforce an evidence-accurate contract, teardown fences fail closed, and plugin authorization requires an unrestricted ADMIN key.

### Added

- whatsapp-web.js auto-dismisses a new account's "What's new on WhatsApp Web" onboarding modal, clicking Continue best-effort; English-only, fails silent on other locales (#982, #1003).
- Sessions that stay stuck on the modal after repeated clicks move to a new `action_required` status carrying a reason via `lastError`, surfaced through webhooks, WebSocket, dashboard, and all five SDKs (#982, #1003).
- `POST /sessions/:id/logout` unlinks the device from the WhatsApp account; requires a started session, returns 400 if no engine is loaded (#984, #1003).
- Logout returns `200` only when both the engine-native unlink and local credential cleanup complete; reconnecting afterward always requires a fresh QR (#984, #1003).
- An incomplete logout stops the session locally, clears `phone`, returns `502` with `SESSION_LOGOUT_INCOMPLETE`, and writes no `SESSION_LOGGED_OUT` audit row (#993).
- All five SDKs (JS, Python, Go, PHP, Java) and the dashboard's API client gain a session logout operation (#984).
- The dashboard's Sessions page gains an Unlink action wired to the logout endpoint, labelled "Unlink" and localized across all twelve locales (#984, #1003).

### Fixed

- `send-document` on whatsapp-web.js now forces the document form so `image/*`, `video/*` and `audio/*` payloads arrive as documents; withheld for `status@broadcast` and broadcast lists; missing filename defaults to `file` (#989, #996, #1000, #1003).
- A remote-URL send now keeps the caller-declared mimetype and filename instead of deriving them from the response; stickers keep the fetched content-type.
- A wedged logout can no longer land its destructive `fs.rm` on a freshly re-paired profile; start and delete fail closed with a retryable `409` (`SESSION_NAME_TEARDOWN_PENDING`) while cleanup is pending (#994).
- `npm install` from source no longer fails on native Windows and the whatsapp-web.js backport applies there: patch normalized to LF, `.gitattributes` rule added, and a parse refusal treated as "nothing written" so `--best-effort` degrades (#889, #1003).
- Native Windows and npm 12 source installs no longer fail during dependency setup: reject-file paths normalized before comparison, and `libsignal@6.0.0` resolved from its npm registry tarball to avoid `EALLOWGIT`.
- `AUTO_START_SESSIONS` set in `.env` now reaches the container under the bundled production compose.
- The whatsapp-web.js adapter now logs a warning naming the directory and session when it wipes stored credentials, and the readiness-timeout warning carries the session id (#981).
- A whatsapp-web.js session no longer publishes a QR or `authenticated` event belonging to the browser it is about to replace after `LOGOUT` (#982).
- A `LOGOUT` disconnect now logs that WhatsApp ran a logout and the device must be re-scanned, with a pointer to check Linked devices (#982).
- The expected Puppeteer rejection following an engine teardown now logs as a warning naming the cause instead of an unhandled-rejection error (#982).
- Service start during Docker orchestration now applies the same managed-profile allowlist as teardown.
- A session cannot be torn down before its engine has finished initializing.
- An async disconnect is now fenced by engine identity, so a superseded client cannot drive a lifecycle transition for its replacement.
- Stuck-auth recovery's 90-second readiness budget is now hoisted above the reconnect loop so it survives reconnects.
- `POST /sessions/:id/force-kill` on a session with no live engine now returns `400` instead of a false `200`; the stale-row reconciliation moves to `POST /sessions/:id/stop`.
- The dashboard reconciles Sessions-page visibility and status from a shared definition of a live engine; FAILED no longer holds a concurrency slot.
- Both bundled compose files forward `PLUGIN_DOWNLOAD_ALLOW_INSECURE_REDIRECTS` with its secure default.
- The SSRF guard's DNS resolution now honours the caller's `AbortSignal`, so a timeout reads as a timeout and one deadline covers the whole redirect chain.
- The bundled MCP SDK is bumped past the Hono transitive advisory; the MCP wire contract is unchanged.

### Security

- Infrastructure routes (`/api/infra/*`) now reject API keys restricted to specific sessions.
- Plugin installation and lifecycle routes (`/api/plugins/*`) now reject session-restricted keys; full activation replacement (`PUT /api/plugins/:id/sessions`) requires an unrestricted ADMIN key.
- The queue dashboard (`/api/admin/queues`) now refuses session-restricted API keys.
- Cross-session statistics, application settings, and session creation now require a key not restricted to specific sessions.
- Redriving a dead-lettered integration delivery now fails closed for session-restricted keys when the instance no longer exists, and filters DLQ rows by stored `sessionId`.
- A pending credential teardown for a session name now fences `start` and `delete` with a retryable `409` (`SESSION_NAME_TEARDOWN_PENDING`).
- Outbound redirect-following downloads (plugin packages and catalog) now validate every hop before connecting, including bare-IP targets, and cap the chain at 5 hops.
- ⚠️ A redirect hop downgrading `https` to `http` on those download paths is now refused; `PLUGIN_DOWNLOAD_ALLOW_INSECURE_REDIRECTS=true` re-allows that specific hop.
- Added a build-time check that fails when a deployment-wide route is added without refusing session-restricted keys.
- ⚠️ **Breaking (behavior).** Three refusals change behaviour: (1) `403` for session-restricted keys on deployment-global surfaces including `PUT /api/plugins/:id/sessions`; (2) a retryable `409` (`SESSION_NAME_TEARDOWN_PENDING`) from `start`/`delete` during a name-keyed teardown; (3) `400` instead of `200` from `force-kill` with no live engine. Under SemVer 0.x these bump the minor version.

## [0.11.1] - 2026-07-28

### Added

- The Baileys engine now honors the per-session egress proxy (`proxyUrl`: http, https, socks4, socks5, credentialed) on the WebSocket and media transfers; an unusable proxy value now fails session start instead of connecting direct (#859).
- The OpenAPI spec now declares a templated default server `http://{host}:{port}` with `localhost`/`2785` defaults.

### Fixed

- The published OpenAPI spec no longer advertises a `200` the catalog endpoints never return; both adapters throw `501` and the stale declarations are removed.
- The documentation set now matches the shipped implementation: corrected session auth path, compose service name, upgrade runbook, health-check prefix, real config setting names, removed nonexistent endpoints/tooling, doc renumbering (`docs/23`→`docs/30`, capability matrix as `docs/29`), and a working security contact address.
- A source install without the GNU `patch` binary now falls back to `git apply` for the whatsapp-web.js message-id-rename backport, and logs an actionable error at session start if neither applier is present.
- The release runbook in `docs/15` §15.7 now documents the actual single `chore(release)` commit plus annotated tag flow driven by `release.yml`.

## [0.11.0] - 2026-07-27

### Added

- All five SDKs (JS, Python, Go, PHP, Java) gained `sendPoll`, batch `profilePictures`, and status `media` download; webhook filter `value` is now `string | string[] | boolean` with `caseSensitive`, `mentions` accepted on send-text, and non-JSON 2xx responses handled uniformly. (#947)

### Fixed

- S3 storage re-probes on a 60s interval (`S3_REPROBE_INTERVAL_MS`) after a boot-time miss instead of staying on local fallback, and covers the fallback directory in enumeration, totals, and deletes while active. (#945)
- Baileys engine now reports `INITIALIZING` immediately when its socket enters reconnect backoff instead of falsely reporting `READY`. (#944)
- Dashboard clears its React Query cache on logout, validates startup re-auth against `res.ok`, routes `subscribed`/`error` WebSocket frames, and debounces `markChatRead`. (#938)
- Dropped the dead `DELETE: 1` docker-socket-proxy directive; README/SECURITY now document the real threat model, and managed-profile teardown uses a stop-only path reporting per-profile errors. (#934)
- Export/import: optional-table read failures now rethrow (with a `skippedTables` field) instead of producing a false "complete" backup; stripped the Postgres `body_ts` tsvector from exports; added `status_updates` to the backup flow; gunzip/input streams now fail the import instead of crashing; and the `lid -> phone` mirror reloads post-commit. (#927)
- Full-replace restore refuses to orphan a running engine with **409 Conflict** listing affected sessions; pass `stopOrphans: true` or `force: true`. (#927)
- `scripts/backup.sh`/`restore.sh` now resolve DB paths exactly like the app, fail hard on a missing source or incomplete archive, take online-consistent snapshots via `sqlite3 .backup`, and a new `Shell scripts` CI job runs the smoke suite + shellcheck. **Breaking (behavior):** `backup.sh` exits non-zero over an empty/partial archive. (#926)
- Webhook `lastTriggeredAt` update failures no longer flip a delivered event to failed; the dispatch limiter supports `close()`/shutdown drain (`WEBHOOK_SHUTDOWN_DRAIN_MS`); a twice-stalled BullMQ job now records a dead-letter row; `webhook:before` identity fields are re-asserted and the body capped at `WEBHOOK_MAX_PAYLOAD_BYTES` (default 1 MiB). (#933)
- Redis throttler client is now built fail-fast (`enableOfflineQueue: false`, `commandTimeout: 2000ms`) with its own lifecycle and a startup WARN when `WEBHOOK_SHUTDOWN_DRAIN_MS` < `WEBHOOK_TIMEOUT`. **Breaking (behavior):** payloads over 1 MiB are recorded undelivered; Redis slower than 2s degrades to fail-open. (#932)
- A session that exhausts a finite `maxReconnectAttempts` now evicts its dead engine instead of leaking a concurrency slot.
- `cancelBatch` no longer overwrites a terminally FAILED batch to CANCELLED (FAILED added to the terminal-status guard).
- IntegrationModule now imports QueueModule so ingress actually queues when `QUEUE_ENABLED=true`; `ingress_events` rows carry dispatch state and a 60s reconciler (`INGRESS_RECONCILE_*`) replays stuck deliveries; instance teardown checks for an enabled sibling before stripping shared session scope. (#921, #924, #922)
- `message:persisted` now re-fires on every persisted transition (SENT/FAILED) with a `message:deleted` event for echo-merged rows; fixed the history and reactions cURLs in `docs/07-api-collection.md`. (#919, #910)
- Orphan-Chromium sweep now matches the `--openwa-session=<id>` marker token-exactly, so restarting `sales` no longer kills sibling `sales2`. (#923)
- A failed HTTP bind or a rejecting SIGTERM teardown now exits 1 instead of coasting; RED metrics record 401/403/429/404 rejections; a `start()` completing after its row was deleted re-purges both engines' auth dirs. (#949, #961, #952)
- Infra config writes merge per key, drop the old mode's secrets on a builtin→external flip, re-run the production secret assertion at save time (400), and use strictly-coerced DTOs; SQLite path-collision guard, `REDIS_ENABLED` validation, decimal-only numeric env checks, positive-only `WEBHOOK_MAX_PAYLOAD_BYTES`, and a `storage-export-*` boot sweep added. **Breaking (behavior):** partial payloads preserve omitted fields; non-canonical `REDIS_ENABLED` and exponent/hex numeric values fail boot. (#946, #960)
- Bulk batches re-validate rendered payloads post-gate, make all status transitions DB-conditional so CANCELLED stays terminal, and a periodic reaper (`MESSAGE_REAPER_INTERVAL_MS`/`_GRACE_MS`/`_BATCH_SIZE`) marks crash-stuck PENDING rows FAILED. (#955, #958)
- API-key usage deltas merge back on a failed save and flush on shutdown; Bull Board 401/403s and non-GET actions now write audit rows (`QUEUE_BOARD_MUTATED`); the `data/.api-key` bootstrap file is removed when its key no longer validates. (#963)
- Group participant batches capped at 256, template renders capped at `TEMPLATE_RENDER_MAX_CHARS` (default 64 KiB), status media ingest is row-first with `write_failed` recorded and a periodic orphan-file sweep, and the Postgres FTS probe resolves via `to_regclass` under the session `search_path`. **Breaking (behavior):** over-256 batches and over-cap renders now 400. (#964, #966)
- `POST /api/sessions` now maps through `SessionResponseDto`; the OpenAPI exporter pins `SEARCH_ENABLED`/`REDIS_ENABLED` for deterministic output, declares the `calls`/`profile`/`search` tags and metrics Bearer scheme, adds `GET /api/metrics`; README/rate-limit/testing/DB-variable docs corrected. (#953)

### Security

- Added an aggregate in-flight body budget (`INFLIGHT_BODY_BUDGET_BYTES`, default 4× per-request cap) rejecting over-budget requests with 503, with chunked-body reconciliation and a 15s stalled-reservation reaper. (#936)
- WebSocket gateway now enforces three independent limits (per-IP handshake window charged before auth, per-key socket cap, per-token frame bucket), LRU-bounded, with a sampled `RATE_LIMIT_EXCEEDED` audit action. (#937)
- Plugin install now requires `https` and an optional sha256 pin via URL fragment (`#sha256=…`), fail-closed on a mismatch. (#942)
- Dashboard plugin config frame gets an injected meta-CSP (`img-src`/`media-src 'self' data:`, `connect-src 'none'`), and audit-log CSV cells are apostrophe-prefixed against formula injection. **Breaking (behavior):** concurrent sends over the body budget get 503, a 15s-silent connection is dropped, `http://` plugin installs are rejected, and hot-linked config-UI media renders broken. (#939)
- Pinned all 61 workflow `uses:` refs to commit SHAs with Dependabot comments; `:latest` now moves only via `release.yml` after boot-smoke, serialized by a `concurrency:` group with digest-verified promotion. (#940)
- Completed `.dockerignore` (`.git/`, `dashboard/node_modules`, `*.sqlite`, agent workspaces, etc.) with a `check-dockerignore.mjs` CI gate, and extracted `postinstall` to `scripts/postinstall.js` with failure propagation. **Breaking (behavior):** `docker pull openwa:latest` no longer moves on a main merge; `npm install` fails on a broken dashboard/patch. (#943)
- Create-instance and regenerate-secret responses now always start from `maskedView`, unmasking only the two documented "revealed once" fields, so secret-flagged config fields are no longer echoed in plaintext. (#929)
- whatsapp-web.js adapter methods now answer honestly (501 for unwired catalog/subscribe, 403 on refusals, 503 `EngineTransportError` on transport death) with an additive per-participant `results` field. **Breaking (behavior):** callers reading a config secret back get `***`, and clients relying on phantom 2xx see new 4xx/5xx. (#925)
- Plugin ingress routes with `signature.scheme: 'none'` are now rejected unless `ALLOW_UNSIGNED_INGRESS=true` is set.
- `/api/metrics` Bearer and ingress `shared-secret` comparisons now delegate to a `constantTimeEqual` helper that hashes both inputs, no longer leaking the expected token's byte-length.
- Pinned `brace-expansion` to `^5.0.8` (CVE-2026-14257) and `js-yaml` to `^5.2.2` (GHSA-pm4m-ph32-ghv5) via root + dashboard `overrides`.
- Added an `image-scan` release job running `trivy image` on amd64/arm64 that blocks promotion on any fixable HIGH/CRITICAL; the production image now installs npm 12 to clear a critical `node-tar` advisory.
- Session-scoped API keys can no longer escape their fence: a `@RequireUnscopedKey()` marker fences the key-lifecycle controller, instance create/patch/redrive intersect scopes, and plugin `conversation.send` verifies the mapping's `sessionId` matches the envelope. **Breaking (behavior):** session-scoped ADMIN keys get 403 on all key-management routes. (#916, #920)
- Last-usable-admin check now shares one in-process mutex making it race-safe, and webhook media fan-out is bounded by `WEBHOOK_MAX_PER_SESSION` (default 16) and `WEBHOOK_MEDIA_INLINE_MAX_BYTES` (default 1 MiB). **Breaking (behavior):** media over the inline threshold arrives as a marker; registration past the cap returns 400. (#950, #948)
- Plugin sandbox runtime is bounded: capability RPCs time out (`PLUGIN_CAP_TIMEOUT_MS`, default 30s), hook errors surface as rate-limited logs, storage is quota-bounded (`PLUGIN_STORAGE_MAX_BYTES`, default 50 MiB), search results are host-validated, and `conversation.send` `type: 'location'` sends real coordinates. **Breaking (behavior):** malformed plugin search results now 502. (#954)

### Changed

- Added a standalone `IDX_messages_createdAt` index and a `STATS_CACHE_TTL_MS` (default 30s) memo for dashboard stats; ingress replay windows now enforce whenever `timestampHeader` is declared (host-wide `INGRESS_TIMESTAMP_TOLERANCE_SEC`, default 300s), dedup rows retire at 7 days (`INGRESS_DEDUP_RETENTION_DAYS`) with the payload NULLed on outcome. **Breaking (behavior):** stats lag up to `STATS_CACHE_TTL_MS`; a `timestampHeader`-only route now accepts deliveries. (#935, #941)
- Message `from`-filter now also matches group authors (`from` OR `author`), `resolveJidCandidates` is scoped by chat kind, and `DELETE /sessions/:id` purges both engines' auth directories. **Breaking (behavior):** filtering `from` by phone now also returns that person's group messages. (#931, #928)
- Documented ten operator-tunable env vars in `.env.example` (`INGRESS_MAX_ATTEMPTS`, `INGRESS_RETRY_DELAY_MS`, `INGRESS_RETENTION_DAYS`, `SSRF_DNS_TIMEOUT_MS`, `INGRESS_WORKER_CONCURRENCY`, `WEBHOOK_WORKER_CONCURRENCY`, `INBOUND_MEDIA_CONCURRENCY`, `STATUS_MEDIA_MAX_BYTES`, `PLUGIN_DOWNLOAD_MAX_BYTES`, `BULK_MAX_CONCURRENT_BATCHES`), with a shared opt-out parse rule.
- Dockerfile `apt-get install` invocations now use `--no-install-recommends`.
- The in-memory `@lid -> phone` mirror is now LRU-bounded by `LID_MAPPING_CACHE_MAX` (default 5000; `0` restores unbounded).
- The Kubernetes StatefulSet example in `docs/13-horizontal-scaling.md` now sets `runAsNonRoot`, `readOnlyRootFilesystem`, `allowPrivilegeEscalation: false`, and `capabilities.drop: ['ALL']`, and bumps the stale image tag.
- The plugin sandboxing doc no longer lists the removed `auto-reply` and `translation` built-ins, naming only the two engine adapters.
- Docs now describe the real default WhatsApp Web version pin (resolved from the `wa-version` registry) and its trust implication; only `WWEBJS_WEB_VERSION=off` selects the first-party build, with a once-per-process WARN at pin time. (#917)
- `BaileysSessionStore`'s five peer-fed maps are now LRU-capped at `BAILEYS_SESSION_STORE_MAX_ENTRIES` (default 5000), chat-history inline media honors an aggregate `CHAT_HISTORY_MEDIA_BUDGET_BYTES` (default 25 MiB) and request abort, and an RFC on wa-version content integrity is open. (#951, #962)
- Nine MCP tool fields now share the REST DTO cap constants (including the 256-participant cap); `GroupAddParticipants` returns per-participant `results`; and the dashboard translates 15 `plugins.*` keys in all 12 locales, uses real plural forms, and moves all 13 modals to the shared accessible Modal. (#959, #965)
- Added a `queue-on` e2e suite proving queued dispatch against a real Redis; DockerService managed containers pin the same MinIO release as compose and set `no-new-privileges`. (#967, #968)

## [0.10.10] - 2026-07-25

### Added

- Text statuses now capture background color and font on ingest (Baileys) and render styled in the dashboard viewer.
- Newly ingested statuses broadcast over the websocket as `status.received` and refresh the Status tab in real time.

### Changed

- `POST /sessions/:id/status/send-text` now accepts the real WhatsApp font enum (0,1,2,6,7,8,9,10) instead of a 0–5 range.

### Fixed

- Data import now carries the `author` column so backup restores keep group sender attribution.
- Group messages persist the participant JID (new `author` column) and the dashboard keys attribution and colors on it, so same-named participants no longer blur together.
- Contacts with both a @lid and a phone identity now appear once in the status list (resolved at read time).
- Status seed pre-gates media downloads at the store's own 10 MB cap instead of the global media cap.
- Status store hardening: `@lid` per-contact queries also match phone-stored rows, lid resolution is guarded to `@lid` inputs, seed-skipped media records `over_cap`, and a post-delete session ingest no longer dispatches `status.received`.
- History-backfilled outgoing group messages are stored with `author` NULL.
- Dashboard follow-through: a websocket reconnect refreshes the statuses list, the webhook editor offers `status.received`, and a styled bubble's timestamp inherits its text color.

## [0.10.9] - 2026-07-24

### Added

- Contact statuses are now readable on both engines and retained for 24 hours; `GET /sessions/:id/status` works on Baileys, and a new `GET /sessions/:id/status/:statusId/media` streams stored media.
- New opt-in `status.received` webhook carrying contact, type, caption, and media flags (no blob).
- The dashboard Status tab is now functional: lists contacts with active statuses, opens a read-only viewer, and posts text or image statuses.
- Group chats now label each incoming message with the sender's name, colored per participant and shown once per run.

### Changed

- Status `recipients` is now optional on the post-status endpoints; Baileys still requires it (400s on empty), whatsapp-web.js no longer needs a placeholder.

### Fixed

- Contact statuses now actually ingest on Baileys (the poster is mapped for `status@broadcast` too, not only group chats).
- `status.received` no longer fires twice for the same status (dispatches only on a genuine new-row insert).
- The status seed skips own and already-expired statuses and survives a bad item.
- Expired statuses are filtered out of the list/per-contact/media endpoints immediately instead of at the next purge.
- Status media is served with a sanitized Content-Type — anything outside `image/*`/`video/*` becomes `application/octet-stream` with `X-Content-Type-Options: nosniff`.
- The status viewer now plays items oldest-first at the scroll position, and composing is blocked until the engine type loads.
- A failed status ingest resolves idempotently only on a genuine unique-constraint violation; other failures propagate.
- The production Docker image no longer ships the TypeScript `tsbuildinfo` build cache.
- `npm run dev` no longer crashes on the second launch with `Cannot find module '.../dist/main'` (the incremental cache is pinned back inside `dist/`). (#891) Thanks @Magnarks.
- Outbound `withSafeFetch` cancels unread response bodies before teardown, no longer crashing the process on a peer TLS reset. (#887)
- Expired status media now 404s instead of 500ing when the purge races a stream.
- A lost status-ingest race no longer leaks an orphaned media file (the loser deletes its own file).
- Status tab polish: the retired Phase-1 aggregate row no longer stacks above the per-contact list, the query waits for the Status tab, and a late-arriving picked file no longer overrides a URL.
- Status tab: clearer fetch errors, a viewer that stays in sync on refetch, recipient search matching name/pushName/number/JID capped at 256, pushName-only contacts shown, and plural forms for Arabic/Hebrew/Telugu.

## [0.10.8] - 2026-07-23

### Added

- Release images are now dual-published bit-identical to `docker.io/rmyndharis/openwa` alongside GHCR, with provenance and SBOM attestations verified pullable before release.
- German (`de`) dashboard translation. Thanks @rjsebening.
- Audit-log coverage for the admin infrastructure endpoints (config save, restart, export/import), with the coverage gate extended so a future operation cannot ship without one.
- A single canonical `kind` discriminator (`individual`/`group`/`channel`/`status`/`broadcast`/`unknown`) threaded through REST, webhooks, WebSocket, plugins, and SDKs; `isGroup`/`isStatusBroadcast` unchanged.
- The dashboard Chats page is split into Chats, Channels (whatsapp-web.js), and Status tabs.

### Fixed

- Redis cache now reconnects with bounded backoff and self-heals after an outage instead of staying off until a restart, failing fast to the source of truth while disconnected.
- `GET /api/audit` and `GET /api/webhooks/delivery-failures` now scope results to the calling key's allowed sessions, with a structural test failing the build if any handler takes an unscoped `sessionId` query param.
- Chat list unread badge now uses a fixed height with border-box sizing (true circle for one digit, pill for more), caps at `99+`, and exposes the exact count to assistive technology.

## [0.10.7] - 2026-07-23

### Changed

- TypeORM upgraded from 0.3 to 1.1 (no schema change; all migrations apply unchanged). A criteria that would previously be silently dropped now fails loudly. From-source minimum Node.js rises from 22.12 to **22.13**.

## [0.10.6] - 2026-07-22

### Changed

- The SQLite driver is now the actively maintained `better-sqlite3` (current SQLite 3.53.x with FTS5 fixes); existing database files open as-is and all migrations apply unchanged. ([#848](https://github.com/rmyndharis/OpenWA/issues/848))

### Fixed

- The Sessions overview column header now reads "Actions" (localized) instead of printing `DASHBOARD.COLUMNS.ACTIONS`; the missing `dashboard.columns.actions` key was added to every locale.

## [0.10.5] - 2026-07-22

### Fixed

- Enabled plugins stay enabled across a gateway restart; enable state is tracked separately from running state, and enabled plugins are restarted after boot. A plugin that fails to start is logged and left disabled ([#856](https://github.com/rmyndharis/OpenWA/issues/856)).
- Messages handled by a plugin (chain stopped via `message:sending`/outgoing gate) are now recorded and delivered to webhooks instead of being dropped from history.
- A plugin configuration or disable that fails to save now reports the failure instead of showing "Saved".
- A plugin that ships its own settings editor no longer renders the generated form and second Save button underneath it.
- A plugin's own settings editor now follows the dashboard theme, passed through the settings handshake.
- The Chats sidebar no longer renders a stray `0` where an empty chat's last-message time belongs.
- The login screen shows the gateway's actual version again (resolved relative to the build config, not the working directory).
- A message send retried after a recipient-address change now logs a warning naming the chat and both addresses.

### Changed

- A release image is only tagged `X.Y.Z`/`X.Y`/`latest` after a boot smoke test passes on both architectures; the build publishes a throwaway `smoke-<run-id>` tag, tested, then re-points the release tags at the identical manifest.
- The smoke test no longer uses `--rm`, so an exited container survives for `docker logs` to report why.

## [0.10.4] - 2026-07-21

> ⚠️ **Use this release, not `0.10.3`.** The `0.10.3` image does not start: its `sqlite3` native binary was built against a newer glibc than the `node:22-slim` runtime provides, so the driver failed to load. `0.10.4` has the same features and fixes plus the correction below.

### Fixed

- The container image starts again: `sqlite3` stays on the `5.x` line, whose prebuilt binaries match the Debian bookworm runtime. The dependency advisories are still resolved via `overrides` pinning `node-gyp` and `tar` forward.

## [0.10.3] - 2026-07-21

> ⚠️ **Two behaviour changes on already-released surfaces.**
>
> 1. **Boolean and numeric request fields are read strictly.** `1`/`0`/`yes`/`no` or a blank number now returns `400`; real JSON booleans/numbers, `"true"`/`"false"`, and numeric strings such as `"5"` still work.
> 2. **Status posts now pass the `message:sending` plugin gate.** A broadly-blocking plugin will now block status posts, and the gate `input` for a status post carries no `chatId`.

### Added

- Outbound message edit: `POST /api/sessions/:sessionId/messages/edit` edits the text of a message sent by the account on both engines. Editing another sender's message returns `403`, an unknown message/chat `404`; the edit passes the `message:sending` gate.
- Live group events `group.join`, `group.leave`, and `group.update` are now dispatched to webhooks and Socket.IO on both engines (previously reserved). On Baileys, full-metadata snapshots are filtered out.
- Join groups & group settings: `POST /api/sessions/:sessionId/groups/join` joins via invite code; `GET`/`PUT /api/sessions/:sessionId/groups/:groupId/settings` read and update `announce`/`locked` and `ephemeralSeconds` (Baileys only — `501` on whatsapp-web.js). Boolean and numeric fields are read strictly.
- Own-profile management: `PUT /api/sessions/:sessionId/profile/{name,status,picture}` set the account's display name, about text, and profile picture on both engines.
- Incoming-call handling: a `call.received` webhook + Socket.IO event fires once per ringing call (both engines); `POST /api/sessions/:sessionId/calls/:callId/reject` rejects a call, and per-session `config.autoRejectCalls: true` auto-rejects. Unknown/expired call ids return `404`.
- Docs: the README feature table points to the first-party Integration Fabric plugins in the [OpenWA-plugins](https://github.com/rmyndharis/OpenWA-plugins) repo, and `docs/23-community-integrations.md` clarifies its community-only scope.

### Changed

- The security audit runs as its own blocking CI job so a newly published advisory can no longer abort the Lint job before the other code-quality gates run.
- Status posts (`POST /api/sessions/:sessionId/status/{text,image,video}`) now run the `message:sending` gate, tagged `status-{text,image,video}` with `source` set to `StatusService`; a blocked post returns `400`, and a rewritten media payload is re-checked against the data-URI and `MEDIA_DOWNLOAD_MAX_BYTES` guards.

### Fixed

- `forEveryone: false` on `POST /api/sessions/:sessionId/messages/delete` is honoured again; the field now accepts only a real boolean or `"true"`/`"false"`, and any other spelling returns `400`. `allowMultipleAnswers` on poll send is read the same way.
- Every boolean and numeric request field is now read strictly (14 more fields covered), with a drift test walking class-validator's registry that fails the build on any coercible field. OpenAPI schema unchanged.
- Running more than one session no longer corrupts the Chromium launch flags of later sessions: the whatsapp-web.js adapter now copies the args array before appending instead of mutating the live `ConfigService` reference. Fixed in #840 — thanks @szmazhr.
- The dashboard webhook editor and the Java/Python SDK event types now include `session.reconnect_loop`.
- Typing a session name in the **Create New Session** dialog no longer stalls after the first character; the `onClose` is held in a ref and the open/close effect depends on `[open]` alone. Reported in #837, fixed in #838.

### Security

- Resolved every known advisory in the dependency tree (17 → 0, including one critical `node-tar` path-traversal issue): `sqlite3` moves to `6.0.1`, `typeorm` to `0.3.31`, and `shell-quote` is pinned forward via `overrides`. Bundled SQLite advances to 3.52.0, verified against migrations, FTS5, and a full boot.

## [0.10.2] - 2026-07-20

### Added

- The README gains a **"Before you connect a number"** section: OpenWA is unofficial, a per-engine ban-risk vs. resource-cost table, six safe-sending guardrails, the known cold-contact first-send silent drop (#830), and a pointer to the official Cloud API. Responds to discussions #87, #154, #436, #687, #694.

### Fixed

- `BODY_SIZE_LIMIT` now takes effect under Docker Compose; both compose files forward it into the container. Reported in #540, tracked in #831, fixed in #832.
- The integration-instance create form now offers an optional **ingress secret** field, so providers with a fixed webhook signing secret (e.g. Chatwoot) can be integrated without the REST API (#821).

## [0.10.1] - 2026-07-20

### Added

- Design draft `docs/28-multitenancy.md`: the enterprise multitenancy proposal (nothing implemented yet).
- The Chats room header now shows the contact/group profile picture (cached one hour), a floating scroll-to-bottom button appears once scrolled away from the latest message, and the header shows the prettified phone number with the raw JID retained on a muted monospace line. The composer send icon was enlarged.
- The linked-device name is now brandable via the optional `BAILEYS_BROWSER_NAME` env var (default `OpenWA`). Thanks @clicsoluciones. (#822)

### Fixed

- The chat header no longer formats a LID privacy id as a fake phone number; digit-only LIDs and group ids are rejected by the formatter, and personal @lid chats resolve the real number. Chat-list rows render profile pictures too.
- Chat-list avatars no longer burst into HTTP 429s: profile pictures are batch-resolved in one request (`GET .../contacts/profile-pictures?ids=…`, up to 50 ids).
- Chat-list avatars no longer stall on long sidebars: the batch endpoint caps engine lookups per id and resolves the top 50 ids in list order first.

## [0.10.0] - 2026-07-19

### Added

- Reconnect-loop observability: an `openwa_session_reconnect_attempts_total` counter, plus a `session.reconnect_loop` webhook, warning log, and `openwa_session_reconnect_loop_alerts_total` tick on every fifth consecutive attempt; the streak re-arms after a stable connection.
- The whatsapp-web.js engine sweeps orphaned Chromium processes carrying an `--openwa-session=<id>` marker before each (re)launch.
- Messages composed on a linked phone are now persisted to local history, deduplicated atomically against the REST send path, with delivery/read acks advancing on these rows.
- The whatsapp-web.js own-send echo downloads media through the same capped inbound path, so phone-composed images persist and render.
- A shared accessible modal dialog (Escape/overlay dismissal, focus trap, scroll lock, `role="dialog"`), first used by the Sessions page.
- The Message Tester now covers every outbound type: location, contact-card, sticker, native poll, forward, and bulk text batch with live progress and cancel.

### Changed

- Dashboard theming simplified to a single light/dark toggle (accent-palette picker removed); `h2` is a real heading again (eyebrow look moves to an opt-in `.eyebrow` class); stored theme applied before first paint; analytics chart defaults to 24h.
- The dev compose defaults `AUTO_START_SESSIONS=true` (application-level default stays off).
- Dashboard action buttons consolidated into shared `.btn-primary`/`.btn-secondary`/`.btn-danger` classes (28 page-scoped copies removed).
- The Infrastructure page's inline-styled elements moved to scoped CSS classes on the design-token system.
- Decorative hover/selection effects flattened for a more professional look.

### Removed

- Verified dead dashboard code: unused CSS, dead client methods and utilities, unused image assets, and 39 unused i18n keys.
- Verified-unused dashboard i18n keys (19 per locale across all 11 locales).

### Fixed

- Boot no longer shows ghost entries for the legacy bundled extensions removed in v0.7 (`auto-reply`, `translation`); the stale registry entry is pruned when its code directory has no manifest.
- Long-lived sessions no longer die permanently: a dead whatsapp-web.js Chromium is detected via puppeteer lifecycle handles, a 60s watchdog probes READY engines, and the reconnect budget is unlimited by default (backoff capped at 1h). On Baileys, `connectionReplaced` (440) is terminal and duplicate close events no longer burn retries.
- Further session-stability hardening: Baileys treats `forbidden` (403) as terminal; stale Chromium `Singleton*` files are removed before each (re)launch; page transport errors are treated as an immediate death signal.
- Sent images no longer vanish from the thread: metadata merges per field (a real payload beats a payload-less echo) and post-send reconciliation folds the optimistic copy into the echo row.
- Chat thread scrolling behaves on every path: opens at the latest message, restores the exact per-chat position, and stays pinned while media decodes.
- The messages-by-type chart no longer shows a misleading Unknown slice: content-less system/event rows are excluded.
- Full-text search self-heals its schema at boot when migrations are skipped, and SQLite FTS5 queries are sanitized per token.
- Audit log rows now carry the resolved API key and client IP for every call site.
- Dashboard CSS no longer references undefined custom properties: danger usages resolve to `--error`, wrong fallbacks are dropped, and the plugin "off" badge shows its background again.
- Dashboard readability/behavior fixes: disabled send button stays readable, API Keys badges render on desktop, Templates page gets real button styles, 14 dark-mode selectors corrected, Sessions modals regain the 90vh cap, QR provisioning uses realtime push, and enabling a plugin with unset required config opens its config dialog with a warning.
- Plugins whose config schema declares field defaults no longer fail to enable: defaults are seeded into stored config at load time without overwriting explicit values.

## [0.9.0] - 2026-07-18

### Added

- Live message-edit support emits `message.edited` through webhooks and WebSocket on both engines, updates the stored message and Chats dashboard in occurrence order, and exposes standard fields to smart filters. Existing wildcard (`*`) subscriptions receive it automatically. Thanks @rogeriorioli. (#734)

### Changed

- ⚠️ **Breaking:** `GET /api/settings` no longer returns the incorrect, always-zero `general.sessionTimeout` field; there is no replacement.
- Java SDK: audio/voice sends now pass `SendAudioRequest` to `sendAudio`; other media sends use `SendMediaRequest`, bulk media uses `BulkMediaRequest`.
- The PHP SDK's configured `timeout` now applies to every request, including calls through an injected Guzzle client.
- PHP SDK contributor installs stay compatible with the PHP 8.1 floor; CI exercises 8.1 and 8.2.

### Fixed

- Preserve plugin state across package updates, cover both engine auth stores plus generated secrets in backup/restore, and preserve message `chatName` on data import.
- Bound webhook and integration redrive work, make Redis throttling atomic, guard stale engine teardown, and make media precedence/data-URI normalization/limits consistent across engines.
- Record API-key authorization changes in activity logs, protect the final usable admin, and align action-style POST routes with their documented `200` responses.
- Correct ingress metadata, dashboard session-state visibility and plugin config fallback, SDK timeout/type parity, metrics types, deployment configuration forwarding, and CI contract gates.

## [0.8.19] - 2026-07-17

### Added

- **Official Go SDK (`sdk/go`).** Hand-written, stdlib-only client covering the user-facing API, joining the JS/Python/PHP/Java clients. Context-first methods, functional options, typed sentinel errors (match with `errors.Is`), opt-in retries honouring `Retry-After` (never replays a POST except on `429`/`503`), and no redirect-following so `X-API-Key` is never re-sent. A `TestRouting` table asserts every method/path and runs in CI. Requires Go 1.22+. Thanks @Revelts.

### Changed

- v0.8.18's whatsapp-web.js id-rename fix also restored `GET /sessions/{id}/chats`, undocumented at the time (docs only). First reported by @SkywardLab in #748. Refs #748, #753, #757.
- Typed SDK response models now match the status, label, and channel payloads the server actually returns: `StatusRecord` gains `contact`/`caption`/`expiresAt` and drops `statusId`/`body`; `LabelRecord` uses `hexColor`; `ChannelRecord` gains `inviteCode`/`picture`/`verified`/`createdAt`; channel messages get a dedicated `ChannelMessageRecord`. A type-level wire contract and Java/Go decode guards pin the models. ⚠️ **Breaking (typed SDK consumers):** renamed fields (`label.color`→`hexColor`, `channel.pictureUrl`→`picture`, `status.statusId`→`id`, `status.body`→`caption`; `channel.role` dropped). Refs #754.
- Swagger now agrees with the engine capability matrix on status and catalog (docs only): status routes drop the stale "(Baileys only)" label and note that whatsapp-web.js ignores `recipients`; catalog reads/sends document their real `200`/`501` responses. `openapi.json` regenerated.
- The send-response Swagger `messageId` text no longer asserts a message to a non-WhatsApp number "never delivers"; it now says the outcome reaches you asynchronously, if at all (docs only). `openapi.json` regenerated.
- The Message Tester's status code renders in monospace via a plain `<code>` element.
- Corrected the send-response documentation (docs only): removed the overstated claim that a stalled `sent` means an unregistered recipient, noted `POST send-bulk` returns `202` and `status/send-*` return a `statusId`, and documented the terminal `failed` state and `message.failed` webhook. Refs #738.

### Fixed

- A deleted message is cleared again on a WhatsApp Web build that renamed the id field: `message_revoke_everyone` now falls back to `$1` for `revokedId` (the one place a fully patched build still hands back a raw key), and the status listing and channel-message reads get the same fallback.
- Documentation corrected where it contradicted the code: `docs/06` status `501` claim, the `recipients` allow-list caveat, catalog success bodies, `docs/03` Phone Link availability, and the SDK docs/count staleness in `docs/18` and `sdk/README.md` (recomputed: 123 supported, 19 not-available across 14 methods).
- `PLUGINS_ENABLED` removed from `.env.example` and the compose file — it was read by nothing. All plugin routes remain ADMIN-only.
- Inbound messages keep their id on a renamed-id build: `buildIncomingMessageBase` now falls back to `$1`, with an unreadable id normalized to NULL at the persist chokepoint.
- Logs CSV export no longer truncates at 200 rows: pagination now terminates on the server-reported `total`. Thanks @kabir74705 for the report and the original fix.
- Dashboard no longer overstates connected sessions or shows a fabricated trend: the KPI reports the READY count (relabelled "Connected Sessions") with a `{running} running · {total} total` breakdown, and the fake trend indicator is gone. Thanks @kabir74705.
- The whatsapp-web.js backport can no longer latch in a half-patched dependency: `REQUIRED_SITES` now asserts `Utils.js`, `Client.js`, and `GroupChat.js`, the Docker build fails on such a tree, and the half-patched error exits non-zero under `--best-effort`.
- A status post no longer claims success it cannot prove: no message back now surfaces as a `500`, the renamed-id `$1` fallback is applied to the status id and the ack listener, so `deleteStatus` and failed acks work on renamed-id builds.
- The Message Tester no longer invents HTTP status codes: the banner now shows the real gateway status (or none when no request was made) instead of hardcoded `200`/`400`. Fixes #750.
- A production boot serving the dashboard over plain HTTP now warns about the `upgrade-insecure-requests` CSP that blanks it; `.env.example` documents `CSP_UPGRADE_INSECURE_REQUESTS=false` under Security and `docs/12-troubleshooting-faq.md` gains a blank-screen entry. (#731)
- The startup banner advertises `BASE_URL` instead of a hardcoded `localhost` on the running/Swagger/Dashboard lines. (#731)
- Saving Infrastructure no longer persists a guessed engine when the running engine is unknown: the save payload omits `engine.type` unless the radio seeded from the running engine or the operator picked one.
- The dashboard now clears a message deleted for everyone while the thread is open (whatsapp-web.js): the WebSocket projection forwards `revokedId` and the cache lookup matches on either candidate id. Refs #755.
- A failed group creation now reports why: the adapter handles whatsapp-web.js's `Promise<CreateGroupResult | string>` union instead of reading `.gid` off the error string.
- An ack whose message id can't be read is dropped at the adapter boundary instead of sending `waMessageId = NULL` that matches no row.
- A send whose message can't be read back no longer crashes or claims an unprovable delivery: seven send sites route through one helper — no message reported as a failed send, an unreadable id reported as the empty no-id sentinel (normalized to NULL in `saveOutgoingMessage`). Refs #757.

## [0.8.18] - 2026-07-17

### Changed

- Send-response semantics clarified (docs only): `201` means the gateway accepted the message, not that the recipient received it; a message to a non-WhatsApp number still returns `201` but never delivers. `GET /sessions/{id}/contacts/check/{number}` is cross-referenced for pre-validation, and the async `status` lifecycle as the source of delivery state. Refs #738.

### Fixed

- Inbound media download, message ids, acks, and reply quoting restored (whatsapp-web.js `id._serialized` → `id.$1` rename in WhatsApp Web build 2.3000.x). The production Docker image backports upstream fix [#201832](https://github.com/wwebjs/whatsapp-web.js/pull/201832) at build time via `scripts/patch-wwebjs-201832.js`, which auto-disables once a future release ships the fix. Fixes #747.
- Source installs get the backport too, applied from `postinstall` (best-effort; a machine without `patch` or a Baileys-only setup gets a warning). The image build still treats the failure as fatal.
- Reactions stay attributable on renamed-id builds: the adapter reads the renamed field directly and falls back to the empty no-id sentinel.
- A reaction with no message id no longer updates an arbitrary message: the id is checked before the lookup query.
- Engine start timeouts return a diagnostic `504` instead of a bare `500`: the whatsapp-web.js auth-timeout and the outer init-hang deadline (`EngineInitTimeoutError`) both map to `504`, with the `WWEBJS_AUTH_TIMEOUT_MS` knob for slow first boots.
- S3 storage no longer falls back to local without an `endpoint`: `endpoint` and `forcePathStyle` apply only when configured, so standard AWS S3 uses virtual-hosted addressing (#735).
- `.env.example` no longer ships a default `S3_ENDPOINT` (#735 follow-up).
- WhatsApp Engine selection on the Infrastructure page no longer reverts to the running engine: the radio seeds once and freezes on first user interaction (#735).
- Message Tester supports uploading local media files: a file picker (mutually exclusive with the URL field) reads the file as base64, client-capped at 18 MiB (#735).

### Security

- Plugin archive extraction hardened against CVE-2026-39244 (adm-zip declared-size zip-bomb OOM): the `adm-zip` bump to `0.6.0` (#728) closes the declared-size allocation vector on the marketplace install path. The now-redundant `@types/adm-zip` devDependency is dropped.

## [0.8.17] - 2026-07-13

### Added

- Structural test fails the build when an `AuditAction` value is neither emitted nor registered as intentionally-unemitted; registry checked for stale/empty entries.
- Operator-tunable HTTP server timeouts via `REQUEST_TIMEOUT_MS` / `HEADERS_TIMEOUT_MS` / `KEEPALIVE_TIMEOUT_MS`, validated at boot.
- Committed `openapi.json` snapshot with a CI sync gate (`npm run openapi:check`).
- Pre-release boot smoke on amd64 + arm64 against `/api/health/live` before the GitHub Release.
- SBOM attestation on published images alongside SLSA provenance (`provenance: true`).
- HTTP RED metrics on `/api/metrics`: `http_requests_total{method,route,status}` and `http_request_duration_seconds` histogram.
- Request correlation ids (`X-Request-ID`) propagated via AsyncLocalStorage and stamped on logs, audit metadata, and the response.
- Engine capability matrix (`src/engine/engine-capability-matrix.ts`) with a drift gate on throw-availability changes.
- Delete-for-me on the Baileys engine (`deleteMessage(…, forEveryone=false)`).
- Status posts (`postTextStatus`/`postImageStatus`/`postVideoStatus`) on the whatsapp-web.js engine; `recipients` not honored there.
- Chat labels (`addLabelToChat`/`removeLabelFromChat`) on the Baileys engine (Business accounts only).
- Status delete (`deleteStatus`) on the whatsapp-web.js engine (own status only).
- Read contact stories (`getContactStatuses`/`getContactStatus`) on the whatsapp-web.js engine.
- Channel lookup/subscribe/unsubscribe (`getChannelById`/`subscribeToChannel`/`unsubscribeFromChannel`) on the Baileys engine.
- Bounded webhook fan-out via `WEBHOOK_DISPATCH_CONCURRENCY` (default 16).
- Optional Redis-backed rate-limit storage when `REDIS_ENABLED=true` (default off, fail-open).

### Fixed

- Baileys 1:1 sends to LID-migrated contacts no longer silently fail (ack 463); phone-dialect chat ids resolve to the contact's LID at the send boundary. Thanks @isaacmendes. [#717]
- whatsapp-web.js adapter now logs an advisory on a stale browser profile after a binary-changing upgrade (`Execution context was destroyed`). [#708]
- OpenAPI export script runs hermetically again under the tightened SQLite `DATABASE_NAME` validation.

## [0.8.16] - 2026-07-12

### Added

- Integration SDK v1 `response` contract for inbound routes: host-side `preflight` (`session-alive`) and declarative `ack`; a dead session on a concrete-scoped route now fails fast with 503. Deprecates `mode: 'sync-reply'`.
- `standard-webhooks` ingress signature scheme (`signature.scheme: "standard-webhooks"`) to verify Svix/Standard Webhooks payloads host-side.

## [0.8.15] - 2026-07-11

- WhatsApp Web sessions no longer wedge in `INITIALIZING` forever; `initializeEngine()` races init against a deadline and force-kills a wedged browser, marking the session `DISCONNECTED`. Thanks @INAPA-desarrolloTIC. [#667]
- Dashboard primary buttons were invisible until hover in light mode; removed the leftover Vite template CSS. Refs #684.
- Fixed a PostgreSQL upgrade crash-loop for schemas formerly bootstrapped with `DATABASE_SYNCHRONIZE=true` via a `NormalizeSynchronizeUuidColumns` guard migration. Fixes #690.
- WhatsApp Web auto-version resolver now prefers a settled build (newest non-beta published ≥12h ago). Fixes the "stuck at Starting, no QR" report from #684 (Bug 2).
- Baileys engine: messages no longer stick on "Waiting for this message" on iOS recipients; `getMessage` is now backed by the message store.
- Baileys message-store lookups no longer fail their FK check; the engine config carries `sessionId` (name) and `dbSessionId` (UUID) separately.
- Wrapped the Baileys signal key store in `makeCacheableSignalKeyStore` to close a write-then-read race.
- Upgraded `@whiskeysockets/baileys` `6.7.23` → `7.0.0-rc13` for the upstream concurrency rewrite.
- Fixed a first-message-after-reconnect drop on Baileys; `'append'` upserts are now gated on message timestamp vs connection open time.
- Dashboard Korean (ko) locale polish (follow-up to #679).
- Reliability and correctness hardening batch: bounded inbound-media waiter queue; `start()` cancels a pending reconnect timer before recreating the engine; dashboard chat thread refetches after a WebSocket reconnect; API-key updates disconnect the key's now-out-of-scope WebSocket sockets; SQLite→PostgreSQL export/import covers every data-owned table; `docker-compose.yml` blank-forwards Puppeteer engine config; PHP SDK docblocks match the real envelopes and SDK CI covers backend controllers/services.

## [0.8.14] - 2026-07-10

### Added

- Plugin search providers: a plugin registers via `ctx.registerSearchProvider(handler)` and the host routes `GET /api/search` over a `search`/`search-result` protocol, selected by `SEARCH_PROVIDER` (`auto`/`builtin-fts`/`none`).
- `GET /api/search` clamps `limit`/`offset` host-side and re-scopes plugin results to the caller's session scope. [#680]
- `ingress_events` and `integration_delivery_failures` are pruned past `INGRESS_RETENTION_DAYS` (default 90). [#680]
- MCP auth failures are audited and the Bull Board login endpoint is pre-auth IP-throttled. [#680]
- Ingress guardrails: startup warning for unauthenticated (`scheme:'none'`) routes; the `{id}` HMAC `contentTemplate` placeholder is now implemented. [#680]
- CI type-checks spec files (`tsc --noEmit -p tsconfig.json`) and the release gate now runs the full CI suite. [#680]
- Korean (한국어) dashboard locale. Thanks @moduvoice. [#679]

### Fixed

- Sending media to a channel (`@newsletter`) on the whatsapp-web.js engine fails fast with `501` (typed `ChannelMediaNotSupportedError`) instead of a raw `500`. [#673]
- `base64` media now takes precedence over `url` when both are provided on a media send. [#670]
- Fresh Docker Compose dev installs no longer boot-loop with `SQLITE_CANTOPEN`; the dev compose forwards a blank `DATABASE_NAME` and validation rejects a bare SQLite name. [#677] [#680]
- `DATABASE_TYPE=postgres` with `DATABASE_SYNCHRONIZE=true` is rejected at boot. [#680]
- Resolved internal IPs are no longer leaked in SSRF-block error messages. [#680]
- `STORE_EPHEMERAL_MESSAGES=false` is now honored on Baileys history backfill. [#680]
- Plugin archive extraction is byte-bounded and returns a 400 on a corrupt/oversized archive. [#680]
- WebSocket auth lifecycle: IP-restricted keys can connect from an allowed IP; a revoked/disabled key's sockets are evicted. [#680]
- Misc hardening: migration CLI honors `MAIN_DATABASE_NAME`; `secret-file` chmod failures logged; IPv4-mapped-loopback SSRF gap closed; storage traversal made async + bounded; dashboard and all four SDKs warn on a non-localhost `http://` `baseUrl`. [#680]

## [0.8.13] - 2026-07-09

### Added

- Dashboard search panel: global search bar on the Chats page with highlighted snippets, cross-session navigation, scope toggle, and pagination; XSS-safe snippet rendering, localized across all 10 locales.
- SDK search resources: the JavaScript, Python, PHP, and Java SDKs expose a `search` resource mirroring `GET /api/search`.

## [0.8.12] - 2026-07-08

### Fixed

- Debian Chromium SIGTRAP crash in Kubernetes: amd64 now downloads Chrome for Testing during build; arm64 keeps Debian's `chromium`, both via one `PUPPETEER_EXECUTABLE_PATH` symlink. Thanks @muhfalihr.

### Added

- Global message search across sessions via `GET /api/search` with a built-in DB full-text provider (PostgreSQL `tsvector`/`GIN`, SQLite `FTS5`); `SEARCH_ENABLED=false` disables it.
- `message:persisted` plugin hook fired on durable persist (outbound send and inbound receive).
- Redis authentication via `REDIS_USERNAME`. Thanks @muhfalihr.
- OpenAPI/Swagger snapshot export with auth-accurate docs: `@Public()` routes marked no-key, `webhook` events advertise the `*` wildcard, request/response schemas filled in; hermetic export environment.

## [0.8.11] - 2026-07-08

### Added

- Prometheus counter `openwa_webhook_delivery_failures_total` on `/api/metrics`, incremented once per delivery that exhausts its retries.

### Changed

- Runtime feature flags centralized under `features.*` on `ConfigService`. ⚠️ A non-canonical boolean (e.g. `SIMULATE_TYPING=1`) now fails boot naming the key.
- Added Jest `coverageThreshold` floors for `src/modules/session`, `src/modules/webhook`, and `src/core/hooks`.

### Fixed

- Inbound ingress deliveries now retry with bounded exponential backoff (`INGRESS_MAX_ATTEMPTS`, `INGRESS_RETRY_DELAY_MS`); the dead-letter write fires once after retries. ⚠️ Ordering is best-effort.
- `/infra/status` actively probes the databases (`SELECT 1`) instead of trusting `isInitialized`.
- The settings panel reports real docs/base-URL config (`ENABLE_SWAGGER`, `BASE_URL`, actual `autoReconnect` default).
- A reaction no longer clobbers a message's delivery status; it writes only `metadata` via a scoped `UPDATE`.
- `PUT /infra/config` returns the real 4xx for a rejected configuration instead of 200 `{ saved: false }`.
- Deleting a session no longer orphans its webhooks, templates, or stored Baileys messages on SQLite; `delete()` removes CASCADE-FK child rows explicitly.
- The `message:sending` gate and `message:failed` notification now cover every outbound path (media, extended, bulk). ⚠️ A `message:sending` plugin now sees sends it previously never received; the payload carries a `type` discriminator.
- Sibling webhooks on the same event now get distinct idempotency keys (salted with the destination webhook id).
- A session with auto-reconnect off now records "Auto-reconnect is disabled" instead of "reconnection failed after 0 attempts".
- A failed inline ingress delivery now persists a redrivable dead-letter record.
- Plugin instance session bindings are re-derived on startup, so a binding lost while the plugin was unloaded self-heals.
- Deleting a session now purges its on-disk engine auth directory (best-effort, traversal-guarded). Thanks @m7fz7.

## [0.8.10] - 2026-07-07

### Added

- PostgreSQL schema selection via `POSTGRES_SCHEMA` (default `public`), exposed on the Infrastructure page and validated at boot.

### Changed

- OpenAPI/Swagger tag hygiene: every controller tag declared, the three Integration Fabric controllers gained `@ApiTags`, uniform casing.
- Graceful shutdown now drains on `SIGTERM`/`SIGINT`. ⚠️ A `docker stop`/redeploy now takes up to `SHUTDOWN_DELAY_MS` (default 3s prod, 0 dev) plus teardown and exits `0`; set `stop_grace_period`/`terminationGracePeriodSeconds` accordingly.
- Bundled Compose pins `docker-socket-proxy` and `minio` to explicit tags, adds a Dependabot `docker` ecosystem, declares a Node `>=22` floor + `.nvmrc`, and disables Scarf telemetry.

### Fixed

- Integration Fabric now works on PostgreSQL; a migration adds `DEFAULT gen_random_uuid()` to `conversation_mappings` and `integration_delivery_failures`, plus a CI job asserting every generated-uuid PK has a DB default.
- Indexed `webhooks.sessionId` to avoid a per-event full table scan.
- Boot now rejects a non-canonical boolean `QUEUE_ENABLED`/`MCP_ENABLED`/`SERVE_DASHBOARD`. ⚠️ A deployment booting with such a value must correct it.
- A fatal uncaught exception is now written to the structured log before exit.
- `POST /infra/import-data` no longer swallows a database error while clearing tables; a real fault rolls the import back with a 500.
- A session no longer schedules a reconnect while the process is shutting down.
- Documentation & config accuracy: `.env.example` documents `PORT` vs `API_PORT` and the `QUEUE_ENABLED`/`CACHE_ENABLED` toggles; refreshed `SECURITY.md` and Java SDK snippets; removed unused `uuid`/`@types/uuid`.
- Bundled Compose no longer kills Chromium mid-spawn under multi-session whatsapp-web.js load; `pids_limit` default raised 512 → 2048, exposed as `OPENWA_PIDS_LIMIT` (#636).

## [0.8.9] - 2026-07-06

### Changed

- Dashboard `<select>` elements replaced with a reusable `CustomSelect` (theming, keyboard nav, responsive). Thanks @haseeblodhi1899.
- "Install a plugin" modal is wider on desktop (480px → 680px), full-width bottom sheet on small screens.
- `webhook_delivery_failures` pruned to `WEBHOOK_FAILURE_RETENTION_DAYS` (default 90) at startup and daily.

### Fixed

- A malformed session id returns `400` instead of `500` on PostgreSQL.
- Baileys API sends now emit `message.sent` (parity with whatsapp-web.js) for text and every media/location/contact/poll/reply/forward send.
- Config & reliability hardening: DB timeout env vars validated at boot; an unparseable `BODY_SIZE_LIMIT` falls back to 25 MB; channel-messages endpoint no longer forwards `NaN`; fire-and-forget session-row writes handle transient DB faults; corrected engine-adapter component names.
- A terminally-failed or un-reinitializable session no longer strands its browser or wedges at "already started"; the dead engine is evicted and force-killed.
- The dark theme now covers every dashboard surface; a new `--info` token themes blue badges and the root `<html>` background follows the dark theme.

## [0.8.8] - 2026-07-05

### Added

- Native WhatsApp polls via `POST /api/sessions/:sessionId/messages/send-poll` (2–12 options, optional `allowMultipleAnswers`), first-class `poll` type on both engines. Thanks @alejo117.

### Changed

- Corrected the Italian login-footer wording. Thanks @albanobattistella.

### Fixed

- `GET /…/channels/:channelId/messages` no longer always returns `[]` on whatsapp-web.js; messages read from the subscribed `Channel`, unknown channel returns `404`. Thanks @Header9968. (#625)
- A session whose `engine.initialize()` fails no longer orphans its browser; the crash-recovery path uses `forceDestroy()`.
- Authenticated HTTP/HTTPS proxies now work on whatsapp-web.js via `proxyAuthentication`; a credentialed SOCKS proxy logs a clear warning. Thanks @gudge25. (#628)

## [0.8.7] - 2026-07-03

### Added

- Plugins can canonicalize a chat id via `ctx.engine.canonicalChatId(sessionId, chatId)`, gated by `engine:read`. (#615)

## [0.8.6] - 2026-07-03

### Fixed

- The `engine.getChatHistory` plugin capability (0.8.5) now reaches sandboxed plugins via the worker bridge; whatsapp-web.js history now carries location coordinates and quoted-message references. (#609)

## [0.8.5] - 2026-07-03

### Added

- Plugins can read recent chat history via `ctx.engine.getChatHistory(sessionId, chatId, limit?, includeMedia?)`, gated by `engine:read` and session scope (limit clamped to 100). (#609)

## [0.8.4] - 2026-07-03

### Added

- `CSP_UPGRADE_INSECURE_REQUESTS` env var to control the CSP `upgrade-insecure-requests` directive. (#611)

## [0.8.3] - 2026-07-03

### Added

- Plugins can send WhatsApp voice notes through `ctx.conversations.send` via a new `voice` envelope type. (#607)

## [0.8.2] - 2026-07-03

### Added

- Plugins can send media (`image`/`video`/`audio`/`file` envelopes carrying `mediaUrl`) through `ctx.conversations.send`; a `replyTo` on a media envelope is rejected.
- Official Java SDK (`com.rmyndharis:openwa`): a synchronous Java 17 client covering all 12 REST resources plus API-key validation, published to Maven Central as `com.rmyndharis:openwa:0.1.1`. (#602)

## [0.8.1] - 2026-07-02

### Changed

- ⚠️ The WebSocket handshake no longer accepts the API key via `?apiKey=`; use `auth.apiKey` or the `X-API-Key` header. (#601)
- ⚠️ The MCP server now defaults to read-only; set `MCP_READONLY=false` to expose write tools. (#601)

### Security

- SSRF rejection messages no longer disclose the resolved internal IP address. (#595)
- Imported session names are validated against path traversal at the engine sink; save-config/export responses return relative paths. (#598)
- Plugin capability calls are confined to the sessions a plugin is activated for; `net.fetch` is bounded by a global concurrency limit. (#594)
- Inbound-webhook signature verification and config-secret handling hardened (no `$`-substitution in signed content, constant-time challenge compare, fail-closed nested-secret redaction). (#592, #593)
- Rejected WebSocket authentication attempts are now audited. (#601)

### Fixed

- Inbound-webhook idempotency and delivery durability: dedup key includes plugin id; a header-less delivery derives a deterministic id; a redrive keeps a DLQ row redrivable; the conversation-mapping upsert is race-safe. (#591)
- Baileys ephemeral inbound: location coordinates no longer dropped; ephemeral/view-once-wrapped history maps to its real type and body. (#596)
- A failed engine start no longer wedges a session; a name-race create returns 409; bulk send caps concurrent batches (`BULK_MAX_CONCURRENT_BATCHES`). (#600)
- PostgreSQL boot on managed instances: the UUID-defaults migration touches `pgcrypto` only on PostgreSQL ≤ 12. (#599)
- The migration CLI works again (the data-source module exported two `DataSource` instances). (#590)

## [0.8.0] - 2026-07-02

### Added

- Integration Fabric: ADMIN operators provision per-plugin instances (each with an HMAC-verified inbound webhook, operator secret, and per-session config) through a provisioning API and a new dashboard Instances tab; plugins gain `ctx.registerWebhook`, `ctx.mappings`, a handover gate, and `net.allowConfigHosts`. (#568, #570, #571, #575, #585, #587, #588, #589)

### Fixed

- Reply/forward to a LID-migrated contact no longer fails with HTTP 500 on whatsapp-web.js; they resolve the recipient like a normal send. (#583)
- The typing/presence endpoint no longer returns 500 on Baileys when a presence update fails; it's caught and logged at WARN. (#583)
- Chat history for a LID-migrated contact is no longer split across two entries on whatsapp-web.js; the engine records the `phone ↔ lid` mapping. (#583)
- The dashboard chat list no longer refetches on every message sent to a LID-migrated contact. (#583)

## [0.7.20] - 2026-07-02

### Fixed

- Sends to a LID-migrated contact no longer intermittently fail with 500 on whatsapp-web.js; the engine caches each contact's confirmed resolution and re-resolves once on a stale mapping. (#580) Thanks @lexcorp.
- The typing indicator now logs at WARN (not ERROR) when sending to a LID-migrated contact, and resolves the target like the send. (#582) Thanks @lexcorp.

## [0.7.19] - 2026-07-02

### Added

- Business messages WhatsApp masks on linked devices are now surfaced as a `masked` type instead of an empty bubble, with a dashboard notice. (#574) Thanks @crossgg.

### Fixed

- Sending to a contact WhatsApp has migrated to LID addressing no longer fails with 500 on whatsapp-web.js; the engine resolves an individual recipient to its current WhatsApp id before sending. (#573) Thanks @lexcorp.

## [0.7.18] - 2026-07-02

### Added

- Stats endpoints (`GET /stats/messages`, `GET /sessions/:id/stats`) include a `chatName` field on each top-chat entry. (#558) Thanks @buluma.

### Fixed

- Incoming WhatsApp Business interactive messages no longer arrive with an empty body on Baileys; text from `interactiveMessage`/`buttonsMessage`/`templateMessage`/`interactiveResponseMessage` is extracted and classified as `text`. (#562)
- Delete-for-everyone now reliably flags the message revoked; `message.revoked` carries an optional `revokedId` (the original message id) on both engines. (#567) Thanks @JibayMcs.

## [0.7.17] - 2026-07-01

### Added

- Send true WhatsApp voice notes (PTT): `send-audio`, bulk send, and the `MessageSendAudio` tool accept an optional `ptt`; the server defaults the mimetype to `audio/ogg; codecs=opus` and stores `type: "voice"`. (OpenWA-n8n #13)

### Fixed

- Operating on a WhatsApp Channel (`…@newsletter`) on whatsapp-web.js no longer logs internal errors; typing/presence, mark-unread, and delete-chat cleanly no-op and chat-labels returns an empty list. (#554) Thanks @DanielOberlechner.
- Add/remove chat labels now works on whatsapp-web.js; a non-Business account or a label-less chat returns 422 instead of a 500. (#556)

## [0.7.16] - 2026-06-30

### Added

- Link a WhatsApp session by pairing code from the dashboard: a "Link with Phone Number" tab requests an 8-character code via `POST /sessions/:id/pairing-code`, localized across all 10 locales and accessible. (#551) Thanks @akash247777.

### Fixed

- Pairing code renders in the correct order in RTL locales (isolated to LTR); the pairing modal no longer disappears mid-link on whatsapp-web.js, and a rapid double-Enter can't fire overlapping requests. (#552)

## [0.7.15] - 2026-06-30

### Added

- Inbound @mentions surfaced on Baileys as `mentionedIds` (normalized to `@c.us`), reaching parity with whatsapp-web.js. (#542)

### Changed

- The message-templates page and the kill-stuck-session dialog are now fully localized. (#550)
- The i18n parity check hard-fails on mismatched `{{placeholder}}` tokens and warns on English-identical values. (#547)
- Sandboxed plugins have a ceiling of 32 concurrent host capability calls. (#544)
- Plugin lifecycle operations (enable/disable/update/uninstall/install) on the same plugin are serialized. (#544)

### Fixed

- The Infrastructure queue panel shows real BullMQ webhook-queue depth, drops the phantom Message Queue card and dead Clear-Failed button, and copies the Bull Board URL with a hint. (#549)
- A sent message whose persistence hiccups is no longer reported as failed; a transient DB fault on saving `SENT` is logged and returns success. (#549)
- Incoming call messages show real detail (`video`/`missed`) on the live whatsapp-web.js path. (#548)
- Location messages show a "📍 Location" preview instead of a base64 thumbnail. (#548)
- Logs pagination can reach every page (sliding clamped window). (#548)
- Message Tester clears the group selection when the session changes. (#548)
- The media lightbox caption shows a formatted time. (#548)
- The "Create API key" button is disabled while the request is in flight. (#548)
- QR polling no longer churns its own interval (reads sessions via a ref). (#548)
- Editing a webhook clears its message-filters when no message events remain selected. (#548)
- A session-status toast fires once per real transition. (#548)
- Dashboard chat media labels are localized (`chats.media.*`). (#547)
- Spanish template-test hint interpolates correctly again (`{{name}}` token restored). (#547)
- Arabic and Hebrew filter-count badges use the correct CLDR plural forms. (#547)
- The audit-log listing rejects a negative offset. (#545)
- API-key create/delete/revoke are now recorded in the audit log. (#546)
- A session status change is no longer broadcast twice over WebSocket. (#546)
- A slow webhook receiver no longer delays delivery to the others (concurrent dispatch on the direct path). (#546)
- A plugin's stored secret array is no longer wiped when its length changes. (#544)
- A crash midway through a plugin update no longer leaves a backup that loads as a duplicate (dot-prefixed backup dir, skipped by the loader). (#544)
- Disappearing (ephemeral) inbound messages no longer lose their content on Baileys (inner content is read). (#542)
- Captioned documents surface their caption on Baileys. (#542)
- Inbound media downloads on whatsapp-web.js stay within `INBOUND_MEDIA_CONCURRENCY` (slot held until the download settles). (#542)
- A stale QR code can no longer be emitted while a whatsapp-web.js session is shutting down. (#542)
- Bulk send persists the correct filename for every media type. (#542)
- Boot migrations are no longer aborted by the runtime `statement_timeout` on PostgreSQL (lifted per-transaction via `SET LOCAL`). (#543)
- The templates migration revert is idempotent on a synchronize-bootstrapped database (`IF EXISTS`). (#543)

### Security

- The MCP endpoint has a pre-authentication per-IP rate limit (`MCP_IP_RATE_LIMIT_MAX`/`_WINDOW_MS`). (#549)
- Contact-card names escape vCard structural characters (backslash, semicolon, comma). (#545)
- Request inputs are bounded against oversized payloads (bulk text/caption, mentions, group/status/contact/reply/reaction fields, storage import DTO). (#545)

## [0.7.14] - 2026-06-30

### Added

- Outbound @mentions on text and media sends via an optional `mentions` array of neutral `@c.us` WIDs. (#530) Thanks @adampalli.
- Call and location messages render in the dashboard chat view; a new engine-neutral `call` type carries `{ video, missed }`, localized across all 10 locales. Based on work by @softronicve (#494).

## [0.7.13] - 2026-06-29

### Fixed

- Bulk batch ids are now unique per `(session, batchId)`, not globally; cross-session reuse no longer 500s. (#531)
- A message arriving while a session is being deleted is no longer persisted as an orphan (post-processing liveness re-check). (#531)
- Per-session stats return a consistent `YYYY-MM-DD HH:MM:SS` `lastActive` on SQLite and PostgreSQL. (#533)
- The uuid id default now works on PostgreSQL ≤ 12 (migration enables `pgcrypto` first). (#533)
- `GET /audit` clamps its page size to a maximum of 200. (#536)
- The `baileys_stored_messages` and `webhook_delivery_failures` migration reverts drop indexes with `IF EXISTS`. (#536)
- Bulk send always releases its in-flight marker on every exit path. (#536)

### Security

- Hook re-entrancy is now blocked for sandboxed plugins; worker-initiated capability calls run inside the in-flight hook context. (#532)
- Docker container teardown on `POST /infra/restart` is restricted to the managed allowlist (`postgres`/`redis`/`minio`) with exact `openwa-<service>` matching. (#534)
- Failed API-key authentication attempts are recorded in the audit log (`api_key_auth_failed`). (#535)
- The SSRF guard blocks the deprecated IPv6 site-local range (`fec0::/10`). (#536)
- Session-scoped MCP tools require a session id before authorization. (#536)
- Contact-card vCards are sanitized on both engines via one shared helper (CR/LF stripped, digits-only `waid`). (#537)

## [0.7.12] - 2026-06-29

### Added

- Brazilian Portuguese (pt-BR) dashboard locale. Thanks @A831ARD0.

### Fixed

- The engine fallback now fails with a clear error instead of silently starting whatsapp-web.js when the configured engine is unavailable. (#527)

### Security

- Application logs redact secret-named metadata fields (`password`, `secret`, `token`, `api-key`, `authorization`, `credential`, `pepper`, `private-key`). (#527)

### Performance

- Failed media sends and completed bulk batches no longer retain their base64 payload (mimetype/filename kept). (#524)
- The dashboard chat view no longer caches full media base64; older history shows a `📎 Media` placeholder. (#525)

## [0.7.11] - 2026-06-29

### Added

- Disappearing-messages support on the Baileys engine: outbound messages honor and set a chat's timer (learned from inbound, resolved across phone and `@lid` ids). Thanks @ulises2k. (#473, #513)
- `STORE_EPHEMERAL_MESSAGES` env var (default `true`); set `false` to skip persisting/dispatching incoming disappearing messages. `ephemeralDuration` surfaced on `IncomingMessage`. Thanks @spidgrou. (#506)
- Durable dead-letter record for permanently-failed webhook deliveries in a new `webhook_delivery_failures` table, reviewable via `GET /webhooks/delivery-failures`. (#520)

### Fixed

- Deleting a session now removes its message history and bulk batches (cascade added). (#504)
- Deleting a session while it is reconnecting no longer leaks its engine (post-init existence re-check). (#521)
- Inbound media downloads are bounded by `MEDIA_DOWNLOAD_TIMEOUT_MS` (default 30s), delivering the message with media omitted. (#510)
- Webhook delivery identifiers stay consistent with the signed body; each webhook gets an isolated data copy. (#512)
- `POST /auth/validate` no longer double-counts key usage and validates IP-restricted keys correctly. (#507)
- ⚠️ `GET /settings` now requires an ADMIN key. (#514)
- Bulk-message `batchId` uniqueness is scoped per session. (#515)
- ⚠️ Boot-time validation now rejects `0` for the rate-limit limits and the webhook timeout. (#516)
- SSRF protection blocks the RFC6052 IPv4-translatable IPv6 form (`::ffff:0:a.b.c.d`). (#518)
- Per-key IP allowlist uses the shared hardened IP matcher and rejects a malformed client address. (#519)
- Dashboard: the Infrastructure page is not rendered for non-admin roles; image-attachment preview object URLs are released. (#508)
- A deleted session's stored failure reason is now cleared (small in-memory leak). (#505)
- The webhook worker connects to the configured Redis (config loaded before modules are evaluated). (#523)

### Performance

- Configurable webhook worker concurrency (`WEBHOOK_WORKER_CONCURRENCY`, default 10). (#511)
- Dropped a redundant single-column `messages(sessionId)` index. (#509)

## [0.7.10] - 2026-06-28

### Added

- WhatsApp Status posting on the Baileys engine: the three status `send-*` endpoints accept a required `recipients[]` (1–256 JIDs) with optional image/video mimetype; whatsapp-web.js returns `501` (upstream-blocked). Thanks @CharlesLightjarvis. (#455)
- Visible placeholder for skipped inbound media: an `omitted` marker with a `📎 Media` dashboard placeholder on both engines. Thanks @spidgrou. (#501)

### Fixed

- Status image/video no longer hardcode `image/jpeg`/`video/mp4`; the DTO accepts an optional `mimetype`. (#455)
- Clean install on Node 22+ / npm 11: `@nestjs/websockets` declared as a direct dependency; `postinstall` no longer triggers `DEP0190`. Thanks @abdullah4tech. (#500)

### Changed

- Italian (`it`) `messageTester` page-title wording. Thanks @albanobattistella. (#497)

## [0.7.9] - 2026-06-28

### Added

- Bounded list pagination on `GET /sessions` and `GET /webhooks` (`limit` 1–1000, `offset`). (#496)
- Concurrent-session cap via `MAX_CONCURRENT_SESSIONS` (default 0 = unlimited). (#496)
- Configurable Redis connect timeout via `REDIS_CONNECT_TIMEOUT_MS` (default 5000). (#496)

### Fixed

- Webhook delivery during a Redis outage fails fast to direct signed delivery instead of buffering indefinitely. (#496)
- `GET /sessions/stats` aggregates status counts in the database for accuracy at scale. (#496)
- Plugin storage keys are validated and encoded to filesystem-safe filenames, with backward-compatible reads/deletes. (#496)

### Changed

- Refreshed project documentation, roadmap, and testing strategy. (#496)

## [0.7.8] - 2026-06-28

### Added

- Optional inbound-media skip via `MEDIA_DOWNLOAD_ENABLED` (default `true`) on both engines. Thanks @spidgrou. (#492)

### Fixed

- External-S3 setups no longer silently fall back to local disk: compose forwards the legacy `S3_ACCESS_KEY`/`S3_SECRET_KEY` and blank-clears them so they can't shadow dashboard config. (#488 follow-up)
- The production default-secret guard now requires both the `*_BUILTIN` flag and an internal host, so an external Postgres/MinIO with a default password is still rejected. (#488 follow-up)
- The Infrastructure page shows an error + retry (not a defaults-seeded form) when `/infra/status` can't load. (#488 follow-up)
- `/infra/status` no longer blocks on the WhatsApp Web version registry fetch, which is now rate-limited after a failure. (#488 follow-up)
- A replayed `message.sent` WebSocket echo no longer downgrades a message already shown delivered/read. (#484 follow-up)

### Changed

- Refreshed the Italian (`it`) dashboard locale. Thanks @albanobattistella. (#491)

## [0.7.7] - 2026-06-28

### Added

- Dashboard chat thread UX: clickable URLs, WhatsApp text formatting, an image lightbox, and per-chat scroll position. Thanks @softronicve. (#484)
- The Infrastructure page shows the actual WhatsApp Web build in use and how it was chosen, via `/infra/status`. (#488)
- Infrastructure data backup & restore: export/import all Data-DB tables to JSON, wired into the database-switch flow with warnings. (#488)
- The Infrastructure page flags any database/redis/storage setting pinned by an environment variable. (#488)
- The storage card warns when S3 is selected but unreachable (`s3Available`, re-probed); an oversized backup import reports an actionable message. (#488)
- Data-loss & availability hardening for the infra flows: refuse an empty/garbage import; built-in Postgres/MinIO no longer crash-loops a production boot; a transient WA-version fetch failure is no longer cached. (#488)
- Human-readable console logs: `LoggerService` renders a colorized NestJS-style line, defaulting to JSON in production and pretty elsewhere (`LOG_FORMAT`, `NO_COLOR`/`FORCE_COLOR` honored). (#469)

### Fixed

- whatsapp-web.js sessions that scanned the QR then looped `qr → authenticating → disconnected` with no `WWEBJS_WEB_VERSION` pinned: the engine now auto-resolves and pins the current known-good WA Web build (`WWEBJS_WEB_VERSION=off` keeps native auto-select). (#488)
- `/stats/messages` no longer 500s on PostgreSQL (ordered by the aggregate, not a case-folded alias); the chart section shows a clear notice on a real error. (#488)
- The Infrastructure page shows what is actually running for database/Redis/storage/engine (from live `/infra/status`), and reports `redis.enabled`. (#488)
- The built-in Postgres/Redis/MinIO toggles reflect whether the bundled container is actually running. (#488)
- Switching away from a built-in backend tears down the bundled container reliably even after a page reload, preserving named volumes. (#488)
- The "by type" message chart keys a stable distinct color by type name. (#486)
- Removed the oversized decorative watermark icons bleeding through stat cards. (#488)
- Dashboard database/Redis/storage switches now take effect after a restart; compose forwards these settings blank (`${VAR:-}`). (#488)

### Changed

- ⚠️ Compose forwards S3 credentials under canonical `S3_ACCESS_KEY_ID`/`S3_SECRET_ACCESS_KEY` (adds `S3_REGION`); legacy names still accepted as a fallback. (#488)
- ⚠️ Database/Redis/storage selection is sourced from `data/.env.generated` when not pinned by an env var; set the value explicitly to pin it. (#488)

## [0.7.6] - 2026-06-26

### Changed

- CI runs the dashboard unit tests and re-runs the client-SDK suites when a server DTO or the engine interface changes. (#478)
- The Postgres runtime pool applies `statement_timeout`/`idleTimeoutMillis`/`connectionTimeoutMillis`; the migration connection keeps idle/connection timeouts but never `statement_timeout`. Env-tunable, `0` disables. (#480)

### Fixed

- A plugin whose enable fails after subscribing hooks no longer leaves stale hook registrations behind. (#477)
- The WebSocket `message.ack` event now carries the same `{ id, messageId, status, ack }` shape as the webhook. (#477)
- Reconnect timers are no longer stacked on back-to-back disconnects, and a terminal failure cancels any pending reconnect. (#477)
- The dashboard recovers from a stale lazy-loaded chunk with a single guarded reload; CSP `img-src` now allows `blob:`. (#477)
- The Baileys number-check returns a neutral `<phone>@c.us` id. (#477)
- Data export/import now includes the `lid_mappings` cache. (#477)
- The JavaScript SDK applies JSON `Content-Type`/`X-API-Key` after caller headers; an unfollowed redirect (status `0`) raises a clear error. (#478)
- The infrastructure status endpoint reports the active S3 bucket in S3 mode. (#478)
- The migration CLI honors `data/.env.generated`, so `migration:run:prod` targets the configured database. (#479)
- The first-run generated config writes `STORAGE_LOCAL_PATH` instead of the dead `STORAGE_PATH`. (#479)
- The Sessions page keeps the shared dashboard cache in sync. (#479)

### Security

- The startup banner prints the full admin API key only when first created; masked on subsequent boots. (#478)
- The production secret guard rejects a placeholder `REDIS_PASSWORD` (empty/unset still allowed). (#478)
- The published PHP SDK package no longer ships its test suite, PHPUnit config, or `composer.lock`. (#478)
- The weak-secret guard also rejects `123456`, `qwerty`, `root`, `test`, `demo` (exact match). (#480)
- A startup warning when `API_KEY_PEPPER` is unset in production (advisory, opt-in). (#480)

## [0.7.5] - 2026-06-26

### Fixed

- The stats/analytics endpoint no longer crashes on PostgreSQL; the time-series alias `timestamp` (a reserved keyword) is renamed `bucket`, response field unchanged. (#474)

### Documentation

- Added a Traefik / Coolify reverse-proxy guide to the troubleshooting FAQ. (#467)

## [0.7.4] - 2026-06-25

### Fixed

- WebSocket events are delivered exactly once to a client subscribed to overlapping rooms. (#468)
- `session.authenticated` and `session.disconnected` are now emitted over the WebSocket, matching the webhook payloads. (#468)
- `GET /api/infra/status` reports the actual media storage path (`storage.localPath`, default `./data/media`). (#472)
- The JavaScript SDK `timestamp` fields are documented as Unix seconds; the PHP SDK `Client::request()` is correctly typed. (#472)

### Changed

- The WebSocket `group.join`/`group.leave`/`group.update` events are no longer accepted as socket subscriptions (they have no engine source); they remain reserved on the webhook side. (#468)

### Documentation

- Reconciled the `docs/` set against the v0.7.3 implementation. (#471)

## [0.7.3] - 2026-06-25

### Added

- MCP server (opt-in, `MCP_ENABLED=true`): a curated ~39-tool agent surface over the Model Context Protocol at `POST /mcp`, reusing REST services, auth, roles, and per-session scoping; `MCP_READONLY=true` mounts read tools only. (relates to #256; thanks @tobiasstrebitzer)
- Client SDKs: official hand-written libraries for JavaScript/TypeScript (`@rmyndharis/openwa`), Python (`rmyndharis-openwa`), and PHP (`rmyndharis/openwa`), each with the same fluent resource surface, a typed error hierarchy, and server-mirroring types; published at `0.1.0`. (#463)

### Changed

- CI runs the JavaScript, Python, and PHP SDK test suites (path-filtered to `sdk/**`), and the Packagist mirror is gated on the PHP tests passing.

### Fixed

- Reconnection no longer stalls when a wedged browser fails to shut down (engine teardown is time-bounded to 10s on whatsapp-web.js).
- Message timestamps are consistently returned as a number on both SQLite and PostgreSQL.
- A blank `DATABASE_PASSWORD` forwarded by compose is treated as unset, so a dashboard-saved external-PostgreSQL password applies.
- The Python and PHP SDKs treat an unfollowed redirect (any `3xx`) as an error response, matching the JavaScript SDK.
- Duplicate inbound webhook deliveries: `message.received` is de-duplicated server-side, enforced by a `UNIQUE(sessionId, waMessageId)` constraint; delivery stays at-least-once. (#464)

## [0.7.2] - 2026-06-24

### Added

- Sessions (Baileys): pre-connection chat history is now persisted (de-duplicated, real-timestamped, persist-only), with sender push-names and last-message previews seeded from the history (`BAILEYS_SYNC_FULL_HISTORY=true` for full).
- Sessions (Baileys): chat display names are backfilled on connect via `groupFetchAllParticipating` and a best-effort app-state resync.
- Webhooks: opt-in `WEBHOOK_CONTACT_DETAILS` enriches the `message.received` sender `contact` with already-cached WhatsApp fields (off by default, no extra API calls).

### Fixed

- Sessions (Baileys): a logged-out session's invalid on-disk auth state is cleared, so re-linking shows a fresh QR. (#453 — thanks @ulises2k)
- Webhooks: registering a webhook to a host whose DNS lookup rejects now returns `400 Could not resolve host` instead of a generic 500.
- Infrastructure: the config form no longer shows Server/Webhook/Rate-Limit sections that were never persisted.
- Infrastructure: data export/import now round-trips templates, stored Baileys messages, and webhook filters intact.
- Engine selection: the bundled compose files forward `ENGINE_TYPE` again and a blank value is treated as unset. Upgrade note: confirm the active engine after upgrading. (#453 — thanks @ulises2k)

### Security

- Infrastructure: dashboard-saved config values containing a line break are rejected (env-var injection into `data/.env.generated`).

## [0.7.1] - 2026-06-24

### Added

- Dashboard: a Message Analytics section (24h/7d/30d selector; messages-over-time, by-type, top-chats charts), code-split.
- Infrastructure: an Engine Configuration tile to pick and configure the active engine, applied on restart.

### Changed

- Dashboard: the Messages Today card is populated from real data, API Calls replaced with a Total Messages metric, and the sidebar version is read live from the backend.
- Plugins: the engine adapters are no longer plugin cards (configured under Infrastructure → Engine); the Plugins page is extensions-only.
- Plugins config dialog: segmented control, capped scrolling height with pinned header/footer, wider for config-heavy plugins.
- ⚠️ Deployment: the bundled compose files no longer pin `ENGINE_TYPE`; a real container/host value still takes precedence.
- Docker Compose: production data-path settings and the dev-compose environment are overridable via `${VAR:-default}`. (#450, #451 — thanks @MS-Jahan)

### Fixed

- Chats: voice notes and videos now play (CSP `media-src` for `data:` URIs added).
- Chats: history stickers/images/videos/documents now render (history fetched with its media payload).
- Chats: the conversation back-button icon is visible on small screens.
- Plugins config dialog: Sessions-tab radio buttons no longer stretch to full width.
- Infrastructure: the engine status and config form reflect the real saved values instead of defaults.
- Docker (production builds): the builder stage forces `devDependencies` so `nest build` doesn't fail with `nest: not found` when a PaaS leaks `NODE_ENV=production`. (#449 — thanks @MS-Jahan)

## [0.7.0] - 2026-06-23

> **v0.7 — plugin-contract expansion.** Richer plugin config (declarative + sandboxed-iframe editors),
> per-session activation and config, SSRF-guarded outbound HTTP, and the removal of the bundled
> reference extensions in favour of the marketplace. ⚠️ See the **Removed** note before upgrading.

### Added

- Plugins: richer config-schema vocabulary (`textarea`, `min`/`max`/`pattern`, `items`/`properties`/`enum`), rendered recursively with recursive secret redaction/restore. (#439)
- Plugins: a sandboxed-iframe config editor via manifest `configUi { entry, height? }`, served over an authenticated `GET /plugins/:id/config-ui` and injected as an opaque-origin `srcdoc` iframe with a `postMessage` bridge. (#440)
- Plugins: per-session config overrides via `PUT /plugins/:id/config/:sessionId`, shallow-merged over base config and resolved race-safely via `AsyncLocalStorage`. (#441)
- Plugins: per-session activation via `PUT /plugins/:id/sessions` (`*` or an explicit set), enforced at delivery; a plugin declares `sessionScoped` (default `true`). (#438)
- Plugins: a `ctx.net.fetch` capability for SSRF-guarded outbound HTTP, gated by `net:fetch` plus a manifest `net.allow` host allowlist, timeout- and size-bounded. (#437)
- Chats: opening a conversation backfills recent history from WhatsApp when nothing is stored yet.
- Engine (whatsapp-web.js): a reconnect that stalls mid-authentication self-heals; the WA Web build can be pinned via `WWEBJS_WEB_VERSION`.
- Dashboard: a searchable plugin catalog, full audit-log CSV export, the running version in the sidebar, and an engine-aware config dialog.

### Changed

- Dashboard, small screens: the chat view is a single-pane list → conversation flow with a back control; page headers place the description under the title; a consistent keyboard-only focus ring.
- Plugins (install): install-from-URL / catalog downloads follow CDN redirects safely (each hop re-validated through the SSRF guard).

### Removed

- ⚠️ Breaking: the bundled reference extensions `auto-reply` and `translation` are removed from core, superseded by the marketplace plugins `chat-flow` and `group-translate`; the ids remain reserved. Built-in engines are unaffected.

### Fixed

- Plugins: per-session activation and config are now preserved across the second restart (registry rebuild carried those fields). (#441)
- Docker: the builder stage is pinned to `$BUILDPLATFORM` so it runs natively, fixing the `linux/arm64` build failure (`lightningcss.linux-arm64-gnu.node`).
- Inbound media is size-capped before buffering and concurrent downloads are bounded, on both engines.
- Plugins: composite `secret` fields are fully masked on read; storage files/dirs are owner-only; assorted sandbox/installer robustness fixes.

### Security

- Session scope is enforced on the session-statistics overview and per-session plugin config. (Full plugin activation replacement was later moved to unrestricted ADMIN in 0.12.0.)

## [0.6.2] - 2026-06-23

Plugin platform follow-ups (sandbox hardening, install-from-URL + catalog), a mark-chat-unread
endpoint, and a batch of correctness/housekeeping fixes.

### Added

- Install plugins from a URL / catalog: `POST /plugins/install-url` (SSRF-guarded download through the same validate-write-load pipeline) and `GET /plugins/catalog` (`PLUGIN_CATALOG_URL`) with a dashboard Catalog tab. (#433)
- Update a plugin in place via `POST /plugins/:id/update`, preserving operator config and enabled state; the old version is backed up and restored on failure. (#433)
- Mark a chat as unread: `POST /sessions/:id/chats/unread` on both engines. (#432)

### Security

- Untrusted (uploaded) plugins run with a minimal allowlisted worker environment instead of inheriting the host `process.env`. (#431)

### Fixed

- Webhook delivery no longer POSTs an empty body when a `webhook:before` hook returns a result without a `payload` key. (#434)
- The `session.qr` WebSocket event is now actually emitted from the QR callback. (#434)
- Storage usage reports real S3 object sizes; local file writes no longer block the event loop during an import. (#434)
- A sandboxed plugin whose `load`/`onEnable`/`onDisable` hangs no longer blocks the request; lifecycle calls are time-bounded and disable always tears the worker down. (#431)
- Sandboxed plugins now receive `onConfigChange` and have their real `healthCheck` run. (#430)
- Plugin `onDisable` now runs on graceful shutdown (`OnModuleDestroy`). (#430)
- A concurrent enable of the same plugin no longer double-runs `onEnable` or double-registers hooks. (#430)
- Plugin storage writes are now atomic (temp file then rename). (#430)

### Changed

- The plugin-management UI strings are now translated into every locale. (#429)

## [0.6.1] - 2026-06-22

### Fixed

- The `message:ack` hook event now fires for every delivery/read receipt with `{ messageId, status, ack }` (previously declared but never emitted); delivery failures surface as `status: 'failed'`.

## [0.6.0] - 2026-06-22

### Added

- Install and uninstall plugins from the dashboard: upload a `.zip` (`POST /api/plugins/install`) and remove it (`DELETE /api/plugins/:id`), with a redesigned Plugins page (status rail + catalog). Only `extension` plugins are installable; built-ins cannot be uninstalled.

### Changed

- ⚠️ **Breaking (plugin authors):** plugins in `plugins/` now run sandboxed in an isolated worker thread with a curated context (`messages`, `engine`, `storage`, `logger`, `config`, `pluginId`, `registerHook`) and host-side permission checks; built-ins still run in-process. See `docs/23-plugin-sandboxing.md`.
- Engines are now single-active: enabling an engine other than the configured `engine.type` is rejected; the dashboard shows one **Active** engine and others **Available**.
- Calmer plugin cards: clean cards with a subtle type-tinted icon replace the gradient headers.

### Fixed

- Plugins page: current state is now a neutral chip and actions a solid green button (previously all the same green). (#417)
- The dashboard reports each plugin's real built-in status. (previously only the whatsapp-web.js engine was flagged)
- The appearance/theme popover no longer spills outside the sidebar. (#424)

## [0.5.1] - 2026-06-22

### Changed

- Plugin capability permissions are now enforced: a plugin may use `ctx.messages.*` or `ctx.engine.*` only if its manifest declares the matching permission (`messages:send` / `engine:read`), else denied with `PluginCapabilityError`. (#412)
- Bulk-message variable substitution now uses the same `{{name}}` syntax as message templates; legacy `{name}` still honored. (#69, #411)

### Deprecated

- Single-brace `{name}` placeholders in bulk-message content; prefer `{{name}}`. (#69, #411)

### Fixed

- A session is no longer mutated by callbacks from an engine it has replaced or torn down; each engine's lifecycle/message callbacks no-op once it is no longer the live engine. (#410)

## [0.5.0] - 2026-06-21

### Changed

- The contact, group, and chat list endpoints are now paginated with a default cap of 1000 (⚠️ behavior change); accept optional `limit` (`[1, 1000]`) and `offset`, chats returned most-recent first. In-process callers still receive the full set. (#401)
- Fresh databases no longer create the unused `api_keys`/`audit_logs` tables on the data connection; existing installs unaffected. (#400)

### Fixed

- Browser launch flags saved from the dashboard now apply (parser accepts space- or comma-separated; existing values repaired on next boot). (#397)
- A session-restricted API key is no longer wrongly denied on non-session routes; session scoping applies only where `:id` denotes a session. (#398)
- Boot is rejected when the SQLite `DATABASE_NAME` collides with the internal main database file. (#399)
- Numeric environment variables (rate-limit, webhook timeout/retry, DB pool size) are validated at boot instead of silently becoming `NaN`. (#402)
- The whatsapp-web.js engine now detects remote media URLs case-insensitively, matching Baileys. (#404)
- A session stopped or deleted mid-startup is no longer resurrected to `READY`. (#405)

### Security

- DNS resolution in the SSRF guard is now bounded by a deadline (default 10s, `SSRF_DNS_TIMEOUT_MS`). (#404)
- Custom webhook headers are now validated as a flat, control-character-free string map (max 50 entries, value max 1024 chars). (#403)
- Swagger UI (`/api/docs`) now defaults OFF in production; re-enable with `ENABLE_SWAGGER=true`. (#402)
- Plugin inventory, detail, and health reads now require the ADMIN role. (#398)
- The dashboard-generated env file is now written owner-only (`0600`). (#397)

## [0.4.8] - 2026-06-21

### Changed

- A published GitHub Release now waits for the container image build. (#389)
- The data migration CLI is scoped to the data-owned tables (session/webhook/message/template/engine). (#391)

### Fixed

- Dashboard collapses duplicate connection-lost toasts during a reverse-proxy outage; the thrown error now always carries the HTTP status code. (#388)
- `WWEBJS_AUTH_TIMEOUT_MS` now takes effect in Docker (both compose files pass it through) and is validated as a safe integer. (#393)
- Outbound base64 media (single and bulk) is now size-capped against `MEDIA_DOWNLOAD_MAX_BYTES` (`413` when too large); bulk-send nested media payloads are validated as typed objects (`400` on junk). (#394, #395)

## [0.4.7] - 2026-06-21

### Added

- Smart webhook filters (optional, additive): a trigger can carry AND-ed pre-dispatch conditions on `sender` / `recipient` / `body` / `type` / `mentions` / `fromMe` / `hasMedia` / `isGroup` (with `is` / `isNot` / `contains` / `equals`), matching contacts by engine-neutral `WaId`, plus a FilterBuilder UI. (#379)
- Configurable first-boot init timeout for the whatsapp-web.js engine (`WWEBJS_AUTH_TIMEOUT_MS`); unset keeps the 30000ms default. (#353)

### Changed

- Dashboard collapses connection-error spam into a single "Server Connection Lost" toast. Original work by @quinton-8. (#293)

### Fixed

- Dashboard no longer crashes when a webhook exists on PostgreSQL: `jsonColumnType()` now resolves to `simple-json` on both dialects, fixing JSON columns returned as raw strings. (#385)

## [0.4.6] - 2026-06-20

### Added

- Persistent, cross-session `lid -> phone` resolution via a new `lid_mappings` table, plus a `from` query param on `GET /api/sessions/:sessionId/messages` that resolves through it; no webhook/WebSocket/REST shape changes. (#374)
- Webhook parity for message reactions: reactions now also delivered as a `message.reaction` webhook (previously WebSocket-only); `*`-subscribed webhooks now receive it. (#380)
- Dashboard appearance palettes (light/dark/system + accent palettes) and a redesigned, searchable Templates workspace. (#361)
- `BAILEYS_LOG_LEVEL` (trace|debug|info|warn|error, silent by default) surfaces Baileys' own diagnostics; `trace` dumps decoded wire frames. (#375)

### Fixed

- Baileys engine: contacts, chats, and recent history now sync on connect (`shouldSyncHistoryMessage: () => true`); full-archive download stays opt-in via `BAILEYS_SYNC_FULL_HISTORY`. (#375)
- Message history `chatId` filter now matches across dialects (`<phone>@c.us` also returns `<phone>@s.whatsapp.net` rows). (#375)
- Baileys engine: contact and chat listing ids are now engine-neutral (`@c.us`); read-back paths accept the neutral id. (#374)
- Hardened the LibreTranslate translation client against DNS rebinding by pinning the connection to the pre-validated address and refusing redirects. (#377)
- Baileys group-participant operations now address participants in the engine wire dialect. (#378)
- Italian translation corrections. (#376)

## [0.4.5] - 2026-06-20

### Added

- Opt-in deep chat history (`deep=true`) on `GET /sessions/:id/messages/:chatId/history` raises the ceiling to 2000 messages (metadata-only) on whatsapp-web.js; Baileys still returns `501`. (#347)

### Fixed

- Baileys engine: the Chats list now shows saved/contact names (saved → business `verifiedName` → pushName) instead of a raw number or `@lid`. (#369)
- Baileys engine: `@lid` senders now resolve to a phone number by learning the `lid -> phone` pair on the inbound message key (`senderPn` / `participantPn`). (#362)
- Baileys engine: inbound message ids are now engine-neutral (`@c.us`), matching whatsapp-web.js. ⚠️ Consumer-visible: `message.received` / `revoked` / `reaction` payloads now carry `@c.us` where they previously carried `@s.whatsapp.net` (or a resolved `@lid`).
- Baileys engine: documents can now be sent with a caption (parity with whatsapp-web.js). (#363)

## [0.4.4] - 2026-06-20

### Added

- CLI migration commands for the main (auth/audit) connection: `migration:run:main`, `migration:generate:main`, `migration:show:main`, `migration:revert:main` (plus `:prod` variants). (#364)

### Changed

- `PUT /settings` now returns `501 Not Implemented` instead of a misleading `200`; settings are environment-derived and read-only at runtime. (#364)

### Fixed

- Baileys reconnect no longer leaks the previous socket (detached and ended before its replacement). (#364)
- Engine sessions keep operator config when the engine plugin fails to enable before `onLoad`. (#364)
- Template names are unique per session (composite unique index, `409` on duplicate, with a lossless de-duplicating migration). (#364)
- Container no longer crashes on browser-cleanup paths when `ps` is missing; the image now installs `procps`. (#359)

### Documentation

- Documented chat-history limits: the local message-history endpoint vs the bounded live-history endpoint (default `limit=50`, clamped `[1, 100]`). (#356)

## [0.4.3] - 2026-06-19

### Added

- Force-kill a stuck session: `POST /sessions/:id/force-kill` (OPERATOR) SIGKILLs the whatsapp-web.js Chromium directly (Baileys ends its socket), leaving the session `DISCONNECTED` and restartable. (#352)
- Dashboard "Kill Stuck" button on session cards in a `failed` state. (#351)

### Security

- Outbound webhook and media fetches are pinned to the SSRF-validated IP (closing a DNS-rebinding window) across delivery and server-side media downloads. (#338)
- IPv6 SSRF blocklist closes embedded-IPv4 gaps (6to4, NAT64, IPv4-compatible); the LibreTranslate client is SSRF-guarded; per-session `proxyUrl` is validated. (#344)
- Secret/auth hardening: generated secret files written `0600`; opt-in `API_KEY_PEPPER` (HMAC-SHA256); `allowedIps` validated as IPv4/CIDR; Bull Board auth uses the trusted-proxy IP model; the production secret-guard inspects canonical S3 variables. (#345)
- Storage import/key hardening: `tar.gz` import bounded against decompression bombs; storage-key containment enforced at the backend-agnostic boundary; a plugin's `ctx.storage` is sandbox-contained against `..` traversal. (#346)

### Fixed

- Webhook subscriptions for session lifecycle events (`session.status`/`qr`/`authenticated`/`disconnected`) now deliver. (#335)
- Plugin enable/disable and configuration now persist across restarts; plugins are not auto-enabled on boot. (#339)
- Bulk-sent messages are recorded, their errors no longer leak internal addresses, and a running batch can be cancelled across instances. (#340)
- Forwarded messages on whatsapp-web.js report a real WhatsApp message id, so their delivery status advances. (#341)
- A late delivery/read receipt is no longer lost (ack retries once); concurrent reactions no longer overwrite each other; an erroring plugin hook's partial output is not applied; a failed ack write is logged. (#348)
- Storage export writes under `data/exports/` with a TTL sweep and an async read, no longer accumulating copies on the data volume. (#346)
- `WEBHOOK_TIMEOUT` is honored on the queued and test delivery paths; graceful shutdown is bounded; unsupported operations return `501`; a misconfigured `ENGINE_TYPE`/`STORAGE_TYPE` fails fast at boot. (#350)

### Changed

- The `/api/metrics` scrape is memoized for a few seconds; removed a dead branch in the WebSocket connect handler. (#350)

### Documentation

- Added a phone-number pairing example. (#343)
- Documented the webhook `idempotencyKey`/`deliveryId` fields and dedup rule; corrected the `.env.example` rate-limit variable names. (#350)

## [0.4.2] - 2026-06-19

### Security

- The well-known development API key is refused in production: `ALLOW_DEV_API_KEY=true` now fails fast, and `dev-admin-key` is rejected as an `API_MASTER_KEY`.
- Webhook by-id operations and the webhook list are scoped to their session (mismatch returns 404; `GET /webhooks` scoped to allowed sessions).
- `GET /sessions` is scoped to the API key's allowed sessions.
- The audit log and global statistics (`GET /audit`, `GET /stats/overview`, `GET /stats/messages`) require ADMIN.
- Plugin secrets are redacted on read; updating config preserves a stored secret when the masked value is submitted unchanged.

### Fixed

- Baileys: inbound and sent messages no longer fail to persist for a recreated session; the store skips the write for an absent parent session. (#319)
- `import-data` no longer silently loses message history: column mapping corrected for SQLite and PostgreSQL, and a partial restore now rolls back and reports `imported: false`.
- Statistics work on a PostgreSQL data database (dialect-correct date bucketing).
- Concurrent session start no longer orphans an engine; the second start is rejected.
- A stuck engine teardown no longer wedges a session: `delete()`/`stop()` time-bound and isolate teardown.
- Reconnect backoff is bounded: `reconnectBaseDelay` / `maxReconnectAttempts` are coerced and clamped.
- Inbound media is size-capped by `MEDIA_DOWNLOAD_MAX_BYTES` (default 50 MiB); oversized media is dropped.
- `reply` / `forward` / `react` / `delete` on a missing message return 404 instead of 500.
- Swagger now reports the current API version.

### Documentation

- Added an n8n appointment-booking workflow example and webhook signature-verification examples; corrected the `message.received` payload field reference.

## [0.4.1] - 2026-06-18

### Fixed

- Baileys QR code is now scannable from the dashboard: the adapter renders it to a `data:image/png` URL, matching whatsapp-web.js.
- Adopting migrations over a `synchronize`-created SQLite data DB no longer crashes on boot; the baseline migration is now idempotent.
- Graceful shutdown no longer logs "could not find DataSource" on SIGTERM; the connection factories carry their `name` so the named DataSource resolves.

### Changed

- Internal: the SQLite data-DB configuration comment and a dead `synchronize` default in `app.module.ts` now reflect actual behavior. No runtime change.

## [0.4.0] - 2026-06-18

### Changed

- **BREAKING — single-port dashboard:** in production the NestJS API serves the built dashboard from its own port (default `2785`) via `@nestjs/serve-static`; `/api` and `/socket.io` are excluded. Opt out with `SERVE_DASHBOARD=false`; dev is unchanged. (#275)
- The API's Content-Security-Policy now allows `https://fonts.googleapis.com` and `https://fonts.gstatic.com` for the dashboard's webfonts. (#275)
- **BREAKING — removed the bundled Traefik reverse proxy** (`traefik` service, `traefik/` configs, and the `with-proxy` profile); front the API with your own reverse proxy for TLS. (#276)

### Added

- `npm run build:all` and `npm run prod` for running the production build directly without Docker. (#275)

### Migration

- The dashboard moved from `:2886` to the API port `:2785`; update bookmarks, monitoring, and reverse-proxy config. (#275)
- The `with-dashboard`/`with-proxy` compose profiles and the `DASHBOARD_PORT`, `PROXY_ENABLED`, `DASHBOARD_ENABLED` env vars are removed (silently ignored if set); `--profile full` now starts the optional datastores. (#275, #276)

## [0.3.0] - 2026-06-18

> ⚠️ **Breaking (plugin API):** `PluginContext.getService` is removed; out-of-tree plugins must migrate to the new `ctx.messages` / `ctx.engine` capabilities.

### Added

- Baileys engine (`ENGINE_TYPE=baileys`): a second, browser-free WhatsApp engine on `@whiskeysockets/baileys`, supporting linking (QR + pairing code), send (text/media/location/contacts), reply/forward/react/delete, full group management, profile pictures, block/unblock, contacts/chats/read receipts, and receiving messages with media/captions/location/quotes/reactions/deletes. `getChatHistory` and labels/channels/status/catalog return `501`. Loads lazily; no global Node version floor. (#299, #307, #308, #309, #310, #312)
- Plugin capability layer (Tier-2 extension plugins): scoped `ctx.messages` (`sendText`/`reply`, routed through `MessageService`) and read-only `ctx.engine` (`getGroupInfo`/`getContacts`/`getContactById`/`checkNumberExists`/`getChats`), with a manifest-declared `sessions` scope enforced at the facade. (#294)
- `HookManager` re-entrancy guard (`AsyncLocalStorage`): a plugin sending from inside a hook handler can no longer synchronously recurse into the same event. (#294)
- `auto-reply` reference extension plugin, first-party and registered disabled by default. (#294)
- Group auto-translation extension plugin (first-party, disabled-by-default) via LibreTranslate on the capability layer. (#300)
- Schema-driven plugin config form (dashboard) for any plugin exposing a `configSchema` (text/secret/number/boolean/enum). (#303)
- Spanish (`es`) dashboard locale at full parity with English. (#292)

### Changed

- Engine config is now opaque per-engine: `EngineFactory` passes only engine-neutral fields and supplies engine-specific config via the plugin context. No env-var or behavior change. (#296)

### Fixed

- Dashboard stops polling for a QR code once its session is connected, and the dev Docker Compose setup proxies the dashboard to the API service correctly. (#311)
- Italian locale: the message-template strings are now fully translated. (#301)

## [0.2.10] - 2026-06-17

### Fixed

- MessageTester (dashboard) resolves the recipient through the engine and surfaces a clear "not registered on WhatsApp" message; new `messageTester.notOnWhatsApp` string across all 8 locales. (#279)
- Dashboard message bubbles use the engine-neutral `MessageType` vocabulary end-to-end (websocket/revoked payloads coerced via `asMessageType()`; optimistic bubbles typed from MIME). (#281)

### Internal

- CI: bump `docker/setup-qemu-action` v3 → v4 (Node 24), clearing the Node-20 deprecation warning. (#280)

## [0.2.9] - 2026-06-17

> ⚠️ **RBAC tightening (action may be required):** write endpoints for groups, contacts, labels, channels, catalog, and status now require the `OPERATOR` role. Switch any `VIEWER` key used for these writes to `OPERATOR` (or `ADMIN`).

### Security

- Write endpoints for groups, contacts, labels, channels, catalog, and status now require the `OPERATOR` role; read endpoints remain open to any valid key. (#284)
- Patched a high-severity `ws` advisory and a moderate `qs` DoS on the socket.io transport by bumping in-range deps (`ws`→8.21.0, `engine.io`→6.6.9, `qs`→6.15.2) in API and dashboard; lockfile-only. (#283)

### Added

- `LOG_LEVEL` is now honored (applied at bootstrap; previously read but hardcoded to `info`). (#287)
- Automatic audit-log retention: logs older than `AUDIT_RETENTION_DAYS` (default 90; `0` disables) are pruned daily and at startup. (#287)

### Fixed

- Bulk-message batch status is now correct on cancel and stop-on-error (terminal status re-derived); bulk item `type` is validated against the allowed set with `@IsIn`. (#286)
- Graceful shutdown is now robust: `onModuleDestroy` clears reconnect timers first and destroys engines in parallel, each isolated and time-bounded; a session that exhausts reconnects is marked `FAILED` with a reason; BullMQ webhook jobs are auto-evicted. (#287)
- Engine-event handlers no longer risk unhandled promise rejections: webhook dispatch is self-contained, hook chains carry `.catch()`, audit-log writes are best-effort, and a process-level `unhandledRejection` backstop logs instead of crashing. (#285)
- Dashboard accessibility: toasts are an ARIA live region, API-key visibility toggles have state-reflecting `aria-label`s; new `common.showApiKey`/`common.hideApiKey` strings across all locales. (#288)
- Dashboard no longer shows a misleading empty state when a list fetch fails on the Webhooks, API Keys, and Logs pages; an accessible error banner is shown instead. (#291)

### Internal

- Added critical-path test coverage for `HookManager`, `AuditService`, and the Postgres-UUID migration (497 tests total). (#289)
- Dead-code sweep across the backend and dashboard. (#290)

## [0.2.8] - 2026-06-17

> ⚠️ **Breaking for webhook consumers:** the `message.received`/`message.sent` `type` field is now a neutral enum — `chat` → `text`, `ptt` → `voice`, `vcard`/`multi_vcard` → `contact`. Update any consumer that matched the raw whatsapp-web.js tokens.

### Added

- Message templates (dashboard): create/edit/delete reusable templates with `{{variable}}` placeholders, backed by the `sessions/:id/templates` API, with full i18n. Thanks @Leslie-23 (#266).
- Resolve a `@lid` privacy id to a phone number via `IWhatsAppEngine.resolveContactPhone`: `GET /sessions/:id/contacts/:contactId/phone`, plus optional inline resolution with `RESOLVE_LID_TO_PHONE=true` attaching `senderPhone` to `message.received`. (#263)

### Changed

- Message delivery status is now engine-agnostic: a neutral `DeliveryStatus` (`pending`/`sent`/`delivered`/`read`/`failed`) flows through the interface, services, webhooks, websocket, and dashboard. The `message.ack`/`message.failed` webhooks add a neutral `status` field; the legacy `ack` integer is kept (deprecated); dashboard ticks update live. (#265)
- Message `type` is now an engine-neutral enum (`text`/`image`/`video`/`audio`/`voice`/`document`/`sticker`/`location`/`contact`/`revoked`/`unknown`) across live/history messages, persisted rows, and the `message.received`/`message.sent` webhooks; an idempotent startup backfill rewrites existing rows. (#265)
- JID construction moved into the engine: the check-number endpoint returns the engine's canonical chat id via `IWhatsAppEngine.getNumberId(number)`; status/story broadcasts are flagged with a neutral `isStatusBroadcast`. (#265)

### Fixed

- The `WWEBJS_WEB_VERSION` (and `WWEBJS_WEB_VERSION_REMOTE_PATH`) workaround for sessions stuck at "authenticating" is now passed through by the Docker Compose files. (#273, #251)
- Refined the Italian (`it`) dashboard translations. Thanks @albanobattistella (#272).

## [0.2.7] - 2026-06-16

### Added

- Typing simulation before single text sends (anti-ban), on by default; disable with `SIMULATE_TYPING=false`, cap with `SIMULATE_TYPING_MAX_MS` (default 5000). Adds `IWhatsAppEngine.sendChatState` and `POST /sessions/:id/chats/typing` (`typing` | `recording` | `paused`).
- `GET /infra/engines` and the dashboard Active Engine card now report the underlying engine library version (e.g. `whatsapp-web.js 1.34.7`).
- Delete a chat via `POST /sessions/:id/chats/delete` (`OPERATOR` role). Thanks @tobiasstrebitzer (#261).

### Fixed

- Fixed duplicate outgoing messages in the dashboard Chats view (optimistic/echo race is now race-safe).
- `dashboard/nginx.conf` now targets `openwa-api` for `/api/` and `/socket.io/`. Thanks @Abhishekrajpurohit (#259).
- The container entrypoint clears stale Chromium `SingletonLock`/`SingletonSocket`/`SingletonCookie` files so a session can re-launch after an unclean shutdown. Thanks @Abhishekrajpurohit (#259).

### Changed

- `mark-chat-read` `chatId` validation is now engine-neutral (accepts any engine's JID scheme).

## [0.2.6] - 2026-06-16

### Fixed

- Chromium no longer crashes at launch on hardened `read_only` containers; it is given writable, pre-created `XDG_CONFIG_HOME`/`XDG_CACHE_HOME` dirs (supersedes the no-op `--crash-dumps-dir` from 0.2.5). (#254)
- The Login screen's language `<select>` popup is now legible in dark mode. (#249)

## [0.2.5] - 2026-06-16

### Added

- Pairing-code linking — `POST /sessions/:id/pairing-code` returns an 8-character code to link a session without scanning the QR. (#252)

### Fixed

- Chromium is given an explicit writable `--crash-dumps-dir` to avoid `--database is required` launch failures on some hardened/container hosts. (#254)
- Dashboard native controls (select popups, scrollbars) now follow the explicit app theme via `color-scheme`. (#249)

## [0.2.4] - 2026-06-16

### Added

- Pinnable WhatsApp Web version via `WWEBJS_WEB_VERSION` to work around sessions stuck at `authenticating`; opt-in. (#251)

### Fixed

- Dashboard login over LAN no longer returns 500; a disallowed CORS origin now denies without throwing. (#250)
- Data-export stream now surfaces archive-level errors (gzip/finalize) instead of an unhandled rejection or truncated download. (#248)

## [0.2.3] - 2026-06-15

### Fixed

- Dashboard now works over plain HTTP on a non-`localhost` origin; toast ids and the API-key copy button degrade gracefully without secure-context APIs. (#244)
- The Infrastructure "View Bull Board" link opens the configured API origin instead of hardcoded `http://localhost:2785`.

### Changed

- The dev compose bind host is configurable via `BIND_HOST` (default `127.0.0.1`). Thanks @Stanley-blik (#245).

## [0.2.2] - 2026-06-15

### Added

- Prometheus metrics at `GET /api/metrics` (disabled by default; set `METRICS_TOKEN`).

### Security

- Webhook HMAC `secret` and custom `headers` are never returned from any webhook API response.
- Media-fetch SSRF closed: `MessageMedia.fromUrl` runs an SSRF host guard + byte cap + timeout.
- Redirects are no longer followed on webhook deliveries or media fetches.
- Webhook SSRF protection is ON by default and validated at registration.
- Docker hardening: socket-proxy isolated on an `internal` network; API runs with `cap_drop: [ALL]`, `no-new-privileges`, `read_only` rootfs + tmpfs, and pid/mem limits.
- Plugin loader rejects a manifest `main` that escapes the plugin directory.
- WebSocket: API key re-validated on every subscribe, no longer sent in the handshake URL, CORS uses the configured allowlist.
- Production boot refuses to start with empty/placeholder secrets; default datastore credentials removed.
- Rate limiting keys on the resolved client IP instead of the proxy IP.

### Changed

- Webhook read routes now require an `OPERATOR`+ key.
- Webhook `events[]` are validated against known event types (plus `*`).
- The six inline-body message endpoints (+ label/channel) now validate their input.
- The `main` auth/audit DB `synchronize` is config-driven (`MAIN_DATABASE_SYNCHRONIZE`, default on) with a bundled migration.
- `/api/health/ready` performs real database checks and returns 503 when a dependency is down or draining; the container `HEALTHCHECK` points at it.

### Fixed

- Message ack status UPDATE is scoped by `sessionId` and backed by a composite index.
- `getMessages` sanitizes `limit`/`offset`.
- Postgres database name honors `DATABASE_NAME` consistently between runtime and migration CLI.
- Backup/restore scripts capture both databases (incl. `main.sqlite`) + sessions.
- Boot-time validation rejects an unknown `DATABASE_TYPE` and missing Postgres credentials.
- Message-event idempotency keys are session-scoped.
- Response-envelope docs corrected to the raw-payload shape; unused interceptor/filter removed; horizontal-scaling docs marked single-instance.
- Headless Chromium now starts as the non-root `openwa` user in the Docker image. (closes #242)
- Marking a 1:1 chat as read now accepts `@lid` JIDs. Thanks @suraj7974 (#241).
- Allowlisted IPv6 literals in `SSRF_ALLOWED_HOSTS` match whether or not bracketed.
- The dashboard returns to the login screen cleanly on a `401`.
- A webhook `secret` cleared via update is normalized to "no secret" and length-capped.

### Dependencies

- `@bull-board/{api,nestjs,express}` 7.2.1 → 8.0.0, `@types/archiver` 7 → 8, plus minor/patch bumps (NestJS 11.1.27, BullMQ 5.78.1, AWS SDK, ESLint 10.5, Prettier 3.8, typescript-eslint 8.61).

### Upgrade notes (behavior changes)

- Webhook reads now require `OPERATOR`+ (a `VIEWER` key gets `403`).
- SSRF protection defaults ON — set `SSRF_ALLOWED_HOSTS` or `WEBHOOK_SSRF_PROTECT=false` for internal hosts.
- Datastore secrets are now required — no `openwa`/`minioadmin` default; production refuses to boot with placeholders.
- Bull Board `?apiKey=` removed — authenticate via `X-API-Key`/`Authorization: Bearer`.
- New env knobs: `SSRF_ALLOWED_HOSTS`, `MEDIA_DOWNLOAD_MAX_BYTES`, `MEDIA_DOWNLOAD_TIMEOUT_MS`, `MAIN_DATABASE_SYNCHRONIZE`, `SHUTDOWN_DELAY_MS`, `OPENWA_MEM_LIMIT`, `METRICS_TOKEN`.

## [0.2.1] - 2026-06-15

### Fixed

- Dashboard API client honors `VITE_API_URL` for split-origin deployments (appends `/api`); fixes "Invalid API Key" when hosted on a different origin. Thanks @jairo315-bit (#91).

### Dependencies

- Dashboard: bump TypeScript 5.9.3 → 6.0.3 (#140).

## [0.2.0] - 2026-06-15

### Added

- Dashboard Chats: real-time view to browse conversations, stream incoming/outgoing messages over WebSocket, send text and media, and mark chats read. Thanks @akbarxleqi (#152).
- Dashboard i18n: six new languages (Simplified/Traditional Chinese, Arabic RTL, Telugu, French, Italian) on a single picker that also appears on Login and resolves `zh-Hant/HK/MO/TW` variants. Thanks @jr-everstar (#150), @7odaifa-ab (#145), @abhinayguduri (#149), @albanobattistella (#224).
- Messages: server-side message templates with `{{variable}}` substitution — CRUD under `/sessions/:id/templates` plus `POST /sessions/:id/messages/send-template`. Text only. Thanks @esakarya (#69).
- Messages: `GET /sessions/:id/messages/:chatId/history` reads chat history live from WhatsApp, optional base64 media, `limit` clamped 1–100. Thanks @jgalea (#96, closes #162).
- Groups: payloads now expose `linkedParentJID`. Thanks @ferhatte10 (#201).
- Webhooks: `message.sent` now fires for every outgoing message, including messages composed on a linked phone. (closes #93, #168, #195)
- Webhooks/Sessions: stored message status reflects real delivery state (`delivered`, `read`, `failed`) advancing monotonically; a send without a delivery ack stays `sent`; new `message.failed` webhook on an error ack. Independently identified and prototyped by @aminebalti55 (#225). (closes #155, #199, #220)
- Webhooks: opt-in outbound SSRF protection via `WEBHOOK_SSRF_PROTECT=true` (default off). (#221)
- API: `BODY_SIZE_LIMIT` caps request body size (default 25 MB); `ENABLE_SWAGGER` gates `/api/docs` (default on). (#221, #67)
- Webhooks: `message.received` payloads now include the group sender's `author` and `contact` `{ name, pushName }`. (#223, closes #146)
- Sessions: opt-in auto-start of authenticated sessions on boot via `AUTO_START_SESSIONS=true` (default off); sequential, one failure does not block others. Thanks @mayko7d (#135, closes #218).
- Sessions: `PUPPETEER_EXECUTABLE_PATH` points the engine at a system Chromium/Chrome binary. (#219)
- Docs: community integrations page documenting the ioBroker adapter. (#223, closes #134)

### Changed

- Engine: upgraded `whatsapp-web.js` 1.26.1-alpha.3 → 1.34.7. (#222)
- Dashboard: responsive small-screen layout and improved dark-mode contrast; Plugins page no longer truncates the feature list. Thanks @ashiwanikumar (#66).
- Auth: first-boot admin key is a random `owa_k1_` key in all environments; fixed `dev-admin-key` seeded only when `ALLOW_DEV_API_KEY=true`. (#221)
- Auth: a valid key with insufficient role now returns 403 instead of 401. (#221)
- Docker/Podman: fully qualified base images (`docker.io/node:22-slim`) and a `curl` healthcheck, so the image runs under Podman. Thanks @3bsalam-1 (#68).
- Docs/API: interactive `Buttons`/`List` messages documented as unsupported on whatsapp-web.js; speculative request-body examples removed. (#223, closes #158)

### Fixed

- Sessions: an engine op while disconnected/reconnecting/initializing now returns 409 Conflict instead of 500. Thanks @VincenzoKoestler (#100)
- Sessions: a terminal engine failure surfaces as `failed` status with a reason instead of silently closing the QR modal; `auth_failure` is terminal; a `qr_ready`→`initializing` race is fixed. (#219)
- Engine: the built-in engine plugin now honors `SESSION_DATA_PATH` and configured Puppeteer settings. (#219)
- Infrastructure dashboard: saved config (`data/.env.generated`) now applies reliably (env names match `configuration.ts`), merges into the existing file, and hydrates from a new `GET /infra/config`. Thanks @VincenzoKoestler (#226).

### Security

- CORS: a wildcard origin is refused in production; credentials only enabled with an explicit allowlist. (#221)
- WebSocket: a session-scoped key can no longer subscribe to `*` or sessions outside its `allowedSessions`. (#221)
- Authorization: plugin enable/disable/config and the infra read endpoints now require an ADMIN key. (#221, #226)
- Docker: the container reaches the Docker API via a least-privilege `docker-socket-proxy` over TCP; Node runs as non-root `openwa` via a `gosu` entrypoint (`dumb-init` PID 1). Thanks @A831ARD0 (#227, #228; supersedes #129).
- Health: `/api/health` excluded from rate limiting. (#221)

### Dependencies

- CI: `softprops/action-gh-release` v2→v3 and `docker/build-push-action` v6→v7. (#169, #170)

### Upgrade notes

- CORS in production: set `CORS_ORIGINS` to explicit dashboard origin(s) — a wildcard is now refused.
- Infrastructure reads are ADMIN-only (`/api/infra/status`, `/infra/config`, `/engines`, `/engines/current`, `/storage/files/count`).
- Role-denied requests return 403 (was 401).
- Not-ready engine ops return 409 `SESSION_NOT_READY` (was 500).
- First-boot key: non-production no longer seeds `dev-admin-key`; a random key is printed/written to `data/.api-key`. Set `ALLOW_DEV_API_KEY=true` to restore.
- Docker: Compose now runs a `docker-proxy` sibling and the container runs as non-root; review the new Compose if you mounted the socket directly.

## [0.1.8] - 2026-06-13

### Added

- Dashboard Setup: Infrastructure screen exposes a Verify SSL Certificate toggle (`DATABASE_SSL_REJECT_UNAUTHORIZED`), shown when SSL is enabled.

### Fixed

- Database: the runtime PostgreSQL connection now honors `DATABASE_SSL` and `DATABASE_SSL_REJECT_UNAUTHORIZED` (previously only wired into the migration CLI). Thanks @farrasyakila (#205, closes #204).
- Webhooks: fixed idempotency-key generation so incoming-message webhooks use `id ?? messageId` instead of collapsing to `msg_unknown`. Thanks @Singh1106 (#179).
- Dashboard: the Login screen derives its version from `package.json` at build time. (closes #88)

## [0.1.7] - 2026-06-13

### Security

- Path traversal in storage import: added a path-containment check on local read/write. Fixes #151. (#207)
- Broken access control: every `/api/infra/*` mutating and data-exfiltration endpoint now requires ADMIN. (#207)
- X-Forwarded-For IP spoofing: `ApiKeyGuard` now ignores `X-Forwarded-For` by default, honoring it only for configured `TRUSTED_PROXIES`. (#211)
- Fail-closed IP whitelist: a key with `allowedIps` but an undetermined client IP now rejects; `GET /sessions/:id/qr` now requires `OPERATOR`. (#213)
- Bull Board queue UI (`/api/admin/queues`) now requires an ADMIN API key. (#214)
- Bumped `concurrently` to v10 to clear the critical `shell-quote` advisories. (#208)

### Fixed

- Swagger UI now sends the `X-API-Key` header. Fixes #173. (#109)
- Dashboard Docker build: upgraded `@vitejs/plugin-react` to v6 for the Vite 8 peer conflict. Fixes #103, #123, #197. (#136)
- Bulk send returned 400 for text-only messages (missing `@IsOptional()` on media fields). Fixes #192. (#193)
- Group participant endpoints returned 400 due to missing `class-validator` decorators. Fixes #190. (#210)
- Cross-platform `postinstall`: replaced POSIX-only shell syntax that broke Windows `npm install`. Fixes #181. (#209)
- Controllers throw proper NestJS HTTP exceptions instead of generic `Error`. (#102)
- Dashboard QR modal shows a loading state and keeps polling until ready. (#97)
- Traefik dashboard image now proxies `/api` and `/socket.io`. Fixes #116. (#131)
- Wired `API_MASTER_KEY` into the initial key seed. Fixes #153. (#133)
- Fixed `Location` constructor ESM/CJS interop in the whatsapp-web.js adapter. (#186)
- Incoming webhook messages now include location data for location messages. (#202)

### Changed

- Lint is now enforced: `lint` runs ESLint in check mode with a new `lint:fix`. (#208)
- CI publishes multi-arch Docker images (`linux/amd64` + `linux/arm64`). Closes #164. (#166)

### Added

- Documented the API key management endpoints. Closes #110. (#130)
- Indonesian Docker deployment guide and an API-spec diagram fix. (#188, #189)

### Dependencies

- Dependabot minor/patch group (NestJS, BullMQ, Bull Board, helmet, ioredis) and `@types/uuid` v11. (#194, #143)

### Upgrade notes

- Infrastructure endpoints are now ADMIN-only (`/api/infra/config|restart|export-data|import-data|storage/*`).
- Reverse-proxy + per-key `allowedIps`: set `TRUSTED_PROXIES` so the real client IP is resolved; otherwise `X-Forwarded-For` is ignored.

## [0.1.6] - 2026-05-17

### Fixed

- PostgreSQL migration crash: `AddMessageStatus1770108659848` now detects database type at runtime; SQLite path is byte-identical, PostgreSQL uses `timestamp`/`NOW()`/`DEFAULT true`/inline FK. Fixes #59, #62.

### Changed

- Version-badge sync in `README.md`, `docs/README.md`, and Swagger docs to 0.1.6.
- Merged Dependabot PRs for 12 npm packages and 1 dashboard package.
- GitHub Actions: `docker/setup-buildx-action` v3→v4, `codecov/codecov-action` v5→v6, `docker/login-action` v3→v4, `docker/metadata-action` v5→v6, `actions/upload-artifact` v6→v7.

## [0.1.5] - 2026-04-27

### Fixed

- First-boot crash on SQLite: data DB defaults to `synchronize=true` for SQLite, resolving `SQLITE_ERROR: no such table: sessions`.
- PostgreSQL boot crash on `main`: `AuditLog.metadata` uses `simple-json` so the always-SQLite `main` connection never switches to `jsonb`.
- Operator env vars ignored: loading order is now `process env > .env > data/.env.generated`.

### Changed

- Auto-run migrations on boot: PostgreSQL runs pending migrations automatically; SQLite runs them when opting out of `synchronize`.
- Added `migration:run:prod`, `migration:revert:prod`, `migration:show:prod` operating from `dist/`.

## [0.1.4] - 2026-02-26

### Changed

- Upgraded `eslint`/`@eslint/js` v9 → v10 in root and dashboard.
- Merged Dependabot PRs for 6 root packages, 2 dashboard packages, and `@types/node` 24→25.
- Added `.npmrc` with `legacy-peer-deps=true` for `eslint-plugin-react-hooks` ESLint 10 compatibility.

### Fixed

- Fixed `no-useless-assignment` in `Infrastructure.tsx` caught by ESLint 10.
- Applied Prettier fix to `whatsapp-web-js.types.ts`.

## [0.1.3] - 2026-02-18

### Fixed

- Upgraded CI, release workflow, and Dockerfile from Node 20 to Node 22 LTS.
- Regenerated `package-lock.json` with npm 10 to match CI.
- Fixed `whatsapp-web.js` type mismatches using an `Omit<>` pattern.
- Pinned `@eslint/js` and `eslint` to v9 to resolve a Dependabot peer conflict.
- CI npm audit level changed from `high` to `critical` (high findings are unfixable transitive deps).

### Changed

- Merged Dependabot PRs for 12 npm packages, 6 dashboard packages, and 5 GitHub Actions.
- GitHub Actions: `actions/checkout` v4→v6, `actions/setup-node` v4→v6, `actions/upload-artifact` v4→v6, `docker/build-push-action` v5→v6, `codecov/codecov-action` v4→v5.

## [0.1.2] - 2026-02-18

### Fixed

- Default `DATABASE_SYNCHRONIZE` to false to prevent auto-schema changes in production.
- Replaced `process.exit()` with a ShutdownService callback pattern.
- Use native `jsonb`/`timestamp` column types on PostgreSQL when available.
- Removed duplicate Docker management from main.ts (use DockerService).
- Removed the unimplemented message queue stub that always threw.
- Added logging to all 12 empty catch blocks across backend services.
- Reduced `any` usage from 38 to ~4 with typed whatsapp-web.js interfaces.
- Added TypeORM transactions for session CRUD; save-before-send for messages.
- Added a dashboard ErrorBoundary with fallback UI.
- Moved the API key from localStorage to sessionStorage.
- Replaced blocking `alert()` calls with Toast notifications.
- Added logging to all empty catch blocks in dashboard pages.

### Changed

- Migrated all 8 dashboard pages to `@tanstack/react-query`.
- Route-level lazy loading with `React.lazy` + `Suspense` — main bundle reduced 36%.

### Added

- `npm audit --audit-level=high` in the CI pipeline.
- Jest coverage floor to prevent regression.
- Parallel dashboard CI job (lint + build).
- Dependabot: npm weekly, GitHub Actions monthly.

## [0.1.1] - 2026-02-17

### Added

- 94 new unit tests across auth, session, message, and webhook modules (110 total, ~17% coverage).
- `release.yml` GitHub Actions — tag-triggered with test gate, GitHub Release, and Docker semver tagging.
- JavaScript/TypeScript and Python SDK client scaffolds in `sdk/`.
- New hook events `webhook:queued` and `webhook:delivered`.

### Fixed

- Made `generateIdempotencyKey` deterministic by removing `Date.now()` (content-based keys).
- Added `lastTriggeredAt` update and `webhook:delivered`/`webhook:error` hooks after queue delivery.
- Added `webhook:queued` for queue mode; `webhook:after` now fires only in direct mode.
- Added `TypeOrmModule.forFeature([Webhook])` and `HooksModule` imports to QueueModule.
- Message processor placeholder now throws so BullMQ marks the job failed.

## [0.1.0] - 2026-02-05

### 🎉 Initial Release

First stable release of the OpenWA WhatsApp API Gateway.

### Core Features

- REST API for WhatsApp operations.
- Multi-session support with concurrent handling.
- Web dashboard for visual management.
- WebSocket real-time events via Socket.IO.
- API key authentication with role-based permissions.
- Webhook system with HMAC signatures and queue-based retries.

### Messaging

- Send/receive text, image, video, audio, document messages.
- Message reactions and replies.
- Bulk messaging with rate limiting.
- Location and contact sharing.
- Sticker support.

### Advanced Features

- Groups API (full CRUD).
- Channels/Newsletter support.
- Labels management.
- Catalog API for product management.
- Status/Stories support.
- Proxy per session.
- Plugin system for extensibility.

### Infrastructure

- SQLite (dev) and PostgreSQL (prod) support.
- Optional Redis queue for webhook delivery.
- Optional S3/MinIO media storage.
- Docker + Docker Compose deployment.
- Traefik reverse proxy integration.
- Health check endpoints.
- Zero-config onboarding with auto-generated API key.

### Security

- API key authentication with SHA-256 hashing.
- Configurable rate limiting.
- CIDR IP whitelisting.
- CORS configuration.
- Helmet security headers.
- Audit logging for all operations.

### Dashboard

- Session management with QR code display.
- Webhook configuration and testing.
- API key management.
- Message tester for debugging.
- Infrastructure status monitoring.
- Audit logs viewer.
- Plugin management.
