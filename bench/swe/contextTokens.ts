/** SIDECAR_SWE_CONTEXT_TOKENS, or null when unset. A typo fails the run before its first task. */
export function parseContextTokens(value: string | undefined): number | null {
  if (value === undefined || value.trim() === '') return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 4096) {
    throw new Error(`SIDECAR_SWE_CONTEXT_TOKENS must be a whole number of at least 4096, got '${value}'`);
  }
  return n;
}
