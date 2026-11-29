import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { Session, type Config } from '../src/session';

const config: Config = {
  http:'https://api.example.test',ws:'wss://socket.example.test',login:'https://login.example.test',
  redirect:'https://chat.example.test/',clientId:'test-client',vapidPublicKey:'',digest:false,presence:false,
};

function browser(context: TestContext, path = '/') {
  const storage = new Map<string,string>();
  let page = new URL(path,config.redirect);
  const navigations: { url: URL; mode: string }[] = [];
  const globals = {
    sessionStorage: {
      getItem:(key: string) => storage.get(key) ?? null,
      setItem:(key: string, value: string) => storage.set(key,value),
      removeItem:(key: string) => storage.delete(key),
    },
    location: {
      get pathname() { return page.pathname; },
      get search() { return page.search; },
      assign:(value: string) => navigations.push({url:new URL(value),mode:'assign'}),
      replace:(value: string) => navigations.push({url:new URL(value),mode:'replace'}),
    },
    history: {
      replaceState:(_: unknown, title: string, next: string) => { page = new URL(next,config.redirect); },
    },
  };
  for (const [key,value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{configurable:true,value});
    context.after(() => {
      if (original) Object.defineProperty(globalThis,key,original);
      else Reflect.deleteProperty(globalThis,key);
    });
  }
  return {storage,navigations, url:() => page, callback:(query: Record<string,string>) => {
    page = new URL('?'+new URLSearchParams(query),config.redirect);
  }};
}

function tokens(extra: Record<string,unknown> = {}) {
  const payload = Buffer.from(JSON.stringify({sub:'alice',exp:Math.floor(Date.now()/1000)+600,...extra})).toString('base64url');
  return {id_token:`test.${payload}.fixture`,access_token:'test-access',refresh_token:'test-renewal'};
}

test('OAuth sign-in and reload keep credentials in memory and preserve the linked chat', async context => {
  const tab = browser(context,'/?chat=group');
  const credentials = tokens();
  context.mock.method(globalThis,'fetch',async (url: string, options?: RequestInit) => {
    if (url.endsWith('/oauth2/token')) {
      assert.equal((options?.body as URLSearchParams).get('code'),'valid-test-code');
      assert.ok((options?.body as URLSearchParams).get('code_verifier'));
      return Response.json(credentials);
    }
    assert.equal(new Headers(options?.headers).get('authorization'),'Bearer '+credentials.id_token);
    return Response.json({uid:'alice'});
  });
  const first = new Session(config);
  await first.login();
  const {url} = tab.navigations[0];
  assert.equal(url.searchParams.get('code_challenge_method'),'S256');
  tab.callback({code:'valid-test-code',state:url.searchParams.get('state')!});
  const loaded = new Session(config);
  await loaded.callback();
  assert.equal(loaded.signedIn,true);
  assert.deepEqual(await loaded.api('/users/me'),{uid:'alice'});
  assert.equal(tab.url().search,'?chat=group');
  assert.deepEqual([...tab.storage],[['resumeSession','1']]);

  const reloaded = new Session(config);
  assert.equal(reloaded.signedIn,false);
  await reloaded.resume();
  const restoredUrl = tab.navigations[1].url;
  assert.equal(restoredUrl.searchParams.get('prompt'),'none');
  tab.callback({code:'valid-test-code',state:restoredUrl.searchParams.get('state')!});
  await reloaded.callback();
  assert.deepEqual(await reloaded.api('/users/me'),{uid:'alice'});
  assert.equal(tab.url().search,'?chat=group');
  assert.deepEqual([...tab.storage],[['resumeSession','1']]);
});

test('legacy storage is erased and silent login is attempted once when Cognito requires login', async context => {
  const tab = browser(context,'/?chat=group');
  tab.storage.set('tokens',JSON.stringify(tokens()));
  const reloaded = new Session(config);
  assert.equal(reloaded.signedIn,false);
  assert.equal(tab.storage.has('tokens'),false);
  await reloaded.resume();
  assert.equal(tab.navigations.length,1);
  const {url,mode} = tab.navigations[0];
  assert.equal(mode,'replace');
  assert.equal(url.searchParams.get('prompt'),'none');
  assert.equal(tab.storage.has('resumeSession'),false);
  tab.callback({error:'login_required',state:url.searchParams.get('state')!});
  const callback = new Session(config);
  await callback.callback();
  await callback.resume();
  assert.equal(tab.navigations.length,1);
  assert.equal(tab.url().search,'?chat=group');
  assert.equal(callback.signedIn,false);
  assert.equal(tab.storage.size,0);
});

test('reauthentication for deletion stays tied to the challenge and clears data on logout', async context => {
  const tab = browser(context);
  const challenge = {uid:'alice',challenge:'action-challenge'};
  const credentials = tokens({nonce:challenge.challenge});
  context.mock.method(globalThis,'fetch',async (url: string, options?: RequestInit) => {
    if (url.endsWith('/oauth2/token')) return Response.json(credentials);
    assert.equal(url,config.http+'/v1/session/logout');
    assert.deepEqual(JSON.parse(String(options?.body)),{refreshToken:credentials.refresh_token});
    return Response.json({});
  });
  await new Session(config).login(false,challenge);
  const {url} = tab.navigations[0];
  assert.equal(url.searchParams.get('prompt'),'login');
  assert.equal(url.searchParams.get('nonce'),challenge.challenge);
  tab.callback({code:'valid-test-code',state:url.searchParams.get('state')!});
  const loaded = new Session(config);
  assert.equal(await loaded.callback(),challenge.uid);
  assert.equal(loaded.signedIn,true);
  await loaded.revoke();
  loaded.logout();
  assert.equal(tab.navigations[1].url.pathname,'/logout');
  assert.equal(loaded.signedIn,false);
  assert.equal(tab.storage.size,0);
});

test('an expiring token is renewed once for concurrent API requests without storing credentials', async context => {
  const tab = browser(context);
  const expired = tokens({exp:1});
  const fresh = tokens();
  let renewals = 0;
  context.mock.method(globalThis,'fetch',async (url: string, options?: RequestInit) => {
    if (url.endsWith('/oauth2/token')) {
      const body = options?.body as URLSearchParams;
      if (body.get('grant_type') === 'authorization_code') return Response.json(expired);
      assert.equal(body.get('refresh_token'),expired.refresh_token);
      renewals++;
      return Response.json({id_token:fresh.id_token,access_token:fresh.access_token});
    }
    assert.equal(new Headers(options?.headers).get('authorization'),'Bearer '+fresh.id_token);
    return Response.json({uid:'alice'});
  });
  await new Session(config).login();
  tab.callback({code:'valid-test-code',state:tab.navigations[0].url.searchParams.get('state')!});
  const loaded = new Session(config);
  await loaded.callback();
  await Promise.all([loaded.api('/users/me'),loaded.api('/conversations')]);
  assert.equal(renewals,1);
  assert.deepEqual([...tab.storage],[['resumeSession','1']]);
});
