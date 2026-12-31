/**
 * Signing in with Google's own sign-in window. The app gets permission for an hour at a time, and
 * only for files it makes. There is no password or secret in the app.
 */

const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const SCRIPT = 'https://accounts.google.com/gsi/client';
const KEY = 'four-track-google-v1';

interface TokenResponse {
  access_token?: string;
  expires_in?: number | string;
  scope?: string;
  error?: string;
}
interface TokenClient {
  requestAccessToken(options?: { prompt?: string; login_hint?: string }): void;
}
interface Oauth2 {
  initTokenClient(options: { client_id: string; scope: string; callback: (r: TokenResponse) => void; error_callback: (e: { type?: string }) => void }): TokenClient;
  revoke(token: string, done?: () => void): void;
}
const oauth2 = () => (globalThis as { google?: { accounts?: { oauth2?: Oauth2 } } }).google?.accounts?.oauth2;

interface Saved {
  connected: boolean;
  email: string;
  token: string;
  until: number;
}

export class SignInError extends Error {}

export class Google {
  private data: Saved = { connected: false, email: '', token: '', until: 0 };
  private loading: Promise<void> | null = null;

  constructor(private readonly clientId: string) {
    try {
      this.data = { ...this.data, ...(JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Saved>) };
    } catch {
      // Unreadable means signing in again.
    }
  }

  get available(): boolean {
    return !!this.clientId;
  }
  get connected(): boolean {
    return this.available && this.data.connected;
  }
  get email(): string {
    return this.data.email;
  }
  set email(v: string) {
    this.data.email = v;
    this.save();
  }
  token(): string | null {
    // A little early, so it does not run out half way through a request.
    return this.connected && this.data.token && Date.now() < this.data.until - 60_000 ? this.data.token : null;
  }
  expire(): void {
    this.data.token = '';
    this.save();
  }

  /** Fetched ahead of time, because the window must open straight after a tap. */
  prepare(): Promise<void> {
    if (oauth2()) return Promise.resolve();
    this.loading ??= new Promise<void>((resolve, reject) => {
      const s = document.createElement('script');
      s.src = SCRIPT;
      s.async = true;
      s.onload = () => resolve();
      s.onerror = () => {
        s.remove();
        this.loading = null;
        reject(new SignInError('Google could not be reached. Check your connection and try again.'));
      };
      document.head.append(s);
    });
    return this.loading;
  }

  /** Must follow a tap. */
  async signIn(): Promise<void> {
    await this.prepare();
    const api = oauth2();
    if (!api) throw new SignInError('Google sign-in did not load. Reload the app and try again.');
    const r = await new Promise<TokenResponse>((resolve, reject) => {
      api.initTokenClient({
        client_id: this.clientId, scope: SCOPE, callback: resolve,
        error_callback: (e) => reject(new SignInError(e.type === 'popup_failed_to_open'
          ? 'The sign-in window was blocked. Allow pop-ups for this site in Chrome, then try again.'
          : 'Sign-in was closed before it finished. Your songs are safe on this device.')),
      }).requestAccessToken(this.data.email ? { prompt: '', login_hint: this.data.email } : { prompt: 'select_account' });
    });
    if (!r.access_token) throw new SignInError(r.error === 'access_denied' ? 'Google Drive was not allowed, so nothing was synced.' : `Google sign-in did not work. (${r.error ?? 'no answer'})`);
    if (!r.scope?.split(' ').includes(SCOPE)) throw new SignInError('Syncing needs permission to use Google Drive. Try again and leave that box ticked.');
    this.data = { ...this.data, connected: true, token: r.access_token, until: Date.now() + Number(r.expires_in ?? 3600) * 1000 };
    this.save();
  }

  signOut(): void {
    if (this.data.token) oauth2()?.revoke(this.data.token);
    this.data = { connected: false, email: '', token: '', until: 0 };
    this.save();
  }

  private save(): void {
    try {
      localStorage.setItem(KEY, JSON.stringify(this.data));
    } catch {
      // Signing in again next time is the only cost.
    }
  }
}
