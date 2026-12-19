import { type Chat, type Client } from 'whatsapp-web.js';
import { type EngineEventCallbacks } from '../interfaces/whatsapp-engine.interface';
import { type createLogger } from '../../common/services/logger.service';
import { type SerializedWid, readWid } from '../types/whatsapp-web-js.types';
import { wwebjsMuteExpiration } from './wwebjs-chats';

/** Host surface for {@link registerWwebjsChatEvents}. */
export interface WwebjsChatEventsHost {
  readonly logger: ReturnType<typeof createLogger>;
  /** Live callbacks bag, read per event: initialize() installs it after delegates are built. */
  getCallbacks(): EngineEventCallbacks;
}

/** The page function the mute bridge calls, named apart from every whatsapp-web.js binding. */
export const MUTE_BRIDGE_BINDING = 'openwaOnChatMuteChange';

/** The slice of the Puppeteer page the bridge needs. */
interface BridgePage {
  exposeFunction(name: string, fn: (change: unknown) => void): Promise<void>;
  evaluate(fn: typeof registerMuteListener, binding: string): Promise<unknown>;
}

/**
 * The binding exposed on each page. Puppeteer keeps a binding across navigations and refuses a second one of the same
 * name, so a page is given it once, by whichever ready comes first.
 */
const exposedBridges = new WeakMap<BridgePage, { binding: string; exposed: Promise<void> }>();
/**
 * How many bindings of a page could not be added. Puppeteer takes the name before it asks the browser to add the
 * binding and keeps it when that fails, so the same name is refused from then on: the next one is named afresh.
 */
const failedBridges = new WeakMap<BridgePage, number>();

/**
 * Chat mute and archive changes (consumers emit `chat.update`). An archive comes from the library's `chat_archived`,
 * and a deletion of a muted or archived chat from `chat_removed`, whose chat scripts/patch-wwebjs-chat-removed.js
 * builds from the removed model. A mute has no library event: a listener on WhatsApp Web's Mute collection,
 * registered on every `ready` because a re-inject loads a new document, hands each change to Node through
 * {@link MUTE_BRIDGE_BINDING}. Registered on ready rather than at inject, so the mute state the page loads before then
 * is not reported as changes. Like ./wwebjs-group-events, this file never touches connection-state or lifecycle
 * latches.
 */
export function registerWwebjsChatEvents(client: Client, host: WwebjsChatEventsHost): void {
  client.on('chat_archived', (chat: Chat | undefined, currState: boolean, prevState: boolean) =>
    handleArchive(host, chat, currState, prevState),
  );
  client.on('chat_removed', (chat: Chat | undefined) => handleRemoved(host, chat));
  client.on('ready', () => void installMuteBridge(client, host));
}

/**
 * Runs in the page: hands every change of a chat's mute end to the bridge with the chat's archive flag, once per
 * document. Answers what it found, for the log. The model's id crosses as the page holds it, which `readWid` reads in
 * either of its spellings.
 */
export function registerMuteListener(binding: string): 'registered' | 'present' | 'missing' {
  type Collection = { on?: unknown; get?: (id: unknown) => { archive?: unknown } | undefined };
  const w = window as unknown as Record<string, unknown> & { require?: (name: string) => unknown };
  const flag = `${binding}Registered`;
  if (w[flag]) return 'present';
  let collections: { Mute?: Collection; Chat?: Collection } | undefined;
  try {
    collections = w.require?.('WAWebCollections') as typeof collections;
  } catch {
    return 'missing';
  }
  const mute = collections?.Mute;
  if (!mute || typeof mute.on !== 'function') return 'missing';
  (mute.on as (event: string, listener: (model: { id?: unknown; expiration?: unknown }) => void) => void)(
    'change:expiration',
    model => {
      try {
        const chat = collections?.Chat?.get?.(model.id);
        const deliver = w[binding] as (change: unknown) => Promise<void> | undefined;
        void deliver({
          id: model.id,
          expiration: model.expiration,
          archived: chat ? Boolean(chat.archive) : undefined,
        })?.catch?.(() => undefined);
      } catch {
        // A failing bridge must never throw into WhatsApp Web's own listeners.
      }
    },
  );
  w[flag] = true;
  return 'registered';
}

async function installMuteBridge(client: Client, host: WwebjsChatEventsHost): Promise<void> {
  const page = (client as unknown as { pupPage?: BridgePage | null }).pupPage;
  if (typeof page?.exposeFunction !== 'function' || typeof page.evaluate !== 'function') return;
  try {
    let bridge = exposedBridges.get(page);
    if (!bridge) {
      const failures = failedBridges.get(page) ?? 0;
      const binding = failures === 0 ? MUTE_BRIDGE_BINDING : `${MUTE_BRIDGE_BINDING}${failures}`;
      const exposed = page.exposeFunction(binding, change => handleMuteChange(host, change));
      bridge = { binding, exposed };
      exposedBridges.set(page, bridge);
      // A binding that could not be added is tried again on the next ready, under another name.
      exposed.catch(() => {
        exposedBridges.delete(page);
        failedBridges.set(page, failures + 1);
      });
    }
    await bridge.exposed;
    if ((await page.evaluate(registerMuteListener, bridge.binding)) === 'missing') {
      host.logger.warn(
        'WhatsApp Web has no Mute collection to listen to: chat.update will not report mute changes on this page',
      );
    }
  } catch (error) {
    host.logger.warn('Could not install the mute bridge: chat.update will not report mute changes on this page', {
      error: String(error),
    });
  }
}

/** A mute change as the page hands it over: the end in epoch SECONDS, -1 for no end, 0 for none. */
function handleMuteChange(host: WwebjsChatEventsHost, change: unknown): void {
  try {
    const { id, expiration, archived } = (change ?? {}) as { id?: unknown; expiration?: unknown; archived?: unknown };
    const chatId = readWid(id as SerializedWid | string | undefined);
    // A chat the page does not hold has no archive flag, and the event reports both flags or nothing.
    if (!chatId || typeof expiration !== 'number' || typeof archived !== 'boolean') {
      host.logger.debug('Dropped a mute change without a chat id, an end or an archive flag', { chatId });
      return;
    }
    // As whatsapp-web.js reads Chat.isMuted, which the chat list reports.
    const muted = expiration !== 0;
    const muteExpiration = wwebjsMuteExpiration(muted, expiration);
    host.getCallbacks().onChatUpdate?.({
      chatId,
      muted,
      ...(muteExpiration === undefined ? {} : { muteExpiration }),
      archived,
    });
  } catch (error) {
    host.logger.error('Error processing a mute change', String(error));
  }
}

/** A deleted chat is neither muted nor archived: told when it was either, as the Baileys adapter tells it. */
function handleRemoved(host: WwebjsChatEventsHost, chat: Chat | undefined) {
  try {
    const chatId = readWid(chat?.id);
    if (!chat || !chatId || (!chat.isMuted && !chat.archived)) return;
    host.getCallbacks().onChatUpdate?.({ chatId, muted: false, archived: false });
  } catch (error) {
    host.logger.error('Error processing a chat_removed event', String(error));
  }
}

function handleArchive(host: WwebjsChatEventsHost, chat: Chat | undefined, currState: boolean, prevState: boolean) {
  try {
    // The event reports a boolean: a flag that moves between unset and false is no change.
    if (Boolean(currState) === Boolean(prevState)) return;
    const chatId = readWid(chat?.id);
    if (!chat || !chatId) {
      host.logger.debug('Dropped an archive change whose chat could not be read');
      return;
    }
    const muted = Boolean(chat.isMuted);
    const muteExpiration = wwebjsMuteExpiration(muted, chat.muteExpiration);
    host.getCallbacks().onChatUpdate?.({
      chatId,
      muted,
      ...(muteExpiration === undefined ? {} : { muteExpiration }),
      // From the chat the library read again after the change, as the mute flags are: its events for two quick
      // changes can arrive out of order, and the event's own flag would then report the older one last.
      archived: Boolean(chat.archived ?? currState),
    });
  } catch (error) {
    host.logger.error('Error processing a chat_archived event', String(error));
  }
}
