/** The few things the app does with Google Drive. It can only see files that it made itself. */

const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const FOLDER = 'application/vnd.google-apps.folder';
const FIELDS = 'id,name,trashed,parents,size,modifiedTime,appProperties';

/** The app's own notes on each file, which people do not see. */
export interface Labels {
  kind: 'root' | 'song' | 'settings' | 'audio';
  song?: string;
  /** For audio, the file's name in the song's folder on the device. */
  file?: string;
  rev?: string;
  at?: string;
  deleted?: string;
}

export interface DriveFile {
  id: string;
  name: string;
  trashed?: boolean;
  parents?: string[];
  size?: string;
  modifiedTime?: string;
  appProperties?: Partial<Labels>;
}

export class DriveError extends Error {
  constructor(readonly kind: 'signedOut' | 'full' | 'offline' | 'notSetUp' | 'missing' | 'other', message: string) {
    super(message);
  }
}

async function explainFailure(r: Response): Promise<DriveError> {
  const body = (await r.json().catch(() => null)) as { error?: { message?: string; errors?: { reason?: string }[] } } | null;
  const reason = body?.error?.errors?.[0]?.reason ?? '';
  const detail = body?.error?.message ?? `status ${r.status}`;
  if (r.status === 401) return new DriveError('signedOut', detail);
  if (reason === 'storageQuotaExceeded') return new DriveError('full', detail);
  if (reason === 'accessNotConfigured') return new DriveError('notSetUp', detail);
  if (r.status === 404) return new DriveError('missing', detail);
  return new DriveError('other', detail);
}

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

export class Drive {
  constructor(private readonly token: () => string | null) {}

  private async send(url: string, init: RequestInit = {}): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const token = this.token();
      if (!token) throw new DriveError('signedOut', 'Not signed in');
      let r: Response | null = null;
      try {
        r = await fetch(url, { ...init, headers: { ...init.headers, Authorization: `Bearer ${token}` } });
      } catch {
        // No connection, or it dropped part way.
      }
      if (r?.ok) return r;
      const error = r ? await explainFailure(r) : new DriveError('offline', 'No connection');
      const busy = !r || r.status >= 500 || r.status === 429 || /rate ?limit/i.test(error.message);
      if (!busy || attempt >= 2) throw error;
      await wait(500 * 3 ** attempt);
    }
  }

  private async json<T>(url: string, method: string, body?: unknown): Promise<T> {
    const r = await this.send(url, { method, headers: { 'Content-Type': 'application/json; charset=UTF-8' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return (await r.json()) as T;
  }

  async email(): Promise<string> {
    return (await this.json<{ user?: { emailAddress?: string } }>(`${API}/about?fields=user(emailAddress)`, 'GET')).user?.emailAddress ?? '';
  }

  /** Everything the app has made, including what is in the trash. */
  async list(): Promise<DriveFile[]> {
    const out: DriveFile[] = [];
    let page = '';
    do {
      const r = await this.json<{ files: DriveFile[]; nextPageToken?: string }>(
        `${API}/files?pageSize=1000&fields=nextPageToken,files(${FIELDS})${page && `&pageToken=${encodeURIComponent(page)}`}`, 'GET');
      out.push(...r.files);
      page = r.nextPageToken ?? '';
    } while (page);
    return out;
  }

  get(id: string): Promise<DriveFile> {
    return this.json(`${API}/files/${id}?fields=${FIELDS}`, 'GET');
  }

  folder(name: string, labels: Labels, parent?: string): Promise<DriveFile> {
    return this.json(`${API}/files?fields=${FIELDS}`, 'POST', { name, mimeType: FOLDER, appProperties: labels, ...(parent ? { parents: [parent] } : {}) });
  }

  change(id: string, what: { name?: string; trashed?: boolean; appProperties?: Partial<Labels> }): Promise<DriveFile> {
    return this.json(`${API}/files/${id}?fields=${FIELDS}`, 'PATCH', what);
  }

  async read(id: string): Promise<Blob> {
    const r = await this.send(`${API}/files/${id}?alt=media`);
    try {
      return await r.blob();
    } catch {
      throw new DriveError('offline', 'The download was cut off');
    }
  }

  /** Writes a small text file together with its labels, so the two can never disagree. */
  async writeText(to: { id: string } | { parent: string }, name: string, labels: Labels, text: string): Promise<DriveFile> {
    const edge = `part-${crypto.randomUUID()}`;
    const about = { name, appProperties: labels, ...('parent' in to ? { parents: [to.parent] } : {}) };
    const body = `--${edge}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(about)}\r\n--${edge}\r\nContent-Type: application/json\r\n\r\n${text}\r\n--${edge}--`;
    const r = await this.send(`${UPLOAD}/files${'id' in to ? `/${to.id}` : ''}?uploadType=multipart&fields=${FIELDS}`, {
      method: 'id' in to ? 'PATCH' : 'POST', headers: { 'Content-Type': `multipart/related; boundary=${edge}` }, body,
    });
    return (await r.json()) as DriveFile;
  }

  /** Sends sound. Nothing appears in Drive until all of it has arrived. */
  async writeSound(parent: string, name: string, labels: Labels, data: Blob): Promise<DriveFile> {
    for (let attempt = 0; ; attempt++) {
      const start = await this.send(`${UPLOAD}/files?uploadType=resumable&fields=${FIELDS}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': 'audio/wav', 'X-Upload-Content-Length': String(data.size) },
        body: JSON.stringify({ name, parents: [parent], appProperties: labels }),
      });
      const to = start.headers.get('Location');
      if (!to || new URL(to).hostname !== 'www.googleapis.com') throw new DriveError('other', 'Drive did not say where to send the sound');
      const r = await fetch(to, { method: 'PUT', body: data }).catch(() => null);
      if (r?.ok) return (await r.json()) as DriveFile;
      const error = r ? await explainFailure(r) : new DriveError('offline', 'The upload was cut off');
      if (attempt >= 1 || (r && r.status < 500 && r.status !== 404)) throw error;
    }
  }
}
