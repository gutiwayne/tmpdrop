// tmpdrop service worker: turns /s/{id}/get?t=<token> into the decrypted file,
// streamed straight into the browser's download manager, so files of any size
// are decrypted without being held in memory. The decryption page hands over
// the key (from its #fragment) by postMessage under a one-time token; nothing
// key-related ever goes over the network. Every other request passes through.
"use strict";
importScripts("/assets/e2e.js?v=20261206b");

const jobs = new Map();
const JOB_TTL = 60 * 1000;

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("message", (e) => {
  const d = e.data || {};
  if (d.type === "job") {
    jobs.set(d.token, { ...d, at: Date.now() });
    if (e.ports[0]) e.ports[0].postMessage({ ok: true });
  } else if (d.type === "ping") {
    // Keeps the worker alive while a long download streams (Firefox and
    // Chromium stop idle workers after ~30 s even mid-response otherwise).
    e.waitUntil(new Promise((r) => setTimeout(r, 15000)));
  }
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== self.location.origin) return;
  const m = /^\/s\/([0-9a-f]{24})\/get$/.exec(url.pathname);
  if (!m) return;
  const token = url.searchParams.get("t") || "";
  const job = jobs.get(token);
  jobs.delete(token);
  for (const [t, j] of jobs) if (Date.now() - j.at > JOB_TTL) jobs.delete(t);
  if (!job || job.id !== m[1]) {
    e.respondWith(new Response("This download link has expired. Reload the page.", { status: 410 }));
    return;
  }
  e.respondWith(serve(job));
});

async function tell(job, msg) {
  const client = job.client ? await self.clients.get(job.client) : null;
  const targets = client ? [client] : await self.clients.matchAll({ type: "window" });
  for (const c of targets) c.postMessage({ token: job.token, ...msg });
}

function disposition(name) {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

async function serve(job) {
  try {
    const key = await TDE.importKey(job.key);
    const headers = {};
    if (job.password) headers["X-File-Password"] = job.password;
    const res = await fetch(`/d/${job.id}`, { headers, cache: "no-store" });
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try { const j = await res.json(); if (j.error) msg = j.error; } catch (_) {}
      tell(job, { type: "error", message: msg, status: res.status });
      return new Response(msg, { status: res.status });
    }
    const { size, stream } = await TDE.decryptStream(res.body, key, {
      progress: (n, total) => tell(job, { type: "progress", done: n, total }),
      done: () => tell(job, { type: "done" }),
      error: (err) => tell(job, { type: "error", message: err.message }),
    });
    return new Response(stream, {
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": disposition(job.name || "download"),
        "Content-Length": String(size),
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    tell(job, { type: "error", message: err.message });
    return new Response(err.message, { status: 500 });
  }
}
