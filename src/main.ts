import { Component, computed, effect, ElementRef, LOCALE_ID, OnDestroy, OnInit, signal, viewChild } from '@angular/core';
import { bootstrapApplication } from '@angular/platform-browser';
import { FormsModule } from '@angular/forms';
import { DatePipe, NgTemplateOutlet, registerLocaleData } from '@angular/common';
import localeEsMx from '@angular/common/locales/es-MX';
import { ApiError, Config, decode, Pending, pendingLifetime, pendingMessages, queue, Session } from './session';
import { clearHistory, Message, readHistory, recentMessageLimit, SavedHistory, writeHistory } from './history';

interface Person { uid: string; username: string; displayName: string; status: string; avatarUrl: string; lastSeenAt?: string; online?: boolean; role?: string; relationship?: string; lastReadSeq?: number; lastDeliveredSeq?: number; }
interface Conversation { cid: string; name: string; type: 'direct'|'group'; role: string; unread: number; cacheVersion?: string; peer?: string; }
interface HistoryPage { items: Message[]; cursor?: string; cacheVersion?: string; reset?: boolean; }
interface OpenHistory { cid: string; syncing: boolean; lastSeq?: number; version?: string; cached?: SavedHistory; savedVersion?: string; pendingSeq?: number; olderCursor?: string; }
const cursorSequence = (cursor?: string) => cursor && /^MSG#\d{16}$/.test(cursor) ? Number(cursor.slice(4)) : undefined;

@Component({
  selector:'chat-root', imports:[FormsModule,DatePipe,NgTemplateOutlet], templateUrl:'./chat.html',
})
class Chat implements OnInit, OnDestroy {
  readonly error = signal('');
  readonly notice = signal('');
  readonly ready = signal(false);
  readonly connected = signal(false);
  readonly profile = signal<Person | null>(null);
  readonly conversations = signal<Conversation[]>([]);
  readonly contacts = signal<Person[]>([]);
  readonly blocked = signal<Person[]>([]);
  readonly results = signal<Person[]>([]);
  readonly selected = signal<Conversation | null>(null);
  readonly members = signal<Person[]>([]);
  readonly messages = signal<Message[]>([]);
  readonly outbox = signal<Pending[]>([]);
  readonly typing = signal(false);
  readonly older = signal(false);
  readonly moreInbox = signal(false);
  readonly tab = signal<'chats'|'contacts'|'profile'>('chats');
  readonly details = signal(false);
  readonly candidates = computed(() => this.contacts().filter(p => p.relationship === 'accepted' && !this.members().some(m => m.uid === p.uid)));
  private readonly scroller = viewChild<ElementRef<HTMLElement>>('scroller');
  private keepScroll = false;
  session?: Session;
  search = '';
  groupName = '';
  text = '';
  reportReason = '';
  editName = '';
  editStatus = '';
  editAvatar = '';
  private ws?: WebSocket;
  private retry?: ReturnType<typeof setTimeout>;
  private timer?: ReturnType<typeof setInterval>;
  private typingTimer?: ReturnType<typeof setTimeout>;
  private heartbeat?: ReturnType<typeof setInterval>;
  private attempts = 0;
  private expires?: ReturnType<typeof setTimeout>;
  private flushing = false;
  private history?: OpenHistory;
  private cursor?: string;
  private inboxPaged = false;
  private destroyed = false;
  constructor() {
    effect(() => {
      this.messages(); this.outbox();
      const el = this.scroller()?.nativeElement;
      if (!el) return;
      if (this.keepScroll) { this.keepScroll = false; return; }
      setTimeout(() => el.scrollTop = el.scrollHeight);
    });
  }
  get push() { return Boolean(this.session?.config.vapidPublicKey); }
  get digest() { return Boolean(this.session?.config.digest); }
  async ngOnInit() {
    await this.run(async () => {
      const response = await fetch('/config.json',{cache:'no-store'});
      if (!response.ok) throw new Error('Falta la configuración del entorno.');
      const config = await response.json() as Config;
      this.session = new Session(config);
      if (sessionStorage.getItem('logoutOffline')) {
        sessionStorage.removeItem('logoutOffline');
        this.notice.set('La sesión se cerró en este dispositivo. No se pudo confirmar su revocación en el servidor.');
      }
      let deleting: string | undefined;
      try {
        deleting = await this.session.callback();
        if (!this.session.signedIn) {
          await this.session.resume();
          return;
        }
      } finally {
        this.ready.set(true);
      }
      if (deleting && confirm('¿Confirmas que quieres borrar definitivamente tu cuenta?')) {
        await this.session.api('/account','DELETE');
        await this.finishSession(deleting);
        return;
      }
      const me = await this.session.api<Person>('/users/me');
      if (localStorage.getItem('pushOwner') !== me.uid) await this.clearBrowserPush().catch(() => {});
      this.profile.set(me);
      this.editName = me.displayName;
      this.editStatus = me.status;
      this.editAvatar = me.avatarUrl;
      await Promise.all([this.inbox(),this.refreshContacts(),this.refreshQueue().catch(() => {}),this.refreshBlocks()]);
      const cid = new URLSearchParams(location.search).get('chat');
      if (cid) {
        await this.run(async () => {
          try {
            const conversation = this.conversations().find(c => c.cid === cid)
              ?? await this.session!.api<Conversation>('/conversations/'+encodeURIComponent(cid));
            await this.select(conversation);
          } catch (error) {
            if (error instanceof ApiError && [401,403,404].includes(error.status)) {
              this.rememberConversation();
              await clearHistory(me.uid,cid);
            }
            throw error;
          }
        });
      }
      void this.connect();
      this.timer = setInterval(() => void Promise.allSettled([this.flush(),this.sync(),this.inbox()]),8000);
    });
  }
  ngOnDestroy() {
    this.destroyed = true;
    this.history = undefined;
    this.ws?.close();
    clearTimeout(this.retry);
    clearTimeout(this.expires);
    clearTimeout(this.typingTimer);
    clearInterval(this.timer);
    clearInterval(this.heartbeat);
  }
  async run(action: () => Promise<unknown>) {
    this.error.set('');
    try { await action(); }
    catch (error) { this.error.set((error as Error).message); }
  }
  login(signup = false) { return this.run(() => this.session!.login(signup)); }
  async logout() {
    const uid = this.profile()?.uid;
    if (this.outbox().length && !confirm('Cerrar sesión descartará los mensajes pendientes de este dispositivo. ¿Continuar?')) return;
    try {
      await this.session!.revoke();
    } catch {
      sessionStorage.setItem('logoutOffline','1');
    }
    await this.finishSession(uid);
  }
  private async finishSession(uid?: string) {
    this.ngOnDestroy();
    this.session!.clear();
    this.profile.set(null);
    this.messages.set([]);
    this.outbox.set([]);
    await Promise.allSettled([
      this.clearBrowserPush(),
      ...(uid ? [clearHistory(uid),pendingMessages(uid,true)] : []),
    ]);
    this.session!.logout();
  }
  private async clearBrowserPush() {
    localStorage.removeItem('pushOwner');
    localStorage.removeItem('deviceId');
    const registration = await navigator.serviceWorker?.getRegistration();
    if (!registration) return;
    const subscription = await registration.pushManager?.getSubscription();
    if (subscription) await subscription.unsubscribe();
    for (const notification of await registration.getNotifications()) notification.close();
  }
  private async connect() {
    if (this.destroyed) return;
    try {
      const {ticket,expires} = await this.session!.api<{ticket:string;expires:number}>('/socket','POST');
      if (this.destroyed) return;
      const ws = new WebSocket(this.session!.config.ws+'?'+new URLSearchParams({ticket}));
      this.ws = ws;
      this.expires = setTimeout(() => ws.close(),Math.max(1000,expires*1000-Date.now()-15000));
      ws.onopen = () => {
        this.connected.set(true);
        const heartbeat = () => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({action:'heartbeat'})); };
        if (this.session!.config.presence) {
          heartbeat();
          this.heartbeat = setInterval(heartbeat,25000);
        }
        this.attempts = 0;
        void this.run(() => Promise.all([this.flush(),this.sync()]));
      };
      ws.onclose = () => { clearInterval(this.heartbeat); this.connected.set(false); this.scheduleReconnect(); };
      ws.onmessage = event => {
        if (this.destroyed) return;
        const data = JSON.parse(event.data);
        if (data.kind === 'typing' && data.cid === this.selected()?.cid) {
          this.typing.set(true);
          clearTimeout(this.typingTimer);
          this.typingTimer = setTimeout(() => this.typing.set(false),4000);
        }
        if (data.kind === 'ack' && typeof data.clientMessageId === 'string') {
          void this.run(async () => { await queue('readwrite',s => s.delete(data.clientMessageId)); await this.refreshQueue(); await this.sync(); });
        }
        if (data.kind === 'message' && data.cid !== this.selected()?.cid) {
          void this.session!.api('/conversations/'+data.cid+'/delivered','POST',{seq:data.seq}).catch(() => {});
        }
        const history = this.history;
        if (data.kind === 'message' && history && data.cid === history.cid) {
          if (history.syncing) {
            history.pendingSeq = Math.max(history.pendingSeq ?? 0,data.seq);
          } else if (history.lastSeq !== undefined && data.seq === history.lastSeq+1) {
            history.lastSeq = data.seq;
            this.merge([data]);
            void this.persistHistory(history);
            void this.run(() => this.receipts(data.cid,data.seq));
          } else if (data.seq > (history.lastSeq ?? 0)) void this.run(() => this.sync());
        }
      };
    } catch { this.scheduleReconnect(); }
  }
  private scheduleReconnect() {
    if (this.destroyed) return;
    clearTimeout(this.retry);
    clearTimeout(this.expires);
    this.retry = setTimeout(() => void this.connect(),Math.random()*Math.min(30000,1000*2**Math.min(++this.attempts,5)));
  }
  async inbox(more = false) {

    const data = await this.session!.api<{items:Conversation[];cursor?:string}>('/conversations'+(more?'?cursor='+encodeURIComponent(this.cursor??''):''));
    const prior = this.conversations();
    if (more || !this.inboxPaged) {
      this.cursor = data.cursor;
      this.moreInbox.set(data.cursor !== undefined);
    }
    if (more) this.inboxPaged = true;
    this.conversations.set(more
      ? [...prior,...data.items.filter(item => !prior.some(c=>c.cid===item.cid))]
      : [...data.items,...(this.inboxPaged ? prior.slice(30).filter(item => !data.items.some(c=>c.cid===item.cid)) : [])]);
    const selected = this.selected();
    if (selected) {
      const latest = this.conversations().find(c=>c.cid===selected.cid);
      if (latest) this.selected.set(latest);
    }
  }
  loadInbox() { return this.run(() => this.inbox(true)); }
  loadContacts() { return this.run(() => this.refreshContacts()); }
  refreshContacts() { return this.session!.api<Person[]>('/contacts').then(data => this.contacts.set(data)); }
  private refreshBlocks() { return this.session!.api<Person[]>('/blocks').then(data => this.blocked.set(data)); }
  find() { return this.run(async () => this.results.set(await this.session!.api('/users/search?q='+encodeURIComponent(this.search)))); }
  invite(person: Person) { return this.run(async () => { await this.session!.api('/contacts/'+person.uid,'POST'); await this.refreshContacts(); }); }
  newConversation(person?: Person) {
    return this.run(async () => {
      const {cid,conversation} = await this.session!.api('/conversations','POST',person?{type:'direct',peer:person.uid}:{type:'group',name:this.groupName});
      this.groupName = '';
      await this.inbox();
      const found = this.conversations().find(item=>item.cid===cid);
      if (found || conversation) await this.select(found ?? conversation);
    });
  }
  select(c: Conversation) {
    return this.run(async () => {
      const history: OpenHistory = {cid:c.cid,syncing:true};
      this.history = history;
      this.selected.set(c);
      this.tab.set('chats');
      this.rememberConversation(c.cid);
      this.messages.set([]);
      this.members.set([]);
      this.older.set(false);
      this.typing.set(false);
      const uid = this.profile()?.uid;
      if (uid) history.cached = await readHistory(uid,c.cid);
      if (this.history !== history) return;
      history.savedVersion = history.cached?.version;
      if (history.cached && this.selected()?.cacheVersion === history.cached.version) {
        this.restoreHistory(history,history.cached);
      }
      history.syncing = false;
      await this.sync();
    });
  }
  close() {
    this.history = undefined;
    this.selected.set(null);
    this.details.set(false);
    this.messages.set([]);
    this.members.set([]);
    this.rememberConversation();
  }
  private rememberConversation(cid?: string) {
    const url = new URL(location.href);
    if (cid) url.searchParams.set('chat',cid);
    else url.searchParams.delete('chat');
    if (url.href !== location.href) window.history.replaceState(window.history.state,'',url);
  }
  private restoreHistory(history: OpenHistory, cached: SavedHistory) {
    this.messages.set(cached.messages);
    this.older.set(cached.older);
    history.olderCursor = cached.olderCursor;
    history.lastSeq = cached.lastSeq;
    history.version = cached.version;
    history.cached = undefined;
  }
  loadOlder() {
    return this.run(async () => {
      const history = this.history;
      const seq = cursorSequence(history?.olderCursor) ?? this.messages()[0]?.seq;
      if (!history || !seq) return;
      const page = await this.session!.api<HistoryPage>('/conversations/'+history.cid+'/messages?beforeSeq='+seq);
      if (this.history !== history || (cursorSequence(history.olderCursor) ?? this.messages()[0]?.seq) !== seq) return;
      if (page.cacheVersion !== history.version) { await this.sync(); return; }
      this.keepScroll = true;
      this.merge(page.items);
      history.olderCursor = page.cursor;
      this.older.set(Boolean(page.cursor));
      await this.persistHistory(history);
    });
  }
  private merge(incoming: Message[]) {
    this.messages.update(old => Array.from(new Map([...old,...incoming].map(message=>[message.seq,message])).values()).sort((a,b)=>a.seq-b.seq));
  }
  private async receipts(cid: string, seq: number) {
    if (!seq) return;
    await this.session!.api('/conversations/'+cid+'/delivered','POST',{seq});
    if (document.visibilityState === 'visible') await this.session!.api('/conversations/'+cid+'/read','POST',{seq});
  }
  private async sync() {
    const history = this.history;
    if (!history || history.syncing) return;
    history.syncing = true;
    history.pendingSeq = undefined;
    try {
      const path = '/conversations/'+history.cid;
      const cached = history.cached;
      let after = history.lastSeq ?? cached?.lastSeq;
      let version = history.version ?? cached?.version;
      let page: HistoryPage;
      do {
        const params = new URLSearchParams();
        if (after !== undefined) params.set('afterSeq',String(after));
        if (version) params.set('cacheVersion',version);
        page = await this.session!.api<HistoryPage>(path+'/messages'+(params.size ? '?'+params : ''));
        if (this.history !== history) return;
        if (version && version !== page.cacheVersion && !page.reset) {
          // A server without cache validation must supply a fresh history window.
          page = await this.session!.api<HistoryPage>(path+'/messages');
          if (this.history !== history) return;
          after = undefined;
        }
        const latestPage = after === undefined || page.reset;
        if (latestPage) {
          this.messages.set([]);
          this.older.set(Boolean(page.cursor));
          history.olderCursor = page.cursor;
          after = 0;
        } else if (history.cached) {
          this.restoreHistory(history,history.cached);
        }
        history.cached = undefined;
        this.merge(page.items);
        const previous = after ?? 0;
        after = Math.max(previous,cursorSequence(page.cursor) ?? 0,...page.items.map(m=>m.seq));
        history.lastSeq = after;
        version = history.version = page.cacheVersion;
        if (latestPage || after > previous) await this.persistHistory(history);
        if (this.history !== history) return;
        if (latestPage || after === previous) break;
      } while (page.cursor);
      const members = await this.session!.api<Person[]>(path+'/members');
      if (this.history !== history) return;
      this.members.set(members);
      await this.receipts(history.cid,after ?? 0);
    } catch (error) {
      if (this.history !== history) return;
      if (error instanceof ApiError && [401,403,404].includes(error.status)) {
        this.history = undefined;
        this.selected.set(null);
        this.messages.set([]);
        this.rememberConversation();
        const uid = this.profile()?.uid;
        if (uid) await clearHistory(uid,history.cid);
      }
      throw error;
    } finally { history.syncing = false; }
    if (this.history === history && (history.pendingSeq ?? 0) > (history.lastSeq ?? 0)) await this.sync();
  }
  private async persistHistory(history: OpenHistory) {
    const uid = this.profile()?.uid;
    if (this.history !== history || !uid || !history.version || history.lastSeq === undefined) return;
    const messages = this.messages();
    const recent = messages.slice(-recentMessageLimit).map(({seq,senderId,text,createdAt,hidden}) => (
      {seq,senderId,text,createdAt,hidden}
    ));
    const saved = await writeHistory(uid,history.cid,{
      messages:recent,lastSeq:history.lastSeq,older:this.older() || messages.length > recent.length,
      olderCursor:messages.length > recent.length ? undefined : history.olderCursor,version:history.version,
    },history.savedVersion);
    if (saved) history.savedVersion = saved;
  }
  private async refreshQueue() {
    const uid = this.profile()?.uid;
    if (!uid) return;
    const items = await pendingMessages(uid);
    if (this.profile()?.uid === uid) this.outbox.set(items);
  }
  send() {
    return this.run(async () => {
      const c = this.selected(), me = this.profile(), text = this.text.trim();
      if (!c || !me || !text) return;
      const item: Pending = {uid:me.uid,cid:c.cid,text,clientMessageId:crypto.randomUUID(),expiresAt:Date.now()+pendingLifetime};
      await queue('readwrite',store=>store.put(item));
      this.text = '';
      await this.refreshQueue();
      if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({action:'sendMessage',...item}));
      else await this.flush();
    });
  }
  private async flush() {
    if (this.flushing || !navigator.onLine) return;
    this.flushing = true;
    try {
      let failure: unknown;
      await this.refreshQueue();
      for (const item of this.outbox()) {
        try {
          await this.session!.api('/conversations/'+item.cid+'/messages','POST',item);
          await queue('readwrite',store=>store.delete(item.clientMessageId));
        } catch (error) {
          failure ??= error;
          if (error instanceof ApiError && [401,429].includes(error.status)) break;
          if (!navigator.onLine) break;
        }
      }
      if (failure) throw failure;
    } finally { this.flushing = false; await this.refreshQueue(); }
  }
  discard(item: Pending) { return this.run(async () => { await queue('readwrite',store=>store.delete(item.clientMessageId)); await this.refreshQueue(); }); }
  enter(event: Event) {
    if ((event as KeyboardEvent).shiftKey) return;
    event.preventDefault();
    void this.send();
  }
  typingEvent() {
    if (this.ws?.readyState === WebSocket.OPEN && this.selected()) this.ws.send(JSON.stringify({action:'typing',cid:this.selected()!.cid}));
  }
  peer(c: Conversation): Person | undefined {
    if (c.type !== 'direct') return undefined;
    const uid = c.peer ?? (this.selected()?.cid===c.cid ? this.members().find(x=>x.uid!==this.profile()?.uid)?.uid : undefined);
    return this.members().find(x=>x.uid===uid) ?? this.contacts().find(x=>x.uid===uid);
  }
  label(c: Conversation) {
    if (c.name) return c.name;
    return this.peer(c)?.displayName ?? 'Chat individual';
  }
  subtitle(c: Conversation) {
    if (c.type === 'group') return this.members().length ? this.members().length+' miembros' : 'Grupo';
    const peer = this.members().find(x=>x.uid!==this.profile()?.uid);
    return peer?.online ? 'En línea' : peer?.lastSeenAt ? 'Últ. vez '+new Date(peer.lastSeenAt).toLocaleString('es-MX',{dateStyle:'short',timeStyle:'short'}) : '';
  }
  initials(name = '') { return (name.match(/[\p{L}\p{N}]+/gu) ?? []).slice(0,2).map(w=>w[0]).join('').toUpperCase() || '?'; }
  tile(seed = '') { let h = 0; for (const ch of seed) h = (h*31 + ch.charCodeAt(0)) % 4; return h; }
  roleName(role?: string) { return ({owner:'Propietario',admin:'Admin',member:'Miembro'} as Record<string,string>)[role ?? ''] ?? ''; }
  isBlocked(person: Person) { return this.blocked().some(b=>b.uid===person.uid); }
  newDay(index: number) {
    const list = this.messages(), current = list[index]?.createdAt, previous = list[index-1]?.createdAt;
    return Boolean(current) && (!previous || new Date(current!).toDateString() !== new Date(previous).toDateString());
  }
  private sameRun(a?: Message, b?: Message) {
    return Boolean(a?.createdAt && b?.createdAt && !a.hidden && !b.hidden && a.senderId === b.senderId
      && new Date(a.createdAt).toDateString() === new Date(b.createdAt).toDateString()
      && Math.abs(Date.parse(b.createdAt) - Date.parse(a.createdAt)) < 5*60000);
  }
  startsRun(index: number) { const list = this.messages(); return !this.sameRun(list[index-1],list[index]); }
  endsRun(index: number) { const list = this.messages(); return !this.sameRun(list[index],list[index+1]); }
  author(message: Message) { return this.members().find(x=>x.uid===message.senderId) ?? {uid:message.senderId,displayName:this.sender(message)}; }
  sender(message: Message) { return this.members().find(x=>x.uid===message.senderId)?.displayName ?? 'Usuario'; }
  delivery(message: Message) {
    const peers = this.members().filter(m=>m.uid!==this.profile()?.uid);
    if (peers.length && peers.every(p=>(p.lastReadSeq??0)>=message.seq)) return 'Leído';
    if (peers.length && peers.every(p=>(p.lastDeliveredSeq??0)>=message.seq)) return 'Entregado';
    return 'Enviado';
  }
  add(person: Person, role: string) {
    return this.run(async () => {
      const c = this.selected()!;
      await this.session!.api('/conversations/'+c.cid+'/members','POST',{uid:person.uid,role});
      await this.select(c);
    });
  }
  transfer(person: Person) {
    return this.run(async () => {
      const c = this.selected()!;
      await this.session!.api('/conversations/'+c.cid+'/owner','PUT',{uid:person.uid});
      await this.inbox();
      await this.select({...c,role:'admin'});
    });
  }
  moderate(remove: boolean) {
    return this.run(async () => {
      const c = this.selected()!;
      if (!confirm(remove?'¿Eliminar el grupo?':'¿Salir de la conversación?')) return;
      await this.session!.api('/conversations/'+c.cid+(remove?'':'/members/me'),'DELETE');
      if (this.history?.cid === c.cid) {
        this.history = undefined;
        this.selected.set(null);
        this.messages.set([]);
        this.rememberConversation();
      }
      const uid = this.profile()?.uid;
      if (uid) await clearHistory(uid,c.cid);
      this.conversations.set([]);
      this.inboxPaged = false;
      await this.inbox();
    });
  }
  block(person: Person, unblock = false) {
    return this.run(async () => {
      await this.session!.api('/blocks/'+person.uid,unblock?'DELETE':'POST');
      this.conversations.update(items => items.map(item => ({...item,cacheVersion:undefined})));
      const c = this.selected();
      await Promise.all([
        c ? this.select({...c,cacheVersion:undefined}) : undefined,
        this.refreshBlocks(),this.refreshContacts(),this.inbox(),
      ]);
      this.notice.set(unblock?'Usuario desbloqueado.':'Usuario bloqueado.');
    });
  }
  report() {
    return this.run(async () => {
      await this.session!.api('/reports','POST',{cid:this.selected()!.cid,reason:this.reportReason});
      this.reportReason = '';
      this.notice.set('Reporte guardado.');
    });
  }
  saveProfile() {
    return this.run(async () => this.profile.set(await this.session!.api('/users/me','PATCH',{displayName:this.editName,status:this.editStatus,avatarUrl:this.editAvatar})));
  }
  enablePush() {
    return this.run(async () => {
      const uid = this.profile()?.uid;
      if (!uid) return;
      if (localStorage.getItem('pushOwner') !== uid) await this.clearBrowserPush();
      const registration = await navigator.serviceWorker.register('/sw.js');
      const ready = await navigator.serviceWorker.ready;
      const subscription = await ready.pushManager.getSubscription() ?? await registration.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:decode(this.session!.config.vapidPublicKey)});
      const deviceId = localStorage.getItem('deviceId') ?? crypto.randomUUID();
      localStorage.setItem('deviceId',deviceId);
      await this.session!.api('/devices/'+deviceId,'PUT',subscription.toJSON());
      localStorage.setItem('pushOwner',uid);
      this.notice.set('Notificaciones activadas.');
    });
  }
  setDigest(digest: boolean) { return this.run(async () => { await this.session!.api('/account/notifications','PUT',{digest}); this.notice.set('Preferencia guardada.'); }); }
  exportData() {
    return this.run(async () => {
      const items = [];
      let cursor: string | undefined;
      do {
        const page: {items:any[];cursor?:string} = await this.session!.api('/account/export'+(cursor?'?cursor='+encodeURIComponent(cursor):''));
        items.push(...page.items);
        cursor = page.cursor;
      } while (cursor);
      const url = URL.createObjectURL(new Blob([JSON.stringify({items},null,2)],{type:'application/json'}));
      const a = document.createElement('a');
      a.href = url; a.download = 'mis-datos.json'; a.click();
      setTimeout(()=>URL.revokeObjectURL(url),1000);
    });
  }
  deleteAccount() {
    return this.run(async () => {
      const uid = this.profile()?.uid;
      if (!uid || !confirm('¿Quieres verificar tu identidad para solicitar el borrado de la cuenta?')) return;
      const {challenge} = await this.session!.api<{challenge:string}>('/account/deletion-challenge','POST');
      await this.session!.login(false,{uid,challenge});
    });
  }
}
registerLocaleData(localeEsMx);
bootstrapApplication(Chat,{providers:[{provide:LOCALE_ID,useValue:'es-MX'}]}).catch(console.error);








