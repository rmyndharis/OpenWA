import {
  API_KEY_CAPABILITIES,
  ApiKeyCapability,
  apiKeyDeniedCapabilities,
  eventCapabilities,
  hasBlockedCapabilities,
  isCapabilityDenied,
  isEventDenied,
  normalizeDeniedCapabilities,
} from './api-key-permissions';

describe('normalizeDeniedCapabilities', () => {
  it.each([null, undefined, [], ['   '], [''], ['not-a-capability'], ['42']])('reads %p as nothing blocked', value => {
    expect(normalizeDeniedCapabilities(value)).toBeNull();
  });

  it('keeps known capabilities in the order given, trimmed and deduplicated', () => {
    expect(
      normalizeDeniedCapabilities([
        ApiKeyCapability.MESSAGES_SEND,
        ' messages:read ',
        ApiKeyCapability.MESSAGES_SEND,
        'bogus',
      ]),
    ).toEqual([ApiKeyCapability.MESSAGES_SEND, ApiKeyCapability.MESSAGES_READ]);
  });

  it('drops an entry written by a release this build does not know', () => {
    // It would block nothing (enforcement is a membership test) but would read back as if it meant
    // something, so a write through this build must not preserve it.
    expect(normalizeDeniedCapabilities(['messages:future', ApiKeyCapability.CONTACTS_READ])).toEqual([
      ApiKeyCapability.CONTACTS_READ,
    ]);
  });

  it('publishes every enum member exactly once', () => {
    expect(new Set(API_KEY_CAPABILITIES).size).toBe(API_KEY_CAPABILITIES.length);
    expect(API_KEY_CAPABILITIES).toEqual(Object.values(ApiKeyCapability));
  });
});

describe('blocklist predicates', () => {
  it('treats NULL, empty and blank lists as nothing blocked', () => {
    for (const deniedPermissions of [null, [], [' ']] as Array<ApiKeyCapability[] | null>) {
      expect(hasBlockedCapabilities({ deniedPermissions })).toBe(false);
      expect(apiKeyDeniedCapabilities({ deniedPermissions })).toEqual([]);
      expect(isCapabilityDenied({ deniedPermissions }, ApiKeyCapability.MESSAGES_READ)).toBe(false);
    }
  });

  it.each([[['bogus']], [['Messages:Read']], [['messages:future', ApiKeyCapability.CONTACTS_READ]]])(
    'blocks every capability when a stored list holds a name it does not know: %p',
    stored => {
      const key = { deniedPermissions: stored as ApiKeyCapability[] };
      expect(hasBlockedCapabilities(key)).toBe(true);
      for (const capability of [ApiKeyCapability.APIKEYS_MANAGE, ApiKeyCapability.EVENTS_READ]) {
        expect(isCapabilityDenied(key, capability)).toBe(true);
      }
    },
  );

  it('denies only the listed capability', () => {
    const key = { deniedPermissions: [ApiKeyCapability.MESSAGES_READ] };
    expect(hasBlockedCapabilities(key)).toBe(true);
    expect(isCapabilityDenied(key, ApiKeyCapability.MESSAGES_READ)).toBe(true);
    expect(isCapabilityDenied(key, ApiKeyCapability.MESSAGES_SEND)).toBe(false);
  });
});

describe('event capabilities', () => {
  it('reads a chat update as chat-list data, like presence', () => {
    expect(eventCapabilities('chat.update')).toEqual([ApiKeyCapability.CHATS_READ]);
    expect(isEventDenied({ deniedPermissions: [ApiKeyCapability.CHATS_READ] }, 'chat.update')).toBe(true);
    expect(isEventDenied({ deniedPermissions: [ApiKeyCapability.MESSAGES_READ] }, 'chat.update')).toBe(false);
  });
});
