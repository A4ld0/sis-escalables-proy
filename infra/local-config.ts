import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

// Writes local/config.json for `npm run start:local` from the outputs of a personal stack.
function main() {
  const args = process.argv.slice(2);
  if (args.length !== 1 || !/^[a-z][a-z0-9-]{1,18}$/.test(args[0])) throw new Error('Uso: npm run config:local -- <stage>');
  const stack = 'Chat-'+args[0];
  let outputs: Record<string, Record<string, string>>;
  try {
    outputs = JSON.parse(readFileSync('cdk-outputs.json','utf8'));
  } catch {
    throw new Error('Falta cdk-outputs.json. Despliega con --outputs-file cdk-outputs.json.');
  }
  const value = outputs[stack]?.LocalConfig;
  if (!value) throw new Error(`${stack} no tiene la salida LocalConfig. Despliégalo con -c localOrigin=http://localhost:4200.`);
  mkdirSync('local',{recursive:true});
  writeFileSync('local/config.json',JSON.stringify(JSON.parse(value),null,2)+'\n');
  console.info(`local/config.json apunta a ${stack}. Ejecuta npm run start:local.`);
}

try {
  main();
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
