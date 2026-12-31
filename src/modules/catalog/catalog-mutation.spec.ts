import { CatalogService } from './catalog.service';
import type { EngineRegistry } from '../../engine/engine-registry.service';
import type { SendPacingService } from '../message/send-pacing.service';
import type { HookManager } from '../../core/hooks';

const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]);
const body = { name: '  Mug  ', price: 50, currency: 'MAD', imagesBase64: [png.toString('base64')] };
describe('CatalogService mutation', () => {
  it('validates and decodes local files before delegating, with no send pacing', async () => {
    const engine = { createProduct: jest.fn(), updateProduct: jest.fn(), deleteProduct: jest.fn() };
    const requireEngine = jest.fn().mockReturnValue(engine);
    const service = new CatalogService(
      { require: requireEngine } as unknown as EngineRegistry,
      {} as SendPacingService,
      {} as HookManager,
    );
    await service.createProduct('session', body);
    expect(engine.createProduct).toHaveBeenCalledWith({ name: 'Mug', price: 50, currency: 'MAD', images: [png] });
    await expect(service.createProduct('session', { ...body, imagesBase64: ['aGVsbG8='] })).rejects.toMatchObject({
      status: 400,
    });
    expect(requireEngine).toHaveBeenCalledTimes(1);
    await service.updateProduct('session', 'id', body);
    expect(engine.updateProduct).toHaveBeenCalledWith('id', { name: 'Mug', price: 50, currency: 'MAD', images: [png] });
    await service.deleteProduct('session', 'id');
    expect(engine.deleteProduct).toHaveBeenCalledWith('id');
    await expect(service.deleteProduct('session', 'bad/path')).rejects.toMatchObject({ status: 400 });
    expect(engine.deleteProduct).toHaveBeenCalledTimes(1);
  });
});
