// Puts the game on a Meta Quest from the web page: USB cable, one button, one "Allow" inside the headset.
// It speaks the headset's own install protocol (ADB) through the browser's WebUSB. Nothing else is needed on the computer, and nothing
// is loaded from anywhere but this site. Works in Chrome, Edge and Opera (Firefox and Safari have no WebUSB).
(() => {
'use strict';
const PACKAGE = 'com.playtimevr.playtime';
const CNXN = 0x4e584e43, AUTH = 0x48545541, OPEN = 0x4e45504f, OKAY = 0x59414b4f, CLSE = 0x45534c43, WRTE = 0x45545257;
const VERSION = 0x01000001, MOST = 1024 * 1024;
const utf8 = new TextEncoder(), text = new TextDecoder();

/** Something went wrong that the player can do something about: `code` picks the help. */
class Trouble extends Error { constructor(code, more) { super(more || code); this.code = code; } }

// ---------------------------------------------------------------- the key this browser shows the headset
// (made once and kept in this browser, so "Always allow from this computer" works the next time)
const toBig = b => { let s = '0x'; for (const x of b) s += x.toString(16).padStart(2, '0'); return BigInt(s); };
const fromBig = (v, n) => { const b = new Uint8Array(n); for (let i = n - 1; i >= 0; i--) { b[i] = Number(v & 255n); v >>= 8n; } return b; };
const unb64 = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const b64 = b => { let s = ''; for (const x of b) s += String.fromCharCode(x); return btoa(s); };
function power(a, e, n) { let r = 1n; a %= n; while (e > 0n) { if (e & 1n) r = r * a % n; a = a * a % n; e >>= 1n; } return r; }

async function key() {
  let j = null; try { j = JSON.parse(localStorage.getItem('headset-key')); } catch { }
  if (!j || !j.d) {
    const k = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-1' }, true, ['sign', 'verify']);
    const w = await crypto.subtle.exportKey('jwk', k.privateKey); j = { n: w.n, d: w.d }; try { localStorage.setItem('headset-key', JSON.stringify(j)); } catch { }
  }
  return { n: toBig(unb64(j.n)), d: toBig(unb64(j.d)) };
}
/** The headset's 20 random bytes, signed (PKCS#1, the bytes taken as a finished SHA-1). */
function sign(k, token) {
  const head = [0x30, 0x21, 0x30, 0x09, 0x06, 0x05, 0x2b, 0x0e, 0x03, 0x02, 0x1a, 0x05, 0x00, 0x04, 0x14], m = new Uint8Array(256).fill(0xff);
  m[0] = 0; m[1] = 1; const at = 256 - head.length - token.length; m[at - 1] = 0; m.set(head, at); m.set(token, at + head.length); return fromBig(power(toBig(m), k.d, k.n), 256);
}
/** The public half, in the form Android keeps it. */
function publicKey(k) {
  const out = new Uint8Array(524), v = new DataView(out.buffer), W = 1n << 32n; let inv = 1n; const low = k.n % W; for (let i = 0; i < 6; i++) inv = inv * (2n - low * inv % W + W) % W;
  v.setUint32(0, 64, true); v.setUint32(4, Number((W - inv) % W), true); out.set(fromBig(k.n, 256).reverse(), 8); out.set(fromBig((1n << 4096n) % k.n, 256).reverse(), 264); v.setUint32(520, 65537, true);
  return utf8.encode(b64(out) + ' baboon-business-page\0');
}

// ---------------------------------------------------------------- the cable
class Headset {
  constructor(usb) { this.usb = usb; this.max = 4096; this.next = 1; this.streams = new Map(); this.banner = ''; }

  static async pick() {
    if (!navigator.usb) throw new Trouble('browser');
    try { return new Headset(await navigator.usb.requestDevice({ filters: [{ classCode: 0xff, subclassCode: 0x42, protocolCode: 1 }] })); }
    catch (e) { throw new Trouble(e.name === 'NotFoundError' ? 'nothing-picked' : 'cable', String(e)); }
  }

  async open() {
    const u = this.usb;
    try {
      await u.open(); let found = null;
      for (const c of u.configurations) for (const i of c.interfaces) for (const a of i.alternates) if (a.interfaceClass === 0xff && a.interfaceSubclass === 0x42 && a.interfaceProtocol === 1) found = found || { c, i, a };
      if (!found) throw new Trouble('developer'); if (!u.configuration || u.configuration.configurationValue !== found.c.configurationValue) await u.selectConfiguration(found.c.configurationValue);
      await u.claimInterface(found.i.interfaceNumber); if (found.a.alternateSetting) await u.selectAlternateInterface(found.i.interfaceNumber, found.a.alternateSetting);
      const e = found.a.endpoints; this.in = e.find(x => x.direction === 'in' && x.type === 'bulk'); this.out = e.find(x => x.direction === 'out' && x.type === 'bulk'); this.face = found.i.interfaceNumber; if (!this.in || !this.out) throw new Trouble('developer');
    } catch (e) { if (e instanceof Trouble) throw e; throw new Trouble(/access|denied/i.test(e.message) && !/claim/i.test(e.message) ? 'driver' : 'busy', String(e)); }
  }

  /** One message at a time: an answer may never land between another message's head and its body. */
  send(cmd, a, b, data) { const mine = (this.line || Promise.resolve()).then(() => this.put(cmd, a, b, data)); this.line = mine.catch(() => { }); return mine; }
  async put(cmd, a, b, data = new Uint8Array(0)) {
    const h = new DataView(new ArrayBuffer(24)); let sum = 0; if (!this.newer) for (const x of data) sum = (sum + x) >>> 0;
    [cmd, a, b, data.length, sum, (cmd ^ 0xffffffff) >>> 0].forEach((x, i) => h.setUint32(i * 4, x >>> 0, true)); await this.push(new Uint8Array(h.buffer)); if (data.length) await this.push(data);
  }
  async push(b) { const r = await this.usb.transferOut(this.out.endpointNumber, b); if (r.status !== 'ok') throw new Trouble('unplugged', r.status); if (b.length % this.out.packetSize === 0) await this.usb.transferOut(this.out.endpointNumber, new Uint8Array(0)); }
  async pull(n) { const r = await this.usb.transferIn(this.in.endpointNumber, n); if (r.status === 'stall') await this.usb.clearHalt('in', this.in.endpointNumber); return new Uint8Array(r.data ? r.data.buffer.slice(r.data.byteOffset, r.data.byteOffset + r.data.byteLength) : 0); }
  /** The next message; anything left on the line from an earlier try is skipped. */
  async read() {
    for (;;) {
      const h = await this.pull(this.in.packetSize > 24 ? this.in.packetSize : 24); if (h.length !== 24) continue; const v = new DataView(h.buffer), m = { cmd: v.getUint32(0, true), a: v.getUint32(4, true), b: v.getUint32(8, true) }, n = v.getUint32(12, true);
      if (((m.cmd ^ 0xffffffff) >>> 0) !== v.getUint32(20, true) || n > 16 * MOST) continue; const d = new Uint8Array(n); let at = 0; while (at < n) { const p = await this.pull(n - at); d.set(p.subarray(0, n - at), at); at += p.length; } m.data = d; return m;
    }
  }

  /** Says hello; `ask` is called when the headset is showing its question. */
  async hello(ask) {
    const k = await key(); await this.send(CNXN, VERSION, MOST, utf8.encode('host::features=shell_v2,cmd\0')); let tried = false, asked = false;
    for (;;) {
      const m = await this.read();
      if (m.cmd === CNXN) { this.newer = m.a >= VERSION; this.max = Math.min(m.b, MOST); this.banner = text.decode(m.data); break; }
      if (m.cmd !== AUTH || m.a !== 1) continue; // (left over)
      if (!tried) { tried = true; await this.send(AUTH, 2, 0, sign(k, m.data)); }
      else if (!asked) { asked = true; ask(); await this.send(AUTH, 3, 0, publicKey(k)); }
      else throw new Trouble('refused');
    }
    this.listen();
  }

  /** From here on one loop reads everything and hands it to whoever it's for. */
  async listen() {
    try {
      for (;;) {
        const m = await this.read(), s = this.streams.get(m.b); if (m.cmd === CNXN || m.cmd === AUTH) throw new Trouble('unplugged'); if (!s) { if (m.cmd === WRTE) await this.send(CLSE, 0, m.a); continue; }
        if (m.cmd === OKAY) { s.far = m.a; s.ready(); } else if (m.cmd === WRTE) { s.heard.push(m.data); await this.send(OKAY, m.b, m.a); } else if (m.cmd === CLSE) { this.streams.delete(m.b); if (!s.closed && s.far) await this.send(CLSE, m.b, m.a).catch(() => { }); s.closed = true; s.ready(); s.done(); }
      }
    } catch (e) { this.dead = e instanceof Trouble ? e : new Trouble('unplugged', String(e)); for (const s of this.streams.values()) { s.closed = true; s.ready(); s.done(); } this.streams.clear(); }
  }

  /** Runs something on the headset; `feed` (optional) writes to it. What it answered comes back. */
  async run(service, feed) {
    if (this.dead) throw this.dead; const id = this.next++, s = { far: 0, heard: [], closed: false }; let over; const end = new Promise(r => { over = r; }); s.done = over; let wake = null, given = false; s.ready = () => { given = true; if (wake) { wake(); wake = null; } };
    const turn = async () => { if (!given && !s.closed) await new Promise(r => { wake = r; }); given = false; if (this.dead) throw this.dead; };
    this.streams.set(id, s); await this.send(OPEN, id, 0, utf8.encode(service + '\0')); await turn(); if (s.closed && !s.far) throw new Trouble('refused-service', service);
    if (feed) await feed(async data => { for (let at = 0; at < data.length; at += this.max) { if (s.closed) return false; await this.send(WRTE, id, s.far, data.subarray(at, Math.min(data.length, at + this.max))); await turn(); } return !s.closed; });
    await end; if (this.dead) throw this.dead; let n = 0; for (const h of s.heard) n += h.length; const all = new Uint8Array(n); n = 0; for (const h of s.heard) { all.set(h, n); n += h.length; } return text.decode(all).trim();
  }

  async close() { try { await this.usb.releaseInterface(this.face); } catch { } try { await this.usb.close(); } catch { } }
}

// ---------------------------------------------------------------- the game's file
/** From this site, in pieces, each one checked (apk/pieces.json says what they must be). The next one loads while this one goes over the cable. */
async function* pieces(list) {
  const get = async p => {
    for (let go = 0; ; go++) {
      try { const r = await fetch('apk/' + p.file, { cache: 'no-store' }); if (!r.ok) throw new Error('HTTP ' + r.status); const d = new Uint8Array(await r.arrayBuffer()), h = [...new Uint8Array(await crypto.subtle.digest('SHA-256', d))].map(x => x.toString(16).padStart(2, '0')).join(''); if (h !== p.sha256 || d.length !== p.bytes) throw new Error('not the right piece'); return d; }
      catch (e) { if (go >= 3) throw new Trouble('download', String(e)); await new Promise(r => setTimeout(r, 1500 * (go + 1))); }
    }
  };
  const line = []; let at = 0; const more = () => { while (line.length < 2 && at < list.length) { const g = get(list[at++]); g.catch(() => { }); line.push(g); } }; more(); while (line.length) { const d = await line.shift(); more(); yield d; }
}
/** From a file the player has already downloaded. */
async function* slices(file) { for (let at = 0; at < file.size; at += 8 * MOST) yield new Uint8Array(await file.slice(at, at + 8 * MOST).arrayBuffer()); }

/** `tell(state, 0..1)`: plug, allow, check, send, finish. */
async function install({ list, file, bytes, tell }) {
  let headset = null;
  try {
    tell('plug', 0); headset = await Headset.pick(); await headset.open(); tell('check', 0); await headset.hello(() => tell('allow', 0)); tell('check', 0);
    const about = await headset.run('shell:getprop ro.product.manufacturer; getprop ro.product.model'); if (!/oculus|meta|quest/i.test(about)) throw new Trouble('not-a-quest', about);
    let sent = 0; const source = file ? slices(file) : pieces(list); tell('send', 0);
    const said = await headset.run(`exec:cmd package install -r -S ${bytes}`, async write => { for await (const d of source) { let ok = true; for (let at = 0; at < d.length && ok; at += headset.max) { ok = await write(d.subarray(at, Math.min(d.length, at + headset.max))); sent += Math.min(headset.max, d.length - at); tell(sent >= bytes ? 'finish' : 'send', Math.min(1, sent / bytes)); } if (!ok) break; } });
    if (!/Success/.test(said)) throw new Trouble(/UPDATE_INCOMPATIBLE|SIGNATURE/i.test(said) ? 'other-copy' : /DOWNGRADE/i.test(said) ? 'older' : /STORAGE|space/i.test(said) ? 'full' : /USER_RESTRICTED|ABORTED/i.test(said) ? 'not-allowed' : 'install', said);
    return about.split('\n').pop().trim();
  } catch (e) { throw e instanceof Trouble ? e : new Trouble(headset && headset.dead ? 'unplugged' : 'other', String(e)); }
  finally { if (headset) await headset.close(); }
}

window.BaboonInstall = { install, Trouble, PACKAGE, works: () => !!navigator.usb && window.isSecureContext, _: { sign, publicKey, power, toBig, fromBig, key, CNXN, AUTH, OPEN, OKAY, CLSE, WRTE } };
})();
