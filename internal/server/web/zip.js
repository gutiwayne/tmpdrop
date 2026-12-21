"use strict";

// Browser-side ZIP packing for folder and multi-file uploads.
//
// Entries are STORED (no compression): the archive is a Blob made of small
// header buffers interleaved with the original File objects, so nothing is
// copied into memory and the browser streams the parts straight from disk on
// upload. The only full pass over the data is the CRC-32 each entry needs.
// ZIP64 records are written when a size, an offset or the entry count does not
// fit the classic fields, so archives larger than 4 GiB work.
//
//   TDZ.build([{ path: "dir/a.txt", file: File }, …], "dir.zip", onProgress)
//     → Promise<File>   onProgress(readBytes, totalBytes)
(function (root) {
  const MAX16 = 0xffff;
  const MAX32 = 0xffffffff;
  const READ = 8 * 1024 * 1024;

  const TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crcUpdate(crc, bytes) {
    let c = crc;
    for (let i = 0; i < bytes.length; i++) c = TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return c;
  }

  async function crc32(file, onRead) {
    let c = MAX32;
    for (let pos = 0; pos < file.size; pos += READ) {
      const chunk = new Uint8Array(await file.slice(pos, Math.min(pos + READ, file.size)).arrayBuffer());
      c = crcUpdate(c, chunk);
      if (onRead) onRead(chunk.length);
    }
    return (c ^ MAX32) >>> 0;
  }

  // MS-DOS date and time, local time, 2-second resolution, floored at 1980.
  function dosDateTime(ms) {
    const d = new Date(ms || Date.now());
    if (d.getFullYear() < 1980) return { time: 0, date: (1 << 5) | 1 };
    return {
      time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
      date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
    };
  }

  // Little-endian writer over a fixed-size buffer.
  function writer(size) {
    const buf = new Uint8Array(size);
    const dv = new DataView(buf.buffer);
    let p = 0;
    return {
      buf,
      u16(v) { dv.setUint16(p, v, true); p += 2; },
      u32(v) { dv.setUint32(p, v >>> 0, true); p += 4; },
      u64(v) { dv.setBigUint64(p, BigInt(v), true); p += 8; },
      bytes(b) { buf.set(b, p); p += b.length; },
    };
  }

  // Names inside the archive: forward slashes, no leading slash or dot
  // segments, and unique (a duplicate gets " (2)" before its extension).
  function cleanPath(path) {
    const parts = String(path).replace(/\\/g, "/").split("/")
      .filter((s) => s && s !== "." && s !== "..");
    return parts.join("/") || "file";
  }

  function uniquePath(path, used) {
    if (!used.has(path)) { used.add(path); return path; }
    const slash = path.lastIndexOf("/");
    const dot = path.lastIndexOf(".");
    const cut = dot > slash + 1 ? dot : path.length;
    for (let n = 2; ; n++) {
      const p = `${path.slice(0, cut)} (${n})${path.slice(cut)}`;
      if (!used.has(p)) { used.add(p); return p; }
    }
  }

  async function build(entries, name, onProgress) {
    const enc = new TextEncoder();
    const total = entries.reduce((s, e) => s + e.file.size, 0);
    let read = 0;
    const onRead = (n) => { read += n; if (onProgress) onProgress(read, total); };

    const used = new Set();
    const parts = [];
    const central = [];
    let offset = 0;

    for (const e of entries) {
      const nameBytes = enc.encode(uniquePath(cleanPath(e.path), used));
      const size = e.file.size;
      const crc = await crc32(e.file, onRead);
      const { time, date } = dosDateTime(e.file.lastModified);
      const big = size >= MAX32;

      const lh = writer(30 + nameBytes.length + (big ? 20 : 0));
      lh.u32(0x04034b50);
      lh.u16(big ? 45 : 20);
      lh.u16(0x0800); // UTF-8 names
      lh.u16(0); // stored
      lh.u16(time);
      lh.u16(date);
      lh.u32(crc);
      lh.u32(big ? MAX32 : size);
      lh.u32(big ? MAX32 : size);
      lh.u16(nameBytes.length);
      lh.u16(big ? 20 : 0);
      lh.bytes(nameBytes);
      if (big) { lh.u16(0x0001); lh.u16(16); lh.u64(size); lh.u64(size); }

      parts.push(lh.buf, e.file);
      central.push({ nameBytes, size, crc, time, date, offset });
      offset += lh.buf.length + size;
    }

    const cdStart = offset;
    for (const c of central) {
      const z64 = c.size >= MAX32 || c.offset >= MAX32;
      const ch = writer(46 + c.nameBytes.length + (z64 ? 28 : 0));
      ch.u32(0x02014b50);
      ch.u16(45); // made by: ZIP 4.5, MS-DOS attributes
      ch.u16(z64 ? 45 : 20);
      ch.u16(0x0800);
      ch.u16(0);
      ch.u16(c.time);
      ch.u16(c.date);
      ch.u32(c.crc);
      ch.u32(z64 ? MAX32 : c.size);
      ch.u32(z64 ? MAX32 : c.size);
      ch.u16(c.nameBytes.length);
      ch.u16(z64 ? 28 : 0);
      ch.u16(0); // comment
      ch.u16(0); // disk
      ch.u16(0); // internal attributes
      ch.u32(0); // external attributes
      ch.u32(z64 ? MAX32 : c.offset);
      ch.bytes(c.nameBytes);
      if (z64) { ch.u16(0x0001); ch.u16(24); ch.u64(c.size); ch.u64(c.size); ch.u64(c.offset); }
      parts.push(ch.buf);
      offset += ch.buf.length;
    }

    const cdSize = offset - cdStart;
    const count = central.length;
    const z64 = count >= MAX16 || cdStart >= MAX32 || cdSize >= MAX32;
    if (z64) {
      const rec = writer(56 + 20);
      rec.u32(0x06064b50);
      rec.u64(44);
      rec.u16(45);
      rec.u16(45);
      rec.u32(0);
      rec.u32(0);
      rec.u64(count);
      rec.u64(count);
      rec.u64(cdSize);
      rec.u64(cdStart);
      rec.u32(0x07064b50); // locator
      rec.u32(0);
      rec.u64(offset);
      rec.u32(1);
      parts.push(rec.buf);
    }
    const end = writer(22);
    end.u32(0x06054b50);
    end.u16(0);
    end.u16(0);
    end.u16(z64 ? MAX16 : count);
    end.u16(z64 ? MAX16 : count);
    end.u32(z64 ? MAX32 : cdSize);
    end.u32(z64 ? MAX32 : cdStart);
    end.u16(0);
    parts.push(end.buf);

    if (onProgress) onProgress(total, total);
    return new File(parts, name, { type: "application/zip", lastModified: Date.now() });
  }

  root.TDZ = { build, crc32, cleanPath };
})(typeof self !== "undefined" ? self : globalThis);
