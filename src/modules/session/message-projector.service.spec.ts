import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';
import {
  ACK_RECONCILE_DELAY_MS,
  LAST_ACTIVE_WRITE_WINDOW_MS,
  MessageProjector,
  PERSIST_RETRY_DELAY_MS,
} from './message-projector.service';
import { EngineRegistry } from '../../engine/engine-registry.service';
import { LidMappingStoreService } from '../../engine/identity/lid-mapping-store.service';
import { SessionOwnershipService } from './session-ownership.service';
import { IsNull, Not, Or, type Repository } from 'typeorm';
import { Message, MessageDirection, MessageStatus } from '../message/entities/message.entity';
import { Session, SessionStatus } from './entities/session.entity';
import { SessionEngineControls, StopMarks } from './session-engine-controls';
import { SessionLifecycleFences } from './session-lifecycle-fences';
import { createLogger } from '../../common/services/logger.service';
import { EventsGateway } from '../events/events.gateway';
import { WebhookService } from '../webhook/webhook.service';
import { HookManager } from '../../core/hooks';
import { StatusStoreService } from '../status-store/status-store.service';
import { ChatMediaArchiveService } from '../chat-media/chat-media-archive.service';
import { AutomationRulesService } from '../automation/automation-rules.service';
import { SessionLidResolver } from './session-lid-resolver.service';
import type { IncomingMessage, IWhatsAppEngine } from '../../engine/interfaces/whatsapp-engine.interface';

/** The row the mocked insert reports (`identifiers: [{ id: 1 }]`): changes held for a message go to it by its key. */
const insertedRow = { id: 1 };

/** The row a retried insert lost to, as its judging read finds it, and the key its changes go to. */
const lostTo = { id: 'row-1' };

// Lets a queued mutation settle: the projector's chains are fire-and-forget, so the assertions need
// the microtask queue drained rather than a promise the caller could await.
const settle = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

// The de-dup query's `In([...])` argument, reached without an `any` hop.
const dedupIds = (find: jest.Mock, call = 0): string[] => {
  const calls = find.mock.calls as Array<[{ where: { waMessageId: { _value: string[] } } }]>;
  return calls[call][0].where.waMessageId._value;
};

// The payload a webhook dispatch carried, reached without an `any` hop — same reason as dedupIds.
const dispatchPayload = (dispatch: jest.Mock, call = 0): Record<string, unknown> => {
  const calls = dispatch.mock.calls as Array<[string, string, Record<string, unknown>]>;
  return calls[call][2];
};

const historyMessage = (over: Partial<IncomingMessage> = {}): IncomingMessage =>
  ({
    id: 'WA1',
    chatId: 'c1@c.us',
    from: '6281@c.us',
    to: '6282@c.us',
    body: 'hi',
    type: 'text',
    timestamp: 1_700_000_000,
    ...over,
  }) as IncomingMessage;

describe('MessageProjector', () => {
  let messageRepository: { find: jest.Mock; findOne: jest.Mock; create: jest.Mock; update: jest.Mock };
  let eventsGateway: {
    emitMessage: jest.Mock;
    emitMessageSent: jest.Mock;
    emitMessageRevoked: jest.Mock;
    emitMessageReaction: jest.Mock;
  };
  let webhookService: { dispatch: jest.Mock };
  let hookManager: { execute: jest.Mock };
  let engines: EngineRegistry;
  let engine: IWhatsAppEngine;
  let projector: MessageProjector;
  // Changes a mocked write refused are kept by the projector: none outlives its test.
  afterEach(() => projector?.settleParkedChanges(0));

  beforeEach(() => {
    messageRepository = {
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue(null),
      create: jest.fn((x: unknown) => x),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    eventsGateway = {
      emitMessage: jest.fn(),
      emitMessageSent: jest.fn(),
      emitMessageRevoked: jest.fn(),
      emitMessageReaction: jest.fn(),
    };
    webhookService = { dispatch: jest.fn().mockResolvedValue(undefined) };
    hookManager = { execute: jest.fn().mockResolvedValue(undefined) };
    engines = new EngineRegistry();
    engine = {} as IWhatsAppEngine;
    engines.set('s1', engine);
    projector = new MessageProjector(
      messageRepository as unknown as Repository<Message>,
      { findOne: jest.fn().mockResolvedValue(null) } as unknown as Repository<Session>,
      engines,
      eventsGateway as unknown as EventsGateway,
      webhookService as unknown as WebhookService,
      hookManager as unknown as HookManager,
      {} as unknown as StatusStoreService,
      { resolveSenderPhone: jest.fn().mockResolvedValue(null) } as unknown as SessionLidResolver,
    );
  });

  // The per-message chain is the ordering guarantee the projector exists to provide. These two cover
  // it directly; driving it through the engine callbacks can only reach the success path.
  describe('per-message mutation chain', () => {
    it('runs mutations for one message in the order they were queued', async () => {
      const order: string[] = [];
      projector.enqueueMessageMutation('s1', 'WA1', async () => {
        await settle();
        order.push('first');
      });
      projector.enqueueMessageMutation('s1', 'WA1', () => {
        order.push('second');
        return Promise.resolve();
      });

      await settle();
      await settle();

      expect(order).toEqual(['first', 'second']);
    });

    it('keeps a message usable after one of its mutations rejects', async () => {
      // The chain must isolate the failure, not wedge on it: a rejected reaction apply cannot make
      // every later edit/reaction for that same message disappear.
      const after = jest.fn().mockResolvedValue(undefined);
      projector.enqueueMessageMutation('s1', 'WA1', () => Promise.reject(new Error('boom')));
      projector.enqueueMessageMutation('s1', 'WA1', after);

      await settle();
      await settle();

      expect(after).toHaveBeenCalledTimes(1);
    });

    it('does not let a failure on one message stall a different message', async () => {
      const other = jest.fn().mockResolvedValue(undefined);
      projector.enqueueMessageMutation('s1', 'WA1', () => Promise.reject(new Error('boom')));
      projector.enqueueMessageMutation('s1', 'WA2', other);

      await settle();
      await settle();

      expect(other).toHaveBeenCalledTimes(1);
    });
  });

  describe('edits and reactions aimed at a stored row', () => {
    it('drops an edit the counterparty made of a message the account sent', async () => {
      messageRepository.findOne.mockResolvedValue({ chatId: 'c1@c.us', direction: 'outgoing' });

      projector.applyMessageEditQueued('s1', {
        messageId: 'M1',
        chatId: 'c1@c.us',
        body: 'forged',
        fromMe: false,
      } as never);
      await settle();
      await settle();

      expect(messageRepository.update).not.toHaveBeenCalled();
      expect(webhookService.dispatch).not.toHaveBeenCalled();
    });

    it("applies the counterparty's edit of its own message", async () => {
      messageRepository.findOne.mockResolvedValue({ chatId: 'c1@c.us', direction: 'incoming' });

      projector.applyMessageEditQueued('s1', {
        messageId: 'M1',
        chatId: 'c1@c.us',
        body: 'fixed typo',
        fromMe: false,
      } as never);
      await settle();
      await settle();

      expect(messageRepository.update).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 's1', waMessageId: 'M1' }),
        { body: 'fixed typo' },
      );
    });

    it("drops a group member's edit of another member's message", async () => {
      messageRepository.findOne.mockResolvedValue({
        chatId: '120363@g.us',
        direction: 'incoming',
        author: '628111@c.us',
      });

      projector.applyMessageEditQueued('s1', {
        messageId: 'M1',
        chatId: '120363@g.us',
        body: 'forged',
        fromMe: false,
        author: '628222@c.us',
      } as never);
      await settle();
      await settle();

      expect(messageRepository.update).not.toHaveBeenCalled();
    });

    it('applies a reaction to a message a REST send stored under the other dialect of the chat id', async () => {
      messageRepository.findOne.mockResolvedValue({ chatId: '628@s.whatsapp.net', direction: 'outgoing' });

      projector.applyReactionQueued('s1', {
        messageId: 'M1',
        chatId: '628@c.us',
        senderId: '628@c.us',
        reaction: '👍',
      });
      await settle();
      await settle();

      expect(eventsGateway.emitMessageReaction).toHaveBeenCalledTimes(1);
    });

    it('drops a reaction that names a message of another chat', async () => {
      messageRepository.findOne.mockResolvedValue({ chatId: '120363@g.us', direction: 'incoming' });

      projector.applyReactionQueued('s1', { messageId: 'M1', chatId: 'c1@c.us', senderId: '628@c.us', reaction: '👍' });
      await settle();
      await settle();

      expect(messageRepository.update).not.toHaveBeenCalled();
      expect(eventsGateway.emitMessageReaction).not.toHaveBeenCalled();
    });
  });

  describe('applyReactionQueued', () => {
    it('ignores a reaction with no target message id instead of querying for one', async () => {
      // findOne DROPS an undefined condition rather than matching nothing, so reaching the repository
      // with a blank id would load an arbitrary row and clobber its reactions.
      projector.applyReactionQueued('s1', { messageId: '', reaction: '👍' } as never);

      await settle();
      await settle();

      expect(messageRepository.findOne).not.toHaveBeenCalled();
    });

    it('still notifies consumers when the reacted message has no stored row', async () => {
      // Same contract as handleMessageRevoked: the stored copy is best-effort, but message.reaction is
      // a declared webhook event and the dashboard stream is the point of it. A row is absent whenever
      // the message was never persisted — an ephemeral message under STORE_EPHEMERAL_MESSAGES=false,
      // or one that arrived before the session went live.
      messageRepository.findOne.mockResolvedValue(null);

      projector.applyReactionQueued('s1', {
        messageId: 'WA1',
        chatId: 'c1@c.us',
        senderId: '628@c.us',
        reaction: '👍',
      });

      await settle();
      await settle();

      expect(webhookService.dispatch).toHaveBeenCalledWith('s1', 'message.reaction', expect.anything());
      expect(eventsGateway.emitMessageReaction).toHaveBeenCalledTimes(1);
    });

    it('omits the reactions snapshot when there is no stored row to compute it from', async () => {
      // `reactions` is the post-apply snapshot of EVERY reaction on the message, and consumers replace
      // their copy with it. Without the row that snapshot is unknowable, and sending this one reaction
      // as if it were the whole set would tell them the other senders had withdrawn theirs. Absent
      // means "we hold no copy", which is the truth.
      messageRepository.findOne.mockResolvedValue(null);

      projector.applyReactionQueued('s1', {
        messageId: 'WA1',
        chatId: 'c1@c.us',
        senderId: '628@c.us',
        reaction: '👍',
      });

      await settle();
      await settle();

      const payload = dispatchPayload(webhookService.dispatch);
      expect(payload).not.toHaveProperty('reactions');
      expect(payload).toMatchObject({ messageId: 'WA1', senderId: '628@c.us', reaction: '👍' });
    });

    it('still carries the full snapshot, and still writes it, when the row IS there', async () => {
      // The other half of the branch above: making the snapshot conditional must not make it optional
      // in the case that has always produced it. A prior sender's reaction survives in the map.
      messageRepository.findOne.mockResolvedValue({ chatId: 'c1@c.us', metadata: { reactions: { '627@c.us': '❤️' } } });

      projector.applyReactionQueued('s1', {
        messageId: 'WA1',
        chatId: 'c1@c.us',
        senderId: '628@c.us',
        reaction: '👍',
      });

      await settle();
      await settle();

      const payload = dispatchPayload(webhookService.dispatch);
      expect(payload.reactions).toEqual({ '627@c.us': '❤️', '628@c.us': '👍' });
      expect(messageRepository.update).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 's1',
          waMessageId: 'WA1',
          type: Not('revoked'),
          metadata: expect.anything() as unknown,
        }),
        { metadata: { reactions: { '627@c.us': '❤️', '628@c.us': '👍' } } },
      );
    });
  });

  describe('handleMessageRevoked', () => {
    it('still notifies consumers when flagging the stored row fails', async () => {
      // The row may not exist at all, so the DB write is best-effort — but the webhook and the
      // dashboard stream are the whole point of the event and must not be lost with it.
      messageRepository.update.mockRejectedValue(new Error('db down'));

      projector.handleMessageRevoked('s1', engine, { id: 'REV1' } as never);
      await settle();

      expect(webhookService.dispatch).toHaveBeenCalledWith('s1', 'message.revoked', expect.anything());
      expect(eventsGateway.emitMessageRevoked).toHaveBeenCalledTimes(1);
    });

    it('flags the ORIGINAL message id, not the revocation notification', async () => {
      // On whatsapp-web.js `id` is the revocation notice and never matches a stored row; `revokedId`
      // carries the deleted message. Matching on the wrong one silently flags nothing.
      projector.handleMessageRevoked('s1', engine, { id: 'NOTICE', revokedId: 'ORIGINAL' } as never);
      await settle();

      expect(messageRepository.update).toHaveBeenCalledWith(
        { sessionId: 's1', waMessageId: 'ORIGINAL' },
        expect.objectContaining({ type: 'revoked' }),
      );
    });

    it('keeps an edit that is still being written from following it', async () => {
      Object.assign(eventsGateway, { emitMessageEdited: jest.fn() });
      let written!: (result: { affected: number }) => void;
      messageRepository.update.mockReturnValueOnce(new Promise(resolve => (written = resolve)));
      projector.applyMessageEditQueued('s1', { messageId: 'M1', chatId: 'c1@c.us', body: 'a fix' } as never);
      await settle();
      expect(messageRepository.update).toHaveBeenCalledTimes(1);

      projector.handleMessageRevoked('s1', engine, { id: 'M1', chatId: 'c1@c.us' } as never);
      written({ affected: 1 });
      await settle();
      await settle();

      expect(webhookService.dispatch.mock.calls.map(([, event]: [string, string]) => event)).toEqual([
        'message.revoked',
      ]);
    });

    describe('when the engine says who made the revoke', () => {
      const revoke = { id: 'M1', revokedId: 'M1', chatId: 'c1@c.us' } as never;
      const row = (fields: Record<string, unknown>): void => {
        messageRepository.findOne.mockResolvedValue({ chatId: 'c1@c.us', direction: 'incoming', ...fields });
      };

      it('drops a revoke the counterparty made of a message the account sent', async () => {
        // WhatsApp clients ignore it, and Baileys hands it over unchecked, so the stored row must not follow.
        row({ direction: 'outgoing' });

        projector.handleMessageRevoked('s1', engine, revoke, { fromMe: false });
        await settle();

        expect(messageRepository.update).not.toHaveBeenCalled();
        expect(webhookService.dispatch).not.toHaveBeenCalled();
        expect(eventsGateway.emitMessageRevoked).not.toHaveBeenCalled();
      });

      it.each([
        ['the counterparty of its own message', { direction: 'incoming' }, false],
        ['the account from its phone of its own message', { direction: 'outgoing' }, true],
      ])('applies a revoke made by %s', async (_who, fields, fromMe) => {
        row(fields);

        projector.handleMessageRevoked('s1', engine, revoke, { fromMe });
        await settle();

        expect(messageRepository.update).toHaveBeenCalledWith(
          { sessionId: 's1', waMessageId: 'M1' },
          expect.objectContaining({ type: 'revoked' }),
        );
        expect(eventsGateway.emitMessageRevoked).toHaveBeenCalledTimes(1);
      });

      it('applies the account deleting, from its phone, a message a REST send stored under the other dialect', async () => {
        row({ chatId: 'c1@s.whatsapp.net', direction: 'outgoing' });

        projector.handleMessageRevoked('s1', engine, revoke, { fromMe: true });
        await settle();

        expect(eventsGateway.emitMessageRevoked).toHaveBeenCalledTimes(1);
      });

      it('drops a revoke that names a message of another chat', async () => {
        row({ chatId: '120363@g.us' });

        projector.handleMessageRevoked('s1', engine, revoke, { fromMe: false });
        await settle();

        expect(messageRepository.update).not.toHaveBeenCalled();
        expect(eventsGateway.emitMessageRevoked).not.toHaveBeenCalled();
      });

      it('still applies a group admin deleting a message the account sent', async () => {
        row({ chatId: '120363@g.us', direction: 'outgoing' });

        projector.handleMessageRevoked('s1', engine, { id: 'M1', revokedId: 'M1', chatId: '120363@g.us' } as never, {
          fromMe: false,
        });
        await settle();

        expect(eventsGateway.emitMessageRevoked).toHaveBeenCalledTimes(1);
      });

      describe('in a group, by a member the roster shows is no admin', () => {
        const groupRevoke = { id: 'M1', revokedId: 'M1', chatId: '120363@g.us' } as never;
        const member = { fromMe: false, participant: '628333@c.us', admin: false };

        it.each([
          ['a message the account sent', { direction: 'outgoing' }],
          ['another member message', { author: '628111@c.us' }],
        ])('drops the delete of %s', async (_what, fields) => {
          row({ chatId: '120363@g.us', ...fields });

          projector.handleMessageRevoked('s1', engine, groupRevoke, member);
          await settle();

          expect(messageRepository.update).not.toHaveBeenCalled();
          expect(eventsGateway.emitMessageRevoked).not.toHaveBeenCalled();
        });

        it('applies the delete of their own message', async () => {
          row({ chatId: '120363@g.us', author: '628333@c.us' });

          projector.handleMessageRevoked('s1', engine, groupRevoke, member);
          await settle();

          expect(eventsGateway.emitMessageRevoked).toHaveBeenCalledTimes(1);
        });

        // With no row to judge the delete it is announced at once, while an edit waits for a request that stores it.
        it.each([
          ['told after the delete of another member', '628111@c.us', { author: '628111@c.us' }, member, true],
          ['told after it when only the row names its author', undefined, { author: '628111@c.us' }, member, true],
          [
            'told after it when a message hook gave the row another author',
            undefined,
            {
              author: '628333@c.us',
              engineRef: { chatId: '120363@g.us', direction: 'incoming', author: '628111@c.us' },
            },
            member,
            true,
          ],
          ['told after it when no row was stored', '628111@c.us', undefined, member, true],
          ['not told after the delete of its author', '628333@c.us', { author: '628333@c.us' }, member, false],
          [
            'not told after the delete of an admin',
            '628111@c.us',
            { author: '628111@c.us' },
            { ...member, admin: true },
            false,
          ],
        ])('has an edit that waited %s', async (_what, editedBy, fields, actor, told) => {
          Object.assign(eventsGateway, { emitMessageEdited: jest.fn() });
          let stored!: () => void;
          const request = new Promise<void>(resolve => (stored = resolve));
          projector.enqueueMessageMutation('s1', 'M1', () => request);
          projector.applyMessageEditQueued('s1', {
            messageId: 'M1',
            chatId: '120363@g.us',
            body: 'a fix',
            fromMe: false,
            author: editedBy,
          } as never);
          projector.handleMessageRevoked('s1', engine, groupRevoke, actor);
          await settle();
          if (fields) row({ chatId: '120363@g.us', ...fields });
          stored();
          await settle();
          await settle();

          expect(webhookService.dispatch.mock.calls.map(([, event]: [string, string]) => event)).toEqual(
            told ? ['message.revoked', 'message.edited'] : ['message.revoked'],
          );
        });
      });

      it('applies a revoke of a message nothing stored, as it always did', async () => {
        messageRepository.findOne.mockResolvedValue(null);

        projector.handleMessageRevoked('s1', engine, revoke, { fromMe: false });
        await settle();

        expect(eventsGateway.emitMessageRevoked).toHaveBeenCalledTimes(1);
      });

      it('writes and announces nothing when the engine is retired while the row is read', async () => {
        let answer!: () => void;
        messageRepository.findOne.mockReturnValue(
          new Promise(resolve => (answer = () => resolve({ chatId: 'c1@c.us', direction: 'incoming' }))),
        );

        projector.handleMessageRevoked('s1', engine, revoke, { fromMe: false });
        await settle();
        engines.delete('s1');
        answer();
        await settle();

        expect(messageRepository.update).not.toHaveBeenCalled();
        expect(webhookService.dispatch).not.toHaveBeenCalled();
        expect(eventsGateway.emitMessageRevoked).not.toHaveBeenCalled();
      });
    });

    it('ignores an event from an engine that no longer owns the session', async () => {
      projector.handleMessageRevoked('s1', {} as IWhatsAppEngine, { id: 'REV1' } as never);
      await settle();

      expect(messageRepository.update).not.toHaveBeenCalled();
      expect(webhookService.dispatch).not.toHaveBeenCalled();
    });
  });

  describe('persistHistoryMessages', () => {
    it('updates plugin indexes after a history revoke without dispatching live events', async () => {
      const row = {
        id: 'db-id',
        waMessageId: 'WA1',
        chatId: 'c1@c.us',
        direction: MessageDirection.INCOMING,
        type: 'revoked',
        body: '',
        metadata: null,
        timestamp: 1_700_000_000,
      };
      messageRepository.find
        .mockResolvedValueOnce([
          { waMessageId: 'WA1', type: 'text', chatId: 'c1@c.us', direction: MessageDirection.INCOMING },
        ])
        .mockResolvedValueOnce([row]);
      const builder = {
        insert: jest.fn().mockReturnThis(),
        values: jest.fn().mockReturnThis(),
        orIgnore: jest.fn().mockReturnThis(),
        execute: jest.fn().mockResolvedValue({}),
      };
      Object.assign(messageRepository, { createQueryBuilder: jest.fn().mockReturnValue(builder) });
      hookManager.execute.mockRejectedValueOnce(new Error('index unavailable'));
      const result = await projector.persistHistoryMessages('s1', engine, [
        historyMessage({ type: 'revoked', fromMe: false, body: '' }),
      ]);
      await settle();
      expect(result).toEqual([expect.objectContaining({ id: 'WA1', type: 'revoked', body: '' })]);
      expect(hookManager.execute).toHaveBeenCalledWith(
        'message:persisted',
        { sessionId: 's1', message: row },
        { sessionId: 's1', source: 'SessionService' },
      );
      expect(webhookService.dispatch).not.toHaveBeenCalled();
      expect(eventsGateway.emitMessage).not.toHaveBeenCalled();
    });

    it('skips rows that cannot become a valid message row, and queries nothing when none survive', async () => {
      await projector.persistHistoryMessages('s1', engine, [
        historyMessage({ id: '' }), // no id -> cannot de-dup
        historyMessage({ isStatusBroadcast: true }), // a story, not a chat
        historyMessage({ chatId: '' }), // chatId is NOT NULL
        historyMessage({ from: '' }), // from is NOT NULL
        historyMessage({ to: '' }), // to is NOT NULL
      ]);

      expect(messageRepository.find).not.toHaveBeenCalled();
    });

    it('carries the survivors of a mixed batch through to the de-dup query', async () => {
      // Answer the de-dup query with the survivor already present, so the assertion stays on the
      // filter rather than dragging the insert builder into a test about which rows qualify.
      messageRepository.find.mockResolvedValue([{ waMessageId: 'GOOD' }]);

      await projector.persistHistoryMessages('s1', engine, [
        historyMessage({ id: 'GOOD' }),
        historyMessage({ id: 'BAD', from: '' }),
      ]);

      expect(messageRepository.find).toHaveBeenCalledTimes(1);
      expect(dedupIds(messageRepository.find)).toEqual(['GOOD']);
    });

    it('de-duplicates repeated ids within one batch', async () => {
      messageRepository.find.mockResolvedValue([{ waMessageId: 'DUP' }]);

      await projector.persistHistoryMessages('s1', engine, [
        historyMessage({ id: 'DUP' }),
        historyMessage({ id: 'DUP' }),
      ]);

      expect(dedupIds(messageRepository.find)).toEqual(['DUP']);
    });

    it('checks old history for revocation without reinserting content outside retention', async () => {
      const prev = process.env.MESSAGE_RETENTION_DAYS;
      process.env.MESSAGE_RETENTION_DAYS = '30';
      try {
        messageRepository.find.mockResolvedValue([{ waMessageId: 'NEW' }]);
        const nowSec = Math.floor(Date.now() / 1000);

        await projector.persistHistoryMessages('s1', engine, [
          historyMessage({ id: 'OLD', timestamp: nowSec - 31 * 86_400 }),
          historyMessage({ id: 'NEW', timestamp: nowSec - 29 * 86_400 }),
        ]);

        expect(dedupIds(messageRepository.find)).toEqual(['OLD', 'NEW']);
        expect(messageRepository.create).not.toHaveBeenCalled();
      } finally {
        if (prev === undefined) delete process.env.MESSAGE_RETENTION_DAYS;
        else process.env.MESSAGE_RETENTION_DAYS = prev;
      }
    });
  });
});

// Separate top-level suite: handleInboundMessage's stale-engine fence and its isStatusBroadcast
// early return (message-projector.service.ts:114-119) were previously exercised only indirectly
// through session.service.spec.ts. Uses the TestingModule idiom (mirrors session.service.spec.ts)
// rather than the direct-construction style above, so the full DI surface (ConfigService,
// SessionLidResolver) is wired the same way production does.
describe('MessageProjector (inbound projection)', () => {
  let projector: MessageProjector;
  // Changes a mocked write refused are kept by the projector: none outlives its test.
  afterEach(() => projector?.settleParkedChanges(0));
  let engines: EngineRegistry;
  let messageRepository: Record<'create' | 'insert' | 'findOne' | 'findOneBy' | 'update', jest.Mock>;
  let sessionRepository: { update: jest.Mock; findOne: jest.Mock };
  let eventsGateway: {
    emitMessage: jest.Mock;
    emitMessageSent: jest.Mock;
    emitMessageAck: jest.Mock;
    emitMessageRevoked: jest.Mock;
  };
  let webhookService: { dispatch: jest.Mock };
  let hookManager: { execute: jest.Mock };
  let statusStore: { ingest: jest.Mock };
  let lidResolver: { resolveSenderPhone: jest.Mock };
  let chatMediaArchive: { archive: jest.Mock };
  let automationRules: { evaluateInbound: jest.Mock };

  const SESSION_ID = 'session-1';

  /** A distinct object per test: EngineRegistry compares engine IDENTITY, not shape. */
  const makeEngine = (): IWhatsAppEngine => ({}) as IWhatsAppEngine;

  const makeIncoming = (overrides: Partial<IncomingMessage> = {}): IncomingMessage => ({
    id: 'wamid.1',
    chatId: '15550001111@c.us',
    from: '15550001111@c.us',
    to: 'me',
    body: 'hello',
    type: 'text',
    timestamp: 1_700_000_000,
    fromMe: false,
    isGroup: false,
    kind: 'individual',
    ...overrides,
  });

  beforeEach(async () => {
    messageRepository = {
      create: jest.fn((row: unknown) => row),
      insert: jest.fn().mockResolvedValue({ identifiers: [{ id: 1 }], generatedMaps: [{}] }),
      findOne: jest.fn().mockResolvedValue(null),
      findOneBy: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockResolvedValue(undefined),
    };
    sessionRepository = { update: jest.fn().mockResolvedValue(undefined), findOne: jest.fn().mockResolvedValue(null) };
    eventsGateway = {
      emitMessage: jest.fn(),
      emitMessageSent: jest.fn(),
      emitMessageAck: jest.fn(),
      emitMessageRevoked: jest.fn(),
    };
    webhookService = { dispatch: jest.fn() };
    // Mirrors the real HookManager contract (hook-manager.service.ts `execute`/`runHandlers`): resolves
    // `{ continue, data }`, passing `data` through unchanged when no hooks are registered — exactly
    // this unit test's environment. `mockResolvedValue(undefined)` would make handleInboundMessage's
    // `.then(({ data }) => ...)` destructure throw, silently short-circuiting every path below the hook
    // call via its trailing `.catch(err => this.logger.error(...))` — every assertion past that point
    // would then fail for a reason unrelated to the behaviour under test.
    hookManager = { execute: jest.fn((_event: string, data: unknown) => Promise.resolve({ continue: true, data })) };
    statusStore = { ingest: jest.fn().mockResolvedValue({ row: {}, created: false }) };
    lidResolver = { resolveSenderPhone: jest.fn().mockResolvedValue(null) };
    chatMediaArchive = { archive: jest.fn().mockResolvedValue(null) };
    automationRules = { evaluateInbound: jest.fn().mockResolvedValue(undefined) };
    // A row a test puts under the id is no row that a request for a file wrote, which a repeat asks for by `engineRef`.
    const rows = Object.assign(Object.create(messageRepository) as typeof messageRepository, {
      findOne: (options: { where: object }): unknown =>
        'engineRef' in options.where ? Promise.resolve(null) : messageRepository.findOne(options),
    });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MessageProjector,
        // Real EngineRegistry, not a mock: the liveness fences under test are exactly its
        // identity semantics. Mirrors session.service.spec.ts.
        EngineRegistry,
        { provide: getRepositoryToken(Message, 'data'), useValue: rows },
        { provide: getRepositoryToken(Session, 'data'), useValue: sessionRepository },
        { provide: EventsGateway, useValue: eventsGateway },
        { provide: WebhookService, useValue: webhookService },
        { provide: HookManager, useValue: hookManager },
        { provide: StatusStoreService, useValue: statusStore },
        { provide: SessionLidResolver, useValue: lidResolver },
        { provide: ConfigService, useValue: { get: jest.fn() } },
        { provide: ChatMediaArchiveService, useValue: chatMediaArchive },
        { provide: AutomationRulesService, useValue: automationRules },
      ],
    }).compile();

    projector = module.get<MessageProjector>(MessageProjector);
    engines = module.get<EngineRegistry>(EngineRegistry);
  });

  describe('handleInboundMessage', () => {
    it('drops the message when the engine is no longer the live one for the session', () => {
      const retired = makeEngine();
      const current = makeEngine();
      engines.set(SESSION_ID, current);

      projector.handleInboundMessage(SESSION_ID, retired, makeIncoming());

      // The fence returns before ANY side effect, including the fire-and-forget lastActiveAt
      // update and the message:received hook call themselves — both are invoked synchronously
      // (their own resolution is async, but the call into the mock is not), so asserting on them
      // here, without awaiting the microtask queue, is what actually exercises the fence: the
      // persist/dispatch/emit assertions below would hold regardless of this fence, since nothing
      // downstream of a promise `.then()` can run before this synchronous block finishes.
      expect(sessionRepository.update).not.toHaveBeenCalled();
      expect(hookManager.execute).not.toHaveBeenCalled();
      expect(messageRepository.insert).not.toHaveBeenCalled();
      expect(eventsGateway.emitMessage).not.toHaveBeenCalled();
      expect(webhookService.dispatch).not.toHaveBeenCalled();
    });

    // docs/06 promises both on the webhook, the websocket event and the stored row, whichever side sent the message.
    it.each([
      ['message.received', false],
      ['message.sent', true],
    ])('carries album and hdCopyOf to the %s webhook, websocket event and row', async (event, fromMe) => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);
      const message = makeIncoming({ fromMe, type: 'image', album: { id: 'HEADER', index: 1 }, hdCopyOf: 'STANDARD' });

      if (fromMe) projector.handleOwnSendEcho(SESSION_ID, engine, message);
      else projector.handleInboundMessage(SESSION_ID, engine, message);
      await new Promise(resolve => setImmediate(resolve));

      const marks = { album: { id: 'HEADER', index: 1 }, hdCopyOf: 'STANDARD' };
      expect(webhookService.dispatch).toHaveBeenCalledWith(SESSION_ID, event, expect.objectContaining(marks));
      const socket = fromMe ? eventsGateway.emitMessageSent : eventsGateway.emitMessage;
      expect(socket).toHaveBeenCalledWith(SESSION_ID, expect.objectContaining(marks));
      expect(messageRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({ metadata: expect.objectContaining(marks) as unknown }),
      );
    });

    // handleInboundMessage (:114-140) has no `fromMe` gate of its own — only handleOwnSendEcho
    // (:328-334) drops a non-fromMe event. In production this method is wired to the engine's
    // inbound-only `message`/`onMessage` callback (session-engine-event-wiring.ts:102), which by
    // contract never delivers a fromMe echo (the comment at :329-331 spells out why: message_create
    // is the only event that fires for those). But nothing inside handleInboundMessage itself enforces
    // that contract — a fromMe message handed to it is still projected as an ordinary inbound row,
    // just tagged OUTGOING (:255). Pinning this down protects the refactor from silently adding (or
    // removing) a fromMe drop that does not exist today.
    it('has no fromMe gate: a fromMe event on the inbound path is still persisted, tagged OUTGOING', async () => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);

      projector.handleInboundMessage(SESSION_ID, engine, makeIncoming({ fromMe: true }));
      // The projection continues on a promise chain; let the microtask queue drain.
      await new Promise(resolve => setImmediate(resolve));

      expect(messageRepository.insert).toHaveBeenCalledTimes(1);
      expect(messageRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({ direction: MessageDirection.OUTGOING }),
      );
      expect(eventsGateway.emitMessage).toHaveBeenCalledTimes(1);
    });

    it.each([
      { hooks: false, edited: false, expected: true },
      { hooks: true, edited: false, expected: undefined },
      { hooks: false, edited: true, expected: undefined },
    ])('projects the ordinary image hint with hooks=$hooks, edited=$edited', async ({ hooks, edited, expected }) => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);
      Object.assign(hookManager, { hasHooks: () => hooks });
      const image = makeIncoming({
        type: 'image',
        ordinaryImageEligible: true,
        originalBody: edited ? 'before' : undefined,
      });
      projector.handleInboundMessage(SESSION_ID, engine, image);
      await settle();
      expect(dispatchPayload(webhookService.dispatch).ordinaryImageEligible).toBe(expected);
      const calls = eventsGateway.emitMessage.mock.calls as Array<[string, IncomingMessage]>;
      expect(calls[0][1].ordinaryImageEligible).toBe(expected);
    });

    it('persists, broadcasts and dispatches a normal inbound message', async () => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);

      projector.handleInboundMessage(SESSION_ID, engine, makeIncoming());
      // The projection continues on a promise chain; let the microtask queue drain.
      await new Promise(resolve => setImmediate(resolve));

      expect(messageRepository.insert).toHaveBeenCalledTimes(1);
      // Pinned to the exact event name and args dispatchInboundMessage passes
      // (message-projector.service.ts:321,323), matching the assertion style
      // session.service.spec.ts uses for the same call sites — a bare call-count assertion would
      // stay green even if the event name flipped to 'message.sent' or the wrong payload was sent.
      expect(eventsGateway.emitMessage).toHaveBeenCalledWith(SESSION_ID, expect.anything());
      expect(webhookService.dispatch).toHaveBeenCalledWith(SESSION_ID, 'message.received', expect.anything());
      expect(sessionRepository.update).toHaveBeenCalledTimes(1);
      // Pins the ternary at message-projector.service.ts:255: a genuinely inbound message (fromMe:
      // false) must be tagged INCOMING, not just "not OUTGOING".
      expect(messageRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({ direction: MessageDirection.INCOMING }),
      );
    });

    it('carries the forwarded marker of a received message to the webhook and the websocket, and stores none of it', async () => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);

      projector.handleInboundMessage(SESSION_ID, engine, makeIncoming({ isForwarded: true, forwardingScore: 3 }));
      await new Promise(resolve => setImmediate(resolve));

      const marker = expect.objectContaining({ isForwarded: true, forwardingScore: 3 }) as unknown;
      expect(webhookService.dispatch).toHaveBeenCalledWith(SESSION_ID, 'message.received', marker);
      expect(eventsGateway.emitMessage).toHaveBeenCalledWith(SESSION_ID, marker);
      expect(messageRepository.create).toHaveBeenCalledWith(expect.not.objectContaining({ isForwarded: true }));
    });

    it('announces a message delivered already deleted without its forwarded marker', async () => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);

      projector.handleInboundMessage(
        SESSION_ID,
        engine,
        makeIncoming({ type: 'revoked', body: '', isForwarded: true, forwardingScore: 3 }),
      );
      await new Promise(resolve => setImmediate(resolve));

      const payload = dispatchPayload(webhookService.dispatch);
      expect(payload).toMatchObject({ type: 'revoked', body: '' });
      expect(payload).not.toHaveProperty('isForwarded');
      expect(payload).not.toHaveProperty('forwardingScore');
      const [, emitted] = eventsGateway.emitMessage.mock.calls[0] as [string, Record<string, unknown>];
      expect(emitted).not.toHaveProperty('isForwarded');
      expect(emitted).not.toHaveProperty('forwardingScore');
    });

    const aboutTheMessage: Array<[string, Partial<IncomingMessage>]> = [
      [
        'the ad attribution',
        { adReferral: { sourceType: 'ad', sourceId: '120000000000000001', ctwaClid: 'ExampleClickId' } },
      ],
      ['the AI flag', { isAiGenerated: true }],
    ];

    it.each(aboutTheMessage)('carries %s of a received message to webhook, websocket and row', async (_what, field) => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);

      projector.handleInboundMessage(SESSION_ID, engine, makeIncoming(field));
      await new Promise(resolve => setImmediate(resolve));

      const marker = expect.objectContaining(field) as unknown;
      expect(webhookService.dispatch).toHaveBeenCalledWith(SESSION_ID, 'message.received', marker);
      expect(eventsGateway.emitMessage).toHaveBeenCalledWith(SESSION_ID, marker);
      expect(messageRepository.create).toHaveBeenCalledWith(expect.objectContaining({ metadata: marker }));
    });

    // docs/06 says a message of the account itself carries them too, so a consumer reads fromMe.
    it.each(aboutTheMessage)(
      'carries %s of an own message to message.sent, websocket and row',
      async (_what, field) => {
        const engine = makeEngine();
        engines.set(SESSION_ID, engine);

        projector.handleOwnSendEcho(SESSION_ID, engine, makeIncoming({ fromMe: true, ...field }));
        await new Promise(resolve => setImmediate(resolve));

        const marker = expect.objectContaining(field) as unknown;
        expect(webhookService.dispatch).toHaveBeenCalledWith(SESSION_ID, 'message.sent', marker);
        expect(eventsGateway.emitMessageSent).toHaveBeenCalledWith(SESSION_ID, marker);
        expect(messageRepository.create).toHaveBeenCalledWith(
          expect.objectContaining({ direction: MessageDirection.OUTGOING, metadata: marker }),
        );
      },
    );

    it.each(aboutTheMessage)('announces a message delivered already deleted without %s', async (_what, field) => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);

      projector.handleInboundMessage(SESSION_ID, engine, makeIncoming({ type: 'revoked', body: '', ...field }));
      await new Promise(resolve => setImmediate(resolve));

      const [name] = Object.keys(field);
      expect(dispatchPayload(webhookService.dispatch)).not.toHaveProperty(name);
      const [, emitted] = eventsGateway.emitMessage.mock.calls[0] as [string, Record<string, unknown>];
      expect(emitted).not.toHaveProperty(name);
    });

    // HookManager threads any defined `data`, so a handler returning `data: null` ("I consumed it")
    // or an object that is not a message reaches the projector. It must still record and dispatch
    // the engine's message, not throw and erase it.
    it.each([
      ['null', null],
      ['a primitive', 'consumed'],
      ['an object without the message identity', {}],
    ])('still persists and dispatches the message when a hook returns %s', async (_label, data) => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);
      hookManager.execute.mockResolvedValueOnce({ continue: true, data });
      const incoming = makeIncoming();

      projector.handleInboundMessage(SESSION_ID, engine, incoming);
      await new Promise(resolve => setImmediate(resolve));

      expect(messageRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({ waMessageId: incoming.id, chatId: incoming.chatId }),
      );
      expect(webhookService.dispatch).toHaveBeenCalledWith(SESSION_ID, 'message.received', incoming);
      expect(eventsGateway.emitMessage).toHaveBeenCalledWith(SESSION_ID, incoming);
    });

    it('lets HookManager skip a handler result that is not a message', async () => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);

      projector.handleInboundMessage(SESSION_ID, engine, makeIncoming());
      await new Promise(resolve => setImmediate(resolve));

      const [, , options] = hookManager.execute.mock.calls[0] as [string, unknown, { accept: (d: unknown) => boolean }];
      expect(options.accept(null)).toBe(false);
      expect(options.accept('consumed')).toBe(false);
      expect(options.accept({})).toBe(false);
      expect(options.accept({ id: 'm', chatId: 'c@c.us' })).toBe(true);
    });

    it('keeps a rewritten message a hook returns', async () => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);
      const rewritten = { ...makeIncoming(), body: '[redacted]' };
      hookManager.execute.mockResolvedValueOnce({ continue: true, data: rewritten });

      projector.handleInboundMessage(SESSION_ID, engine, makeIncoming());
      await new Promise(resolve => setImmediate(resolve));

      expect(webhookService.dispatch).toHaveBeenCalledWith(SESSION_ID, 'message.received', rewritten);
    });

    it('exposes the message its hook chain carries, rewrites included, until the row is written', async () => {
      // A handler that replies to the message runs before the insert, so the reply's quote preview
      // has no row to read. The chain's copy stands in, and must be the redacted one when an earlier
      // handler rewrote it: the quote is stored next to the rewritten row.
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);
      const seen: unknown[] = [];
      hookManager.execute.mockImplementationOnce(
        (_event: string, data: IncomingMessage, options: { accept: (d: unknown) => boolean }) => {
          seen.push(projector.inFlightInbound(SESSION_ID, 'wamid.1'));
          const rewritten = { ...data, body: '[redacted]' };
          options.accept(rewritten);
          seen.push(projector.inFlightInbound(SESSION_ID, 'wamid.1'));
          return Promise.resolve({ continue: true, data: rewritten });
        },
      );
      let finishInsert: () => void = () => undefined;
      messageRepository.insert.mockImplementationOnce(
        () =>
          new Promise(resolve => {
            finishInsert = () => resolve({ identifiers: [{ id: 1 }], generatedMaps: [{}] });
          }),
      );

      projector.handleInboundMessage(SESSION_ID, engine, makeIncoming());
      await new Promise(resolve => setImmediate(resolve));

      expect(seen).toEqual([
        expect.objectContaining({ chatId: '15550001111@c.us', body: 'hello' }),
        expect.objectContaining({ chatId: '15550001111@c.us', body: '[redacted]' }),
      ]);
      // Still in flight while the insert is pending: a reply the handler did not await lands here.
      expect(projector.inFlightInbound(SESSION_ID, 'wamid.1')).toMatchObject({ body: '[redacted]' });

      finishInsert();
      await new Promise(resolve => setImmediate(resolve));

      expect(projector.inFlightInbound(SESSION_ID, 'wamid.1')).toBeUndefined();
      expect(projector.inFlightInbound('other-session', 'wamid.1')).toBeUndefined();
    });

    it('lends a quote no map picture, which is the body of a location on whatsapp-web.js', async () => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);
      hookManager.execute.mockImplementationOnce(() => new Promise(() => undefined));

      projector.handleInboundMessage(SESSION_ID, engine, makeIncoming({ type: 'location', body: '/9j/4AAQSkZJRg==' }));
      await settle();

      expect(projector.inFlightInbound(SESSION_ID, 'wamid.1')).toEqual({ chatId: '15550001111@c.us', body: '' });
    });

    it('lends no text to a quote once the message is revoked before its row is written', async () => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);
      hookManager.execute.mockImplementationOnce(() => new Promise(() => undefined));

      projector.handleInboundMessage(SESSION_ID, engine, makeIncoming());
      await settle();
      projector.handleMessageRevoked(SESSION_ID, engine, { id: 'wamid.1' } as never);

      expect(projector.inFlightInbound(SESSION_ID, 'wamid.1')).toEqual({ chatId: '15550001111@c.us', body: '' });
    });

    // The row is inserted only after the message:received chain, so a revoke or edit landing while
    // it runs updates nothing, and the insert would then write the content the sender took back.
    describe('a revoke or edit that lands while message:received is still running', () => {
      let releaseHook: () => void;
      const received = async (engine: IWhatsAppEngine): Promise<void> => {
        const gate = new Promise<void>(resolve => (releaseHook = resolve));
        hookManager.execute.mockImplementationOnce(async (_event: string, data: unknown) => {
          await gate;
          return { continue: true, data };
        });
        projector.handleInboundMessage(SESSION_ID, engine, makeIncoming());
        await new Promise(resolve => setImmediate(resolve));
      };
      const drain = async (): Promise<void> => {
        for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
      };
      /** The update calls issued after the row was inserted, as [where, change]. */
      const updatesAfterInsert = (): unknown[] => {
        const insertedAt = messageRepository.insert.mock.invocationCallOrder[0];
        return messageRepository.update.mock.calls.filter(
          (_call, i) => messageRepository.update.mock.invocationCallOrder[i] > insertedAt,
        );
      };
      const where = { sessionId: SESSION_ID, waMessageId: 'wamid.1' };
      const revokedPatch = { body: '', type: 'revoked', metadata: null, mediaPath: null, mediaMimetype: null };

      beforeEach(() => {
        Object.assign(eventsGateway, { emitMessageEdited: jest.fn() });
      });

      it('empties the row once it is written', async () => {
        const engine = makeEngine();
        engines.set(SESSION_ID, engine);
        await received(engine);

        projector.handleMessageRevoked(SESSION_ID, engine, { id: 'wamid.1', body: '', type: 'revoked' } as never);
        await drain();
        expect(messageRepository.update).toHaveBeenCalledWith(where, revokedPatch);
        expect(webhookService.dispatch).toHaveBeenCalledWith(SESSION_ID, 'message.revoked', expect.anything());
        releaseHook();
        await drain();

        expect(messageRepository.insert).toHaveBeenCalledTimes(1);
        expect(updatesAfterInsert()).toEqual([[insertedRow, revokedPatch]]);
      });

      it('writes the latest edit onto the row once it is written', async () => {
        const engine = makeEngine();
        engines.set(SESSION_ID, engine);
        await received(engine);

        projector.applyMessageEditQueued(SESSION_ID, { messageId: 'wamid.1', body: 'first fix' } as never);
        projector.applyMessageEditQueued(SESSION_ID, { messageId: 'wamid.1', body: 'second fix' } as never);
        await drain();
        releaseHook();
        await drain();

        expect(updatesAfterInsert()).toEqual([
          [{ ...insertedRow, type: Not('revoked'), body: Or(Not('second fix'), IsNull()) }, { body: 'second fix' }],
        ]);
        expect(webhookService.dispatch).toHaveBeenCalledWith(SESSION_ID, 'message.edited', expect.anything());
      });

      it('keeps an edit from another chat out of the message while its row is not written', async () => {
        const engine = makeEngine();
        engines.set(SESSION_ID, engine);
        await received(engine);

        projector.applyMessageEditQueued(SESSION_ID, {
          messageId: 'wamid.1',
          body: 'FORGED',
          chatId: '15559998888@c.us',
          fromMe: false,
        } as never);
        await drain();
        releaseHook();
        await drain();

        expect(messageRepository.insert).toHaveBeenCalledTimes(1);
        expect(updatesAfterInsert()).toEqual([]);
        expect(webhookService.dispatch).not.toHaveBeenCalledWith(
          SESSION_ID,
          'message.received',
          expect.objectContaining({ body: 'FORGED' }),
        );
        // Nor is it announced as an edit of a message the consumer has not been given yet.
        expect(webhookService.dispatch).not.toHaveBeenCalledWith(SESSION_ID, 'message.edited', expect.anything());
      });

      it('keeps an edit that claims to come from the account out of a message the counterparty sent', async () => {
        const engine = makeEngine();
        engines.set(SESSION_ID, engine);
        await received(engine);

        projector.applyMessageEditQueued(SESSION_ID, {
          messageId: 'wamid.1',
          body: 'FORGED',
          chatId: '15550001111@c.us',
          fromMe: true,
        } as never);
        await drain();
        releaseHook();
        await drain();

        expect(updatesAfterInsert()).toEqual([]);
      });

      // An id names one message: a repeat of it from another chat, emitted while the first is still in its
      // hook chain, must not take the chat the entry is judged by.
      it('keeps the chat of the first delivery of an id when a repeat names another chat', async () => {
        const engine = makeEngine();
        engines.set(SESSION_ID, engine);
        await received(engine);
        // The repeat is emitted and its insert is out, so its entry is still the shared one when the change
        // that names its chat arrives.
        let finishRepeat: () => void = () => undefined;
        messageRepository.insert.mockImplementationOnce(
          () =>
            new Promise(resolve => {
              finishRepeat = () => resolve({ identifiers: [{ id: 1 }], generatedMaps: [{}] });
            }),
        );

        projector.handleInboundMessage(
          SESSION_ID,
          engine,
          makeIncoming({ chatId: '15559998888@c.us', from: '15559998888@c.us' }),
        );
        await drain();
        projector.applyMessageEditQueued(SESSION_ID, {
          messageId: 'wamid.1',
          body: 'FORGED',
          chatId: '15559998888@c.us',
          fromMe: false,
        } as never);
        await drain();
        releaseHook();
        await drain();
        finishRepeat();
        await drain();

        // What the first delivery is stored and announced with: not the text aimed through the repeat.
        const bodies = messageRepository.insert.mock.calls.map(([row]) => (row as { body: string }).body);
        expect(bodies).not.toContain('FORGED');
        const announced = (webhookService.dispatch.mock.calls as Array<[string, string, { body?: string }]>)
          .filter(([, event]) => event === 'message.received')
          .map(([, , payload]) => payload.body);
        expect(announced).not.toContain('FORGED');
      });

      it("keeps another member's edit out of a group message while its row is not written", async () => {
        const engine = makeEngine();
        engines.set(SESSION_ID, engine);
        const group = '120363000000000001@g.us';
        const gate = new Promise<void>(resolve => (releaseHook = resolve));
        hookManager.execute.mockImplementationOnce(async (_event: string, data: unknown) => {
          await gate;
          return { continue: true, data };
        });
        projector.handleInboundMessage(
          SESSION_ID,
          engine,
          makeIncoming({ chatId: group, from: group, isGroup: true, kind: 'group', author: '39900313301142@lid' }),
        );
        await new Promise(resolve => setImmediate(resolve));

        projector.applyMessageEditQueued(SESSION_ID, {
          messageId: 'wamid.1',
          body: 'genuine edit',
          chatId: group,
          fromMe: false,
          author: '39900313301142@lid',
        } as never);
        // The latest recorded edit is the one written, so a forged one that was kept would win.
        projector.applyMessageEditQueued(SESSION_ID, {
          messageId: 'wamid.1',
          body: 'FORGED',
          chatId: group,
          fromMe: false,
          author: '195700218425410@lid',
        } as never);
        await drain();
        releaseHook();
        await drain();

        expect(updatesAfterInsert()).toEqual([
          [{ ...insertedRow, type: Not('revoked'), body: Or(Not('genuine edit'), IsNull()) }, { body: 'genuine edit' }],
        ]);
      });

      it('keeps a reaction from another chat out of the message while its row is not written', async () => {
        const engine = makeEngine();
        engines.set(SESSION_ID, engine);
        await received(engine);

        const storeReactions = jest.spyOn(
          projector as unknown as { storeReactions: () => Promise<void> },
          'storeReactions',
        );
        projector.applyReactionQueued(SESSION_ID, {
          messageId: 'wamid.1',
          chatId: '15559998888@c.us',
          reaction: 'X',
          senderId: '15559998888@c.us',
        });
        await drain();
        releaseHook();
        await drain();

        expect(storeReactions).not.toHaveBeenCalled();
      });

      it('lets a revoke win over an edit', async () => {
        const engine = makeEngine();
        engines.set(SESSION_ID, engine);
        await received(engine);

        projector.handleMessageRevoked(SESSION_ID, engine, { id: 'wamid.1' } as never);
        projector.applyMessageEditQueued(SESSION_ID, { messageId: 'wamid.1', body: 'late fix' } as never);
        await drain();
        releaseHook();
        await drain();

        expect(updatesAfterInsert()).toEqual([[insertedRow, revokedPatch]]);
      });

      // The REST delete names the chat its caller addressed: a message still arriving under another chat
      // is not the one deleted, whichever id it carries.
      it('does not take back a message arriving under another chat than the REST delete names', async () => {
        const engine = makeEngine();
        engines.set(SESSION_ID, engine);
        await received(engine);

        await projector.recordRevoke(SESSION_ID, 'wamid.1', { kind: 'revoke', chatId: '15559998888@c.us' });
        releaseHook();
        await drain();

        expect(messageRepository.insert).toHaveBeenCalledWith(expect.objectContaining({ body: 'hello', type: 'text' }));
        expect(updatesAfterInsert()).toEqual([]);
      });

      it('takes back a message arriving under the chat the REST delete names', async () => {
        const engine = makeEngine();
        engines.set(SESSION_ID, engine);
        await received(engine);

        await projector.recordRevoke(SESSION_ID, 'wamid.1', { kind: 'revoke', chatId: '15550001111@c.us' });
        releaseHook();
        await drain();

        expect(updatesAfterInsert()).toEqual([[insertedRow, revokedPatch]]);
      });

      it('does not give a message arriving under another chat the body of a REST edit that names a chat', async () => {
        const engine = makeEngine();
        engines.set(SESSION_ID, engine);
        await received(engine);

        await projector.recordOutboundMessageEdit(SESSION_ID, 'wamid.1', 'edited', {
          kind: 'edit',
          chatId: '15559998888@c.us',
          fromMe: true,
        });
        releaseHook();
        await drain();

        expect(messageRepository.insert).toHaveBeenCalledWith(expect.objectContaining({ body: 'hello' }));
        expect(updatesAfterInsert()).toEqual([]);
      });

      it('changes nothing after the insert when no revoke or edit arrived', async () => {
        const engine = makeEngine();
        engines.set(SESSION_ID, engine);
        await received(engine);
        releaseHook();
        await drain();

        expect(messageRepository.insert).toHaveBeenCalledTimes(1);
        expect(updatesAfterInsert()).toEqual([]);
      });
    });

    it('routes a status broadcast to the status store instead of the message table', async () => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);

      projector.handleInboundMessage(SESSION_ID, engine, makeIncoming({ isStatusBroadcast: true }));
      await new Promise(resolve => setImmediate(resolve));

      expect(statusStore.ingest).toHaveBeenCalledTimes(1);
      expect(messageRepository.insert).not.toHaveBeenCalled();
    });

    describe('chat-media archiving', () => {
      it('hands the persisted row to the archive', async () => {
        const engine = makeEngine();
        engines.set(SESSION_ID, engine);

        projector.handleInboundMessage(SESSION_ID, engine, makeIncoming());
        await new Promise(resolve => setImmediate(resolve));

        // The row, not the engine message: the archive updates by row id, which only the
        // persisted entity carries.
        expect(chatMediaArchive.archive).toHaveBeenCalledWith(
          expect.objectContaining({ sessionId: SESSION_ID, chatId: '15550001111@c.us' }),
        );
      });

      it('does not archive when the insert never landed', async () => {
        const engine = makeEngine();
        engines.set(SESSION_ID, engine);
        // A non-transient, non-unique failure: the row has no id, so there is nothing to point at a file.
        messageRepository.insert.mockRejectedValueOnce(new Error('SQLITE_BUSY'));

        projector.handleInboundMessage(SESSION_ID, engine, makeIncoming());
        await new Promise(resolve => setImmediate(resolve));

        expect(chatMediaArchive.archive).not.toHaveBeenCalled();
        // Fail-open is unchanged: a real message is still dispatched when the insert fails.
        expect(webhookService.dispatch).toHaveBeenCalledWith(SESSION_ID, 'message.received', expect.anything());
      });

      it('keeps delivering when archiving rejects — storage must never break the receive path', async () => {
        const engine = makeEngine();
        engines.set(SESSION_ID, engine);
        chatMediaArchive.archive.mockRejectedValueOnce(new Error('bucket unreachable'));

        projector.handleInboundMessage(SESSION_ID, engine, makeIncoming());
        await new Promise(resolve => setImmediate(resolve));

        expect(webhookService.dispatch).toHaveBeenCalledWith(SESSION_ID, 'message.received', expect.anything());
        expect(eventsGateway.emitMessage).toHaveBeenCalledWith(SESSION_ID, expect.anything());
      });
    });

    describe('automation rules', () => {
      it('hands the dispatched message to the rule evaluator', async () => {
        const engine = makeEngine();
        engines.set(SESSION_ID, engine);

        projector.handleInboundMessage(SESSION_ID, engine, makeIncoming());
        await new Promise(resolve => setImmediate(resolve));

        // The hook-final message, same object the webhook dispatch gets — rule conditions must see
        // exactly what a filtered message.received webhook would have seen.
        expect(automationRules.evaluateInbound).toHaveBeenCalledWith(
          SESSION_ID,
          expect.objectContaining({ chatId: '15550001111@c.us' }),
        );
      });

      it('keeps delivering when rule evaluation rejects — a broken rule must never break the receive path', async () => {
        const engine = makeEngine();
        engines.set(SESSION_ID, engine);
        automationRules.evaluateInbound.mockRejectedValueOnce(new Error('rules table gone'));

        projector.handleInboundMessage(SESSION_ID, engine, makeIncoming());
        await new Promise(resolve => setImmediate(resolve));

        expect(webhookService.dispatch).toHaveBeenCalledWith(SESSION_ID, 'message.received', expect.anything());
        expect(eventsGateway.emitMessage).toHaveBeenCalledWith(SESSION_ID, expect.anything());
      });
    });
  });

  describe('a revoked message', () => {
    const where = { sessionId: SESSION_ID, waMessageId: 'wamid.1' };
    const revokedPatch = { body: '', type: 'revoked', metadata: null, mediaPath: null, mediaMimetype: null };
    const flush = async (): Promise<void> => {
      for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
    };

    beforeEach(() => {
      Object.assign(eventsGateway, { emitMessageReaction: jest.fn(), emitMessageEdited: jest.fn() });
    });

    it('keeps nothing of the content and hands the cleared row to message:persisted', async () => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);
      const cleared = { id: 7, ...where, ...revokedPatch };
      messageRepository.update.mockResolvedValueOnce({ affected: 1 });
      messageRepository.findOne.mockResolvedValueOnce(cleared);

      projector.handleMessageRevoked(SESSION_ID, engine, { id: 'NOTIF', revokedId: 'wamid.1' } as never);
      await flush();

      expect(messageRepository.update).toHaveBeenCalledWith(where, revokedPatch);
      expect(hookManager.execute).toHaveBeenCalledWith(
        'message:persisted',
        { sessionId: SESSION_ID, message: cleared },
        expect.anything(),
      );
      expect(webhookService.dispatch).toHaveBeenCalledWith(SESSION_ID, 'message.revoked', expect.anything());
    });

    it('does not announce a row that was never stored', async () => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);
      messageRepository.update.mockResolvedValueOnce({ affected: 0 });

      projector.handleMessageRevoked(SESSION_ID, engine, { id: 'wamid.1' } as never);
      await flush();

      expect(hookManager.execute).not.toHaveBeenCalledWith('message:persisted', expect.anything(), expect.anything());
    });

    it('lands after a reaction queued before it, so the reaction cannot write content back', async () => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);
      messageRepository.findOne.mockResolvedValue({ ...where, metadata: { media: { data: 'AAAA' } } });

      projector.applyReactionQueued(SESSION_ID, { messageId: 'wamid.1', senderId: 'x@c.us', reaction: 'ok' } as never);
      projector.handleMessageRevoked(SESSION_ID, engine, { id: 'wamid.1' } as never);
      await flush();

      expect(messageRepository.update.mock.calls.at(-1)).toEqual([where, revokedPatch]);
    });

    it('takes no reaction that arrives after the revoke, and announces it without a snapshot', async () => {
      const revoked = { ...where, ...revokedPatch };
      messageRepository.findOne.mockImplementation(({ where: w }: { where: { type?: unknown } }) =>
        Promise.resolve(w.type ? null : revoked),
      );

      projector.applyReactionQueued(SESSION_ID, { messageId: 'wamid.1', senderId: 'x@c.us', reaction: 'ok' } as never);
      await flush();

      expect(messageRepository.update).not.toHaveBeenCalled();
      expect(dispatchPayload(webhookService.dispatch)).not.toHaveProperty('reactions');
    });

    it('never takes an edit, inbound or outbound', async () => {
      projector.applyMessageEditQueued(SESSION_ID, { messageId: 'wamid.1', body: 'late' } as never);
      await projector.recordOutboundMessageEdit(SESSION_ID, 'wamid.1', 'later');
      await flush();

      const guarded = { ...where, type: Not('revoked') };
      // The inbound edit names no chat, so with no row read it claims none: only a row no hook moved, or the row of
      // an API send delivered to another chat than its caller addressed.
      expect(messageRepository.update).toHaveBeenCalledWith(
        {
          ...guarded,
          engineRef: expect.objectContaining({ _type: 'raw' }) as unknown,
          body: Or(Not('late'), IsNull()),
        },
        { body: 'late' },
      );
      expect(messageRepository.update).toHaveBeenCalledWith(
        { ...guarded, body: Or(Not('later'), IsNull()) },
        { body: 'later' },
      );
    });

    // The table holds one row per id, which may be another chat's message. The engines refuse a REST call
    // that names a chat the message is not in, but they judge their own copy, not this row.
    describe('a REST call that names a chat', () => {
      const own = '15550001111@c.us';
      const other = '15559998888@c.us';

      it('leaves a row of another chat alone when it deletes', async () => {
        messageRepository.findOne.mockResolvedValue({ chatId: other, direction: 'incoming' });

        await projector.recordRevoke(SESSION_ID, 'wamid.1', { kind: 'revoke', chatId: own });

        expect(messageRepository.update).not.toHaveBeenCalled();
      });

      it('clears the row of the chat it names when it deletes', async () => {
        messageRepository.findOne.mockResolvedValue({ chatId: own, direction: 'incoming' });

        await projector.recordRevoke(SESSION_ID, 'wamid.1', { kind: 'revoke', chatId: own });

        expect(messageRepository.update).toHaveBeenCalledWith(where, revokedPatch);
      });

      it('clears a row stored under the other dialect of the chat it names', async () => {
        messageRepository.findOne.mockResolvedValue({ chatId: '15550001111@s.whatsapp.net', direction: 'outgoing' });

        await projector.recordRevoke(SESSION_ID, 'wamid.1', { kind: 'revoke', chatId: own });

        expect(messageRepository.update).toHaveBeenCalledWith(where, revokedPatch);
      });

      it('leaves a row of another chat alone when it edits', async () => {
        messageRepository.findOne.mockResolvedValue({ chatId: other, direction: 'outgoing' });

        await projector.recordOutboundMessageEdit(SESSION_ID, 'wamid.1', 'edited', {
          kind: 'edit',
          chatId: own,
          fromMe: true,
        });

        expect(messageRepository.update).not.toHaveBeenCalled();
      });

      it('leaves a received message alone when it edits, as only the own messages can be', async () => {
        messageRepository.findOne.mockResolvedValue({ chatId: own, direction: 'incoming' });

        await projector.recordOutboundMessageEdit(SESSION_ID, 'wamid.1', 'edited', {
          kind: 'edit',
          chatId: own,
          fromMe: true,
        });

        expect(messageRepository.update).not.toHaveBeenCalled();
      });

      it('writes the edit onto the row of the chat it names', async () => {
        messageRepository.findOne.mockResolvedValue({ chatId: own, direction: 'outgoing' });

        await projector.recordOutboundMessageEdit(SESSION_ID, 'wamid.1', 'edited', {
          kind: 'edit',
          chatId: own,
          fromMe: true,
        });

        expect(messageRepository.update).toHaveBeenCalledWith(
          { ...where, type: Not('revoked'), body: Or(Not('edited'), IsNull()) },
          { body: 'edited' },
        );
      });
    });

    it('clears nothing when the engine gives no message id', async () => {
      await projector.recordRevoke(SESSION_ID, '');

      expect(messageRepository.update).not.toHaveBeenCalled();
    });

    it('resolves the REST revoke even when the write fails', async () => {
      messageRepository.update.mockRejectedValueOnce(new Error('db down'));

      await expect(projector.recordRevoke(SESSION_ID, 'wamid.1')).resolves.toBeUndefined();
    });
  });

  // Hook chains for different messages finish in any order. A slow chain for one message must not let
  // a later message of the same chat be stored and announced first.
  describe('commit order within a chat', () => {
    const flush = async (): Promise<void> => {
      for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
    };
    /** Holds each message's message:received / message:sent chain until the test releases it by id. */
    const holdHooks = (): Map<string, (fail?: boolean) => void> => {
      const release = new Map<string, (fail?: boolean) => void>();
      hookManager.execute.mockImplementation((event: string, data: IncomingMessage) => {
        if (event !== 'message:received' && event !== 'message:sent') return Promise.resolve({ continue: true, data });
        return new Promise((resolve, reject) =>
          release.set(data.id, fail => (fail ? reject(new Error('hook blew up')) : resolve({ continue: true, data }))),
        );
      });
      return release;
    };
    const inserted = (): unknown[] =>
      messageRepository.insert.mock.calls.map(([row]) => (row as { waMessageId: string }).waMessageId);
    const dispatched = (): unknown[] =>
      webhookService.dispatch.mock.calls.map(([, event, payload]) => `${event}:${(payload as { id: string }).id}`);
    const chatA = '15550001111@c.us';

    it('stores and dispatches in arrival order when a later hook finishes first', async () => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);
      const release = holdHooks();

      projector.handleInboundMessage(SESSION_ID, engine, makeIncoming({ id: 'A', chatId: chatA }));
      projector.handleInboundMessage(SESSION_ID, engine, makeIncoming({ id: 'B', chatId: chatA }));
      await flush();
      // Both chains started: hooks still run concurrently.
      expect(hookManager.execute).toHaveBeenCalledTimes(2);

      release.get('B')!();
      await flush();
      expect(inserted()).toEqual([]);

      release.get('A')!();
      await flush();
      expect(inserted()).toEqual(['A', 'B']);
      expect(dispatched()).toEqual(['message.received:A', 'message.received:B']);
      expect(eventsGateway.emitMessage.mock.calls.map(([, m]) => (m as { id: string }).id)).toEqual(['A', 'B']);
    });

    it('does not hold back another chat', async () => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);
      const release = holdHooks();

      projector.handleInboundMessage(SESSION_ID, engine, makeIncoming({ id: 'A', chatId: chatA }));
      projector.handleInboundMessage(SESSION_ID, engine, makeIncoming({ id: 'C', chatId: '15550002222@c.us' }));
      await flush();
      release.get('C')!();
      await flush();

      expect(inserted()).toEqual(['C']);
    });

    it('still commits a later message when an earlier hook chain fails', async () => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);
      const release = holdHooks();

      projector.handleInboundMessage(SESSION_ID, engine, makeIncoming({ id: 'A', chatId: chatA }));
      projector.handleInboundMessage(SESSION_ID, engine, makeIncoming({ id: 'B', chatId: chatA }));
      await flush();
      release.get('A')!(true);
      release.get('B')!();
      await flush();

      expect(inserted()).toEqual(['B']);
      expect(dispatched()).toEqual(['message.received:B']);
    });

    it('drops queued messages once the engine is retired', async () => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);
      const release = holdHooks();

      projector.handleInboundMessage(SESSION_ID, engine, makeIncoming({ id: 'A', chatId: chatA }));
      projector.handleInboundMessage(SESSION_ID, engine, makeIncoming({ id: 'B', chatId: chatA }));
      await flush();
      release.get('B')!();
      await flush();
      engines.set(SESSION_ID, makeEngine());
      release.get('A')!();
      await flush();

      expect(inserted()).toEqual([]);
      expect(dispatched()).toEqual([]);
    });

    it('applies a revoke that lands while a message waits for its turn', async () => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);
      const release = holdHooks();

      projector.handleInboundMessage(SESSION_ID, engine, makeIncoming({ id: 'A', chatId: chatA }));
      projector.handleInboundMessage(SESSION_ID, engine, makeIncoming({ id: 'B', chatId: chatA }));
      await flush();
      release.get('B')!();
      await flush();
      projector.handleMessageRevoked(SESSION_ID, engine, { id: 'B' } as never);
      release.get('A')!();
      await flush();

      const insertedB = messageRepository.insert.mock.invocationCallOrder[1];
      const afterB = messageRepository.update.mock.calls.filter(
        (_call, i) => messageRepository.update.mock.invocationCallOrder[i] > insertedB,
      );
      expect(afterB).toEqual([[insertedRow, expect.objectContaining({ type: 'revoked' })]]);
      // message.revoked already went out: B is not announced with the content its sender deleted.
      expect(dispatched()).toEqual(['message.revoked:B', 'message.received:A']);
      expect(eventsGateway.emitMessage.mock.calls.map(([, m]) => (m as { id: string }).id)).toEqual(['A']);
      expect(automationRules.evaluateInbound.mock.calls.map(([, m]) => (m as { id: string }).id)).toEqual(['A']);
    });

    it.each([false, true])('clears a poll deleted for me while queued (fromMe=%s)', async fromMe => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);
      const release = holdHooks();

      projector.handleInboundMessage(SESSION_ID, engine, makeIncoming({ id: 'A', chatId: chatA }));
      const b = makeIncoming({
        id: 'B',
        chatId: chatA,
        body: 'secret',
        type: 'poll',
        fromMe,
        quotedMessage: { id: 'Q', body: 'quoted' },
        poll: { name: 'secret', options: ['private choice'], allowMultipleAnswers: false },
      });
      if (fromMe) projector.handleOwnSendEcho(SESSION_ID, engine, b);
      else projector.handleInboundMessage(SESSION_ID, engine, b);
      await flush();
      release.get('B')!();
      await flush();
      // The REST delete-for-me: no engine revoke event follows, so no message.revoked went out.
      void projector.recordRevoke(SESSION_ID, 'B');
      release.get('A')!();
      await flush();

      expect(dispatched()).toEqual(['message.received:A', `${fromMe ? 'message.sent' : 'message.received'}:B`]);
      const announcedB = (webhookService.dispatch.mock.calls as unknown[][]).at(-1)![2] as Record<string, unknown>;
      expect(announcedB).toMatchObject({ id: 'B', body: '', type: 'revoked' });
      expect(announcedB).not.toHaveProperty('quotedMessage');
      expect(announcedB).not.toHaveProperty('poll');
      expect(fromMe ? eventsGateway.emitMessageSent : eventsGateway.emitMessage).toHaveBeenLastCalledWith(
        SESSION_ID,
        announcedB,
      );
      if (!fromMe) expect(automationRules.evaluateInbound).toHaveBeenLastCalledWith(SESSION_ID, announcedB);
    });

    it('announces a message edited while it waits for its turn with the edited body', async () => {
      Object.assign(eventsGateway, { emitMessageEdited: jest.fn() });
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);
      const release = holdHooks();

      projector.handleInboundMessage(SESSION_ID, engine, makeIncoming({ id: 'A', chatId: chatA }));
      projector.handleInboundMessage(SESSION_ID, engine, makeIncoming({ id: 'B', chatId: chatA, body: 'typo' }));
      await flush();
      release.get('B')!();
      await flush();
      projector.applyMessageEditQueued(SESSION_ID, { messageId: 'B', body: 'fixed' } as never);
      release.get('A')!();
      await flush();

      expect(webhookService.dispatch).toHaveBeenCalledWith(
        SESSION_ID,
        'message.received',
        expect.objectContaining({ id: 'B', body: 'fixed' }),
      );
      expect(eventsGateway.emitMessage).toHaveBeenLastCalledWith(
        SESSION_ID,
        expect.objectContaining({ body: 'fixed' }),
      );
    });

    it('orders an own-send echo after an earlier inbound message of the same chat', async () => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);
      const release = holdHooks();

      projector.handleInboundMessage(SESSION_ID, engine, makeIncoming({ id: 'A', chatId: chatA }));
      projector.handleOwnSendEcho(SESSION_ID, engine, makeIncoming({ id: 'S', chatId: chatA, fromMe: true }));
      await flush();
      release.get('S')!();
      await flush();
      expect(inserted()).toEqual([]);

      release.get('A')!();
      await flush();
      expect(inserted()).toEqual(['A', 'S']);
      expect(dispatched()).toEqual(['message.received:A', 'message.sent:S']);
    });

    describe('a change to an own-send echo that waits behind an earlier message', () => {
      /** Echo S is ready but queued behind inbound A; `change` runs while S has no row yet. */
      const echoWaitingBehindA = async (): Promise<{ engine: IWhatsAppEngine; releaseA: () => void }> => {
        const engine = makeEngine();
        engines.set(SESSION_ID, engine);
        const release = holdHooks();
        projector.handleInboundMessage(SESSION_ID, engine, makeIncoming({ id: 'A', chatId: chatA }));
        projector.handleOwnSendEcho(SESSION_ID, engine, makeIncoming({ id: 'S', chatId: chatA, fromMe: true }));
        await flush();
        release.get('S')!();
        await flush();
        return { engine, releaseA: () => release.get('A')!() };
      };
      /** The update calls issued after S was inserted, as [where, change]. */
      const updatesAfterS = (): unknown[] => {
        const insertedS = messageRepository.insert.mock.invocationCallOrder[inserted().indexOf('S')];
        return messageRepository.update.mock.calls.filter(
          (_call, i) => messageRepository.update.mock.invocationCallOrder[i] > insertedS,
        );
      };

      beforeEach(() => {
        Object.assign(eventsGateway, { emitMessageEdited: jest.fn() });
        messageRepository.update.mockResolvedValue({ affected: 0 });
      });

      it('empties the echo row once it is written', async () => {
        const { engine, releaseA } = await echoWaitingBehindA();
        projector.handleMessageRevoked(SESSION_ID, engine, { id: 'S' } as never);
        releaseA();
        await flush();

        expect(inserted()).toEqual(['A', 'S']);
        expect(updatesAfterS()).toEqual([[insertedRow, expect.objectContaining({ body: '', type: 'revoked' })]]);
        expect(dispatched()).toEqual(['message.revoked:S', 'message.received:A']);
        expect(eventsGateway.emitMessageSent).not.toHaveBeenCalled();
      });

      it('writes an edit onto the echo row once it is written', async () => {
        const { releaseA } = await echoWaitingBehindA();
        projector.applyMessageEditQueued(SESSION_ID, { messageId: 'S', body: 'fixed' } as never);
        releaseA();
        await flush();

        expect(updatesAfterS()).toEqual([
          [{ ...insertedRow, type: Not('revoked'), body: Or(Not('fixed'), IsNull()) }, { body: 'fixed' }],
        ]);
        expect(webhookService.dispatch).toHaveBeenCalledWith(
          SESSION_ID,
          'message.sent',
          expect.objectContaining({ id: 'S', body: 'fixed' }),
        );
      });

      it('advances the echo row to the furthest ack that arrived before it was written', async () => {
        const { engine, releaseA } = await echoWaitingBehindA();
        projector.handleMessageAck(SESSION_ID, engine, 'S', 'read');
        projector.handleMessageAck(SESSION_ID, engine, 'S', 'delivered');
        releaseA();
        await flush();

        expect(updatesAfterS()).toEqual([[expect.objectContaining(insertedRow), { status: MessageStatus.READ }]]);
      });

      it('empties the echo row when the REST delete lands before it is written', async () => {
        const { releaseA } = await echoWaitingBehindA();
        void projector.recordRevoke(SESSION_ID, 'S');
        releaseA();
        await flush();

        expect(updatesAfterS()).toEqual([[insertedRow, expect.objectContaining({ body: '', type: 'revoked' })]]);
        expect(webhookService.dispatch).toHaveBeenCalledWith(
          SESSION_ID,
          'message.sent',
          expect.objectContaining({ id: 'S', body: '', type: 'revoked' }),
        );
      });

      it('writes a REST edit onto the echo row once it is written', async () => {
        const { releaseA } = await echoWaitingBehindA();
        void projector.recordOutboundMessageEdit(SESSION_ID, 'S', 'fixed');
        releaseA();
        await flush();

        expect(updatesAfterS()).toEqual([
          [{ ...insertedRow, type: Not('revoked'), body: Or(Not('fixed'), IsNull()) }, { body: 'fixed' }],
        ]);
      });

      it('stores reactions that arrived before the row, without announcing them again', async () => {
        const emitMessageReaction = jest.fn();
        Object.assign(eventsGateway, { emitMessageReaction });
        const stored = { metadata: { keep: 1, reactions: { 'y@c.us': 'hi' } } };
        messageRepository.findOne.mockImplementation(() => Promise.resolve(inserted().includes('S') ? stored : null));
        const { releaseA } = await echoWaitingBehindA();
        projector.applyReactionQueued(SESSION_ID, { messageId: 'S', senderId: 'x@c.us', reaction: 'ok' } as never);
        projector.applyReactionQueued(SESSION_ID, { messageId: 'S', senderId: 'y@c.us', reaction: '' } as never);
        messageRepository.update.mockImplementation(() =>
          Promise.resolve({ affected: inserted().includes('S') ? 1 : 0 }),
        );
        releaseA();
        await flush();

        expect(updatesAfterS()).toEqual([
          [
            expect.objectContaining({ ...insertedRow, type: Not('revoked'), metadata: expect.anything() as unknown }),
            { metadata: { keep: 1, reactions: { 'x@c.us': 'ok' } } },
          ],
        ]);
        expect(emitMessageReaction).toHaveBeenCalledTimes(2);
      });
    });
  });

  // One transient insert failure (lock contention, a dropped connection, a pool timeout) used to lose
  // the row for good: the engine delivers each message once, and nothing retried the insert.
  describe('a transient insert failure', () => {
    const busy = (): Error => Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
    const dup = (): Error => Object.assign(new Error('UNIQUE constraint failed'), { code: 'SQLITE_CONSTRAINT_UNIQUE' });
    const flush = async (): Promise<void> => {
      for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
    };
    const persistedHooks = (): unknown[] => hookManager.execute.mock.calls.filter(([e]) => e === 'message:persisted');
    const received = (): unknown[] => webhookService.dispatch.mock.calls.filter(([, e]) => e === 'message.received');

    beforeEach(() => jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] }));
    afterEach(() => jest.useRealTimers());

    const receive = async (engine: IWhatsAppEngine): Promise<void> => {
      projector.handleInboundMessage(SESSION_ID, engine, makeIncoming());
      await flush();
    };

    it('retries the insert once and persists the row', async () => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);
      messageRepository.insert.mockRejectedValueOnce(busy());

      await receive(engine);
      expect(messageRepository.insert).toHaveBeenCalledTimes(1);
      expect(received()).toHaveLength(0);
      await jest.advanceTimersByTimeAsync(PERSIST_RETRY_DELAY_MS);
      await flush();

      expect(messageRepository.insert).toHaveBeenCalledTimes(2);
      expect(persistedHooks()).toHaveLength(1);
      expect(received()).toHaveLength(1);
      expect(chatMediaArchive.archive).toHaveBeenCalledTimes(1);
    });

    it('dispatches fail-open without the row hook when the retry fails too', async () => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);
      messageRepository.insert.mockRejectedValueOnce(busy()).mockRejectedValueOnce(busy());

      await receive(engine);
      await jest.advanceTimersByTimeAsync(PERSIST_RETRY_DELAY_MS);
      await flush();

      expect(messageRepository.insert).toHaveBeenCalledTimes(2);
      expect(persistedHooks()).toHaveLength(0);
      expect(received()).toHaveLength(1);
      expect(chatMediaArchive.archive).not.toHaveBeenCalled();
    });

    it('does not retry a duplicate: a re-fire is still dropped', async () => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);
      messageRepository.insert.mockRejectedValueOnce(dup());

      await receive(engine);
      await jest.advanceTimersByTimeAsync(PERSIST_RETRY_DELAY_MS);
      await flush();

      expect(messageRepository.insert).toHaveBeenCalledTimes(1);
      expect(received()).toHaveLength(0);
    });

    it('still dispatches when the retry hits the row its first attempt may have committed', async () => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);
      messageRepository.insert.mockRejectedValueOnce(busy()).mockRejectedValueOnce(dup());

      await receive(engine);
      await jest.advanceTimersByTimeAsync(PERSIST_RETRY_DELAY_MS);
      await flush();

      expect(messageRepository.insert).toHaveBeenCalledTimes(2);
      expect(persistedHooks()).toHaveLength(0);
      expect(received()).toHaveLength(1);
    });

    it('reports nothing for a duplicate of the retry, which may be the message itself', async () => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);
      messageRepository.insert.mockRejectedValueOnce(busy()).mockRejectedValueOnce(dup());
      messageRepository.findOne.mockResolvedValue({ chatId: 'other@c.us', direction: 'incoming', author: null });

      const receipt = projector.handleInboundMessage(SESSION_ID, engine, makeIncoming());
      await flush();
      await jest.advanceTimersByTimeAsync(PERSIST_RETRY_DELAY_MS);
      await flush();

      await expect(receipt?.settled).resolves.toBeUndefined();
      expect(messageRepository.findOne).toHaveBeenCalledTimes(1);
      expect(messageRepository.findOne).toHaveBeenCalledWith(
        expect.objectContaining({ where: { sessionId: SESSION_ID, waMessageId: 'wamid.1', type: 'revoked' } }),
      );
      expect(received()).toHaveLength(1);
    });

    it('still clears that row when a revoke landed while its hook chain ran', async () => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);
      messageRepository.insert.mockRejectedValueOnce(busy()).mockRejectedValueOnce(dup());
      // The row the retry lost to, as the judging read finds it: the first attempt's own.
      messageRepository.findOne.mockResolvedValue({ ...lostTo, chatId: '15550001111@c.us', direction: 'incoming' });
      let releaseHook!: () => void;
      hookManager.execute.mockImplementationOnce(async (_event: string, data: unknown) => {
        await new Promise<void>(resolve => (releaseHook = resolve));
        return { continue: true, data };
      });

      await receive(engine);
      projector.handleMessageRevoked(SESSION_ID, engine, { id: 'wamid.1' } as never);
      releaseHook();
      await flush();
      await jest.advanceTimersByTimeAsync(PERSIST_RETRY_DELAY_MS);
      await flush();

      const retriedAt = messageRepository.insert.mock.invocationCallOrder[1];
      const afterRetry = messageRepository.update.mock.calls.filter(
        (_call, i) => messageRepository.update.mock.invocationCallOrder[i] > retriedAt,
      );
      expect(afterRetry).toEqual([[lostTo, expect.objectContaining({ body: '', type: 'revoked' })]]);
    });

    it('clears an own-send echo row the same way', async () => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);
      messageRepository.insert.mockRejectedValueOnce(busy()).mockRejectedValueOnce(dup());
      // The row the retry lost to, as the judging read finds it: the first attempt's own.
      messageRepository.findOne.mockResolvedValue({ ...lostTo, chatId: '15550001111@c.us', direction: 'outgoing' });
      let releaseHook!: () => void;
      hookManager.execute.mockImplementationOnce(async (_event: string, data: unknown) => {
        await new Promise<void>(resolve => (releaseHook = resolve));
        return { continue: true, data };
      });

      projector.handleOwnSendEcho(SESSION_ID, engine, makeIncoming({ fromMe: true }));
      await flush();
      projector.handleMessageRevoked(SESSION_ID, engine, { id: 'wamid.1' } as never);
      releaseHook();
      await flush();
      await jest.advanceTimersByTimeAsync(PERSIST_RETRY_DELAY_MS);
      await flush();

      const retriedAt = messageRepository.insert.mock.invocationCallOrder[1];
      const afterRetry = messageRepository.update.mock.calls.filter(
        (_call, i) => messageRepository.update.mock.invocationCallOrder[i] > retriedAt,
      );
      expect(afterRetry).toEqual([[lostTo, expect.objectContaining({ body: '', type: 'revoked' })]]);
    });

    // The retry's duplicate may be the message's own row (its first attempt committed before the error) or
    // the row of another message under a reused id. What was recorded for the message goes only to a row
    // that is it.
    describe('a retry that meets the row of another message', () => {
      const own = '15550001111@c.us';
      const foreign = { chatId: '15559998888@c.us', direction: 'incoming', author: null };
      const same = { chatId: own, direction: 'incoming', author: null };
      let releaseHook!: () => void;

      /** Holds the hook chain, lets `record` reach the message meanwhile, then runs the failing retry. */
      const retried = async (
        record: (engine: IWhatsAppEngine) => void,
        row: Record<string, unknown>,
        echo = false,
      ): Promise<unknown[]> => {
        const engine = makeEngine();
        engines.set(SESSION_ID, engine);
        messageRepository.insert.mockRejectedValueOnce(busy()).mockRejectedValueOnce(dup());
        hookManager.execute.mockImplementationOnce(async (_event: string, data: unknown) => {
          await new Promise<void>(resolve => (releaseHook = resolve));
          return { continue: true, data };
        });
        const incoming = makeIncoming({ fromMe: echo });
        if (echo) projector.handleOwnSendEcho(SESSION_ID, engine, incoming);
        else projector.handleInboundMessage(SESSION_ID, engine, incoming);
        await flush();
        record(engine);
        await flush();
        // The row holding the id appears only now: nothing stored it when the change was recorded.
        messageRepository.findOne.mockResolvedValue(row);
        messageRepository.update.mockClear();
        releaseHook();
        await flush();
        await jest.advanceTimersByTimeAsync(PERSIST_RETRY_DELAY_MS);
        await flush();
        return messageRepository.update.mock.calls as unknown[];
      };

      const changes: Array<[string, (engine: IWhatsAppEngine) => void]> = [
        [
          'a revoke',
          engine =>
            projector.handleMessageRevoked(SESSION_ID, engine, { id: 'wamid.1', chatId: own } as never, {
              fromMe: false,
            }),
        ],
        [
          'an edit',
          () =>
            projector.applyMessageEditQueued(SESSION_ID, {
              messageId: 'wamid.1',
              body: 'late fix',
              chatId: own,
              fromMe: false,
            } as never),
        ],
        ['an ack', engine => projector.handleMessageAck(SESSION_ID, engine, 'wamid.1', 'read')],
        [
          'a reaction',
          () =>
            projector.applyReactionQueued(SESSION_ID, {
              messageId: 'wamid.1',
              chatId: own,
              reaction: 'ok',
              senderId: 'x@c.us',
            }),
        ],
      ];

      it.each(changes)('leaves that row alone when the message was given %s', async (_name, record) => {
        expect(await retried(record, foreign)).toEqual([]);
      });

      it.each(changes)('still writes %s onto the row when it is the message itself', async (_name, record) => {
        expect((await retried(record, same)).length).toBeGreaterThan(0);
      });

      it('leaves the row of another message alone for an own-send echo too', async () => {
        const record = (engine: IWhatsAppEngine): void =>
          projector.handleMessageRevoked(SESSION_ID, engine, { id: 'wamid.1', chatId: own } as never, { fromMe: true });
        expect(await retried(record, foreign, true)).toEqual([]);
      });

      it('writes the echo changes onto the row a REST send stored under the other dialect', async () => {
        const record = (engine: IWhatsAppEngine): void =>
          projector.handleMessageRevoked(SESSION_ID, engine, { id: 'wamid.1', chatId: own } as never, { fromMe: true });
        const row = { chatId: '15550001111@s.whatsapp.net', direction: 'outgoing', author: null };
        expect((await retried(record, row, true)).length).toBeGreaterThan(0);
      });
    });

    it('drops the retry when the engine is retired while it waits', async () => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);
      messageRepository.insert.mockRejectedValueOnce(busy());

      await receive(engine);
      engines.set(SESSION_ID, makeEngine());
      await jest.advanceTimersByTimeAsync(PERSIST_RETRY_DELAY_MS);
      await flush();

      expect(messageRepository.insert).toHaveBeenCalledTimes(1);
      expect(received()).toHaveLength(0);
    });

    it('retries an own-send echo the same way', async () => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);
      messageRepository.insert.mockRejectedValueOnce(busy());

      projector.handleOwnSendEcho(SESSION_ID, engine, makeIncoming({ fromMe: true }));
      await flush();
      await jest.advanceTimersByTimeAsync(PERSIST_RETRY_DELAY_MS);
      await flush();

      expect(messageRepository.insert).toHaveBeenCalledTimes(2);
      expect(persistedHooks()).toHaveLength(1);
      expect(webhookService.dispatch.mock.calls.filter(([, e]) => e === 'message.sent')).toHaveLength(1);
    });
  });

  // The table holds one row per id, so a delivery that reuses the id of a message it holds is refused as a
  // repeat. A re-fire of the same message is a repeat too, and the engine keeps its copy of that one; an id
  // reused from another chat, side or author is not the message the row holds, and the engine is told so.
  describe('a repeat of an id the table already holds', () => {
    const dup = (): Error => Object.assign(new Error('UNIQUE constraint failed'), { code: 'SQLITE_CONSTRAINT_UNIQUE' });
    const flush = async (): Promise<void> => {
      for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
    };
    const received = (): unknown[] => webhookService.dispatch.mock.calls.filter(([, e]) => e === 'message.received');

    /** Hand over a delivery whose insert the table refuses; `row` is what it holds under the id. */
    const repeat = async (
      over: Partial<IncomingMessage>,
      row?: Record<string, unknown> | null | Error,
    ): Promise<unknown> => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);
      messageRepository.insert.mockRejectedValueOnce(dup());
      if (row instanceof Error) messageRepository.findOne.mockRejectedValue(row);
      else if (row !== undefined) messageRepository.findOne.mockResolvedValue(row);
      const receipt = projector.handleInboundMessage(SESSION_ID, engine, makeIncoming(over));
      await flush();
      return receipt?.settled;
    };

    it('reports a conflict when the row is another chat', async () => {
      const outcome = await repeat({}, { chatId: '15550002222@c.us', direction: 'incoming', author: null });

      expect(outcome).toEqual({ conflict: true });
      expect(messageRepository.findOne).toHaveBeenCalledWith(
        expect.objectContaining({ where: { sessionId: SESSION_ID, waMessageId: 'wamid.1' } }),
      );
      expect(received()).toHaveLength(0);
    });

    it('reports a conflict when the row is a message the account sent', async () => {
      const outcome = await repeat({}, { chatId: '15550001111@c.us', direction: 'outgoing', author: null });

      expect(outcome).toEqual({ conflict: true });
      expect(received()).toHaveLength(0);
    });

    it('reports a conflict when the row was written by another member of the group', async () => {
      const outcome = await repeat(
        { chatId: '120363000@g.us', from: '120363000@g.us', isGroup: true, kind: 'group', author: '15550002222@c.us' },
        { chatId: '120363000@g.us', direction: 'incoming', author: '15550003333@c.us' },
      );

      expect(outcome).toEqual({ conflict: true });
    });

    it('reports nothing for a re-fire of the message the row holds', async () => {
      const outcome = await repeat({}, { chatId: '15550001111@c.us', direction: 'incoming', author: null });

      expect(outcome).toBeUndefined();
      expect(received()).toHaveLength(0);
    });

    it('reports nothing for a re-fire of a group message by its own author', async () => {
      const outcome = await repeat(
        { chatId: '120363000@g.us', from: '120363000@g.us', isGroup: true, kind: 'group', author: '15550002222@c.us' },
        { chatId: '120363000@g.us', direction: 'incoming', author: '15550002222@c.us' },
      );

      expect(outcome).toBeUndefined();
    });

    it('reports nothing when the row names the same chat in the other id dialect', async () => {
      const outcome = await repeat(
        { chatId: '15550001111@c.us' },
        { chatId: '15550001111@s.whatsapp.net', direction: 'incoming', author: null },
      );

      expect(outcome).toBeUndefined();
    });

    it('reports a conflict for a LID without a reported pairing to the phone-keyed row', async () => {
      const outcome = await repeat(
        { chatId: '99887766@lid' },
        { chatId: '15550001111@c.us', direction: 'incoming', author: null },
      );

      expect(outcome).toEqual({ conflict: true });
    });

    it('judges the message a hook left, as the row it would have written', async () => {
      hookManager.execute.mockImplementation((_event: string, data: IncomingMessage) =>
        Promise.resolve({ continue: true, data: { ...data, chatId: 'routed@c.us' } }),
      );

      const outcome = await repeat({}, { chatId: 'routed@c.us', direction: 'incoming', author: null });

      expect(outcome).toBeUndefined();
    });

    it.each([
      ['has no row to read', null],
      ['cannot be read', new Error('SQLITE_BUSY: database is locked')],
    ])('reports nothing when the id %s, so the engine keeps its copy', async (_name, row) => {
      const outcome = await repeat({}, row);

      expect(outcome).toBeUndefined();
      expect(received()).toHaveLength(0);
    });

    it('reports nothing for a message whose row landed', async () => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);

      const receipt = projector.handleInboundMessage(SESSION_ID, engine, makeIncoming());
      await flush();

      await expect(receipt?.settled).resolves.toBeUndefined();
      expect(messageRepository.findOne).toHaveBeenCalledTimes(1);
      expect(messageRepository.findOne).toHaveBeenCalledWith(
        expect.objectContaining({ where: { sessionId: SESSION_ID, waMessageId: 'wamid.1', type: 'revoked' } }),
      );
      expect(received()).toHaveLength(1);
    });

    it('answers nothing for a message it never commits', () => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);
      const retired = makeEngine();

      expect(projector.handleInboundMessage(SESSION_ID, retired, makeIncoming())).toBeUndefined();
    });

    it('answers nothing for an ephemeral message it skips', () => {
      process.env.STORE_EPHEMERAL_MESSAGES = 'false';
      try {
        const engine = makeEngine();
        engines.set(SESSION_ID, engine);

        expect(
          projector.handleInboundMessage(SESSION_ID, engine, makeIncoming({ ephemeralDuration: 86400 })),
        ).toBeUndefined();
      } finally {
        delete process.env.STORE_EPHEMERAL_MESSAGES;
      }
    });

    it('settles with nothing when the hook chain fails', async () => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);
      hookManager.execute.mockRejectedValueOnce(new Error('hook exploded'));

      const receipt = projector.handleInboundMessage(SESSION_ID, engine, makeIncoming());
      await flush();

      await expect(receipt?.settled).resolves.toBeUndefined();
      expect(messageRepository.insert).not.toHaveBeenCalled();
    });

    describe('a status post', () => {
      const status = { isStatusBroadcast: true, chatId: 'status@broadcast', from: 'status@broadcast' };

      it('reports a conflict when a message of a chat holds its id', async () => {
        statusStore.ingest.mockResolvedValue({ row: {}, created: true });
        const engine = makeEngine();
        engines.set(SESSION_ID, engine);
        messageRepository.findOne.mockResolvedValue({
          chatId: '15550002222@c.us',
          direction: 'incoming',
          author: null,
        });

        const receipt = projector.handleInboundMessage(
          SESSION_ID,
          engine,
          makeIncoming({ ...status, author: '15550001111@c.us' }),
        );
        await flush();

        await expect(receipt?.settled).resolves.toEqual({ conflict: true });
        expect(statusStore.ingest).toHaveBeenCalledTimes(1);
      });

      it('looks its id up when the outcome is asked for, and once, not for an engine that ignores it', async () => {
        statusStore.ingest.mockResolvedValue({ row: {}, created: true });
        const engine = makeEngine();
        engines.set(SESSION_ID, engine);

        const receipt = projector.handleInboundMessage(
          SESSION_ID,
          engine,
          makeIncoming({ ...status, author: '15550001111@c.us' }),
        );
        await flush();
        expect(statusStore.ingest).toHaveBeenCalledTimes(1);
        expect(messageRepository.findOne).not.toHaveBeenCalled();

        await expect(Promise.all([receipt?.settled, receipt?.settled])).resolves.toEqual([undefined, undefined]);
        expect(messageRepository.findOne).toHaveBeenCalledTimes(1);
      });

      it('reports nothing for a story no message shares an id with', async () => {
        statusStore.ingest.mockResolvedValue({ row: {}, created: true });
        const engine = makeEngine();
        engines.set(SESSION_ID, engine);

        const receipt = projector.handleInboundMessage(
          SESSION_ID,
          engine,
          makeIncoming({ ...status, author: '15550001111@c.us' }),
        );
        await flush();

        await expect(receipt?.settled).resolves.toBeUndefined();
        expect(statusStore.ingest).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('handleOwnSendEcho', () => {
    it('lends a quote the body its message:sent chain rewrote, until the row is written', async () => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);
      hookManager.execute.mockImplementationOnce(
        (_event: string, data: IncomingMessage, options: { accept: (d: unknown) => boolean }) => {
          const rewritten = { ...data, body: '[redacted]' };
          options.accept(rewritten);
          return Promise.resolve({ continue: true, data: rewritten });
        },
      );
      messageRepository.insert.mockImplementationOnce(() => new Promise(() => undefined));

      projector.handleOwnSendEcho(SESSION_ID, engine, makeIncoming({ fromMe: true }));
      await new Promise(resolve => setImmediate(resolve));

      expect(projector.inFlightInbound(SESSION_ID, 'wamid.1')).toMatchObject({ body: '[redacted]' });
    });

    it('still persists and dispatches the send when a message:sent hook returns null', async () => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);
      hookManager.execute.mockResolvedValueOnce({ continue: true, data: null });
      const sent = makeIncoming({ fromMe: true, to: '15550001111@c.us' });

      projector.handleOwnSendEcho(SESSION_ID, engine, sent);
      await new Promise(resolve => setImmediate(resolve));

      expect(messageRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({ waMessageId: sent.id, chatId: sent.chatId }),
      );
      expect(webhookService.dispatch).toHaveBeenCalledWith(SESSION_ID, 'message.sent', sent);
      expect(eventsGateway.emitMessageSent).toHaveBeenCalledWith(SESSION_ID, sent);
    });
  });

  // lastActive is read as minutes by the session response, so a session's busiest traffic stamps its row at most
  // once per window and engine instead of once per message.
  describe('the session activity stamp', () => {
    let now: number;
    let clock: jest.SpyInstance;

    beforeEach(() => {
      now = 1_700_000_000_000;
      clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
    });
    afterEach(() => clock.mockRestore());

    const stamps = (): unknown[] =>
      sessionRepository.update.mock.calls.filter(([, patch]) => 'lastActiveAt' in (patch as object));
    const inbound = (engine: IWhatsAppEngine, id: string): void =>
      void projector.handleInboundMessage(SESSION_ID, engine, makeIncoming({ id }));
    const echo = (engine: IWhatsAppEngine, id: string): void =>
      projector.handleOwnSendEcho(SESSION_ID, engine, makeIncoming({ id, fromMe: true }));

    it('stamps once for a burst of inbound messages and own-send echoes', () => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);

      for (let i = 0; i < 5; i++) inbound(engine, `in-${i}`);
      for (let i = 0; i < 5; i++) echo(engine, `out-${i}`);

      expect(stamps()).toEqual([[SESSION_ID, { lastActiveAt: new Date(now) }]]);
    });

    it('stamps again once the window has passed, and not before', () => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);
      inbound(engine, 'first');

      now += LAST_ACTIVE_WRITE_WINDOW_MS - 1;
      inbound(engine, 'inside');
      expect(stamps()).toHaveLength(1);

      now += 1;
      echo(engine, 'after');
      expect(stamps()).toHaveLength(2);
      expect(stamps()[1]).toEqual([SESSION_ID, { lastActiveAt: new Date(now) }]);
    });

    it('lets the next message stamp again after a write that failed', async () => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);
      sessionRepository.update.mockRejectedValueOnce(new Error('database is locked'));
      inbound(engine, 'first');
      await settle();

      inbound(engine, 'second');

      expect(stamps()).toHaveLength(2);
    });

    it('does not let a write that failed late undo the stamp of a newer one', async () => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);
      let fail!: (error: Error) => void;
      sessionRepository.update.mockReturnValueOnce(new Promise((_, reject) => (fail = reject)));
      inbound(engine, 'first');
      now += LAST_ACTIVE_WRITE_WINDOW_MS;
      inbound(engine, 'second');

      fail(new Error('database is locked'));
      await settle();
      inbound(engine, 'third');

      expect(stamps()).toHaveLength(2);
    });

    it('stamps at once for the first message of a replacement engine', () => {
      const first = makeEngine();
      engines.set(SESSION_ID, first);
      inbound(first, 'before');

      const replacement = makeEngine();
      engines.set(SESSION_ID, replacement);
      inbound(replacement, 'after');

      expect(stamps()).toHaveLength(2);
    });

    it('stamps again when the clock moved back instead of waiting out the difference', () => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);
      inbound(engine, 'first');

      now -= 3_600_000;
      inbound(engine, 'later');

      expect(stamps()).toHaveLength(2);
    });

    it('stamps nothing for an engine that is no longer the live one', () => {
      const retired = makeEngine();
      engines.set(SESSION_ID, makeEngine());

      inbound(retired, 'late');
      echo(retired, 'late-echo');

      expect(stamps()).toHaveLength(0);
    });
  });

  // A forward of a message the table holds no row for stores a placeholder of type 'forward'. When that row takes the
  // engine id first, the own-send echo loses its insert, and its type, caption and media marker are the only copy of
  // what was forwarded.
  describe('an own-send echo that loses its id to a forward placeholder', () => {
    const own = '15550001111@c.us';
    const dup = (): Error => Object.assign(new Error('UNIQUE constraint failed'), { code: 'SQLITE_CONSTRAINT_UNIQUE' });
    const flush = async (): Promise<void> => {
      for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve));
    };
    const media = { mimetype: 'image/jpeg', omitted: true, sizeBytes: 10 };
    const echo = (over: Partial<IncomingMessage> = {}): IncomingMessage =>
      makeIncoming({ fromMe: true, chatId: own, to: own, type: 'image', body: 'the caption', media, ...over });
    const placeholder = {
      id: 'row-1',
      type: 'forward',
      chatId: own,
      direction: 'outgoing',
      author: null,
      metadata: null,
    };
    const persisted = (): unknown[] => hookManager.execute.mock.calls.filter(([e]) => e === 'message:persisted');
    const replaces = (): unknown[] =>
      messageRepository.update.mock.calls.filter(([where]) => (where as { type?: unknown }).type === 'forward');

    /** The table refuses the echo's insert; `row` is what it holds under the id, a placeholder unless `forward` is false. */
    const deliver = async (
      message: IncomingMessage,
      row: Record<string, unknown> = placeholder,
      forward = true,
    ): Promise<void> => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);
      messageRepository.insert.mockRejectedValueOnce(dup());
      messageRepository.update.mockResolvedValue({ affected: 1 });
      messageRepository.findOne.mockImplementation((options: { where: { type?: unknown } }) =>
        Promise.resolve(options.where.type === 'forward' && !forward ? null : row),
      );
      projector.handleOwnSendEcho(SESSION_ID, engine, message);
      await flush();
    };

    it('replaces the placeholder with the type, caption and media marker the echo carries, and announces the row', async () => {
      await deliver(echo());

      expect(messageRepository.update).toHaveBeenCalledWith(expect.anything(), { metadata: { media } });
      expect(replaces()).toEqual([
        [
          { id: 'row-1', type: 'forward' },
          { type: 'image', body: 'the caption' },
        ],
      ]);
      expect(persisted()).toEqual([
        ['message:persisted', { sessionId: SESSION_ID, message: placeholder }, expect.anything()],
      ]);
      // The webhook and the socket event carry the echo either way.
      expect(webhookService.dispatch).toHaveBeenCalledWith(SESSION_ID, 'message.sent', expect.anything());
    });

    it('keeps the text of an edit that reached the message while its insert was running', async () => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);
      messageRepository.insert.mockImplementationOnce(() => {
        projector.applyMessageEditQueued(SESSION_ID, {
          messageId: 'wamid.1',
          body: 'the edited caption',
          chatId: own,
          fromMe: true,
        } as never);
        return Promise.reject(dup());
      });
      messageRepository.update.mockResolvedValue({ affected: 1 });
      messageRepository.findOne.mockResolvedValue(placeholder);

      projector.handleOwnSendEcho(SESSION_ID, engine, echo());
      await flush();

      expect(replaces()).toEqual([
        [
          { id: 'row-1', type: 'forward' },
          { type: 'image', body: 'the edited caption' },
        ],
      ]);
    });

    it('keeps a replace the database refused and runs it once the database answers', async () => {
      let refuse = true;
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);
      messageRepository.insert.mockRejectedValueOnce(dup());
      messageRepository.update.mockImplementation((where: { type?: unknown }) => {
        if (where.type === 'forward' && refuse) {
          refuse = false;
          return Promise.reject(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));
        }
        return Promise.resolve({ affected: 1 });
      });
      messageRepository.findOne.mockResolvedValue(placeholder);
      projector.handleOwnSendEcho(SESSION_ID, engine, echo());
      await flush();
      expect(persisted()).toHaveLength(0);

      await projector.retryParkedChanges();
      await flush();

      expect(replaces()).toHaveLength(2);
      expect(replaces()[1]).toEqual([
        { id: 'row-1', type: 'forward' },
        { type: 'image', body: 'the caption' },
      ]);
      expect(persisted()).toHaveLength(1);
    });

    it.each([
      ['for a reason of its own, keeps nothing', false],
      ['because the database is away, survives an unlink of the account', true],
    ] as const)('a replace the database refused %s', async (_l, away) => {
      let refuse = true;
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);
      messageRepository.insert.mockRejectedValueOnce(dup());
      messageRepository.update.mockImplementation((where: { type?: unknown }) => {
        if (where.type === 'forward' && refuse) {
          refuse = false;
          return Promise.reject(
            away
              ? Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
              : Object.assign(new Error('CHECK constraint failed'), { code: 'SQLITE_CONSTRAINT_CHECK' }),
          );
        }
        return Promise.resolve({ affected: 1 });
      });
      messageRepository.findOne.mockResolvedValue(placeholder);
      projector.handleOwnSendEcho(SESSION_ID, engine, echo());
      await flush();

      projector.forgetKeptInbound(SESSION_ID);
      await projector.retryParkedChanges();
      await flush();

      expect(replaces()).toHaveLength(away ? 2 : 1);
    });

    it('leaves a row that is not a forward placeholder alone', async () => {
      await deliver(echo(), { ...placeholder, type: 'image' }, false);

      expect(messageRepository.update).not.toHaveBeenCalled();
      expect(persisted()).toHaveLength(0);
    });

    it('leaves the placeholder alone when the row under the id is a message of another chat', async () => {
      await deliver(echo(), { ...placeholder, chatId: '15559998888@c.us' });

      expect(messageRepository.update).not.toHaveBeenCalled();
      expect(persisted()).toHaveLength(0);
    });

    it('does not replace the placeholder with a message that came deleted', async () => {
      await deliver(echo({ type: 'revoked', body: '', media: undefined }));

      expect(replaces()).toEqual([]);
    });

    it('leaves the placeholder as it was when storing the media marker fails', async () => {
      messageRepository.update.mockRejectedValueOnce(new Error('database is locked'));
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);
      messageRepository.insert.mockRejectedValueOnce(dup());
      messageRepository.findOne.mockResolvedValue(placeholder);

      projector.handleOwnSendEcho(SESSION_ID, engine, echo());
      await flush();

      expect(replaces()).toEqual([]);
      expect(persisted()).toHaveLength(0);
      expect(webhookService.dispatch).toHaveBeenCalledWith(SESSION_ID, 'message.sent', expect.anything());
    });
  });

  describe('handleMessageAck payload', () => {
    it('carries the chat the engine named, on the socket and on both webhook events', async () => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);

      projector.handleMessageAck(SESSION_ID, engine, 'M1', 'delivered', '120363000@g.us');
      projector.handleMessageAck(SESSION_ID, engine, 'M2', 'failed', '120363000@g.us');
      // An ack that names its chat is announced once the stored row has been read.
      for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));

      const expected = { id: 'M1', messageId: 'M1', status: 'delivered', ack: 2, chatId: '120363000@g.us' };
      expect(eventsGateway.emitMessageAck).toHaveBeenCalledWith(SESSION_ID, expected);
      expect(webhookService.dispatch).toHaveBeenCalledWith(SESSION_ID, 'message.ack', expected);
      expect(webhookService.dispatch).toHaveBeenCalledWith(SESSION_ID, 'message.failed', {
        id: 'M2',
        messageId: 'M2',
        status: 'failed',
        ack: -1,
        chatId: '120363000@g.us',
      });
    });

    it('omits chatId when the engine update carried no chat', () => {
      const engine = makeEngine();
      engines.set(SESSION_ID, engine);

      projector.handleMessageAck(SESSION_ID, engine, 'M1', 'delivered');

      // Exact equality: the payload has no chatId key at all, not an undefined one.
      const bare = { id: 'M1', messageId: 'M1', status: 'delivered', ack: 2 };
      expect(eventsGateway.emitMessageAck).toHaveBeenCalledWith(SESSION_ID, bare);
      expect(webhookService.dispatch).toHaveBeenCalledWith(SESSION_ID, 'message.ack', bare);
    });

    it('cancels pending ack reconcile retry timers when the session engine retires', async () => {
      jest.useFakeTimers();
      try {
        const engine = makeEngine();
        engines.set(SESSION_ID, engine);
        messageRepository.update.mockResolvedValue({ affected: 0 });

        projector.handleMessageAck(SESSION_ID, engine, 'M-retire', 'delivered');
        await Promise.resolve();
        await Promise.resolve();
        expect(messageRepository.update).toHaveBeenCalledTimes(1);

        // Retire the engine before ACK_RECONCILE_DELAY_MS fires; the delayed retry must not run.
        engines.delete(SESSION_ID);
        jest.advanceTimersByTime(5_000);
        await Promise.resolve();
        await Promise.resolve();
        expect(messageRepository.update).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    });

    it('clears all pending ack reconcile retry timers in onModuleDestroy even while engines remain live', async () => {
      jest.useFakeTimers();
      try {
        const engine1 = makeEngine();
        const engine2 = makeEngine();
        engines.set(SESSION_ID, engine1);
        engines.set('sess-other', engine2);
        messageRepository.update.mockResolvedValue({ affected: 0 });

        projector.handleMessageAck(SESSION_ID, engine1, 'M-destroy-1', 'delivered');
        projector.handleMessageAck('sess-other', engine2, 'M-destroy-2', 'read');
        for (let i = 0; i < 6; i++) await Promise.resolve();
        expect(messageRepository.update).toHaveBeenCalledTimes(2);
        expect(jest.getTimerCount()).toBe(2);

        projector.onModuleDestroy();
        expect(jest.getTimerCount()).toBe(0);

        jest.advanceTimersByTime(5_000);
        for (let i = 0; i < 6; i++) await Promise.resolve();
        expect(messageRepository.update).toHaveBeenCalledTimes(2);
      } finally {
        jest.useRealTimers();
      }
    });

    it('fences queued reaction and edit mutations when the live callback turns false mid-flight', async () => {
      const emitReaction = jest.fn();
      const emitEdited = jest.fn();
      (eventsGateway as unknown as Record<string, jest.Mock>).emitMessageReaction = emitReaction;
      (eventsGateway as unknown as Record<string, jest.Mock>).emitMessageEdited = emitEdited;
      let live = true;
      let releaseFind!: (row: unknown) => void;
      messageRepository.findOne.mockImplementation(
        () =>
          new Promise(resolve => {
            releaseFind = resolve;
          }),
      );

      projector.applyReactionQueued(
        SESSION_ID,
        { messageId: 'M-fence', chatId: '1555@c.us', senderId: '1555@c.us', reaction: 'ok', timestamp: 1 } as never,
        () => live,
      );
      await new Promise(resolve => setImmediate(resolve));
      live = false;
      releaseFind({ id: 'row-1', chatId: '1555@c.us', direction: 'incoming', author: '1555@c.us' });
      for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));

      expect(messageRepository.update).not.toHaveBeenCalled();
      expect(emitReaction).not.toHaveBeenCalled();
      expect(webhookService.dispatch).not.toHaveBeenCalled();

      live = true;
      projector.applyMessageEditQueued(
        SESSION_ID,
        { messageId: 'M-fence-edit', chatId: '1555@c.us', body: 'updated', fromMe: false } as never,
        () => live,
      );
      await new Promise(resolve => setImmediate(resolve));
      live = false;
      releaseFind({ id: 'row-2', chatId: '1555@c.us', direction: 'incoming', author: '1555@c.us' });
      for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));

      expect(messageRepository.update).not.toHaveBeenCalled();
      expect(emitEdited).not.toHaveBeenCalled();
      expect(webhookService.dispatch).not.toHaveBeenCalled();
    });
  });
});

describe('MessageProjector (ownership loss fences on async ack and revoke paths)', () => {
  const SESSION_ID = 'session-owned';
  const CHAT_ID = '15550001111@c.us';

  let owned: boolean;
  let ownership: {
    owns: jest.Mock<boolean, [string]>;
    hasLostLease?: jest.Mock<boolean, [string]>;
    isHeldByOtherNode?: jest.Mock<Promise<boolean>, [string]>;
  };
  let lidMappingStore: {
    findPhoneForLid: jest.Mock;
    findLidsForPhone: jest.Mock;
    rowVetoes: jest.Mock;
  };
  let messageRepository: {
    create: jest.Mock;
    insert: jest.Mock;
    findOne: jest.Mock;
    update: jest.Mock;
  };
  let eventsGateway: {
    emitMessage: jest.Mock;
    emitMessageSent: jest.Mock;
    emitMessageAck: jest.Mock;
    emitMessageReceipt: jest.Mock;
    emitMessageRevoked: jest.Mock;
    emitStatusReceived: jest.Mock;
  };
  let statusStore: { ingest: jest.Mock; removeDeletedStory: jest.Mock; removeRevoked: jest.Mock };
  let webhookService: { dispatch: jest.Mock; changeMessageCopies: jest.Mock };
  let hookManager: { execute: jest.Mock };
  let engines: EngineRegistry;
  let engine: IWhatsAppEngine;
  let projector: MessageProjector;

  const flush = async (): Promise<void> => {
    for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));
  };

  afterEach(() => projector?.settleParkedChanges(0));

  beforeEach(async () => {
    owned = true;
    ownership = { owns: jest.fn<boolean, [string]>(() => owned) };
    lidMappingStore = {
      findPhoneForLid: jest.fn().mockResolvedValue(null),
      findLidsForPhone: jest.fn().mockResolvedValue([]),
      rowVetoes: jest.fn().mockReturnValue({ unreported: [], revoking: [], held: [] }),
    };
    messageRepository = {
      create: jest.fn((row: unknown) => row),
      insert: jest.fn().mockResolvedValue({ identifiers: [{ id: 1 }], generatedMaps: [{}] }),
      findOne: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    eventsGateway = {
      emitMessage: jest.fn(),
      emitMessageSent: jest.fn(),
      emitMessageAck: jest.fn(),
      emitMessageReceipt: jest.fn(),
      emitMessageRevoked: jest.fn(),
      emitStatusReceived: jest.fn(),
    };
    statusStore = {
      ingest: jest.fn(),
      removeDeletedStory: jest.fn(),
      removeRevoked: jest.fn().mockResolvedValue(undefined),
    };
    webhookService = {
      dispatch: jest.fn().mockResolvedValue(undefined),
      changeMessageCopies: jest.fn().mockResolvedValue(undefined),
    };
    hookManager = { execute: jest.fn((_event: string, data: unknown) => Promise.resolve({ continue: true, data })) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MessageProjector,
        EngineRegistry,
        { provide: getRepositoryToken(Message, 'data'), useValue: messageRepository },
        {
          provide: getRepositoryToken(Session, 'data'),
          useValue: { update: jest.fn().mockResolvedValue(undefined), findOne: jest.fn().mockResolvedValue(null) },
        },
        { provide: EventsGateway, useValue: eventsGateway },
        { provide: WebhookService, useValue: webhookService },
        { provide: HookManager, useValue: hookManager },
        { provide: StatusStoreService, useValue: statusStore },
        { provide: SessionLidResolver, useValue: { resolveSenderPhone: jest.fn().mockResolvedValue(null) } },
        { provide: ConfigService, useValue: { get: jest.fn() } },
        { provide: LidMappingStoreService, useValue: lidMappingStore },
        { provide: SessionOwnershipService, useValue: ownership },
      ],
    }).compile();

    projector = module.get<MessageProjector>(MessageProjector);
    engines = module.get<EngineRegistry>(EngineRegistry);
    engine = {} as IWhatsAppEngine;
    engines.set(SESSION_ID, engine);
  });

  it('bails queued Baileys handleMessageAck when ownership drops before the queued task runs', async () => {
    let releaseBlocker!: () => void;
    const blocker = new Promise<void>(resolve => (releaseBlocker = resolve));
    projector.enqueueMessageMutation(SESSION_ID, 'M-ack-queued', () => blocker);

    projector.handleMessageAck(SESSION_ID, engine, 'M-ack-queued', 'delivered', CHAT_ID);
    await flush();
    owned = false;
    expect(engines.isLive(SESSION_ID, engine)).toBe(true);

    releaseBlocker();
    await flush();

    expect(messageRepository.findOne).not.toHaveBeenCalled();
    expect(messageRepository.update).not.toHaveBeenCalled();
    expect(eventsGateway.emitMessageAck).not.toHaveBeenCalled();
    expect(webhookService.dispatch).not.toHaveBeenCalled();
    expect(hookManager.execute).not.toHaveBeenCalled();
  });

  it('bails queued Baileys handleMessageAck when ownership drops during receiptVerdict lookup', async () => {
    let releaseFind!: (row: unknown) => void;
    messageRepository.findOne.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          releaseFind = resolve;
        }),
    );

    projector.handleMessageAck(SESSION_ID, engine, 'M-ack-read', 'read', CHAT_ID);
    await flush();
    expect(releaseFind).toBeDefined();

    owned = false;
    expect(engines.isLive(SESSION_ID, engine)).toBe(true);
    releaseFind({ chatId: CHAT_ID, direction: 'outgoing' });
    await flush();

    expect(messageRepository.update).not.toHaveBeenCalled();
    expect(eventsGateway.emitMessageAck).not.toHaveBeenCalled();
    expect(webhookService.dispatch).not.toHaveBeenCalled();
    expect(hookManager.execute).not.toHaveBeenCalled();
  });

  it('bails queued Baileys handleMessageAck catch path when ownership drops during a failing receiptVerdict read', async () => {
    let rejectFind!: (err: Error) => void;
    messageRepository.findOne.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectFind = reject;
        }),
    );

    projector.handleMessageAck(SESSION_ID, engine, 'M-ack-err', 'delivered', CHAT_ID);
    await flush();
    expect(rejectFind).toBeDefined();

    owned = false;
    expect(engines.isLive(SESSION_ID, engine)).toBe(true);
    rejectFind(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));
    await flush();

    expect(messageRepository.update).not.toHaveBeenCalled();
    expect(eventsGateway.emitMessageAck).not.toHaveBeenCalled();
    expect(webhookService.dispatch).not.toHaveBeenCalled();
  });

  // The engine is replaced while the hooks of the message run, so its commit is dropped: the next engine delivers the
  // message again, or never does.
  it.each([
    ['is told after the message its next engine delivers again', true, true, ['message.sent', 'message.ack']],
    ['is told alone when no engine delivers the message again', true, false, ['message.ack']],
    ['is dropped once this node gave the session up', false, false, []],
  ])('an ack kept for a message whose engine is replaced %s', async (_label, stillOwned, again, expected) => {
    let releaseHook!: () => void;
    hookManager.execute.mockImplementationOnce(
      (_event: string, data: unknown) =>
        new Promise(resolve => {
          releaseHook = () => resolve({ continue: true, data });
        }),
    );
    const own = {
      id: 'M-ack-kept',
      chatId: CHAT_ID,
      from: 'me',
      to: CHAT_ID,
      body: 'hello',
      type: 'text' as const,
      timestamp: Math.floor(Date.now() / 1000),
      fromMe: true,
      isGroup: false,
      kind: 'individual' as const,
    };
    const dispatched = (): unknown[] => webhookService.dispatch.mock.calls.map(call => (call as unknown[])[1]);

    projector.handleOwnSendEcho(SESSION_ID, engine, own);
    await flush();
    projector.handleMessageAck(SESSION_ID, engine, own.id, 'delivered', CHAT_ID);
    await flush();
    expect(dispatched()).toEqual([]);

    const next = {} as IWhatsAppEngine;
    engines.set(SESSION_ID, next);
    owned = stillOwned;
    if (again) projector.handleOwnSendEcho(SESSION_ID, next, own);
    releaseHook();
    await flush();

    expect(dispatched()).toEqual(expected);
    expect(eventsGateway.emitMessageAck).toHaveBeenCalledTimes(stillOwned ? 1 : 0);
  });

  it('bails Baileys handleMessageAck delayed retry if ownership drops during judged() receiptVerdict', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      let releaseRetryFind!: (row: unknown) => void;
      messageRepository.findOne.mockResolvedValueOnce(null).mockImplementationOnce(
        () =>
          new Promise(resolve => {
            releaseRetryFind = resolve;
          }),
      );

      projector.handleMessageAck(SESSION_ID, engine, 'M-ack-retry', 'delivered', CHAT_ID);
      await flush();

      jest.advanceTimersByTime(ACK_RECONCILE_DELAY_MS);
      await flush();
      expect(releaseRetryFind).toBeDefined();

      owned = false;
      expect(engines.isLive(SESSION_ID, engine)).toBe(true);
      releaseRetryFind({ chatId: CHAT_ID, direction: 'outgoing' });
      await flush();

      expect(messageRepository.update).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('bails async handleMessageRevoked when ownership drops while storedRowVerdict awaits the DB', async () => {
    let releaseFind!: (row: unknown) => void;
    messageRepository.findOne.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          releaseFind = resolve;
        }),
    );

    projector.handleMessageRevoked(
      SESSION_ID,
      engine,
      { id: 'M-rev-read', revokedId: 'M-rev-read', chatId: CHAT_ID } as never,
      { fromMe: false },
    );
    await flush();
    expect(releaseFind).toBeDefined();

    owned = false;
    expect(engines.isLive(SESSION_ID, engine)).toBe(true);
    releaseFind({ id: 'row-1', chatId: CHAT_ID, direction: 'incoming' });
    await flush();

    expect(messageRepository.update).not.toHaveBeenCalled();
    expect(eventsGateway.emitMessageRevoked).not.toHaveBeenCalled();
    expect(webhookService.dispatch).not.toHaveBeenCalled();
  });

  it('bails async handleMessageRevoked when ownership drops while changeInFlight awaits LID resolution', async () => {
    hookManager.execute.mockImplementationOnce(() => new Promise(() => undefined));
    projector.handleInboundMessage(SESSION_ID, engine, {
      id: 'M-rev-lid',
      chatId: CHAT_ID,
      from: CHAT_ID,
      to: 'me',
      body: 'secret',
      type: 'text',
      timestamp: 1_700_000_000,
      fromMe: false,
      isGroup: false,
      kind: 'individual',
    });
    await flush();
    messageRepository.findOne.mockClear();

    let releaseLid!: (phone: string | null) => void;
    lidMappingStore.findPhoneForLid.mockImplementationOnce(
      () =>
        new Promise<string | null>(resolve => {
          releaseLid = resolve;
        }),
    );

    projector.handleMessageRevoked(
      SESSION_ID,
      engine,
      { id: 'M-rev-lid', revokedId: 'M-rev-lid', chatId: '99887766@lid' } as never,
      { fromMe: false },
    );
    await flush();
    expect(releaseLid).toBeDefined();

    owned = false;
    expect(engines.isLive(SESSION_ID, engine)).toBe(true);
    releaseLid('15550001111');
    await flush();

    expect(projector.inFlightInbound(SESSION_ID, 'M-rev-lid')).toEqual({ chatId: CHAT_ID, body: 'secret' });
    expect(messageRepository.findOne).not.toHaveBeenCalled();
    expect(messageRepository.update).not.toHaveBeenCalled();
    expect(eventsGateway.emitMessageRevoked).not.toHaveBeenCalled();
    expect(webhookService.dispatch).not.toHaveBeenCalled();
  });

  it('bails queued engine revokeRow when ownership drops while queued, while leaving REST recordRevoke unguarded', async () => {
    let releaseBlocker!: () => void;
    const blocker = new Promise<void>(resolve => (releaseBlocker = resolve));
    projector.enqueueMessageMutation(SESSION_ID, 'M-rev-queued', () => blocker);

    projector.handleMessageRevoked(SESSION_ID, engine, { id: 'M-rev-queued' } as never);
    await flush();
    owned = false;
    expect(engines.isLive(SESSION_ID, engine)).toBe(true);

    releaseBlocker();
    await flush();

    expect(messageRepository.update).not.toHaveBeenCalled();
    expect(webhookService.changeMessageCopies).not.toHaveBeenCalled();

    // REST delete callers invoke recordRevoke directly without an engine liveness guard and still proceed.
    await projector.recordRevoke(SESSION_ID, 'M-rest-delete');
    expect(messageRepository.update).toHaveBeenCalledWith(
      { sessionId: SESSION_ID, waMessageId: 'M-rest-delete' },
      expect.objectContaining({ type: 'revoked' }),
    );
  });

  it('skips status.received notifications when ownership drops while statusStore.ingest awaits', async () => {
    let releaseIngest!: (val: unknown) => void;
    statusStore.ingest.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          releaseIngest = resolve;
        }),
    );

    projector.handleInboundMessage(SESSION_ID, engine, {
      id: 'ST-owned-loss',
      chatId: 'status@broadcast',
      from: 'status@broadcast',
      author: CHAT_ID,
      to: 'me',
      body: 'story caption',
      type: 'text',
      timestamp: Math.floor(Date.now() / 1000),
      fromMe: false,
      isGroup: false,
      isStatusBroadcast: true,
      kind: 'status',
    });
    await flush();
    expect(releaseIngest).toBeDefined();

    owned = false;
    expect(engines.isLive(SESSION_ID, engine)).toBe(true);
    releaseIngest({
      created: true,
      row: {
        waStatusId: 'ST-owned-loss',
        contactJid: CHAT_ID,
        type: 'text',
        caption: 'story caption',
        mediaPath: null,
        mediaOmitted: false,
        postedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
      },
    });
    await flush();

    expect(eventsGateway.emitStatusReceived).not.toHaveBeenCalled();
    expect(webhookService.dispatch).not.toHaveBeenCalled();
  });

  it('bails persistHistoryMessages immediately when cluster ownership is already lost', async () => {
    owned = false;
    expect(engines.isLive(SESSION_ID, engine)).toBe(true);

    const persisted = await projector.persistHistoryMessages(SESSION_ID, engine, [
      {
        id: 'H-1',
        chatId: CHAT_ID,
        from: CHAT_ID,
        to: 'me',
        body: 'old',
        type: 'text',
        timestamp: 1_700_000_000,
        fromMe: false,
        isGroup: false,
        kind: 'individual',
      },
    ]);

    expect(persisted).toEqual([]);
    expect(messageRepository.insert).not.toHaveBeenCalled();
    expect(hookManager.execute).not.toHaveBeenCalled();
  });

  it('skips persisting and dispatching inbound messages when ownership drops mid-hook-chain', async () => {
    let releaseHook!: (val: { continue: boolean; data: unknown }) => void;
    hookManager.execute.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          releaseHook = resolve;
        }),
    );

    const incoming = {
      id: 'IN-owned-loss',
      chatId: CHAT_ID,
      from: CHAT_ID,
      to: 'me',
      body: 'hello',
      type: 'text' as const,
      timestamp: Math.floor(Date.now() / 1000),
      fromMe: false,
      isGroup: false,
      kind: 'individual' as const,
    };

    projector.handleInboundMessage(SESSION_ID, engine, incoming);
    await flush();
    expect(releaseHook).toBeDefined();

    owned = false;
    expect(engines.isLive(SESSION_ID, engine)).toBe(true);
    releaseHook({ continue: true, data: incoming });
    await flush();

    expect(messageRepository.insert).not.toHaveBeenCalled();
    expect(eventsGateway.emitMessage).not.toHaveBeenCalled();
    expect(webhookService.dispatch).not.toHaveBeenCalled();
  });

  it('bails admitInbound immediately when cluster ownership is already lost', () => {
    owned = false;
    expect(engines.isLive(SESSION_ID, engine)).toBe(true);
    const ticket = projector.admitInbound(SESSION_ID, engine, {
      id: 'ADMIT-lost',
      chatId: CHAT_ID,
      needsRoom: false,
      status: false,
    });
    expect(ticket).toBeUndefined();
  });

  it('bails inbound status ingest immediately when cluster ownership is already lost', async () => {
    owned = false;
    expect(engines.isLive(SESSION_ID, engine)).toBe(true);

    projector.handleInboundMessage(SESSION_ID, engine, {
      id: 'ST-already-lost',
      chatId: 'status@broadcast',
      from: 'status@broadcast',
      author: CHAT_ID,
      to: 'me',
      body: 'story caption',
      type: 'text',
      timestamp: Math.floor(Date.now() / 1000),
      fromMe: false,
      isGroup: false,
      isStatusBroadcast: true,
      kind: 'status',
    });
    await flush();

    expect(statusStore.ingest).not.toHaveBeenCalled();
    expect(eventsGateway.emitStatusReceived).not.toHaveBeenCalled();
    expect(webhookService.dispatch).not.toHaveBeenCalled();
  });

  it('does not park story removal into recovery when ownership drops during statusStore.removeRevoked', async () => {
    let rejectRemove!: (err: Error) => void;
    statusStore.removeRevoked.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectRemove = reject;
        }),
    );

    projector.handleMessageRevoked(
      SESSION_ID,
      engine,
      { id: 'ST-rev-1', revokedId: 'ST-rev-1', chatId: 'status@broadcast' } as never,
      { fromMe: false, participant: CHAT_ID },
    );
    await flush();
    expect(rejectRemove).toBeDefined();

    owned = false;
    const dbErr = Object.assign(new Error('connection terminated'), { code: 'ECONNREFUSED' });
    rejectRemove(dbErr);
    await flush();

    const recovery = (
      projector as unknown as { recoveryPark: { recovery: { records: (kind: string) => Iterable<unknown> } } }
    ).recoveryPark.recovery;
    expect([...recovery.records('receive')]).toEqual([]);
  });

  it('skips status.received dispatch in applyKeptStory when cluster ownership drops during ingest', async () => {
    let releaseIngest!: (val: unknown) => void;
    statusStore.ingest.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          releaseIngest = resolve;
        }),
    );

    const statusProjector = (
      projector as unknown as {
        statusProjector: {
          applyKeptStory: (kept: {
            sessionId: string;
            messageId: string;
            targetId?: string;
            kind: 'story';
            raw: string;
          }) => Promise<boolean>;
        };
      }
    ).statusProjector;

    const p = statusProjector.applyKeptStory({
      sessionId: SESSION_ID,
      messageId: 'ST-kept-1',
      targetId: 'ST-kept-1',
      kind: 'story',
      raw: JSON.stringify({ waStatusId: 'ST-kept-1', contactJid: CHAT_ID, type: 'text' }),
    });
    await flush();
    expect(releaseIngest).toBeDefined();

    owned = false;
    releaseIngest({
      created: true,
      row: {
        waStatusId: 'ST-kept-1',
        contactJid: CHAT_ID,
        type: 'text',
        caption: null,
        mediaPath: null,
        mediaOmitted: false,
        postedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
      },
    });
    expect(await p).toBe(true);
    expect(eventsGateway.emitStatusReceived).not.toHaveBeenCalled();
    expect(webhookService.dispatch).not.toHaveBeenCalled();
  });

  it('caches the ingested row in applyKeptStory so retry after a post-ingest ownership DB error skips re-ingest and still dispatches', async () => {
    owned = false;
    ownership.hasLostLease = jest.fn().mockReturnValue(false);
    ownership.isHeldByOtherNode = jest
      .fn<Promise<boolean>, [string]>()
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(Object.assign(new Error('connection terminated'), { code: 'ECONNREFUSED' }))
      .mockResolvedValueOnce(false);

    const createdRow = {
      waStatusId: 'ST-kept-retry',
      contactJid: CHAT_ID,
      type: 'text',
      caption: 'retry story',
      mediaPath: null,
      mediaOmitted: false,
      postedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    };
    statusStore.ingest.mockResolvedValueOnce({ created: true, row: createdRow });

    const statusProjector = (
      projector as unknown as {
        statusProjector: {
          applyKeptStory: (kept: {
            sessionId: string;
            messageId: string;
            targetId?: string;
            kind: 'story';
            raw: string;
            ingestedRow?: unknown;
          }) => Promise<boolean>;
        };
      }
    ).statusProjector;

    const kept = {
      sessionId: SESSION_ID,
      messageId: 'ST-kept-retry',
      targetId: 'ST-kept-retry',
      kind: 'story' as const,
      raw: JSON.stringify({ waStatusId: 'ST-kept-retry', contactJid: CHAT_ID, type: 'text' }),
    };

    // First attempt ingests the row, caches it, then hits a transient DB error on the post-ingest ownership check.
    await expect(statusProjector.applyKeptStory(kept)).rejects.toThrow('connection terminated');
    expect(statusStore.ingest).toHaveBeenCalledTimes(1);
    expect(eventsGateway.emitStatusReceived).not.toHaveBeenCalled();
    expect(webhookService.dispatch).not.toHaveBeenCalled();

    // Retry skips statusStore.ingest (avoiding created: false) and dispatches status.received once ownership succeeds.
    await expect(statusProjector.applyKeptStory(kept)).resolves.toBe(true);
    expect(statusStore.ingest).toHaveBeenCalledTimes(1);
    expect(eventsGateway.emitStatusReceived).toHaveBeenCalledWith(
      SESSION_ID,
      expect.objectContaining({ statusId: 'ST-kept-retry' }),
    );
    expect(webhookService.dispatch).toHaveBeenCalledWith(
      SESSION_ID,
      'status.received',
      expect.objectContaining({ statusId: 'ST-kept-retry' }),
    );
  });
});

describe('MessageProjector (bounded inbound drain and retirement warn logs)', () => {
  const SESSION_ID = 'session-drain';
  const CHAT_ID = '15550001111@c.us';
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));
  };

  let engines: EngineRegistry;
  let engine: IWhatsAppEngine;
  let messageRepository: { create: jest.Mock; insert: jest.Mock; findOne: jest.Mock; update: jest.Mock };
  let sessionRepository: { update: jest.Mock; findOne: jest.Mock };
  let eventsGateway: {
    emitMessage: jest.Mock;
    emitMessageSent: jest.Mock;
    emitMessageAck: jest.Mock;
    emitMessageRevoked: jest.Mock;
    emitStatusReceived: jest.Mock;
  };
  let statusStore: { ingest: jest.Mock; removeRevoked: jest.Mock };
  let webhookService: { dispatch: jest.Mock };
  let hookManager: { execute: jest.Mock };
  let projector: MessageProjector;
  let warnSpy: jest.SpyInstance;

  const makeIncoming = (over: Partial<IncomingMessage> = {}): IncomingMessage => ({
    id: 'WAM-1',
    chatId: CHAT_ID,
    from: CHAT_ID,
    to: 'me',
    body: 'sensitive-body-text',
    type: 'text',
    timestamp: 1_700_000_000,
    fromMe: false,
    isGroup: false,
    kind: 'individual',
    ...over,
  });

  beforeEach(async () => {
    messageRepository = {
      create: jest.fn((row: unknown) => row),
      insert: jest.fn().mockResolvedValue({ identifiers: [{ id: 1 }], generatedMaps: [{}] }),
      findOne: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    sessionRepository = {
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      findOne: jest.fn().mockResolvedValue(null),
    };
    eventsGateway = {
      emitMessage: jest.fn(),
      emitMessageSent: jest.fn(),
      emitMessageAck: jest.fn(),
      emitMessageRevoked: jest.fn(),
      emitStatusReceived: jest.fn(),
    };
    statusStore = {
      ingest: jest.fn().mockResolvedValue({ row: {}, created: false }),
      removeRevoked: jest.fn().mockResolvedValue(undefined),
    };
    webhookService = { dispatch: jest.fn().mockResolvedValue(undefined) };
    hookManager = { execute: jest.fn((_event: string, data: unknown) => Promise.resolve({ continue: true, data })) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MessageProjector,
        EngineRegistry,
        { provide: getRepositoryToken(Message, 'data'), useValue: messageRepository },
        { provide: getRepositoryToken(Session, 'data'), useValue: sessionRepository },
        { provide: EventsGateway, useValue: eventsGateway },
        { provide: WebhookService, useValue: webhookService },
        { provide: HookManager, useValue: hookManager },
        { provide: StatusStoreService, useValue: statusStore },
        { provide: SessionLidResolver, useValue: { resolveSenderPhone: jest.fn().mockResolvedValue(null) } },
        { provide: ConfigService, useValue: { get: jest.fn() } },
      ],
    }).compile();

    projector = module.get<MessageProjector>(MessageProjector);
    engines = module.get<EngineRegistry>(EngineRegistry);
    engine = {
      disconnect: jest.fn().mockResolvedValue(undefined),
      destroy: jest.fn().mockResolvedValue(undefined),
    } as unknown as IWhatsAppEngine;
    engines.set(SESSION_ID, engine);
    warnSpy = jest.spyOn((projector as unknown as { logger: { warn: (...args: unknown[]) => void } }).logger, 'warn');
  });

  afterEach(async () => {
    jest.useRealTimers();
    await projector.drainAllInboundCommits(0);
    await projector.settleParkedChanges(0);
  });

  it.each([
    ['stop', 'disconnect'],
    ['forceKill', 'forceDestroy'],
  ] as const)('drains in-flight inbound commits before %s() retires and evicts the engine', async (verb, teardown) => {
    let releaseInsert!: () => void;
    messageRepository.insert.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          releaseInsert = () => resolve({ identifiers: [{ id: 1 }], generatedMaps: [{}] });
        }),
    );

    const receipt = projector.handleInboundMessage(SESSION_ID, engine, makeIncoming({ id: 'WAM-drain-stop' }));
    await flush();
    expect(releaseInsert).toBeDefined();
    expect(webhookService.dispatch).not.toHaveBeenCalled();

    const order: string[] = [];
    (engine as unknown as Record<string, jest.Mock>)[teardown] = jest.fn(() => {
      order.push(teardown);
      return Promise.resolve();
    });
    const retireKeeping = jest.fn(() => {
      order.push('retireKeeping');
    });
    const origDeleteIfLive = engines.deleteIfLive.bind(engines);
    jest.spyOn(engines, 'deleteIfLive').mockImplementation((id, e) => {
      order.push('deleteIfLive');
      return origDeleteIfLive(id, e);
    });
    const origDrain = projector.drainInboundCommits.bind(projector);
    jest.spyOn(projector, 'drainInboundCommits').mockImplementation(async (id, timeoutMs) => {
      order.push('drainStart');
      const ok = await origDrain(id, timeoutMs);
      order.push('drainEnd');
      return ok;
    });

    const controls = new SessionEngineControls({
      ownsSession: () => true,
      isClosed: () => false,
      sessionRepository: sessionRepository as never,
      engineFactory: {} as never,
      engines,
      sessionErrors: { attachTo: (s: unknown) => s } as never,
      sessionRestrictions: { attachTo: (s: unknown) => s } as never,
      presence: {} as never,
      projector,
      hookManager: hookManager as never,
      logger: createLogger('ControlsTest'),
      dataSource: () => ({ options: { type: 'better-sqlite3' } }) as never,
      fences: new SessionLifecycleFences({
        engines,
        pendingTeardowns: new Map(),
        pendingInitialStatuses: new Map(),
        logger: createLogger('FencesTest'),
      }),
      broadcaster: { announce: jest.fn() } as never,
      cancelReconnect: jest.fn(),
      initializeEngine: jest.fn(),
      executeReconnect: jest.fn(),
      isSessionRetired: jest.fn().mockResolvedValue(false),
      prepareStart: jest.fn().mockResolvedValue(true),
      purgeAuthDirsIfDeleted: jest.fn().mockResolvedValue(undefined),
      updateStatus: jest.fn().mockResolvedValue(true),
      retireKeeping,
      bindingEpoch: () => 0,
      stoppingSessions: new StopMarks(),
      operatorTeardowns: new Map(),
      reconnectStates: new Map(),
      stuckAuthRecoveryUsed: new Set(),
      initializingSessions: new Set(),
    });

    sessionRepository.findOne.mockResolvedValue({
      id: SESSION_ID,
      name: 's-drain',
      status: SessionStatus.READY,
    });

    const stopping = controls[verb](SESSION_ID);
    await flush();
    expect(retireKeeping).not.toHaveBeenCalled();
    expect(engines.isLive(SESSION_ID, engine)).toBe(true);

    releaseInsert();
    await stopping;
    await receipt?.settled;

    expect(order).toEqual([teardown, 'drainStart', 'drainEnd', 'retireKeeping', 'deleteIfLive']);
    expect(webhookService.dispatch).toHaveBeenCalledWith(
      SESSION_ID,
      'message.received',
      expect.objectContaining({ id: 'WAM-drain-stop' }),
    );
    expect(eventsGateway.emitMessage).toHaveBeenCalledTimes(1);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('drains in-flight inbound commits and status ingests before shutdown() clears engines', async () => {
    let releaseInsert!: () => void;
    messageRepository.insert.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          releaseInsert = () => resolve({ identifiers: [{ id: 1 }], generatedMaps: [{}] });
        }),
    );
    let releaseStatus!: () => void;
    statusStore.ingest.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          releaseStatus = () =>
            resolve({
              created: true,
              row: {
                waStatusId: 'ST-drain',
                contactJid: CHAT_ID,
                type: 'text',
                caption: null,
                mediaPath: null,
                mediaOmitted: false,
                postedAt: Date.now(),
                expiresAt: Date.now() + 60_000,
              },
            });
        }),
    );

    projector.handleInboundMessage(SESSION_ID, engine, makeIncoming({ id: 'WAM-shutdown' }));
    projector.handleInboundMessage(
      SESSION_ID,
      engine,
      makeIncoming({
        id: 'ST-drain',
        chatId: 'status@broadcast',
        from: 'status@broadcast',
        author: CHAT_ID,
        isStatusBroadcast: true,
        kind: 'status',
      }),
    );
    await flush();
    expect(releaseInsert).toBeDefined();
    expect(releaseStatus).toBeDefined();

    const order: string[] = [];
    (engine as unknown as { destroy: jest.Mock }).destroy = jest.fn(() => {
      order.push('destroy');
      return Promise.resolve();
    });
    const retireKeeping = jest.fn(() => {
      order.push('retireKeeping');
    });
    const origClear = engines.clear.bind(engines);
    jest.spyOn(engines, 'clear').mockImplementation(() => {
      order.push('clear');
      origClear();
    });
    const origDrainAll = projector.drainAllInboundCommits.bind(projector);
    jest.spyOn(projector, 'drainAllInboundCommits').mockImplementation(async timeoutMs => {
      order.push('drainAllStart');
      const ok = await origDrainAll(timeoutMs);
      order.push('drainAllEnd');
      return ok;
    });

    const controls = new SessionEngineControls({
      ownsSession: () => true,
      isClosed: () => false,
      sessionRepository: sessionRepository as never,
      engineFactory: {} as never,
      engines,
      sessionErrors: { attachTo: (s: unknown) => s } as never,
      sessionRestrictions: { attachTo: (s: unknown) => s } as never,
      presence: {} as never,
      projector,
      hookManager: hookManager as never,
      logger: createLogger('ControlsTest'),
      dataSource: () => ({ options: { type: 'better-sqlite3' } }) as never,
      fences: new SessionLifecycleFences({
        engines,
        pendingTeardowns: new Map(),
        pendingInitialStatuses: new Map(),
        logger: createLogger('FencesTest'),
      }),
      broadcaster: { announce: jest.fn() } as never,
      cancelReconnect: jest.fn(),
      initializeEngine: jest.fn(),
      executeReconnect: jest.fn(),
      isSessionRetired: jest.fn().mockResolvedValue(false),
      prepareStart: jest.fn().mockResolvedValue(true),
      purgeAuthDirsIfDeleted: jest.fn().mockResolvedValue(undefined),
      updateStatus: jest.fn().mockResolvedValue(true),
      retireKeeping,
      bindingEpoch: () => 0,
      stoppingSessions: new StopMarks(),
      operatorTeardowns: new Map(),
      reconnectStates: new Map(),
      stuckAuthRecoveryUsed: new Set(),
      initializingSessions: new Set(),
    });

    const shuttingDown = controls.shutdown();
    await flush();
    expect(retireKeeping).not.toHaveBeenCalled();

    releaseInsert();
    releaseStatus();
    await shuttingDown;

    expect(order).toEqual(['destroy', 'drainAllStart', 'drainAllEnd', 'retireKeeping', 'clear']);
    expect(webhookService.dispatch).toHaveBeenCalledWith(
      SESSION_ID,
      'message.received',
      expect.objectContaining({ id: 'WAM-shutdown' }),
    );
    expect(webhookService.dispatch).toHaveBeenCalledWith(
      SESSION_ID,
      'status.received',
      expect.objectContaining({ statusId: 'ST-drain' }),
    );
  });

  it('bounds drainInboundCommits by timeout, cleans up timers, and logs warn on timeout', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    let releaseInsert!: () => void;
    messageRepository.insert.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          releaseInsert = () => resolve({ identifiers: [{ id: 1 }], generatedMaps: [{}] });
        }),
    );

    projector.handleInboundMessage(SESSION_ID, engine, makeIncoming({ id: 'WAM-slow' }));
    await flush();

    const draining = projector.drainInboundCommits(SESSION_ID, 50);
    expect(jest.getTimerCount()).toBe(1);
    await jest.advanceTimersByTimeAsync(50);

    await expect(draining).resolves.toBe(false);
    expect(jest.getTimerCount()).toBe(0);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('Timed out draining'),
      expect.objectContaining({
        sessionId: SESSION_ID,
        pendingCount: 1,
        timeoutMs: 50,
        action: 'inbound_drain_timeout',
      }),
    );

    // When the hung insert eventually resolves after engine eviction, retirement warn also fires without PII.
    engines.delete(SESSION_ID);
    releaseInsert();
    await flush();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('settling without live dispatch'),
      expect.objectContaining({
        sessionId: SESSION_ID,
        messageId: 'WAM-slow',
        reason: 'engine_retired',
        action: 'inbound_post_insert_retired',
      }),
    );
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('sensitive-body-text');
  });

  it('emits structured warn logs on retirement drop branches across turns, persist outbox, and status projector', async () => {
    // 1. InboundTurnCoordinator: pending turn dropped on engine retirement + retired admitInbound
    const ticket = projector.admitInbound(SESSION_ID, engine, {
      id: 'WAM-ticket',
      chatId: CHAT_ID,
      needsRoom: false,
      status: false,
    });
    expect(ticket).toBeDefined();
    engines.delete(SESSION_ID);
    expect(
      projector.admitInbound(SESSION_ID, engine, {
        id: 'WAM-admit-retired',
        chatId: CHAT_ID,
        needsRoom: false,
        status: false,
      }),
    ).toBeUndefined();

    // 2. MessagePersistOutbox: receiveInbound and receiveOwnSendEcho for retired engine
    projector.handleInboundMessage(SESSION_ID, engine, makeIncoming({ id: 'WAM-in-retired' }));
    projector.handleOwnSendEcho(SESSION_ID, engine, makeIncoming({ id: 'WAM-echo-retired', fromMe: true }));

    // 3. StatusInboundProjector: retired before ingest & retired during ingest
    engines.set(SESSION_ID, engine);
    let releaseStatus!: (val: unknown) => void;
    statusStore.ingest.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          releaseStatus = resolve;
        }),
    );
    projector.handleInboundMessage(
      SESSION_ID,
      engine,
      makeIncoming({
        id: 'ST-retire-mid',
        chatId: 'status@broadcast',
        from: 'status@broadcast',
        author: CHAT_ID,
        isStatusBroadcast: true,
        kind: 'status',
      }),
    );
    await flush();
    engines.delete(SESSION_ID);
    releaseStatus({
      created: true,
      row: { waStatusId: 'ST-retire-mid', expiresAt: Date.now() + 60_000 },
    });
    await flush();

    // 4. MessagePersistOutbox: engine retired mid-hook before insert
    const engine2 = {} as IWhatsAppEngine;
    engines.set(SESSION_ID, engine2);
    let releaseHook!: (val: unknown) => void;
    hookManager.execute.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          releaseHook = resolve;
        }),
    );
    const msgMid = makeIncoming({ id: 'WAM-hook-retired' });
    projector.handleInboundMessage(SESSION_ID, engine2, msgMid);
    await flush();
    engines.delete(SESSION_ID);
    releaseHook({ continue: true, data: msgMid });
    await flush();

    const actions = warnSpy.mock.calls.map(([, ctx]) => (ctx as { action?: string } | undefined)?.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        'inbound_turn_dropped',
        'inbound_admit_dropped',
        'inbound_message_dropped',
        'outbound_echo_dropped',
        'status_dispatch_dropped',
        'inbound_persist_dropped',
      ]),
    );
    for (const [, ctx] of warnSpy.mock.calls as Array<[string, Record<string, unknown>]>) {
      expect(ctx.sessionId).toBe(SESSION_ID);
      expect(ctx.reason).toBe('engine_retired');
    }
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('sensitive-body-text');
  });
});
