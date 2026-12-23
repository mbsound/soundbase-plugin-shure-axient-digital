// The access points the browse hears, each read once in a while for its name and the host id
// its portables may prefer, so the preferred access point id can be chosen by name rather than
// typed. What was heard is remembered in the plugin's data folder, so an access point that is
// off right now is still offered, marked as remembered.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { AdxDevice } from './device.js';
import { PREFERRED_ID_OPEN } from '../ad4q/properties.js';

/** the AD610's own preferred host id */
export const PREFERRED_ID_HOST_ADDR = 0x01021040;
const FILE = 'access-points.json';
const noop = () => {};
const isHostId = (n) => Number.isInteger(n) && n >= 0 && n < PREFERRED_ID_OPEN;

/**
 * The preferred access point id as a choice: Open, then every host id an access point was seen
 * with, named; a value the unit holds that no access point was seen with stays choosable.
 * `current` is one id or a list of them (a receiver's channels).
 */
export function preferredIdChoices(accessPoints = [], current = null) {
  const options = [PREFERRED_ID_OPEN];
  const labels = { [PREFERRED_ID_OPEN]: 'Open' };
  const byId = new Map();
  for (const ap of accessPoints) {
    if (!isHostId(ap.hostId)) continue;
    if (!byId.has(ap.hostId)) byId.set(ap.hostId, []);
    byId.get(ap.hostId).push(ap);
  }
  for (const id of [...byId.keys()].sort((a, b) => a - b)) {
    options.push(id);
    labels[id] = `${id} · ${byId.get(id).map((ap) => `${ap.name}${ap.heard ? '' : ' (remembered)'}`).join(' / ')}`;
  }
  for (const cur of [].concat(current ?? [])) {
    if (isHostId(cur) && !byId.has(cur) && !options.includes(cur)) {
      options.push(cur);
      labels[cur] = `${cur} (no access point seen with it)`;
    }
  }
  return { type: 'enum', options, labels };
}

export class AccessPointRoster {
  /**
   * @param {object} options
   * @param {() => Array<{cid: string, ip: string, port: number, uacn?: string}>} options.browse the access points heard right now
   * @param {string|null} [options.dataDir] where the roster is remembered; null keeps it in memory
   * @param {object} [options.session] AdxDevice options for the short read: localIp, advert, timings, preferredInterface
   * @param {number} [options.ttlMs=60000] how long a reading stands before the access point is read again
   * @param {number} [options.budgetMs=4000] how long one refresh may take in all
   * @param {(advert: object) => AdxDevice} [options.open] how to open an access point (tests)
   */
  constructor({ browse, dataDir = null, session = {}, ttlMs = 60_000, budgetMs = 4000, open = null, log = noop }) {
    this.browse = browse;
    this.dataDir = dataDir;
    this.session = session;
    this.ttlMs = ttlMs;
    this.budgetMs = budgetMs;
    this.open = open;
    this.log = log;
    this.known = new Map(); // cid -> { cid, name, hostId, ip, lastSeen, readAt, heard }
    this.refreshing = null;
    this.#load();
  }

  #path() {
    return this.dataDir ? `${this.dataDir}/${FILE}` : null;
  }

  #load() {
    const path = this.#path();
    if (!path) return;
    try {
      for (const e of JSON.parse(readFileSync(path, 'utf8'))) {
        if (typeof e?.cid === 'string') this.known.set(e.cid, { ...e, readAt: 0, heard: false });
      }
    } catch {
      // nothing remembered yet
    }
  }

  #save() {
    const path = this.#path();
    if (!path) return;
    try {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify([...this.known.values()].map(({ cid, name, hostId, ip, lastSeen }) => ({ cid, name, hostId, ip, lastSeen })), null, 2));
    } catch (err) {
      this.log('warn', `could not remember the access points in ${path}: ${err.message}`);
    }
  }

  /** Every access point known: heard now, or remembered. */
  list() {
    return [...this.known.values()].sort((a, b) => (a.hostId ?? 999) - (b.hostId ?? 999) || String(a.name).localeCompare(String(b.name)));
  }

  /** The preferred access point id as a choice, from what is known; see `preferredIdChoices`. */
  value(current = null) {
    return preferredIdChoices(this.list(), current);
  }

  /** Hears the browse, and reads each access point whose reading is stale, within the budget. One refresh at a time. */
  async refresh({ budgetMs = this.budgetMs } = {}) {
    if (this.refreshing) return this.refreshing;
    this.refreshing = this.#refresh(budgetMs).finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  async #refresh(budgetMs) {
    const now = Date.now();
    const heard = new Set();
    const stale = [];
    for (const advert of this.browse() ?? []) {
      if (!advert?.cid) continue;
      heard.add(advert.cid);
      const known = this.known.get(advert.cid);
      const entry = { cid: advert.cid, name: known?.name ?? advert.uacn ?? 'AD610', hostId: known?.hostId ?? null, ip: advert.ip, lastSeen: now, readAt: known?.readAt ?? 0, heard: true };
      this.known.set(advert.cid, entry);
      if (now - entry.readAt >= this.ttlMs) stale.push(advert);
    }
    for (const entry of this.known.values()) if (!heard.has(entry.cid)) entry.heard = false;
    const deadline = now + budgetMs;
    for (const advert of stale) {
      if (Date.now() >= deadline) break;
      await this.#read(advert, deadline - Date.now());
    }
    this.#save();
    return this.list();
  }

  async #read(advert, timeLeft) {
    const dev = this.open ? this.open(advert) : new AdxDevice({ host: advert.ip, port: advert.port, cid: advert.cid, model: 'AD610', ...this.session, log: this.log });
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('out of time')), Math.max(200, timeLeft));
      timer.unref?.();
    });
    try {
      const identity = await Promise.race([dev.connect(), timeout]);
      const raw = await Promise.race([dev.get(PREFERRED_ID_HOST_ADDR), timeout]).catch(() => null);
      const entry = this.known.get(advert.cid);
      // the announcement's name first: it is the whole name, where the Device ID read back is cut to eight characters
      entry.name = advert.uacn || identity?.name || entry.name;
      entry.hostId = Buffer.isBuffer(raw) && raw.length === 1 ? raw[0] : null;
      entry.readAt = Date.now();
    } catch (err) {
      this.log('info', `access point ${advert.uacn || advert.cid} at ${advert.ip}: not read (${err.message})`);
    } finally {
      clearTimeout(timer);
      await dev.close().catch(noop);
    }
  }
}
