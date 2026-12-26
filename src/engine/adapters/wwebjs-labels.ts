import { NotFoundException } from '@nestjs/common';
import { type Chat, type Client } from 'whatsapp-web.js';
import { Label, ChatSummary } from '../interfaces/whatsapp-engine.interface';
import { GroupChat, BusinessClient } from '../types/whatsapp-web-js.types';
import { isChannelJid } from '../identity/wa-id';
import { ChatLabelsUnsupportedError } from '../../common/errors/chat-labels-unsupported.error';
import { LabelNotFoundError } from '../../common/errors/label-not-found.error';
import { EngineTransportError } from '../../common/errors/engine-transport.error';
import { EngineNotReadyError } from '../../common/errors/engine-not-ready.error';
import { type WwebjsEngineHost, navigationsSeen, rethrowIfNavigation, withPageWrite } from './wwebjs-host';
import { isProtocolTimeout } from './wwebjs-lifecycle';
import { isPageInvariant, openChat, readChats, summarizeChat } from './wwebjs-chats';
import { type EvaluatePage, changeLabelInPage } from './wwebjs-page-writes';

/** The labels on a chat, read IN-PAGE as window.WWebJS.getChatLabels reads them without refreshing group metadata. */
export async function readLocalChatLabels(chatId: string): Promise<Label[] | null> {
  const w = window as unknown as {
    WWebJS: {
      getChat: (id: string, options: { getAsModel: boolean }) => Promise<{ labels?: string[] } | null>;
      getLabel: (id: string) => Label;
    };
  };
  const chat = await w.WWebJS.getChat(chatId, { getAsModel: false });
  return chat ? (chat.labels || []).map(id => w.WWebJS.getLabel(id)) : null;
}

/** The ids of the chats carrying a label, read IN-PAGE exactly as Client.getChatsByLabelId reads them. */
export function readLabelChatIds(labelId: string): string[] {
  type LabelItem = { parentType: string; parentId: string };
  const w = window as unknown as {
    require: (m: string) => {
      Label: { get: (id: string) => { labelItemCollection: { getModelsArray: () => LabelItem[] } } };
    };
  };
  const items = w.require('WAWebCollections').Label.get(labelId).labelItemCollection.getModelsArray();
  return items.filter(item => item.parentType === 'Chat').map(item => item.parentId);
}

/**
 * Chat-label operations (WhatsApp Business only) extracted from WhatsAppWebJsAdapter. The adapter
 * keeps the public methods as thin forwarders and injects the shared host surface (./wwebjs-host)
 * via closures, so the delegate never touches lifecycle state directly.
 */
export class WwebjsLabels {
  constructor(private readonly host: WwebjsEngineHost) {}

  /** Post-ensureReady client handle. */
  private client(): Client {
    return this.host.getClient();
  }

  async getLabels(): Promise<Label[]> {
    this.host.ensureReady();
    const labels = await withPageWrite(this.host, 'getLabels', () =>
      (this.client() as unknown as BusinessClient).getLabels(),
    );
    if (!labels) {
      return [];
    }

    return labels.map(label => ({
      id: String(label.id),
      name: String(label.name),
      hexColor: String(label.hexColor),
    }));
  }

  /**
   * Every chat carrying a label. Mapped to the neutral ChatSummary here rather than returned raw,
   * for the same reason getChats does it: no whatsapp-web.js type may cross the engine boundary.
   * Entries without a serialized id are skipped rather than failing the whole request.
   */
  async getChatsByLabel(labelId: string): Promise<ChatSummary[]> {
    this.host.ensureReady();
    // The upstream page code dereferences the label without checking it exists, so an unknown id —
    // and every id on a personal (non-Business) account, whose label collection is empty — throws a
    // page-side TypeError that would surface as an opaque 500. A label that is not there is a 404,
    // the same answer getLabelById gives.
    let chats: Awaited<ReturnType<BusinessClient['getChatsByLabelId']>>;
    const since = navigationsSeen(this.host);
    try {
      chats = await (this.client() as unknown as BusinessClient)
        .getChatsByLabelId(labelId)
        .catch((error: unknown) => this.readLabelChatsLocally(labelId, error));
    } catch (error) {
      // A session that went away during the local re-read below is the retryable 409, not a 404.
      if (error instanceof EngineNotReadyError) throw error;
      // Same split the group read makes: a dead page is a 503, not "no such label".
      rethrowIfNavigation(this.host, error, since);
      if (this.host.isPageTransportError(error)) {
        this.host.reportIfPageTransportError(error, 'getChatsByLabel');
        throw new EngineTransportError(`Transport died while listing chats for label ${labelId}`);
      }
      // Nor is a command that outran the protocol budget: no answer is not "no such label".
      if (isProtocolTimeout(error)) {
        throw new EngineTransportError(`WhatsApp Web did not answer the chat list for label ${labelId} in time`);
      }
      this.host.logger.debug('getChatsByLabelId rejected; treating the label as not found', {
        labelId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new LabelNotFoundError(labelId);
    }
    const summaries: ChatSummary[] = [];
    for (const chat of chats ?? []) {
      // The library builds this list via getChatById per label item and yields UNDEFINED entries
      // for chats that no longer resolve (Client.js getChatsByLabelId → ChatFactory) — the whole
      // entry, not just the id, so the optional chain must start at the entry itself.
      const id = chat?.id?._serialized;
      if (!chat || !id) continue;
      summaries.push(summarizeChat(chat, id));
    }
    return summaries;
  }

  /**
   * The library resolves a label's chats through getChatById, so one group whose refresh fails one of
   * WhatsApp Web's own invariants failed the whole list. Re-read them with readChatModels, which serves
   * that group from the metadata the page already holds, as the group list does: as last loaded and
   * without a last message, so its summary has no lastMessageType and no lastMessageFromMe. Any other rejection is
   * rethrown.
   */
  private async readLabelChatsLocally(labelId: string, error: unknown): Promise<Chat[]> {
    if (!isPageInvariant(error)) throw error;
    const page = (
      this.client() as unknown as { pupPage: { evaluate: <T>(fn: (id: string) => T, id: string) => Promise<T> } }
    ).pupPage;
    return readChats(this.host, 'getChatsByLabel', await page.evaluate(readLabelChatIds, labelId));
  }

  async getLabelById(labelId: string): Promise<Label | null> {
    this.host.ensureReady();
    // Client.getLabelById never resolves null: its page code serializes the looked-up label without
    // checking it exists, so an unknown id (every id on a personal account) throws a TypeError that
    // surfaced as a 500. Picking from the full list makes a missing label the documented 404.
    const labels = await withPageWrite(this.host, 'getLabelById', () =>
      (this.client() as unknown as BusinessClient).getLabels(),
    );
    const label = labels?.find(candidate => String(candidate.id) === labelId);
    if (!label) {
      return null;
    }
    return {
      id: String(label.id),
      name: String(label.name),
      hexColor: String(label.hexColor),
    };
  }

  async getChatLabels(chatId: string): Promise<Label[]> {
    this.host.ensureReady();
    if (isChannelJid(chatId)) {
      // A channel resolves to a wwebjs `Channel`, which has no getLabels() and carries no chat labels.
      // Return empty instead of letting the unguarded call throw a TypeError (HTTP 500).
      return [];
    }
    // An unknown chat carries no labels, which is an honest answer for a read.
    const labels = await withPageWrite(this.host, 'getChatLabels', async () => {
      const chat = await openChat(this.host, 'getChatLabels', chatId);
      if (!chat) return null;
      return (chat as unknown as GroupChat)
        .getLabels()
        .then(res => res ?? [])
        .catch(async (error: unknown) => {
          if (!isPageInvariant(error)) throw error;
          const page = (
            this.client() as unknown as { pupPage: { evaluate: <T>(fn: (id: string) => T, id: string) => Promise<T> } }
          ).pupPage;
          return page.evaluate(readLocalChatLabels, chatId);
        });
    });
    return (labels ?? []).map(label => ({
      id: String(label.id),
      name: String(label.name),
      hexColor: String(label.hexColor),
    }));
  }

  async addLabelToChat(chatId: string, labelId: string): Promise<void> {
    this.host.ensureReady();
    await this.changeChatLabel(chatId, labelId, true);
  }

  async removeLabelFromChat(chatId: string, labelId: string): Promise<void> {
    this.host.ensureReady();
    await this.changeChatLabel(chatId, labelId, false);
  }

  /**
   * Labels are a WhatsApp Business feature and a channel carries none, both a 422 rather than an opaque 500. The page is
   * asked for the one label (see {@link changeLabelInPage}), so two changes of one chat cannot undo each other.
   */
  private async changeChatLabel(chatId: string, labelId: string, add: boolean): Promise<void> {
    if (isChannelJid(chatId)) {
      throw new ChatLabelsUnsupportedError('Channels do not support chat labels.');
    }
    const page = (this.client() as unknown as { pupPage: EvaluatePage }).pupPage;
    const answer = await withPageWrite(this.host, 'changeChatLabel', () =>
      page.evaluate(changeLabelInPage, chatId, labelId, add),
    );
    if (answer === 'no-chat') throw new NotFoundException(`Chat ${chatId} does not exist on this session`);
    if (answer === 'personal') throw new ChatLabelsUnsupportedError();
    if (answer === 'no-label') throw new LabelNotFoundError(labelId);
    if (answer === 'failed') {
      throw new EngineTransportError(`WhatsApp Web did not store the label change of chat ${chatId}`);
    }
    this.host.logger.debug(add ? 'Added label to chat' : 'Removed label from chat', { labelId, chatId });
  }
}
