export function parseLocalOrigin(value: string): URL {
  const match = /^http:\/\/(?:localhost|127\.0\.0\.1)(?::(\d{1,5}))?\/?$/.exec(value);
  const port = Number(match?.[1] ?? 80);
  if (!match || port < 1 || port > 65535) {
    throw new Error('Usa un origen local válido como http://localhost:4200 o http://127.0.0.1:4200.');
  }
  return new URL(value);
}
