import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { Session, SessionStatus } from './entities/session.entity';
import { clampCodePoints, SESSION_PUSH_NAME_MAX_LENGTH, SessionPushNameTransformer } from './push-name.util';

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe('Session pushName clamping and transformer', () => {
  it('strips U+0000 and clamps >100-code-point ZWJ emoji strings without splitting surrogate pairs', () => {
    const zwjLong = '\u0000' + '👨‍👩‍👧‍👦'.repeat(20);
    const clamped = clampCodePoints(zwjLong, SESSION_PUSH_NAME_MAX_LENGTH);

    expect(clamped).not.toContain('\u0000');
    expect(Array.from(clamped)).toHaveLength(SESSION_PUSH_NAME_MAX_LENGTH);
    expect(clamped).not.toMatch(LONE_SURROGATE);
  });

  it('preserves strings with >100 UTF-16 code units when their Unicode code-point count is <=100', () => {
    const sixtyEmojis = '😀'.repeat(60);
    expect(sixtyEmojis.length).toBe(120);
    expect(Array.from(sixtyEmojis)).toHaveLength(60);
    expect(clampCodePoints(sixtyEmojis, SESSION_PUSH_NAME_MAX_LENGTH)).toBe(sixtyEmojis);
  });

  it('passes non-string values through SessionPushNameTransformer unchanged', () => {
    expect(SessionPushNameTransformer.to(null)).toBeNull();
    expect(SessionPushNameTransformer.to(undefined)).toBeUndefined();
    expect(SessionPushNameTransformer.from('Alice')).toBe('Alice');
  });

  it('applies SessionPushNameTransformer automatically on TypeORM Session save and update', async () => {
    const ds = await new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [Session],
      synchronize: true,
    }).initialize();
    try {
      const repo = ds.getRepository(Session);
      const longSave = '\u0000' + '👨‍👩‍👧‍👦'.repeat(20);
      const saved = await repo.save(
        repo.create({
          name: 'push-name-transformer',
          status: SessionStatus.READY,
          phone: '628111',
          pushName: longSave,
          config: {},
        }),
      );
      const afterSave = await repo.findOneByOrFail({ id: saved.id });
      expect(afterSave.pushName).not.toContain('\u0000');
      expect(Array.from(afterSave.pushName ?? '')).toHaveLength(SESSION_PUSH_NAME_MAX_LENGTH);
      expect(afterSave.pushName).not.toMatch(LONE_SURROGATE);

      const longUpdate = '👩🏽‍💻'.repeat(35);
      await repo.update(saved.id, { pushName: longUpdate });
      const afterUpdate = await repo.findOneByOrFail({ id: saved.id });
      expect(Array.from(afterUpdate.pushName ?? '')).toHaveLength(SESSION_PUSH_NAME_MAX_LENGTH);
      expect(afterUpdate.pushName).not.toMatch(LONE_SURROGATE);
    } finally {
      await ds.destroy();
    }
  });
});
