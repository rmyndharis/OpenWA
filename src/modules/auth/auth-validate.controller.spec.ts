import { AuthValidateController } from './auth-validate.controller';
import { ApiKey, ApiKeyRole } from './entities/api-key.entity';
import { EngineFactory } from '../../engine/engine.factory';
import { API_KEY_CAPABILITIES, ApiKeyCapability, isCapabilityDenied } from './api-key-permissions';

describe('AuthValidateController', () => {
  const engineFactory = { getCurrentEngine: () => 'baileys' } as unknown as EngineFactory;
  const controller = new AuthValidateController(engineFactory);

  const makeKey = (over: Partial<ApiKey> = {}): ApiKey =>
    ({ id: 'k1', role: ApiKeyRole.OPERATOR, isActive: true, allowedIps: null, ...over }) as ApiKey;

  it('reports the guard-validated key as valid, echoing its role and the running engine', () => {
    expect(controller.validate(makeKey({ role: ApiKeyRole.ADMIN }))).toEqual({
      valid: true,
      role: ApiKeyRole.ADMIN,
      engineType: 'baileys',
      scoped: false,
      deniedPermissions: [],
    });
  });

  it('reports a key restricted to selected sessions as scoped', () => {
    // The dashboard gates the unscoped-only stats reads on this, so a scoped admin never sends them.
    expect(controller.validate(makeKey({ role: ApiKeyRole.ADMIN, allowedSessions: ['s1'] }))).toMatchObject({
      valid: true,
      scoped: true,
    });
    expect(controller.validate(makeKey({ allowedSessions: [] }))).toMatchObject({ scoped: false });
  });

  it('reports the engine to an operator key, which cannot read the admin-only infra route', () => {
    // The dashboard needs the engine to gate status compose and the Channels tab for every writer.
    expect(controller.validate(makeKey({ role: ApiKeyRole.OPERATOR }))).toMatchObject({ engineType: 'baileys' });
  });

  it('returns valid:true for an IP-restricted key (no IP-less re-validation false negative)', () => {
    // The global guard already validated this key against the real client IP and attached it.
    // The handler must NOT re-validate without an IP, which previously fail-closed and wrongly
    // reported valid:false for any key carrying an allowedIps restriction.
    const key = makeKey({ allowedIps: ['10.0.0.0/24'] });
    expect(controller.validate(key)).toEqual({
      valid: true,
      role: key.role,
      engineType: 'baileys',
      scoped: false,
      deniedPermissions: [],
    });
  });

  it('reports every capability blocked when the stored list holds a name this release does not know', () => {
    // The guard refuses such a key every capability: a list of only the names it knows reads as a usable key.
    for (const stored of [['messages:future'], ['messages:future', ApiKeyCapability.CONTACTS_READ]]) {
      const key = makeKey({ deniedPermissions: stored as ApiKeyCapability[] });
      const enforced = API_KEY_CAPABILITIES.filter(capability => isCapabilityDenied(key, capability));
      expect(enforced).toEqual(API_KEY_CAPABILITIES);
      expect(controller.validate(key).deniedPermissions).toEqual(enforced);
    }
  });

  it('returns valid:false when no key is attached (defense-in-depth)', () => {
    expect(controller.validate(undefined)).toEqual({ valid: false });
  });
});
