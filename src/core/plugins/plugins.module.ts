import { Global, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { PluginLoaderService } from './plugin-loader.service';
import { PluginStorageService } from './plugin-storage.service';
import { ConversationMapping } from '../../modules/integration/entities/conversation-mapping.entity';
import { ConversationMappingService } from '../../modules/integration/conversation-mapping.service';
import { PLUGIN_CONVERSATION_MAPPING_PORT } from './plugin-host-ports';

/**
 * Dedicated child module for PluginStorageService so NestJS awaits its async `onModuleInit`
 * (hydrating `plugin_registry` from PostgreSQL when `MAIN_DATABASE_TYPE=postgres`) strictly
 * BEFORE `PluginsModule` runs `PluginLoaderService.onModuleInit()` synchronously.
 */
@Module({
  providers: [PluginStorageService],
  exports: [PluginStorageService],
})
class PluginStorageModule {}

@Global() // Make plugin services available everywhere
@Module({
  imports: [PluginStorageModule, TypeOrmModule.forFeature([ConversationMapping], 'data')],
  // ConversationMappingService lives here (its own module never provides it) and is reached by the
  // plugin runtime only through the core-owned port token, resolved lazily via ModuleRef by
  // PluginHostServices — so neither the service nor the port needs re-exporting.
  providers: [
    PluginLoaderService,
    ConversationMappingService,
    // An alias, not a factory, so lifecycle hooks are not dispatched twice on the same instance.
    { provide: PLUGIN_CONVERSATION_MAPPING_PORT, useExisting: ConversationMappingService },
  ],
  exports: [PluginLoaderService, PluginStorageModule],
})
export class PluginsModule {}
