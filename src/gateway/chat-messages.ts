import { type RequestMessage } from '../ai/contracts/index.js';

// Chat messages in the OpenAI-compatible shape both gateways accept (ADR 0026): text parts,
// images as `image_url` data URLs and PDFs as `file` parts with a base64 data URL. Binary data is
// forwarded for this request only and is never logged or stored.
export function chatMessagesBody(messages: readonly RequestMessage[]): Record<string, unknown>[] {
  return messages.map((m) => ({
    role: m.role,
    content:
      typeof m.content === 'string'
        ? m.content
        : m.content.map((part) => {
            switch (part.type) {
              case 'text':
                return { type: 'text', text: part.text };
              case 'image':
                return { type: 'image_url', image_url: { url: `data:${part.mediaType};base64,${part.data}` } };
              case 'document':
                return {
                  type: 'file',
                  file: { filename: 'document.pdf', file_data: `data:${part.mediaType};base64,${part.data}` },
                };
            }
          }),
  }));
}
