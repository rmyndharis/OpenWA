import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateProductDto, UpdateProductDto } from './create-product.dto';

const valid = { name: 'Mug', price: 50, currency: 'MAD', imagesBase64: ['iVBORw0KGgoA'] };
const errors = (value: object) =>
  validate(plainToInstance(CreateProductDto, value, { enableImplicitConversion: true }), {
    whitelist: true,
    forbidNonWhitelisted: true,
  });

describe('catalog write DTO', () => {
  it('accepts a bounded body', async () => expect(await errors(valid)).toEqual([]));
  it('allows omitted photos only for edits and rejects empty or null replacement sets', async () => {
    const fields = { name: 'Mug', price: 100, currency: 'MAD' };
    expect(await errors(fields)).not.toEqual([]);
    expect(await validate(plainToInstance(UpdateProductDto, fields))).toEqual([]);
    for (const imagesBase64 of [[], null]) {
      expect(await validate(plainToInstance(UpdateProductDto, { ...fields, imagesBase64 }))).not.toEqual([]);
    }
  });
  it.each([
    { name: '   ' },
    { price: -1 },
    { price: true },
    { currency: 'mad' },
    { imagesBase64: [] },
    { imagesBase64: { foo: 'a' } },
    { imagesBase64: ['https://example.com/a.jpg'] },
    { imagesBase64: ['a'.repeat(1_400_000)] },
    { url: 'http://example.com' },
    { originCountryCode: 'MOR' },
    { chatId: '123@c.us' },
  ])('rejects malformed or unrelated fields %p', async override => {
    expect(await errors({ ...valid, ...override })).not.toEqual([]);
  });
  it('does not accept a country-of-origin change on update', async () => {
    const dto = plainToInstance(UpdateProductDto, { ...valid, originCountryCode: 'MA' });
    expect(await validate(dto, { whitelist: true, forbidNonWhitelisted: true })).not.toEqual([]);
  });
});
