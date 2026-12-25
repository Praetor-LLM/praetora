import { type DynamicModule, Global, Module } from '@nestjs/common';
import { type AppConfig } from './config.schema.js';

export const APP_CONFIG = Symbol('APP_CONFIG');

// Config is loaded and validated before Nest boots (fail fast), then provided globally.
@Global()
@Module({})
export class ConfigModule {
  static forRoot(config: AppConfig): DynamicModule {
    return {
      module: ConfigModule,
      providers: [{ provide: APP_CONFIG, useValue: config }],
      exports: [APP_CONFIG],
    };
  }
}
