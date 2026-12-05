// End-to-end encryption for tmpdrop ("TDE1" format). Loaded by the main page,
// by the decryption page (/s/{id}) and by the service worker (importScripts),
// so it only touches globals that exist in all three: crypto, fetch, streams.
//
// Layout of an encrypted blob:
//   header (32 B): "TDE1" | version u8 (1) | 3 zero bytes | chunk size u32 BE |
//                  nonce prefix (8 random bytes) | plaintext size u64 BE | 4 zero bytes
//   then N chunks, each AES-256-GCM(chunk plaintext) = plaintext + 16-byte tag,
//   N = max(1, ceil(size / chunk size)); every chunk is full except the last.
// Nonce of chunk i = prefix || i (u32 BE). Additional data = header || last flag
// (1 for the final chunk, 0 otherwise), so a reordered, dropped, truncated or
// extended stream, or a tampered header, fails authentication.
// The key is 32 random bytes, base64url in the share link's #k= fragment, which
// browsers never send to the server.
(function (root) {
  "use strict";

  const MAGIC = [0x54, 0x44, 0x45, 0x31]; // "TDE1"
  const VERSION = 1;
  const HEADER = 32;
  const TAG = 16;
  const CHUNK = 4 << 20;
  const MAX_CHUNK = 16 << 20;

  const subtle = root.crypto && root.crypto.subtle;

  const b64url = (bytes) => {
    let s = "";
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  };
  const unb64url = (str) => {
    const s = atob(str.replace(/-/g, "+").replace(/_/g, "/"));
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  };

  function available() {
    return !!subtle && typeof root.ReadableStream === "function";
  }

  async function newKey() {
    const raw = root.crypto.getRandomValues(new Uint8Array(32));
    const key = await subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
    return { key, encoded: b64url(raw) };
  }

  async function importKey(encoded) {
    let raw;
    try { raw = unb64url(String(encoded || "")); } catch (_) { raw = null; }
    if (!raw || raw.length !== 32) throw new Error("invalid key");
    return subtle.importKey("raw", raw, "AES-GCM", false, ["decrypt"]);
  }

  const chunkCount = (size, chunk) => Math.max(1, Math.ceil(size / chunk));
  const encryptedSize = (size, chunk = CHUNK) => HEADER + size + TAG * chunkCount(size, chunk);

  function makeHeader(size, chunk) {
    const h = new Uint8Array(HEADER);
    const v = new DataView(h.buffer);
    h.set(MAGIC, 0);
    h[4] = VERSION;
    v.setUint32(8, chunk);
    h.set(root.crypto.getRandomValues(new Uint8Array(8)), 12);
    v.setUint32(20, Math.floor(size / 2 ** 32));
    v.setUint32(24, size >>> 0);
    return h;
  }

  function parseHeader(h) {
    if (h.length !== HEADER || MAGIC.some((b, i) => h[i] !== b)) throw new Error("not an encrypted tmpdrop file");
    if (h[4] !== VERSION) throw new Error("unsupported encryption version");
    const v = new DataView(h.buffer, h.byteOffset, HEADER);
    const chunk = v.getUint32(8);
    const size = v.getUint32(20) * 2 ** 32 + v.getUint32(24);
    if (!chunk || chunk > MAX_CHUNK || !Number.isSafeInteger(size)) throw new Error("corrupt header");
    return { chunk, size, count: chunkCount(size, chunk) };
  }

  function nonceFor(header, i) {
    const n = new Uint8Array(12);
    n.set(header.subarray(12, 20), 0);
    new DataView(n.buffer).setUint32(8, i);
    return n;
  }

  function aadFor(header, last) {
    const a = new Uint8Array(HEADER + 1);
    a.set(header, 0);
    a[HEADER] = last ? 1 : 0;
    return a;
  }

  // Encrypts chunk i of a File/Blob. The header is prepended to chunk 0 so the
  // upload is just the concatenation of what this returns for i = 0..count-1.
  async function encryptChunk(file, key, header, i) {
    const { chunk, size, count } = parseHeader(header);
    const start = i * chunk;
    const plain = new Uint8Array(await file.slice(start, Math.min(start + chunk, size)).arrayBuffer());
    const ct = new Uint8Array(await subtle.encrypt(
      { name: "AES-GCM", iv: nonceFor(header, i), additionalData: aadFor(header, i === count - 1) },
      key, plain));
    if (i !== 0) return ct;
    const out = new Uint8Array(HEADER + ct.length);
    out.set(header, 0);
    out.set(ct, HEADER);
    return out;
  }

  // Byte queue for the decryptor: collects network pieces, hands out exact sizes.
  function queue() {
    const parts = [];
    let length = 0;
    return {
      get length() { return length; },
      push(p) { if (p.length) { parts.push(p); length += p.length; } },
      take(n) {
        const out = new Uint8Array(n);
        let off = 0;
        while (off < n) {
          const p = parts[0];
          const want = n - off;
          if (p.length <= want) { out.set(p, off); off += p.length; parts.shift(); }
          else { out.set(p.subarray(0, want), off); parts[0] = p.subarray(want); off += want; }
        }
        length -= n;
        return out;
      },
    };
  }

  // Reads the header from a ciphertext ReadableStream and returns the plaintext
  // size plus a ReadableStream that yields the decrypted file, chunk by chunk,
  // with backpressure (at most three decrypted chunks are buffered ahead). Any tampering,
  // wrong key or truncation errors the stream instead of yielding bad data.
  async function decryptStream(body, key, hooks = {}) {
    const reader = body.getReader();
    const q = queue();
    let ended = false;
    const fill = async (n) => {
      while (q.length < n && !ended) {
        const { value, done } = await reader.read();
        if (done) ended = true; else q.push(value);
      }
      return q.length >= n;
    };

    if (!(await fill(HEADER))) throw new Error("file is truncated");
    const header = q.take(HEADER);
    const info = parseHeader(header);
    let i = 0;
    let done = 0;

    const stream = new ReadableStream({
      async pull(ctrl) {
        try {
          if (i >= info.count) {
            if (q.length || (await fill(1))) throw new Error("unexpected data after the last chunk");
            ctrl.close();
            if (hooks.done) hooks.done();
            return;
          }
          const last = i === info.count - 1;
          const plainLen = last ? info.size - (info.count - 1) * info.chunk : info.chunk;
          if (!(await fill(plainLen + TAG))) throw new Error("file is truncated");
          let plain;
          try {
            plain = new Uint8Array(await subtle.decrypt(
              { name: "AES-GCM", iv: nonceFor(header, i), additionalData: aadFor(header, last) },
              key, q.take(plainLen + TAG)));
          } catch (_) {
            throw new Error("wrong key or damaged file");
          }
          i++;
          done += plain.length;
          if (hooks.progress) hooks.progress(done, info.size);
          if (plain.length) ctrl.enqueue(plain);
          if (i >= info.count && plain.length === 0) {
            // Empty file: nothing to enqueue, finish on this pull.
            if (q.length || (await fill(1))) throw new Error("unexpected data after the last chunk");
            ctrl.close();
            if (hooks.done) hooks.done();
          }
        } catch (err) {
          reader.cancel().catch(() => {});
          if (hooks.error) hooks.error(err);
          ctrl.error(err);
        }
      },
      cancel(reason) { reader.cancel(reason).catch(() => {}); },
    }, { highWaterMark: 3 });

    return { size: info.size, stream };
  }

  // Verifies the key against the first chunk only, fetched with a Range
  // request, which the server does not count as a download. That way a wrong
  // key never burns a limited download. Throws like decryptStream does.
  async function checkKey(id, key, password) {
    const headers = { Range: `bytes=0-${HEADER + MAX_CHUNK + TAG - 1}` };
    if (password) headers["X-File-Password"] = password;
    const res = await fetch(`/d/${id}`, { headers, cache: "no-store" });
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try { const j = await res.json(); if (j.error) msg = j.error; } catch (_) {}
      throw Object.assign(new Error(msg), { status: res.status });
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length < HEADER + TAG) throw new Error("file is truncated");
    const header = bytes.subarray(0, HEADER);
    const info = parseHeader(header);
    const last = info.count === 1;
    const len = (last ? info.size : info.chunk) + TAG;
    if (bytes.length < HEADER + len) throw new Error("file is truncated");
    try {
      await subtle.decrypt({ name: "AES-GCM", iv: nonceFor(header, 0), additionalData: aadFor(header, last) },
        key, bytes.subarray(HEADER, HEADER + len));
    } catch (_) {
      throw new Error("wrong key or damaged file");
    }
  }

  // Encrypts `file` in the browser and uploads it through the chunked session
  // API, keeping PARALLEL chunks in flight (each one is encrypted just before it
  // is sent and written by the server at its own offset).
  // opts: { ttl, password, max_downloads, note }; onProgress(sentBytes, totalBytes).
  // Resolves to { file: <server DTO>, key: <base64url key> }.
  const PARALLEL = 3;

  async function upload(file, opts, onProgress, signal) {
    const { key, encoded } = await newKey();
    const header = makeHeader(file.size, CHUNK);
    const count = chunkCount(file.size, CHUNK);
    const total = encryptedSize(file.size, CHUNK);
    const offsetOf = (i) => (i === 0 ? 0 : HEADER + i * (CHUNK + TAG));

    const json = async (res) => { try { return await res.json(); } catch (_) { return {}; } };
    const fail = async (res) => { const j = await json(res); throw new Error(j.error || `HTTP ${res.status}`); };
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    let res = await fetch("/api/upload/encrypted", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: file.name, size: total, stride: CHUNK + TAG, ttl: opts.ttl || "", password: opts.password || "",
        max_downloads: opts.max_downloads || "", note: opts.note || "",
      }),
      signal,
    });
    if (!res.ok) await fail(res);
    const { session } = await res.json();
    const base = `/api/upload/encrypted/${session}`;

    let sent = 0;
    let next = 0;
    let failed = null;

    async function put(i, body) {
      for (let attempt = 0; ; attempt++) {
        let r;
        try {
          r = await fetch(`${base}/${i}?offset=${offsetOf(i)}`, {
            method: "PUT", body, signal,
            headers: { "Content-Type": "application/octet-stream" },
          });
        } catch (err) {
          if ((signal && signal.aborted) || failed) throw err;
          if (attempt < 3) { await sleep(1000 * 2 ** attempt); continue; }
          throw new Error("network error");
        }
        if (r.ok) return;
        if (r.status >= 500 && r.status !== 507 && attempt < 3) { await sleep(1000 * 2 ** attempt); continue; }
        await fail(r);
      }
    }

    async function worker() {
      while (!failed && next < count) {
        const i = next++;
        const body = await encryptChunk(file, key, header, i);
        await put(i, body);
        sent += body.length;
        if (onProgress) onProgress(sent, total);
      }
    }

    try {
      const workers = [];
      for (let w = 0; w < Math.min(PARALLEL, count); w++) {
        workers.push(worker().catch((err) => { failed = failed || err; }));
      }
      await Promise.all(workers);
      if (failed) throw failed;
      res = await fetch(`${base}/finish`, { method: "POST", signal });
      if (!res.ok) await fail(res);
      return { file: await res.json(), key: encoded };
    } catch (err) {
      fetch(base, { method: "DELETE" }).catch(() => {});
      throw err;
    }
  }

  root.TDE = {
    CHUNK, HEADER, TAG, available, newKey, importKey, makeHeader, parseHeader,
    encryptChunk, encryptedSize, decryptStream, checkKey, upload, b64url,
  };
})(typeof self !== "undefined" ? self : globalThis);
