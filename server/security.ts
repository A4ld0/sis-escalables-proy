import { createHash } from 'node:crypto';
import { CognitoIdentityProviderClient, RevokeTokenCommand } from '@aws-sdk/client-cognito-identity-provider';
import { check, del, get, isConditionalFailure, put, requireThat, ttl, user } from './data';

export function identifier(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value) ? value : undefined;
}

const revokedKey = (sessionId: string) => 'REVOKED#' + sessionId;

export async function sessionActive(uid: string, sessionId: unknown) {
  const id = identifier(sessionId);
  return Boolean(id && !await get(user(uid), revokedKey(id)));
}

export const checkSession = (uid: string, sessionId: string) =>
  check(user(uid), revokedKey(sessionId), 'attribute_not_exists(pk)');

export async function revokeSession(uid: string, sessionId: string, refreshToken: unknown) {
  // Retain the marker through the original refresh token's lifetime and any final ID token.
  await put({ pk: user(uid), sk: revokedKey(sessionId), ttl: ttl(31 * 86400) });
  if (typeof refreshToken !== 'string' || !refreshToken || refreshToken.length > 16000 || !process.env.USER_POOL_CLIENT) return;
  try {
    await new CognitoIdentityProviderClient({}).send(new RevokeTokenCommand({
      ClientId: process.env.USER_POOL_CLIENT, Token: refreshToken,
    }), { abortSignal: AbortSignal.timeout(2500) });
  } catch (error) {
    console.warn({ event: 'cognito_revocation_failed', name: (error as Error).name });
  }
}

export const pushKey = (endpoint: string) => 'PUSH#' + createHash('sha256').update(endpoint).digest('hex');

export async function activePushDevice(uid: string, device: Record<string, any>) {
  if (typeof device.endpoint !== 'string' || device.ttl <= ttl(0) || !identifier(device.sessionId)) return false;
  const binding = await get(pushKey(device.endpoint), 'BINDING');
  return binding?.uid === uid && binding.device === device.sk && binding.sessionId === device.sessionId
    && binding.ttl > ttl(0) && await sessionActive(uid, device.sessionId);
}

export async function dropPushBinding(uid: string, device: Record<string, any> | undefined) {
  if (!device?.endpoint || !device.sessionId) return;
  try {
    await del(pushKey(device.endpoint), 'BINDING', 'uid = :uid AND device = :device AND sessionId = :session',
      { ':uid':uid, ':device':device.sk, ':session':device.sessionId });
  } catch (error) {
    if (!isConditionalFailure(error)) throw error;
  }
}

export function auditAction(method: string, path: string[], input: Record<string, unknown>) {
  const [resource, id, section, target] = path;
  if (resource === 'account') {
    if (!id && method === 'DELETE') return { action: 'account.delete.request' };
    if (id === 'deletion-challenge' && method === 'POST') return { action: 'account.delete.challenge' };
    if (id === 'export' && method === 'GET') return { action: 'account.export' };
  }
  if (resource === 'session' && id === 'logout' && method === 'POST') return { action: 'session.revoke' };
  if (resource === 'blocks' && id && ['POST','DELETE'].includes(method)) {
    return { action: method === 'POST' ? 'user.block' : 'user.unblock', target: identifier(id) };
  }
  if (resource === 'reports' && method === 'POST') return { action: 'conversation.report', target: identifier(input.cid) };
  if (resource !== 'conversations' || !id) return;
  const conversation = identifier(id);
  if (section === 'owner' && method === 'PUT') return { action: 'conversation.transfer', conversation, target: identifier(input.uid) };
  if (section === 'members' && method === 'POST') return { action: 'conversation.member.add', conversation, target: identifier(input.uid) };
  if (section === 'members' && target === 'me' && method === 'DELETE') return { action: 'conversation.leave', conversation };
  if (!section && method === 'DELETE') return { action: 'conversation.delete', conversation };
}

export function protectedSession(claims: Record<string, unknown>) {
  const id = identifier(claims.origin_jti);
  requireThat(id, 401, 'Inicia sesión nuevamente.');
  return id;
}
