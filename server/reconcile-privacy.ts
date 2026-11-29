import { DescribeTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { ScanCommand, type ScanCommandInput } from '@aws-sdk/lib-dynamodb';

async function main() {
  const live = process.env.LIVE_CHAT_TABLE;
  const restored = process.env.RESTORED_CHAT_TABLE;
  const ledger = process.env.DELETION_LEDGER;
  if (!live || !restored || !ledger || new Set([live,restored,ledger]).size !== 3) {
    throw new Error('Indica tres tablas distintas en LIVE_CHAT_TABLE, RESTORED_CHAT_TABLE y DELETION_LEDGER.');
  }
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || args[0] !== '--apply')) throw new Error('Argumento inválido.');
  const apply = args[0] === '--apply';
  const client = new DynamoDBClient({});
  const [source,destination] = await Promise.all([live,restored].map(TableName => client.send(new DescribeTableCommand({TableName}))));
  const restore = destination.Table?.RestoreSummary;
  if (!source.Table?.TableArn || !restore || restore.RestoreInProgress || restore.SourceTableArn !== source.Table.TableArn) {
    throw new Error('La tabla destino debe ser una restauración PITR completa de la tabla indicada como origen.');
  }
  process.env.TABLE = restored;
  const [{ db }, { purgeData }] = await Promise.all([import('./data.js'),import('./http.js')]);
  let cursor: ScanCommandInput['ExclusiveStartKey'];
  let count = 0;
  do {
    const page = await db.send(new ScanCommand({TableName:ledger,ConsistentRead:true,ProjectionExpression:'uid',ExclusiveStartKey:cursor}));
    for (const item of page.Items ?? []) {
      if (typeof item.uid !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(item.uid)) throw new Error('El registro de borrados contiene un identificador inválido.');
      if (apply) await purgeData(item.uid);
      count++;
    }
    cursor = page.LastEvaluatedKey;
  } while (cursor);
  console.info(apply ? `Borrados reconciliados: ${count}` : `Vista previa. Borrados por reconciliar: ${count}`);
}

void main().catch(error => {
  console.error((error as Error).message);
  process.exitCode = 1;
});
