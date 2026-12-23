// The ADX transmitters' property map: every address the plugin reads or writes on an ADX1,
// ADX1M, ADX2, ADX2FD or ADX3, with its encoding, range or labels, which models carry it, and
// whether it is a setting. A transmitter has one channel, so its channel properties are
// addressed plainly. It is reached through the AD610 access point it is on.

import { decodeString, encodeString } from '../ad4q/properties.js';

export const ADX_NAME_MAX = 8;
export const ADX_FREQ_RASTER_KHZ = 25;
/** The transmitters served, by the model tag the access point advertises for them. */
/** An access point's own advert: the AD610, with or without a REV4 or NONSEC suffix. */
export const isAccessPointAdvert = (unit) => /^(?:shure\s+)?AD610(?:\s+REV\d+)?(?:\s+NONSEC)?$/i.test(String(unit?.fctn ?? '').trim());
export const ADX_MODELS = Object.freeze({
  ADX1: { label: 'ADX1 Bodypack' },
  ADX1M: { label: 'ADX1M Micro Bodypack' },
  ADX2: { label: 'ADX2 Handheld' },
  ADX2FD: { label: 'ADX2FD Frequency Diversity Handheld' },
  ADX3: { label: 'ADX3 Plug-On' },
});
/** `ADX2FD` for an `ADX2FD G57` advert, `ADX1M` for `Shure ADX1M`, or null for anything else. */
export function adxModelOf(fctn) {
  const m = /^(?:shure\s+)?(ADX1M|ADX1|ADX2FD|ADX2|ADX3)(?=$|[\s_-])/i.exec(String(fctn ?? '').trim());
  return m ? m[1].toUpperCase() : null;
}
export const isAdxAdvert = (unit) => adxModelOf(unit?.fctn) !== null;

const ALL = Object.keys(ADX_MODELS);
const WITH_MUTE = ['ADX1', 'ADX1M', 'ADX2', 'ADX2FD'];
const enumOf = (values, extra = {}) => ({ type: 'enum', values, ...extra });
const bool = Object.freeze({ type: 'bool' });
const num = (type, min, max, step = 1, extra = {}) => ({ type, min, max, step, ...extra });
/** an enum whose codes are signed bytes, keyed here by the byte on the wire */
const signedEnum = (values) => Object.fromEntries(Object.entries(values).map(([code, label]) => [Number(code) & 0xff, label]));
const TONE_LEVELS = signedEnum({ '-128': 'Off', '-60': '−60 dB', '-54': '−54 dB', '-48': '−48 dB', '-42': '−42 dB', '-36': '−36 dB', '-30': '−30 dB', '-24': '−24 dB', '-18': '−18 dB', '-12': '−12 dB', '-6': '−6 dB', 0: '0 dB' });
const HPF = { 0: 'Off', ...Object.fromEntries([40, 60, 80, 100, 120, 140, 160, 180, 200, 220, 240].map((hz) => [hz, `${hz} Hz`])) };

/**
 * Every property.
 *   models   the models that carry it (every model when absent)
 *   write    a setting the plugin offers for editing
 *   group    the dialog section of a setting
 *   unknown  codes that mean "no value"
 */
export const ADX_PROPS = Object.freeze([
  // --- the unit
  { id: 'model', label: 'Model', addr: 0x01000000, type: 'string' },
  { id: 'serial', label: 'Serial', addr: 0x01000002, type: 'string' },
  { id: 'deviceId', label: 'Device ID', addr: 0x01000012, type: 'string', max: ADX_NAME_MAX, write: true, group: 'unit' },
  { id: 'flash', label: 'Identify', addr: 0x01000021, type: 'action' },
  { id: 'stopFlash', label: 'Stop Identify', addr: 0x01000027, type: 'action' },
  // --- ShowLink
  { id: 'showLinkChannel', label: 'ShowLink Channel', addr: 0x01020109, ...num('u8', 0, 26), unknown: [0] },
  { id: 'showLinkPower', label: 'ShowLink Power', addr: 0x0102010d, ...enumOf({ 0: 'Normal', 2: 'High' }), write: true, group: 'showlink' },
  { id: 'linkQuality', label: 'ShowLink Quality', addr: 0x01020110, ...num('u8', 0, 255) },
  { id: 'linkBars', label: 'ShowLink Bars', addr: 0x01020111, ...num('u8', 0, 5) },
  // written through its own two-step control: the transmitter may leave this access point
  { id: 'networkId', label: 'ShowLink Network ID', addr: 0x01021026, type: 'hex16', write: true, group: 'showlink' },
  // newer firmware only: a transmitter is asked once per connection whether it holds them
  // which access points the transmitter uses: any (255, Open) or those with this ID, first (Priority) or only (Strict)
  { id: 'preferredId', label: 'Preferred Access Point ID', addr: 0x01021041, ...num('u8', 0, 255), write: true, group: 'showlink', newer: true },
  { id: 'preferredAccessMode', label: 'Preferred Access Point Mode', addr: 0x01021042, ...enumOf({ 0: 'Priority', 1: 'Strict' }), write: true, group: 'showlink', newer: true },
  // newer firmware: the transmitter leaves its access point and chooses again; an empty SET, nothing to read back
  { id: 'leaveAndReevaluate', label: 'Leave and Re-evaluate', addr: 0x01021050, type: 'action', payload: 'none', newer: true },
  { id: 'gateway', label: 'Access Point', addr: 0x01030301, type: 'cid' },
  { id: 'proxied', label: 'Through an Access Point', addr: 0x01030302, ...bool },
  // --- RF, device-wide
  { id: 'bandLow', label: 'Band Lower Limit', addr: 0x01070001, type: 'khz' },
  { id: 'bandHigh', label: 'Band Upper Limit', addr: 0x01070002, type: 'khz' },
  { id: 'band', label: 'Band', addr: 0x01070003, type: 'string' },
  { id: 'hdMode', label: 'Transmission Mode', addr: 0x01070004, ...enumOf({ 0: 'Standard', 1: 'High density' }), write: true, group: 'rf' },
  { id: 'allowedTxPower', label: 'Allowed RF Power', addr: 0x01070060, type: 'string' },
  // --- display and locks
  { id: 'locks', label: 'Locks', addr: 0x010c0010, ...enumOf({ 0: 'No locks', 1: 'All locks', 2: 'Power lock', 4: 'Menu lock' }), write: true, group: 'unit' },
  { id: 'buttonHelp', label: 'Button Help', addr: 0x010c0084, ...bool, write: true, group: 'unit', models: ['ADX1M'] },
  // --- power
  { id: 'powerStatus', label: 'Power', addr: 0x010f0001, ...enumOf({ 1: 'Battery', 16: 'USB cable' }), models: ['ADX3'] },
  { id: 'batteryType', label: 'Battery Type', addr: 0x010f0002, ...enumOf({ 1: 'Alkaline', 2: 'Lithium', 3: 'NiMH', 4: 'Li-ion', 255: 'Unknown' }, { readOnlyCodes: [255] }), write: true, group: 'power' },
  { id: 'batteryBars', label: 'Battery Bars', addr: 0x010f0003, ...num('u8', 0, 5), unknown: [255] },
  { id: 'batteryMinutes', label: 'Battery Minutes', addr: 0x010f0004, ...num('u16', 0, 6000), unknown: [65533, 65534, 65535] },
  { id: 'batteryVoltage', label: 'Battery Voltage', addr: 0x010f0005, ...num('i16', 0, 6000), unknown: [32767], unit: 'mV' },
  { id: 'batteryCycles', label: 'Battery Cycles', addr: 0x010f0006, ...num('u16', 0, 65535) },
  { id: 'timeToFull', label: 'Time to Full', addr: 0x010f0007, ...num('u16', 0, 6000), unknown: [65529, 65533, 65534, 65535], models: ['ADX3'] },
  { id: 'batteryHealth', label: 'Battery Health', addr: 0x010f0009, ...num('u8', 0, 100), unknown: [255], unit: '%' },
  { id: 'batteryCharge', label: 'Battery Charge', addr: 0x010f000d, ...num('u8', 0, 100), unknown: [255], unit: '%' },
  { id: 'batteryTempK', label: 'Battery Temperature', addr: 0x010f000e, ...num('u16', 0, 65535), unit: 'K' },
  { id: 'chargingStatus', label: 'Charging', addr: 0x010f0017, ...enumOf({ 0: 'Not charging', 1: 'Charged', 2: 'Charging', 255: 'Unknown' }), models: ['ADX3'] },
  // --- the channel: audio
  { id: 'channelName', label: 'Channel Name', addr: 0x02000001, type: 'string', max: ADX_NAME_MAX, write: true, allowEmpty: true },
  { id: 'gain', label: 'Gain', addr: 0x02000102, ...num('i8', -12, 21), unit: 'dB', write: true, group: 'audio' },
  // a pad on the ADX1; a pad or a boost on the ADX3
  { id: 'sensitivity', label: 'Sensitivity', addr: 0x02000103, ...enumOf(signedEnum({ '-12': 'Pad (−12 dB)', 0: 'Off', 12: 'Boost (+12 dB)' })), modelCodes: { ADX1: [244, 0], ADX3: [244, 0, 12] }, write: true, group: 'audio', models: ['ADX1', 'ADX3'] },
  { id: 'mute', label: 'Audio Mute', addr: 0x02000104, ...bool, models: WITH_MUTE },
  { id: 'highPass', label: 'High-Pass Filter', addr: 0x02000107, ...enumOf(HPF), write: true, group: 'audio', models: ['ADX3'] },
  { id: 'talkSwitch', label: 'Talk Switch', addr: 0x02000122, ...bool },
  { id: 'toneFrequency', label: 'Tone Frequency', addr: 0x02000127, type: 'enum16', values: { 400: '400 Hz', 1000: '1 kHz' }, write: true, group: 'audio' },
  { id: 'toneLevel', label: 'Tone Level', addr: 0x02000128, ...enumOf(TONE_LEVELS), write: true, group: 'audio' },
  { id: 'muteButtonMode', label: 'Mute Button Mode', addr: 0x02000130, ...bool, write: true, group: 'audio', models: WITH_MUTE },
  { id: 'talkSwitchBattery', label: 'Talk Switch Battery', addr: 0x02000135, ...enumOf({ 1: 'Normal', 2: 'Low', 255: 'Unknown' }) },
  { id: 'polarity', label: 'Polarity', addr: 0x02000156, ...enumOf({ 0: 'Positive', 1: 'Negative' }), write: true, group: 'audio', models: ['ADX1', 'ADX1M'] },
  { id: 'phantom', label: 'Phantom Power', addr: 0x02000166, ...enumOf({ 0: 'Off', 12: '12 V', 48: '48 V' }), write: true, group: 'audio', models: ['ADX3'] },
  // --- the channel: RF
  { id: 'groupChannel', label: 'Group and Channel', addr: 0x02000802, type: 'string' },
  { id: 'frequency', label: 'Frequency', addr: 0x02000804, type: 'khz', write: true, group: 'rf' },
  { id: 'secondaryGroupChannel', label: 'Second Group and Channel', addr: 0x02000806, type: 'string', models: ['ADX2FD'] },
  { id: 'secondaryFrequency', label: 'Second Frequency', addr: 0x02000808, type: 'khz', write: true, group: 'rf', models: ['ADX2FD'] },
  { id: 'rfMute', label: 'RF Mute', addr: 0x0200080e, ...bool, write: true, group: 'rf' },
  { id: 'secondaryActive', label: 'Second Frequency on', addr: 0x0200080f, ...bool, write: true, group: 'rf', models: ['ADX2FD'] },
  { id: 'txPowerMode', label: 'RF Power', addr: 0x02000811, ...enumOf({ 0: 'Normal', 1: 'High', 2: 'Low' }), write: true, group: 'rf' },
  ...Array.from({ length: 8 }, (_, i) => [
    { id: `range${i + 1}Low`, label: `Tunable range ${i + 1} from`, addr: 0x02000890 + i * 2, type: 'khz' },
    { id: `range${i + 1}High`, label: `Tunable range ${i + 1} to`, addr: 0x02000891 + i * 2, type: 'khz' },
  ]).flat(),
  { id: 'linkCount', label: 'Linked Receivers', addr: 0x02000f00, ...num('u8', 0, 1) },
  { id: 'linkCid', label: 'Linked Receiver', addr: 0x02000f10, type: 'cid' },
  { id: 'linkOnline', label: 'Linked Receiver Online', addr: 0x02000f30, ...enumOf({ 0: 'Offline', 1: 'Online' }) },
  { id: 'encryption', label: 'Encryption', addr: 0x02002000, ...enumOf({ 0: 'Off', 3: 'On' }), write: true, group: 'rf' },
]);

/** The settings only newer firmware holds. */
export const ADX_NEWER_IDS = Object.freeze(ADX_PROPS.filter((p) => p.newer && p.type !== 'action').map((p) => p.id));
export const ADX_BY_ID = new Map(ADX_PROPS.map((p) => [p.id, p]));
export const ADX_BY_ADDR = new Map(ADX_PROPS.map((p) => [p.addr, p]));
/** Whether a model carries a property. */
export const hasProp = (prop, model) => !prop.models || prop.models.includes(model);
/** The properties a model carries, in table order. */
export const propsFor = (model) => ADX_PROPS.filter((p) => hasProp(p, model) && p.type !== 'action');
/** What moves: read every couple of seconds, and subscribed to. */
export const ADX_LIVE_IDS = Object.freeze(['batteryBars', 'batteryCharge', 'batteryMinutes', 'linkBars', 'showLinkChannel', 'mute', 'talkSwitch', 'rfMute', 'frequency', 'gain', 'txPowerMode', 'linkOnline', 'chargingStatus', 'powerStatus']);

/** The settings dialog's sections, in order; every one starts folded. */
export const ADX_GROUPS = Object.freeze([
  { id: 'rf', label: 'RF', collapsed: true },
  { id: 'audio', label: 'Audio', collapsed: true },
  { id: 'showlink', label: 'ShowLink', collapsed: true },
  { id: 'power', label: 'Power', collapsed: true },
  { id: 'unit', label: 'Unit', collapsed: true },
]);

const SIZES = Object.freeze({ u8: 1, i8: 1, u16: 2, i16: 2, u32: 4, i32: 4 });
/** The codes a model offers for an enum, when they differ by model. */
const codesFor = (prop, model) => prop.modelCodes?.[model] ?? null;
const isCode = (prop, code, model = null) => {
  if (!Object.hasOwn(prop.values, code) || prop.readOnlyCodes?.includes(Number(code))) return false;
  const allowed = model ? codesFor(prop, model) : null;
  return !allowed || allowed.includes(Number(code));
};
export const enumOptions = (prop, model = null) => Object.keys(prop.values).filter((c) => isCode(prop, c, model)).map((c) => prop.values[c]);

/** The value the transmitter holds, from its bytes; null when the bytes say nothing usable. */
export function decodeValue(prop, bytes) {
  if (!bytes) return null;
  switch (prop.type) {
    case 'enum':
      return bytes.length === 1 ? (prop.values[bytes[0]] ?? null) : null;
    case 'enum16':
      return bytes.length === 2 ? (prop.values[bytes.readUInt16BE(0)] ?? null) : null;
    case 'bool':
      return bytes.length === 1 ? bytes[0] !== 0 : null;
    case 'string':
      return decodeString(bytes);
    case 'hex16':
      return bytes.length === 2 ? [...bytes.toString('hex').toUpperCase()].join('.') : null;
    case 'cid':
      return bytes.length === 16 && bytes.some((b) => b !== 0) ? bytes.toString('hex') : null;
    case 'khz': {
      if (bytes.length !== 4) return null;
      const khz = bytes.readUInt32BE(0);
      return khz >= 100_000 && khz <= 2_000_000 ? khz / 1000 : null;
    }
    case 'action':
      return null;
    default: {
      const size = SIZES[prop.type];
      if (!size || bytes.length !== size) return null;
      const n = prop.type[0] === 'i' ? bytes.readIntBE(0, size) : bytes.readUIntBE(0, size);
      if (prop.unknown?.includes(n) || n < prop.min || n > prop.max) return null;
      return n;
    }
  }
}

/** The bytes for a value, whether or not the property is a setting (the fake seeds with this). */
export function encodeRaw(prop, value, model = null) {
  switch (prop.type) {
    case 'enum':
    case 'enum16': {
      const byLabel = Object.keys(prop.values).find((c) => prop.values[c] === value && isCode(prop, c, model));
      const code = byLabel ?? (Number.isInteger(value) && Object.hasOwn(prop.values, value) ? value : null);
      if (code === null) throw new RangeError(`one of ${enumOptions(prop, model).join(', ')}`);
      if (prop.type === 'enum16') {
        const b = Buffer.alloc(2);
        b.writeUInt16BE(Number(code), 0);
        return b;
      }
      return Buffer.of(Number(code));
    }
    case 'bool':
      if (typeof value !== 'boolean') throw new RangeError('true or false');
      return Buffer.of(value ? 1 : 0);
    case 'string': {
      if (typeof value !== 'string' || !/^[ -~]*$/.test(value) || value.length > prop.max || (!prop.allowEmpty && !value.trim()))
        throw new RangeError(`${prop.allowEmpty ? 'up to' : '1 to'} ${prop.max} printable ASCII characters`);
      return encodeString(value);
    }
    case 'hex16': {
      const hex = String(value).replaceAll('.', '').toUpperCase();
      if (!/^[0-9A-F]{4}$/.test(hex)) throw new RangeError('four hexadecimal digits, for example F.F.F.F');
      return Buffer.from(hex, 'hex');
    }
    case 'cid': {
      const hex = String(value).replace(/[^0-9a-f]/gi, '');
      if (hex.length !== 32) throw new RangeError('a 32-digit component id');
      return Buffer.from(hex, 'hex');
    }
    case 'khz': {
      const khz = Math.round(Number(value) * 1000);
      if (!Number.isInteger(khz) || khz < 100_000 || khz > 2_000_000) throw new RangeError('a frequency in MHz');
      const b = Buffer.alloc(4);
      b.writeUInt32BE(khz, 0);
      return b;
    }
    case 'action':
      return Buffer.of(1);
    default: {
      const size = SIZES[prop.type];
      const n = Number(value);
      if (!size || !Number.isInteger(n) || n < prop.min || n > prop.max || (n - prop.min) % prop.step !== 0)
        throw new RangeError(`a whole number from ${prop.min} to ${prop.max}${prop.unit ? ` ${prop.unit}` : ''}`);
      const b = Buffer.alloc(size);
      if (prop.type[0] === 'i') b.writeIntBE(n, 0, size);
      else b.writeUIntBE(n, 0, size);
      return b;
    }
  }
}

/** The bytes for a setting's new value on a model, or a RangeError naming what the setting takes. */
export function encodeValue(prop, value, model = null) {
  if (!prop?.write) throw new RangeError(`${prop?.id ?? 'this'} is not a setting of the transmitter`);
  if (model && !hasProp(prop, model)) throw new RangeError(`an ${model} has no ${prop.id}`);
  return encodeRaw(prop, value, model);
}

/** Why `value` is not acceptable for `prop` on a model, or null when it is. */
export function valueError(prop, value, model = null) {
  try {
    encodeValue(prop, value, model);
    return null;
  } catch (err) {
    return err.message;
  }
}

/** The PropertyControl value descriptor of a setting on a model. */
export function valueDescriptor(prop, model = null) {
  switch (prop.type) {
    case 'enum':
    case 'enum16':
      return { type: 'enum', options: enumOptions(prop, model) };
    case 'bool':
      return { type: 'boolean' };
    case 'string':
      return { type: 'string', maxLength: prop.max };
    case 'hex16':
      return { type: 'string', maxLength: 7 };
    case 'khz':
      return { type: 'number', min: 470, max: 1000, step: ADX_FREQ_RASTER_KHZ / 1000, unit: 'MHz' };
    default:
      return { type: 'number', min: prop.min, max: prop.max, step: prop.step, ...(prop.unit ? { unit: prop.unit } : {}) };
  }
}

/** A plausible transmitter of `model`, as a property store for the fake: `{ id: value }` overrides take the ids above. */
export function adxDefaults(model = 'ADX2', overrides = {}) {
  const values = {
    model, serial: `${model}000001`, deviceId: model, showLinkChannel: 25, showLinkPower: 0, linkQuality: 200, linkBars: 5, networkId: 'FFFF', preferredId: 255, preferredAccessMode: 0, gateway: '0'.repeat(32), proxied: true,
    bandLow: 470, bandHigh: 616, band: 'G57', hdMode: 0, allowedTxPower: 'Low, Normal, High', locks: 0, buttonHelp: false,
    powerStatus: 1, batteryType: 4, batteryBars: 4, batteryMinutes: 420, batteryVoltage: 3900, batteryCycles: 8, timeToFull: 0, batteryHealth: 98, batteryCharge: 76, batteryTempK: 300, chargingStatus: 0,
    channelName: 'Vocal', gain: 0, sensitivity: 0, mute: false, highPass: 0, talkSwitch: false, toneFrequency: 1000, toneLevel: 128, muteButtonMode: false, talkSwitchBattery: 1, polarity: 0, phantom: 0,
    groupChannel: '1-12', frequency: 500.125, secondaryGroupChannel: '1-13', secondaryFrequency: 550, rfMute: false, secondaryActive: false, txPowerMode: 0,
    range1Low: 470, range1High: 608, linkCount: 1, linkCid: '0'.repeat(32), linkOnline: 1, encryption: 0,
    ...overrides,
  };
  const store = new Map();
  for (const prop of ADX_PROPS) {
    // an override of `undefined` leaves the property out: older firmware, which refuses the address
    if (values[prop.id] === undefined || !hasProp(prop, model) || prop.type === 'action') continue;
    store.set(prop.addr, encodeRaw(prop, values[prop.id]));
  }
  return store;
}
