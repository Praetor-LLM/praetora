import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  CAPABILITY_ID_PATTERN,
  chatMessageSchema,
  InvalidOutputSchemaError,
  outputValidator,
  PROMPT_NAME_PATTERN,
  PROMPT_PLACEHOLDER,
} from '../ai/contracts/index.js';
export { renderMessages } from '../ai/contracts/index.js';
import { type StoredPromptMessage, type StoredPromptVariable } from './prompts.schema.js';

// {{ variable }} placeholders (rendering: src/ai/contracts/prompt-render.ts).
const PLACEHOLDER = PROMPT_PLACEHOLDER;
export const MAX_TEMPLATE_CHARS = 100_000;

export const promptVariableSchema = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/, 'must be lowercase letters, digits or underscores'),
  required: z.boolean().default(true),
  maxLength: z.number().int().min(1).max(200_000).default(10_000),
  description: z.string().max(500).optional(),
});

export const promptVersionInputSchema = z.strictObject({
  name: z.string().regex(PROMPT_NAME_PATTERN, 'must be lowercase letters, digits, ".", "_" or "-"'),
  capability: z.string().regex(CAPABILITY_ID_PATTERN),
  description: z.string().max(1000).optional(),
  messages: z.array(chatMessageSchema).min(1).max(50),
  variables: z.array(promptVariableSchema).max(50).default([]),
  outputSchema: z.record(z.string(), z.unknown()).optional(),
  activate: z.boolean().default(false),
});

export type PromptVersionInput = z.output<typeof promptVersionInputSchema>;

export interface TemplateProblem {
  readonly path: string;
  readonly message: string;
}

// Static checks on a new version: every placeholder is declared, declared names are unique,
// the template is bounded and the output schema compiles.
export function validateTemplate(input: PromptVersionInput): TemplateProblem[] {
  const problems: TemplateProblem[] = [];
  const declared = new Set<string>();
  input.variables.forEach((v, i) => {
    if (declared.has(v.name)) problems.push({ path: `variables.${i}.name`, message: 'duplicate variable' });
    declared.add(v.name);
  });
  let size = 0;
  input.messages.forEach((m, i) => {
    size += m.content.length;
    for (const match of m.content.matchAll(PLACEHOLDER)) {
      if (!declared.has(match[1]!)) {
        problems.push({ path: `messages.${i}.content`, message: 'uses an undeclared variable' });
      }
    }
  });
  if (size > MAX_TEMPLATE_CHARS) problems.push({ path: 'messages', message: 'template is too large' });
  if (input.outputSchema !== undefined) {
    try {
      outputValidator(input.outputSchema);
    } catch (err: unknown) {
      if (!(err instanceof InvalidOutputSchemaError)) throw err;
      problems.push({ path: 'outputSchema', message: err.message });
    }
  }
  return problems;
}

export function contentHash(input: {
  capability: string;
  messages: readonly StoredPromptMessage[];
  variables: readonly StoredPromptVariable[];
  outputSchema: Readonly<Record<string, unknown>> | null;
}): string {
  const canonical = JSON.stringify([input.capability, input.messages, input.variables, input.outputSchema ?? null]);
  return createHash('sha256').update(canonical).digest('hex');
}
