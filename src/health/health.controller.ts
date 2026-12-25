import { Controller, Get, HttpStatus, Res } from '@nestjs/common';
import { type FastifyReply } from 'fastify';
import { Public } from '../common/auth/public.decorator.js';
import { type ReadinessReport, ReadinessRegistry } from './readiness.registry.js';

// Unauthenticated, unprefixed probes for orchestrators. They expose no tenant data or config.
@Public()
@Controller('health')
export class HealthController {
  constructor(private readonly readiness: ReadinessRegistry) {}

  // Liveness: the process is up and the event loop responds. Never checks dependencies.
  @Get('live')
  live(): { status: 'ok' } {
    return { status: 'ok' };
  }

  // Readiness: every registered dependency check passes; 503 otherwise.
  @Get('ready')
  async ready(@Res({ passthrough: true }) res: FastifyReply): Promise<ReadinessReport> {
    const report = await this.readiness.evaluate();
    void res.status(report.status === 'ok' ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE);
    return report;
  }
}
