import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../config/index.js';
import { CONFIG_CHANGED_CHANNEL, USAGE_FLUSHED_CHANNEL } from '../data-plane/index.js';
import { DATABASE_CONNECTION, type DatabaseConnection } from '../database/index.js';
import { CredentialRejectionFollower } from './credential-rejection-follower.js';
import { SnapshotCompiler } from './snapshot-compiler.js';

// Keeps snapshots current in the control plane process (ADR 0023): at startup (outdated or
// missing snapshots), on NOTIFY from the source-table triggers, and on a slow poll as a backstop
// for lost notifications. Also runs the credential-rejection follower on the usage writer's
// notifications. Every step is idempotent, so several API instances can run it at once.
@Injectable()
export class SnapshotFeed implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(SnapshotFeed.name);
  private readonly unlisten: (() => void)[] = [];
  private poll: NodeJS.Timeout | undefined;
  private stopped = false;

  constructor(
    private readonly compiler: SnapshotCompiler,
    private readonly follower: CredentialRejectionFollower,
    @Inject(DATABASE_CONNECTION) private readonly connection: DatabaseConnection,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.compiler.markOutdated();
    await this.compiler.drain();
    this.unlisten.push(
      await this.connection.listen(CONFIG_CHANGED_CHANNEL, () => this.kick()),
      await this.connection.listen(USAGE_FLUSHED_CHANNEL, () => this.follow()),
    );
    this.poll = setInterval(() => {
      this.kick();
      this.follow();
    }, this.config.dataPlane.compilePollMs);
    this.poll.unref();
  }

  onModuleDestroy(): void {
    this.stopped = true;
    if (this.poll !== undefined) clearInterval(this.poll);
    for (const fn of this.unlisten.splice(0)) fn();
  }

  private kick(): void {
    if (this.stopped) return;
    this.compiler.drain().catch((err: unknown) => this.logger.error({ err }, 'Snapshot drain failed'));
  }

  private follow(): void {
    if (this.stopped) return;
    this.follower.run().catch((err: unknown) => this.logger.error({ err }, 'Credential follower failed'));
  }
}
