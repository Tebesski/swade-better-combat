import assert from "node:assert/strict";
import {test} from "node:test";
import {gzipSync} from "node:zlib";

test("cinematic preload and viewer share a lossless model download and session cache", async t => {
  const model = new URL("http://localhost/modules/example/assets/models/rifle.glb");
  const original = Buffer.from("glTF model");
  const calls = [];
  t.mock.method(globalThis, "fetch", async url => {
    calls.push(url.pathname);
    if (url.pathname.endsWith(".json")) return Response.json({
      "assets/models/rifle.glb": {hash: "test", bytes: original.length}
    });
    assert.equal(url.search, "?v=test");
    return new Response(gzipSync(original));
  });
  const {loadModelBytes} = await import("../scripts/cinematic-model-assets.mjs?shared");
  const background = loadModelBytes(model, {background: true});
  const visible = loadModelBytes(model);
  for (const result of await Promise.all([background, visible, loadModelBytes(model)]))
    assert.deepEqual(Buffer.from(result), original);
  await loadModelBytes(model);
  assert.deepEqual(calls, ["/modules/example/cinematic-models.json", model.pathname + ".gz"]);
});

test("unavailable or invalid compressed models fall back to the original GLB", async t => {
  const model = new URL("http://localhost/modules/example/assets/models/rifle.glb");
  t.mock.method(globalThis, "fetch", async url => {
    if (url.pathname.endsWith(".json")) return Response.json({
      "assets/models/rifle.glb": {hash: "test", bytes: 8}
    });
    if (url.pathname.endsWith(".gz")) return new Response("bad gzip");
    return new Response("original");
  });
  const {loadModelBytes} = await import("../scripts/cinematic-model-assets.mjs?fallback");
  assert.equal(Buffer.from(await loadModelBytes(model)).toString(), "original");
});

test("background loading skips a compressed model whose expanded bytes cannot fit in the cache", async t => {
  const paths = [];
  t.mock.method(globalThis, "fetch", async url => {
    paths.push(url.pathname);
    return Response.json({"large.glb": {hash: "audit", transfer: 1024, bytes: 49 * 1024 * 1024}});
  });
  const {loadModelBytes} = await import("../scripts/cinematic-model-assets.mjs?expanded-budget");
  assert.equal(await loadModelBytes(new URL("http://localhost/modules/large/large.glb"), {background: true}), null);
  assert.deepEqual(paths, ["/modules/large/cinematic-models.json"]);
});

test("closing one cinematic viewer leaves another viewer's download running", async t => {
  let finish;
  const model = new URL("http://localhost/assets/rifle.glb");
  t.mock.method(globalThis, "fetch", (_url, {signal}) => new Promise((resolve, reject) => {
    finish = () => resolve(new Response("original"));
    signal.addEventListener("abort", () => reject(signal.reason), {once: true});
  }));
  const {loadModelBytes} = await import("../scripts/cinematic-model-assets.mjs?abort");
  const controller = new AbortController();
  const closed = loadModelBytes(model, {signal: controller.signal});
  const open = loadModelBytes(model);
  controller.abort();
  await assert.rejects(closed, {name: "AbortError"});
  finish();
  assert.equal(Buffer.from(await open).toString(), "original");
});

test("opening a large model while its preload awaits headers keeps the same request", async t => {
  let finish;
  const model = new URL("http://localhost/assets/rifle.glb");
  const fetch = t.mock.method(globalThis, "fetch", () => new Promise(resolve => {
    finish = () => resolve(new Response("original", {headers: {"Content-Length": 15 * 1024 * 1024}}));
  }));
  const {loadModelBytes} = await import("../scripts/cinematic-model-assets.mjs?open-large");
  const preload = loadModelBytes(model, {background: true});
  await Promise.resolve();
  const visible = loadModelBytes(model);
  finish();
  const [preloaded, shown] = await Promise.all([preload, visible]);
  assert.strictEqual(preloaded, shown);
  assert.equal(Buffer.from(shown).toString(), "original");
  assert.equal(fetch.mock.callCount(), 1);
});

test("an unbounded HTTP response is stopped at the background preload byte limit", async t => {
  let cancelled = false;
  const body = new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(1024 * 1024)); },
    cancel() { cancelled = true; }
  });
  t.mock.method(globalThis, "fetch", () => Promise.resolve(new Response(body)));
  const {loadModelBytes} = await import("../scripts/cinematic-model-assets.mjs?unknown-length");
  const result = await loadModelBytes(new URL("http://localhost/assets/rifle.glb"), {background: true});
  assert.equal(result, null);
  assert.equal(cancelled, true);
});
