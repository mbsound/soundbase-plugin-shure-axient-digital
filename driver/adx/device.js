// One ADX transmitter, reached through its AD610 access point: a held-open session with the
// access-point behaviours, typed reads and writes with read-back, and the changes the
// transmitter pushes. A write is a committed SET, as to a receiver of the same family: the
// unit answers it, and what it then holds is read back regardless.

import { EventEmitter } from 'node:events';
import { DMP, dmpBatch, dmpPdu } from '../acn/pdu.js';
import { AcnSession } from '../acn/session.js';
import { localInterfaceFor } from '../netutil.js';
import { ADX_BY_ADDR, ADX_BY_ID, ADX_NEWER_IDS, decodeValue, encodeValue, propsFor } from './properties.js';

const REQUEST_TIMEOUT_MS = 3000;
const BATCH = 8;
const noop = () => {};

export class ReadRefused extends Error {
  constructor(addr, reason) {
    super(`the transmitter has no value at 0x${addr.toString(16)} (reason ${reason})`);
    this.addr = addr;
    this.reason = reason;
  }
}

export class WriteRefused extends Error {
  constructor(addr, reason) {
    super(`the transmitter refused the write to 0x${addr.toString(16)} (reason ${reason})`);
    this.addr = addr;
    this.reason = reason;
  }
}

export class AdxDevice extends EventEmitter {
  /**
   * @param {{
   *   host: string, port: number, cid: string, model?: string|null, localIp?: string|null, advert?: boolean,
   *   timings?: object, requestTimeoutMs?: number, preferredInterface?: object|null,
   *   log?: (level: string, message: string) => void,
   * }} options  `host` is the access point's address, `port` the transmitter's own port on it
   */
  constructor({ host, port, cid, model = null, localIp = null, advert = true, timings, requestTimeoutMs = REQUEST_TIMEOUT_MS, preferredInterface = null, log = noop }) {
    super();
    this.host = host;
    this.port = port;
    this.cid = String(cid).replace(/[^0-9a-f]/gi, '').toLowerCase();
    if (this.cid.length !== 32) throw new Error('an ADX needs its 32-digit component id, from its access point\'s advert');
    this.model = model;
    this.localIp = localIp;
    this.advert = advert;
    this.timings = timings;
    this.requestTimeoutMs = requestTimeoutMs;
    this.preferredInterface = preferredInterface;
    this.log = log;
    this.session = null;
    this.pending = new Map();
    this.values = new Map();
    this.timeouts = 0;
    this.closed = false;
    this.lost = false;
    // the newer settings this transmitter's firmware lacks: never read, shown or written
    this.lacking = new Set();
  }

  get connected() {
    return Boolean(this.session?.ready) && !this.closed && !this.lost;
  }

  /** Opens the session and reads the transmitter's identity: `{ model, name, serial, band }`. */
  async connect() {
    const localIp = this.localIp ?? localInterfaceFor(this.host, this.preferredInterface)?.address;
    if (!localIp) throw new Error('this computer has no network interface that can reach the access point');
    const session = new AcnSession({
      host: this.host,
      port: this.port,
      deviceCid: Buffer.from(this.cid, 'hex'),
      localIp,
      advert: this.advert,
      proxied: true,
      timings: this.timings,
      log: this.log,
    });
    session.on('dmp', (pdu) => this.#onDmp(pdu));
    session.on('error', (err) => this.#lost(err));
    session.on('leaving', () => this.#lost(new Error('the transmitter ended the session')));
    session.on('close', () => {
      if (this.session === session && !this.closed) this.#lost(new Error('the session closed'));
    });
    this.session = session;
    try {
      await session.connect();
    } catch (err) {
      session.removeAllListeners();
      await session.close();
      this.session = null;
      throw err;
    }
    // one read of each newer setting: only a value in reply means the transmitter holds it
    this.lacking = new Set();
    const newer = await this.readIds(ADX_NEWER_IDS);
    this.lacking = new Set(ADX_NEWER_IDS.filter((id) => newer.values[id] == null));
    const got = await this.readIds(['model', 'deviceId', 'serial', 'band']);
    // the model the unit reports settles which properties it has, when the advert did not say
    const reported = /^(ADX1M|ADX1|ADX2FD|ADX2|ADX3)/i.exec(got.values.model ?? '')?.[1]?.toUpperCase();
    if (reported && !this.model) this.model = reported;
    return { model: got.values.model ?? this.model ?? 'ADX', name: got.values.deviceId ?? null, serial: got.values.serial ?? null, band: got.values.band ?? null };
  }

  #lost(err) {
    if (this.closed || this.lost) return;
    this.lost = true;
    for (const queue of this.pending.values()) for (const r of queue) {
      clearTimeout(r.timer);
      r.reject(err);
    }
    this.pending.clear();
    this.emit('lost', err);
  }

  #onDmp({ vector, addr, value }) {
    this.timeouts = 0;
    if (addr === null || addr === undefined) {
      this.#setProcessed();
      return;
    }
    if (vector === DMP.GET_REPLY || vector === DMP.EVENT) {
      this.values.set(addr, value);
      const def = ADX_BY_ADDR.get(addr >>> 0);
      if (def) {
        const decoded = decodeValue(def, value);
        if (decoded !== null) this.emit('prop', { id: def.id, value: decoded });
      }
      this.#settle(addr, 'ok', value, vector);
    } else if (vector === DMP.GET_FAIL || vector === DMP.SET_FAIL) {
      this.#settle(addr, 'fail', value[0], vector);
    }
  }

  #setProcessed() {
    for (const [addr, queue] of this.pending) {
      const index = queue.findIndex((p) => p.kind === 'set');
      if (index < 0) continue;
      const [request] = queue.splice(index, 1);
      clearTimeout(request.timer);
      if (!queue.length) this.pending.delete(addr);
      request.resolve(Buffer.alloc(0));
      return;
    }
  }

  #settle(addr, outcome, payload, vector) {
    const queue = this.pending.get(addr);
    if (!queue?.length) return;
    const index = queue.findIndex((p) => (outcome === 'ok' ? true : vector === DMP.SET_FAIL ? p.kind === 'set' : p.kind === 'get'));
    if (index < 0) return;
    const [request] = queue.splice(index, 1);
    clearTimeout(request.timer);
    if (!queue.length) this.pending.delete(addr);
    if (outcome === 'ok') request.resolve(payload);
    else request.reject(request.kind === 'set' ? new WriteRefused(addr, payload) : new ReadRefused(addr, payload));
  }

  #await(addr, kind) {
    let request;
    const promise = new Promise((resolve, reject) => {
      request = { kind, resolve, reject, timer: null };
      request.timer = setTimeout(() => {
        const queue = this.pending.get(addr) ?? [];
        const i = queue.indexOf(request);
        if (i >= 0) queue.splice(i, 1);
        if (!queue.length) this.pending.delete(addr);
        this.timeouts += 1;
        if (this.timeouts >= 6) this.#lost(new Error('the transmitter has stopped answering'));
        reject(new Error(`no answer from the transmitter for 0x${addr.toString(16)}`));
      }, this.requestTimeoutMs);
      const queue = this.pending.get(addr) ?? [];
      queue.push(request);
      this.pending.set(addr, queue);
    });
    promise.catch(noop);
    return promise;
  }

  #requireSession() {
    if (!this.connected) throw new Error('no live session with the transmitter');
    return this.session;
  }

  async #ask(addr, kind, pdu, { commit = false } = {}) {
    const session = this.#requireSession();
    const answer = this.#await(addr, kind);
    await session.send(pdu, { commit });
    return answer;
  }

  get(addr) {
    return this.#ask(addr, 'get', dmpPdu(DMP.GET, addr));
  }

  /** Reads properties by id, a few in flight at once (the access point relays over radio). */
  async readIds(ids, { concurrency = 3 } = {}) {
    const props = ids.filter((id) => !this.lacking.has(id)).map((id) => ADX_BY_ID.get(id)).filter((p) => p && p.type !== 'action');
    const values = {};
    let unanswered = 0;
    const queue = [...props];
    const worker = async () => {
      while (queue.length && this.connected) {
        const prop = queue.shift();
        try {
          values[prop.id] = decodeValue(prop, await this.get(prop.addr));
        } catch (err) {
          values[prop.id] = null;
          if (!(err instanceof ReadRefused)) unanswered += 1;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, props.length) }, worker));
    return { values, unanswered, asked: props.length };
  }

  /** Everything the model carries. */
  readAll() {
    return this.readIds(propsFor(this.model ?? 'ADX2').map((p) => p.id));
  }

  async subscribe(ids) {
    const session = this.#requireSession();
    const addrs = ids.map((id) => ADX_BY_ID.get(id)).filter((p) => p && (!this.model || !p.models || p.models.includes(this.model))).map((p) => p.addr);
    for (let i = 0; i < addrs.length; i += BATCH) await session.send(dmpBatch(DMP.SUBSCRIBE, addrs.slice(i, i + BATCH)));
  }

  /** SETs one setting and reads it back: `{ ok, value, id, refused? }`. */
  async write(id, value) {
    const prop = ADX_BY_ID.get(id);
    if (!prop?.write || this.lacking.has(id)) throw new RangeError(`${id} is not a setting of the transmitter`);
    const bytes = encodeValue(prop, value, this.model);
    let refused;
    try {
      await this.#ask(prop.addr, 'set', dmpPdu(DMP.SET, prop.addr, bytes), { commit: true });
    } catch (err) {
      if (err instanceof WriteRefused) refused = err.reason;
      else throw err;
    }
    let after = null;
    try {
      after = decodeValue(prop, await this.get(prop.addr));
    } catch {
      // no read-back: the state stays unconfirmed
    }
    const out = { ok: refused === undefined && after !== null && after === decodeValue(prop, bytes), value: after, id };
    if (refused !== undefined) out.refused = refused;
    return out;
  }

  /** An action: a committed SET to a write-only object; the unit answers the commit. */
  async pulse(id) {
    const prop = ADX_BY_ID.get(id);
    if (prop?.type !== 'action') throw new RangeError(`${id} is not an action of the transmitter`);
    // the newer actions came with the preferred id: a firmware without that has none of them
    if (prop.newer && this.lacking.has('preferredId')) throw new RangeError(`${id} is not an action of this transmitter`);
    await this.#ask(prop.addr, 'set', dmpPdu(DMP.SET, prop.addr, prop.payload === 'none' ? Buffer.alloc(0) : Buffer.of(1)), { commit: true });
  }

  async close() {
    this.closed = true;
    const session = this.session;
    this.session = null;
    for (const queue of this.pending.values()) for (const r of queue) {
      clearTimeout(r.timer);
      r.reject(new Error('the session closed'));
    }
    this.pending.clear();
    if (session) await session.close();
  }
}
