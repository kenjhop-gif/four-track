import type { BrowserContext, Route } from '@playwright/test';

interface Stored {
  id: string;
  name: string;
  trashed: boolean;
  parents: string[];
  appProperties: Record<string, string>;
  modifiedTime: string;
  data: Buffer<ArrayBuffer>;
}

/** Stands in for Google sign-in and Drive, shared between any number of devices. */
export class FakeDrive {
  files: Stored[] = [];
  /** Return true to cut the connection after the request has, or has not, taken effect. */
  dropBefore: (what: string) => boolean = () => false;
  dropAfter: (what: string) => boolean = () => false;
  log: string[] = [];
  signIns = 0;
  tokenLife = 3600;
  full = false;
  private n = 0;
  private sessions = new Map<string, Partial<Stored>>();

  live = (kind: string) => this.files.filter((f) => f.appProperties.kind === kind && !this.inBin(f));
  private inBin(f: Stored): boolean {
    return f.trashed || f.parents.some((p) => this.files.some((x) => x.id === p && this.inBin(x)));
  }
  private show = (f: Stored) => ({ id: f.id, name: f.name, trashed: this.inBin(f), parents: f.parents, size: String(f.data.length), modifiedTime: f.modifiedTime, appProperties: f.appProperties });
  private add(about: Partial<Stored>, data: Buffer<ArrayBuffer> = Buffer.alloc(0)): Stored {
    const f = { id: `f${++this.n}`, name: '', trashed: false, parents: [], appProperties: {}, ...about, modifiedTime: new Date(Date.now() + this.n).toISOString(), data };
    this.files.push(f);
    return f;
  }

  async connect(context: BrowserContext): Promise<void> {
    await context.exposeFunction('__signIn', () => {
      this.signIns++;
      return this.tokenLife;
    });
    await context.route('https://accounts.google.com/gsi/client', (r) => r.fulfill({
      contentType: 'text/javascript',
      body: `window.google = { accounts: { oauth2: { revoke() {}, initTokenClient: (o) => ({ requestAccessToken: async () => {
        const life = await window.__signIn();
        o.callback({ access_token: 'token', expires_in: life, scope: o.scope });
      } }) } } };`,
    }));
    await context.route('https://www.googleapis.com/**', (r) => this.answer(r));
  }

  private async answer(route: Route): Promise<void> {
    const q = route.request();
    const url = new URL(q.url());
    const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*', 'access-control-expose-headers': 'location' };
    if (q.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    const json = (body: unknown, status = 200, more = {}) => route.fulfill({ status, headers: { ...headers, ...more }, contentType: 'application/json', body: JSON.stringify(body) });
    const id = /\/files\/([^/?]+)/.exec(url.pathname)?.[1];
    const type = url.searchParams.get('uploadType');
    const what = `${q.method()} ${type ?? (url.searchParams.get('alt') ? 'media' : id ? 'file' : url.pathname.endsWith('/about') ? 'about' : 'files')}`;
    this.log.push(what);
    if (this.dropBefore(what)) return route.abort('connectionreset');
    const done = (f: Stored) => (this.dropAfter(what) ? route.abort('connectionreset') : json(this.show(f)));
    if (type !== 'session' && q.headers()['authorization'] !== 'Bearer token') return json({ error: { message: 'no token' } }, 401);
    const file = this.files.find((f) => f.id === id);
    if (id && !file) return json({ error: { message: 'File not found' } }, 404);
    if (url.pathname.endsWith('/about')) return json({ user: { emailAddress: 'player@example.com' } });
    if (what === 'GET files') {
      const from = Number(url.searchParams.get('pageToken') ?? 0);
      // Small pages, so that asking for the next one is tested too.
      return json({ files: this.files.slice(from, from + 5).map(this.show), ...(from + 5 < this.files.length ? { nextPageToken: String(from + 5) } : {}) });
    }
    if (what === 'GET file') return json(this.show(file!));
    if (what === 'GET media') return route.fulfill({ headers, contentType: 'application/octet-stream', body: Buffer.from(file!.data) });
    const change = (f: Stored, c: Partial<Stored>) => Object.assign(f, c, { appProperties: { ...f.appProperties, ...c.appProperties }, modifiedTime: new Date(Date.now() + ++this.n).toISOString() });
    if (what === 'PATCH file') return done(change(file!, q.postDataJSON()));
    if (what === 'POST files') return done(this.add(q.postDataJSON()));
    if (this.full) return json({ error: { message: 'full', errors: [{ reason: 'storageQuotaExceeded' }] } }, 403);
    if (type === 'multipart') {
      const body = q.postDataBuffer()!;
      const edge = `--${/boundary=(.*)/.exec(q.headers()['content-type'])![1]}`;
      const [about, text] = body.toString().split(edge).slice(1, 3).map((p) => p.slice(p.indexOf('\r\n\r\n') + 4, -2));
      const f = file ? change(file, { ...JSON.parse(about), data: Buffer.from(text) }) : this.add(JSON.parse(about), Buffer.from(text));
      return done(f);
    }
    if (type === 'resumable') {
      const key = `s${++this.n}`;
      this.sessions.set(key, q.postDataJSON());
      return json({}, 200, { location: `https://www.googleapis.com/upload/drive/v3/files?uploadType=session&key=${key}` });
    }
    return done(this.add(this.sessions.get(url.searchParams.get('key')!)!, Buffer.from(q.postDataBuffer()!)));
  }
}
