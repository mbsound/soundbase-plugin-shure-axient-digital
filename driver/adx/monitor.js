// An ADX transmitter on the SoundBase contract: one card for the transmitter, with its battery,
// frequency, gain, mute, RF power and ShowLink level, and every setting of the model in the
// settings dialog. The transmitter is reached through its AD610 access point; what it pushes
// arrives at once, and what moves is re-read every couple of seconds.

import { HttpError } from '@soundbase/plugin-shell';
import { AdxDevice } from './device.js';
import {
  ADX_BY_ID,
  ADX_FREQ_RASTER_KHZ,
  ADX_GROUPS,
  ADX_LIVE_IDS,
  ADX_MODELS,
  hasProp,
  propsFor,
  valueDescriptor,
  valueError,
} from './properties.js';
import { accessModeValue, preferredIdValue } from '../ad4q/properties.js';

/** Per card (channel 1): what the transmitter shows about itself. */
export const ADX_KEY = 'x.shure-ad4q.adx';
/** The transmitter as a whole, where its settings are read: every property by id. */
export const ADX_UNIT_KEY = 'x.shure-ad4q.adxUnit';
/** newer firmware: the transmitter leaves its access point and chooses again */
export const LEAVE = Object.freeze({ ready: 'Ready', go: 'Leave and re-evaluate' });
export const APPLY_ID = Object.freeze({ ready: 'Ready', go: 'Apply ID (the transmitter may disconnect)', cancel: 'Cancel' });
const BATTERY_BARS = 5;
const LIVE_MS = 2000;
const noop = () => {};
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
/** the settings with a control of their own, or a host key of their own */
const SPECIAL = new Set(['flash', 'stopFlash', 'deviceId', 'channelName', 'networkId', 'frequency', 'secondaryFrequency', 'gain']);

/**
 * The properties a host can set on a model, as PropertyControl descriptors, and the read-only
 * ones the dialog shows. A transmitter is one channel, so every property is device-scoped and
 * the dialog is one tab: the host's own name, frequency and mute commands still arrive by
 * property id, whatever the scope.
 */
export function adxProperties(model, { bandLow = null, bandHigh = null, lacking = new Set(), preferredIds = null } = {}) {
  const unit = (id, extra = {}) => {
    const prop = ADX_BY_ID.get(id);
    return {
      id: prop.id,
      scope: 'device',
      access: prop.write ? 'readWrite' : 'readOnly',
      stateBinding: { key: ADX_UNIT_KEY, path: [prop.id] },
      value: valueDescriptor(prop, model),
      label: prop.label,
      ...(prop.group ? { group: prop.group } : {}),
      ...extra,
    };
  };
  const frequency = (id, label) => ({
    id,
    scope: 'device',
    access: 'readWrite',
    stateBinding: { key: ADX_UNIT_KEY, path: [id] },
    // the transmitter's own band; the tunable ranges inside it are checked when a frequency is set
    value: { type: 'number', min: bandLow ?? 470, max: bandHigh ?? 1000, step: ADX_FREQ_RASTER_KHZ / 1000, unit: 'MHz' },
    label,
    group: 'rf',
  });
  // the transmitter leaves ShowLink briefly to apply a preferred access point, so a change is confirmed; 255 reads as Open
  const settings = propsFor(model).filter((p) => p.write && !SPECIAL.has(p.id) && !lacking.has(p.id)).map((p) => unit(p.id, p.newer ? { effects: ['communicationRestart'], ...(p.id === 'preferredId' ? { value: preferredIds ?? preferredIdValue() } : {}), ...(p.id === 'preferredAccessMode' ? { value: accessModeValue() } : {}) } : {}));
  const rows = [
    { id: 'channelName', scope: 'device', access: 'readWrite', stateBinding: { key: ADX_UNIT_KEY, path: ['channelName'] }, value: { type: 'string', maxLength: 8 }, label: 'Name' },
    unit('deviceId', { stateBinding: { key: 'deviceName' } }),
    frequency('frequency', 'Frequency'),
    ...(hasProp(ADX_BY_ID.get('secondaryFrequency'), model) ? [frequency('secondaryFrequency', 'Second frequency')] : []),
    { id: 'gain', scope: 'device', access: 'readWrite', stateBinding: { key: ADX_UNIT_KEY, path: ['gain'] }, value: valueDescriptor(ADX_BY_ID.get('gain')), label: 'Gain', group: 'audio' },
    ...settings,
    // the command came with the preferred id: a firmware without that has no such command
    ...(lacking.has('preferredId') ? [] : [{ id: 'leaveAndReevaluate', scope: 'device', access: 'readWrite', stateBinding: { key: ADX_UNIT_KEY, path: ['leaveAndReevaluate'] }, value: { type: 'enum', options: Object.values(LEAVE) }, label: 'Leave and Re-evaluate', group: 'showlink' }]),
    unit('band', { group: 'rf' }),
    unit('networkId', { access: 'readOnly', label: 'ShowLink Network ID (Current)' }),
    { id: 'newNetworkId', scope: 'device', access: 'readWrite', stateBinding: { key: ADX_UNIT_KEY, path: ['newNetworkId'] }, value: { type: 'string', maxLength: 7 }, label: 'New ShowLink Network ID', group: 'showlink' },
    { id: 'applyNetworkId', scope: 'device', access: 'readWrite', stateBinding: { key: ADX_UNIT_KEY, path: ['applyNetworkId'] }, value: { type: 'enum', options: Object.values(APPLY_ID) }, label: 'Apply Network ID', group: 'showlink' },
    { id: 'identify', scope: 'device', access: 'readWrite', stateBinding: { key: ADX_UNIT_KEY, path: ['identify'] }, value: { type: 'boolean' }, label: 'Identify', role: 'identify' },
  ];
  // the RF section in pairs, as the dialog's two columns draw them: band and frequency, the second
  // frequency and its switch, RF power and RF mute, encryption and the transmission mode
  const rank = (p) => (RF_ORDER.includes(p.id) ? RF_ORDER.indexOf(p.id) : RF_ORDER.length);
  const rf = rows.filter((p) => p.group === 'rf').sort((a, b) => rank(a) - rank(b));
  const out = rows.filter((p) => p.group !== 'rf');
  out.splice(rows.findIndex((p) => p.group === 'rf'), 0, ...rf);
  return out;
}
const RF_ORDER = Object.freeze(['band', 'frequency', 'secondaryFrequency', 'secondaryActive', 'txPowerMode', 'rfMute', 'encryption', 'hdMode']);

/** The battery as the host's `battery` key wants it: a charge when the unit knows one, else its five bars. */
export function adxBattery(s) {
  if (isNum(s.batteryCharge)) return { percent: s.batteryCharge, ...(isNum(s.batteryMinutes) ? { lifetimeInMinutes: s.batteryMinutes } : {}) };
  if (isNum(s.batteryBars)) return { bars: s.batteryBars, barCount: BATTERY_BARS, low: s.batteryBars <= 1 };
  return undefined;
}

export class AdxMonitoringAdapter {
  /**
   * @param {object} device the host's device record
   * @param {object} options
   * @param {string} options.model the transmitter model the product names
   * @param {string|null} options.host the access point's address
   * @param {number|null} options.port the transmitter's port on it
   * @param {string|null} options.cid its component id
   * @param {(cid: string) => Promise<{ip: string, port: number}|null>} [options.lookup] where the browse heard it
   * @param {() => Promise<{host: string, port: number, cid: string}>} [options.simulated] the simulated transmitter's endpoint
   * @param {object} [options.roster] the access points known, for the preferred access point id's choices
   */
  constructor(device, { model, host = null, port = null, cid = null, hostError = null, lookup = null, simulated = null, roster = null, timings, advert = true, localIp = null, preferredInterface = null, refreshMs = 10_000, alerts = {}, log = noop }) {
    this.device = device;
    this.model = model;
    this.host = host;
    this.port = port;
    this.cid = cid;
    this.hostError = hostError;
    this.lookup = lookup;
    this.simulated = simulated;
    this.roster = roster;
    this.timings = timings;
    this.advert = advert;
    this.localIp = localIp;
    this.preferredInterface = preferredInterface;
    this.refreshMs = refreshMs;
    this.alerts = alerts;
    this.log = log;
    this.unit = null;
    this.identity = null;
    this.state = {};
    this.pendingNetworkId = null;
    this.flashing = false;
    this.refreshTimer = null;
    this.liveTimer = null;
    this.reading = null;
    this.lastWarnings = '';
    this.ready = false;
    this.openError = null;
    this.closed = false;
    this.onState = null;
    this.onWarnings = null;
    this.onFatal = null;
  }

  async open() {
    try {
      return await this.openUnit();
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  async openUnit() {
    if (this.hostError) throw this.hostError;
    if (this.simulated) {
      const sim = await this.simulated();
      this.host = sim.host;
      this.port = sim.port;
      this.cid = sim.cid;
    } else {
      if (!this.cid) throw new Error('an ADX transmitter needs its component id: add it from discovery, or fill in the Component ID field');
      const heard = await this.lookup?.(this.cid);
      if (heard) {
        this.host = heard.ip ?? this.host;
        this.port = heard.port ?? this.port;
      }
      if (!this.host || !this.port) throw new Error(`the ${this.model} ${this.cid} is not being advertised by an access point right now; check that it is on and within range of an AD610 on this network`);
    }
    const unit = new AdxDevice({
      host: this.host,
      port: this.port,
      cid: this.cid,
      model: this.model,
      localIp: this.localIp,
      advert: this.advert,
      timings: this.timings,
      preferredInterface: this.preferredInterface,
      log: (level, message) => this.log(level, message),
    });
    unit.on('prop', ({ id, value }) => this.applyChange(id, value));
    unit.on('lost', (err) => this.fatal(new Error(`the session with the ${this.model} at ${this.host} dropped (${err?.message ?? err})`)));
    this.unit = unit;
    this.identity = await unit.connect();
    if (this.openError) throw this.openError;
    if (this.closed) throw new Error('closed while connecting');
    this.onState?.('connection', { connected: true, since: new Date().toISOString() });
    await this.refresh({ initial: true });
    if (this.openError) throw this.openError;
    if (this.closed || !unit.connected) throw new Error('the transmitter disconnected during the first read');
    await unit.subscribe(ADX_LIVE_IDS).catch((err) => this.log('warn', `subscribe: ${err.message}`));
    // the access points known, read now so the preferred access point id is chosen by name
    if (this.roster && !unit.lacking.has('preferredId')) await this.roster.refresh().catch((err) => this.log('info', `access points: ${err.message}`));
    this.ready = true;
    this.refreshTimer = setInterval(() => this.refresh().catch(noop), this.refreshMs);
    this.refreshTimer.unref?.();
    this.liveTimer = setInterval(() => this.refresh({ live: true }).catch(noop), LIVE_MS);
    this.liveTimer.unref?.();
    return {
      channelCount: 1,
      properties: adxProperties(this.model, { bandLow: this.state.bandLow, bandHigh: this.state.bandHigh, lacking: this.unit?.lacking, preferredIds: this.roster?.value(this.state.preferredId) ?? null }),
      propertyGroups: ADX_GROUPS.map((g) => ({ ...g })),
      identity: { model: this.identity.model ?? this.model, serial: this.identity.serial ?? undefined, firmware: null },
    };
  }

  async close() {
    this.closed = true;
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    if (this.liveTimer) clearInterval(this.liveTimer);
    this.refreshTimer = null;
    this.liveTimer = null;
    const unit = this.unit;
    this.unit = null;
    if (unit) await unit.close();
  }

  fatal(err) {
    if (this.closed) return;
    if (!this.ready) {
      this.openError = err;
      return;
    }
    this.log('error', err.message);
    this.onFatal?.(err);
  }

  /** Reads the unit: everything, or only what moves. */
  async refresh({ initial = false, live = false } = {}) {
    if (this.reading) return this.reading;
    if (!this.unit?.connected) return null;
    this.reading = (async () => {
      const read = live ? await this.unit.readIds(ADX_LIVE_IDS) : await this.unit.readAll();
      if (this.closed) return;
      if (read.unanswered === read.asked) {
        this.fatal(new Error(`the ${this.model} at ${this.host} stopped answering`));
        return;
      }
      for (const [k, v] of Object.entries(read.values)) if (v !== null) this.state[k] = v;
      this.emitAll();
      this.#warn(read);
      if (initial) this.log('info', `${this.state.deviceId ?? this.cid}: ${read.asked - read.unanswered}/${read.asked} properties read`);
    })().finally(() => {
      this.reading = null;
    });
    return this.reading;
  }

  applyChange(id, value) {
    if (this.closed) return;
    this.state[id] = value;
    this.emitAll();
  }

  #warn(read) {
    const s = this.state;
    const warnings = [];
    if (read.unanswered > 0 && read.unanswered > read.asked / 4) {
      warnings.push({ id: 'unanswered-reads', severity: 'info', message: `${read.unanswered} of ${read.asked} property reads went unanswered on the last pass. The access point's radio link to this transmitter is dropping requests; values shown may be stale.` });
    }
    if (this.alerts.txBattery !== false && isNum(s.batteryBars) && s.batteryBars <= (this.alerts.txBatteryBars ?? 1)) {
      warnings.push({ id: 'battery', severity: s.batteryBars === 0 ? 'critical' : 'warning', message: `The transmitter's battery is low (${s.batteryBars === 1 ? '1 bar of 5' : `${s.batteryBars} of 5 bars`}${isNum(s.batteryCharge) ? `, ${s.batteryCharge}%` : ''}).` });
    }
    if (s.talkSwitchBattery === 'Low') warnings.push({ id: 'talk-switch-battery', severity: 'warning', message: "The talk switch's battery is low." });
    const key = JSON.stringify(warnings);
    if (key !== this.lastWarnings) {
      this.lastWarnings = key;
      this.onWarnings?.(warnings);
    }
  }

  /** Every key, from the cache; the shell drops the ones that did not change. */
  emitAll() {
    const emit = (key, value) => this.onState?.(key, value);
    const s = this.state;
    const name = s.deviceId ?? this.identity?.name ?? this.model;
    emit('deviceName', name);
    emit('channelName', { channels: { 1: s.channelName || name } });
    if (isNum(s.frequency)) emit('frequency', { channels: { 1: s.frequency } });
    if (isNum(s.gain)) emit('gain', { channels: { 1: s.gain } });
    if (typeof s.mute === 'boolean') emit('mute', { channels: { 1: s.mute } });
    const battery = adxBattery(s);
    if (battery) emit('battery', { channels: { 1: battery } });
    const card = {
      showLink: isNum(s.linkBars) ? `SL ${s.linkBars}` : undefined,
      linkBars: s.linkBars,
      // the mode as the unit names it, worded as a cell: "Normal Power"
      rfPower: s.txPowerMode ? `${s.txPowerMode} Power` : undefined,
      locks: s.locks,
      rfMuted: s.rfMute,
      band: s.band,
      groupChannel: s.groupChannel,
      hdMode: s.hdMode,
      talkSwitch: s.talkSwitch,
      encryption: s.encryption == null ? undefined : s.encryption === 'On',
      linkedOnline: s.linkOnline == null ? undefined : s.linkOnline === 'Online',
      sensitivity: s.sensitivity,
      polarity: s.polarity,
      toneLevel: s.toneLevel,
      highPass: s.highPass,
      phantom: s.phantom,
      secondaryFrequency: s.secondaryFrequency,
      secondaryActive: s.secondaryActive,
      chargingStatus: s.chargingStatus,
      powerStatus: s.powerStatus,
      batteryBars: s.batteryBars,
      batteryType: s.batteryType,
      showLinkChannel: s.showLinkChannel,
    };
    for (const k of Object.keys(card)) if (card[k] === null || card[k] === undefined) delete card[k];
    emit(ADX_KEY, { channels: { 1: card } });
    const unit = { ...s, channelName: s.channelName || name, model: this.identity?.model ?? s.model, newNetworkId: this.pendingNetworkId ?? '', applyNetworkId: APPLY_ID.ready, leaveAndReevaluate: LEAVE.ready, identify: this.flashing };
    for (const k of Object.keys(unit)) if (unit[k] === null || unit[k] === undefined) delete unit[k];
    emit(ADX_UNIT_KEY, unit);
  }

  /** A frequency on the 25 kHz raster, inside the band and one of the tunable ranges the unit reports; else an error naming them. */
  #tunable(mhz) {
    if (!isNum(mhz)) throw new HttpError(400, 'bad_value', 'frequency expects a number in MHz');
    const khz = Math.round(mhz * 1000 / ADX_FREQ_RASTER_KHZ) * ADX_FREQ_RASTER_KHZ;
    const s = this.state;
    if (isNum(s.bandLow) && isNum(s.bandHigh) && (khz < s.bandLow * 1000 || khz > s.bandHigh * 1000)) {
      throw new HttpError(400, 'bad_value', `${mhz} MHz is outside the transmitter's band${s.band ? ` ${s.band}` : ''} (${s.bandLow} to ${s.bandHigh} MHz)`);
    }
    const ranges = [];
    for (let i = 1; i <= 8; i += 1) if (isNum(s[`range${i}Low`]) && isNum(s[`range${i}High`])) ranges.push([s[`range${i}Low`], s[`range${i}High`]]);
    if (ranges.length && !ranges.some(([lo, hi]) => khz >= lo * 1000 && khz <= hi * 1000)) {
      throw new HttpError(400, 'bad_value', `${mhz} MHz is not in a range this transmitter can tune: ${ranges.map(([lo, hi]) => `${lo}–${hi} MHz`).join(', ')}`);
    }
    return khz / 1000;
  }

  async setProperty({ propertyId, value }) {
    const unit = this.unit;
    if (!unit?.connected) throw new HttpError(503, 'device_unavailable', `no live session with the ${this.model} at ${this.host}`);
    const bad = (expected) => new HttpError(400, 'bad_value', `${propertyId} expects ${expected}`);
    let result;
    if (propertyId === 'identify') {
      if (typeof value !== 'boolean') throw bad('true or false');
      await unit.pulse(value ? 'flash' : 'stopFlash');
      this.flashing = value;
      this.emitAll();
      return;
    }
    if (propertyId === 'leaveAndReevaluate') {
      if (value === LEAVE.ready) return;
      if (value !== LEAVE.go) throw bad(Object.values(LEAVE).join(', '));
      if (unit.lacking?.has('preferredId')) throw new HttpError(400, 'unknown_property', `No setting ${propertyId} on this ${this.model}`);
      this.log('warn', `${this.host}: the transmitter is told to leave its access point and choose again; this session may drop`);
      await unit.pulse('leaveAndReevaluate');
      this.emitAll();
      return;
    }
    if (propertyId === 'newNetworkId') {
      const reason = value === '' ? null : valueError(ADX_BY_ID.get('networkId'), value);
      if (reason) throw bad(reason);
      this.pendingNetworkId = value === '' ? null : String(value).replaceAll('.', '').toUpperCase();
      this.emitAll();
      return;
    }
    if (propertyId === 'applyNetworkId') {
      if (value === APPLY_ID.ready) return;
      if (value === APPLY_ID.cancel) {
        this.pendingNetworkId = null;
        this.emitAll();
        return;
      }
      if (value !== APPLY_ID.go) throw bad(Object.values(APPLY_ID).join(', '));
      if (!this.pendingNetworkId) throw new HttpError(400, 'bad_value', 'enter the new ShowLink network ID first');
      result = await unit.write('networkId', this.pendingNetworkId);
      this.pendingNetworkId = null;
      this.log('warn', `${this.host}: ShowLink network ID written; the transmitter may now move to another access point and this session drop`);
    } else {
      const prop = ADX_BY_ID.get(propertyId);
      if (!prop?.write || propertyId === 'networkId' || !hasProp(prop, this.model) || unit.lacking?.has(propertyId)) throw new HttpError(400, 'unknown_property', `No setting ${propertyId} on an ${this.model}`);
      let wanted = value;
      if (prop.type === 'khz') wanted = this.#tunable(Number(value));
      const reason = valueError(prop, wanted, this.model);
      if (reason) throw bad(reason);
      if (propertyId === 'hdMode') this.log('warn', `${this.host}: changing the transmission mode; the receiver channel it is linked to must be in the same mode`);
      result = await unit.write(propertyId, wanted);
    }
    if (result.value !== null) this.state[result.id] = result.value;
    if (result.refused !== undefined) this.log('warn', `${propertyId}: the transmitter refused ${JSON.stringify(value)} (SET_FAIL ${result.refused})`);
    else if (result.value === null) this.log('warn', `${propertyId}: no read-back from the transmitter; state unconfirmed`);
    else if (!result.ok) this.log('warn', `${propertyId}: the transmitter did not take ${JSON.stringify(value)}; it reads ${JSON.stringify(result.value)}`);
    // the transmitter is the truth: report what it holds, whether or not that is what was asked
    this.emitAll();
  }
}

export { ADX_MODELS };
