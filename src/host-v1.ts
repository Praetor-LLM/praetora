// Embedders and the standalone process share the HTTP and module composition.
export { AppModule } from './app.module.js';
export { APP_OPTIONS, configureApp } from './app.setup.js';
export { createHttpAdapter } from './common/http/http-server.js';
export { type AppConfig, loadConfig, ConfigValidationError } from './config/index.js';
export type { AdminExtensions, IdentityProvider, EntitlementProvider, ExternalIdentity } from './admin-auth/index.js';
export { startTelemetry } from './observability/telemetry/otel-sdk.js';
export { OrganizationHost } from './admin-auth/organization-host.js';
