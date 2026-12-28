import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  SendInteractiveMessageDto,
  SEND_INTERACTIVE_BODY_EXAMPLES,
  normalizeInteractiveButtons,
} from './send-interactive.dto';

describe('SendInteractiveMessageDto', () => {
  const chatId = '212600000000@c.us';
  const body = { chatId, text: 'Your code: DEMO123' };
  const reply = { type: 'quick_reply', text: 'Confirm', id: 'confirmation' };
  const copy = { type: 'cta_copy', text: 'Copy code', code: 'DEMO123' };
  const url = { type: 'cta_url', text: 'Open', url: 'https://example.com/appointment' };
  const check = (input: unknown) =>
    validate(plainToInstance(SendInteractiveMessageDto, input, { enableImplicitConversion: true }), {
      whitelist: true,
      forbidNonWhitelisted: true,
    });

  it.each(Object.values(SEND_INTERACTIVE_BODY_EXAMPLES))('validates the documented examples', async example => {
    expect(await check(example.value)).toEqual([]);
  });

  it.each(
    [
      [],
      [reply, reply],
      [copy, copy],
      [reply, url],
      [{ ...copy, code: 'ABSENT' }],
      [{ ...url, url: 'javascript:alert(1)' }],
      [{ ...url, url: 'https://user:pass@example.com/' }],
      [{ ...reply, url: 'https://example.com/' }],
      [{ ...reply, text: 1 }],
      [{ ...reply, id: 1 }],
      [{ ...copy, code: 123 }],
      [{ ...url, url: 1 }],
      [{ type: 'unknown', text: 'Other' }],
      [{ ...reply, params: { malicious: true } }],
    ].map(buttons => [buttons]),
  )('rejects an invalid button combination %#', async buttons => {
    expect(await check({ ...body, buttons })).not.toEqual([]);
  });

  it('normalizes a safe copy and reply combination', () => {
    expect(normalizeInteractiveButtons(chatId, body.text, [copy, reply])).toEqual([copy, reply]);
    expect(() => normalizeInteractiveButtons('status@broadcast', body.text, [copy])).toThrow('individual chats');
  });
});
