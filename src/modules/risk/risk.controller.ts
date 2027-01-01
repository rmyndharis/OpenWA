import { Controller, Get, Param } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { SessionService } from '../session/session.service';
import { SendingRiskService } from './sending-risk.service';

@ApiTags('sending-risk')
@Controller('sessions/:sessionId/sending-risk')
export class RiskController {
  constructor(private readonly sessions: SessionService, private readonly risk: SendingRiskService) {}
  @Get()
  async getStatus(@Param('sessionId') sessionId: string) {
    const engine = this.sessions.getEngine(sessionId);
    const status = await this.risk.status(engine?.getPhoneNumber() ?? null);
    if (!status) return status;
    // Connection ban-risk lives on the adapter (it is per-socket, not per-account), so it is merged
    // in here rather than in the service. Only the Baileys adapter tracks it; others report null.
    const health = (engine as { getConnectionHealth?: () => unknown } | undefined)?.getConnectionHealth?.() ?? null;
    return { ...status, connectionHealth: health };
  }
}
