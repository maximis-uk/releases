// Client side of the invitation download gate. The decisions live in the exported functions,
// which take fetch and navigation as arguments so tests can drive them without a browser;
// initDom at the bottom binds them to the code box and the /download page.

export interface Gate {
  gate: string;
  fetch: typeof fetch;
  navigate(url: string): void;
}

export interface Target {
  product: string;
  version?: string;
}

export interface Listed {
  product: string;
  version: string;
  released: string;
}

type Outcome<T> = { ok: true; value: T } | { ok: false; message: string };

const codePattern = /^[0-9a-f]{7}$/;
export const messages = {
  noGate: 'Downloads are not available from this copy of the site.',
  unreachable: 'Could not reach the download service. Try again in a few minutes.',
  empty: 'Enter the code from your invitation.',
  format: 'A code is 7 characters: digits and the letters a to f.',
  none: 'Your invitation does not include any released products yet.',
};

export function normaliseCode(text: string): string {
  return text.trim().toLowerCase();
}

export function codeFromHash(hash: string): string {
  let text = hash.replace(/^#/, '');
  try { text = decodeURIComponent(text); } catch { /* keep it as typed */ }
  return normaliseCode(text);
}

async function post<T>(env: Gate, path: string, body: object): Promise<Outcome<T>> {
  if (!env.gate) return { ok: false, message: messages.noGate };
  let response: Response;
  try {
    response = await env.fetch(`${env.gate.replace(/\/+$/, '')}/api/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch {
    return { ok: false, message: messages.unreachable };
  }
  let data: any;
  try { data = await response.json(); } catch { data = undefined; }
  if (response.ok && data) return { ok: true, value: data as T };
  const message = typeof data?.message === 'string' && data.message
    ? data.message
    : `The download service returned HTTP ${response.status}.`;
  return { ok: false, message };
}

/** Asks the gate for a link and navigates to it. Returns the refusal message, or undefined once navigating. */
export async function requestLink(env: Gate, code: string, target: Target): Promise<string | undefined> {
  const body = target.version
    ? { code, product: target.product, version: target.version }
    : { code, product: target.product };
  const result = await post<{ url: string }>(env, 'link', body);
  if (!result.ok) return result.message;
  if (typeof result.value.url !== 'string' || !result.value.url.startsWith('https://')) {
    return 'The download service did not return a valid download link.';
  }
  env.navigate(result.value.url);
  return undefined;
}

export interface CodeBoxView {
  open(): void;
  close(): void;
  busy(on: boolean): void;
  showMessage(text: string): void;
}

/**
 * The code box. With a target it fetches that product's link; without one (the Enter your code
 * button on /download) it moves the code into the page's hash, which lists the invitation's products.
 */
export function createCodeBox(env: Gate, view: CodeBoxView) {
  let target: Target | null = null;
  let pending = false;
  return {
    open(next: Target | null) {
      target = next;
      view.showMessage('');
      view.open();
    },
    async submit(typed: string) {
      if (pending) return;
      const code = normaliseCode(typed);
      if (!code) return view.showMessage(messages.empty);
      if (!codePattern.test(code)) return view.showMessage(messages.format);
      if (!target) {
        view.close();
        env.navigate(`/download/#${code}`);
        return;
      }
      pending = true;
      view.busy(true);
      view.showMessage('');
      try {
        const refusal = await requestLink(env, code, target);
        if (refusal) view.showMessage(refusal);
        else view.close();
      } finally {
        pending = false;
        view.busy(false);
      }
    },
  };
}

export interface DownloadPageView {
  showNoCode(): void;
  showCode(code: string): void;
  showMessage(text: string): void;
  showProducts(products: Listed[]): void;
  busy(index: number, on: boolean): void;
  showItemMessage(index: number, text: string): void;
}

/** The /download page: with a code in the hash, lists what the invitation allows; without one, opens the code box. */
export async function startDownloadPage(
  env: Gate,
  hash: string,
  view: DownloadPageView,
  codeBox: { open(target: Target | null): void },
  isCurrent: () => boolean = () => true,
) {
  const code = codeFromHash(hash);
  let listed: Listed[] = [];
  const page = {
    async download(index: number) {
      const item = listed[index];
      if (!item || !isCurrent()) return;
      view.busy(index, true);
      view.showItemMessage(index, '');
      const refusal = await requestLink({
        ...env,
        navigate(url) { if (isCurrent()) env.navigate(url); },
      }, code, { product: item.product, version: item.version });
      if (!isCurrent()) return;
      view.busy(index, false);
      if (refusal) view.showItemMessage(index, refusal);
    },
  };
  if (!code) {
    view.showNoCode();
    codeBox.open(null);
    return page;
  }
  view.showCode(code);
  view.showProducts([]);
  if (!codePattern.test(code)) {
    view.showMessage(messages.format);
    return page;
  }
  view.showMessage('Checking your code…');
  const result = await post<{ products: Listed[] }>(env, 'invitation', { code });
  if (!isCurrent()) return page;
  if (!result.ok) {
    view.showMessage(result.message);
    return page;
  }
  listed = result.value.products ?? [];
  view.showMessage(listed.length ? '' : messages.none);
  view.showProducts(listed);
  return page;
}

export function createDownloadPage(
  env: Gate,
  view: DownloadPageView,
  codeBox: { open(target: Target | null): void },
  getHash: () => string,
) {
  let page: Awaited<ReturnType<typeof startDownloadPage>> | undefined;
  let generation = 0;
  return {
    async start() {
      const hash = getHash();
      const check = ++generation;
      const isCurrent = () => generation === check && getHash() === hash;
      page = undefined;
      const next = await startDownloadPage(env, hash, view, codeBox, isCurrent);
      if (isCurrent()) page = next;
    },
    async download(index: number) {
      await page?.download(index);
    },
  };
}

function initDom() {
  const dialog = document.querySelector<HTMLDialogElement>('dialog[data-code-box]');
  if (!dialog) return;
  const env: Gate = {
    gate: dialog.dataset.gate ?? '',
    fetch: (input, init) => fetch(input, init),
    navigate: url => location.assign(url),
  };
  const input = dialog.querySelector<HTMLInputElement>('input')!;
  const submit = dialog.querySelector<HTMLButtonElement>('[data-code-submit]')!;
  const boxMessage = dialog.querySelector<HTMLElement>('[data-code-message]')!;
  let opener: HTMLElement | null = null;

  const codeBox = createCodeBox(env, {
    open() {
      input.value = '';
      if (!dialog.open) dialog.showModal();
      input.focus();
    },
    close() { if (dialog.open) dialog.close(); },
    busy(on) { submit.disabled = on; input.readOnly = on; },
    showMessage(text) { boxMessage.textContent = text; },
  });

  document.addEventListener('click', event => {
    const trigger = (event.target as Element | null)?.closest<HTMLElement>('[data-download]');
    if (!trigger) return;
    event.preventDefault();
    opener = trigger;
    const product = trigger.dataset.product;
    codeBox.open(product ? { product, version: trigger.dataset.version || undefined } : null);
  });
  submit.addEventListener('click', () => codeBox.submit(input.value));
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      if (!event.repeat) codeBox.submit(input.value);
    }
  });
  dialog.querySelector('[data-code-cancel]')?.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => { opener?.focus(); opener = null; });

  const section = document.querySelector<HTMLElement>('[data-download-page]');
  if (!section) return;
  const names: Record<string, string> = JSON.parse(section.dataset.names ?? '{}');
  const part = (name: string) => section.querySelector<HTMLElement>(`[data-part="${name}"]`)!;
  const list = part('products');

  const view: DownloadPageView = {
    showNoCode() {
      for (const name of ['no-code', 'no-code-action']) part(name).hidden = false;
      part('code').hidden = true;
      part('message').textContent = '';
      list.replaceChildren();
    },
    showCode(code) {
      for (const name of ['no-code', 'no-code-action']) part(name).hidden = true;
      part('code').hidden = false;
      part('code-value').textContent = code;
    },
    showMessage(text) { part('message').textContent = text; },
    showProducts(products) {
      list.replaceChildren(...products.map((item, index) => {
        const li = document.createElement('li');
        const label = document.createElement('div');
        const name = document.createElement('strong');
        name.textContent = names[item.product] ?? item.product;
        const meta = document.createElement('span');
        meta.className = 'meta';
        meta.textContent = `Version ${item.version} · ${item.released}`;
        label.append(name, meta);
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'download';
        button.dataset.linkIndex = String(index);
        button.textContent = 'Download';
        button.setAttribute('aria-label', `Download ${name.textContent} ${item.version}`);
        const note = document.createElement('p');
        note.className = 'refusal';
        note.setAttribute('aria-live', 'polite');
        li.append(label, button, note);
        return li;
      }));
    },
    busy(index, on) {
      const button = list.querySelector<HTMLButtonElement>(`[data-link-index="${index}"]`);
      if (button) button.disabled = on;
    },
    showItemMessage(index, text) {
      const note = list.children[index]?.querySelector('.refusal');
      if (note) note.textContent = text;
    },
  };

  const page = createDownloadPage(env, view, codeBox, () => location.hash);
  list.addEventListener('click', event => {
    const button = (event.target as Element | null)?.closest<HTMLElement>('[data-link-index]');
    if (button) page.download(Number(button.dataset.linkIndex));
  });
  addEventListener('hashchange', page.start);
  page.start();
}

if (typeof document !== 'undefined') initDom();
