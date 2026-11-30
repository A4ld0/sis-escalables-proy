'use strict';
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { readFileSync } = require('node:fs');
const { DynamoDBDocumentClient, GetCommand, QueryCommand, UpdateCommand } = require('@aws-sdk/lib-dynamodb');

process.env.TABLE = 'synthetic-chat';
const { handler } = require('../../server/http.ts');

const makeClaims = (name, extra = {}) => ({
  sub: name, token_use: 'id', origin_jti: 'session-' + name,
  email: name + '@example.test', email_verified: true, ...extra,
});
const identities = new Map([
  ['member', makeClaims('alice')],
  ['other', makeClaims('carol')],
  ['revoked', makeClaims('dave')],
  ['unverified', makeClaims('eve', { email_verified: false })],
  ['blocked', makeClaims('frank')],
  ['quota', makeClaims('grace')],
]);
const profiles = new Map([...identities.values()].map(({ sub, email }) => [
  'USER#' + sub, { uid: sub, email, emailVerified: true, username: sub, displayName: sub },
]));
const members = new Map([
  ['MEMBER#alice', { firstVisibleSeq: 3, memberRole: 'member' }],
  ['MEMBER#frank', { firstVisibleSeq: 1, memberRole: 'member' }],
]);
const messages = [
  { seq: 2, sk: 'MSG#0000000000000002', senderId: 'bob', messageBody: 'mensaje previo sintético' },
  { seq: 3, sk: 'MSG#0000000000000003', senderId: 'bob', messageBody: 'mensaje posterior sintético' },
];
const original = DynamoDBDocumentClient.prototype.send;
DynamoDBDocumentClient.prototype.send = async (command) => {
  if (command instanceof GetCommand) {
    const { pk, sk } = command.input.Key;
    if (sk === 'PROFILE') return { Item: profiles.get(pk) };
    if (pk === 'CONV#grupo' && sk === 'META') return { Item: { lastSeq: 3 } };
    if (pk === 'CONV#grupo' && sk.startsWith('MEMBER#')) return { Item: members.get(sk) };
    if (pk === 'USER#dave' && sk === 'REVOKED#session-dave') return { Item: { sk } };
    if (pk === 'USER#bob' && sk === 'BLOCK#frank') return { Item: { sk } };
    return {};
  }
  if (command instanceof UpdateCommand) {
    const { pk, sk } = command.input.Key;
    if (pk === 'USER#grace' && sk.startsWith('LIMIT#search#')) {
      throw Object.assign(new Error('synthetic quota reached'), { name: 'ConditionalCheckFailedException' });
    }
    return {};
  }
  if (command instanceof QueryCommand) {
    if (command.input.ExpressionAttributeValues[':pk'] !== 'CONV#grupo') return { Items: [] };
    const lower = command.input.ExpressionAttributeValues[':prefix'];
    return { Items: messages.filter(item => item.sk >= lower) };
  }
  throw new Error('Unexpected operation in offline fixture');
};

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname === '/') {
      response.setHeader('content-type', 'text/html; charset=utf-8');
      response.end(readFileSync('dist/chat/browser/index.html'));
      return;
    }
    const claims = identities.get(request.headers['x-fixture']);
    if (!claims && request.method !== 'OPTIONS') {
      response.writeHead(404).end();
      return;
    }
    let body = '';
    for await (const part of request) body += part.toString('utf8');
    const output = await handler({
      rawPath: url.pathname,
      queryStringParameters: Object.fromEntries(url.searchParams),
      body: body || undefined,
      requestContext: { http: { method: request.method }, requestId: 'local-security-suite',
        authorizer: { jwt: { claims } } },
    });
    response.writeHead(output.statusCode, output.headers);
    response.end(output.body);
  } catch (error) {
    console.error(error);
    response.writeHead(500).end();
  }
});

const cases = [
  { id:'D-01', url:'/v1/users/me', identity:'member', status:200, check:(r,b) => {
    assert.equal(b.uid,'alice'); assert.equal('email' in b,false); assert.equal('emailVerified' in b,false);
  }},
  { id:'D-02', url:'/v1/users/me', identity:'revoked', status:401 },
  { id:'D-03', url:'/v1/users/me', identity:'unverified', status:403 },
  { id:'D-04', url:'/v1/conversations/grupo/messages', identity:'other', status:403 },
  { id:'D-05', url:'/v1/conversations/grupo/messages', identity:'member', status:200, check:(r,b) => {
    assert.deepEqual(b.items.map(m => m.seq),[3]); assert.equal(b.items[0].text,'mensaje posterior sintético');
  }},
  { id:'D-06', url:'/v1/conversations/grupo/messages', identity:'blocked', status:200, check:(r,b) => {
    assert.deepEqual(b.items,[{seq:2,hidden:true},{seq:3,hidden:true}]);
  }},
  { id:'D-07', url:'/v1/users/search?q=contacto', identity:'quota', status:429, check:(r) => {
    assert.equal(r.headers.get('retry-after'),'60');
  }},
  { id:'D-08', url:'/v1/conversations', identity:'member', method:'POST', body:'{', status:400, check:(r,b) => {
    assert.deepEqual(b,{error:'Solicitud inválida'});
  }},
  { id:'D-09', url:'/v1/route-not-found', identity:'member', status:404, check:(r,b) => {
    assert.deepEqual(b,{error:'Ruta inválida'});
  }},
  { id:'D-10', url:'/v1/users/me', method:'OPTIONS', status:204 },
  { id:'D-11', url:'/', status:200, check:(r,html) => {
    assert.match(html,/<script src="main-[A-Za-z0-9]+\.js" type="module"><\/script>/);
    assert.equal((html.match(/<script\b/g) || []).length,1);
  }},
];

(async () => {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = 'http://127.0.0.1:' + server.address().port;
  const results = [];
  try {
    for (const entry of cases) {
      const request = await fetch(address + entry.url, {
        method: entry.method || 'GET',
        headers: entry.identity ? { 'x-fixture': entry.identity } : {},
        body: entry.body,
      });
      const content = await request.text();
      const record = { id:entry.id, expected:entry.status, actual:request.status };
      try {
        assert.equal(request.status,entry.status);
        if (entry.identity) {
          assert.equal(request.headers.get('cache-control'),'no-store');
          assert.equal(request.headers.get('content-type'),'application/json');
        }
        if (entry.status === 204) assert.equal(content,'');
        entry.check?.(request, entry.identity && content ? JSON.parse(content) : content);
        record.passed = true;
      } catch (error) {
        record.passed = false;
        record.error = error.message;
      }
      results.push(record);
    }
    console.log(JSON.stringify(results, null, 2));
    if (results.some(result => !result.passed)) process.exitCode = 1;
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    DynamoDBDocumentClient.prototype.send = original;
  }
})().catch(error => { console.error(error); process.exitCode=1; });
