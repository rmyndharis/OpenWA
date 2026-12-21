import { Controller, Get } from '@nestjs/common';

@Controller('ping')
export class PingController {
  @Get()
  ping(): { ok: boolean; time: string } {
    return {
      ok: true,
      time: new Date().toISOString(),
    };
  }
}
