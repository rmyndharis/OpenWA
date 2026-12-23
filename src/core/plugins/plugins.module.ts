import { Global, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { PluginLoaderService } from './plugin-loader.service';
import { PluginStorageService } from './plugin-storage.service';
import { ConversationMapping } from '../../modules/integration/entities/conversation-mapping.entity';
import { ConversationMappingService } from '../../modules/integration/conversation-mapping.service';
import { PLUGIN_CONVERSATION_MAPPING_PORT } from './plugin-host-ports';

/**
 * Child module providing and exporting PluginStorageService. Because NestJS initializes
 * `@Global()` modules before non-global imported modules, consumers that read or reconcile the
 * plugin registry during `onModuleInit` (such as `PluginLoaderService` and `EngineFactory`)
 * explicitly await `PluginStorageService.whenHydrated()` rather than relying on module-init order.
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
  // plugin runtime via PLUGIN_CONVERSATION_MAPPING_PORT (resolved lazily via ModuleRef) and by
  // IntegrationRetentionService via @Optional() global DI export.
  providers: [
    PluginLoaderService,
    ConversationMappingService,
    // An alias, not a factory, so lifecycle hooks are not dispatched twice on the same instance.
    { provide: PLUGIN_CONVERSATION_MAPPING_PORT, useExisting: ConversationMappingService },
  ],
  exports: [PluginLoaderService, PluginStorageModule, ConversationMappingService],
})
export class PluginsModule {}
