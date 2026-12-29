import { randomUUID } from 'crypto';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, FindOperator, In, Repository } from 'typeorm';
import { LidMappingStoreService } from '../../engine/identity/lid-mapping-store.service';
import type { LidMapping } from '../../engine/identity/lid-mapping.entity';
import {
  BadRequestException,
  ConflictException,
  ExecutionContext,
  NotFoundException,
  PayloadTooLargeException,
} from '@nestjs/common';
import { from, lastValueFrom } from 'rxjs';
import { MessageSendService } from './message-send.service';
import { Message, MessageDirection, MessageStatus } from './entities/message.entity';
import { Session, SessionStatus } from '../session/entities/session.entity';
import { SessionService } from '../session/session.service';
import { EngineRegistry } from '../../engine/engine-registry.service';
import type { IWhatsAppEngine } from '../../engine/interfaces/whatsapp-engine.interface';
import { HookManager } from '../../core/hooks';
import { TemplateService } from '../template/template.service';
import { Template } from '../template/entities/template.entity';
import { SsrfBlockedError } from '../../common/security/ssrf-guard';
import { SendPacingService } from './send-pacing.service';
import { PendingMessageReaperService, type PendingMessageReaperStats } from './pending-message-reaper.service';
import { EnginePageError } from '../../common/errors/engine-page.error';
import type { MessageProjector } from '../session/message-projector.service';
import { EngineNotReadyError } from '../../common/errors/engine-not-ready.error';
import { SendIdempotencyKey } from './entities/send-idempotency-key.entity';
import { SendIdempotencyService } from './idempotency/send-idempotency.service';
import { SendIdempotencyInterceptor, sendFailureProvesNothingSent } from './idempotency/send-idempotency.interceptor';
import { runClaimedSend } from './idempotency/run-idempotent-send';
import { provesNothingSent } from '../../common/errors/engine-not-sent.error';
import { BaileysMessaging, type BaileysMessagingHost } from '../../engine/adapters/baileys-messaging';
import { WhatsAppWebJsAdapter } from '../../engine/adapters/whatsapp-web-js.adapter';
import { EngineNotSupportedError } from '../../common/errors/engine-not-supported.error';
import { EngineThrottledError } from '../../common/errors/engine-throttled.error';
import { createLogger } from '../../common/services/logger.service';
import * as sessionWriteScope from '../../common/utils/session-write-scope';
import type { SendTextMessageDto } from './dto';

// The real function, held before any test spies on the module export.
const realCaptureSessionWrites = sessionWriteScope.captureSessionWrites;

/** Pacing is off by default in these tests; the governor's own spec covers its behaviour. */
const inertPacing = (): SendPacingService =>
  ({
    handOver: (_: string, send: () => unknown) => send(),
    assertSendAllowed: jest.fn().mockResolvedValue(undefined),
    recordSendFailure: jest.fn(),
    recordSendSuccess: jest.fn(),
  }) as unknown as SendPacingService;

const mockEngineResult = { id: 'wa-msg-1', timestamp: 1706868000 };

function createMockEngine() {
  return {
    sendTextMessage: jest.fn().mockResolvedValue(mockEngineResult),
    sendImageMessage: jest.fn().mockResolvedValue(mockEngineResult),
    sendVideoMessage: jest.fn().mockResolvedValue(mockEngineResult),
    sendAudioMessage: jest.fn().mockResolvedValue(mockEngineResult),
    sendDocumentMessage: jest.fn().mockResolvedValue(mockEngineResult),
    sendStickerMessage: jest.fn().mockResolvedValue(mockEngineResult),
    sendLocationMessage: jest.fn().mockResolvedValue(mockEngineResult),
    sendContactMessage: jest.fn().mockResolvedValue(mockEngineResult),
    sendPollMessage: jest.fn().mockResolvedValue(mockEngineResult),
    sendInteractiveMessage: jest.fn().mockResolvedValue(mockEngineResult),
    replyToMessage: jest.fn().mockResolvedValue(mockEngineResult),
    clickButton: jest.fn().mockResolvedValue({ ...mockEngineResult, body: 'Sim' }),
    forwardMessage: jest.fn().mockResolvedValue(mockEngineResult),
    sendChatState: jest.fn().mockResolvedValue(undefined),
  };
}

describe('MessageSendService', () => {
  let service: MessageSendService;
  let repository: jest.Mocked<Partial<Repository<Message>>>;
  let sessionService: jest.Mocked<Partial<SessionService>>;
  let engines: EngineRegistry;
  let hookManager: jest.Mocked<Partial<HookManager>>;
  let templateService: jest.Mocked<Partial<TemplateService>>;
  let mockEngine: ReturnType<typeof createMockEngine>;

  // Auto-typing is on by default; disable it for the unrelated send tests so they don't incur the
  // real setTimeout delay and don't add an extra sendChatState call. The auto-typing suite opts in.
  beforeEach(() => {
    process.env.SIMULATE_TYPING = 'false';
  });
  afterEach(() => {
    delete process.env.SIMULATE_TYPING;
    delete process.env.SIMULATE_TYPING_MAX_MS;
  });

  beforeEach(async () => {
    repository = {
      create: jest.fn().mockImplementation((data: Partial<Message>) => ({ id: 'msg-uuid-1', ...data }) as Message),
      save: jest.fn().mockImplementation(msg => Promise.resolve(msg)),
      findOne: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      delete: jest.fn().mockResolvedValue({ affected: 1 }),
    };

    mockEngine = createMockEngine();

    sessionService = {
      findOne: jest.fn().mockResolvedValue({ id: 'sess-1', phone: '628123456789' }),
    };

    engines = new EngineRegistry();
    engines.set('sess-1', mockEngine as unknown as IWhatsAppEngine);

    hookManager = {
      // Echo the input straight back so the message:sending gate is a pass-through by default; specific
      // tests override with continue:false (block) or a modified input.
      execute: jest
        .fn()
        .mockImplementation((_event: string, data: unknown) => Promise.resolve({ continue: true, data })),
    };

    templateService = {
      resolve: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MessageSendService,
        {
          provide: SendPacingService,
          useValue: {
            handOver: (_: string, send: () => unknown) => send(),
            assertSendAllowed: jest.fn().mockResolvedValue(undefined),
            recordSendFailure: jest.fn(),
            recordSendSuccess: jest.fn(),
          },
        },
        { provide: getRepositoryToken(Message, 'data'), useValue: repository },
        { provide: SessionService, useValue: sessionService },
        { provide: EngineRegistry, useValue: engines },
        { provide: HookManager, useValue: hookManager },
        { provide: TemplateService, useValue: templateService },
      ],
    }).compile();

    service = module.get<MessageSendService>(MessageSendService);
  });

  it.each(['engine', 'failure bookkeeping'])('prevents a same-key retry after a dispatched %s error', async stage => {
    const ds = new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [SendIdempotencyKey],
      synchronize: true,
    });
    await ds.initialize();
    try {
      const store = new SendIdempotencyService(ds.getRepository(SendIdempotencyKey));
      const interceptor = new SendIdempotencyInterceptor(store);
      const body = { chatId: '628123456789@c.us', text: 'Hello' };
      const context = {
        getType: () => 'http',
        getHandler: () => ({ name: 'sendText' }),
        switchToHttp: () => ({
          getRequest: () => ({ headers: { 'idempotency-key': 'order-1' }, params: { sessionId: 'sess-1' }, body }),
          getResponse: () => ({ setHeader: jest.fn() }),
        }),
      } as unknown as ExecutionContext;
      const run = async () =>
        lastValueFrom(await interceptor.intercept(context, { handle: () => from(service.sendText('sess-1', body)) }));
      const engineError = new EngineNotReadyError();
      mockEngine.sendTextMessage.mockRejectedValueOnce(engineError);
      const responseError = stage === 'engine' ? engineError : new BadRequestException('Failure hook rejected');
      if (stage !== 'engine') {
        (hookManager.execute as jest.Mock).mockImplementation((event: string, data: unknown) => {
          if (event === 'message:failed') return Promise.reject(responseError);
          return Promise.resolve({ continue: true, data });
        });
      }

      await expect(run()).rejects.toBe(responseError);
      await expect(run()).rejects.toMatchObject({
        response: { code: 'IDEMPOTENCY_OUTCOME_UNKNOWN' },
      });
      expect(mockEngine.sendTextMessage).toHaveBeenCalledTimes(1);
      expect((await ds.getRepository(SendIdempotencyKey).findOneByOrFail({ idempotencyKey: 'order-1' })).state).toBe(
        'failed',
      );
    } finally {
      await ds.destroy();
    }
  });

  // ── sendText ──────────────────────────────────────────────────────

  describe('auto-typing before send (SIMULATE_TYPING, on by default)', () => {
    it.each([
      ['caps positive jitter', 'x'.repeat(100), 0.999999, 5000],
      ['keeps negative jitter', 'x'.repeat(100), 0, 4250],
      ['keeps an uncapped short pause', 'hi', 0.5, 590],
    ] as const)('%s at the configured typing delay', async (_label, text, random, delay) => {
      jest.useFakeTimers();
      const randomValue = jest.spyOn(Math, 'random').mockReturnValue(random);
      delete process.env.SIMULATE_TYPING;
      process.env.SIMULATE_TYPING_MAX_MS = '5000';
      const sending = service.sendText('sess-1', { chatId: '628123456789@c.us', text });
      try {
        await jest.advanceTimersByTimeAsync(delay - 1);
        expect(mockEngine.sendTextMessage).not.toHaveBeenCalled();
        await jest.advanceTimersByTimeAsync(1);
        expect(mockEngine.sendTextMessage).toHaveBeenCalledTimes(1);
        await sending;
      } finally {
        await jest.runOnlyPendingTimersAsync();
        await sending;
        randomValue.mockRestore();
        jest.useRealTimers();
      }
    });

    // An engine refuses the typing for an id it refuses the send to, and that refusal must not wait out the pause.
    it('goes on to the send without the pause when the engine refuses the typing', async () => {
      jest.useFakeTimers();
      delete process.env.SIMULATE_TYPING;
      process.env.SIMULATE_TYPING_MAX_MS = '5000';
      mockEngine.sendChatState.mockRejectedValueOnce(new BadRequestException('not an id WhatsApp accepts'));
      const sending = service.sendText('sess-1', { chatId: '628123456789@c.us', text: 'x'.repeat(100) });
      try {
        await jest.advanceTimersByTimeAsync(1);
        expect(mockEngine.sendTextMessage).toHaveBeenCalledTimes(1);
        await sending;
      } finally {
        await jest.runOnlyPendingTimersAsync();
        await sending;
        jest.useRealTimers();
      }
    });

    it('sends a typing presence before the message by default', async () => {
      delete process.env.SIMULATE_TYPING; // default = on
      process.env.SIMULATE_TYPING_MAX_MS = '1'; // keep the humanising delay ~instant in tests

      await service.sendText('sess-1', { chatId: '628123456789@c.us', text: 'Hello' });

      expect(mockEngine.sendChatState).toHaveBeenCalledTimes(1);
      expect(mockEngine.sendChatState).toHaveBeenCalledWith('628123456789@c.us', 'typing');
      expect(mockEngine.sendTextMessage).toHaveBeenCalledWith('628123456789@c.us', 'Hello');
    });

    it('does not send typing presence when SIMULATE_TYPING=false', async () => {
      process.env.SIMULATE_TYPING = 'false';
      await service.sendText('sess-1', { chatId: '628123456789@c.us', text: 'Hello' });
      expect(mockEngine.sendChatState).not.toHaveBeenCalled();
    });
  });

  describe('sendText', () => {
    it('should send text message and return messageId + timestamp', async () => {
      const result = await service.sendText('sess-1', {
        chatId: '628123456789@c.us',
        text: 'Hello',
      });

      expect(result.messageId).toBe('wa-msg-1');
      expect(result.timestamp).toBe(1706868000);
      expect(mockEngine.sendTextMessage).toHaveBeenCalledWith('628123456789@c.us', 'Hello');
    });

    it('threads mentions through to the engine (#530)', async () => {
      const input = { chatId: '120@g.us', text: 'hi @62811', mentions: ['62811@c.us'] };
      (hookManager.execute as jest.Mock).mockResolvedValueOnce({
        continue: true,
        data: { sessionId: 'sess-1', input, type: 'text' },
      });
      await service.sendText('sess-1', input);
      expect(mockEngine.sendTextMessage).toHaveBeenCalledWith('120@g.us', 'hi @62811', ['62811@c.us']);
    });

    // The parameter is only guaranteed in its suppressing direction, so what matters is that `false`
    // reaches the engine and that everything else leaves the existing call shape alone.
    it('threads a link-preview suppression through to the engine', async () => {
      const input = { chatId: '628123456789@c.us', text: 'see https://example.com', linkPreview: false };
      (hookManager.execute as jest.Mock).mockResolvedValueOnce({
        continue: true,
        data: { sessionId: 'sess-1', input, type: 'text' },
      });

      await service.sendText('sess-1', input);

      expect(mockEngine.sendTextMessage).toHaveBeenCalledWith(
        '628123456789@c.us',
        'see https://example.com',
        undefined,
        { linkPreview: false },
      );
    });

    it('takes the linkPreview a message:sending handler set on a send that had none', async () => {
      (hookManager.execute as jest.Mock).mockResolvedValueOnce({
        continue: true,
        data: {
          sessionId: 'sess-1',
          type: 'text',
          input: { chatId: '628123456789@c.us', text: 'see https://example.com', linkPreview: false },
        },
      });

      await service.sendText('sess-1', { chatId: '628123456789@c.us', text: 'see https://example.com' });

      expect(mockEngine.sendTextMessage).toHaveBeenCalledWith(
        '628123456789@c.us',
        'see https://example.com',
        undefined,
        { linkPreview: false },
      );
    });

    // A send that asks for nothing must keep the exact call it made before this option existed —
    // a trailing undefined would be harmless to the engines but would rewrite every existing send.
    it('leaves the plain send shape untouched when no preview choice is made', async () => {
      await service.sendText('sess-1', { chatId: '628123456789@c.us', text: 'hi' });

      expect(mockEngine.sendTextMessage).toHaveBeenCalledWith('628123456789@c.us', 'hi');
    });

    it("sends with the session's link-preview default when the request sets none", async () => {
      (sessionService.findOne as jest.Mock).mockImplementationOnce((id: string) =>
        Promise.resolve({
          id,
          phone: '628123456789',
          config: id === 'sess-1' ? { linkPreview: false } : {},
        }),
      );

      await service.sendText('sess-1', { chatId: '628123456789@c.us', text: 'see https://example.com' });

      expect(sessionService.findOne).toHaveBeenCalledTimes(1);
      expect(sessionService.findOne).toHaveBeenCalledWith('sess-1');
      expect(mockEngine.sendTextMessage).toHaveBeenCalledWith(
        '628123456789@c.us',
        'see https://example.com',
        undefined,
        { linkPreview: false },
      );
    });

    it("lets the request's linkPreview win over the session default", async () => {
      const input = { chatId: '628123456789@c.us', text: 'see https://example.com', linkPreview: true };
      (hookManager.execute as jest.Mock).mockResolvedValueOnce({
        continue: true,
        data: { sessionId: 'sess-1', input, type: 'text' },
      });
      (sessionService.findOne as jest.Mock).mockResolvedValueOnce({
        id: 'sess-1',
        phone: '628123456789',
        config: { linkPreview: false },
      });

      await service.sendText('sess-1', input);

      expect(sessionService.findOne).toHaveBeenCalledTimes(1);
      expect(mockEngine.sendTextMessage).toHaveBeenCalledWith(
        '628123456789@c.us',
        'see https://example.com',
        undefined,
        { linkPreview: true },
      );
    });

    it('lets an explicit false in the request override a session default of true', async () => {
      const input = { chatId: '628123456789@c.us', text: 'see https://example.com', linkPreview: false };
      (hookManager.execute as jest.Mock).mockResolvedValueOnce({
        continue: true,
        data: { sessionId: 'sess-1', input, type: 'text' },
      });
      (sessionService.findOne as jest.Mock).mockResolvedValueOnce({
        id: 'sess-1',
        phone: '628123456789',
        config: { linkPreview: true },
      });

      await service.sendText('sess-1', input);

      expect(mockEngine.sendTextMessage).toHaveBeenCalledWith(
        '628123456789@c.us',
        'see https://example.com',
        undefined,
        { linkPreview: false },
      );
    });

    it('keeps the three-argument call shape for mentions when no preview option or session default is set', async () => {
      const input = { chatId: '120363000111@g.us', text: 'hi @62811', mentions: ['62811@c.us'] };
      (hookManager.execute as jest.Mock).mockResolvedValueOnce({
        continue: true,
        data: { sessionId: 'sess-1', input, type: 'text' },
      });

      await service.sendText('sess-1', input);

      expect(mockEngine.sendTextMessage).toHaveBeenCalledWith('120363000111@g.us', 'hi @62811', ['62811@c.us']);
    });

    it('treats a non-boolean stored config.linkPreview as unset', async () => {
      (sessionService.findOne as jest.Mock).mockResolvedValueOnce({
        id: 'sess-1',
        phone: '628123456789',
        config: { linkPreview: 'yes' },
      });

      await service.sendText('sess-1', { chatId: '628123456789@c.us', text: 'see https://example.com' });

      expect(mockEngine.sendTextMessage).toHaveBeenCalledWith('628123456789@c.us', 'see https://example.com');
    });

    // A plugin's send and a `message:sending` rewrite reach here without the DTO's rules, so the
    // value may be anything. Only a boolean is a choice; anything else must not displace the default.
    it.each(['false', 'no', 0, 1, {}])(
      'keeps the session default when linkPreview arrives as %p rather than a boolean',
      async value => {
        const input = { chatId: '628123456789@c.us', text: 'see https://example.com', linkPreview: value as never };
        (hookManager.execute as jest.Mock).mockResolvedValueOnce({
          continue: true,
          data: { sessionId: 'sess-1', input, type: 'text' },
        });
        (sessionService.findOne as jest.Mock).mockResolvedValueOnce({
          id: 'sess-1',
          phone: '628123456789',
          config: { linkPreview: false },
        });

        await service.sendText('sess-1', input);

        expect(mockEngine.sendTextMessage).toHaveBeenCalledWith(
          '628123456789@c.us',
          'see https://example.com',
          undefined,
          { linkPreview: false },
        );
      },
    );

    it('sends a linkPreview that is not a boolean as a plain send when the session sets no default', async () => {
      const input = { chatId: '628123456789@c.us', text: 'see https://example.com', linkPreview: 'true' as never };
      (hookManager.execute as jest.Mock).mockResolvedValueOnce({
        continue: true,
        data: { sessionId: 'sess-1', input, type: 'text' },
      });

      await service.sendText('sess-1', input);

      expect(mockEngine.sendTextMessage).toHaveBeenCalledWith('628123456789@c.us', 'see https://example.com');
    });

    it('does not apply the session default to a send that supplies its own preview', async () => {
      const input = {
        chatId: '628123456789@c.us',
        text: 'see https://example.com',
        customLinkPreview: { url: 'https://example.com', title: 'Example' },
      };
      (hookManager.execute as jest.Mock).mockResolvedValueOnce({
        continue: true,
        data: { sessionId: 'sess-1', input, type: 'text' },
      });
      (sessionService.findOne as jest.Mock).mockResolvedValueOnce({
        id: 'sess-1',
        phone: '628123456789',
        config: { linkPreview: false },
      });

      await service.sendText('sess-1', input);

      expect(sessionService.findOne).toHaveBeenCalledTimes(1);
      expect(mockEngine.sendTextMessage).toHaveBeenCalledWith(
        '628123456789@c.us',
        'see https://example.com',
        undefined,
        { customPreview: { url: 'https://example.com', title: 'Example' } },
      );
    });

    it('threads a caller-supplied preview through to the engine', async () => {
      const input = {
        chatId: '628123456789@c.us',
        text: 'see https://example.com',
        customLinkPreview: { url: 'https://example.com', title: 'Example', description: 'A site' },
      };
      (hookManager.execute as jest.Mock).mockResolvedValueOnce({
        continue: true,
        data: { sessionId: 'sess-1', input, type: 'text' },
      });

      await service.sendText('sess-1', input);

      expect(mockEngine.sendTextMessage).toHaveBeenCalledWith(
        '628123456789@c.us',
        'see https://example.com',
        undefined,
        { customPreview: { url: 'https://example.com', title: 'Example', description: 'A site' } },
      );
    });

    // The engine decodes plain base64 only, and a URL next to a base64 is not fetched, as on the media routes.
    it('hands the engine a preview image as plain base64, dropping a URL beside it', async () => {
      const input = {
        chatId: '628123456789@c.us',
        text: 'see https://example.com',
        customLinkPreview: {
          url: 'https://example.com',
          title: 'Example',
          thumbnailUrl: 'https://cdn.example/a.png',
          thumbnailBase64: 'data:image/png;base64,AAAA',
        },
      };
      (hookManager.execute as jest.Mock).mockResolvedValueOnce({
        continue: true,
        data: { sessionId: 'sess-1', input, type: 'text' },
      });

      await service.sendText('sess-1', input);

      expect(mockEngine.sendTextMessage).toHaveBeenCalledWith(
        '628123456789@c.us',
        'see https://example.com',
        undefined,
        {
          customPreview: { url: 'https://example.com', title: 'Example', thumbnailBase64: 'AAAA' },
        },
      );
    });

    // The DTO's @IsOptional lets an explicit null through, so the service reads it as absent too.
    it('sends a preview whose image fields are null as one without an image', async () => {
      const input = {
        chatId: '628123456789@c.us',
        text: 'see https://example.com',
        customLinkPreview: { url: 'https://example.com', title: 'Example', thumbnailUrl: null, thumbnailBase64: null },
      } as unknown as SendTextMessageDto;
      (hookManager.execute as jest.Mock).mockResolvedValueOnce({
        continue: true,
        data: { sessionId: 'sess-1', input, type: 'text' },
      });

      await service.sendText('sess-1', input);

      expect(mockEngine.sendTextMessage).toHaveBeenCalledWith(
        '628123456789@c.us',
        'see https://example.com',
        undefined,
        { customPreview: { url: 'https://example.com', title: 'Example' } },
      );
    });

    it('refuses a preview image over the thumbnail cap with a 413, before reaching the engine', async () => {
      const input = {
        chatId: '628123456789@c.us',
        text: 'hi',
        customLinkPreview: {
          url: 'https://example.com',
          title: 'Example',
          thumbnailBase64: Buffer.alloc(5 * 1024 * 1024 + 1).toString('base64'),
        },
      };
      (hookManager.execute as jest.Mock).mockResolvedValueOnce({
        continue: true,
        data: { sessionId: 'sess-1', input, type: 'text' },
      });

      await expect(service.sendText('sess-1', input)).rejects.toBeInstanceOf(PayloadTooLargeException);
      expect(mockEngine.sendTextMessage).not.toHaveBeenCalled();
    });

    // The MCP tool calls this without the ValidationPipe, so the service holds the URL rule too.
    it('refuses a preview image URL that is not http(s), before reaching the engine', async () => {
      const input = {
        chatId: '628123456789@c.us',
        text: 'hi',
        customLinkPreview: { url: 'https://example.com', title: 'Example', thumbnailUrl: 'file:///etc/passwd' },
      };
      (hookManager.execute as jest.Mock).mockResolvedValueOnce({
        continue: true,
        data: { sessionId: 'sess-1', input, type: 'text' },
      });

      await expect(service.sendText('sess-1', input)).rejects.toBeInstanceOf(BadRequestException);
      expect(mockEngine.sendTextMessage).not.toHaveBeenCalled();
    });

    // Suppressing the preview and supplying one are opposite requests; guessing which was meant
    // would send a message the caller did not ask for either way.
    it('refuses a suppression combined with a supplied preview, before reaching the engine', async () => {
      await expect(
        service.sendText('sess-1', {
          chatId: '628123456789@c.us',
          text: 'hi',
          linkPreview: false,
          customLinkPreview: { url: 'https://example.com', title: 'Example' },
        }),
      ).rejects.toBeInstanceOf(BadRequestException);

      // Refused on the request alone: no plugin is asked to moderate a send that cannot be made.
      expect(hookManager.execute).not.toHaveBeenCalled();
      expect(mockEngine.sendTextMessage).not.toHaveBeenCalled();
    });

    // The request is checked before the gate; the gate can still hand back the same contradiction.
    it('refuses a send that a message:sending handler rewrote to suppress the preview and attach one', async () => {
      (hookManager.execute as jest.Mock).mockResolvedValueOnce({
        continue: true,
        data: {
          sessionId: 'sess-1',
          type: 'text',
          input: {
            chatId: '628123456789@c.us',
            text: 'see https://example.com',
            linkPreview: false,
            customLinkPreview: { url: 'https://example.com', title: 'Example' },
          },
        },
      });

      await expect(
        service.sendText('sess-1', { chatId: '628123456789@c.us', text: 'see https://example.com' }),
      ).rejects.toThrow('linkPreview: false cannot be combined with customLinkPreview');

      expect(repository.save).not.toHaveBeenCalled();
      expect(mockEngine.sendTextMessage).not.toHaveBeenCalled();
    });

    it('should save outgoing message as pending before sending, then update to sent', async () => {
      await service.sendText('sess-1', {
        chatId: '628123456789@c.us',
        text: 'Hello',
      });

      // First save: pending message before engine send
      expect(repository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 'sess-1',
          direction: MessageDirection.OUTGOING,
          type: 'text',
          body: 'Hello',
          status: MessageStatus.PENDING,
        }),
      );
      expect(repository.save).toHaveBeenCalledTimes(1);
      expect(repository.update).toHaveBeenCalledWith(
        { id: 'msg-uuid-1', sessionId: 'sess-1', status: MessageStatus.PENDING },
        expect.objectContaining({ status: MessageStatus.SENT }),
      );
    });

    // The pending reaper fails and strips a row whose send is still in the engine. That row is no longer
    // PENDING, so the first write matches nothing and the second puts the stored metadata back.
    it('writes the metadata again, unguarded, when the row is no longer PENDING', async () => {
      (repository.update as jest.Mock).mockResolvedValueOnce({ affected: 0 });

      await service.sendImage('sess-1', { chatId: '628123456789@c.us', base64: 'QUJD', mimetype: 'image/png' });

      const update = repository.update as jest.Mock<unknown, [Record<string, unknown>, Record<string, unknown>]>;
      expect(update).toHaveBeenCalledTimes(2);
      const [[guardedWhere, guarded], [restoreWhere, restore]] = update.mock.calls;
      expect(guardedWhere).toEqual({ id: 'msg-uuid-1', sessionId: 'sess-1', status: MessageStatus.PENDING });
      expect(guarded).not.toHaveProperty('metadata');
      expect(restoreWhere).toEqual({ id: 'msg-uuid-1', sessionId: 'sess-1' });
      expect(restore).toMatchObject({
        status: MessageStatus.SENT,
        waMessageId: 'wa-msg-1',
        metadata: { media: { mimetype: 'image/png', data: 'QUJD' } },
      });
    });

    it('returns success (not FAILED) when persisting the SENT state fails after a successful send', async () => {
      (repository.update as jest.Mock).mockRejectedValueOnce(new Error('transient db fault'));

      const result = await service.sendText('sess-1', { chatId: '628123456789@c.us', text: 'Hello' });

      // The send succeeded, so it is reported as success — not rethrown, not marked FAILED.
      expect(result.messageId).toBe('wa-msg-1');
      expect(result.timestamp).toBe(1706868000);
      expect(hookManager.execute).not.toHaveBeenCalledWith('message:failed', expect.anything(), expect.anything());
    });

    it('executes the message:sending hook (message:sent now fires once from the engine message_create path)', async () => {
      await service.sendText('sess-1', {
        chatId: '628123456789@c.us',
        text: 'Hello',
      });

      expect(hookManager.execute).toHaveBeenCalledWith(
        'message:sending',
        expect.objectContaining({ type: 'text' }),
        expect.any(Object),
      );
      // message:sent is no longer fired here — it is emitted solely by the onMessageCreate wiring in
      // SessionEngineLifecycle (via MessageProjector)
      // with a consistent IncomingMessage payload for ALL sends (avoids the prior double dispatch).
      expect(hookManager.execute).not.toHaveBeenCalledWith('message:sent', expect.anything(), expect.anything());
    });

    it('emits message:persisted on BOTH the pending save and the finalized sent save (#906)', async () => {
      await service.sendText('sess-1', { chatId: '628123456789@c.us', text: 'hello' });

      const calls = (hookManager.execute as jest.Mock).mock.calls.filter(
        ([ev]: unknown[]) => ev === 'message:persisted',
      ) as unknown[][];
      expect(calls).toHaveLength(2);
      expect(calls[0][1]).toMatchObject({
        sessionId: 'sess-1',
        message: { chatId: '628123456789@c.us', status: MessageStatus.PENDING },
      });
      expect(calls[1][1]).toMatchObject({
        sessionId: 'sess-1',
        message: { status: MessageStatus.SENT, waMessageId: 'wa-msg-1' },
      });
      expect(calls[0][2]).toMatchObject({ sessionId: 'sess-1', source: 'MessageService' });
    });

    it('re-emits message:persisted with FAILED when the send itself fails (#906)', async () => {
      mockEngine.sendTextMessage.mockRejectedValueOnce(new Error('engine down'));

      await expect(service.sendText('sess-1', { chatId: '628123456789@c.us', text: 'hi' })).rejects.toThrow();

      const calls = (hookManager.execute as jest.Mock).mock.calls.filter(
        ([ev]: unknown[]) => ev === 'message:persisted',
      ) as unknown[][];
      expect(calls).toHaveLength(2);
      expect(calls[0][1]).toMatchObject({ message: { status: MessageStatus.PENDING } });
      expect(calls[1][1]).toMatchObject({ message: { status: MessageStatus.FAILED } });
    });

    // The row went with its session between the PENDING insert and this write: a provider must not be
    // handed a terminal state for a row that no longer exists, or it would index a ghost document.
    it.each([
      [
        'FAILED',
        async () => {
          mockEngine.sendTextMessage.mockRejectedValueOnce(new Error('engine down'));
          await expect(service.sendText('sess-1', { chatId: '628123456789@c.us', text: 'hi' })).rejects.toThrow();
        },
      ],
      [
        'SENT',
        async () => {
          await expect(service.sendText('sess-1', { chatId: '628123456789@c.us', text: 'hi' })).resolves.toMatchObject({
            messageId: 'wa-msg-1',
          });
        },
      ],
    ])('does not re-emit message:persisted with %s when the update matched no row', async (_state, run) => {
      // Every write matches nothing, the SENT one twice over (guarded on PENDING, then not).
      (repository.update as jest.Mock).mockResolvedValue({ affected: 0 });

      await run();

      const calls = (hookManager.execute as jest.Mock).mock.calls.filter(
        ([ev]: unknown[]) => ev === 'message:persisted',
      ) as unknown[][];
      expect(calls).toHaveLength(1);
      expect(calls[0][1]).toMatchObject({ message: { status: MessageStatus.PENDING } });
    });

    it('logs an engine-side send failure with the session, chat and type', async () => {
      const warn = jest.spyOn(
        (service as unknown as { logger: { warn: (...args: unknown[]) => void } }).logger,
        'warn',
      );
      const pageError = new Error('t');
      pageError.name = 't';
      mockEngine.sendTextMessage.mockRejectedValueOnce(pageError);

      await expect(service.sendText('sess-1', { chatId: '628123456789@c.us', text: 'hi' })).rejects.toThrow();

      expect(warn).toHaveBeenCalledWith(
        'Send failed in the engine (text)',
        expect.objectContaining({ sessionId: 'sess-1', chatId: '628123456789@c.us', error: 't: t' }),
      );
    });

    it('logs the full in-page summary of a page failure while the caller and hooks get its reason and build', async () => {
      const warn = jest.spyOn(
        (service as unknown as { logger: { warn: (...args: unknown[]) => void } }).logger,
        'warn',
      );
      const raw = new Error('page threw {"build":"2.3000.1","name":"TypeError","message":"x","stack":"at y"}');
      const pageError = new EnginePageError({ name: 'TypeError', message: 'x', build: '2.3000.1' }, raw);
      mockEngine.sendTextMessage.mockRejectedValueOnce(pageError);

      await expect(service.sendText('sess-1', { chatId: '628123456789@c.us', text: 'hi' })).rejects.toBe(pageError);

      expect(warn).toHaveBeenCalledWith(
        'Send failed in the engine (text)',
        expect.objectContaining({ cause: raw.message }),
      );
      expect(hookManager.execute).toHaveBeenCalledWith(
        'message:failed',
        expect.objectContaining({ error: 'WhatsApp Web rejected the operation: TypeError: x (build 2.3000.1)' }),
        expect.anything(),
      );
    });

    it('does not log a client-fault send failure', async () => {
      const warn = jest.spyOn(
        (service as unknown as { logger: { warn: (...args: unknown[]) => void } }).logger,
        'warn',
      );
      mockEngine.sendTextMessage.mockRejectedValueOnce(new BadRequestException('bad chat id'));

      await expect(service.sendText('sess-1', { chatId: '628123456789@c.us', text: 'hi' })).rejects.toThrow();

      expect(warn).not.toHaveBeenCalledWith('Send failed in the engine (text)', expect.anything());
    });

    it('reconciles provider indexes when the send echo won the race: upsert the surviving row + drop the ghost (#906)', async () => {
      const echoRow = {
        id: 'echo-uuid-9',
        sessionId: 'sess-1',
        waMessageId: 'wa-msg-1',
        status: MessageStatus.SENT,
      } as Message;
      (repository.update as jest.Mock).mockRejectedValueOnce(
        Object.assign(new Error('UNIQUE constraint failed'), { code: 'SQLITE_CONSTRAINT_UNIQUE' }),
      );
      (repository.findOne as jest.Mock).mockResolvedValueOnce(echoRow).mockResolvedValueOnce(echoRow);

      await service.sendText('sess-1', { chatId: '628123456789@c.us', text: 'hi' });

      // The send's row is kept as the echo row's twin first, then the timestamp goes onto the echo row and the twin is
      // dropped. `status` is NOT written there: the echo row is already SENT and an ack may have advanced it further.
      const update = repository.update as jest.Mock<unknown, [Record<string, unknown>, object]>;
      expect(update.mock.calls[1]).toEqual([
        { id: 'msg-uuid-1', status: MessageStatus.PENDING },
        expect.objectContaining({ status: MessageStatus.SENT, echoOf: 'wa-msg-1' }),
      ]);
      expect(update.mock.calls[3]).toEqual([
        { sessionId: 'sess-1', waMessageId: 'wa-msg-1' },
        { timestamp: 1706868000 },
      ]);
      expect(repository.delete).toHaveBeenCalledWith({ id: 'msg-uuid-1', echoOf: 'wa-msg-1' });
      const persisted = (hookManager.execute as jest.Mock).mock.calls.filter(
        ([ev]: unknown[]) => ev === 'message:persisted',
      ) as unknown[][];
      // PENDING + the surviving echo row (the failed SENT save itself emits nothing).
      expect(persisted).toHaveLength(2);
      expect(persisted[1][1]).toMatchObject({ message: { id: 'echo-uuid-9' } });
      const deleted = (hookManager.execute as jest.Mock).mock.calls.filter(
        ([ev]: unknown[]) => ev === 'message:deleted',
      ) as unknown[][];
      expect(deleted).toHaveLength(1);
      expect(deleted[0][1]).toMatchObject({ sessionId: 'sess-1', message: { id: 'msg-uuid-1' } });
      expect(deleted[0][2]).toMatchObject({ sessionId: 'sess-1', source: 'MessageService' });
    });

    it('should throw BadRequestException when plugin blocks sending', async () => {
      (hookManager.execute as jest.Mock).mockResolvedValueOnce({ continue: false, data: {} });

      await expect(service.sendText('sess-1', { chatId: 'test@c.us', text: 'blocked' })).rejects.toThrow(
        'Message sending blocked by plugin',
      );
    });

    it('should throw BadRequestException if session is not active', async () => {
      engines.delete('sess-1');

      await expect(service.sendText('inactive', { chatId: 'test@c.us', text: 'hello' })).rejects.toThrow(
        BadRequestException,
      );
    });
  });

  // ── sendTemplate ──────────────────────────────────────────────────

  describe('sendTemplate', () => {
    function mockTemplate(overrides: Partial<Template> = {}): Template {
      return {
        id: 'tpl-1',
        sessionId: 'sess-1',
        name: 'order-confirmation',
        type: 'text',
        mediaUrl: null,
        body: 'Hi {{customer}}, your order {{orderId}} shipped.',
        header: null,
        footer: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        session: undefined as unknown as Template['session'],
        ...overrides,
      };
    }

    beforeEach(() => {
      // Echo the supplied input back through the hook so the rendered text
      // reaches the engine via the delegated sendText path.
      (hookManager.execute as jest.Mock).mockImplementation((event: string, data: unknown) =>
        Promise.resolve({ continue: true, data }),
      );
    });

    it('renders the image URL and caption and sends one image instead of text', async () => {
      (templateService.resolve as jest.Mock).mockResolvedValue(
        mockTemplate({ type: 'image', mediaUrl: 'https://example.com/{{id}}.jpg', body: 'Order {{id}}' }),
      );
      await service.sendTemplate('sess-1', { chatId: '628@c.us', templateId: 'tpl-1', vars: { id: '42' } });
      expect(mockEngine.sendImageMessage).toHaveBeenCalledTimes(1);
      expect(mockEngine.sendImageMessage).toHaveBeenCalledWith(
        '628@c.us',
        expect.objectContaining({ data: 'https://example.com/42.jpg', caption: 'Order 42' }),
      );
      expect(mockEngine.sendTextMessage).not.toHaveBeenCalled();
    });

    it('should resolve the template, render variables, and delegate to sendText', async () => {
      (templateService.resolve as jest.Mock).mockResolvedValue(mockTemplate());

      const result = await service.sendTemplate('sess-1', {
        chatId: '628123456789@c.us',
        templateName: 'order-confirmation',
        vars: { customer: 'Alice', orderId: '1234' },
      });

      expect(templateService.resolve).toHaveBeenCalledWith('sess-1', {
        templateId: undefined,
        templateName: 'order-confirmation',
      });
      expect(mockEngine.sendTextMessage).toHaveBeenCalledWith(
        '628123456789@c.us',
        'Hi Alice, your order 1234 shipped.',
      );
      expect(result.messageId).toBe('wa-msg-1');
    });

    it('should flatten header and footer around the body with blank lines', async () => {
      (templateService.resolve as jest.Mock).mockResolvedValue(
        mockTemplate({ header: 'OpenWA Store', body: 'Hello {{customer}}', footer: 'Reply STOP to opt out' }),
      );

      await service.sendTemplate('sess-1', {
        chatId: 'test@c.us',
        templateId: 'tpl-1',
        vars: { customer: 'Bob' },
      });

      expect(mockEngine.sendTextMessage).toHaveBeenCalledWith(
        'test@c.us',
        'OpenWA Store\n\nHello Bob\n\nReply STOP to opt out',
      );
    });

    it('omits an empty header without adding a leading blank-line separator', async () => {
      (templateService.resolve as jest.Mock).mockResolvedValue(
        mockTemplate({ header: '', body: 'Hello {{customer}}', footer: null }),
      );

      await service.sendTemplate('sess-1', {
        chatId: 'test@c.us',
        templateId: 'tpl-1',
        vars: { customer: 'Bob' },
      });

      expect(mockEngine.sendTextMessage).toHaveBeenCalledWith('test@c.us', 'Hello Bob');
    });

    it('should leave unmatched placeholders literal', async () => {
      (templateService.resolve as jest.Mock).mockResolvedValue(mockTemplate({ body: 'Hi {{customer}} {{unknown}}' }));

      await service.sendTemplate('sess-1', {
        chatId: 'test@c.us',
        templateId: 'tpl-1',
        vars: { customer: 'Alice' },
      });

      expect(mockEngine.sendTextMessage).toHaveBeenCalledWith('test@c.us', 'Hi Alice {{unknown}}');
    });

    it('carries mentions and linkPreview from the template body through to the send', async () => {
      // The rendered body is dispatched through sendText, so the two optionals it already honours
      // reach the engine unchanged rather than being dropped at the template DTO.
      (templateService.resolve as jest.Mock).mockResolvedValue(mockTemplate({ body: 'Hi @62811' }));

      await service.sendTemplate('sess-1', {
        chatId: 'group@g.us',
        templateId: 'tpl-1',
        mentions: ['62811@c.us'],
        linkPreview: false,
      });

      expect(mockEngine.sendTextMessage).toHaveBeenCalledWith('group@g.us', 'Hi @62811', ['62811@c.us'], {
        linkPreview: false,
      });
    });

    it('leaves a plain template send on its two-argument call shape', async () => {
      // Control for the case above: without either optional the call must not gain arguments, or
      // every existing template send changes shape.
      (templateService.resolve as jest.Mock).mockResolvedValue(mockTemplate({ body: 'Hi there' }));

      await service.sendTemplate('sess-1', { chatId: 'test@c.us', templateId: 'tpl-1' });

      expect(mockEngine.sendTextMessage).toHaveBeenCalledWith('test@c.us', 'Hi there');
    });

    it('inherits the session linkPreview default in sendTemplate and lets the request win', async () => {
      (templateService.resolve as jest.Mock).mockResolvedValue(mockTemplate({ body: 'See https://example.com' }));
      (sessionService.findOne as jest.Mock).mockResolvedValueOnce({
        id: 'sess-1',
        phone: '628123456789',
        config: { linkPreview: false },
      });

      await service.sendTemplate('sess-1', { chatId: 'test@c.us', templateId: 'tpl-1' });

      expect(mockEngine.sendTextMessage).toHaveBeenNthCalledWith(1, 'test@c.us', 'See https://example.com', undefined, {
        linkPreview: false,
      });

      (sessionService.findOne as jest.Mock).mockResolvedValueOnce({
        id: 'sess-1',
        phone: '628123456789',
        config: { linkPreview: false },
      });

      await service.sendTemplate('sess-1', { chatId: 'test@c.us', templateId: 'tpl-1', linkPreview: true });

      expect(mockEngine.sendTextMessage).toHaveBeenNthCalledWith(2, 'test@c.us', 'See https://example.com', undefined, {
        linkPreview: true,
      });
    });

    it('should propagate NotFoundException when the template cannot be resolved', async () => {
      (templateService.resolve as jest.Mock).mockRejectedValue(new NotFoundException('Template not found'));

      await expect(service.sendTemplate('sess-1', { chatId: 'test@c.us', templateName: 'missing' })).rejects.toThrow(
        NotFoundException,
      );
      expect(mockEngine.sendTextMessage).not.toHaveBeenCalled();
    });

    it('rejects an over-cap render with a 400 naming the limit (never truncated silently)', async () => {
      (templateService.resolve as jest.Mock).mockResolvedValue(mockTemplate({ body: 'Hi {{customer}}' }));

      const error = await service
        .sendTemplate('sess-1', {
          chatId: 'test@c.us',
          templateId: 'tpl-1',
          vars: { customer: 'x'.repeat(70_000) },
        })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(BadRequestException);
      expect((error as Error).message).toContain('over the 65536-character limit');
      expect(mockEngine.sendTextMessage).not.toHaveBeenCalled();
    });

    it('answers a 400 from the measured length, without building a render too large for a string', async () => {
      // 341 + 1365 + 341 placeholders fit in a header, body and footer at their size limits. One 1 MB value makes
      // the body alone 1.4 billion characters, more than a string can hold: building any part of it would throw
      // a RangeError (a 500) instead of answering 400.
      (templateService.resolve as jest.Mock).mockResolvedValue(
        mockTemplate({ header: '{a}'.repeat(341), body: '{a}'.repeat(1365), footer: '{a}'.repeat(341) }),
      );

      const error = await service
        .sendTemplate('sess-1', { chatId: 'test@c.us', templateId: 'tpl-1', vars: { a: 'x'.repeat(1_000_000) } })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(BadRequestException);
      expect((error as Error).message).toContain(`Rendered template is ${2047 * 1_000_000 + 4} characters`);
      expect(mockEngine.sendTextMessage).not.toHaveBeenCalled();
    });

    it('answers a 400, not a 500, for a variable that has no text form', async () => {
      (templateService.resolve as jest.Mock).mockResolvedValue(mockTemplate({ body: 'Hi {{customer}}' }));

      await expect(
        service.sendTemplate('sess-1', {
          chatId: 'test@c.us',
          templateId: 'tpl-1',
          vars: { customer: { toString: 1 } as unknown as string },
        }),
      ).rejects.toThrow(new BadRequestException("Variable 'customer' cannot be rendered as text"));
      expect(mockEngine.sendTextMessage).not.toHaveBeenCalled();
    });

    it('answers a 400 and stores nothing for a template that renders to no text, as send-text does', async () => {
      (templateService.resolve as jest.Mock).mockResolvedValue(mockTemplate({ body: '{{customer}}' }));

      await expect(
        service.sendTemplate('sess-1', { chatId: 'test@c.us', templateId: 'tpl-1', vars: { customer: '' } }),
      ).rejects.toThrow(new BadRequestException('Rendered template is empty'));
      expect(repository.save).not.toHaveBeenCalled();
      expect(mockEngine.sendTextMessage).not.toHaveBeenCalled();
    });

    it('answers a 400 for a template whose header, body and footer all render empty', async () => {
      (templateService.resolve as jest.Mock).mockResolvedValue(
        mockTemplate({ header: '{{a}}', body: '{{b}}', footer: '{{c}}' }),
      );

      await expect(
        service.sendTemplate('sess-1', {
          chatId: 'test@c.us',
          templateId: 'tpl-1',
          vars: { a: '', b: '', c: '' },
        }),
      ).rejects.toThrow(new BadRequestException('Rendered template is empty'));
      expect(repository.save).not.toHaveBeenCalled();
      expect(mockEngine.sendTextMessage).not.toHaveBeenCalled();
    });

    it('still renders a number sent for a variable', async () => {
      (templateService.resolve as jest.Mock).mockResolvedValue(mockTemplate({ body: 'Order {{orderId}}' }));

      await service.sendTemplate('sess-1', {
        chatId: 'test@c.us',
        templateId: 'tpl-1',
        vars: { orderId: 1234 as unknown as string },
      });

      expect(mockEngine.sendTextMessage).toHaveBeenCalledWith('test@c.us', 'Order 1234');
    });

    it('renders at-or-under the cap unchanged', async () => {
      (templateService.resolve as jest.Mock).mockResolvedValue(mockTemplate({ body: 'Hi {{customer}}' }));
      // 'Hi ' + name lands exactly on the 64 KiB default cap — at the cap is NOT over it.
      const name = 'y'.repeat(64 * 1024 - 3);

      await service.sendTemplate('sess-1', { chatId: 'test@c.us', templateId: 'tpl-1', vars: { customer: name } });

      expect(mockEngine.sendTextMessage).toHaveBeenCalledWith('test@c.us', `Hi ${name}`);
    });

    it('honors a configured template.renderMaxChars override', async () => {
      const configService = {
        get: (key: string, fallback: unknown) => (key === 'template.renderMaxChars' ? 10 : fallback),
      } as unknown as ConstructorParameters<typeof MessageSendService>[6];
      const capped = new MessageSendService(
        repository as Repository<Message>,
        sessionService as unknown as SessionService,
        engines,
        hookManager as HookManager,
        templateService as unknown as TemplateService,
        inertPacing(),
        configService,
      );
      (templateService.resolve as jest.Mock).mockResolvedValue(mockTemplate({ body: 'Hello {{customer}}' }));

      await expect(
        capped.sendTemplate('sess-1', { chatId: 'test@c.us', templateId: 'tpl-1', vars: { customer: 'Alice' } }),
      ).rejects.toThrow(/over the 10-character limit/);
      expect(mockEngine.sendTextMessage).not.toHaveBeenCalled();
    });
  });

  // ── send-hook chokepoint ──────────────────────────────────────────

  describe('send-hook chokepoint (message:sending gate + message:failed across all senders)', () => {
    it('runs the message:sending gate for a media send (sendImage) tagged with the media type', async () => {
      await service.sendImage('sess-1', { chatId: '628@c.us', url: 'https://e.com/i.jpg', caption: 'hi' });
      expect(hookManager.execute).toHaveBeenCalledWith(
        'message:sending',
        expect.objectContaining({ type: 'image' }),
        expect.any(Object),
      );
    });

    it('runs the message:sending gate for an extended send (sendPoll)', async () => {
      await service.sendPoll('sess-1', { chatId: '628@c.us', name: 'Q?', options: ['a', 'b'] });
      expect(hookManager.execute).toHaveBeenCalledWith(
        'message:sending',
        expect.objectContaining({ type: 'poll' }),
        expect.any(Object),
      );
    });

    it('lets a plugin block a media send (continue:false) before the engine is called', async () => {
      (hookManager.execute as jest.Mock).mockResolvedValueOnce({ continue: false, data: {} });
      await expect(service.sendImage('sess-1', { chatId: '628@c.us', url: 'https://e.com/i.jpg' })).rejects.toThrow(
        'Message sending blocked by plugin',
      );
      expect(mockEngine.sendImageMessage).not.toHaveBeenCalled();
    });

    it('threads plugin-modified media content through to the engine while keeping chatId pinned', async () => {
      (hookManager.execute as jest.Mock).mockResolvedValueOnce({
        continue: true,
        data: {
          sessionId: 'sess-1',
          type: 'image',
          input: { chatId: '999@c.us', url: 'https://e.com/mod.jpg', caption: 'edited', quotedMessageId: 'injected' },
        },
      });
      await service.sendImage('sess-1', { chatId: '628@c.us', url: 'https://e.com/i.jpg', caption: 'orig' });
      expect(mockEngine.sendImageMessage).toHaveBeenCalledWith(
        '628@c.us',
        expect.objectContaining({ data: 'https://e.com/mod.jpg', caption: 'edited', quotedMessageId: undefined }),
      );
    });

    it('fires message:failed when a media send fails (previously only sendText did)', async () => {
      mockEngine.sendImageMessage.mockRejectedValueOnce(new Error('engine down'));
      await expect(service.sendImage('sess-1', { chatId: '628@c.us', url: 'https://e.com/i.jpg' })).rejects.toThrow(
        'engine down',
      );
      expect(hookManager.execute).toHaveBeenCalledWith(
        'message:failed',
        expect.objectContaining({ type: 'image', error: 'engine down' }),
        expect.any(Object),
      );
    });
  });

  // ── sendImage ─────────────────────────────────────────────────────

  describe('sendImage', () => {
    it('should send image via URL', async () => {
      const result = await service.sendImage('sess-1', {
        chatId: '628123456789@c.us',
        url: 'https://example.com/img.jpg',
        caption: 'My image',
      });

      expect(result.messageId).toBe('wa-msg-1');
      expect(mockEngine.sendImageMessage).toHaveBeenCalledWith(
        '628123456789@c.us',
        expect.objectContaining({ data: 'https://example.com/img.jpg', caption: 'My image' }),
      );
    });

    it('should send image via base64 with mimetype', async () => {
      await service.sendImage('sess-1', {
        chatId: '628123456789@c.us',
        base64: 'iVBORw0KGgoAAAAN...',
        mimetype: 'image/png',
      });

      expect(mockEngine.sendImageMessage).toHaveBeenCalledWith(
        '628123456789@c.us',
        expect.objectContaining({ data: 'iVBORw0KGgoAAAAN...', mimetype: 'image/png' }),
      );
    });

    // The payload is stored once, by the PENDING insert. Writing it again on every SENT update would
    // double the WAL and the table growth of a base64 send for no change in what the row holds.
    it('marks the row SENT without writing the media payload a second time', async () => {
      await service.sendImage('sess-1', { chatId: '628123456789@c.us', base64: 'QUJD', mimetype: 'image/png' });

      const update = repository.update as jest.Mock<unknown, [unknown, Record<string, unknown>]>;
      expect(update).toHaveBeenCalledTimes(1);
      const [, patch] = update.mock.calls[0];
      expect(patch).toMatchObject({ status: MessageStatus.SENT, waMessageId: 'wa-msg-1' });
      expect(patch).not.toHaveProperty('metadata');
    });

    it('threads media mentions into the MediaInput (#530)', async () => {
      await service.sendImage('sess-1', {
        chatId: '120@g.us',
        base64: 'AAAA',
        mimetype: 'image/png',
        caption: 'look @62811',
        mentions: ['62811@c.us'],
      });
      expect(mockEngine.sendImageMessage).toHaveBeenCalledWith(
        '120@g.us',
        expect.objectContaining({ mentions: ['62811@c.us'] }),
      );
    });

    it('maps a blocked-media-URL SSRF error to HTTP 400 with a generic message (no internal IP leak)', async () => {
      mockEngine.sendImageMessage.mockRejectedValueOnce(
        new SsrfBlockedError('Host x resolves to a blocked internal address: 169.254.169.254'),
      );

      // Generic client message — the resolved internal IP must NOT reach the caller (recon oracle).
      await expect(
        service.sendImage('sess-1', { chatId: '628123456789@c.us', url: 'http://127.0.0.1/x.png' }),
      ).rejects.toMatchObject({ response: { message: 'Destination address is not allowed' } });
    });

    it('does not leak the SSRF internal address into the message:failed hook payload (media sends now route there)', async () => {
      mockEngine.sendImageMessage.mockRejectedValueOnce(
        new SsrfBlockedError('Host x resolves to a blocked internal address: 169.254.169.254'),
      );

      await expect(
        service.sendImage('sess-1', { chatId: '628123456789@c.us', url: 'http://127.0.0.1/x.png' }),
      ).rejects.toThrow();

      const calls = (hookManager.execute as jest.Mock).mock.calls as [string, { error?: string }, unknown][];
      const failedCall = calls.find(c => c[0] === 'message:failed');
      expect(failedCall).toBeDefined();
      // The hook payload (now delivered to plugins for media sends) carries the generic message, NOT
      // the resolved internal IP that the raw SsrfBlockedError.message contains.
      expect(failedCall![1].error).toBe('Destination address is not allowed');
      expect(failedCall![1].error).not.toContain('169.254.169.254');
    });

    it('rejects a base64 image over the media cap before sending or persisting', async () => {
      process.env.MEDIA_DOWNLOAD_MAX_BYTES = '1024';
      try {
        await expect(
          service.sendImage('sess-1', {
            chatId: '628123456789@c.us',
            base64: Buffer.alloc(1025).toString('base64'),
            mimetype: 'image/png',
          }),
        ).rejects.toBeInstanceOf(PayloadTooLargeException);
        expect(mockEngine.sendImageMessage).not.toHaveBeenCalled();
      } finally {
        delete process.env.MEDIA_DOWNLOAD_MAX_BYTES;
      }
    });

    it('strips the base64 payload from a FAILED media row but keeps mimetype/filename', async () => {
      mockEngine.sendImageMessage.mockRejectedValueOnce(new Error('engine down'));

      await expect(
        service.sendImage('sess-1', {
          chatId: '628123456789@c.us',
          base64: 'QUJDREVGISBhIGJpZyBwYXlsb2Fk',
          mimetype: 'image/png',
          filename: 'pic.png',
        }),
      ).rejects.toThrow();

      // The persisted FAILED row must not retain the (often multi-MB) base64 — it's never displayed
      // or retried — but should keep the descriptive mimetype/filename.
      const calls = (repository.save as jest.Mock).mock.calls as [Message][];
      const saved = calls.at(-1)![0];
      expect(saved.status).toBe(MessageStatus.FAILED);
      const media = (saved.metadata as { media?: { data?: unknown; mimetype?: string; filename?: string } }).media;
      expect(media?.data).toBeUndefined();
      expect(media?.mimetype).toBe('image/png');
      expect(media?.filename).toBe('pic.png');
      // `saved` is the entity handed to save() and mutated afterwards, so it proves nothing about what
      // was written: the UPDATE is what has to carry the stripped metadata.
      const [, patch] = (repository.update as jest.Mock).mock.calls.at(-1) as [unknown, Record<string, unknown>];
      expect(patch).toEqual({
        status: MessageStatus.FAILED,
        metadata: { media: { mimetype: 'image/png', filename: 'pic.png' } },
      });
    });
  });

  // ── sendVideo / sendAudio / sendDocument / sendSticker ────────────

  describe('sendVideo', () => {
    it('should call engine.sendVideoMessage', async () => {
      await service.sendVideo('sess-1', {
        chatId: 'test@c.us',
        url: 'https://example.com/video.mp4',
      });
      expect(mockEngine.sendVideoMessage).toHaveBeenCalled();
    });
  });

  describe('sendAudio', () => {
    it('should call engine.sendAudioMessage', async () => {
      await service.sendAudio('sess-1', {
        chatId: 'test@c.us',
        url: 'https://example.com/audio.ogg',
      });
      expect(mockEngine.sendAudioMessage).toHaveBeenCalled();
    });

    it('sends a voice note (ptt) and defaults the mimetype to ogg/opus when omitted', async () => {
      await service.sendAudio('sess-1', {
        chatId: 'test@c.us',
        url: 'https://example.com/voice',
        ptt: true,
      });
      expect(mockEngine.sendAudioMessage).toHaveBeenCalledWith(
        'test@c.us',
        expect.objectContaining({ ptt: true, mimetype: 'audio/ogg; codecs=opus' }),
      );
    });

    it('respects a caller-supplied mimetype for a voice note', async () => {
      await service.sendAudio('sess-1', {
        chatId: 'test@c.us',
        url: 'https://example.com/voice.ogg',
        mimetype: 'audio/ogg',
        ptt: true,
      });
      expect(mockEngine.sendAudioMessage).toHaveBeenCalledWith(
        'test@c.us',
        expect.objectContaining({ ptt: true, mimetype: 'audio/ogg' }),
      );
    });

    it('persists a voice note as type "voice"', async () => {
      await service.sendAudio('sess-1', { chatId: 'test@c.us', url: 'https://example.com/voice', ptt: true });
      expect(repository.create).toHaveBeenCalledWith(expect.objectContaining({ type: 'voice' }));
    });

    it('labels the message:sending gate "voice" for a voice note (matches the persisted/failed type)', async () => {
      await service.sendAudio('sess-1', { chatId: 'test@c.us', url: 'https://example.com/voice', ptt: true });
      expect(hookManager.execute).toHaveBeenCalledWith(
        'message:sending',
        expect.objectContaining({ type: 'voice' }),
        expect.any(Object),
      );
    });

    it('labels the message:sending gate "audio" for a plain (non-ptt) audio send', async () => {
      await service.sendAudio('sess-1', { chatId: 'test@c.us', url: 'https://example.com/audio.ogg' });
      expect(hookManager.execute).toHaveBeenCalledWith(
        'message:sending',
        expect.objectContaining({ type: 'audio' }),
        expect.any(Object),
      );
    });

    it('persists a plain audio send (no ptt) as type "audio"', async () => {
      await service.sendAudio('sess-1', { chatId: 'test@c.us', url: 'https://example.com/audio.ogg' });
      expect(repository.create).toHaveBeenCalledWith(expect.objectContaining({ type: 'audio' }));
    });
  });

  describe('sendDocument', () => {
    it('should call engine.sendDocumentMessage with filename', async () => {
      await service.sendDocument('sess-1', {
        chatId: 'test@c.us',
        url: 'https://example.com/doc.pdf',
        filename: 'report.pdf',
      });
      expect(mockEngine.sendDocumentMessage).toHaveBeenCalledWith(
        'test@c.us',
        expect.objectContaining({ filename: 'report.pdf' }),
      );
    });
  });

  describe('sendSticker', () => {
    it('should call engine.sendStickerMessage', async () => {
      await service.sendSticker('sess-1', {
        chatId: 'test@c.us',
        url: 'https://example.com/sticker.webp',
      });
      expect(mockEngine.sendStickerMessage).toHaveBeenCalled();
    });
  });

  // ── sendLocation ──────────────────────────────────────────────────

  describe('sendLocation', () => {
    it('should send location with lat/lng', async () => {
      const result = await service.sendLocation('sess-1', {
        chatId: 'test@c.us',
        latitude: -6.2088,
        longitude: 106.8456,
        description: 'Jakarta',
      });

      expect(result.messageId).toBe('wa-msg-1');
      expect(mockEngine.sendLocationMessage).toHaveBeenCalledWith(
        'test@c.us',
        expect.objectContaining({ latitude: -6.2088, longitude: 106.8456 }),
      );
    });
  });

  // ── sendContact ───────────────────────────────────────────────────

  describe('sendContact', () => {
    it('should send contact with name and number', async () => {
      const result = await service.sendContact('sess-1', {
        chatId: 'test@c.us',
        contactName: 'John Doe',
        contactNumber: '+628123456789',
      });

      expect(result.messageId).toBe('wa-msg-1');
      expect(mockEngine.sendContactMessage).toHaveBeenCalledWith(
        'test@c.us',
        expect.objectContaining({ name: 'John Doe', number: '+628123456789' }),
      );
    });
  });

  // ── sendPoll ──────────────────────────────────────────────────────

  describe('sendInteractive', () => {
    it('uses the moderated send path, persists text, and sends the precise validated buttons', async () => {
      const dto = {
        chatId: '628111@c.us',
        text: 'Confirm?',
        buttons: [{ type: 'quick_reply' as const, text: 'Yes', id: 'yes' }],
      };
      const result = await service.sendInteractive('sess-1', dto);
      expect(result.messageId).toBe('wa-msg-1');
      expect(mockEngine.sendInteractiveMessage).toHaveBeenCalledWith(dto.chatId, dto.text, dto.buttons);
      expect(repository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'text',
          body: dto.text,
          metadata: { buttons: [{ id: 'yes', text: 'Yes' }] },
        }),
      );
    });

    it('rejects a copy action without its fallback text before a message can be sent', async () => {
      await expect(
        service.sendInteractive('sess-1', {
          chatId: '628111@c.us',
          text: 'Hello',
          buttons: [{ type: 'cta_copy', text: 'Copy', code: 'DEMO' }],
        }),
      ).rejects.toThrow('Invalid interactive message');
      expect(mockEngine.sendInteractiveMessage).not.toHaveBeenCalled();
    });
  });

  describe('sendPoll', () => {
    it('should send a poll and default to single choice', async () => {
      const result = await service.sendPoll('sess-1', {
        chatId: '120363000@g.us',
        name: 'Where should we meet?',
        options: ['Park', 'Beach'],
      });

      expect(result.messageId).toBe('wa-msg-1');
      expect(mockEngine.sendPollMessage).toHaveBeenCalledWith('120363000@g.us', {
        name: 'Where should we meet?',
        options: ['Park', 'Beach'],
        allowMultipleAnswers: false,
      });
      // A poll has no plain-text body, so it is persisted as type 'poll' with the question as the body.
      expect(repository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'poll',
          body: '📊 Where should we meet?',
          metadata: {
            poll: { name: 'Where should we meet?', options: ['Park', 'Beach'], allowMultipleAnswers: false },
          },
        }),
      );
    });

    it('should pass allowMultipleAnswers through to the engine', async () => {
      await service.sendPoll('sess-1', {
        chatId: '120363000@g.us',
        name: 'Pick toppings',
        options: ['Cheese', 'Ham', 'Olives'],
        allowMultipleAnswers: true,
      });

      expect(mockEngine.sendPollMessage).toHaveBeenCalledWith(
        '120363000@g.us',
        expect.objectContaining({ allowMultipleAnswers: true }),
      );
    });
  });

  // ── quoted sends (issue #1271) ────────────────────────────────────

  describe('quotedMessageId on the send endpoints', () => {
    // One case per sender rather than the media funnel alone: location, contact and poll each build
    // their own engine payload, so a thread that covered only buildMediaInput would leave three
    // endpoints accepting the field and silently discarding it.
    it('sendImage forwards quotedMessageId in the media payload', async () => {
      await service.sendImage('sess-1', {
        chatId: 'test@c.us',
        url: 'https://example.com/a.png',
        quotedMessageId: 'wa-quoted-9',
      });

      expect(mockEngine.sendImageMessage).toHaveBeenCalledWith(
        'test@c.us',
        expect.objectContaining({ quotedMessageId: 'wa-quoted-9' }),
      );
    });

    it('sendLocation forwards quotedMessageId', async () => {
      await service.sendLocation('sess-1', {
        chatId: 'test@c.us',
        latitude: 1,
        longitude: 2,
        quotedMessageId: 'wa-quoted-9',
      });

      expect(mockEngine.sendLocationMessage).toHaveBeenCalledWith(
        'test@c.us',
        expect.objectContaining({ quotedMessageId: 'wa-quoted-9' }),
      );
    });

    it('sendContact forwards quotedMessageId', async () => {
      await service.sendContact('sess-1', {
        chatId: 'test@c.us',
        contactName: 'Alice',
        contactNumber: '628999',
        quotedMessageId: 'wa-quoted-9',
      });

      expect(mockEngine.sendContactMessage).toHaveBeenCalledWith(
        'test@c.us',
        expect.objectContaining({ quotedMessageId: 'wa-quoted-9' }),
      );
    });

    it('sendPoll forwards quotedMessageId', async () => {
      await service.sendPoll('sess-1', {
        chatId: 'test@c.us',
        name: 'Q',
        options: ['a', 'b'],
        quotedMessageId: 'wa-quoted-9',
      });

      expect(mockEngine.sendPollMessage).toHaveBeenCalledWith(
        'test@c.us',
        expect.objectContaining({ quotedMessageId: 'wa-quoted-9' }),
      );
    });

    it('sendText forwards quotedMessageId through the options bag', async () => {
      await service.sendText('sess-1', {
        chatId: 'test@c.us',
        text: 'hi',
        quotedMessageId: 'wa-quoted-9',
      });

      expect(mockEngine.sendTextMessage).toHaveBeenCalledWith(
        'test@c.us',
        'hi',
        undefined,
        expect.objectContaining({ quotedMessageId: 'wa-quoted-9' }),
      );
    });

    // Known-negative control: a plain text send must keep its narrow call shape. Without this an
    // implementation that always passed an options object would satisfy the assertion above while
    // rewriting every existing send.
    it('leaves an unquoted text send on its existing two-argument call shape', async () => {
      await service.sendText('sess-1', { chatId: 'test@c.us', text: 'hi' });

      expect(mockEngine.sendTextMessage).toHaveBeenCalledWith('test@c.us', 'hi');
    });

    it('stores the quoted message body, not an empty quote box', async () => {
      // Every sender but reply and click-button routes the quoted id through the shared persist,
      // which hardcoded an empty body, so the dashboard drew a blank quote above a quoted image,
      // location, contact or poll.
      (repository.findOne as jest.Mock).mockResolvedValueOnce({ id: 'row-9', body: 'the original text' });

      await service.sendImage('sess-1', {
        chatId: 'test@c.us',
        url: 'https://example.com/a.png',
        quotedMessageId: 'wa-quoted-9',
      });

      expect(repository.findOne).toHaveBeenCalledWith({
        where: { sessionId: 'sess-1', waMessageId: 'wa-quoted-9' },
        select: { id: true, type: true, body: true },
      });
      expect(repository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({
            quotedMessage: { id: 'wa-quoted-9', body: 'the original text' },
          }) as unknown,
        }),
      );
    });

    // whatsapp-web.js keeps the map picture of a location in its body, and rows of earlier versions hold the preview of
    // other kinds there.
    it.each([
      ['the map of a location', 'location', '/9j/4AAQSkZJRgABAQAA', ''],
      ['the picture an earlier version stored for a prompt', 'unknown', 'iVBORw0KGgoAAAANSUhEUg==', ''],
      ['the text of a location', 'location', 'Our shop', 'Our shop'],
      ['a text that looks like a picture', 'text', '/9j/4AAQSkZJRgABAQAA', '/9j/4AAQSkZJRgABAQAA'],
      ['a message without a text', 'image', null, ''],
    ])('stores as the quote what was written, for %s', async (_label, type, body, quoted) => {
      (repository.findOne as jest.Mock).mockResolvedValueOnce({ id: 'row-9', type, body });

      await service.sendText('sess-1', { chatId: 'test@c.us', text: 'hi', quotedMessageId: 'wa-quoted-9' });

      const [[row]] = (repository.create as jest.Mock).mock.calls as [[{ metadata: { quotedMessage: unknown } }]];
      expect(row.metadata.quotedMessage).toEqual({ id: 'wa-quoted-9', body: quoted });
    });

    it('still stores the quote when the quoted row cannot be read', async () => {
      (repository.findOne as jest.Mock).mockRejectedValueOnce(new Error('database is locked'));

      await service.sendLocation('sess-1', {
        chatId: 'test@c.us',
        latitude: 1,
        longitude: 2,
        quotedMessageId: 'wa-quoted-9',
      });

      expect(repository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({ quotedMessage: { id: 'wa-quoted-9', body: '' } }) as unknown,
        }),
      );
    });
  });

  describe('a reply or button click reads the quoted body from the target chat only', () => {
    // A stored row per chat. The fake honours the WHERE clause, so a lookup that ignores the chat
    // would find the foreign row and copy its body.
    const rows = [
      { sessionId: 'sess-1', chatId: 'other@g.us', waMessageId: 'wa-foreign', body: 'not yours' },
      { sessionId: 'sess-1', chatId: '999@lid', waMessageId: 'wa-own', body: 'same chat, lid form' },
    ];
    const honourWhere = (opts: { where: { sessionId: string; chatId?: FindOperator<string>; waMessageId: string } }) =>
      Promise.resolve(
        rows.find(
          r =>
            r.sessionId === opts.where.sessionId &&
            r.waMessageId === opts.where.waMessageId &&
            (!opts.where.chatId || (opts.where.chatId.value as unknown as string[]).includes(r.chatId)),
        ) ?? null,
      );
    const quoteOf = (): unknown => {
      const calls = (repository.create as jest.Mock).mock.calls as [{ metadata: { quotedMessage: unknown } }][];
      return calls[0][0].metadata.quotedMessage;
    };

    beforeEach(() => {
      (repository.findOne as jest.Mock).mockImplementation(honourWhere);
    });

    it('reply stores no body for a message id from another chat', async () => {
      await service.reply('sess-1', { chatId: '628111@c.us', quotedMessageId: 'wa-foreign', text: 'hi' });
      expect(quoteOf()).toEqual({ id: 'wa-foreign', body: '' });
    });

    it('clickButton stores no prompt body for a message id from another chat', async () => {
      await service.clickButton('sess-1', { chatId: '628111@c.us', messageId: 'wa-foreign', buttonId: 'yes' });
      expect(quoteOf()).toEqual({ id: 'wa-foreign', body: '' });
    });

    it('a quoting send keeps a quote from another chat, which the send routes allow', async () => {
      await service.sendText('sess-1', { chatId: '628111@c.us', text: 'hi', quotedMessageId: 'wa-foreign' });
      expect(quoteOf()).toEqual({ id: 'wa-foreign', body: 'not yours' });
    });

    it('stores no body from the chat a stale cached lid mapping names', async () => {
      // This node cached lid 999 -> 628111; another node has since re-mapped it to 628333 in the
      // shared table. A reply to 999@lid must not read a quote out of chat 628111.
      rows.push({ sessionId: 'sess-1', chatId: '628111@c.us', waMessageId: 'wa-stale', body: 'chat 628111 only' });
      const table = [{ lid: '999', phone: '628111' }];
      const store = new LidMappingStoreService({
        find: () => Promise.resolve([]),
        findOne: ({ where }: { where: { lid: string } }) =>
          Promise.resolve(table.find(r => r.lid === where.lid) ?? null),
        upsert: () => Promise.resolve({}),
      } as unknown as Repository<LidMapping>);
      await store.remember('999', '628111');
      table[0].phone = '628333';
      const withStore = new MessageSendService(
        repository as Repository<Message>,
        sessionService as unknown as SessionService,
        engines,
        hookManager as HookManager,
        templateService as unknown as TemplateService,
        inertPacing(),
        undefined,
        undefined,
        store,
      );
      try {
        await withStore.reply('sess-1', { chatId: '999@lid', quotedMessageId: 'wa-stale', text: 'hi' });
        expect(quoteOf()).toEqual({ id: 'wa-stale', body: '' });
      } finally {
        rows.pop();
      }
    });

    it('still finds a quote stored under the lid form of the target chat', async () => {
      const store = {
        findPhoneForLid: jest.fn().mockResolvedValue(null),
        findLidsForPhone: jest.fn((phone: string) => Promise.resolve(phone === '628111' ? ['999'] : [])),
      } as unknown as LidMappingStoreService;
      const withStore = new MessageSendService(
        repository as Repository<Message>,
        sessionService as unknown as SessionService,
        engines,
        hookManager as HookManager,
        templateService as unknown as TemplateService,
        inertPacing(),
        undefined,
        undefined,
        store,
      );
      await withStore.reply('sess-1', { chatId: '628111@c.us', quotedMessageId: 'wa-own', text: 'hi' });
      expect(quoteOf()).toEqual({ id: 'wa-own', body: 'same chat, lid form' });
    });
  });

  describe('quoting a message whose message:received hooks are still running', () => {
    // A plugin that replies from its message:received hook sends before the inbound row is written,
    // so the table has nothing to quote. The projector's in-flight copy stands in for it.
    const inFlight = { chatId: '628111@c.us', body: 'what are your hours?' };
    const quoteOf = (): unknown => {
      const calls = (repository.create as jest.Mock).mock.calls as [{ metadata: { quotedMessage: unknown } }][];
      return calls[0][0].metadata.quotedMessage;
    };
    const withProjector = (live: { chatId: string; body: unknown } = inFlight): MessageSendService =>
      new MessageSendService(
        repository as Repository<Message>,
        sessionService as unknown as SessionService,
        engines,
        hookManager as HookManager,
        templateService as unknown as TemplateService,
        inertPacing(),
        undefined,
        undefined,
        undefined,
        {
          inFlightInbound: jest.fn((sessionId: string, id: string) =>
            sessionId === 'sess-1' && id === 'wa-live' ? live : undefined,
          ),
        } as unknown as MessageProjector,
      );

    it('reply stores the body of the message the hook chain carries', async () => {
      await withProjector().reply('sess-1', { chatId: '628111@c.us', quotedMessageId: 'wa-live', text: '9 to 5' });
      expect(quoteOf()).toEqual({ id: 'wa-live', body: 'what are your hours?' });
    });

    it('a quoting send stores it too', async () => {
      await withProjector().sendText('sess-1', { chatId: '628111@c.us', text: '9 to 5', quotedMessageId: 'wa-live' });
      expect(quoteOf()).toEqual({ id: 'wa-live', body: 'what are your hours?' });
    });

    it('reply does not copy the in-flight body into another chat', async () => {
      await withProjector().reply('sess-1', { chatId: '628999@c.us', quotedMessageId: 'wa-live', text: 'hi' });
      expect(quoteOf()).toEqual({ id: 'wa-live', body: '' });
    });

    it('quotes a body a hook rewrote into something other than text as empty', async () => {
      // A rewrite is only checked for its id and chatId; the dashboard renders the quote as a string.
      await withProjector({ chatId: '628111@c.us', body: 42 }).reply('sess-1', {
        chatId: '628111@c.us',
        quotedMessageId: 'wa-live',
        text: 'hi',
      });
      expect(quoteOf()).toEqual({ id: 'wa-live', body: '' });
    });
  });

  // ── reply / forward ───────────────────────────────────────────────

  describe('reply', () => {
    it('should call engine.replyToMessage with quotedMessageId', async () => {
      await service.reply('sess-1', {
        chatId: 'test@c.us',
        quotedMessageId: 'wa-quoted-1',
        text: 'This is a reply',
      });

      expect(mockEngine.replyToMessage).toHaveBeenCalledWith('test@c.us', 'wa-quoted-1', 'This is a reply');
    });

    it('forwards the tag list to the engine, and keeps the untagged call three-argument', async () => {
      await service.reply('sess-1', {
        chatId: 'group@g.us',
        quotedMessageId: 'wa-quoted-1',
        text: 'hi @62811',
        mentions: ['62811@c.us'],
      });

      expect(mockEngine.replyToMessage).toHaveBeenCalledWith('group@g.us', 'wa-quoted-1', 'hi @62811', ['62811@c.us']);

      // Control: an empty list is not a tag request, so the call shape every existing reply makes is
      // left untouched rather than gaining a trailing argument.
      mockEngine.replyToMessage.mockClear();
      await service.reply('sess-1', {
        chatId: 'group@g.us',
        quotedMessageId: 'wa-quoted-1',
        text: 'plain',
        mentions: [],
      });
      expect(mockEngine.replyToMessage).toHaveBeenCalledWith('group@g.us', 'wa-quoted-1', 'plain');
    });

    it('honours a plugin that rewrites the tag list, not the list the caller sent', async () => {
      // message:sending is a moderation chokepoint. Reading the caller's own dto here instead of the
      // gated result would send the unredacted tags while the hook reported success.
      (hookManager.execute as jest.Mock).mockResolvedValueOnce({
        continue: true,
        data: {
          input: {
            chatId: 'group@g.us',
            quotedMessageId: 'wa-quoted-1',
            text: 'hi @62811',
            mentions: ['62811@c.us'],
          },
        },
      });

      await service.reply('sess-1', {
        chatId: 'group@g.us',
        quotedMessageId: 'wa-quoted-1',
        text: 'hi @62811 @62999',
        mentions: ['62811@c.us', '62999@c.us'],
      });

      expect(mockEngine.replyToMessage).toHaveBeenCalledWith('group@g.us', 'wa-quoted-1', 'hi @62811', ['62811@c.us']);
    });

    // An earlier version filed an API send under the chat id as its caller wrote it. A reply naming that spelling still
    // quotes the send's body and goes to the chat the send was delivered to, here the contact's lid.
    it('quotes and reaches a send an earlier version filed under the id as its caller wrote it', async () => {
      const legacy = {
        sessionId: 'sess-1',
        chatId: '628111:12@s.whatsapp.net',
        waMessageId: 'wa-legacy',
        body: 'sent before the upgrade',
        engineRef: { addressed: true, chatId: '999@lid' },
      };
      (repository.findOne as jest.Mock).mockImplementation(
        (opts: { where: { sessionId: string; waMessageId: string; chatId?: FindOperator<string> } }) =>
          Promise.resolve(
            opts.where.sessionId === legacy.sessionId &&
              opts.where.waMessageId === legacy.waMessageId &&
              (!opts.where.chatId || (opts.where.chatId.value as unknown as string[]).includes(legacy.chatId))
              ? legacy
              : null,
          ),
      );

      await service.reply('sess-1', { chatId: legacy.chatId, quotedMessageId: 'wa-legacy', text: 'hi' });

      const calls = (repository.create as jest.Mock).mock.calls as [{ metadata: { quotedMessage: unknown } }][];
      expect(calls[0][0].metadata.quotedMessage).toEqual({ id: 'wa-legacy', body: 'sent before the upgrade' });
      expect(mockEngine.replyToMessage).toHaveBeenCalledWith('628111@s.whatsapp.net', 'wa-legacy', 'hi', undefined, {
        quotedChatId: '999@lid',
      });
    });
  });

  describe('clickButton', () => {
    it('calls the engine and persists the resolved label, not the raw buttonId', async () => {
      await service.clickButton('sess-1', {
        chatId: 'test@c.us',
        messageId: 'PROMPT-1',
        buttonId: 'yes',
      });

      expect(mockEngine.clickButton).toHaveBeenCalledWith('test@c.us', 'PROMPT-1', 'yes', undefined);
      expect(repository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          body: 'yes',
          type: 'text',
          status: MessageStatus.PENDING,
          metadata: {
            button: { id: 'yes', text: undefined },
            quotedMessage: { id: 'PROMPT-1', body: '' },
          },
        }),
      );
      // The only write after the send is this UPDATE; the in-memory entity handed to save() earlier is
      // mutated afterwards, so asserting on save() would pass without the label ever being written.
      expect(repository.update).toHaveBeenLastCalledWith(
        { id: 'msg-uuid-1', sessionId: 'sess-1', status: MessageStatus.PENDING },
        expect.objectContaining({
          body: 'Sim',
          status: MessageStatus.SENT,
          metadata: {
            quotedMessage: { id: 'PROMPT-1', body: '' },
            button: { id: 'yes', text: 'Sim' },
          },
        }),
      );
    });

    it('leaves the stored body alone when the engine resolved no label', async () => {
      mockEngine.clickButton.mockResolvedValueOnce({ ...mockEngineResult });

      await service.clickButton('sess-1', { chatId: 'test@c.us', messageId: 'PROMPT-1', buttonId: 'yes', text: 'Yes' });

      const update = repository.update as jest.Mock<unknown, [unknown, Record<string, unknown>]>;
      const [, patch] = update.mock.calls.at(-1) ?? [];
      expect(patch).toMatchObject({ status: MessageStatus.SENT });
      expect(patch).not.toHaveProperty('body');
    });

    // The echo won the race and merging onto it failed, so this row is the one kept: it still has to carry the label.
    it('keeps the resolved label on the retained row when merging onto the echo row failed', async () => {
      (repository.findOne as jest.Mock)
        .mockResolvedValueOnce(null) // the prompt lookup
        .mockRejectedValueOnce(new Error('db busy')) // the metadata merge onto the echo row
        .mockResolvedValueOnce({ id: 'msg-uuid-1' }); // the retained row, read back
      (repository.update as jest.Mock).mockRejectedValueOnce(
        Object.assign(new Error('UNIQUE constraint failed'), { code: 'SQLITE_CONSTRAINT_UNIQUE' }),
      );

      await service.clickButton('sess-1', {
        chatId: 'test@c.us',
        messageId: 'PROMPT-1',
        buttonId: 'yes',
        text: 'Yes',
      });

      expect(repository.update).toHaveBeenCalledWith(
        { id: 'msg-uuid-1', status: MessageStatus.PENDING },
        expect.objectContaining({ status: MessageStatus.SENT, body: 'Sim' }),
      );
    });

    it('quotes the prompt body so the dashboard renders the answered prompt, not an empty box', async () => {
      // A click IS a reply to the prompt. The quote box is rendered from this metadata, and it was
      // hardcoded empty while the reply path resolved the same field from the stored message.
      (repository.findOne as jest.Mock).mockResolvedValueOnce({ id: 'row-1', body: 'Confirmar o pedido?' });

      await service.clickButton('sess-1', {
        chatId: 'test@c.us',
        messageId: 'PROMPT-1',
        buttonId: 'yes',
      });

      // The lookup is scoped to the session: without it, one session's prompt body could be quoted
      // into another session's outgoing row.
      expect(repository.findOne).toHaveBeenCalledWith({
        where: { sessionId: 'sess-1', chatId: In(['test@c.us', 'test@s.whatsapp.net']), waMessageId: 'PROMPT-1' },
        select: { id: true, type: true, body: true },
      });
      expect(repository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({
            quotedMessage: { id: 'PROMPT-1', body: 'Confirmar o pedido?' },
          }) as unknown,
        }),
      );
    });

    it('routes an engine refusal through failSend so the pending row is marked failed', async () => {
      mockEngine.clickButton.mockRejectedValueOnce(
        new BadRequestException('message PROMPT-1 is not a WhatsApp Business button/list prompt that can be clicked'),
      );

      await expect(
        service.clickButton('sess-1', { chatId: 'test@c.us', messageId: 'PROMPT-1', buttonId: 'yes' }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(repository.update).toHaveBeenCalledWith(
        { id: 'msg-uuid-1', sessionId: 'sess-1' },
        expect.objectContaining({ status: MessageStatus.FAILED }),
      );
      expect(hookManager.execute).toHaveBeenCalledWith(
        'message:failed',
        expect.objectContaining({ sessionId: 'sess-1', type: 'click-button' }),
        expect.anything(),
      );
    });

    it('releases Idempotency-Key on Baileys not-ready 409, unknown/non-clickable 400, and wwebjs 501 clickButton refusals', async () => {
      const makeBaileysHost = (opts: { ready?: boolean; stored?: unknown } = {}): BaileysMessagingHost => {
        const sock = { sendMessage: jest.fn() };
        return {
          ensureReady: () => {
            if (opts.ready === false) throw new EngineNotReadyError();
          },
          sessionProxyUrl: () => undefined,
          getSocket: () => sock as never,
          getSocketOrNull: () => sock as never,
          logger: createLogger('click-button-idempotency-test'),
          toNeutralJid: (j: string) => j.replace('@s.whatsapp.net', '@c.us'),
          toEngineJid: (j: string) => j.replace('@c.us', '@s.whatsapp.net'),
          normalizedSelfJid: () => '628177@s.whatsapp.net',
          getEphemeralExpiration: () => undefined,
          toUnixSeconds: (ts: number) => ts,
          loadLib: () =>
            Promise.resolve({
              proto: { Message: { fromObject: (c: unknown) => c } },
              normalizeMessageContent: (c: unknown) => c,
              getContentType: (c: Record<string, unknown> | undefined) =>
                Object.keys(c ?? {}).find(k => k === 'conversation' || k.includes('Message')),
            } as never),
          getStoredMessage: jest.fn().mockResolvedValue(opts.stored),
          wasDeletedForEveryone: () => false,
          pendingEditOf: () => undefined,
          markDeletedForEveryone: () => undefined,
          putStoredMessage: jest.fn(),
          recordMessage: () => undefined,
          rememberOwnSend: () => undefined,
          recordLidMapping: () => undefined,
          getOnMessageCreate: () => undefined,
          mapMessage: () => Promise.resolve({} as never),
        } as unknown as BaileysMessagingHost;
      };

      const buttonsPrompt = {
        key: { id: 'PROMPT-1', remoteJid: 'test@s.whatsapp.net', fromMe: false },
        message: {
          buttonsMessage: {
            contentText: 'Choose one',
            buttons: [{ buttonId: 'yes', buttonText: { displayText: 'Yes' } }],
          },
        },
      };
      const plainTextPrompt = {
        key: { id: 'PROMPT-PLAIN', remoteJid: 'test@s.whatsapp.net', fromMe: false },
        message: { conversation: 'Not a button prompt' },
      };

      const cases: Array<{
        label: string;
        runEngine: () => Promise<unknown>;
        expectedError: new (...args: never[]) => Error;
      }> = [
        {
          label: 'Baileys not-ready 409',
          runEngine: () =>
            new BaileysMessaging(makeBaileysHost({ ready: false })).clickButton('test@c.us', 'PROMPT-1', 'yes'),
          expectedError: EngineNotReadyError,
        },
        {
          label: 'Baileys unknown buttonId 400',
          runEngine: () =>
            new BaileysMessaging(makeBaileysHost({ stored: buttonsPrompt })).clickButton(
              'test@c.us',
              'PROMPT-1',
              'unknown-btn',
            ),
          expectedError: BadRequestException,
        },
        {
          label: 'Baileys non-clickable prompt 400',
          runEngine: () =>
            new BaileysMessaging(makeBaileysHost({ stored: plainTextPrompt })).clickButton(
              'test@c.us',
              'PROMPT-PLAIN',
              'yes',
            ),
          expectedError: BadRequestException,
        },
        {
          label: 'whatsapp-web.js unsupported 501',
          runEngine: () => WhatsAppWebJsAdapter.prototype.clickButton.call({}),
          expectedError: EngineNotSupportedError,
        },
      ];

      for (const tc of cases) {
        const claim = jest.fn().mockResolvedValue({ kind: 'claimed', id: `claim-${tc.label}` });
        const complete = jest.fn().mockResolvedValue(undefined);
        const release = jest.fn().mockResolvedValue(undefined);
        const markFailed = jest.fn().mockResolvedValue(undefined);
        const handOver = jest.fn().mockResolvedValue(undefined);
        const store = { claim, complete, release, markFailed, handOver } as unknown as SendIdempotencyService;
        const interceptor = new SendIdempotencyInterceptor(store);

        mockEngine.clickButton.mockImplementationOnce(() => tc.runEngine());

        const ctx = {
          getType: () => 'http',
          getHandler: () => ({ name: 'clickButton' }),
          switchToHttp: () => ({
            getRequest: () => ({
              headers: { 'idempotency-key': `key-${tc.label.replace(/\s+/g, '-')}` },
              params: { sessionId: 'sess-1' },
              body: { chatId: 'test@c.us', messageId: 'PROMPT-1', buttonId: 'yes' },
            }),
            getResponse: () => ({ setHeader: jest.fn() }),
          }),
        } as unknown as ExecutionContext;

        let caught: unknown;
        try {
          const obs = await interceptor.intercept(ctx, {
            handle: () =>
              from(service.clickButton('sess-1', { chatId: 'test@c.us', messageId: 'PROMPT-1', buttonId: 'yes' })),
          });
          await lastValueFrom(obs);
        } catch (err) {
          caught = err;
        }

        expect(caught).toBeInstanceOf(tc.expectedError);
        expect(sendFailureProvesNothingSent(caught)).toBe(true);
        expect(release).toHaveBeenCalledWith(`claim-${tc.label}`);
        expect(markFailed).not.toHaveBeenCalled();
        // The claim was handed over before the engine refused: the proof comes from the engine, not the hand-over.
        expect(handOver).toHaveBeenCalledWith(`claim-${tc.label}`);
      }
    });
  });

  describe('forward', () => {
    it('should call engine.forwardMessage with from/to chats', async () => {
      await service.forward('sess-1', {
        fromChatId: 'from@c.us',
        toChatId: 'to@c.us',
        messageId: 'wa-msg-to-fwd',
      });

      expect(mockEngine.forwardMessage).toHaveBeenCalledWith('from@c.us', 'to@c.us', 'wa-msg-to-fwd');
    });

    it('should save forwarded message with toChatId', async () => {
      await service.forward('sess-1', {
        fromChatId: 'from@c.us',
        toChatId: 'to@c.us',
        messageId: 'wa-msg-to-fwd',
      });

      expect(repository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 'to@c.us',
          body: '[Forwarded]',
          type: 'forward',
        }),
      );
    });

    it('gates the forward against pacing by its destination chat', async () => {
      // ForwardMessageDto has no `chatId` — the gate must fall back to `toChatId`, or forwards skip
      // the cold-reachout rule entirely while their persisted row still drains the cold budget.
      const { assertSendAllowed } = (service as unknown as { pacing: { assertSendAllowed: jest.Mock } }).pacing;

      await service.forward('sess-1', {
        fromChatId: 'from@c.us',
        toChatId: 'to@c.us',
        messageId: 'wa-msg-to-fwd',
      });

      expect(assertSendAllowed).toHaveBeenCalledWith('sess-1', 'to@c.us', { whilePreparing: true });
    });

    // Pacing also reads the chat's history under the id as written, where an earlier version filed its sends.
    it('hands pacing the destination as its caller wrote it when the send files it under another', async () => {
      const { assertSendAllowed } = (service as unknown as { pacing: { assertSendAllowed: jest.Mock } }).pacing;

      await service.forward('sess-1', {
        fromChatId: 'from@c.us',
        toChatId: '628111:12@C.US',
        messageId: 'wa-msg-to-fwd',
      });
      await service.sendText('sess-1', { chatId: '628222@S.WHATSAPP.NET', text: 'hi' });

      expect(assertSendAllowed.mock.calls).toEqual([
        ['sess-1', '628111@c.us', { whilePreparing: true, writtenAs: '628111:12@C.US' }],
        ['sess-1', '628222@s.whatsapp.net', { whilePreparing: true, writtenAs: '628222@S.WHATSAPP.NET' }],
      ]);
    });

    it('hands the gate the source chat as a send files it, and the engine the source chat as the caller named it', async () => {
      await service.forward('sess-1', {
        fromChatId: '6281234567890:5@C.US',
        toChatId: 'to@c.us',
        messageId: 'wa-msg-to-fwd',
      });

      expect(hookManager.execute).toHaveBeenCalledWith(
        'message:sending',
        expect.objectContaining({
          type: 'forward',
          input: expect.objectContaining({ fromChatId: '6281234567890@c.us', toChatId: 'to@c.us' }) as unknown,
        }),
        expect.any(Object),
      );
      expect(mockEngine.forwardMessage).toHaveBeenCalledWith('6281234567890:5@C.US', 'to@c.us', 'wa-msg-to-fwd');
    });

    it('hands message:failed the source chat as a send files it', async () => {
      mockEngine.forwardMessage.mockRejectedValueOnce(new Error('engine down'));

      await expect(
        service.forward('sess-1', { fromChatId: '6281234567890:5@C.US', toChatId: 'to@c.us', messageId: 'wa-msg' }),
      ).rejects.toThrow();

      expect(hookManager.execute).toHaveBeenCalledWith(
        'message:failed',
        expect.objectContaining({
          type: 'forward',
          input: expect.objectContaining({ fromChatId: '6281234567890@c.us' }) as unknown,
        }),
        expect.anything(),
      );
    });

    const pendingRow = (): unknown => ((repository.create as jest.Mock).mock.calls as unknown[][])[0][0];
    const forwardIt = (svc: MessageSendService = service) =>
      svc.forward('sess-1', { fromChatId: '628111@c.us', toChatId: 'to@c.us', messageId: 'wa-src' });

    it('stores a poll it finds under the lid form of the source chat, with its options', async () => {
      const poll = { name: 'Lunch?', options: ['yes', 'no'], allowMultipleAnswers: false };
      (repository.findOne as jest.Mock).mockImplementation(({ where }: { where: { chatId: FindOperator<string> } }) =>
        Promise.resolve(
          (where.chatId.value as unknown as string[]).includes('999@lid')
            ? { type: 'poll', body: 'Lunch?', metadata: { poll, quotedMessage: { id: 'q', body: 'x' } } }
            : null,
        ),
      );
      const store = {
        findPhoneForLid: jest.fn().mockResolvedValue(null),
        findLidsForPhone: jest.fn((phone: string) => Promise.resolve(phone === '628111' ? ['999'] : [])),
      } as unknown as LidMappingStoreService;
      const withStore = new MessageSendService(
        repository as Repository<Message>,
        sessionService as unknown as SessionService,
        engines,
        hookManager as HookManager,
        templateService as unknown as TemplateService,
        inertPacing(),
        undefined,
        undefined,
        store,
      );

      await forwardIt(withStore);

      expect(pendingRow()).toMatchObject({ chatId: 'to@c.us', type: 'poll', body: 'Lunch?', metadata: { poll } });
      expect(pendingRow()).not.toHaveProperty('metadata.quotedMessage');
    });

    // A media row always carries a media field (an empty bubble otherwise), and an archive pointer names the source
    // row's file, which this row does not have.
    it.each([
      [
        'archived',
        { media: { mimetype: 'image/jpeg', omitted: true, archived: true, sizeBytes: 10 } },
        { mimetype: 'image/jpeg', omitted: true, sizeBytes: 10 },
      ],
      ['missing', null, { mimetype: '', omitted: true }],
    ])('stores media the source row holds no bytes for (%s) as the omitted marker', async (_how, metadata, media) => {
      (repository.findOne as jest.Mock).mockResolvedValue({ type: 'image', body: 'the caption', metadata });

      await forwardIt();

      expect((pendingRow() as { metadata: unknown }).metadata).toEqual({ media });
    });

    it.each([
      ['was deleted', () => (repository.findOne as jest.Mock).mockResolvedValue({ type: 'revoked', body: '' })],
      ['cannot be read', () => (repository.findOne as jest.Mock).mockRejectedValue(new Error('db down'))],
    ])('stores the placeholder and still forwards when the stored message %s', async (_why, arrange) => {
      arrange();

      await forwardIt();

      expect(pendingRow()).toMatchObject({ type: 'forward', body: '[Forwarded]' });
      expect(mockEngine.forwardMessage).toHaveBeenCalledWith('628111@c.us', 'to@c.us', 'wa-src');
    });
  });

  // ── pacing admission release ──────────────────────────────────────

  // A send that fails before its PENDING row exists never counts into the daily caps, so its pacing
  // admission must go back at once; one that fails after keeps its row as FAILED, which is counted.
  describe('pacing admission release', () => {
    let release: jest.Mock;
    beforeEach(() => {
      release = jest.fn();
      const { assertSendAllowed } = (service as unknown as { pacing: { assertSendAllowed: jest.Mock } }).pacing;
      assertSendAllowed.mockResolvedValue(release);
    });

    it.each([
      [
        'a plugin blocks it',
        () => {
          (hookManager.execute as jest.Mock).mockResolvedValueOnce({ continue: false });
          return service.sendText('sess-1', { chatId: 'test@c.us', text: 'hi' });
        },
      ],
      [
        'the session has no engine',
        () => service.sendLocation('no-engine', { chatId: 'test@c.us', latitude: 1, longitude: 2 }),
      ],
      ['its media is invalid', () => service.sendImage('sess-1', { chatId: 'test@c.us', url: '/files/x.png' })],
      ['its audio is invalid', () => service.sendAudio('sess-1', { chatId: 'test@c.us', ptt: true })],
    ])('releases it when %s', async (_label, send) => {
      await expect(send()).rejects.toThrow();

      expect(release).toHaveBeenCalledTimes(1);
      expect(repository.save).not.toHaveBeenCalled();
    });

    it('releases pacing as unused and saves no PENDING row when reading the session fails', async () => {
      (sessionService.findOne as jest.Mock).mockRejectedValueOnce(new Error('db read failed'));

      await expect(service.sendText('sess-1', { chatId: 'test@c.us', text: 'hi' })).rejects.toThrow('db read failed');

      expect(release).toHaveBeenCalledTimes(1);
      expect(release).toHaveBeenCalledWith(false);
      expect(repository.save).not.toHaveBeenCalled();
    });

    it('hands it to the durable row before an engine failure', async () => {
      mockEngine.sendTextMessage.mockRejectedValueOnce(new BadRequestException('refused'));

      await expect(service.sendText('sess-1', { chatId: 'test@c.us', text: 'hi' })).rejects.toThrow('refused');

      // Settled once more as the refusal proves nothing went out: that frees its place in the hour, the row still counts.
      expect(release.mock.calls).toEqual([[true], []]);

      release.mockClear();
      mockEngine.sendTextMessage.mockRejectedValueOnce(new Error('timeout'));
      await expect(service.sendText('sess-1', { chatId: 'test@c.us', text: 'hi' })).rejects.toThrow('timeout');
      expect(release.mock.calls).toEqual([[true]]);
    });

    // Retiring a session settles every admission whose send still holds a subscription. A send that has
    // finished must hold none, or each one leaves a closure in the session's generation for good.
    it('leaves no retire subscription behind once the send settles', async () => {
      await service.sendText('sess-1', { chatId: 'test@c.us', text: 'hi' });
      expect(release).toHaveBeenCalledTimes(1);

      sessionWriteScope.closeSessionWrites(repository, 'sess-1').release();

      expect(release).toHaveBeenCalledTimes(1);
    });
  });

  describe('write scopes', () => {
    afterEach(() => jest.restoreAllMocks());

    const closeSpies = () => {
      const closes: jest.SpyInstance[] = [];
      jest.spyOn(sessionWriteScope, 'captureSessionWrites').mockImplementation((...args) => {
        const scope = realCaptureSessionWrites(...args);
        closes.push(jest.spyOn(scope, 'close'));
        return scope;
      });
      return closes;
    };

    // Left open, a scope keeps its session's write state from ever being released.
    it('closes the scope a direct row save captures for itself', async () => {
      const closes = closeSpies();

      await service.saveOutgoingMessage('sess-1', { chatId: 'test@c.us', type: 'text', body: 'x' });

      expect(closes).toHaveLength(1);
      expect(closes[0]).toHaveBeenCalled();
    });

    it.each([
      ['succeeds', () => undefined],
      [
        'is refused by the engine',
        () => mockEngine.sendTextMessage.mockRejectedValueOnce(new BadRequestException('refused')),
      ],
    ])('closes the scope of a send that %s', async (_outcome, arrange) => {
      const closes = closeSpies();
      arrange();

      await service.sendText('sess-1', { chatId: 'test@c.us', text: 'hi' }).catch(() => undefined);

      expect(closes).toHaveLength(1);
      expect(closes[0]).toHaveBeenCalled();
    });
  });

  // ── buildMediaInput (via sendImage) ───────────────────────────────

  describe('buildMediaInput validation', () => {
    // A plugin send and a message:sending rewrite never pass the DTO, and both engines decode anything
    // that is not an http(s) URL as base64.
    it('refuses a url that is not absolute http(s), including one a hook rewrote', async () => {
      await expect(service.sendImage('sess-1', { chatId: 'test@c.us', url: '/files/x.png' })).rejects.toThrow(
        'url must be an absolute http(s) URL',
      );
      (hookManager.execute as jest.Mock).mockResolvedValueOnce({
        continue: true,
        data: { sessionId: 'sess-1', type: 'image', input: { chatId: 'test@c.us', url: 's3://bucket/key' } },
      });
      await expect(service.sendImage('sess-1', { chatId: 'test@c.us', url: 'https://e.com/i.jpg' })).rejects.toThrow(
        'url must be an absolute http(s) URL',
      );
      expect(mockEngine.sendImageMessage).not.toHaveBeenCalled();
    });

    it('should throw when neither url nor base64 is provided', async () => {
      await expect(service.sendImage('sess-1', { chatId: 'test@c.us' })).rejects.toThrow(
        'Either url or base64 must be provided',
      );
    });

    it('should throw when base64 is provided without mimetype', async () => {
      await expect(
        service.sendImage('sess-1', {
          chatId: 'test@c.us',
          base64: 'data...',
        }),
      ).rejects.toThrow('mimetype is required when using base64 data');
    });

    it('prefers base64 over url when both are provided (#670)', async () => {
      // When both are sent, base64 is the explicit local payload and must win over `url` — otherwise
      // a stale `url` is fetched and silently shadows the image. This aligns the send selection with
      // the base64-first persisted metadata and the `@ValidateIf((o) => !o.base64)` intent on `url`.
      await service.sendImage('sess-1', {
        chatId: '628123456789@c.us',
        url: 'https://example.com/img.jpg',
        base64: 'iVBORw0KGgoAAAAN...',
        mimetype: 'image/png',
      });

      expect(mockEngine.sendImageMessage).toHaveBeenCalledWith(
        '628123456789@c.us',
        expect.objectContaining({ data: 'iVBORw0KGgoAAAAN...' }),
      );
      expect(mockEngine.sendImageMessage).not.toHaveBeenCalledWith(
        '628123456789@c.us',
        expect.objectContaining({ data: 'https://example.com/img.jpg' }),
      );
    });

    it('strips a data-URI prefix before passing base64 bytes to the engine', async () => {
      await service.sendImage('sess-1', {
        chatId: '628123456789@c.us',
        base64: 'data:image/png;base64,QUJD',
        mimetype: 'image/png',
      });

      expect(mockEngine.sendImageMessage).toHaveBeenCalledWith(
        '628123456789@c.us',
        expect.objectContaining({ data: 'QUJD' }),
      );
    });

    it('rejects a data URI with no encoded payload', async () => {
      await expect(
        service.sendImage('sess-1', {
          chatId: '628123456789@c.us',
          base64: 'data:image/png;base64,',
          mimetype: 'image/png',
        }),
      ).rejects.toThrow('Either url or base64 must be provided');
      expect(mockEngine.sendImageMessage).not.toHaveBeenCalled();
    });
  });

  /**
   * The empty id is the engine's "sent, but I couldn't read the id back" signal (#757). It has to reach
   * the DB as NULL: UQ_messages_sessionId_waMessageId is NOT partial, so '' collides with the next
   * id-less send in the same session, while NULLs stay exempt. In the bulk path that violation is
   * swallowed into a warning, so the row would vanish with nothing surfacing.
   */
  describe('saveOutgoingMessage id normalization (#757)', () => {
    it('stores an empty engine id as NULL rather than an empty string', async () => {
      await service.saveOutgoingMessage('sess-1', { waMessageId: '', chatId: '621@c.us', type: 'text' });

      expect(repository.create).toHaveBeenCalledWith(expect.objectContaining({ waMessageId: undefined }));
    });

    it('leaves a real id untouched', async () => {
      await service.saveOutgoingMessage('sess-1', {
        waMessageId: 'true_621@c.us_ABC',
        chatId: '621@c.us',
        type: 'text',
      });

      expect(repository.create).toHaveBeenCalledWith(expect.objectContaining({ waMessageId: 'true_621@c.us_ABC' }));
    });
  });

  // The bulk path persists AFTER the send with the engine id already known, so it races the own-send
  // echo on UNIQUE(sessionId, waMessageId). Losing that race used to drop the batch's media payload.
  describe('saveOutgoingMessage vs the own-send echo (dedup race)', () => {
    const uniqueViolation = new Error('UNIQUE constraint failed: messages.sessionId, messages.waMessageId');
    const bulkRow = {
      waMessageId: 'wa-bulk-1',
      chatId: '621@c.us',
      type: 'image',
      status: MessageStatus.SENT,
      timestamp: 1706868000,
      metadata: { media: { mimetype: 'image/png', data: 'QUJD', filename: 'a.png' } },
    };

    it('merges the media payload onto the echo row instead of losing it', async () => {
      (repository.save as jest.Mock).mockRejectedValueOnce(uniqueViolation);
      (repository.findOne as jest.Mock).mockResolvedValue({ id: 'echo-row', ...bulkRow });

      const saved = await service.saveOutgoingMessage('sess-1', bulkRow);

      expect(repository.update).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 'sess-1', waMessageId: 'wa-bulk-1' }),
        expect.objectContaining({
          metadata: bulkRow.metadata,
        }),
      );
      const [, bulkPatch] = (repository.update as jest.Mock).mock.calls[0] as [unknown, object];
      expect(bulkPatch).not.toHaveProperty('status');
      expect(saved).toEqual(expect.objectContaining({ id: 'echo-row' }));
    });

    it('does not overwrite the echo row’s downloaded bytes with a URL pointer', async () => {
      // A wwjs echo carries the media it downloaded; a URL-based send carries only the URL string.
      // Merging ours over theirs would discard bytes the gateway already holds — and leave a row
      // the archive cannot use.
      (repository.save as jest.Mock).mockRejectedValueOnce(uniqueViolation);
      (repository.findOne as jest.Mock).mockResolvedValueOnce({ id: 'echo-row' });

      await service.saveOutgoingMessage('sess-1', {
        ...bulkRow,
        metadata: { media: { mimetype: 'image/png', data: 'https://example.com/cat.png' } },
      });

      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
      const patch = (repository.update as jest.Mock).mock.calls[0]?.[1] as Record<string, unknown>;
      expect(patch).not.toHaveProperty('metadata');
    });

    it('leaves the echo row metadata alone when this write carries none', async () => {
      (repository.save as jest.Mock).mockRejectedValueOnce(uniqueViolation);
      (repository.findOne as jest.Mock).mockResolvedValueOnce({ id: 'echo-row' });

      await service.saveOutgoingMessage('sess-1', { ...bulkRow, type: 'text', metadata: undefined });

      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
      const patch = (repository.update as jest.Mock).mock.calls[0]?.[1] as Record<string, unknown>;
      expect(patch).not.toHaveProperty('metadata');
    });

    it('rethrows a transient (non-unique) persist error', async () => {
      (repository.save as jest.Mock).mockRejectedValueOnce(new Error('SQLITE_BUSY: database is locked'));

      await expect(service.saveOutgoingMessage('sess-1', bulkRow)).rejects.toThrow('SQLITE_BUSY');
      expect(repository.update).not.toHaveBeenCalled();
    });

    it('rethrows when there is no engine id to merge onto', async () => {
      (repository.save as jest.Mock).mockRejectedValueOnce(uniqueViolation);

      await expect(service.saveOutgoingMessage('sess-1', { chatId: '621@c.us', type: 'text' })).rejects.toThrow(
        uniqueViolation,
      );
      expect(repository.update).not.toHaveBeenCalled();
    });
  });

  describe('persistSentState vs the own-send echo (dedup race)', () => {
    it("keeps the sent media row as the echo row's twin when merging onto the echo fails", async () => {
      (repository.update as jest.Mock)
        .mockRejectedValueOnce(new Error('UNIQUE constraint failed: messages.sessionId, messages.waMessageId'))
        .mockResolvedValueOnce({ affected: 1 }) // the row kept as the twin
        .mockRejectedValueOnce(new Error('SQLITE_BUSY')); // the metadata merge onto the echo row
      (repository.findOne as jest.Mock).mockResolvedValue({ id: 'echo-row', metadata: {} });

      const result = await service.sendImage('sess-1', { chatId: '621@c.us', base64: 'QUJD', mimetype: 'image/png' });

      expect(result.messageId).toBe('wa-msg-1');
      expect(mockEngine.sendImageMessage).toHaveBeenCalledTimes(1);
      expect(repository.delete).not.toHaveBeenCalled();
      expect(repository.update).toHaveBeenCalledWith(
        { id: 'msg-uuid-1', status: MessageStatus.PENDING },
        { status: MessageStatus.SENT, timestamp: 1706868000, echoOf: 'wa-msg-1' },
      );
    });

    // The pending reaper failed the row while the upload ran, which dropped its payload: the retained row is the one
    // that is FAILED, and it has to get the payload back from the copy this send still holds.
    it('keeps a row the pending reaper failed first as the twin, payload included, when merging onto the echo fails', async () => {
      (repository.update as jest.Mock)
        .mockResolvedValueOnce({ affected: 0 }) // the SENT write guarded on PENDING: the row is FAILED now
        .mockRejectedValueOnce(new Error('UNIQUE constraint failed: messages.sessionId, messages.waMessageId')) // the rewrite meets the echo's id
        .mockResolvedValueOnce({ affected: 1 }) // the FAILED row kept as the twin
        .mockRejectedValueOnce(new Error('SQLITE_BUSY')); // the metadata merge onto the echo row
      (repository.findOne as jest.Mock).mockResolvedValue({ id: 'echo-row', metadata: {} });

      const result = await service.sendImage('sess-1', { chatId: '621@c.us', base64: 'QUJD', mimetype: 'image/png' });

      expect(result.messageId).toBe('wa-msg-1');
      expect(repository.delete).not.toHaveBeenCalled();
      const update = repository.update as jest.Mock<unknown, [unknown, Record<string, unknown>]>;
      const [where, patch] = update.mock.calls[2] ?? [];
      expect(where).toEqual({ id: 'msg-uuid-1', status: MessageStatus.FAILED });
      expect(patch).toMatchObject({ status: MessageStatus.SENT, timestamp: 1706868000, echoOf: 'wa-msg-1' });
      expect(patch).toMatchObject({ metadata: { media: { data: 'QUJD' } } });
      expect(patch).not.toHaveProperty('waMessageId');
    });

    // The reaper can also fail the row after this send's first write found it PENDING and met the echo's id, before it
    // is kept as the twin. The write guarded on PENDING then matches nothing and the row is recovered the same way.
    it('keeps a row the pending reaper failed after the SENT write met the echo id as the twin, payload included', async () => {
      (repository.update as jest.Mock)
        .mockRejectedValueOnce(new Error('UNIQUE constraint failed: messages.sessionId, messages.waMessageId'))
        .mockResolvedValueOnce({ affected: 0 }) // the twin write guarded on PENDING: the row is FAILED by now
        .mockResolvedValueOnce({ affected: 1 }) // the FAILED row kept as the twin
        .mockRejectedValueOnce(new Error('SQLITE_BUSY')); // the metadata merge onto the echo row
      (repository.findOne as jest.Mock).mockResolvedValue({ id: 'echo-row', metadata: {} });

      const result = await service.sendImage('sess-1', { chatId: '621@c.us', base64: 'QUJD', mimetype: 'image/png' });

      expect(result.messageId).toBe('wa-msg-1');
      expect(repository.delete).not.toHaveBeenCalled();
      const update = repository.update as jest.Mock<unknown, [unknown, Record<string, unknown>]>;
      const [pendingWhere, pendingPatch] = update.mock.calls[1] ?? [];
      expect(pendingWhere).toEqual({ id: 'msg-uuid-1', status: MessageStatus.PENDING });
      expect(pendingPatch).toEqual({ status: MessageStatus.SENT, timestamp: 1706868000, echoOf: 'wa-msg-1' });
      const [where, patch] = update.mock.calls[2] ?? [];
      expect(where).toEqual({ id: 'msg-uuid-1', status: MessageStatus.FAILED });
      expect(patch).toMatchObject({ status: MessageStatus.SENT, timestamp: 1706868000, echoOf: 'wa-msg-1' });
      expect(patch).toMatchObject({ metadata: { media: { data: 'QUJD' } } });
      expect(patch).not.toHaveProperty('waMessageId');
    });

    it('merges state onto the echo row, then drops the redundant PENDING row', async () => {
      // The engine's message_create echo won the insert race, so the SENT-state update
      // collides on UNIQUE(sessionId, waMessageId). The echo row carries only what the engine reported
      // — for a Baileys API send, a media-less marker — so the merge must land status/timestamp/metadata
      // on it BEFORE the placeholder is deleted, or the payload is lost. The send still succeeds.
      (repository.update as jest.Mock).mockRejectedValueOnce(
        new Error('UNIQUE constraint failed: messages.sessionId, messages.waMessageId'),
      );
      (repository.findOne as jest.Mock).mockResolvedValue({ id: 'echo-row', metadata: {} });

      const result = await service.sendText('sess-1', { chatId: '621@c.us', text: 'hi' });

      expect(result.messageId).toBe('wa-msg-1'); // send reported success
      expect(repository.update).toHaveBeenCalledWith(
        { sessionId: 'sess-1', waMessageId: 'wa-msg-1' },
        expect.objectContaining({ timestamp: 1706868000 }),
      );
      /**
       * The delivery state is not in that patch, and that is the point.
       *
       * The row it merges onto is the own-send echo's, inserted SENT, and the ack path advances it
       * forward-only. This merge could only ever write PENDING or SENT, so it was never an upgrade:
       * when a `delivered` ack won the race, writing SENT here dragged the row back and the
       * dashboard showed one tick for a message the recipient already had.
       */
      const [, sentPatch] = (repository.update as jest.Mock).mock.calls[3] as [unknown, object];
      expect(sentPatch).toHaveProperty('timestamp');
      expect(sentPatch).not.toHaveProperty('status');
      expect(repository.delete).toHaveBeenCalledWith({ id: 'msg-uuid-1', echoOf: 'wa-msg-1' });
    });

    it('merges the media payload onto the echo row for a media send (no data loss after reload)', async () => {
      (repository.update as jest.Mock).mockRejectedValueOnce(
        new Error('UNIQUE constraint failed: messages.sessionId, messages.waMessageId'),
      );
      (repository.findOne as jest.Mock).mockResolvedValue({ id: 'echo-row', metadata: {} });

      await service.sendImage('sess-1', { chatId: '621@c.us', base64: 'QUJD', mimetype: 'image/png' });

      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
      const patch = (repository.update as jest.Mock).mock.calls[3]?.[1] as Record<string, unknown> | undefined;
      expect((patch?.metadata as { media?: { data?: string } } | undefined)?.media?.data).toBe('QUJD');
      expect(repository.delete).toHaveBeenCalledWith({ id: 'msg-uuid-1', echoOf: 'wa-msg-1' });
    });

    it('keeps the echo row’s downloaded bytes rather than merging a URL pointer over them', async () => {
      (repository.update as jest.Mock).mockRejectedValueOnce(
        new Error('UNIQUE constraint failed: messages.sessionId, messages.waMessageId'),
      );

      await service.sendImage('sess-1', { chatId: '621@c.us', url: 'https://example.com/cat.png' });

      const patches = (repository.update as jest.Mock).mock.calls.map(([, patch]: unknown[]) => patch);
      expect(patches.length).toBeGreaterThan(2);
      for (const patch of patches) expect(patch).not.toHaveProperty('metadata');
    });

    it('does NOT delete anything on a transient (non-unique) persist error', async () => {
      (repository.update as jest.Mock).mockRejectedValueOnce(new Error('SQLITE_BUSY: database is locked'));

      const result = await service.sendText('sess-1', { chatId: '621@c.us', text: 'hi' });

      expect(result.messageId).toBe('wa-msg-1'); // transient persist faults never fail the send
      expect(repository.delete).not.toHaveBeenCalled();
    });
  });

  // The own-send echo of a Baileys API send carries a media-less marker. When the REST writer then
  // loses the race for the same waMessageId, the bytes it sent must replace that marker: merged in the
  // opposite order the marker survives, the sent bytes are lost, and a single send deletes the only
  // row that held them. The merge itself runs against a real table, since the mocks above hand back
  // an echo row whose metadata already equals the incoming one.
  describe('inline media against an own-send echo row (real database)', () => {
    let ds: DataSource;
    let rows: Repository<Message>;
    let real: MessageSendService;
    const media = { mimetype: 'image/png', data: 'QUJD' };

    beforeEach(async () => {
      ds = new DataSource({ type: 'better-sqlite3', database: ':memory:', entities: [Message], synchronize: true });
      await ds.initialize();
      rows = ds.getRepository(Message);
      real = new MessageSendService(
        rows,
        sessionService as unknown as SessionService,
        engines,
        hookManager as HookManager,
        templateService as unknown as TemplateService,
        inertPacing(),
      );
      await rows.insert({
        id: randomUUID(),
        sessionId: 'sess-1',
        waMessageId: 'wa-msg-1',
        chatId: '621@c.us',
        from: '628123456789',
        to: '621@c.us',
        type: 'image',
        direction: MessageDirection.OUTGOING,
        status: MessageStatus.SENT,
        metadata: { media: { mimetype: 'image/png', omitted: true, sizeBytes: 3 } },
      });
    });

    afterEach(async () => {
      await ds.destroy();
    });

    it('replaces the echo marker with the bytes of a single send', async () => {
      await real.sendImage('sess-1', { chatId: '621@c.us', base64: media.data, mimetype: media.mimetype });

      // One row is left: the echo's, now carrying the bytes. The row count shows the unique index
      // collided, which is what routes the write through the merge.
      const stored = await rows.find();
      expect(stored).toHaveLength(1);
      expect(stored[0].metadata).toEqual({ media });
    });

    it('replaces the echo marker with the bytes of a bulk item', async () => {
      await real.saveOutgoingMessage('sess-1', {
        waMessageId: 'wa-msg-1',
        chatId: '621@c.us',
        type: 'image',
        status: MessageStatus.SENT,
        timestamp: 1706868000,
        metadata: { media },
      });

      const stored = await rows.find();
      expect(stored).toHaveLength(1);
      expect(stored[0].metadata).toEqual({ media });
    });
  });

  // The pending reaper fails and strips an outgoing PENDING row once it is older than its grace window,
  // whether or not the engine has answered yet. A send that outlives the window still ends SENT, and the
  // write that says so has to put back what the reaper removed.
  describe('a send that outlives the pending reaper grace window (real database)', () => {
    let ds: DataSource;
    let rows: Repository<Message>;
    let real: MessageSendService;
    let reaper: PendingMessageReaperService;
    // A clock a minute ahead makes the row old enough at once, however fast the test runs.
    const sweep = () => reaper.sweep({ intervalMs: 0, graceMs: 0, batchSize: 50 }, new Date(Date.now() + 60_000));

    beforeEach(async () => {
      ds = new DataSource({ type: 'better-sqlite3', database: ':memory:', entities: [Message], synchronize: true });
      await ds.initialize();
      rows = ds.getRepository(Message);
      reaper = new PendingMessageReaperService(rows, hookManager as HookManager);
      real = new MessageSendService(
        rows,
        sessionService as unknown as SessionService,
        engines,
        hookManager as HookManager,
        templateService as unknown as TemplateService,
        inertPacing(),
      );
    });

    afterEach(async () => {
      await ds.destroy();
    });

    it('stores the media payload of an image the reaper had already failed', async () => {
      let swept: PendingMessageReaperStats | undefined;
      mockEngine.sendImageMessage.mockImplementationOnce(async () => {
        swept = await sweep();
        return mockEngineResult;
      });

      await real.sendImage('sess-1', { chatId: '621@c.us', base64: 'QUJD', mimetype: 'image/png' });

      expect(swept).toMatchObject({ reaped: 1 });
      const stored = await rows.find();
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({ status: MessageStatus.SENT, waMessageId: 'wa-msg-1' });
      expect(stored[0].metadata).toEqual({ media: { mimetype: 'image/png', data: 'QUJD' } });
    });

    it('leaves no reaper marker on a text message that was delivered', async () => {
      let swept: PendingMessageReaperStats | undefined;
      mockEngine.sendTextMessage.mockImplementationOnce(async () => {
        swept = await sweep();
        return mockEngineResult;
      });

      await real.sendText('sess-1', { chatId: '621@c.us', text: 'hi' });

      expect(swept).toMatchObject({ reaped: 1 });
      const [row] = await rows.find();
      expect(row.status).toBe(MessageStatus.SENT);
      expect(row.metadata ?? {}).not.toHaveProperty('reapedAt');
    });
  });

  // ── outbound archiving (CHAT_MEDIA_ARCHIVE_OUTBOUND) ─────────────

  describe('archiving media this account sent', () => {
    const withFlag = (archiveOutbound: boolean, archive: { archive: jest.Mock }): MessageSendService =>
      new MessageSendService(
        repository as Repository<Message>,
        sessionService as unknown as SessionService,
        engines,
        hookManager as HookManager,
        templateService as unknown as TemplateService,
        inertPacing(),
        {
          get: (key: string, fallback?: unknown) => (key === 'chatMedia.archiveOutbound' ? archiveOutbound : fallback),
        } as never,
        archive as never,
      );

    it('archives a SENT outbound row when the flag is on', async () => {
      const archive = { archive: jest.fn().mockResolvedValue('chat-media/k') };
      const svc = withFlag(true, archive);

      await svc.saveOutgoingMessage('sess-1', {
        waMessageId: 'wa-1',
        chatId: '621@c.us',
        type: 'image',
        status: MessageStatus.SENT,
        metadata: { media: { mimetype: 'image/png', data: 'QUJD' } },
      });

      expect(archive.archive).toHaveBeenCalledWith(expect.objectContaining({ waMessageId: 'wa-1' }));
    });

    it('archives nothing while the flag is off', async () => {
      const archive = { archive: jest.fn() };
      const svc = withFlag(false, archive);

      await svc.saveOutgoingMessage('sess-1', {
        waMessageId: 'wa-1',
        chatId: '621@c.us',
        type: 'image',
        status: MessageStatus.SENT,
        metadata: { media: { mimetype: 'image/png', data: 'QUJD' } },
      });

      expect(archive.archive).not.toHaveBeenCalled();
    });

    it('archives nothing for a SENT update that matched no row, whose row went with its session', async () => {
      const archive = { archive: jest.fn() };
      const svc = withFlag(true, archive);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 0 });

      await svc.sendImage('sess-1', { chatId: '621@c.us', base64: 'QUJD', mimetype: 'image/png' });

      expect(archive.archive).not.toHaveBeenCalled();
    });

    it('never archives a PENDING row — the merge may delete it and the reaper may rewrite it', async () => {
      const archive = { archive: jest.fn() };
      const svc = withFlag(true, archive);

      await svc.saveOutgoingMessage('sess-1', {
        chatId: '621@c.us',
        type: 'image',
        metadata: { media: { mimetype: 'image/png', data: 'QUJD' } },
      });

      expect(archive.archive).not.toHaveBeenCalled();
    });

    it('never archives a FAILED row', async () => {
      const archive = { archive: jest.fn() };
      const svc = withFlag(true, archive);

      await svc.saveOutgoingMessage('sess-1', {
        waMessageId: 'wa-failed',
        chatId: '621@c.us',
        type: 'image',
        status: MessageStatus.FAILED,
        metadata: { media: { mimetype: 'image/png' } },
      });

      expect(archive.archive).not.toHaveBeenCalled();
    });

    it.each([MessageStatus.DELIVERED, MessageStatus.READ])(
      'archives an outbound row whose merged echo status already reached %s',
      async status => {
        const archive = { archive: jest.fn().mockResolvedValue('chat-media/k') };
        const svc = withFlag(true, archive);

        await svc.saveOutgoingMessage('sess-1', {
          waMessageId: `wa-${status}`,
          chatId: '621@c.us',
          type: 'image',
          status,
          metadata: { media: { mimetype: 'image/png', data: 'QUJD' } },
        });

        expect(archive.archive).toHaveBeenCalledWith(expect.objectContaining({ waMessageId: `wa-${status}`, status }));
      },
    );
  });

  describe('a keyed send whose claim refused the hand-over', () => {
    const claimRefusing = (refusal: Error) =>
      ({
        handOver: jest.fn().mockRejectedValue(refusal),
        release: jest.fn().mockResolvedValue(undefined),
        markFailed: jest.fn().mockResolvedValue(undefined),
        complete: jest.fn().mockResolvedValue(undefined),
      }) as unknown as SendIdempotencyService;

    // The claim can be taken over while pacing holds the send: the hand-over refuses it before the engine.
    it('fails its row at once, and tells no plugin of a send failure it never had', async () => {
      const refusal = new ConflictException('taken over');

      await expect(
        runClaimedSend(claimRefusing(refusal), 'row-1', () =>
          service.sendText('sess-1', { chatId: 'test@c.us', text: 'hi' }),
        ),
      ).rejects.toBe(refusal);

      expect(mockEngine.sendTextMessage).not.toHaveBeenCalled();
      expect(repository.update).toHaveBeenCalledWith(
        { id: 'msg-uuid-1', sessionId: 'sess-1' },
        expect.objectContaining({ status: MessageStatus.FAILED }),
      );
      expect(hookManager.execute).not.toHaveBeenCalledWith('message:failed', expect.anything(), expect.anything());
    });

    it('leaves its row to the pending reaper when the database refuses that write as well', async () => {
      const refusal = new Error('Connection terminated unexpectedly');
      (repository.update as jest.Mock).mockRejectedValue(new Error('Connection terminated unexpectedly'));

      await expect(
        runClaimedSend(claimRefusing(refusal), 'row-1', () =>
          service.sendText('sess-1', { chatId: 'test@c.us', text: 'hi' }),
        ),
      ).rejects.toBe(refusal);

      expect(mockEngine.sendTextMessage).not.toHaveBeenCalled();
    });
  });

  it('marks a template lookup the database refused as raised before anything was sent', async () => {
    const refused = new Error('Connection terminated unexpectedly');
    (templateService.resolve as jest.Mock).mockRejectedValue(refused);

    await expect(service.sendTemplate('sess-1', { chatId: 'test@c.us', templateName: 'greet' })).rejects.toBe(refused);

    expect(provesNothingSent(refused)).toBe(true);
    expect(mockEngine.sendTextMessage).not.toHaveBeenCalled();
  });

  it('surfaces SsrfBlockedError as BadRequestException and provesNothingSent even when failure bookkeeping throws in failSend and failAlbum', async () => {
    const ssrf = new SsrfBlockedError('blocked private IP');
    mockEngine.sendImageMessage.mockRejectedValueOnce(ssrf);
    (repository.update as jest.Mock).mockRejectedValueOnce(new Error('db busy'));

    const singleErr = await service
      .sendImage('sess-1', { chatId: 'test@c.us', url: 'https://example.com/a.png' })
      .catch((e: unknown) => e);
    expect(singleErr).toBeInstanceOf(BadRequestException);
    expect(provesNothingSent(singleErr)).toBe(true);

    // EngineThrottledError is not marked as a post-dispatch engine failure when bookkeeping throws.
    const throttled = new EngineThrottledError('rate limited');
    mockEngine.sendTextMessage.mockRejectedValueOnce(throttled);
    (repository.update as jest.Mock).mockRejectedValueOnce(new Error('db busy'));
    const throttledErr = await service.sendText('sess-1', { chatId: 'test@c.us', text: 'hi' }).catch((e: unknown) => e);
    expect(throttledErr).toBe(throttled);
    expect(sendFailureProvesNothingSent(throttledErr)).toBe(true);

    // Album failure path (failAlbum) surfaces SsrfBlockedError cleanly without catching it inside the bookkeeping try.
    const albumEngine = mockEngine as unknown as { sendAlbumMessage?: jest.Mock };
    albumEngine.sendAlbumMessage = jest.fn().mockRejectedValueOnce(ssrf);
    (repository.update as jest.Mock).mockRejectedValueOnce(new Error('db busy'));
    try {
      const albumErr = await service
        .sendAlbum('sess-1', {
          chatId: 'test@c.us',
          items: [{ url: 'https://example.com/1.png' }, { url: 'https://example.com/2.png' }],
        })
        .catch((e: unknown) => e);
      expect(albumErr).toBeInstanceOf(BadRequestException);
      expect(provesNothingSent(albumErr)).toBe(true);
    } finally {
      delete albumEngine.sendAlbumMessage;
    }
  });
});

describe('MessageSendService fallback media save beside concurrent writes on SQLite', () => {
  it('does not wrap the line-1007 id-less fallback save in an implicit SQLite transaction that rolls back sibling writes', async () => {
    const ds = await new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [Session, Message],
      synchronize: true,
    }).initialize();
    try {
      await ds.getRepository(Session).save({ id: 'sess-1', name: 'sess-1', status: SessionStatus.READY, config: {} });
      await ds.getRepository(Session).save({ id: 'sessB', name: 'sessB', status: SessionStatus.READY, config: {} });
      const repo = ds.getRepository(Message);
      // Pre-seed echo row so saveOutgoingMessage hits UNIQUE(sessionId, waMessageId).
      await repo.save({
        sessionId: 'sess-1',
        waMessageId: 'wa-dup-1',
        chatId: '621@c.us',
        from: 'me@c.us',
        to: '621@c.us',
        body: '',
        type: 'image',
        direction: MessageDirection.OUTGOING,
        status: MessageStatus.SENT,
      });

      const svc = new MessageSendService(
        repo,
        { findOne: jest.fn().mockResolvedValue({ phone: '621' }) } as never,
        new EngineRegistry(),
        { execute: jest.fn((_e: unknown, d: unknown) => Promise.resolve({ continue: true, data: d })) } as never,
        {} as never,
        inertPacing(),
        { get: (_k: string, d?: unknown) => d } as never,
      );

      // Force mergeSentMetadata path to throw so line 1006-1008 fallback save executes.
      jest.spyOn(repo, 'findOne').mockRejectedValueOnce(new Error('echo read busy'));

      let triggerSibling = false;
      let beside = Promise.resolve();
      const origInsert = ds.getRepository(Message).insert.bind(repo);
      void origInsert;
      ds.subscribers.push({
        listenTo: () => Message,
        beforeInsert: event => {
          if (event.entity && (event.entity as Message).waMessageId === undefined) {
            triggerSibling = true;
            beside = (async () => {
              await ds.getRepository(Session).update('sessB', { status: SessionStatus.FAILED });
            })();
            throw new Error('abort fallback save');
          }
        },
      });

      await expect(
        svc.saveOutgoingMessage('sess-1', {
          waMessageId: 'wa-dup-1',
          chatId: '621@c.us',
          type: 'image',
          status: MessageStatus.SENT,
          metadata: { media: { mimetype: 'image/png', data: 'QUJD' } },
        }),
      ).rejects.toThrow('abort fallback save');
      await beside;
      expect(triggerSibling).toBe(true);
      expect((await ds.getRepository(Session).findOneByOrFail({ id: 'sessB' })).status).toBe(SessionStatus.FAILED);
    } finally {
      await ds.destroy();
    }
  });

  it('rerunSentWrite selects echoOf so an already-marked echo-twin row suppresses message:persisted and media archiving', async () => {
    const ds = await new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [Session, Message],
      synchronize: true,
    }).initialize();
    try {
      await ds.getRepository(Session).save({ id: 'sess-1', name: 'sess-1', status: SessionStatus.READY, config: {} });
      const repo = ds.getRepository(Message);

      // Doomed echo-twin row (already SENT with echoOf set; neither PENDING nor FAILED update will match it).
      const twin = await repo.save({
        sessionId: 'sess-1',
        chatId: '621@c.us',
        from: 'me@c.us',
        to: '621@c.us',
        body: 'caption',
        type: 'image',
        direction: MessageDirection.OUTGOING,
        status: MessageStatus.SENT,
        echoOf: 'wa-echo-1',
        metadata: { media: { mimetype: 'image/png', data: 'QUJD' } },
      });

      // Normal already-SENT row (echoOf is null; should still emit message:persisted and archive media).
      const normal = await repo.save({
        sessionId: 'sess-1',
        waMessageId: 'wa-normal-1',
        chatId: '621@c.us',
        from: 'me@c.us',
        to: '621@c.us',
        body: 'caption',
        type: 'image',
        direction: MessageDirection.OUTGOING,
        status: MessageStatus.SENT,
        echoOf: null,
        metadata: { media: { mimetype: 'image/png', data: 'QUJD' } },
      });

      const execute = jest.fn().mockResolvedValue({ continue: true, data: {} });
      const archive = jest.fn().mockResolvedValue(undefined);
      const svc = new MessageSendService(
        repo,
        { findOne: jest.fn().mockResolvedValue({ phone: '621' }) } as never,
        new EngineRegistry(),
        { execute } as never,
        {} as never,
        inertPacing(),
        { get: (k: string, d?: unknown) => (k === 'chatMedia.archiveOutbound' ? true : d) } as never,
        { archive } as never,
      );

      await expect(
        svc.rerunSentWrite(
          {
            kind: 'update',
            sessionId: 'sess-1',
            rowId: twin.id,
            result: { id: 'wa-echo-1', timestamp: 1_700_000_000 },
            changed: {},
          },
          Date.now(),
        ),
      ).resolves.toBe(true);

      expect(execute).not.toHaveBeenCalled();
      expect(archive).not.toHaveBeenCalled();

      await expect(
        svc.rerunSentWrite(
          {
            kind: 'update',
            sessionId: 'sess-1',
            rowId: normal.id,
            result: { id: 'wa-normal-1', timestamp: 1_700_000_000 },
            changed: {},
          },
          Date.now(),
        ),
      ).resolves.toBe(true);

      expect(execute).toHaveBeenCalledTimes(1);
      const [hookEvent, hookData, hookCtx] = execute.mock.calls[0] as [
        string,
        { sessionId: string; message: Record<string, unknown> },
        { sessionId: string; source: string },
      ];
      expect(hookEvent).toBe('message:persisted');
      expect(hookData.sessionId).toBe('sess-1');
      expect(hookData.message.id).toBe(normal.id);
      expect(hookData.message).not.toHaveProperty('echoOf');
      expect(hookCtx).toEqual({ sessionId: 'sess-1', source: 'MessageService' });
      expect(archive).toHaveBeenCalledTimes(1);
    } finally {
      await ds.destroy();
    }
  });
});
