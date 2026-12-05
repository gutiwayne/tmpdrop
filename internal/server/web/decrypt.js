"use strict";

// Decryption page for /s/{id}#k=<key>. Prefers the service worker (streams the
// plaintext into a normal download, any size); without one it decrypts into
// memory, which is fine for small files and asks first for big ones.
(() => {
  const $ = (sel) => document.querySelector(sel);
  const MEMORY_WARN = 1 << 30;

  const fmtBytes = (n) => {
    if (!Number.isFinite(n)) return "-";
    const units = ["B", "KB", "MB", "GB", "TB"];
    let i = 0;
    while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
    return `${n.toFixed(n >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
  };

  const msg = (text, isError = false) => {
    const m = $("#e2e-msg");
    m.textContent = text;
    m.classList.toggle("error-text", isError);
  };
  const bar = (done, total) => {
    $("#e2e-progress").classList.remove("hidden");
    $("#e2e-bar").style.width = `${total ? Math.round((done / total) * 100) : 100}%`;
  };

  const id = (/^\/s\/([0-9a-f]{24})$/.exec(location.pathname) || [])[1];
  const keyStr = new URLSearchParams(location.hash.slice(1)).get("k") || "";
  let file = null;
  let busy = false;

  async function init() {
    if (!id) { msg("Invalid link.", true); return; }
    if (!window.TDE || !TDE.available()) {
      msg("This browser cannot decrypt files (needs HTTPS and Web Crypto).", true);
      return;
    }
    if (!keyStr) { msg("The link is incomplete: the key after # is missing.", true); return; }
    try { await TDE.importKey(keyStr); } catch (_) { msg("The key in the link is not valid.", true); return; }

    const res = await fetch(`/api/files/${id}`, { cache: "no-store" });
    if (!res.ok) {
      let m = `HTTP ${res.status}`;
      try { const j = await res.json(); if (j.error) m = j.error; } catch (_) {}
      msg(`File unavailable: ${m}`, true);
      return;
    }
    file = await res.json();
    $("#e2e-name").textContent = file.name;
    $("#e2e-size").textContent = fmtBytes(Math.max(0, file.size - TDE.HEADER - TDE.TAG * Math.max(1, Math.ceil((file.size - TDE.HEADER) / (TDE.CHUNK + TDE.TAG)))));
    if (!file.encrypted) {
      msg("This file is not encrypted; downloading it directly.");
      location.href = `/d/${id}`;
      return;
    }
    if (file.protected) $("#e2e-pw-row").classList.remove("hidden");
    $("#e2e-get").disabled = false;
  }

  async function viaWorker(password) {
    const reg = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
    await navigator.serviceWorker.ready;
    const worker = reg.active || navigator.serviceWorker.controller;
    if (!worker) throw new Error("service worker not active");

    const token = TDE.b64url(crypto.getRandomValues(new Uint8Array(16)));
    await new Promise((resolve, reject) => {
      const ch = new MessageChannel();
      const timer = setTimeout(() => reject(new Error("service worker did not answer")), 5000);
      ch.port1.onmessage = () => { clearTimeout(timer); resolve(); };
      worker.postMessage({ type: "job", token, id, key: keyStr, name: file.name, password }, [ch.port2]);
    });

    return new Promise((resolve, reject) => {
      const ping = setInterval(() => worker.postMessage({ type: "ping" }), 10000);
      const finish = (fn, v) => {
        clearInterval(ping);
        navigator.serviceWorker.removeEventListener("message", onMsg);
        setTimeout(() => frame.remove(), 60000);
        fn(v);
      };
      const onMsg = (e) => {
        const d = e.data || {};
        if (d.token !== token) return;
        if (d.type === "progress") bar(d.done, d.total);
        else if (d.type === "done") finish(resolve);
        else if (d.type === "error") finish(reject, Object.assign(new Error(d.message), { status: d.status }));
      };
      navigator.serviceWorker.addEventListener("message", onMsg);
      // A hidden frame keeps this page in place whatever the worker answers.
      const frame = document.createElement("iframe");
      frame.hidden = true;
      frame.src = `/s/${id}/get?t=${encodeURIComponent(token)}`;
      document.body.appendChild(frame);
    });
  }

  async function inMemory(password) {
    if (file.size > MEMORY_WARN &&
        !confirm(`This browser has to decrypt in memory. The file is ${fmtBytes(file.size)}; continue?`)) {
      throw new Error("cancelled");
    }
    const key = await TDE.importKey(keyStr);
    const headers = {};
    if (password) headers["X-File-Password"] = password;
    const res = await fetch(`/d/${id}`, { headers, cache: "no-store" });
    if (!res.ok) {
      let m = `HTTP ${res.status}`;
      try { const j = await res.json(); if (j.error) m = j.error; } catch (_) {}
      throw Object.assign(new Error(m), { status: res.status });
    }
    const { stream } = await TDE.decryptStream(res.body, key, { progress: bar });
    const blob = await new Response(stream).blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = file.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  $("#e2e-get").addEventListener("click", async () => {
    if (busy || !file) return;
    busy = true;
    const btn = $("#e2e-get");
    btn.disabled = true;
    const password = file.protected ? $("#e2e-pw").value : "";
    msg("Decrypting…");
    bar(0, 1);
    try {
      await TDE.checkKey(id, await TDE.importKey(keyStr), password);
      let streamed = false;
      if ("serviceWorker" in navigator) {
        try { await viaWorker(password); streamed = true; } catch (err) {
          if (err.status || /key|damaged|truncated|header|version|data after/.test(err.message)) throw err;
          // Worker unavailable (private mode, blocked…): fall back to memory.
        }
      }
      if (!streamed) await inMemory(password);
      msg("Done. The decrypted file is in your downloads.");
    } catch (err) {
      if (err.message !== "cancelled") msg(`Could not decrypt: ${err.message}`, true);
      else msg("");
      $("#e2e-progress").classList.add("hidden");
    } finally {
      busy = false;
      btn.disabled = false;
    }
  });

  // The key is read once; a corrected link (new #k=) must start over.
  window.addEventListener("hashchange", () => location.reload());

  init().catch((err) => msg(`Error: ${err.message}`, true));
})();
