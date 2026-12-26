// npm test. Runs worker.js on wrangler's local runtime with throwaway storage,
// so nothing here touches the real bucket.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createTestHarness } from "wrangler";
import worker from "./worker.js";

const server = createTestHarness({ workers: [{ configPath: "./wrangler.jsonc" }] });
before(() => server.listen());
after(() => server.close());

let lastIp = 0;
// Same as curl -T: raw bytes with a length and no type. fetch() needs telling.
const put = (name, body, ip = `203.0.113.${++lastIp}`) =>
  server.fetch(`/${name}`, {
    method: "PUT",
    body: Buffer.from(body),
    headers: { "cf-connecting-ip": ip, "content-length": String(body.length) },
  });
const upload = async (name, body) => new URL((await (await put(name, body)).text()).match(/wget (\S+)/)[1]).pathname;
const get = (path, headers) => server.fetch(path, { headers });

test("same-name uploads stay separate", async () => {
  const [a, b] = [await upload("report.txt", "alice"), await upload("report.txt", "bob")];
  assert.match(a, /^\/files\/[0-9a-f]{12}\/report\.txt$/);
  assert.equal(await (await get(a)).text(), "alice");
  assert.equal(await (await get(b)).text(), "bob");
  assert.equal((await get("/files/report.txt")).status, 404);
});

test("ranges and conditional requests", async () => {
  const path = await upload("ten.bin", "0123456789");
  for (const [range, contentRange, body] of [
    ["bytes=2-4", "bytes 2-4/10", "234"],
    ["bytes=7-", "bytes 7-9/10", "789"],
    ["bytes=-3", "bytes 7-9/10", "789"],
    ["bytes=0-", "bytes 0-9/10", "0123456789"],
  ]) {
    const res = await get(path, { range });
    assert.deepEqual([res.status, res.headers.get("content-range"), await res.text()], [206, contentRange, body]);
  }
  const past = await get(path, { range: "bytes=10-" });
  assert.deepEqual([past.status, past.headers.get("content-range")], [416, "bytes */10"]);
  // R2 ignores these, so the whole file goes out as a plain 200.
  for (const range of ["bytes=0-1,4-5", "bytes=5-2", "nonsense"]) {
    const res = await get(path, { range });
    assert.deepEqual([res.status, res.headers.get("content-range"), await res.text()], [200, null, "0123456789"]);
  }

  const full = await get(path);
  assert.deepEqual([full.status, full.headers.get("accept-ranges"), await full.text()], [200, "bytes", "0123456789"]);
  assert.equal((await get(path, { "if-none-match": full.headers.get("etag") })).status, 304);
  assert.equal((await get(path, { "if-match": '"other"' })).status, 412);
  // R2 throws on an unquoted etag; that must not turn into a 500.
  assert.equal((await get(path, { "if-none-match": "unquoted" })).status, 200);
});

test("range past the end when R2 throws", async () => {
  // The local R2 ignores these ranges. The real one is documented to throw this, so fake it.
  const cumdump = {
    get: async (_key, options) => {
      if (options) throw new Error("get: The requested range is not satisfiable (10039)");
      return { size: 10, uploaded: new Date(), httpEtag: '"x"', writeHttpMetadata() {}, body: "0123456789" };
    },
  };
  const res = await worker.fetch(new Request("http://x/files/id/ten.bin", { headers: { range: "bytes=10-" } }), { cumdump });
  assert.deepEqual([res.status, res.headers.get("content-range")], [416, "bytes */10"]);
});

test("downloads keep their real name", async () => {
  for (const [name, expected] of [
    ["my%20file.zip", `attachment; filename="my file.zip"; filename*=UTF-8''my%20file.zip`],
    ["r%C3%A9sum%C3%A9%20(1).zip", `attachment; filename="r_sum_ (1).zip"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%281%29.zip`],
    // No header injection, no path in the name, no crash on a stray "%".
    ["a%0D%0Ab%22..%2F100%.zip", `attachment; filename="a%0D%0Ab%22..%2F100%.zip"; filename*=UTF-8''a%250D%250Ab%2522..%252F100%25.zip`],
    ["a%0D%0Ab%22..%2Fc.zip", `attachment; filename="a__b_.._c.zip"; filename*=UTF-8''a__b_.._c.zip`],
  ]) {
    assert.equal((await get(await upload(name, "x"))).headers.get("content-disposition"), expected);
  }
});

test("upload limits", async () => {
  const status = async (headers, env = {}) =>
    (await worker.fetch(new Request("http://x/f", { method: "PUT", body: "x", headers }), env)).status;
  assert.equal(await status({ "content-length": "1" }, { UPLOADS_OFF: "1" }), 503);
  assert.equal(await status({}), 411);
  assert.equal(await status({ "content-length": String(100 * 1024 * 1024 + 1) }), 413);

  // 41 tries, because the local limiter resets on the minute and that can fall mid-loop.
  let res;
  for (let i = 0; i < 41 && res?.status !== 429; i++) res = await put("spam.txt", "x", `2001:db8:1:2::${i}`);
  assert.equal(res.status, 429, "one IPv6 /64 counts as one client");
  assert.equal((await put("ok.txt", "x", "2001:db8:1:3::1")).status, 200, "other clients are unaffected");
});
