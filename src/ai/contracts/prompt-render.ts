import { AiError } from './errors.js';

// Prompt template rendering. Pure and language-neutral: the control plane validates
// templates with the same placeholder syntax, and the data plane renders compiled snapshots.

// {{ variable }} placeholders. Rendering is a single pass: values are never re-scanned, so user
// content that contains "{{...}}" cannot pull in other variables or template text.
export const PROMPT_PLACEHOLDER = /\{\{\s*([a-z][a-z0-9_]{0,63})\s*\}\}/g;

export interface PromptMessage {
  readonly role: 'system' | 'user' | 'assistant';
  readonly content: string;
}

export interface PromptVariable {
  readonly name: string;
  readonly required: boolean;
  readonly maxLength: number;
}

// Renders the messages with the request's variable values. Fails closed (AiError 'validation')
// on unknown, missing required or oversized variables. Error messages name variables, not values.
export function renderMessages(
  messages: readonly PromptMessage[],
  variables: readonly PromptVariable[],
  values: Readonly<Record<string, string>>,
): PromptMessage[] {
  const specs = new Map(variables.map((v) => [v.name, v]));
  const unknown = Object.keys(values).filter((name) => !specs.has(name));
  if (unknown.length > 0) throw new AiError('validation', `Unknown prompt variables: ${unknown.sort().join(', ')}`);
  const missing = variables.filter((v) => v.required && values[v.name] === undefined).map((v) => v.name);
  if (missing.length > 0) throw new AiError('validation', `Missing prompt variables: ${missing.join(', ')}`);
  const tooLong = variables.filter((v) => (values[v.name]?.length ?? 0) > v.maxLength).map((v) => v.name);
  if (tooLong.length > 0) throw new AiError('validation', `Prompt variables too long: ${tooLong.join(', ')}`);
  return messages.map((m) => ({
    role: m.role,
    content: m.content.replace(PROMPT_PLACEHOLDER, (_whole, name: string) => values[name] ?? ''),
  }));
}
