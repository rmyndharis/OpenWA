import { Entity, PrimaryColumn, Column } from 'typeorm';
import { mainDateColumnType } from '../../../common/utils/column-types';

/**
 * Shared plugin registry entry stored on the `main` connection when MAIN_DATABASE_TYPE=postgres.
 * Mirrors the per-plugin object serialized in `<dataDir>/plugins/registry.json` on single-node SQLite.
 */
@Entity('plugin_registry')
export class PluginRegistryEntity {
  @PrimaryColumn({ type: 'varchar', length: 120 })
  pluginId!: string;

  @Column({ type: 'text' })
  entryJson!: string;

  @Column({ type: mainDateColumnType() })
  updatedAt!: Date;
}
