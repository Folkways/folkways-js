/** The little of the WebDriver protocol that the browser tests need. */

/** How much the site may store in Firefox, in KiB: it has no command for it, only this preference. */
const FIREFOX_QUOTA_KIB = 20 * 1024;

export class Browser {
  private constructor(
    private readonly session: string,
    readonly name: 'chrome' | 'firefox',
    private readonly first: string,
  ) {}

  static async start(driver: string, name: 'chrome' | 'firefox'): Promise<Browser> {
    for (let i = 0; ; i++) {
      const ready = await fetch(`${driver}/status`).then((r) => r.ok, () => false);
      if (ready) break;
      if (i > 100) throw new Error('the WebDriver did not start');
      await new Promise((r) => setTimeout(r, 100));
    }
    const options =
      name === 'chrome'
        ? { 'goog:chromeOptions': { args: ['--headless=new', '--no-sandbox', '--disable-dev-shm-usage'] } }
        : { 'moz:firefoxOptions': { args: ['-headless'], prefs: { 'dom.quotaManager.temporaryStorage.fixedLimit': FIREFOX_QUOTA_KIB } } };
    const { sessionId } = (await call(`${driver}/session`, 'POST', {
      capabilities: { alwaysMatch: { browserName: name, timeouts: { script: 60_000 }, ...options } },
    })) as { sessionId: string };
    const session = `${driver}/session/${sessionId}`;
    return new Browser(session, name, (await call(`${session}/window`, 'GET')) as string);
  }

  /** Opens `url` in a new tab. */
  async open(url: string): Promise<Tab> {
    await call(`${this.session}/window`, 'POST', { handle: this.first });
    const { handle } = (await call(`${this.session}/window/new`, 'POST', { type: 'tab' })) as { handle: string };
    const tab = new Tab(this.session, this.name, handle);
    await tab.command('url', { url });
    return tab;
  }

  async quit(): Promise<void> {
    await call(this.session, 'DELETE');
  }
}

export class Tab {
  constructor(
    private readonly session: string,
    private readonly name: 'chrome' | 'firefox',
    private readonly handle: string,
  ) {}

  async command(path: string, body: unknown): Promise<unknown> {
    await call(`${this.session}/window`, 'POST', { handle: this.handle });
    return call(`${this.session}/${path}`, 'POST', body);
  }

  /** Runs the body of an async function in the page, with `args`, and returns what it returns. */
  async run(body: string, ...args: unknown[]): Promise<unknown> {
    const script = `
      const done = arguments[arguments.length - 1];
      const args = [...arguments].slice(0, -1);
      (async () => { ${body} })().then((value) => done({ value }), (e) => done({ error: String(e && e.stack || e) }));
    `;
    const out = (await this.command('execute/async', { script, args })) as { value?: unknown; error?: string };
    if (out.error) throw new Error(`in the page: ${out.error}`);
    return out.value;
  }

  /** Closes the tab. As in a crash, its client is not closed first. */
  async close(): Promise<void> {
    await call(`${this.session}/window`, 'POST', { handle: this.handle });
    await call(`${this.session}/window`, 'DELETE');
  }

  /** Limits what the site may store; undefined lifts the limit. */
  async quota(bytes: number | undefined): Promise<void> {
    if (this.name === 'firefox') return;
    const origin = (await this.run('return location.origin;')) as string;
    await this.devtools('Storage.overrideQuotaForOrigin', { origin, quotaSize: bytes });
  }

  async clearSiteData(origin: string): Promise<void> {
    await this.devtools('Storage.clearDataForOrigin', { origin, storageTypes: 'indexeddb' });
  }

  private devtools(cmd: string, params: unknown): Promise<unknown> {
    return this.command('goog/cdp/execute', { cmd, params });
  }
}

async function call(url: string, method: string, body?: unknown): Promise<unknown> {
  const r = await fetch(url, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const { value } = (await r.json()) as { value: { error?: string; message?: string } | null };
  if (!r.ok) throw new Error(`WebDriver ${method} ${new URL(url).pathname}: ${value?.error}: ${value?.message}`);
  return value;
}
