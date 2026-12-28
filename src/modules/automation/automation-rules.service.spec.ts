// Rule CRUD must be scoped to the URL :sessionId (an OPERATOR key for one session must not read,
// edit or delete another session's rules), and the inbound evaluator carries the loop-safety
// contract: never reply to fromMe, one reply per message (first match), one reply per chat per
// cooldown window, and no failure may escape into the receive path. These run against a real
// in-memory DB so scoping and ordering are exercised end-to-end, not asserted on a mock's WHERE.
import { DataSource } from 'typeorm';
import { BadRequestException, HttpException, NotFoundException } from '@nestjs/common';
import { AutomationRulesService } from './automation-rules.service';
import { AutomationRule } from './entities/automation-rule.entity';
import { EngineRegistry } from '../../engine/engine-registry.service';
import type { IWhatsAppEngine } from '../../engine/interfaces/whatsapp-engine.interface';
import { Session, SessionStatus } from '../session/entities/session.entity';
import type { MessageService } from '../message/message.service';
import { SEND_PACING_LIMITED } from '../../common/errors/send-pacing-limited';
import type { WebhookFilters } from '../webhook/filters/filter-types';
import type { ModuleRef } from '@nestjs/core';
import type { ConfigService } from '@nestjs/config';

describe('AutomationRulesService', () => {
  let ds: DataSource;
  let service: AutomationRulesService;
  let sends: Array<{ sessionId: string; chatId: string; text: string }>;
  let sendImpl: (sessionId: string, dto: { chatId: string; text: string }) => Promise<unknown>;

  const moduleRefStub = {
    get: () =>
      ({
        sendText: (sessionId: string, dto: { chatId: string; text: string }) => sendImpl(sessionId, dto),
      }) as unknown as MessageService,
  } as unknown as ModuleRef;

  beforeEach(async () => {
    ds = new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [Session, AutomationRule],
      synchronize: true,
    });
    await ds.initialize();
    const sessions = ds.getRepository(Session);
    for (const id of ['sessA', 'sessB']) {
      await sessions.save(sessions.create({ id, name: id, status: SessionStatus.READY, config: {} }));
    }
    sends = [];
    sendImpl = (sessionId, dto) => {
      sends.push({ sessionId, chatId: dto.chatId, text: dto.text });
      return Promise.resolve({});
    };
    service = new AutomationRulesService(
      ds.getRepository(AutomationRule),
      ds.getRepository(Session),
      moduleRefStub,
      undefined,
    );
  });

  afterEach(async () => {
    await ds.destroy();
  });

  const inbound = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: 'wamid.1',
    from: '628111@c.us',
    to: '628222@c.us',
    chatId: '628111@c.us',
    body: 'hello there',
    type: 'text',
    fromMe: false,
    isGroup: false,
    ...over,
  });

  describe('hosted quota gate in the evaluator', () => {
    const originalUrl = process.env.AUTOMATION_QUOTA_URL;
    const originalSecret = process.env.AUTOMATION_QUOTA_SECRET;
    beforeEach(() => {
      process.env.AUTOMATION_QUOTA_URL = 'https://cloud.example/internal/automation-quota';
      process.env.AUTOMATION_QUOTA_SECRET = 'a'.repeat(64);
    });
    afterEach(() => {
      if (originalUrl === undefined) delete process.env.AUTOMATION_QUOTA_URL;
      else process.env.AUTOMATION_QUOTA_URL = originalUrl;
      if (originalSecret === undefined) delete process.env.AUTOMATION_QUOTA_SECRET;
      else process.env.AUTOMATION_QUOTA_SECRET = originalSecret;
      jest.restoreAllMocks();
    });
    it('does not call the message send path when quota is denied', async () => {
      await service.create('sessA', { name: 'r', replyText: 'ok', cooldownSeconds: 0 });
      jest.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ allowed: false }));
      await service.evaluateInbound('sessA', inbound());
      expect(sends).toHaveLength(0);
    });
    it('calls the message send path once only after authorization', async () => {
      await service.create('sessA', { name: 'r', replyText: 'ok', cooldownSeconds: 0 });
      const fetcher = jest.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ allowed: true }));
      await service.evaluateInbound('sessA', inbound());
      expect(sends).toHaveLength(1);
      expect(fetcher).toHaveBeenCalledTimes(1);
    });
    it('releases an authorization if a rule is disabled while the gate is in flight', async () => {
      const rule = await service.create('sessA', { name: 'r', replyText: 'ok', cooldownSeconds: 0 });
      let release!: (result: Response) => void;
      let entered!: () => void;
      const atGate = new Promise<void>(resolve => {
        entered = resolve;
      });
      const fetcher = jest
        .spyOn(globalThis, 'fetch')
        .mockImplementationOnce(async () => {
          entered();
          return new Promise<Response>(resolve => {
            release = resolve;
          });
        })
        .mockResolvedValueOnce(Response.json({ allowed: true }));
      const pending = service.evaluateInbound('sessA', inbound());
      await atGate;
      await service.update('sessA', rule.id, { enabled: false });
      release(Response.json({ allowed: true }));
      await pending;
      expect(sends).toHaveLength(0);
      expect(fetcher).toHaveBeenCalledTimes(2);
      const body = fetcher.mock.calls[1][1]?.body;
      if (typeof body !== 'string') throw new Error('missing release body');
      expect(JSON.parse(body) as unknown).toMatchObject({ action: 'release' });
    });
  });

  describe('per-session cap', () => {
    // Every inbound message is evaluated against every rule of its session, so an unbounded count
    // turns each message into unbounded work — the same reason the webhook fan-out is capped.
    const cappedService = (max: number): AutomationRulesService =>
      new AutomationRulesService(
        ds.getRepository(AutomationRule),
        ds.getRepository(Session),
        moduleRefStub,
        undefined,
        {
          get: (_key: string, def?: number) => max ?? def,
        } as unknown as ConfigService,
      );

    it('refuses a NEW rule at or over the cap; existing ones are grandfathered', async () => {
      const svc = cappedService(2);
      await svc.create('sessA', { name: 'r1', replyText: 'a' });
      await svc.create('sessA', { name: 'r2', replyText: 'b' });
      await expect(svc.create('sessA', { name: 'r3', replyText: 'c' })).rejects.toBeInstanceOf(BadRequestException);
      // The cap is per-session — another session is unaffected.
      await expect(svc.create('sessB', { name: 'r1', replyText: 'a' })).resolves.toBeDefined();
    });

    it('0 disables the cap', async () => {
      const svc = cappedService(0);
      for (let i = 0; i < 5; i++) await svc.create('sessA', { name: `r${i}`, replyText: 'x' });
      await expect(svc.create('sessA', { name: 'more', replyText: 'x' })).resolves.toBeDefined();
    });
  });

  describe('CRUD scoping', () => {
    it('create applies the defaults: enabled, 60s cooldown, no conditions', async () => {
      const rule = await service.create('sessA', { name: 'r', replyText: 'hi' });
      expect(rule.enabled).toBe(true);
      expect(rule.cooldownSeconds).toBe(60);
      expect(rule.conditions).toBeNull();
    });

    it('findOne returns a rule only for its owning session', async () => {
      const rule = await service.create('sessA', { name: 'r', replyText: 'hi' });
      expect((await service.findOne('sessA', rule.id)).id).toBe(rule.id);
      await expect(service.findOne('sessB', rule.id)).rejects.toThrow(NotFoundException);
    });

    it('update refuses (404) a rule owned by another session and does not mutate it', async () => {
      const rule = await service.create('sessA', { name: 'r', replyText: 'hi' });
      await expect(service.update('sessB', rule.id, { replyText: 'hijacked' })).rejects.toThrow(NotFoundException);
      expect((await ds.getRepository(AutomationRule).findOneByOrFail({ id: rule.id })).replyText).toBe('hi');
    });

    // Stalls the next findOne after it has read, so a second request can run between the read and
    // the write of the first, which is the window a read-modify-save update loses writes in.
    const stallNextRead = (): { release: () => void } => {
      const repository = ds.getRepository(AutomationRule);
      const realFindOne = repository.findOne.bind(repository);
      let release: () => void = () => undefined;
      const gate = new Promise<void>(resolve => (release = resolve));
      jest.spyOn(repository, 'findOne').mockImplementationOnce(async options => {
        const row = await realFindOne(options);
        await gate;
        return row;
      });
      return { release };
    };

    it('an overlapping edit does not write back columns it never touched', async () => {
      const rule = await service.create('sessA', { name: 'r', replyText: 'old' });
      const { release } = stallNextRead();

      const slow = service.update('sessA', rule.id, { replyText: 'new' });
      await service.update('sessA', rule.id, { enabled: false });
      release();
      await slow;

      const stored = await ds.getRepository(AutomationRule).findOneByOrFail({ id: rule.id });
      expect(stored.replyText).toBe('new');
      expect(stored.enabled).toBe(false);
    });

    it('an edit that loses a race with a delete answers 404 and does not resurrect the rule', async () => {
      const rule = await service.create('sessA', { name: 'r', replyText: 'old' });
      const { release } = stallNextRead();

      const slow = service.update('sessA', rule.id, { replyText: 'new' });
      await service.remove('sessA', rule.id);
      release();

      await expect(slow).rejects.toThrow(NotFoundException);
      expect(await ds.getRepository(AutomationRule).countBy({ id: rule.id })).toBe(0);
    });

    it('update stores conditions and returns the stored row', async () => {
      const rule = await service.create('sessA', { name: 'r', replyText: 'hi' });
      const conditions: WebhookFilters = { conditions: [{ field: 'body', operator: 'contains', value: 'refund' }] };

      const updated = await service.update('sessA', rule.id, { conditions, cooldownSeconds: 0 });

      expect(updated.conditions).toEqual(conditions);
      expect(updated.cooldownSeconds).toBe(0);
      expect(updated.replyText).toBe('hi');
    });

    it('update with no fields returns the rule untouched', async () => {
      const rule = await service.create('sessA', { name: 'r', replyText: 'hi' });
      expect((await service.update('sessA', rule.id, {})).replyText).toBe('hi');
    });

    it('remove refuses (404) a rule owned by another session and does not delete it', async () => {
      const rule = await service.create('sessA', { name: 'r', replyText: 'hi' });
      await expect(service.remove('sessB', rule.id)).rejects.toThrow(NotFoundException);
      expect(await ds.getRepository(AutomationRule).countBy({ id: rule.id })).toBe(1);
    });

    it('findAll returns only the session’s rules', async () => {
      await service.create('sessA', { name: 'a', replyText: 'x' });
      await service.create('sessB', { name: 'b', replyText: 'y' });
      expect((await service.findAll('sessA')).map(r => r.name)).toEqual(['a']);
    });

    // SQLite serves every repository from one connection, so a transaction the save opened would hold what other
    // callers wrote while it was open, and the rollback of its failed insert would undo those writes.
    it('keeps a write made beside a create whose session is deleted after the check', async () => {
      const sessions = ds.getRepository(Session);
      jest.spyOn(sessions, 'exists').mockResolvedValue(true);
      let steps = 0;
      let beside: Promise<unknown> = Promise.resolve();
      ds.subscribers.push({
        listenTo: () => AutomationRule,
        beforeInsert: () => {
          beside = (async () => {
            for (let i = 0; i < steps; i += 1) await Promise.resolve();
            await sessions.update('sessB', { status: SessionStatus.FAILED });
          })();
        },
      });

      for (; steps <= 10; steps += 1) {
        await sessions.update('sessB', { status: SessionStatus.READY });
        await expect(service.create('gone', { name: 'r', replyText: 'hi' })).rejects.toThrow(/FOREIGN KEY/);
        await beside;
        expect({ steps, status: (await sessions.findOneByOrFail({ id: 'sessB' })).status }).toEqual({
          steps,
          status: SessionStatus.FAILED,
        });
      }
    });
  });

  describe('evaluateInbound', () => {
    it('replies through the send path when a condition matches', async () => {
      await service.create('sessA', {
        name: 'greet',
        replyText: 'welcome!',
        conditions: { conditions: [{ field: 'body', operator: 'contains', value: 'hello' }] },
      });

      await service.evaluateInbound('sessA', inbound());

      expect(sends).toEqual([{ sessionId: 'sessA', chatId: '628111@c.us', text: 'welcome!' }]);
    });

    // The chat id is a third party's number: the reply line carries it as debug metadata only.
    it('logs the reply at debug and keeps the chat id out of info-level lines', async () => {
      await service.create('sessA', { name: 'any', replyText: 'hi' });
      const logger = (service as unknown as { logger: { log: () => void; debug: () => void } }).logger;
      const log = jest.spyOn(logger, 'log');
      const debug = jest.spyOn(logger, 'debug').mockImplementation(() => undefined);

      await service.evaluateInbound('sessA', inbound());

      expect(debug).toHaveBeenCalledWith('Automation rule replied', expect.objectContaining({ chatId: '628111@c.us' }));
      expect(JSON.stringify(log.mock.calls)).not.toContain('628111');
    });

    it('a rule without conditions matches every inbound message', async () => {
      await service.create('sessA', { name: 'all', replyText: 'ack' });

      await service.evaluateInbound('sessA', inbound({ body: 'anything at all' }));

      expect(sends).toHaveLength(1);
    });

    it('a rule with no kind condition never answers a channel, broadcast list or status', async () => {
      await service.create('sessA', { name: 'all', replyText: 'ack', cooldownSeconds: 0 });
      await service.create('sessA', {
        name: 'hello',
        replyText: 'hi',
        cooldownSeconds: 0,
        conditions: { conditions: [{ field: 'body', operator: 'contains', value: 'hello' }] },
      });

      for (const chatId of ['120363000000000001@newsletter', '1234@broadcast', 'status@broadcast']) {
        await service.evaluateInbound('sessA', inbound({ chatId, from: chatId }));
      }
      expect(sends).toHaveLength(0);

      // Direct and group chats are still answered.
      await service.evaluateInbound('sessA', inbound());
      await service.evaluateInbound('sessA', inbound({ chatId: '120363000000000002@g.us', isGroup: true }));
      expect(sends.map(s => s.chatId)).toEqual(['628111@c.us', '120363000000000002@g.us']);
    });

    it('an explicit kind condition still reaches a channel or broadcast list', async () => {
      // Ordered first, so it would win if the kind guard did not skip it for the channel.
      const all = await service.create('sessA', { name: 'all', replyText: 'ack', cooldownSeconds: 0 });
      await service.create('sessA', {
        name: 'channels',
        replyText: 'channel-reply',
        cooldownSeconds: 0,
        conditions: { conditions: [{ field: 'kind', operator: 'is', value: ['channel', 'broadcast'] }] },
      });
      // createdAt has 1s precision on SQLite; pin it so the evaluation order is the one described.
      await ds.getRepository(AutomationRule).update(all.id, { createdAt: new Date('2026-01-01T00:00:00Z') });

      await service.evaluateInbound('sessA', inbound({ chatId: '120363000000000001@newsletter' }));
      await service.evaluateInbound('sessA', inbound({ chatId: '1234@broadcast' }));

      expect(sends.map(s => [s.chatId, s.text])).toEqual([
        ['120363000000000001@newsletter', 'channel-reply'],
        ['1234@broadcast', 'channel-reply'],
      ]);
    });

    it('a negated kind condition does not opt into channels, broadcast lists, or status', async () => {
      await service.create('sessA', {
        name: 'non-groups',
        replyText: 'dm-reply',
        cooldownSeconds: 0,
        conditions: { conditions: [{ field: 'kind', operator: 'isNot', value: ['group'] }] },
      });

      for (const chatId of ['120363000000000001@newsletter', '1234@broadcast', 'status@broadcast']) {
        await service.evaluateInbound('sessA', inbound({ chatId, from: chatId }));
      }
      expect(sends).toHaveLength(0);

      // Direct chats still match the negated condition.
      await service.evaluateInbound('sessA', inbound());
      expect(sends.map(s => s.chatId)).toEqual(['628111@c.us']);
    });

    it('an explicit kind opt-in only reaches the named opt-in kind, not other opt-in kinds', async () => {
      await service.create('sessA', {
        name: 'only-channels',
        replyText: 'channel-only',
        cooldownSeconds: 0,
        conditions: { conditions: [{ field: 'kind', operator: 'is', value: ['channel'] }] },
      });
      await service.create('sessA', {
        name: 'not-channels',
        replyText: 'not-channel',
        cooldownSeconds: 0,
        conditions: { conditions: [{ field: 'kind', operator: 'isNot', value: ['channel'] }] },
      });

      await service.evaluateInbound('sessA', inbound({ chatId: '1234@broadcast', from: '1234@broadcast' }));
      await service.evaluateInbound('sessA', inbound({ chatId: 'status@broadcast', from: 'status@broadcast' }));
      expect(sends).toHaveLength(0);

      await service.evaluateInbound(
        'sessA',
        inbound({ chatId: '120363000000000001@newsletter', from: '120363000000000001@newsletter' }),
      );
      expect(sends.map(s => [s.chatId, s.text])).toEqual([['120363000000000001@newsletter', 'channel-only']]);
    });

    it('still enforces opt-in fencing from chatId even if message.kind was rewritten to individual', async () => {
      await service.create('sessA', { name: 'all', replyText: 'catch-all', cooldownSeconds: 0 });
      await service.create('sessA', {
        name: 'dms-only',
        replyText: 'dm-reply',
        cooldownSeconds: 0,
        conditions: { conditions: [{ field: 'kind', operator: 'is', value: ['individual'] }] },
      });

      for (const chatId of ['120363000000000001@newsletter', '1234@broadcast', 'status@broadcast']) {
        await service.evaluateInbound('sessA', inbound({ chatId, from: chatId, kind: 'individual' }));
      }
      expect(sends).toHaveLength(0);
    });

    it('never replies to the account’s own messages (fromMe)', async () => {
      await service.create('sessA', { name: 'all', replyText: 'ack' });

      await service.evaluateInbound('sessA', inbound({ fromMe: true }));

      expect(sends).toHaveLength(0);
    });

    it('skips disabled rules and non-matching conditions', async () => {
      await service.create('sessA', { name: 'off', replyText: 'no', enabled: false });
      await service.create('sessA', {
        name: 'other',
        replyText: 'no',
        conditions: { conditions: [{ field: 'body', operator: 'contains', value: 'zzz-no-match' }] },
      });

      await service.evaluateInbound('sessA', inbound());

      expect(sends).toHaveLength(0);
    });

    it('first matching rule wins — one message never gets two replies', async () => {
      const first = await service.create('sessA', { name: 'first', replyText: 'first-reply' });
      await service.create('sessA', { name: 'second', replyText: 'second-reply' });
      // createdAt has 1s precision on SQLite; pin distinct timestamps so order is the one asserted.
      await ds.getRepository(AutomationRule).update(first.id, { createdAt: new Date('2026-01-01T00:00:00Z') });

      await service.evaluateInbound('sessA', inbound());

      expect(sends.map(s => s.text)).toEqual(['first-reply']);
    });

    it.each([
      ['a null condition', { conditions: [null] }, inbound()],
      ['a non-list conditions value on a broadcast message', { conditions: 'x' }, inbound({ kind: 'broadcast' })],
      ['a non-list conditions value', { conditions: 'x' }, inbound()],
      ['an object as the conditions value', { conditions: {} }, inbound()],
      ['a string as the conditions object', 'x', inbound()],
      ['an array as the conditions object', [], inbound()],
      ['an empty conditions object without a conditions array', {}, inbound()],
      ['a null conditions array property', { conditions: null }, inbound()],
      ['a typoed condition key without a conditions array', { condition: [] }, inbound()],
    ])('a rule with %s is skipped on its own; later rules still answer', async (_label, conditions, message) => {
      const broken = await service.create('sessA', { name: 'broken', replyText: 'broken-reply', cooldownSeconds: 0 });
      // Stored the way a restore writes it: the DTO would refuse this value.
      await ds
        .getRepository(AutomationRule)
        .update(broken.id, { conditions: conditions as never, createdAt: new Date('2026-01-01T00:00:00Z') });
      await service.create('sessA', {
        name: 'valid',
        replyText: 'valid-reply',
        cooldownSeconds: 0,
        conditions: { conditions: [{ field: 'kind', operator: 'is', value: ['individual', 'broadcast'] }] },
      });

      await expect(service.evaluateInbound('sessA', message)).resolves.toBeUndefined();

      expect(sends.map(s => s.text)).toEqual(['valid-reply']);
    });

    it('cooldown: the same rule stays quiet in the same chat, other chats unaffected', async () => {
      await service.create('sessA', { name: 'all', replyText: 'ack', cooldownSeconds: 300 });

      await service.evaluateInbound('sessA', inbound());
      await service.evaluateInbound('sessA', inbound({ id: 'wamid.2' }));
      await service.evaluateInbound('sessA', inbound({ id: 'wamid.3', chatId: '628333@c.us', from: '628333@c.us' }));

      expect(sends.map(s => s.chatId)).toEqual(['628111@c.us', '628333@c.us']);
    });

    it('cooldown: an edited cooldownSeconds governs a quiet period that is already running', async () => {
      const rule = await service.create('sessA', { name: 'all', replyText: 'ack', cooldownSeconds: 300 });
      const start = Date.now();
      const now = jest.spyOn(Date, 'now').mockReturnValue(start);
      try {
        await service.evaluateInbound('sessA', inbound());
        await service.update('sessA', rule.id, { cooldownSeconds: 1 });
        now.mockReturnValue(start + 2_000);
        await service.evaluateInbound('sessA', inbound({ id: 'wamid.2' }));
      } finally {
        now.mockRestore();
      }

      expect(sends).toHaveLength(2);
    });

    it('cooldown: a raised cooldownSeconds survives the sweep of a large cooldown map', async () => {
      const rule = await service.create('sessA', { name: 'all', replyText: 'ack', cooldownSeconds: 60 });
      const start = Date.now();
      const now = jest.spyOn(Date, 'now').mockReturnValue(start);
      try {
        await service.evaluateInbound('sessA', inbound());
        await service.update('sessA', rule.id, { cooldownSeconds: 3600 });
        // Pad the map past the sweep threshold with copies of the live entry.
        const cooldowns = (service as unknown as { cooldowns: Map<string, unknown> }).cooldowns;
        const entry = cooldowns.values().next().value;
        for (let i = 0; i < 10_000; i++) cooldowns.set(`pad:${i}`, entry);
        now.mockReturnValue(start + 120_000);
        // Another chat fires, which sweeps the map before it enters its own cooldown.
        await service.evaluateInbound('sessA', inbound({ id: 'wamid.2', chatId: '628333@c.us', from: '628333@c.us' }));
        await service.evaluateInbound('sessA', inbound({ id: 'wamid.3' }));
      } finally {
        now.mockRestore();
      }

      expect(sends.map(s => s.chatId)).toEqual(['628111@c.us', '628333@c.us']);
    });

    it('cooldown: a sweep that frees nothing is not repeated on the next reply', async () => {
      await service.create('sessA', { name: 'all', replyText: 'ack', cooldownSeconds: 60 });
      const cooldowns = (service as unknown as { cooldowns: Map<string, number> }).cooldowns;
      for (let i = 0; i < 10_000; i++) cooldowns.set(`pad:${i}`, Date.now());
      const entries = cooldowns[Symbol.iterator].bind(cooldowns);
      let scans = 0;
      cooldowns[Symbol.iterator] = () => {
        scans++;
        return entries();
      };

      for (let i = 0; i < 5; i++) {
        await service.evaluateInbound(
          'sessA',
          inbound({ id: `wamid.${i}`, chatId: `62800${i}@c.us`, from: `62800${i}@c.us` }),
        );
      }

      expect(sends).toHaveLength(5);
      expect(scans).toBe(1);
    });

    it('cooldownSeconds 0 disables the quiet period', async () => {
      await service.create('sessA', { name: 'all', replyText: 'ack', cooldownSeconds: 0 });

      await service.evaluateInbound('sessA', inbound());
      await service.evaluateInbound('sessA', inbound({ id: 'wamid.2' }));

      expect(sends).toHaveLength(2);
    });

    it('a rejected send is swallowed, and the cooldown still holds (no retry storm)', async () => {
      await service.create('sessA', { name: 'all', replyText: 'ack', cooldownSeconds: 300 });
      sendImpl = () => Promise.reject(new Error('engine down'));

      await expect(service.evaluateInbound('sessA', inbound())).resolves.toBeUndefined();
      sendImpl = (sessionId, dto) => {
        sends.push({ sessionId, chatId: dto.chatId, text: dto.text });
        return Promise.resolve({});
      };
      await service.evaluateInbound('sessA', inbound({ id: 'wamid.2' }));

      expect(sends).toHaveLength(0);
    });

    it('a reply send pacing refused starts no cooldown, so the next message is answered', async () => {
      await service.create('sessA', { name: 'all', replyText: 'ack', cooldownSeconds: 300 });
      const answer = sendImpl;
      sendImpl = () => Promise.reject(new HttpException({ code: SEND_PACING_LIMITED, reason: 'quiet_hours' }, 429));

      await service.evaluateInbound('sessA', inbound());
      sendImpl = answer;
      await service.evaluateInbound('sessA', inbound({ id: 'wamid.2' }));
      await service.evaluateInbound('sessA', inbound({ id: 'wamid.3' }));

      expect(sends).toHaveLength(1);
    });

    it('refuses a rule for a session that does not exist with 404, not a driver error', async () => {
      // The sessionId FK would otherwise surface as a 500 from the save, with an unknown-exception
      // stack in the logs, for what is simply a wrong id in the path.
      await expect(service.create('no-such-session', { name: 'x', replyText: 'ack' })).rejects.toThrow(
        NotFoundException,
      );
    });

    it('a failing rule lookup resolves without throwing (receive path stays safe)', async () => {
      const broken = new AutomationRulesService(
        { find: () => Promise.reject(new Error('db gone')) } as never,
        ds.getRepository(Session),
        moduleRefStub,
        undefined,
      );

      await expect(broken.evaluateInbound('sessA', inbound())).resolves.toBeUndefined();
    });

    it('tolerates a missing ModuleRef (unit wiring) without throwing', async () => {
      const bare = new AutomationRulesService(
        ds.getRepository(AutomationRule),
        ds.getRepository(Session),
        undefined,
        undefined,
      );
      await service.create('sessA', { name: 'all', replyText: 'ack' });

      await expect(bare.evaluateInbound('sessA', inbound())).resolves.toBeUndefined();
      expect(sends).toHaveLength(0);
    });

    it('never answers a stale message — an offline-replayed backlog must not trigger a reply burst', async () => {
      await service.create('sessA', { name: 'all', replyText: 'ack' });

      await service.evaluateInbound('sessA', inbound({ timestamp: Math.floor(Date.now() / 1000) - 3600 }));

      expect(sends).toHaveLength(0);
    });

    it('a fresh timestamp (and a missing one) still get their reply', async () => {
      await service.create('sessA', { name: 'all', replyText: 'ack', cooldownSeconds: 0 });

      await service.evaluateInbound('sessA', inbound({ timestamp: Math.floor(Date.now() / 1000) - 5 }));
      await service.evaluateInbound('sessA', inbound({ id: 'wamid.2' }));

      expect(sends).toHaveLength(2);
    });

    it('evaluates messages at the exact 300s age boundary and skips messages older than 300s', async () => {
      await service.create('sessA', { name: 'all', replyText: 'ack', cooldownSeconds: 0 });
      const nowSec = 1_700_000_000;
      const now = jest.spyOn(Date, 'now').mockReturnValue(nowSec * 1000);
      try {
        await service.evaluateInbound('sessA', inbound({ id: 'wamid.at-300', timestamp: nowSec - 300 }));
        await service.evaluateInbound('sessA', inbound({ id: 'wamid.at-301', timestamp: nowSec - 301 }));
      } finally {
        now.mockRestore();
      }

      expect(sends).toHaveLength(1);
    });

    it('ignores messages without a chatId', async () => {
      await service.create('sessA', { name: 'all', replyText: 'ack' });

      await service.evaluateInbound('sessA', inbound({ chatId: undefined }));

      expect(sends).toHaveLength(0);
    });
  });

  describe('session rule cache and invalidation', () => {
    it('serves a burst of 100 inbound messages for the same session from a single DB query', async () => {
      await service.create('sessA', { name: 'all', replyText: 'ack', cooldownSeconds: 0 });
      const repo = ds.getRepository(AutomationRule);
      const findSpy = jest.spyOn(repo, 'find');

      for (let i = 0; i < 100; i++) {
        await service.evaluateInbound('sessA', inbound({ id: `wamid.${i}` }));
      }

      expect(sends).toHaveLength(100);
      expect(findSpy).toHaveBeenCalledTimes(1);
    });

    it('coalesces concurrent inbound evaluations on a cold cache into one DB query', async () => {
      await service.create('sessA', { name: 'all', replyText: 'ack', cooldownSeconds: 0 });
      const repo = ds.getRepository(AutomationRule);
      const realFind = repo.find.bind(repo);
      let release!: () => void;
      const gate = new Promise<void>(resolve => (release = resolve));
      const findSpy = jest.spyOn(repo, 'find').mockImplementation(async options => {
        await gate;
        return realFind(options);
      });

      const burst = Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          service.evaluateInbound('sessA', inbound({ id: `wamid.${i}`, chatId: `62800${i}@c.us` })),
        ),
      );
      release();
      await burst;

      expect(findSpy).toHaveBeenCalledTimes(1);
      expect(sends).toHaveLength(10);
    });

    it('refreshes cached rules once the 5-second TTL expires', async () => {
      const rule = await service.create('sessA', { name: 'all', replyText: 'v1', cooldownSeconds: 0 });
      const repo = ds.getRepository(AutomationRule);
      const findSpy = jest.spyOn(repo, 'find');
      const start = Date.now();
      const now = jest.spyOn(Date, 'now').mockReturnValue(start);
      try {
        await service.evaluateInbound('sessA', inbound({ id: 'wamid.1' }));
        // Direct DB write simulates a change made on another replica.
        await repo.update(rule.id, { replyText: 'v2' });

        now.mockReturnValue(start + 4_999);
        await service.evaluateInbound('sessA', inbound({ id: 'wamid.2' }));
        expect(findSpy).toHaveBeenCalledTimes(1);
        expect(sends.map(s => s.text)).toEqual(['v1', 'v1']);

        now.mockReturnValue(start + 5_000);
        await service.evaluateInbound('sessA', inbound({ id: 'wamid.3' }));
        expect(findSpy).toHaveBeenCalledTimes(2);
        expect(sends.map(s => s.text)).toEqual(['v1', 'v1', 'v2']);
      } finally {
        now.mockRestore();
      }
    });

    it('never caches failed lookups and does not evict a newer entry when an older failure settles', async () => {
      await service.create('sessA', { name: 'all', replyText: 'ok', cooldownSeconds: 0 });
      const repo = ds.getRepository(AutomationRule);
      const realFind = repo.find.bind(repo);

      // Immediate retry after a failed lookup hits the DB again instead of replaying the failure.
      const retrySpy = jest
        .spyOn(repo, 'find')
        .mockRejectedValueOnce(new Error('transient db blip'))
        .mockImplementationOnce(options => realFind(options));
      await service.evaluateInbound('sessA', inbound({ id: 'wamid.0' }));
      await service.evaluateInbound('sessA', inbound({ id: 'wamid.0b' }));
      expect(retrySpy).toHaveBeenCalledTimes(2);
      expect(sends.map(s => s.text)).toEqual(['ok']);
      retrySpy.mockRestore();

      service.invalidateSession('sessA');
      let rejectFirst!: (err: Error) => void;
      const firstPromise = new Promise<AutomationRule[]>((_resolve, reject) => {
        rejectFirst = reject;
      });
      const findSpy = jest
        .spyOn(repo, 'find')
        .mockImplementationOnce(() => firstPromise)
        .mockImplementation(options => realFind(options));

      const firstEval = service.evaluateInbound('sessA', inbound({ id: 'wamid.1' }));
      // Invalidate while the failing query is in flight, then warm a fresh healthy entry.
      service.invalidateSession('sessA');
      await service.evaluateInbound('sessA', inbound({ id: 'wamid.2' }));

      rejectFirst(new Error('transient db outage'));
      await firstEval;

      // The healthy entry warmed after invalidation must remain cached.
      await service.evaluateInbound('sessA', inbound({ id: 'wamid.3' }));
      expect(findSpy).toHaveBeenCalledTimes(2);
      expect(sends.map(s => s.text)).toEqual(['ok', 'ok', 'ok']);
    });

    it('invalidates the session cache after create, update, and remove, and drops rule cooldowns on remove', async () => {
      const repo = ds.getRepository(AutomationRule);
      const findSpy = jest.spyOn(repo, 'find');

      // Warm cache with empty rule list.
      await service.evaluateInbound('sessA', inbound({ id: 'wamid.0' }));
      expect(sends).toHaveLength(0);
      expect(findSpy).toHaveBeenCalledTimes(1);

      // create() invalidates the cached empty list.
      const rule = await service.create('sessA', { name: 'r1', replyText: 'first', cooldownSeconds: 300 });
      await service.evaluateInbound('sessA', inbound({ id: 'wamid.1' }));
      expect(sends.map(s => s.text)).toEqual(['first']);
      expect(findSpy).toHaveBeenCalledTimes(2);

      // update() invalidates the cached rule so new replyText and cooldown take effect immediately.
      await service.update('sessA', rule.id, { replyText: 'second', cooldownSeconds: 0 });
      await service.evaluateInbound('sessA', inbound({ id: 'wamid.2' }));
      expect(sends.map(s => s.text)).toEqual(['first', 'second']);
      expect(findSpy).toHaveBeenCalledTimes(3);

      // Re-arm cooldown on rule in a fresh chat and also create a rule on sessB to verify remove scopes cleanup.
      await service.update('sessA', rule.id, { cooldownSeconds: 300 });
      const otherRule = await service.create('sessB', { name: 'other', replyText: 'b', cooldownSeconds: 300 });
      await service.evaluateInbound('sessA', inbound({ id: 'wamid.3', chatId: '628222@c.us', from: '628222@c.us' }));
      await service.evaluateInbound('sessB', inbound({ id: 'wamid.4' }));
      expect(sends.filter(s => s.sessionId === 'sessA')).toHaveLength(3);

      const cooldowns = (service as unknown as { cooldowns: Map<string, number> }).cooldowns;
      expect([...cooldowns.keys()].some(k => k.startsWith(`sessA:${rule.id}:`))).toBe(true);
      expect([...cooldowns.keys()].some(k => k.startsWith(`sessB:${otherRule.id}:`))).toBe(true);

      await service.remove('sessA', rule.id);
      expect([...cooldowns.keys()].some(k => k.startsWith(`sessA:${rule.id}:`))).toBe(false);
      expect([...cooldowns.keys()].some(k => k.startsWith(`sessB:${otherRule.id}:`))).toBe(true);

      await service.evaluateInbound('sessA', inbound({ id: 'wamid.5', chatId: '628333@c.us', from: '628333@c.us' }));
      expect(sends.filter(s => s.sessionId === 'sessA')).toHaveLength(3);
      expect(findSpy).toHaveBeenCalledTimes(6);
    });

    it('forgetSession drops cached rules and cooldowns for that session only, and clearCache drops all', async () => {
      const ruleA = await service.create('sessA', { name: 'a', replyText: 'a', cooldownSeconds: 300 });
      const ruleB = await service.create('sessB', { name: 'b', replyText: 'b', cooldownSeconds: 300 });
      const repo = ds.getRepository(AutomationRule);
      const findSpy = jest.spyOn(repo, 'find');

      await service.evaluateInbound('sessA', inbound({ id: 'wamid.1' }));
      await service.evaluateInbound('sessB', inbound({ id: 'wamid.2' }));
      expect(findSpy).toHaveBeenCalledTimes(2);

      const cooldowns = (service as unknown as { cooldowns: Map<string, number> }).cooldowns;
      service.forgetSession('sessA');

      expect([...cooldowns.keys()].some(k => k.startsWith('sessA:'))).toBe(false);
      expect([...cooldowns.keys()].some(k => k.startsWith(`sessB:${ruleB.id}:`))).toBe(true);

      // sessB remains cached; sessA re-queries DB and can reply again because its cooldown was dropped.
      await service.evaluateInbound('sessB', inbound({ id: 'wamid.3' }));
      expect(findSpy).toHaveBeenCalledTimes(2);
      await service.evaluateInbound('sessA', inbound({ id: 'wamid.4' }));
      expect(findSpy).toHaveBeenCalledTimes(3);
      expect(sends.filter(s => s.sessionId === 'sessA')).toHaveLength(2);
      expect(ruleA.id).toBeDefined();

      // clearCache() drops both caches and all cooldowns across every session.
      service.clearCache();
      expect(cooldowns.size).toBe(0);
      await service.evaluateInbound('sessB', inbound({ id: 'wamid.5' }));
      expect(findSpy).toHaveBeenCalledTimes(4);
      expect(sends.filter(s => s.sessionId === 'sessB')).toHaveLength(2);
    });

    it('invalidates the session cache when its last live engine retires, but keeps it on engine replacement', async () => {
      const engines = new EngineRegistry();
      const wired = new AutomationRulesService(
        ds.getRepository(AutomationRule),
        ds.getRepository(Session),
        moduleRefStub,
        undefined,
        undefined,
        engines,
      );
      const repo = ds.getRepository(AutomationRule);
      const findSpy = jest.spyOn(repo, 'find');
      const engine1 = {} as IWhatsAppEngine;
      const engine2 = {} as IWhatsAppEngine;
      engines.set('sessA', engine1);

      const rule = await wired.create('sessA', { name: 'r', replyText: 'v1', cooldownSeconds: 0 });
      await wired.evaluateInbound('sessA', inbound({ id: 'wamid.1' }));
      expect(findSpy).toHaveBeenCalledTimes(1);

      // Replacing the engine keeps the session active in EngineRegistry, so the cache stays warm.
      await repo.update(rule.id, { replyText: 'v2' });
      engines.set('sessA', engine2);
      await wired.evaluateInbound('sessA', inbound({ id: 'wamid.2' }));
      expect(findSpy).toHaveBeenCalledTimes(1);
      expect(sends.map(s => s.text)).toEqual(['v1', 'v1']);

      // Retiring the last engine for sessA invalidates its cached rules.
      engines.delete('sessA');
      await wired.evaluateInbound('sessA', inbound({ id: 'wamid.3' }));
      expect(findSpy).toHaveBeenCalledTimes(2);
      expect(sends.map(s => s.text)).toEqual(['v1', 'v1', 'v2']);
    });

    it('invalidates cached rules when the system clock steps backward', async () => {
      const rule = await service.create('sessA', { name: 'all', replyText: 'v1', cooldownSeconds: 0 });
      const repo = ds.getRepository(AutomationRule);
      const findSpy = jest.spyOn(repo, 'find');
      const start = Date.now();
      const now = jest.spyOn(Date, 'now').mockReturnValue(start);
      try {
        await service.evaluateInbound('sessA', inbound({ id: 'wamid.1' }));
        await repo.update(rule.id, { replyText: 'v2' });

        // Backward clock jump must re-query instead of keeping the entry pinned until the old time arrives.
        now.mockReturnValue(start - 60_000);
        await service.evaluateInbound('sessA', inbound({ id: 'wamid.2' }));
        expect(findSpy).toHaveBeenCalledTimes(2);
        expect(sends.map(s => s.text)).toEqual(['v1', 'v2']);
      } finally {
        now.mockRestore();
      }
    });

    it('bounds enabledRulesCache size under distinct session probes and sweeps expired entries on miss', async () => {
      const repo = ds.getRepository(AutomationRule);
      jest.spyOn(repo, 'find').mockResolvedValue([]);
      const cache = (service as unknown as { enabledRulesCache: Map<string, unknown> }).enabledRulesCache;
      const start = Date.now();
      const now = jest.spyOn(Date, 'now').mockReturnValue(start);
      try {
        // Probe more than the 1,000-entry cap within a single TTL window.
        for (let i = 0; i < 1_050; i++) {
          await service.evaluateInbound(`probe-${i}`, inbound({ id: `wamid.${i}` }));
        }
        expect(cache.size).toBeLessThanOrEqual(1_000);
        expect(cache.has('probe-0')).toBe(false);
        expect(cache.has('probe-1049')).toBe(true);

        // Once the TTL passes, a single miss sweeps all expired entries.
        now.mockReturnValue(start + 5_000);
        await service.evaluateInbound('fresh-session', inbound({ id: 'wamid.fresh' }));
        expect(cache.size).toBe(1);
        expect(cache.has('fresh-session')).toBe(true);
      } finally {
        now.mockRestore();
      }
    });

    it('invalidates the session cache even when create, update, or remove DB writes reject', async () => {
      const rule = await service.create('sessA', { name: 'r', replyText: 'v1', cooldownSeconds: 0 });
      const repo = ds.getRepository(AutomationRule);
      const findSpy = jest.spyOn(repo, 'find');

      // Warm cache, then fail save() in create().
      await service.evaluateInbound('sessA', inbound({ id: 'wamid.1' }));
      expect(findSpy).toHaveBeenCalledTimes(1);
      jest.spyOn(repo, 'save').mockRejectedValueOnce(new Error('connection lost after commit'));
      await expect(service.create('sessA', { name: 'r2', replyText: 'v2' })).rejects.toThrow(
        'connection lost after commit',
      );
      await service.evaluateInbound('sessA', inbound({ id: 'wamid.2' }));
      expect(findSpy).toHaveBeenCalledTimes(2);

      // Fail update().
      jest.spyOn(repo, 'update').mockRejectedValueOnce(new Error('timeout after commit'));
      await expect(service.update('sessA', rule.id, { replyText: 'v3' })).rejects.toThrow('timeout after commit');
      await service.evaluateInbound('sessA', inbound({ id: 'wamid.3' }));
      expect(findSpy).toHaveBeenCalledTimes(3);

      // Fail remove().
      jest.spyOn(repo, 'remove').mockRejectedValueOnce(new Error('socket reset'));
      await expect(service.remove('sessA', rule.id)).rejects.toThrow('socket reset');
      await service.evaluateInbound('sessA', inbound({ id: 'wamid.4' }));
      expect(findSpy).toHaveBeenCalledTimes(4);
    });

    it('does not fire a removed rule or resurrect cooldowns when remove or forgetSession runs mid-evaluation', async () => {
      const rule = await service.create('sessA', { name: 'r1', replyText: 'stale', cooldownSeconds: 300 });
      const repo = ds.getRepository(AutomationRule);
      const realFind = repo.find.bind(repo);
      const cooldowns = (service as unknown as { cooldowns: Map<string, number> }).cooldowns;

      // Case 1: remove() runs while evaluateInbound is awaiting the DB rule lookup.
      let releaseFirst!: () => void;
      const gateFirst = new Promise<void>(resolve => (releaseFirst = resolve));
      jest.spyOn(repo, 'find').mockImplementationOnce(async options => {
        const rows = await realFind(options);
        await gateFirst;
        return rows;
      });
      const evalDuringRemove = service.evaluateInbound('sessA', inbound({ id: 'wamid.1' }));
      await service.remove('sessA', rule.id);
      releaseFirst();
      await evalDuringRemove;

      expect(sends).toHaveLength(0);
      expect([...cooldowns.keys()].some(k => k.startsWith('sessA:'))).toBe(false);

      // Case 2: forgetSession() runs while evaluateInbound is awaiting the DB rule lookup.
      await service.create('sessA', { name: 'r2', replyText: 'stale-2', cooldownSeconds: 300 });
      let releaseSecond!: () => void;
      const gateSecond = new Promise<void>(resolve => (releaseSecond = resolve));
      jest.spyOn(repo, 'find').mockImplementationOnce(async options => {
        const rows = await realFind(options);
        await gateSecond;
        return rows;
      });
      const evalDuringForget = service.evaluateInbound('sessA', inbound({ id: 'wamid.2' }));
      service.forgetSession('sessA');
      releaseSecond();
      await evalDuringForget;

      expect(sends).toHaveLength(0);
      expect([...cooldowns.keys()].some(k => k.startsWith('sessA:'))).toBe(false);

      // Case 3: clearCache() runs while evaluateInbound is awaiting the DB rule lookup.
      let releaseThird!: () => void;
      const gateThird = new Promise<void>(resolve => (releaseThird = resolve));
      jest.spyOn(repo, 'find').mockImplementationOnce(async options => {
        const rows = await realFind(options);
        await gateThird;
        return rows;
      });
      const evalDuringClear = service.evaluateInbound('sessA', inbound({ id: 'wamid.3' }));
      service.clearCache();
      releaseThird();
      await evalDuringClear;

      expect(sends).toHaveLength(0);
      expect(cooldowns.size).toBe(0);
    });

    it('enforces a 50_000 hard ceiling on cooldowns, sweeps by rule expiry, and resets threshold after eviction', async () => {
      const rule = await service.create('sessA', { name: 'short', replyText: 'ack', cooldownSeconds: 60 });
      const cooldowns = (service as unknown as { cooldowns: Map<string, number> }).cooldowns;

      // 1) Sweep by per-entry rule expiry: live-rule expired keys at 120s must be evicted (not kept 24h).
      const start = Date.now();
      const now = jest.spyOn(Date, 'now').mockReturnValue(start);
      try {
        await service.evaluateInbound('sessA', inbound({ id: 'w0', chatId: '628111@c.us', from: '628111@c.us' }));
        for (let i = 0; i < 9_999; i++) {
          const chat = `c-${i}@c.us`;
          (service as unknown as { enterCooldown: (s: string, r: unknown, c: string) => void }).enterCooldown(
            'sessA',
            rule,
            chat,
          );
        }
        now.mockReturnValue(start + 120_000);
        await service.evaluateInbound(
          'sessA',
          inbound({ id: 'w1', chatId: 'trigger-sweep@c.us', from: 'trigger-sweep@c.us' }),
        );
        expect(cooldowns.has(`sessA:${rule.id}:628111@c.us`)).toBe(false);
        expect(cooldowns.size).toBeLessThan(100);
      } finally {
        now.mockRestore();
      }

      // 2) Reset sweep threshold after eviction (size grew past 20_000 then evicted back to small size).
      cooldowns.clear();
      const meta = (service as unknown as { cooldownMeta?: Map<string, unknown> }).cooldownMeta;
      meta?.clear();
      (service as unknown as { nextCooldownSweepAt: number }).nextCooldownSweepAt = 40_000;
      const oldTime = Date.now() - 120_000;
      for (let i = 0; i < 40_000; i++) {
        cooldowns.set(`sessA:${rule.id}:old-${i}`, oldTime);
        meta?.set(`sessA:${rule.id}:old-${i}`, { sessionId: 'sessA', ruleId: rule.id });
      }
      await service.evaluateInbound(
        'sessA',
        inbound({ id: 'w2', chatId: 'fresh-after-big@c.us', from: 'fresh-after-big@c.us' }),
      );
      expect((service as unknown as { nextCooldownSweepAt: number }).nextCooldownSweepAt).toBe(10_000);

      // 3) Hard ceiling 50_000: live unexpired entries cannot push size beyond 50_000.
      cooldowns.clear();
      meta?.clear();
      const fresh = Date.now();
      for (let i = 0; i < 50_000; i++) cooldowns.set(`live-${i}`, fresh);
      for (let i = 0; i < 5; i++) {
        await service.evaluateInbound(
          'sessA',
          inbound({ id: `w-cap-${i}`, chatId: `cap-${i}@c.us`, from: `cap-${i}@c.us` }),
        );
      }
      expect(cooldowns.size).toBeLessThanOrEqual(50_000);
    });

    it('sweeps expired short-TTL entries before FIFO eviction at cap and cleans ruleCooldownSeconds on forgetSession', async () => {
      const longRule = await service.create('sessA', { name: 'long24h', replyText: 'long', cooldownSeconds: 86_400 });
      const shortRule = await service.create('sessA', { name: 'short1s', replyText: 'short', cooldownSeconds: 1 });
      const otherRule = await service.create('sessB', { name: 'other', replyText: 'other', cooldownSeconds: 30 });
      const svcPriv = service as unknown as {
        cooldowns: Map<string, number>;
        cooldownMeta: Map<string, { sessionId: string; ruleId: string }>;
        ruleCooldownSeconds: Map<string, { sessionId: string; cooldownSeconds: number }>;
        nextCooldownSweepAt: number;
        lastCapSweepAt: number;
        enterCooldown: (s: string, r: unknown, c: string) => void;
      };

      const start = Date.now();
      const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(start);
      try {
        // Put 24h entry at the front (oldest FIFO slot), then fill up to 50_000 with 1s entries.
        svcPriv.enterCooldown('sessA', longRule, 'vip@c.us');
        svcPriv.ruleCooldownSeconds.set(shortRule.id, { sessionId: 'sessA', cooldownSeconds: 1 });
        for (let i = 0; i < 49_999; i++) {
          const k = `sessA:${shortRule.id}:s-${i}@c.us`;
          svcPriv.cooldowns.set(k, start);
          svcPriv.cooldownMeta.set(k, { sessionId: 'sessA', ruleId: shortRule.id });
        }
        // Even if nextCooldownSweepAt is past cap and lastCapSweepAt was at `start`, advancing 2s must sweep first.
        svcPriv.nextCooldownSweepAt = 50_001;
        svcPriv.lastCapSweepAt = start;
        nowSpy.mockReturnValue(start + 2_000);

        svcPriv.enterCooldown('sessA', longRule, 'new-vip@c.us');
        expect(svcPriv.cooldowns.has(`sessA:${longRule.id}:vip@c.us`)).toBe(true);
        expect(svcPriv.cooldowns.has(`sessA:${longRule.id}:new-vip@c.us`)).toBe(true);
        expect(svcPriv.cooldowns.size).toBe(2);

        // forgetSession removes ruleCooldownSeconds for sessA while retaining sessB.
        svcPriv.enterCooldown('sessB', otherRule, 'b@c.us');
        expect(svcPriv.ruleCooldownSeconds.has(longRule.id)).toBe(true);
        expect(svcPriv.ruleCooldownSeconds.has(shortRule.id)).toBe(true);
        expect(svcPriv.ruleCooldownSeconds.has(otherRule.id)).toBe(true);

        service.forgetSession('sessA');
        expect(svcPriv.ruleCooldownSeconds.has(longRule.id)).toBe(false);
        expect(svcPriv.ruleCooldownSeconds.has(shortRule.id)).toBe(false);
        expect(svcPriv.ruleCooldownSeconds.has(otherRule.id)).toBe(true);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('delete executes without opening an implicit SQLite transaction that rolls back sibling writes', async () => {
      const rule = await service.create('sessA', { name: 'del-no-tx', replyText: 'ack' });
      const sessions = ds.getRepository(Session);
      let sibling = Promise.resolve();
      const sub = {
        listenTo: () => AutomationRule,
        beforeRemove: () => {
          sibling = (async () => {
            await sessions.update('sessB', { status: SessionStatus.FAILED });
          })();
          throw new Error('abort remove after sibling write');
        },
      };
      ds.subscribers.push(sub);
      try {
        await sessions.update('sessB', { status: SessionStatus.READY });
        await expect(service.remove('sessA', rule.id)).rejects.toThrow('abort remove after sibling write');
        await sibling;
        expect((await sessions.findOneByOrFail({ id: 'sessB' })).status).toBe(SessionStatus.FAILED);
      } finally {
        ds.subscribers.pop();
      }
    });

    it('never fires an autoreply rule for revoked tombstone messages', async () => {
      await service.create('sessA', { name: 'catch-all', replyText: 'ack', cooldownSeconds: 0 });

      await service.evaluateInbound('sessA', inbound({ type: 'revoked', body: '' }));
      expect(sends).toHaveLength(0);

      await service.evaluateInbound('sessA', inbound({ id: 'wamid.text', type: 'text', body: 'hi' }));
      expect(sends).toHaveLength(1);
    });

    it('answers a captioned photo once, not its copy in HD as well', async () => {
      await service.create('sessA', { name: 'catch-all', replyText: 'ack', cooldownSeconds: 0 });

      await service.evaluateInbound('sessA', inbound({ id: 'wamid.photo', type: 'image', body: 'menu' }));
      await service.evaluateInbound(
        'sessA',
        inbound({ id: 'wamid.hd', type: 'image', body: 'menu', hdCopyOf: 'wamid.photo' }),
      );

      expect(sends).toHaveLength(1);
    });

    it('shares cooldown state across @c.us, @s.whatsapp.net, and mapped @lid forms of the same chat', async () => {
      const lidStore = {
        resolveLid: jest.fn((jid: string) => (jid.startsWith('999888') ? '628111' : null)),
        findPhoneForLid: jest.fn().mockResolvedValue('628111'),
        phonesForLidsPersisted: jest.fn().mockResolvedValue({ '999888': '628111' }),
      };
      const wired = new AutomationRulesService(
        ds.getRepository(AutomationRule),
        ds.getRepository(Session),
        { get: () => ({ sendText: (s: string, d: { chatId: string; text: string }) => sendImpl(s, d) }) } as never,
        lidStore as never,
      );
      await wired.create('sessA', { name: 'greet', replyText: 'hello', cooldownSeconds: 300 });

      await wired.evaluateInbound('sessA', inbound({ id: 'm1', chatId: '628111@s.whatsapp.net' }));
      await wired.evaluateInbound('sessA', inbound({ id: 'm2', chatId: '628111@c.us' }));
      await wired.evaluateInbound('sessA', inbound({ id: 'm3', chatId: '999888@lid' }));

      expect(sends).toHaveLength(1);
      expect(sends[0].chatId).toBe('628111@s.whatsapp.net');
    });

    it('suppresses autoreply and avoids consuming cooldown while a chat is handed over, then resumes on bot state', async () => {
      let handoverState: 'bot' | 'human' | 'closed' | null = 'human';
      const findHandoverForChat = jest.fn((_s: string, _c: string, isHolderInstalled?: (h: string) => boolean) =>
        Promise.resolve().then(() => {
          if (isHolderInstalled && !isHolderInstalled('chatwoot')) return null;
          return handoverState ? { pluginId: 'chatwoot', handoverState } : null;
        }),
      );
      const wired = new AutomationRulesService(
        ds.getRepository(AutomationRule),
        ds.getRepository(Session),
        { get: () => ({ sendText: (s: string, d: { chatId: string; text: string }) => sendImpl(s, d) }) } as never,
        undefined,
        undefined,
        undefined,
        { findHandoverForChat } as never,
        { getPlugin: (id: string) => (id === 'chatwoot' ? {} : undefined) } as never,
      );
      await wired.create('sessA', { name: 'greet', replyText: 'hello', cooldownSeconds: 300 });

      // Human state suppresses reply without arming cooldown.
      await wired.evaluateInbound('sessA', inbound({ id: 'm1' }));
      expect(sends).toHaveLength(0);

      // Closed state also suppresses reply.
      handoverState = 'closed';
      await wired.evaluateInbound('sessA', inbound({ id: 'm2' }));
      expect(sends).toHaveLength(0);

      // Returning to bot state fires immediately because cooldown was not consumed during handover.
      handoverState = 'bot';
      await wired.evaluateInbound('sessA', inbound({ id: 'm3' }));
      expect(sends).toHaveLength(1);
    });

    it('fails open and still sends autoreply when handover lookup rejects', async () => {
      const wired = new AutomationRulesService(
        ds.getRepository(AutomationRule),
        ds.getRepository(Session),
        { get: () => ({ sendText: (s: string, d: { chatId: string; text: string }) => sendImpl(s, d) }) } as never,
        undefined,
        undefined,
        undefined,
        { findHandoverForChat: jest.fn().mockRejectedValue(new Error('db timeout')) } as never,
      );
      await wired.create('sessA', { name: 'greet', replyText: 'hello', cooldownSeconds: 0 });

      await wired.evaluateInbound('sessA', inbound({ id: 'm1' }));
      expect(sends).toHaveLength(1);
    });

    it('re-checks cooldown after awaiting handover lookup so concurrent burst messages send only one autoreply', async () => {
      let releaseHandover!: () => void;
      const handoverGate = new Promise<void>(resolve => {
        releaseHandover = resolve;
      });
      const findHandoverForChat = jest.fn(async () => {
        await handoverGate;
        return null;
      });
      const wired = new AutomationRulesService(
        ds.getRepository(AutomationRule),
        ds.getRepository(Session),
        { get: () => ({ sendText: (s: string, d: { chatId: string; text: string }) => sendImpl(s, d) }) } as never,
        undefined,
        undefined,
        undefined,
        { findHandoverForChat } as never,
      );
      await wired.create('sessA', { name: 'greet', replyText: 'hello', cooldownSeconds: 60 });

      const first = wired.evaluateInbound('sessA', inbound({ id: 'm-burst-1' }));
      const second = wired.evaluateInbound('sessA', inbound({ id: 'm-burst-2' }));
      await new Promise<void>(resolve => setImmediate(resolve));
      releaseHandover();
      await Promise.all([first, second]);

      expect(sends).toHaveLength(1);
    });
  });
});
