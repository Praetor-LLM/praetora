import { ConfigValidationError, loadConfig } from './config/index.js';
import { startWorker } from './worker-host.js';

async function bootstrap() {
  await startWorker(loadConfig(process.env));
}
bootstrap().catch((err: unknown) => {
  if (err instanceof ConfigValidationError) {
    process.stderr.write(`${err.message}\n`);
  } else {
    process.stderr.write(`Fatal worker error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  }
  process.exit(1);
});
