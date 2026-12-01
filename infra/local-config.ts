import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { parseLocalOrigin } from './local-origin';

function checkPort(host: string, port: number) {
  return new Promise<void>((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(port, host, () => probe.close(error => error ? reject(error) : resolve()));
  });
}

async function main() {
  const [mode, stage, ...extra] = process.argv.slice(2);
  if (!stage || !/^[a-z][a-z0-9-]{1,18}$/.test(stage) || extra.length) {
    const script = mode === 'serve' ? 'start:local' : 'config:local';
    throw new Error(`Uso: npm run ${script} -- <stage>`);
  }

  const stack = 'Chat-' + stage;
  let outputs: Record<string, { LocalConfig?: string }>;
  try {
    outputs = JSON.parse(readFileSync('cdk-outputs.json', 'utf8'));
  } catch {
    throw new Error('No se pudo leer cdk-outputs.json. Despliega con --outputs-file cdk-outputs.json.');
  }
  const value = outputs?.[stack]?.LocalConfig;
  if (!value) throw new Error(`${stack} no tiene la salida LocalConfig. Despliégalo con -c localOrigin=http://localhost:4200.`);

  const config: { redirect?: unknown } | null = JSON.parse(value);
  if (typeof config?.redirect !== 'string') throw new Error(`${stack} tiene una salida LocalConfig sin redirect.`);
  const origin = parseLocalOrigin(config.redirect);
  config.redirect = origin.origin + '/';

  const port = Number(origin.port || 80);
  if (mode === 'serve') await checkPort(origin.hostname, port);

  mkdirSync('local', { recursive: true });
  const temp = `local/config-${process.pid}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(config, null, 2) + '\n');
    renameSync(temp, 'local/config.json');
  } finally {
    rmSync(temp, { force: true });
  }
  console.info(`local/config.json apunta a ${stack} (${origin.origin}).`);

  if (mode === 'serve') {
    const cli = require.resolve('@angular/cli/bin/ng.js');
    const result = spawnSync(process.execPath, [
      cli, 'serve', '--configuration', 'local', '--host', origin.hostname, '--port', String(port),
    ], {
      stdio: 'inherit',
      // A different port would break the configured origin.
      env: { ...process.env, NG_FORCE_TTY: 'false' },
    });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  }
}

main().catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});
