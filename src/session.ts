export interface Config {
  http: string; ws: string; login: string; clientId: string; redirect: string; vapidPublicKey: string; digest: boolean; presence: boolean;
}
interface Tokens { id_token: string; access_token: string; refresh_token?: string; }
interface AuthorizationAttempt { verifier: string; state: string; deletion?: { uid: string; challenge: string }; }
export class ApiError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
const encode = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
export function decode(value: string) {
  return Uint8Array.from(atob(value.replace(/-/g,'+').replace(/_/g,'/').padEnd(Math.ceil(value.length/4)*4,'=')), c => c.charCodeAt(0));
}
const tokenClaims = (token: string) => JSON.parse(new TextDecoder().decode(decode(token.split('.')[1])));
export class Session {
  tokens: Tokens | undefined = JSON.parse(sessionStorage.getItem('tokens') ?? 'null') ?? undefined;
  private refresh?: Promise<void>;
  private closed = false;
  constructor(readonly config: Config) {}
  async login(signup = false, deletion?: AuthorizationAttempt['deletion']) {
    const verifier = encode(crypto.getRandomValues(new Uint8Array(48)));
    const state = crypto.randomUUID();
    sessionStorage.setItem('oauth',JSON.stringify({verifier,state,deletion}));
    const challenge = encode(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(verifier))));
    const params = new URLSearchParams({client_id:this.config.clientId,response_type:'code',redirect_uri:this.config.redirect,
      scope:'openid email profile',state,code_challenge:challenge,code_challenge_method:'S256'});
    if (deletion) {
      params.set('prompt','login');
      params.set('nonce',deletion.challenge);
    }
    location.assign(this.config.login+(signup?'/signup?':'/oauth2/authorize?')+params);
  }
  async callback() {
    const params = new URLSearchParams(location.search);
    if (!params.has('code') && !params.has('error')) return;
    history.replaceState(null,'',location.pathname);
    const pending = JSON.parse(sessionStorage.getItem('oauth') ?? 'null') as AuthorizationAttempt | null;
    sessionStorage.removeItem('oauth');
    if (!pending || params.get('state') !== pending.state || !params.has('code')) throw new Error('No se pudo completar el inicio de sesión.');
    const tokens = await this.exchange({grant_type:'authorization_code',code:params.get('code')!,code_verifier:pending.verifier,redirect_uri:this.config.redirect});
    if (pending.deletion) {
      const claims = tokenClaims(tokens.id_token);
      if (claims.sub !== pending.deletion.uid || claims.nonce !== pending.deletion.challenge) {
        throw new Error('Identifícate con la cuenta que quieres borrar.');
      }
    }
    this.storeTokens(tokens);
    return pending.deletion?.uid;
  }
  private async exchange(fields: Record<string,string>) {
    const result = await fetch(this.config.login+'/oauth2/token',{method:'POST',signal:AbortSignal.timeout(10000),
      body:new URLSearchParams({client_id:this.config.clientId,...fields})});
    if (!result.ok) throw new Error('La sesión terminó. Vuelve a iniciar sesión.');
    return await result.json() as Tokens;
  }
  private storeTokens(tokens: Tokens) {
    if (this.closed) throw new Error('La sesión terminó.');
    this.tokens = tokens;
    sessionStorage.setItem('tokens',JSON.stringify(tokens));
  }
  async token() {
    if (!this.tokens) throw new Error('Inicia sesión.');
    const claims = tokenClaims(this.tokens.id_token);
    if (claims.exp*1000 < Date.now()+60000) {
      const refresh_token = this.tokens.refresh_token;
      if (!refresh_token) throw new Error('La sesión terminó.');
      this.refresh ??= this.exchange({grant_type:'refresh_token',refresh_token})
        .then(next => this.storeTokens({...next,refresh_token:next.refresh_token ?? refresh_token}))
        .finally(() => { this.refresh = undefined; });
      await this.refresh;
    }
    return this.tokens.id_token;
  }
  async revoke() {
    await this.token();
    await this.api('/session/logout','POST',{refreshToken:this.tokens?.refresh_token},AbortSignal.timeout(6000));
  }
  clear() {
    this.closed = true;
    this.tokens = undefined;
    sessionStorage.removeItem('oauth');
    sessionStorage.removeItem('tokens');
  }
  logout() {
    this.clear();
    location.assign(this.config.login+'/logout?'+new URLSearchParams({client_id:this.config.clientId,logout_uri:this.config.redirect}));
  }
  async api<T = any>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
    const result = await fetch(this.config.http+'/v1'+path,{method,signal,headers:{Authorization:'Bearer '+await this.token(),
      ...(body===undefined?{}:{'Content-Type':'application/json'})},body:body===undefined?undefined:JSON.stringify(body)});
    const data = await result.json();
    if (!result.ok) throw new ApiError(result.status,data.error ?? 'No se pudo completar la solicitud.');
    return data;
  }
}
export interface Pending { uid: string; cid: string; text: string; clientMessageId: string; expiresAt: number; }
export const pendingLifetime = 24 * 60 * 60 * 1000;
const openQueue = () => new Promise<IDBDatabase>((resolve,reject) => {
  const request = indexedDB.open('chat-outbox',1);
  request.onupgradeneeded = () => request.result.createObjectStore('pending',{keyPath:'clientMessageId'});
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});
export async function queue<T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T>) {
  const db = await openQueue();
  try {
    return await new Promise<T>((resolve,reject) => {
      const tx = db.transaction('pending',mode);
      const request = fn(tx.objectStore('pending'));
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error);
      tx.onerror = () => reject(tx.error);
    });
  } finally { db.close(); }
}

export async function pendingMessages(uid: string, clear = false) {
  const now = Date.now();
  const valid = (item: Pending) => Number.isFinite(item.expiresAt) && item.expiresAt > now;
  const items = await queue<Pending[]>('readwrite', store => {
    const request = store.getAll() as IDBRequest<Pending[]>;
    request.onsuccess = () => {
      for (const item of request.result) {
        if (!valid(item) || clear && item.uid === uid) store.delete(item.clientMessageId);
      }
    };
    return request;
  });
  return clear ? [] : items.filter(item => item.uid === uid && valid(item));
}

