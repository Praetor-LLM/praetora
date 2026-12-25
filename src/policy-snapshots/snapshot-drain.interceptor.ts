import { type CallHandler, type ExecutionContext, Injectable, type NestInterceptor } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { type FastifyRequest } from 'fastify';
import { concatMap, from, map, type Observable } from 'rxjs';
import { DATA_PLANE_ROUTE_KEY } from '../common/auth/data-plane-route.decorator.js';
import { SnapshotCompiler } from './snapshot-compiler.js';

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

// Read-your-writes for configuration (ADR 0023): after a successful control-plane request that
// may have changed configuration, recompile the affected products before responding, so a
// product that changes a policy and then calls /v1/ai/* sees the change. The data plane's own
// routes are skipped: they never change configuration.
@Injectable()
export class SnapshotDrainInterceptor implements NestInterceptor {
  constructor(
    private readonly compiler: SnapshotCompiler,
    private readonly reflector: Reflector,
  ) {}

  intercept(execution: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (execution.getType() !== 'http') return next.handle();
    const method = execution.switchToHttp().getRequest<FastifyRequest>().method;
    const dataPlane = this.reflector.get<boolean | undefined>(DATA_PLANE_ROUTE_KEY, execution.getClass()) === true;
    if (!MUTATING.has(method) || dataPlane) return next.handle();
    // Failures are logged by the compiler and leave the product stale (fail closed), never fail
    // the request that changed the configuration.
    return next
      .handle()
      .pipe(concatMap((body: unknown) => from(this.compiler.drain().catch(() => 0)).pipe(map(() => body))));
  }
}
