import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { APIGatewayProxyEvent, APIGatewayProxyEventV2WithJWTAuthorizer } from 'aws-lambda';
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';

process.env.TABLE = 'chat-test';
process.env.DELETION_LEDGER = 'deletion-test';
const http = import('./http.js');
const data = import('./data.js');
const security = import('./security.js');
const profile = { uid:'alice',email:'alice@example.com',emailVerified:true };

type Command = GetCommand | PutCommand | QueryCommand | TransactWriteCommand | UpdateCommand;

function mockDb(testContext: TestContext, send: (command: Command) => unknown) {
  const original = DynamoDBDocumentClient.prototype.send;
  DynamoDBDocumentClient.prototype.send = (async (command: Command) => send(command)) as typeof original;
  testContext.after(() => { DynamoDBDocumentClient.prototype.send = original; });
}

async function request(method: string, rawPath: string, options: {
  claims?: Record<string, unknown>; body?: unknown; query?: Record<string, string>;
} = {}) {
  const { handler } = await http;
  const event = {
    rawPath, queryStringParameters:options.query,
    body:options.body === undefined ? undefined : JSON.stringify(options.body),
    requestContext:{requestId:'test-request',http:{method},authorizer:{jwt:{claims:{
      token_use:'id',sub:'alice',origin_jti:'session-alice','cognito:username':'alice',
      email:profile.email,email_verified:true,...options.claims,
    }}}},
  };
  return handler(event as unknown as APIGatewayProxyEventV2WithJWTAuthorizer);
}

test('account deletion requires new authentication bound to a single challenge', async context => {
  let currentProfile: Record<string, unknown> = profile;
  let challenge: Record<string, any> | undefined;
  let approvals = 0;
  mockDb(context, command => {
    if (command instanceof GetCommand) {
      const {sk} = command.input.Key!;
      return {Item:sk === 'PROFILE' ? currentProfile : sk === challenge?.sk ? challenge : undefined};
    }
    if (command instanceof UpdateCommand) return {};
    if (command instanceof PutCommand) { challenge = command.input.Item!; return {}; }
    assert.ok(command instanceof TransactWriteCommand);
    const [update, consume, record] = command.input.TransactItems!;
    assert.match(update.Update!.UpdateExpression!, /deleting/);
    assert.equal(consume.Delete?.Key?.sk, challenge?.sk);
    assert.equal(record.Put?.TableName, 'deletion-test');
    assert.equal(record.Put?.Item?.uid, 'alice');
    assert.equal(record.Put?.ConditionExpression, 'attribute_not_exists(uid)');
    currentProfile = {...profile,deleting:true,deletionNonce:update.Update!.ExpressionAttributeValues![':nonce']};
    challenge = undefined;
    approvals++;
    return {};
  });

  const authTime = Math.floor(Date.now()/1000);
  const start = await request('POST','/v1/account/deletion-challenge',{claims:{auth_time:authTime-60}});
  assert.equal(start.statusCode, 200);
  const nonce = JSON.parse(start.body).challenge;
  assert.equal((await request('DELETE','/v1/account',{body:{nonce}})).statusCode,403);
  assert.equal((await request('DELETE','/v1/account',{claims:{nonce,auth_time:authTime-60}})).statusCode,403);
  const accepted = await request('DELETE','/v1/account',{claims:{nonce,auth_time:challenge!.issuedAt}});
  assert.equal(accepted.statusCode,202);
  assert.equal((await request('DELETE','/v1/account',{claims:{nonce,auth_time:authTime}})).statusCode,202);
  assert.equal((await request('GET','/v1/users/me')).statusCode,403);
  assert.equal(approvals,1);
});

test('logout disables the session for HTTP and established WebSocket connections', async context => {
  const revoked = new Set<string>();
  mockDb(context, command => {
    if (command instanceof PutCommand) {
      revoked.add(command.input.Item!.sk);
      return {};
    }
    assert.ok(command instanceof GetCommand);
    const {pk,sk} = command.input.Key!;
    if (pk === 'CONN#stream') {
      return {Item:{uid:'alice',sessionId:'session-alice',tokenExp:Math.floor(Date.now()/1000)+60}};
    }
    return {Item:sk === 'PROFILE' ? profile : revoked.has(sk) ? {sk} : undefined};
  });
  assert.equal((await request('GET','/v1/users/me')).statusCode,200);
  assert.equal((await request('POST','/v1/session/logout')).statusCode,200);
  assert.equal((await request('POST','/v1/session/logout')).statusCode,200);
  assert.equal((await request('GET','/v1/users/me')).statusCode,401);
  assert.equal((await request('GET','/v1/users/me',{claims:{origin_jti:'another-session'}})).statusCode,200);
  const { socket } = await import('./realtime.js');
  const event = {requestContext:{routeKey:'$default',connectionId:'stream'},body:'{}'};
  assert.equal((await socket(event as unknown as APIGatewayProxyEvent)).statusCode,401);
});

test('operations share an atomic per-principal quota and 429 leaves other users unaffected', async context => {
  const count = new Map<string, number>();
  mockDb(context, command => {
    assert.ok(command instanceof UpdateCommand);
    const {Key,ConditionExpression,ExpressionAttributeValues} = command.input;
    assert.equal(ConditionExpression,'attribute_not_exists(#count) OR #count < :max');
    assert.match(Key!.sk,/^LIMIT#send#\d+$/);
    const previous = count.get(Key!.pk) ?? 0;
    if (previous >= ExpressionAttributeValues![':max']) throw Object.assign(new Error(),{name:'ConditionalCheckFailedException'});
    count.set(Key!.pk,previous+1);
    return {};
  });
  const { limitOperation } = await data;
  await limitOperation('USER#alice','send',1);
  await assert.rejects(limitOperation('USER#alice','send',1),{status:429});
  await limitOperation('USER#bob','send',1);
});

test('history bounds a new member by sequence and handles legacy join timestamps', async context => {
  let range: Record<string, unknown> | undefined;
  mockDb(context, command => {
    if (command instanceof UpdateCommand) return {};
    if (command instanceof GetCommand) {
      const {sk} = command.input.Key!;
      return {Item:sk === 'PROFILE' ? profile : sk === 'META' ? {lastSeq:3}
        : sk === 'MEMBER#alice' ? {firstVisibleSeq:3,memberRole:'member'} : undefined};
    }
    assert.ok(command instanceof QueryCommand);
    if (command.input.ExpressionAttributeValues?.[':prefix'] === 'BLOCK#') return {Items:[]};
    range = command.input.ExpressionAttributeValues;
    return {Items:[{seq:2,senderId:'bob',messageBody:'anterior'},{seq:3,senderId:'bob',messageBody:'visible'}]};
  });
  const response = await request('GET','/v1/conversations/group/messages',{query:{afterSeq:'1'}});
  assert.equal(response.statusCode,200);
  assert.equal(range?.[':prefix'],'MSG#0000000000000003');
  assert.deepEqual(JSON.parse(response.body).items.map((item: {seq:number})=>item.seq),[3]);
  const older = await request('GET','/v1/conversations/group/messages',{query:{beforeSeq:'3'}});
  assert.deepEqual(JSON.parse(older.body).items,[]);
  const { canReadMessage } = await data;
  const member = {joinedAt:'2026-11-28T08:00:00.000Z'};
  assert.equal(canReadMessage(member,{seq:1,createdAt:'2026-11-28T07:00:00.000Z'}),false);
  assert.equal(canReadMessage(member,{seq:2,createdAt:'2026-11-28T08:00:01.000Z'}),true);
});

test('a concurrent membership role change prevents a stale leave from removing the owner', async context => {
  let removed = false;
  mockDb(context, command => {
    if (command instanceof GetCommand) {
      const {sk} = command.input.Key!;
      return {Item:sk === 'PROFILE' ? profile : sk === 'META' ? {type:'group',memberCount:2}
        : sk === 'MEMBER#alice' ? {memberRole:'admin'} : undefined};
    }
    assert.ok(command instanceof TransactWriteCommand);
    const deletion = command.input.TransactItems!.find(item=>item.Delete?.Key?.sk === 'MEMBER#alice')!.Delete!;
    if (deletion.ConditionExpression === 'memberRole = :role' && deletion.ExpressionAttributeValues?.[':role'] !== 'owner') {
      throw Object.assign(new Error(),{name:'TransactionCanceledException'});
    }
    removed = true;
    return {};
  });
  assert.equal((await request('DELETE','/v1/conversations/group/members/me')).statusCode,409);
  assert.equal(removed,false);
});

test('direct conversations require accepted contact records for both participants', async context => {
  let accepted = false;
  let created = false;
  mockDb(context, command => {
    if (command instanceof UpdateCommand) return {};
    if (command instanceof GetCommand) {
      const {sk} = command.input.Key!;
      return {Item:sk === 'PROFILE' ? profile : sk.startsWith('CONTACT#') && accepted ? {relationship:'accepted'} : undefined};
    }
    assert.ok(command instanceof TransactWriteCommand);
    const keys: string[] = command.input.TransactItems!.flatMap(item => {
      const key = item.ConditionCheck?.Key?.sk;
      return typeof key === 'string' && key.startsWith('CONTACT#') ? [key] : [];
    });
    assert.deepEqual(keys.sort(),['CONTACT#alice','CONTACT#bob']);
    created = true;
    return {};
  });
  const body = {type:'direct',peer:'bob'};
  assert.equal((await request('POST','/v1/conversations',{body})).statusCode,403);
  assert.equal(created,false);
  accepted = true;
  assert.equal((await request('POST','/v1/conversations',{body})).statusCode,200);
  assert.equal(created,true);
});

test('a push endpoint is usable only by its current binding and active session', async context => {
  let revoked = false;
  const { ttl } = await data;
  const { activePushDevice, pushKey } = await security;
  const device = {sk:'DEVICE#shared',endpoint:'https://push.example.com/test',sessionId:'session-bob',ttl:ttl(60)};
  mockDb(context, command => {
    assert.ok(command instanceof GetCommand);
    const {pk,sk} = command.input.Key!;
    if (pk === pushKey(device.endpoint)) return {Item:{uid:'bob',device:device.sk,sessionId:device.sessionId,ttl:device.ttl}};
    return {Item:sk === 'REVOKED#session-bob' && revoked ? {sk} : undefined};
  });
  assert.equal(await activePushDevice('alice',device),false);
  assert.equal(await activePushDevice('bob',device),true);
  revoked = true;
  assert.equal(await activePushDevice('bob',device),false);
});

test('directory lookup suppresses unverified profiles and HTTP requires the verified-email claim', async context => {
  let emailVerified = false;
  mockDb(context, command => {
    if (command instanceof UpdateCommand) return {};
    if (command instanceof QueryCommand) return {Items:[{uid:'bob'}]};
    assert.ok(command instanceof GetCommand);
    const {pk,sk} = command.input.Key!;
    if (sk !== 'PROFILE') return {};
    return {Item:pk === 'USER#alice' ? profile : {uid:'bob',email:'bob@example.com',emailVerified}};
  });
  assert.equal((await request('GET','/v1/users/me',{claims:{email_verified:false}})).statusCode,403);
  const search = () => request('GET','/v1/users/search',{query:{q:'bob@example.com'}});
  assert.deepEqual(JSON.parse((await search()).body),[]);
  emailVerified = true;
  assert.deepEqual(JSON.parse((await search()).body),[{uid:'bob'}]);
});

test('the audit event attributes a denied operation without retaining the request body', async context => {
  const events: unknown[] = [];
  context.mock.method(console,'info',(event: unknown) => events.push(event));
  mockDb(context, command => {
    assert.ok(command instanceof GetCommand);
    return {};
  });
  const result = await request('PUT','/v1/conversations/group/owner',{
    claims:{email_verified:false},body:{uid:'bob',reason:'dato privado de prueba'},
  });
  assert.equal(result.statusCode,403);
  assert.deepEqual(events,[{
    event:'security_audit',action:'conversation.transfer',conversation:'group',target:'bob',
    actor:'alice',status:403,requestId:'test-request',
  }]);
});
