import { Entity, PrimaryColumn, Column } from 'typeorm';
import { mainDateColumnType } from '../../../common/utils/column-types';

/**
 * Shared per-plugin KV storage row on the `main` connection when MAIN_DATABASE_TYPE=postgres.
 * Replaces pod-local `key-*.json` files under `<dataDir>/plugins/<pluginId>/` in multi-replica deployments.
 */
@Entity('plugin_kv')
export class PluginKvEntity {
  @PrimaryColumn({ type: 'varchar', length: 120 })
  pluginId!: string;

  @PrimaryColumn({ type: 'varchar', length: 255 })
  storageKey!: string;

  @Column({ type: 'text' })
  valueJson!: string;

  @Column({ type: 'integer' })
  byteSize!: number;

  @Column({ type: mainDateColumnType() })
  updatedAt!: Date;
}
