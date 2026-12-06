export function logInfo(event: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ event, ...fields }));
}

export function logError(event: string, err: unknown, fields: Record<string, unknown> = {}): void {
  const error = err instanceof Error ? err.message : String(err);
  console.error(JSON.stringify({ event, error, ...fields }));
}
