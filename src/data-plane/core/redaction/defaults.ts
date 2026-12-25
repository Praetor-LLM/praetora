import { type RedactorOptions } from './redactor.js';

// Defaults when the deployment sets nothing (config: REDACTION_*).
export const DEFAULT_REDACTOR_OPTIONS: RedactorOptions = {
  scoreThreshold: 0.3,
  minOcrConfidence: 60,
  maxPages: 10,
};
