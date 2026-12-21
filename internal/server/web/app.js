"use strict";

(() => {
  const $ = (sel) => document.querySelector(sel);
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };

  const state = { pollTimers: {}, shareLinks: [], clearSelection: () => {}, converting: new Set(), maxFileSize: 0, maxStorage: 0, used: 0, diskAvailable: -1 };
  const HUGE_FILE = 100 * 1024 ** 3;

  const fmtBytes = (n) => {
    if (!Number.isFinite(n)) return "-";
    const units = ["B", "KB", "MB", "GB", "TB"];
    let i = 0;
    while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
    return `${n.toFixed(n >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
  };

  const fmtWhen = (iso) => {
    if (!iso) return "never";
    const d = new Date(iso);
    const diff = d.getTime() - Date.now();
    if (diff < 0) return "expired";
    if (diff < 24 * 3600 * 1000) return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    return d.toLocaleDateString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  };

  const stripExt = (name) => {
    const i = name.lastIndexOf(".");
    return i > 0 ? name.slice(0, i) : name;
  };

  const shareURL = (f) => new URL(f.share_url || f.download_url || f.url, location.href).href +
    (f.e2e_key ? `#k=${f.e2e_key}` : "");

  const E2E_HINT = "Encrypted file: open its full share link (with the key) to download it";

  // navigator.clipboard only exists in a secure context, so it is missing on
  // plain http://<ip>:8080 — which is exactly how most people will run this.
  // execCommand is the fallback there; if even that is gone the caller still
  // shows the link in a field the reader can select.
  const copyText = async (text) => {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (_) { /* fall through */ }

    const ta = el("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    try {
      ta.select();
      ta.setSelectionRange(0, text.length);
      return document.execCommand("copy");
    } catch (_) {
      return false;
    } finally {
      ta.remove();
    }
  };

  // One link goes in the field; several are listed below it, each with its
  // own Copy button, and the main button copies them all.
  const showShareList = (files) => {
    const box = $("#share");
    const field = $("#share-link");
    const list = $("#share-list");
    if (!box || !field || !list) return;
    state.shareLinks = files.map(shareURL);
    const many = files.length > 1;
    field.value = state.shareLinks[0];
    field.classList.toggle("hidden", many);
    $("#share-copy").textContent = many ? "Copy all" : "Copy";
    list.replaceChildren();
    list.classList.toggle("hidden", !many);
    if (many) {
      files.forEach((f, i) => {
        const li = el("li");
        li.appendChild(el("span", "fname", f.name));
        const link = el("input");
        link.type = "text";
        link.readOnly = true;
        link.value = state.shareLinks[i];
        link.setAttribute("aria-label", "Share link");
        const copy = el("button", "btn", "Copy");
        copy.type = "button";
        copy.addEventListener("click", async () => {
          if (await copyText(link.value)) toast("Link copied");
          else { link.select(); toast("Could not copy — the link is selected", true); }
        });
        li.append(link, copy);
        list.appendChild(li);
      });
    }
    box.classList.toggle("e2e", files.some((f) => f.e2e_key));
    box.classList.remove("hidden");
  };
  const showShare = (f) => showShareList([f]);

  const copyLink = async (f) => {
    const url = shareURL(f);
    if (await copyText(url)) {
      toast("Link copied");
    } else {
      toast("Could not copy — select the link above", true);
    }
    showShare(f);
  };

  let toastTimer = null;
  const toast = (msg, isError = false) => {
    const t = $("#toast");
    t.textContent = msg;
    t.classList.toggle("error", isError);
    t.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove("show"), 3600);
  };

  const api = async (url, opts = {}) => {
    const res = await fetch(url, opts);
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try { const j = await res.json(); if (j.error) msg = j.error; } catch (_) {}
      throw new Error(msg);
    }
    const ct = res.headers.get("content-type") || "";
    return ct.includes("application/json") ? res.json() : res.text();
  };

  async function loadFiles() {
    try {
      const data = await api("/api/files");
      renderUsage(data);
      renderList(data.files);
    } catch (err) {
      renderList([]);
      toast(`Could not load files: ${err.message}`, true);
    }
  }

  function renderUsage(data) {
    state.maxFileSize = data.max_file_size || 0;
    state.maxStorage = data.max_storage || 0;
    state.used = data.used || 0;
    state.diskAvailable = Number.isFinite(data.disk_available) ? data.disk_available : -1;
    const text = `${data.count} file${data.count === 1 ? "" : "s"} · ` +
      `<strong>${fmtBytes(data.used)}</strong> of ${data.max_storage ? fmtBytes(data.max_storage) : "∞"}`;
    $("#usage").innerHTML = text;
  }

  function renderList(files) {
    const box = $("#file-list");
    box.innerHTML = "";
    $("#empty").classList.toggle("hidden", files.length > 0);

    if (!files.length) return;

    const table = el("table");
    const thead = el("thead");
    const headRow = el("tr");
    for (const t of ["Name", "Size", "Expires", "Downloads", "Actions"]) {
      headRow.appendChild(el("th", null, t));
    }
    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = el("tbody");
    for (const f of files) {
      const tr = el("tr");

      const nameCell = el("td");
      const nameLink = el("a", "fname", stripExt(f.name));
      nameLink.href = f.url;
      nameLink.title = "Open";
      nameLink.addEventListener("click", (e) => {
        if (f.encrypted) { e.preventDefault(); toast(E2E_HINT); return; }
        if (f.protected) { e.preventDefault(); openFile(f); }
      });
      if (f.encrypted) {
        const lock = el("span", "lock", "🔒");
        lock.title = "End-to-end encrypted";
        nameCell.appendChild(lock);
      }
      nameCell.appendChild(nameLink);
      tr.appendChild(nameCell);

      tr.appendChild(el("td", "mono", fmtBytes(f.size)));

      // Expiry as a "stamp": the text sits in a span so it can be shaped without breaking the cell
      const expCell = el("td", "exp");
      const expTag = el("span", "stamp", fmtWhen(f.expires_at));
      if (f.expires_at && !f.expired) expTag.classList.add("expiring");
      if (f.expired) expTag.classList.add("expired");
      if (!f.expires_at) expTag.classList.add("forever");
      expCell.appendChild(expTag);
      tr.appendChild(expCell);

      tr.appendChild(el("td", null, f.max_downloads ? `${f.downloads}/${f.max_downloads}` : String(f.downloads)));

      tr.appendChild(buildActions(f));
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    box.appendChild(table);
  }

  function buildActions(f) {
    const cell = el("td");
    const actions = el("div", "actions");

    if (f.encrypted) {
      const dl = el("button", null, "Download");
      dl.title = E2E_HINT;
      dl.addEventListener("click", () => toast(E2E_HINT));
      actions.appendChild(dl);
    } else if (f.formats && f.formats.length) {
      if (f.formats.length > 1) {
        actions.appendChild(buildDropdown("Download", f.formats.map((fmt) => ({
          label: `.${fmt.ext}`,
          run: () => downloadFormat(fmt),
        }))));
      } else {
        const fmt = f.formats[0];
        const dl = el("button", null, "Download");
        dl.addEventListener("click", () => downloadFormat(fmt));
        actions.appendChild(dl);
      }
    }

    if (f.convert_available && f.targets && f.targets.length) {
      if (state.converting.has(f.id)) {
        const busy = el("button", null, "Converting…");
        busy.disabled = true;
        actions.appendChild(busy);
      } else {
        const groups = {};
        for (const t of f.targets) {
          const c = t.converter || "convert";
          (groups[c] = groups[c] || []).push(t);
        }
        const opts = [];
        for (const [conv, targets] of Object.entries(groups)) {
          for (const t of targets) {
            opts.push({
              label: `.${t.ext}`,
              run: () => startConvert(f, t.ext, conv),
            });
          }
        }
        actions.appendChild(buildDropdown("Convert", opts));
      }
    }

    if (!f.encrypted) {
      const copy = el("button", null, "Copy");
      copy.title = "Copy the share link";
      copy.addEventListener("click", () => copyLink(f));
      actions.appendChild(copy);
    }

    const del = el("button", "danger", "Delete");
    del.addEventListener("click", async () => {
      if (!confirm(`Delete "${f.name}"?`)) return;
      try {
        await api(`/api/files/${f.id}`, { method: "DELETE" });
        toast("Deleted");
        loadFiles();
      } catch (err) {
        toast(`Delete failed: ${err.message}`, true);
      }
    });
    actions.appendChild(del);

    cell.appendChild(actions);
    return cell;
  }

  function buildDropdown(label, options) {
    const wrap = el("div", "dd");
    const btn = el("button", null, `${label} ▾`);
    const menu = el("div", "dd-menu");
    menu.appendChild(el("p", "head", label));
    for (const opt of options) {
      const b = el("button", null, opt.label);
      b.addEventListener("click", () => {
        closeDropdowns();
        opt.run();
      });
      menu.appendChild(b);
    }
    wrap.appendChild(btn);
    wrap.appendChild(menu);
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      wrap.classList.toggle("open");
    });
    return wrap;
  }

  function closeDropdowns() {
    document.querySelectorAll(".dd.open").forEach((n) => n.classList.remove("open"));
  }
  document.addEventListener("click", closeDropdowns);

  let pwResolve = null;
  function askPassword(name) {
    return new Promise((resolve) => {
      $("#pw-file-name").textContent = name;
      $("#pw-input").value = "";
      $("#password-modal").classList.remove("hidden");
      pwResolve = resolve;
      setTimeout(() => $("#pw-input").focus(), 50);
    });
  }
  $("#pw-ok").addEventListener("click", () => {
    const v = $("#pw-input").value;
    $("#password-modal").classList.add("hidden");
    if (pwResolve) { const r = pwResolve; pwResolve = null; r(v); }
  });
  $("#pw-cancel").addEventListener("click", () => {
    $("#password-modal").classList.add("hidden");
    if (pwResolve) { const r = pwResolve; pwResolve = null; r(null); }
  });
  $("#password-modal").addEventListener("keydown", (e) => {
    if (e.key === "Enter") $("#pw-ok").click();
    if (e.key === "Escape") $("#pw-cancel").click();
  });

  async function downloadFile(target, password) {
    const headers = {};
    if (password) headers["X-File-Password"] = password;
    const res = await fetch(target.url, { headers });
    if (res.status === 401 || res.status === 403) {
      throw new Error(res.status === 401 ? "password required" : "incorrect password");
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = target.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  async function downloadFormat(fmt) {
    if (!fmt.protected) {
      const a = document.createElement("a");
      a.href = fmt.url;
      a.download = "";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => loadFiles(), 1500);
      return;
    }
    const pw = await askPassword(fmt.name);
    if (pw == null) return;
    try {
      await downloadFile(fmt, pw);
      setTimeout(() => loadFiles(), 1500);
    } catch (err) {
      toast(err.message, true);
    }
  }

  async function openFile(f) {
    const pw = await askPassword(f.name);
    if (pw == null) return;
    try {
      const res = await fetch(f.url, { headers: { "X-File-Password": pw } });
      if (res.status === 401 || res.status === 403) { toast("Incorrect password", true); return; }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      window.open(url, "_blank");
      setTimeout(() => URL.revokeObjectURL(url), 30000);
    } catch (err) {
      toast(`Could not open: ${err.message}`, true);
    }
  }

  async function startConvert(f, target, converter) {
    try {
      await api(`/api/files/${f.id}/convert`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ target, converter }),
      });
      state.converting.add(f.id);
      toast(`Converting to .${target}…`);
      loadFiles();
      pollConvert(f.id, target);
    } catch (err) {
      toast(`Convert failed: ${err.message}`, true);
    }
  }

  function pollConvert(id, target) {
    clearTimeout(state.pollTimers[id]);
    const tick = async () => {
      try {
        const j = await api(`/api/convert/${id}`);
        if (j.status === "done") {
          state.converting.delete(id);
          toast(`Converted to .${target} — it is now in the Download menu`);
          loadFiles();
          return;
        }
        if (j.status === "error") {
          state.converting.delete(id);
          loadFiles();
          toast(`Conversion failed: ${j.message}`, true);
          return;
        }
        state.pollTimers[id] = setTimeout(tick, 2000);
      } catch (err) {
        state.converting.delete(id);
        loadFiles();
        toast(`Convert status error: ${err.message}`, true);
      }
    };
    tick();
  }

  // A selection is a list of { path, file, root }: root is the top folder an
  // item came from (null for a loose file), path its name inside that folder.
  function setupUpload() {
    const dz = $("#dropzone");
    const input = $("#file");
    const folderInput = $("#folder");
    const hint = $("#drop-hint");
    const selected = $("#selected-file");
    const count = $("#selected-count");
    let selection = [];

    const setSelection = (items) => {
      selection = items;
      const has = items.length > 0;
      selected.classList.toggle("hidden", !has);
      count.classList.toggle("hidden", items.length < 2);
      hint.classList.toggle("hidden", has);
      dz.classList.toggle("has-file", has);
      if (!has) { selected.textContent = ""; count.textContent = ""; return; }
      const roots = [...new Set(items.filter((i) => i.root).map((i) => i.root))];
      const loose = items.filter((i) => !i.root).map((i) => i.file.name);
      const names = [...roots.map((r) => `${r}/`), ...loose];
      selected.textContent = `✓ ${names.slice(0, 5).join(", ")}${names.length > 5 ? ", …" : ""}`;
      const size = items.reduce((s, i) => s + i.file.size, 0);
      count.textContent = `${items.length} files · ${fmtBytes(size)}`;
    };
    state.clearSelection = () => {
      input.value = "";
      folderInput.value = "";
      setSelection([]);
    };

    input.addEventListener("change", () => {
      setSelection([...input.files].map((f) => ({ path: f.name, file: f, root: null })));
    });
    $("#folder-btn").addEventListener("click", () => folderInput.click());
    folderInput.addEventListener("change", () => {
      const files = [...folderInput.files];
      if (!files.length) { toast("The folder is empty", true); return; }
      setSelection(files.map((f) => {
        const path = f.webkitRelativePath || f.name;
        return { path, file: f, root: path.includes("/") ? path.split("/")[0] : null };
      }));
    });

    const e2eBox = $("#e2e");
    const stripBox = $("#strip-metadata");
    if (!window.TDE || !TDE.available()) {
      e2eBox.disabled = true;
      e2eBox.closest("label").title = "Needs HTTPS and a browser with Web Crypto";
    }
    e2eBox.addEventListener("change", () => {
      stripBox.disabled = e2eBox.checked;
      $("#e2e-hint").classList.toggle("hidden", !e2eBox.checked);
    });

    $("#share-copy").addEventListener("click", async () => {
      const field = $("#share-link");
      const text = state.shareLinks.join("\n");
      if (await copyText(text)) {
        toast(state.shareLinks.length > 1 ? "Links copied" : "Link copied");
      } else {
        field.select();
        toast("Could not copy — the link is selected", true);
      }
    });

    dz.addEventListener("dragover", (e) => { e.preventDefault(); dz.classList.add("drag"); });
    dz.addEventListener("dragleave", () => dz.classList.remove("drag"));
    dz.addEventListener("drop", async (e) => {
      e.preventDefault();
      dz.classList.remove("drag");
      try {
        const items = await collectDrop(e.dataTransfer);
        if (items.length) setSelection(items);
        else toast("Nothing to upload: the folder is empty", true);
      } catch (err) {
        toast(`Could not read the dropped items: ${err.message}`, true);
      }
    });

    $("#upload-form").addEventListener("submit", (e) => {
      e.preventDefault();
      if (!selection.length) { toast("Choose a file first", true); return; }
      uploadAll(selection);
    });
  }

  // Folders dropped onto the page are only reachable through the entries API;
  // the entries must be taken synchronously, before the first await.
  function collectDrop(dt) {
    const entries = [...(dt.items || [])]
      .filter((i) => i.kind === "file")
      .map((i) => (i.webkitGetAsEntry ? i.webkitGetAsEntry() : null));
    if (!entries.length || entries.some((en) => !en)) {
      return Promise.resolve([...dt.files].map((f) => ({ path: f.name, file: f, root: null })));
    }
    return (async () => {
      const out = [];
      for (const en of entries) await walkEntry(en, "", en.isDirectory ? en.name : null, out);
      return out;
    })();
  }

  async function walkEntry(entry, prefix, root, out) {
    if (entry.isFile) {
      const file = await new Promise((res, rej) => entry.file(res, rej));
      out.push({ path: prefix + entry.name, file, root });
      return;
    }
    if (!entry.isDirectory) return;
    const reader = entry.createReader();
    // readEntries returns the children in batches until it returns none.
    for (;;) {
      const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
      if (!batch.length) break;
      for (const child of batch) await walkEntry(child, `${prefix}${entry.name}/`, root, out);
    }
  }

  // Every folder becomes one zip; loose files go up one by one, unless
  // "bundle" packs the whole selection into a single zip.
  function groupSelection(items, bundle) {
    if (bundle) {
      const roots = new Set(items.map((i) => i.root));
      const only = roots.size === 1 ? [...roots][0] : null;
      const d = new Date();
      const p2 = (n) => String(n).padStart(2, "0");
      const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}`;
      return [{ name: only ? `${only}.zip` : `tmpdrop-${stamp}.zip`, entries: items }];
    }
    const groups = [];
    const folders = new Map();
    for (const it of items) {
      if (!it.root) { groups.push({ file: it.file }); continue; }
      if (!folders.has(it.root)) {
        const g = { name: `${it.root}.zip`, entries: [] };
        folders.set(it.root, g);
        groups.push(g);
      }
      folders.get(it.root).entries.push(it);
    }
    return groups;
  }

  async function uploadAll(items) {
    const btn = $("#upload-btn");
    const progress = $("#progress");
    const bar = $("#progress-bar");
    const encrypt = $("#e2e").checked;
    const groups = groupSelection(items, $("#bundle-zip").checked);
    const setBar = (done, total) => { bar.style.width = `${total ? Math.round((done / total) * 100) : 100}%`; };

    btn.disabled = true;
    bar.style.width = "0%";
    progress.classList.remove("hidden");
    try {
      const files = [];
      for (const g of groups) {
        if (g.file) { files.push(g.file); continue; }
        btn.textContent = "Zipping…";
        files.push(await TDZ.build(g.entries, g.name, setBar));
      }
      if (!checkSizes(files)) return;

      const total = files.reduce((s, f) => s + f.size, 0) || 1;
      const sent = new Array(files.length).fill(0);
      const results = new Array(files.length);
      let finished = 0;
      const label = () => {
        btn.textContent = files.length > 1
          ? `${encrypt ? "Encrypting…" : "Uploading…"} ${finished}/${files.length}`
          : (encrypt ? "Encrypting…" : "Uploading…");
      };
      label();
      bar.style.width = "0%";

      // Plain uploads two at a time; encrypted ones one at a time, since each
      // already keeps several chunks in flight.
      let next = 0;
      const worker = async () => {
        while (next < files.length) {
          const i = next++;
          const onProgress = (n) => { sent[i] = n; setBar(sent.reduce((a, b) => a + b, 0), total); };
          try {
            results[i] = { ok: true, f: await (encrypt ? uploadEncrypted(files[i], onProgress) : uploadPlain(files[i], onProgress)) };
          } catch (err) {
            results[i] = { ok: false, name: files[i].name, error: err.message };
          }
          sent[i] = files[i].size;
          finished++;
          label();
        }
      };
      await Promise.all(Array.from({ length: Math.min(encrypt ? 1 : 2, files.length) }, worker));

      const ok = results.filter((r) => r.ok).map((r) => r.f);
      const bad = results.filter((r) => !r.ok);
      if (files.length === 1) {
        if (ok.length) toast(`Uploaded: ${ok[0].name || files[0].name}`);
        else toast(`Upload failed: ${bad[0].error}`, true);
      } else if (bad.length) {
        toast(`${ok.length} uploaded, ${bad.length} failed (${bad[0].name}: ${bad[0].error})`, true);
      } else {
        toast(`${ok.length} uploaded`);
      }
      if (ok.length) {
        state.clearSelection();
        $("#password").value = "";
        showShareList(ok);
        loadFiles();
      }
    } catch (err) {
      toast(`Upload failed: ${err.message}`, true);
    } finally {
      btn.disabled = false;
      btn.textContent = "Upload";
      progress.classList.add("hidden");
    }
  }

  // Resolves to the server's file DTO; onProgress(sentBytes).
  function uploadPlain(file, onProgress) {
    const fd = new FormData();
    fd.append("ttl", $("#ttl").value);
    fd.append("password", $("#password").value);
    fd.append("max_downloads", $("#max-downloads").value);
    fd.append("strip_metadata", $("#strip-metadata").checked ? "true" : "false");
    fd.append("file", file);
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", "/api/upload");
      xhr.upload.addEventListener("progress", (ev) => {
        if (ev.lengthComputable) onProgress(Math.round((ev.loaded / ev.total) * file.size));
      });
      xhr.addEventListener("load", () => {
        let body = {};
        try { body = JSON.parse(xhr.responseText); } catch (_) {}
        if (xhr.status >= 200 && xhr.status < 300) resolve(body);
        else reject(new Error(body.error || `HTTP ${xhr.status}`));
      });
      xhr.addEventListener("error", () => reject(new Error("network error")));
      xhr.addEventListener("abort", () => reject(new Error("upload aborted")));
      xhr.send(fd);
    });
  }

  async function uploadEncrypted(file, onProgress) {
    const { file: created, key } = await TDE.upload(file, {
      ttl: $("#ttl").value,
      password: $("#password").value,
      max_downloads: $("#max-downloads").value,
    }, (done, total) => onProgress(Math.round((done / total) * file.size)));
    created.e2e_key = key;
    return created;
  }

  // Refuse early what the server would refuse after the whole transfer, and
  // ask before very large uploads, which only the free disk space bounds.
  function checkSizes(files) {
    const total = files.reduce((s, f) => s + f.size, 0);
    if (state.maxFileSize && files.some((f) => f.size > state.maxFileSize)) {
      toast(`Too large: the limit is ${fmtBytes(state.maxFileSize)}`, true);
      return false;
    }
    if (state.maxStorage && state.used + total > state.maxStorage) {
      toast(`Not enough space: ${fmtBytes(Math.max(0, state.maxStorage - state.used))} free`, true);
      return false;
    }
    // The server keeps a free-space reserve on its disk; this is what is left.
    if (state.diskAvailable >= 0 && total > state.diskAvailable) {
      toast(`Not enough disk space on the server: ${fmtBytes(state.diskAvailable)} usable`, true);
      return false;
    }
    if (total > HUGE_FILE) {
      return confirm(`This file is ${fmtBytes(total)}. Make sure the server has at least that much free disk space before uploading. Continue?`);
    }
    return true;
  }

  setupUpload();
  loadFiles();
})();
