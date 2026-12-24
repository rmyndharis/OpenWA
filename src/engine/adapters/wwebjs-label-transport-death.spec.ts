import type { Client } from 'whatsapp-web.js';
import { WwebjsLabels } from './wwebjs-labels';
import { createLogger } from '../../common/services/logger.service';
import { type WwebjsEngineHost } from './wwebjs-host';
import { EngineTransportError } from '../../common/errors/engine-transport.error';

/**
 * Three label reads had no error handling on the page call at all, so a dead page was both an opaque
 * 500 and a death the session was never told about, and the label write passed one through raw.
 * getChatsByLabel in the same file already made the split, which is why one label read answered 503 and
 * the neighbouring ones 500.
 */
const logger = createLogger('wwebjs-label-transport-death.spec');

describe('label operations distinguish a dead page from an ordinary failure', () => {
  const transportError = new Error('Protocol error (Runtime.callFunctionOn): Target closed');

  function makeLabels(op: string, reject: unknown): { labels: WwebjsLabels; reportIfPageTransportError: jest.Mock } {
    const rejects = (name: string) =>
      op === name ? jest.fn().mockRejectedValue(reject) : jest.fn().mockResolvedValue([]);
    const chat = { getLabels: rejects('getChatLabels') };
    const client = {
      // getLabelById reads the full list: Client.getLabelById throws page-side for an unknown id.
      getLabels:
        op === 'getLabels' || op === 'getLabelById'
          ? jest.fn().mockRejectedValue(reject)
          : jest.fn().mockResolvedValue([]),
      getChatById: jest.fn().mockResolvedValue(chat),
      pupPage: { evaluate: rejects('changeChatLabel') },
    };
    const reportIfPageTransportError = jest.fn();
    const host = {
      ensureReady: jest.fn(),
      getClient: () => client as unknown as Client,
      isPageTransportError: (error: unknown) => error === transportError,
      reportIfPageTransportError,
      logger,
    } as unknown as WwebjsEngineHost;
    return { labels: new WwebjsLabels(host), reportIfPageTransportError };
  }

  // changeChatLabel is private; addLabelToChat is its public entry point.
  const call = (labels: WwebjsLabels, op: string): Promise<unknown> =>
    ({
      getLabels: () => labels.getLabels(),
      getLabelById: () => labels.getLabelById('7'),
      getChatLabels: () => labels.getChatLabels('628123@c.us'),
      changeChatLabel: () => labels.addLabelToChat('628123@c.us', '7'),
    })[op]!();

  const OPS = ['getLabels', 'getLabelById', 'getChatLabels', 'changeChatLabel'];

  it.each(OPS)('%s answers a dead page with the 503 its route documents', async op => {
    const { labels, reportIfPageTransportError } = makeLabels(op, transportError);

    await expect(call(labels, op)).rejects.toThrow(EngineTransportError);
    expect(reportIfPageTransportError).toHaveBeenCalledWith(transportError, op);
  });

  // Negative twin: an ordinary page-side failure must still surface untouched, so the fix cannot
  // simply relabel every failure as a retryable 503.
  it.each(OPS)('%s still propagates an ordinary failure unchanged', async op => {
    const refusal = new Error('Evaluation failed: label not found');
    const { labels, reportIfPageTransportError } = makeLabels(op, refusal);

    await expect(call(labels, op)).rejects.toBe(refusal);
    expect(reportIfPageTransportError).not.toHaveBeenCalled();
  });

  // Client.getLabelById never resolves null for an unknown id (its page code serializes undefined),
  // so the adapter picks from the list; a missing id, or any id on a personal account, is null (404).
  it('getLabelById resolves a listed label and null for an unknown one', async () => {
    const client = { getLabels: jest.fn().mockResolvedValue([{ id: '5', name: 'Paid', hexColor: '#25D366' }]) };
    const host = {
      ensureReady: jest.fn(),
      getClient: () => client as unknown as Client,
      isPageTransportError: () => false,
      reportIfPageTransportError: jest.fn(),
      logger,
    } as unknown as WwebjsEngineHost;
    const labels = new WwebjsLabels(host);

    await expect(labels.getLabelById('5')).resolves.toEqual({ id: '5', name: 'Paid', hexColor: '#25D366' });
    await expect(labels.getLabelById('999')).resolves.toBeNull();
    client.getLabels.mockResolvedValue([]);
    await expect(labels.getLabelById('5')).resolves.toBeNull();
  });

  // Client.getChatById resolves undefined for a chat the page cannot resolve; dereferencing it was a TypeError, a 500.
  it('reads an unresolved chat as unlabelled', async () => {
    const client = { getChatById: jest.fn().mockResolvedValue(undefined) };
    const host = {
      ensureReady: jest.fn(),
      getClient: () => client as unknown as Client,
      isPageTransportError: () => false,
      reportIfPageTransportError: jest.fn(),
      logger,
    } as unknown as WwebjsEngineHost;
    const labels = new WwebjsLabels(host);

    await expect(labels.getChatLabels('628999@c.us')).resolves.toEqual([]);
  });
});
