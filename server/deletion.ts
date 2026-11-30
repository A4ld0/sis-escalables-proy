import { GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoDBStreamEvent } from 'aws-lambda';
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { unmarshall } from '@aws-sdk/util-dynamodb';
import { change, db, field, get, integer, isConditionalFailure, limitOperation, now, put, randomUUID, remove, requireThat, transaction, ttl, user } from './data';
import { identifier } from './security';

const ledger = () => process.env.DELETION_LEDGER!;
const challengeKey = (challenge: string) => 'DELETE_CHALLENGE#' + challenge;

export async function deletionChallenge(uid: string, claims: Record<string, unknown>) {
  await limitOperation(user(uid), 'deletion', 3);
  const challenge = randomUUID();
  const issuedAt = ttl(0);
  await put({ pk: user(uid), sk: challengeKey(challenge), issuedAt, ttl: issuedAt + 300,
    priorAuth: integer(claims.auth_time, 1) }, 'attribute_not_exists(pk)');
  return { challenge };
}

export async function requestDeletion(uid: string, cognitoUsername: string, claims: Record<string, unknown>) {
  const nonce = identifier(claims.nonce);
  requireThat(nonce, 403, 'Verifica tu identidad antes de borrar la cuenta.');
  const pk = user(uid);
  const profile = await get(pk, 'PROFILE');
  if (profile?.deleting && profile.deletionNonce === nonce) return { state: 'pending' };
  const challenge = await get(pk, challengeKey(nonce));
  const current = ttl(0);
  const authTime = Number(claims.auth_time);
  requireThat(challenge && challenge.ttl > current && Number.isSafeInteger(authTime)
    && authTime >= challenge.issuedAt && authTime > challenge.priorAuth && authTime <= current + 5,
  403, 'Verifica tu identidad antes de borrar la cuenta.');
  await transaction([
    change(pk, 'PROFILE', 'SET deleting = :yes, deletionNonce = :nonce', { ':yes': true, ':nonce': nonce },
      'attribute_exists(pk) AND attribute_not_exists(deleting)'),
    remove(pk, challengeKey(nonce), 'issuedAt = :issuedAt', { ':issuedAt': challenge.issuedAt }),
    { Put: { TableName: ledger(), Item: { uid, cognitoUsername, requestedAt: now() }, ConditionExpression: 'attribute_not_exists(uid)' } },
  ]);
  return { state: 'pending' };
}

export async function rememberDeletion(uid: string, cognitoUsername: string) {
  const request = new GetCommand({ TableName: ledger(), Key: { uid }, ConsistentRead: true });
  let {Item} = await db.send(request);
  if (Item) return Item.completedAt ? undefined : field(Item.cognitoUsername,256);
  // Privacy queue entries created before the ledger was introduced are still processed.
  try {
    await db.send(new PutCommand({ TableName: ledger(), Item: { uid, cognitoUsername, requestedAt: now() },
      ConditionExpression: 'attribute_not_exists(uid)' }));
  } catch (error) {
    if (!isConditionalFailure(error)) throw error;
    ({Item} = await db.send(request));
    if (!Item) throw error;
    return Item.completedAt ? undefined : field(Item.cognitoUsername,256);
  }
  return cognitoUsername;
}

export function completeDeletion(uid: string) {
  return db.send(new UpdateCommand({ TableName: ledger(), Key: { uid },
    UpdateExpression: 'SET completedAt = if_not_exists(completedAt, :at) REMOVE cognitoUsername',
    ConditionExpression: 'attribute_exists(uid)', ExpressionAttributeValues: { ':at': now() } }));
}

export async function dispatchDeletion(event: DynamoDBStreamEvent) {
  const sqs = new SQSClient({});
  const batchItemFailures = [];
  for (const record of event.Records) {
    if (record.eventName !== 'INSERT' || !record.dynamodb?.NewImage) continue;
    const item = unmarshall(record.dynamodb.NewImage as Parameters<typeof unmarshall>[0]);
    if (typeof item.uid !== 'string' || typeof item.cognitoUsername !== 'string' || item.completedAt) continue;
    try {
      await sqs.send(new SendMessageCommand({ QueueUrl: process.env.PRIVACY_QUEUE,
        MessageBody: JSON.stringify({ uid: item.uid, cognitoUsername: item.cognitoUsername }) }));
    } catch (error) {
      console.error({ event: 'deletion_dispatch_failure', name: (error as Error).name });
      batchItemFailures.push({ itemIdentifier: record.dynamodb.SequenceNumber! });
    }
  }
  return { batchItemFailures };
}
