import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { UnifiedSendService } from './unified-send.service';
import { UnifiedSendDto } from './dto/send.dto';
import { ActorContext } from '../auth/actor-context';

const actor: ActorContext = { ownerId: 'user-a', isAdmin: false, allowedSessions: null };

function dto(overrides: Record<string, unknown> = {}): UnifiedSendDto {
  return {
    sessionIds: ['s1'],
    targetSource: 'input',
    targets: [{ phone: '081234567890', name: 'Budi', variables: { var1: 'Jakarta' } }],
    message: { source: 'input', text: 'Halo {name} dari {var1}' },
    ...overrides,
  } as unknown as UnifiedSendDto;
}

describe('UnifiedSendService', () => {
  let service: UnifiedSendService;
  let bulk: { createBatch: jest.Mock };
  let phonebook: { resolveContactsByIds: jest.Mock; resolveGroupContacts: jest.Mock };
  let templates: { findById: jest.Mock };
  let polls: { findOne: jest.Mock };
  let sessions: { findOne: jest.Mock };
  let groups: { getGroupInfo: jest.Mock };
  let contacts: { getAllContacts: jest.Mock };
  let engines: { has: jest.Mock };
  let recurring: { create: jest.Mock };
  let followUps: { createFromSend: jest.Mock };
  let batchCounter: number;

  beforeEach(() => {
    batchCounter = 0;
    bulk = {
      createBatch: jest
        .fn()
        .mockImplementation((sessionId: string, batchDto: { messages: unknown[]; options?: { scheduleAt?: string } }) =>
          Promise.resolve({
            batchId: `batch_${++batchCounter}`,
            sessionId,
            status: batchDto.options?.scheduleAt ? 'scheduled' : 'pending',
            scheduleAt: batchDto.options?.scheduleAt ? new Date(batchDto.options.scheduleAt) : null,
            messages: batchDto.messages,
          }),
        ),
    };
    phonebook = {
      resolveContactsByIds: jest.fn(),
      resolveGroupContacts: jest.fn(),
    };
    templates = { findById: jest.fn() };
    polls = { findOne: jest.fn() };
    sessions = {
      findOne: jest
        .fn()
        .mockImplementation((id: string) =>
          id === 'ghost'
            ? Promise.reject(new NotFoundException(`Session with id '${id}' not found`))
            : Promise.resolve({ id, phone: '6289999999999' }),
        ),
    };
    groups = { getGroupInfo: jest.fn() };
    contacts = { getAllContacts: jest.fn().mockResolvedValue([]) };
    engines = { has: jest.fn().mockReturnValue(true) };
    recurring = {
      create: jest.fn().mockResolvedValue({ id: 'rec-1', nextRunAt: new Date('2026-12-06T02:00:00.000Z') }),
    };
    followUps = {
      createFromSend: jest
        .fn()
        .mockImplementation((_actor: unknown, input: { sessionId: string }) =>
          Promise.resolve({ id: `fu-${input.sessionId}` }),
        ),
    };
    service = new UnifiedSendService(
      bulk as never,
      phonebook as never,
      templates as never,
      polls as never,
      sessions as never,
      groups as never,
      engines as never,
      recurring as never,
      followUps as never,
      contacts as never,
    );
  });

  it('creates one batch per session with normalized chatIds and per-target variables', async () => {
    const result = await service.send(dto({ sessionIds: ['s1', 's2'] }), actor);
    expect(result.totalTargets).toBe(1);
    expect(result.batches).toHaveLength(1); // one target → one session gets it
    expect(bulk.createBatch).toHaveBeenCalledTimes(1);
    const [sessionId, batchDto] = bulk.createBatch.mock.calls[0] as [
      string,
      { messages: Array<Record<string, unknown>> },
    ];
    expect(sessionId).toBe('s1');
    expect(batchDto.messages[0]).toEqual({
      chatId: '6281234567890@c.us',
      type: 'text',
      content: { text: 'Halo {name} dari {var1}' },
      variables: { var1: 'Jakarta', name: 'Budi' },
    });
  });

  it('distributes targets across sessions, maps delay range, and forces typing on (false ignored)', async () => {
    const targets = Array.from({ length: 4 }, (_, i) => ({ phone: `08123456789${i}` }));
    const result = await service.send(
      dto({ sessionIds: ['s1', 's2'], targets, delayMs: 12000, delayToMs: 20000, simulateTyping: false }),
      actor,
    );
    expect(result.batches?.map(b => b.targetCount)).toEqual([2, 2]);
    const options = (bulk.createBatch.mock.calls[0] as [string, { options: Record<string, unknown> }])[1].options;
    expect(options).toMatchObject({
      delayBetweenMessages: 12000,
      minDelay: 12000,
      maxDelay: 20000,
      simulateTyping: true,
    });
  });

  it('clamps delay below the 10s anti-ban floor instead of rejecting', async () => {
    await service.send(dto({ delayMs: 2000, delayToMs: 5000 }), actor);
    const options = (bulk.createBatch.mock.calls[0] as [string, { options: Record<string, unknown> }])[1].options;
    expect(options.delayBetweenMessages).toBe(10000);
    expect(options.minDelay).toBeUndefined();
    expect(options.maxDelay).toBeUndefined();
  });

  it('sends per input row: same number twice with different name/variables is two messages; limitation caps rows', async () => {
    const result = await service.send(
      dto({
        targets: [
          { phone: '081234567890', name: 'First', variables: { var1: 'INV-001' } },
          { phone: '+6281234567890', name: 'First Lagi', variables: { var1: 'INV-002' } },
          { phone: '082198765432', name: 'Second' },
          { phone: '083311122233', name: 'Third' },
        ],
        limitation: 3,
      }),
      actor,
    );
    expect(result.totalTargets).toBe(3);
    const messages = (
      bulk.createBatch.mock.calls[0] as [
        string,
        { messages: Array<{ chatId: string; variables: { name: string; var1?: string } }> },
      ]
    )[1].messages;
    expect(messages.map(m => m.variables.name)).toEqual(['First', 'First Lagi', 'Second']);
    expect(messages[0].chatId).toBe(messages[1].chatId);
    expect(messages.map(m => m.variables.var1)).toEqual(['INV-001', 'INV-002', undefined]);
  });

  it('rejects invalid input phones precisely, before creating anything', async () => {
    await expect(service.send(dto({ targets: [{ phone: 'abc' }, { phone: '081234567890' }] }), actor)).rejects.toThrow(
      /Invalid target phone\(s\): abc/,
    );
    expect(bulk.createBatch).not.toHaveBeenCalled();
  });

  it('rejects unknown sessions and sessions outside the key scope', async () => {
    await expect(service.send(dto({ sessionIds: ['ghost'] }), actor)).rejects.toThrow(/Session 'ghost' not found/);
    const scoped: ActorContext = { ownerId: 'user-a', isAdmin: false, allowedSessions: ['other'] };
    await expect(service.send(dto(), scoped)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('immediate sends refuse inactive sessions up front; scheduled sends accept them', async () => {
    engines.has.mockReturnValue(false);
    await expect(service.send(dto(), actor)).rejects.toThrow(/Session\(s\) not active: s1/);
    expect(bulk.createBatch).not.toHaveBeenCalled();

    const future = new Date(Date.now() + 3_600_000).toISOString();
    const result = await service.send(dto({ schedule: { at: future, windowMinutes: 30 } }), actor);
    expect(result.batches?.[0].status).toBe('scheduled');
    expect(result.batches?.[0].scheduledAt).toBe(future);
    const options = (bulk.createBatch.mock.calls[0] as [string, { options: Record<string, unknown> }])[1].options;
    expect(options).toMatchObject({ scheduleAt: future, scheduleWindowMinutes: 30 });
  });

  it('resolves contacts and group sources through the phonebook', async () => {
    phonebook.resolveContactsByIds.mockResolvedValue([
      { id: 'c1', name: 'Budi', phone: '6281234567890', variables: { var1: 'Jakarta' } },
    ]);
    const byContacts = await service.send(
      dto({ targetSource: 'contacts', targets: undefined, contactIds: ['c1'] }),
      actor,
    );
    expect(byContacts.totalTargets).toBe(1);

    phonebook.resolveGroupContacts.mockResolvedValue([]);
    await expect(
      service.send(dto({ targetSource: 'group', targets: undefined, groupId: 'g1' }), actor),
    ).rejects.toThrow(/No valid targets/);
  });

  it('resolves WA group participants, skipping self and undialable numbers', async () => {
    groups.getGroupInfo.mockResolvedValue({
      participants: [
        { id: '6289999999999@c.us', number: '6289999999999', name: 'Me', isAdmin: true, isSuperAdmin: false },
        { id: '6281234567890@c.us', number: '6281234567890', name: 'Budi', isAdmin: false, isSuperAdmin: false },
        {
          id: '123456789012345@lid',
          number: '123456789012345678',
          name: 'LidOnly',
          isAdmin: false,
          isSuperAdmin: false,
        },
      ],
    });
    const result = await service.send(
      dto({ targetSource: 'waGroup', targets: undefined, waGroup: { sessionId: 's1', groupId: 'g@g.us' } }),
      actor,
    );
    expect(result.totalTargets).toBe(1);
    const messages = (bulk.createBatch.mock.calls[0] as [string, { messages: Array<{ chatId: string }> }])[1].messages;
    expect(messages[0].chatId).toBe('6281234567890@c.us');
  });

  it('resolves selected WA contacts with name variables, skipping self and undialable numbers', async () => {
    contacts.getAllContacts.mockResolvedValue([
      { id: '6289999999999@c.us', name: 'Me', number: '6289999999999', isMyContact: true, isBlocked: false },
      { id: '6281234567890@c.us', name: 'Budi', number: '6281234567890', isMyContact: true, isBlocked: false },
      { id: '14155551234@c.us', pushName: 'Sam', number: '14155551234', isMyContact: true, isBlocked: false },
      { id: '123456@lid', name: 'LidOnly', number: '', isMyContact: true, isBlocked: false },
    ]);
    const result = await service.send(
      dto({
        targetSource: 'waContacts',
        targets: undefined,
        waContacts: {
          sessionId: 's1',
          contactIds: ['6289999999999@c.us', '6281234567890@c.us', '14155551234@c.us', '123456@lid'],
        },
      }),
      actor,
    );
    expect(result.totalTargets).toBe(2);
    const messages = (
      bulk.createBatch.mock.calls[0] as [string, { messages: Array<{ chatId: string; variables: { name: string } }> }]
    )[1].messages;
    expect(messages.map(m => m.chatId)).toEqual(['6281234567890@c.us', '14155551234@c.us']);
    expect(messages.map(m => m.variables.name)).toEqual(['Budi', 'Sam']);
  });

  it('rejects WA contact ids the session does not have, naming them', async () => {
    contacts.getAllContacts.mockResolvedValue([
      { id: '6281234567890@c.us', name: 'Budi', number: '6281234567890', isMyContact: true, isBlocked: false },
    ]);
    await expect(
      service.send(
        dto({
          targetSource: 'waContacts',
          targets: undefined,
          waContacts: { sessionId: 's1', contactIds: ['6281234567890@c.us', 'gone@c.us'] },
        }),
        actor,
      ),
    ).rejects.toThrow(/WhatsApp contacts not found: gone@c\.us/);
    expect(bulk.createBatch).not.toHaveBeenCalled();
  });

  it('enforces the session fence on the waContacts session and requires the waContacts block', async () => {
    const scoped: ActorContext = { ownerId: 'user-a', isAdmin: false, allowedSessions: ['s1'] };
    await expect(
      service.send(
        dto({
          targetSource: 'waContacts',
          targets: undefined,
          waContacts: { sessionId: 's2', contactIds: ['6281234567890@c.us'] },
        }),
        scoped,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.send(dto({ targetSource: 'waContacts', targets: undefined }), actor)).rejects.toThrow(
      /waContacts is required/,
    );
  });

  it('rejects waContacts from a session that is not a selected sender (anti-mis-send guard)', async () => {
    // Sender sessions = ['s1'] (dto default); contacts sourced from accessible 's2' must be
    // refused so session A's contacts can never be sent through device B.
    await expect(
      service.send(
        dto({
          targetSource: 'waContacts',
          targets: undefined,
          waContacts: { sessionId: 's2', contactIds: ['6281234567890@c.us'] },
        }),
        actor,
      ),
    ).rejects.toThrow(/waContacts sessionId must be one of the selected sender sessions/);
    expect(contacts.getAllContacts).not.toHaveBeenCalled();
    expect(bulk.createBatch).not.toHaveBeenCalled();
  });

  it('rejects waGroup from a session that is not a selected sender (anti-mis-send guard)', async () => {
    await expect(
      service.send(
        dto({ targetSource: 'waGroup', targets: undefined, waGroup: { sessionId: 's2', groupId: 'g@g.us' } }),
        actor,
      ),
    ).rejects.toThrow(/waGroup sessionId must be one of the selected sender sessions/);
    expect(groups.getGroupInfo).not.toHaveBeenCalled();
    expect(bulk.createBatch).not.toHaveBeenCalled();
  });

  it('accepts waContacts when the source session is among several selected senders', async () => {
    contacts.getAllContacts.mockResolvedValue([
      { id: '6281234567890@c.us', name: 'Budi', number: '6281234567890', isMyContact: true, isBlocked: false },
    ]);
    const result = await service.send(
      dto({
        sessionIds: ['s1', 's2'],
        targetSource: 'waContacts',
        targets: undefined,
        waContacts: { sessionId: 's2', contactIds: ['6281234567890@c.us'] },
      }),
      actor,
    );
    expect(result.totalTargets).toBe(1);
    expect(contacts.getAllContacts).toHaveBeenCalledWith('s2');
  });

  it('builds poll batches from a poll template and from an inline poll', async () => {
    polls.findOne.mockResolvedValue({ message: 'Puas {name}?', choices: ['Ya', 'Tidak'], multipleSelect: false });
    await service.send(dto({ message: { source: 'poll', pollTemplateId: 'p1' } }), actor);
    let messages = (bulk.createBatch.mock.calls[0] as [string, { messages: Array<Record<string, unknown>> }])[1]
      .messages;
    expect(messages[0]).toMatchObject({
      type: 'poll',
      content: { poll: { name: 'Puas {name}?', choices: ['Ya', 'Tidak'], multipleSelect: false } },
    });

    await service.send(
      dto({ message: { source: 'poll', poll: { name: 'Q?', choices: ['a', 'b'], multipleSelect: true } } }),
      actor,
    );
    messages = (bulk.createBatch.mock.calls[1] as [string, { messages: Array<Record<string, unknown>> }])[1].messages;
    expect(messages[0]).toMatchObject({ type: 'poll', content: { poll: { multipleSelect: true } } });
  });

  it('rejects poll+file and poll with both template and inline definitions', async () => {
    await expect(
      service.send(
        dto({
          message: { source: 'poll', poll: { name: 'Q?', choices: ['a', 'b'] } },
          file: { source: 'url', url: 'https://x.co/a.pdf' },
        }),
        actor,
      ),
    ).rejects.toThrow(/cannot be attached to a poll/);
    await expect(
      service.send(
        dto({ message: { source: 'poll', pollTemplateId: 'p1', poll: { name: 'Q?', choices: ['a', 'b'] } } }),
        actor,
      ),
    ).rejects.toThrow(/either pollTemplateId or poll/);
  });

  it('builds buttons batches, deriving ids from labels and keeping {{variables}} for per-row rendering', async () => {
    await service.send(
      dto({
        message: {
          source: 'input',
          text: 'Halo {{name}}, paket {{var1}} siap. Lanjut?',
          footer: '— Tim',
          buttons: [{ text: 'Ya, lanjut' }, { id: 'no', text: 'Tidak' }, { text: '{{var2}}' }],
        },
      }),
      actor,
    );
    const messages = (bulk.createBatch.mock.calls[0] as [string, { messages: Array<Record<string, unknown>> }])[1]
      .messages;
    expect(messages[0]).toMatchObject({
      type: 'buttons',
      content: {
        buttons: {
          body: 'Halo {{name}}, paket {{var1}} siap. Lanjut?',
          footer: '— Tim',
          buttons: [
            { id: 'ya-lanjut', text: 'Ya, lanjut' },
            { id: 'no', text: 'Tidak' },
            { id: 'button-3', text: '{{var2}}' },
          ],
        },
      },
    });
  });

  it('rejects buttons with a file, template source, empty body, or footer without buttons', async () => {
    await expect(
      service.send(
        dto({
          message: { source: 'input', text: 'Halo', buttons: [{ text: 'Ya' }] },
          file: { source: 'url', url: 'https://x.co/a.pdf' },
        }),
        actor,
      ),
    ).rejects.toThrow(/cannot be attached to a buttons/);
    await expect(
      service.send(dto({ message: { source: 'template', templateId: 't1', buttons: [{ text: 'Ya' }] } }), actor),
    ).rejects.toThrow(/only be attached to an input/);
    await expect(
      service.send(dto({ message: { source: 'input', text: '  ', buttons: [{ text: 'Ya' }] } }), actor),
    ).rejects.toThrow(/buttons body/);
    await expect(service.send(dto({ message: { source: 'input', text: 'Halo', footer: 'x' } }), actor)).rejects.toThrow(
      /footer requires/,
    );
  });

  it('composes text templates header/body/footer without rendering per-target variables', async () => {
    templates.findById.mockResolvedValue({ header: 'Promo', body: 'Halo {name}', footer: '— Tim' });
    await service.send(dto({ message: { source: 'template', templateId: 't1' } }), actor);
    const messages = (bulk.createBatch.mock.calls[0] as [string, { messages: Array<{ content: { text: string } }> }])[1]
      .messages;
    expect(messages[0].content.text).toBe('Promo\n\nHalo {name}\n\n— Tim');
  });

  it('maps file URLs to media types by extension and PDFs to generated documents', async () => {
    await service.send(dto({ file: { source: 'url', url: 'https://cdn.example.com/foto.jpg' } }), actor);
    let messages = (bulk.createBatch.mock.calls[0] as [string, { messages: Array<Record<string, unknown>> }])[1]
      .messages;
    expect(messages[0]).toMatchObject({
      type: 'image',
      content: {
        image: { url: 'https://cdn.example.com/foto.jpg', mimetype: 'image/jpeg' },
        caption: 'Halo {name} dari {var1}',
      },
    });

    await service.send(dto({ file: { source: 'pdf', pdfText: 'Invoice {name}' } }), actor);
    messages = (bulk.createBatch.mock.calls[1] as [string, { messages: Array<Record<string, unknown>> }])[1].messages;
    expect(messages[0]).toMatchObject({
      type: 'document',
      content: { pdf: { text: 'Invoice {name}' }, caption: 'Halo {name} dari {var1}' },
    });

    await expect(
      service.send(dto({ file: { source: 'url', url: 'https://cdn.example.com/suara.mp3' } }), actor),
    ).rejects.toThrow(/cannot be attached to an audio file/);
  });

  it('maps uploaded files to media types by mimetype and carries base64 into the batch', async () => {
    await service.send(
      dto({
        file: { source: 'upload', base64: 'data:image/png;base64,QUJD', mimetype: 'image/png', filename: 'foto.png' },
      }),
      actor,
    );
    let messages = (bulk.createBatch.mock.calls[0] as [string, { messages: Array<Record<string, unknown>> }])[1]
      .messages;
    expect(messages[0]).toMatchObject({
      type: 'image',
      content: {
        image: { base64: 'QUJD', mimetype: 'image/png', filename: 'foto.png' },
        caption: 'Halo {name} dari {var1}',
      },
    });

    await service.send(
      dto({
        file: { source: 'upload', base64: 'QUJD', mimetype: 'application/pdf', filename: 'invoice.pdf' },
      }),
      actor,
    );
    messages = (bulk.createBatch.mock.calls[1] as [string, { messages: Array<Record<string, unknown>> }])[1].messages;
    expect(messages[0]).toMatchObject({
      type: 'document',
      content: { document: { base64: 'QUJD', mimetype: 'application/pdf', filename: 'invoice.pdf' } },
    });

    await expect(
      service.send(dto({ file: { source: 'upload', base64: 'QUJD', mimetype: 'audio/mpeg' } }), actor),
    ).rejects.toThrow(/cannot be attached to an audio file/);
    await expect(service.send(dto({ file: { source: 'upload', mimetype: 'image/png' } }), actor)).rejects.toThrow(
      /file\.base64 is required/,
    );
    await expect(service.send(dto({ file: { source: 'upload', base64: 'QUJD' } }), actor)).rejects.toThrow(
      /file\.mimetype is required/,
    );
  });

  it('creates a recurring schedule instead of batches when recurring is present', async () => {
    const result = await service.send(
      dto({ recurring: { name: 'promo', period: 'weekly', daysOfWeek: [1], timeOfDay: '09:00' } }),
      actor,
    );
    expect(result.recurringScheduleId).toBe('rec-1');
    expect(result.nextRunAt).toBe('2026-12-06T02:00:00.000Z');
    expect(result.totalTargets).toBe(1);
    expect(bulk.createBatch).not.toHaveBeenCalled();
    expect(recurring.create).toHaveBeenCalledWith(
      actor,
      expect.objectContaining({ name: 'promo', period: 'weekly' }),
      expect.objectContaining({ targetSource: 'input' }),
    );
  });

  it('validates delayToMs >= delayMs and positive session weights', async () => {
    await expect(service.send(dto({ delayMs: 20000, delayToMs: 12000 }), actor)).rejects.toThrow(/delayToMs/);
    await expect(service.send(dto({ sessionWeights: { s1: 0 } }), actor)).rejects.toThrow(/sessionWeights/);
  });

  it('executePayload replays a stored payload and returns batch ids', async () => {
    const batchIds = await service.executePayload(
      {
        sessionIds: ['s1'],
        targetSource: 'input',
        targets: [{ phone: '081234567890' }],
        message: { source: 'input', text: 'hi' },
      },
      actor,
    );
    expect(batchIds).toEqual(['batch_1']);
  });

  it('validatePayload enforces the creator scope without creating batches', async () => {
    const payload = {
      sessionIds: ['s1'],
      targetSource: 'input',
      targets: [{ phone: '081234567890' }],
      message: { source: 'input', text: 'hi' },
    };
    await expect(service.validatePayload(payload, actor)).resolves.toBe(1);
    expect(bulk.createBatch).not.toHaveBeenCalled();

    const scoped: ActorContext = { ownerId: 'user-a', isAdmin: false, allowedSessions: ['other'] };
    await expect(service.validatePayload(payload, scoped)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.validatePayload({ targetSource: 'input' }, actor)).rejects.toThrow(
      /must be a unified-send body/,
    );
  });

  it('a mid-dispatch batch failure names the session and the batches already created', async () => {
    bulk.createBatch
      .mockResolvedValueOnce({ batchId: 'batch_1', status: 'pending', scheduleAt: null })
      .mockRejectedValueOnce(new BadRequestException('queue full'));
    const targets = Array.from({ length: 4 }, (_, i) => ({ phone: `08123456789${i}` }));
    await expect(service.send(dto({ sessionIds: ['s1', 's2'], targets }), actor)).rejects.toThrow(
      /Failed to create batch for session 's2'.*batches already created: batch_1/,
    );
  });

  describe('followUp attachment', () => {
    it('creates one follow-up per session batch with that batch’s recipients', async () => {
      const targets = Array.from({ length: 4 }, (_, i) => ({ phone: `08123456789${i}` }));
      const result = await service.send(
        dto({ sessionIds: ['s1', 's2'], targets, followUp: { delayHours: 24, message: 'Sudah dicek?' } }),
        actor,
      );
      expect(result.followUpIds).toEqual(['fu-s1', 'fu-s2']);
      expect(followUps.createFromSend).toHaveBeenCalledTimes(2);
      const calls = followUps.createFromSend.mock.calls as Array<
        [ActorContext, { sessionId: string; phones: string[]; message: string; delayMinutes: number; anchor: Date }]
      >;
      expect(calls[0][0]).toBe(actor);
      expect(calls[0][1]).toMatchObject({ sessionId: 's1', message: 'Sudah dicek?', delayMinutes: 1440 });
      expect(calls[0][1].phones).toHaveLength(2);
      expect(calls[1][1].phones).toHaveLength(2);
      // The two slices partition the recipients.
      expect([...calls[0][1].phones, ...calls[1][1].phones].sort()).toEqual([
        '6281234567890',
        '6281234567891',
        '6281234567892',
        '6281234567893',
      ]);
    });

    it('anchors the follow-up to scheduledAt for scheduled sends', async () => {
      const at = new Date(Date.now() + 3_600_000).toISOString();
      await service.send(dto({ schedule: { at }, followUp: { delayHours: 2, message: 'cek' } }), actor);
      const input = (followUps.createFromSend.mock.calls[0] as [unknown, { anchor: Date; delayMinutes: number }])[1];
      expect(input.anchor.toISOString()).toBe(at);
      expect(input.delayMinutes).toBe(120);
    });

    it('a follow-up write failure does not fail the send', async () => {
      followUps.createFromSend.mockRejectedValue(new Error('db down'));
      const result = await service.send(dto({ followUp: { delayHours: 1, message: 'cek' } }), actor);
      expect(result.batches).toHaveLength(1);
      expect(result.followUpIds).toBeUndefined();
    });

    it('no followUp in the request → no follow-ups created', async () => {
      const result = await service.send(dto(), actor);
      expect(followUps.createFromSend).not.toHaveBeenCalled();
      expect(result.followUpIds).toBeUndefined();
    });
  });
});
