const maxCacheBytes = 48 * 1024 * 1024;
const maxCachedModels = 12;
const maxPreloadBytes = 12 * 1024 * 1024;
const manifests = new Map();
const models = new Map();
const pending = new Map();
let cacheBytes = 0;
let preload;

function compressionManifest(url) {
  const root = url.pathname.match(/^(.*\/modules\/[^/]+\/)/)?.[1];
  if (!root || typeof DecompressionStream !== "function") return null;
  const manifestUrl = new URL(`${root}cinematic-models.json`, url);
  if (!manifests.has(manifestUrl.href)) {
    const request = fetch(manifestUrl, {cache: "no-cache"}).then(response => {
      if (!response.ok) return null;
      return response.json();
    }).catch(() => null);
    manifests.set(manifestUrl.href, request);
  }
  return manifests.get(manifestUrl.href).then(manifest => manifest?.[decodeURI(url.pathname.slice(root.length))]);
}

async function preloadBytes(body, background) {
  const reader = body.getReader();
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const {value, done} = await reader.read();
      if (done) return new Blob(chunks).arrayBuffer();
      length += value.byteLength;
      if (background() && length > maxPreloadBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
}

async function downloadModel(url, request) {
  const signal = request.controller.signal;
  const background = () => request.viewers === 0;
  const options = {signal};
  if (background()) options.priority = "low";
  const compressed = url.search ? null : await compressionManifest(url);
  signal.throwIfAborted();
  if (background() && (compressed?.transfer > maxPreloadBytes || compressed?.bytes > maxCacheBytes)) return null;
  if (compressed) {
    try {
      const variant = new URL(url);
      variant.pathname += ".gz";
      variant.searchParams.set("v", compressed.hash);
      const response = await fetch(variant, options);
      if (response.ok && response.body) {
        const stream = response.body.pipeThrough(new DecompressionStream("gzip"));
        const bytes = await new Response(stream).arrayBuffer();
        if (bytes.byteLength === compressed.bytes) return bytes;
      }
    } catch (error) {
      if (signal.aborted) throw error;
    }
  }
  const response = await fetch(url, options);
  if (!response.ok) throw new Error(`Model request returned ${response.status}.`);
  if (background() && response.body) {
    const length = Number(response.headers.get("Content-Length"));
    if (length > maxPreloadBytes) {
      await response.body.cancel();
      return null;
    }
    if (!length) return preloadBytes(response.body, background);
  }
  return response.arrayBuffer();
}

function remember(key, bytes) {
  if (bytes.byteLength > maxCacheBytes) return;
  models.set(key, bytes);
  cacheBytes += bytes.byteLength;
  while (cacheBytes > maxCacheBytes || models.size > maxCachedModels) {
    const [oldest, discarded] = models.entries().next().value;
    models.delete(oldest);
    cacheBytes -= discarded.byteLength;
  }
}

export async function loadModelBytes(url, {signal, background = false} = {}) {
  const key = url.href;
  signal?.throwIfAborted();
  const cached = models.get(key);
  if (cached) {
    models.delete(key);
    models.set(key, cached);
    return cached;
  }
  let request = pending.get(key);
  if (request?.controller.signal.aborted) request = null;
  if (!request) {
    const controller = new AbortController();
    request = {controller, viewers: background ? 0 : 1};
    const entry = request;
    entry.promise = downloadModel(url, entry)
      .then(bytes => {
        if (bytes && !controller.signal.aborted) remember(key, bytes);
        return bytes;
      }).finally(() => {
        if (pending.get(key) === entry) pending.delete(key);
      });
    pending.set(key, entry);
  } else if (!background) request.viewers++;
  let stop;
  try {
    const bytes = signal ? await Promise.race([request.promise, new Promise((_resolve, reject) => {
      stop = () => reject(signal.reason);
      signal.addEventListener("abort", stop, {once: true});
    })]) : await request.promise;
    if (!bytes && !background) return loadModelBytes(url, {signal});
    return bytes;
  } finally {
    signal?.removeEventListener("abort", stop);
    if (!background && --request.viewers === 0 && pending.get(key) === request && request !== preload)
      request.controller.abort();
  }
}

export function queueModelPreload(control, getUrl) {
  let timer;
  const cancel = () => clearTimeout(timer);
  const queue = () => {
    cancel();
    if (navigator.connection?.saveData || /2g/.test(navigator.connection?.effectiveType ?? "")) return;
    timer = setTimeout(() => {
      if (!control.isConnected || preload) return;
      try {
        const url = getUrl();
        if (!url || models.has(url.href) || (pending.has(url.href) && !pending.get(url.href).controller.signal.aborted)) return;
        const ready = loadModelBytes(url, {background: true});
        preload = pending.get(url.href);
        void ready.catch(() => {}).finally(() => { preload = null; });
      } catch {
        // The viewer reports invalid models if the user opens it.
      }
    }, 220);
  };
  control.addEventListener("pointerenter", queue);
  control.addEventListener("focus", queue);
  control.addEventListener("pointerleave", cancel);
  control.addEventListener("blur", cancel);
}
