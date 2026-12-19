import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ToolRegistryService } from './tool-registry.service';
import { SessionModule } from '../../modules/session/session.module';
import { MessageModule } from '../../modules/message/message.module';
import { ContactModule } from '../../modules/contact/contact.module';
import { GroupModule } from '../../modules/group/group.module';
import { WebhookModule } from '../../modules/webhook/webhook.module';
import { LabelModule } from '../../modules/label/label.module';
import { AutomationModule } from '../../modules/automation/automation.module';
import { TemplateModule } from '../../modules/template/template.module';
import { SessionService } from '../../modules/session/session.service';
import { MessageService } from '../../modules/message/message.service';
import { SendIdempotencyService } from '../../modules/message/idempotency/send-idempotency.service';
import { ContactService } from '../../modules/contact/contact.service';
import { GroupService } from '../../modules/group/group.service';
import { WebhookService } from '../../modules/webhook/webhook.service';
import { LabelService } from '../../modules/label/label.service';
import { AutomationRulesService } from '../../modules/automation/automation-rules.service';
import { TemplateService } from '../../modules/template/template.service';
import { SearchService } from '../../modules/search/search.service';
import { allAgentTools } from './tools';

@Global()
@Module({
  imports: [
    SessionModule,
    MessageModule,
    ContactModule,
    GroupModule,
    WebhookModule,
    LabelModule,
    AutomationModule,
    TemplateModule,
  ],
  providers: [
    {
      provide: ToolRegistryService,
      inject: [
        SessionService,
        MessageService,
        ContactService,
        GroupService,
        WebhookService,
        LabelService,
        AutomationRulesService,
        TemplateService,
        SendIdempotencyService,
        // Optional: SEARCH_ENABLED=false leaves SearchModule (global, so no import here) out of the app.
        { token: SearchService, optional: true },
        ConfigService,
      ],
      useFactory: (
        session: SessionService,
        message: MessageService,
        contact: ContactService,
        group: GroupService,
        webhook: WebhookService,
        labels: LabelService,
        automation: AutomationRulesService,
        templates: TemplateService,
        idempotency: SendIdempotencyService,
        search: SearchService | undefined,
        config: ConfigService,
      ) =>
        new ToolRegistryService(
          allAgentTools({
            session,
            message,
            contact,
            group,
            webhook,
            labels,
            automation,
            templates,
            idempotency,
            search,
            searchContainsEnabled: config.get<boolean>('search.containsEnabled') === true,
          }),
        ),
    },
  ],
  exports: [ToolRegistryService],
})
export class AgentToolsModule {}
