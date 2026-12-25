// Replaces lone surrogates (left by cutting a string or by a broken page) so text is valid UTF-8.
export function wellFormed(text: string): string {
  return text.replace(/\p{Surrogate}/gu, '\uFFFD');
}
