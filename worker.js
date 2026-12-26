const TTL_MS = 24 * 60 * 60 * 1000;
// Also the most Cloudflare lets through to a Worker on a Free or Pro zone.
const MAX_BYTES = 100 * 1024 * 1024;

// curl -T usually sends no Content-Type, so infer one from the file name.
const MIME = {
  txt: "text/plain; charset=utf-8",
  log: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  json: "application/json",
  html: "text/html; charset=utf-8",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  mp4: "video/mp4",
  webm: "video/webm",
  mp3: "audio/mpeg",
  zip: "application/zip",
  gz: "application/gzip",
  tar: "application/x-tar",
};

// Only these render in the browser; everything else is served as a download,
// so nobody can host a live HTML/SVG/JS page on dump.bihari.xyz.
const INLINE_OK = new Set([
  "text/plain",
  "text/csv",
  "text/markdown",
  "application/json",
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "video/mp4",
  "video/webm",
  "audio/mpeg",
]);

function inferType(key, provided) {
  if (provided && provided !== "application/octet-stream") return provided;
  const ext = key.includes(".") ? key.split(".").pop().toLowerCase() : "";
  return MIME[ext] || "application/octet-stream";
}

// One IPv6 customer gets a whole /64, so count that as one client, not 2^64.
function clientKey(request) {
  const ip = request.headers.get("cf-connecting-ip") || "";
  return ip.split("::")[0].split(":").slice(0, 4).join(":");
}

// filename* (RFC 5987) carries the real name. The plain filename is for clients
// that don't read it, like curl -OJ.
function attachment(key) {
  let name = key.split("/").pop();
  try {
    name = decodeURIComponent(name);
  } catch {
    // Stray "%" in the URL: keep the name as it came.
  }
  name = name.replace(/[\x00-\x1f\x7f"\\/]/g, "_");
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`);
  return `attachment; filename="${name.replace(/[^ -~]/g, "_")}"; filename*=UTF-8''${encoded}`;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "PUT") {
      try {
        // Kill switch, see README. Downloads keep working.
        if (env.UPLOADS_OFF) return new Response("Uploads are paused", { status: 503 });

        // No length means a piped upload (curl -T -), which R2 can't store anyway.
        const size = request.headers.get("content-length");
        if (size === null) return new Response("Can't upload from a pipe, save to a file first", { status: 411 });
        if (Number(size) > MAX_BYTES) return new Response(`File too big, the limit is ${MAX_BYTES / 1024 / 1024} MB`, { status: 413 });

        // ponytail: limits how often a client uploads, not how much the bucket holds. At 20 x 100 MB
        // a minute one client passes R2's free 10 GB in 5 minutes. A hard stop would be adding up
        // list() sizes here before put().
        const { success } = await env.UPLOAD_LIMIT.limit({ key: clientKey(request) });
        if (!success) {
          return new Response("Too many uploads, try again in a minute", { status: 429, headers: { "Retry-After": "60" } });
        }

        const fileName = path.split("/").pop() || "file";
        const contentType = inferType(fileName, request.headers.get("content-type"));
        // Random prefix, so nobody can overwrite a file or find it by guessing its name.
        const key = `${crypto.randomUUID().slice(-12)}/${fileName}`;
        await env.cumdump.put(key, request.body, { httpMetadata: { contentType } });
        const fileUrl = `${url.origin}/files/${key}`;

        return new Response(
          `   ∧,,,∧\n(  ̳• · • ̳)     wget ${fileUrl}\n/    づ♡`,
          { headers: { "Content-Type": "text/plain; charset=utf-8" } }
        );
      } catch (err) {
        return new Response("Upload failed", { status: 500 });
      }
    }

    if (path.startsWith("/files/")) {
      const key = path.split("/files/")[1];
      if (!key) return new Response("Not found", { status: 404 });

      let file;
      try {
        file = await env.cumdump.get(key, { range: request.headers, onlyIf: request.headers });
      } catch {
        // R2 throws on a range past the end, and on If-* headers it can't parse.
        file = await env.cumdump.get(key);
      }
      // Treat anything past its 24h as gone even if the hourly sweep hasn't run yet.
      if (!file || Date.now() - file.uploaded.getTime() > TTL_MS) {
        return new Response("Not found", { status: 404 });
      }

      const headers = new Headers();
      file.writeHttpMetadata(headers);
      if (!headers.has("Content-Type")) headers.set("Content-Type", inferType(key, null));
      headers.set("etag", file.httpEtag);
      headers.set("Accept-Ranges", "bytes");
      headers.set("X-Content-Type-Options", "nosniff");

      const baseType = headers.get("Content-Type").split(";")[0].trim().toLowerCase();
      if (!INLINE_OK.has(baseType)) {
        headers.set("Content-Disposition", attachment(key));
      }

      // No body means an If-* check failed.
      if (!file.body) {
        const mustMatch = request.headers.has("if-match") || request.headers.has("if-unmodified-since");
        return new Response(null, { status: mustMatch ? 412 : 304, headers });
      }

      // If-Range needs no check, since a stored file is never overwritten.
      const start = Number(/^bytes=(\d+)-\d*$/.exec(request.headers.get("range"))?.[1]);
      if (start >= file.size) {
        // wget -c on a finished download asks for this.
        headers.set("Content-Range", `bytes */${file.size}`);
        return new Response(null, { status: 416, headers });
      }
      // R2 sends the whole file for a Range it can't use. That has to stay a 200: wget -c
      // keeps retrying a 206 that doesn't start where it asked.
      const { offset = 0, length = file.size } = file.range ?? {};
      if (length < file.size || start === 0) {
        headers.set("Content-Range", `bytes ${offset}-${offset + length - 1}/${file.size}`);
        return new Response(file.body, { status: 206, headers });
      }

      return new Response(file.body, { headers });
    }

    return new Response("Not found", { status: 404 });
  },

  // Hourly cron (see wrangler.jsonc): delete everything older than 24h, which
  // is what the README and landing page promise.
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(deleteExpired(env));
  },
};

async function deleteExpired(env) {
  const now = Date.now();
  const expired = [];
  let cursor;
  do {
    const page = await env.cumdump.list({ cursor, limit: 1000 });
    for (const obj of page.objects) {
      if (now - obj.uploaded.getTime() > TTL_MS) expired.push(obj.key);
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);

  // R2 delete() takes at most 1000 keys per call.
  for (let i = 0; i < expired.length; i += 1000) {
    await env.cumdump.delete(expired.slice(i, i + 1000));
  }
  return expired.length;
}
