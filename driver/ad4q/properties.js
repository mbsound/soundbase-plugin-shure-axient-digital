// The receivers' DMP properties: addresses, value encodings, and the settings
// the plugin reads and writes.
//
// A channel property lives at 0x02 <CH> <OBJ>: CH is the zero-based channel.
// A device property lives at 0x01 <...>. Integers are big-endian, signed where
// the codec says so; a string is a two-byte big-endian length that counts
// itself, then ASCII. An enum's bytes are the unit's own; the labels here are
// what the card shows for them.

import { SCAN_LIMITS } from './scan.js';

export const CHANNEL_COUNT = 4;
/** The most channels any of these receivers has: an ANX4 licensed to the full 24 of ULX-D. */
export const MAX_CHANNELS = 24;

/**
 * The receivers this driver speaks to, by the function tag they advertise (`AD4D_RX`, …). The
 * ANX4 advertises its receiver module (`MCR_AD` for Axient Digital, `MCR_ULXD` for ULX-D) rather
 * than the frame, and has as many channels as it is licensed for (0–24; 16 at most for Axient
 * Digital), so its count is read from the unit (`countChannels`) rather than taken from the tag.
 */
export const MODELS = Object.freeze({
  AD4Q: { channels: 4 },
  AD4D: { channels: 2 },
  ANX4: { channels: MAX_CHANNELS, licensed: true },
});

/** `AD4D` for an `AD4D_RX` advert, `ANX4` for an `MCR_AD` one, or null for anything else. */
export function modelOf(fctn) {
  const s = String(fctn ?? '');
  const m = /^(ad4[qd])/i.exec(s);
  if (m) return m[1].toUpperCase();
  if (/^mcr/i.test(s)) return 'ANX4';
  return null;
}

/**
 * String-keyed properties (DMP address header 0x07): the ANX4's licence, antenna selection and
 * transmission mode. Channels are zero-based in the key.
 */
export const KEY = Object.freeze({
  LICENSED_CHANNELS: 'LICENSE:RF_CHANNEL_COUNT', // u16
  MAX_CHANNELS: 'RF:MAX_NUM_CHANNELS', // byte
  TRANSMISSION_MODE: 'RF:CURRENT_TRANSMISSION_MODE', // byte: TRANSMISSION_MODES index
  /** the mode to switch to; the unit restarts into it */
  SET_TRANSMISSION_MODE: 'RF:TRANSMISSION_MODE', // byte: TRANSMISSION_MODES index
  antennaSelection: (channel) => `RF_ANTENNA:ANTENNA_SELECTION_MODE/CH=${channel - 1}`, // byte: ANTENNA_SELECTIONS index
  activeAntennas: (channel) => `RF_ANTENNA:ACTIVE_ANTENNAS/CH=${channel - 1}`, // byte: 0 AB, 1 CD, 2 ABCD
  // each antenna pair is a frequency engine (0 = A/B, 1 = C/D) with a band and a tuning range in kHz
  engineBand: (engine) => `RF:FREQ_BAND_NAME/FREQ_ENG=${engine}`, // string
  engineLowKhz: (engine) => `RF_ANTENNA:TUNING_RANGE_LOWER_LIMIT/FREQ_ENG=${engine}`, // u32, writable
  engineHighKhz: (engine) => `RF_ANTENNA:TUNING_RANGE_UPPER_LIMIT/FREQ_ENG=${engine}`, // u32, follows
});
/** The ANX4's antenna pairs, by frequency engine. */
export const ENGINES = Object.freeze([{ engine: 0, pair: 'AB' }, { engine: 1, pair: 'CD' }]);
/**
 * The ANX4's transmission modes, by the byte `RF:CURRENT_TRANSMISSION_MODE` holds. The unit
 * advertises `MCR_ULXD` in the ULX-D modes and `MCR_AD` in the Axient Digital ones, and restarts
 * on a change; the channel count is the licence in every mode.
 */
export const TRANSMISSION_MODES = Object.freeze(['ULX-D Standard', 'ULX-D High Density', 'Axient Digital Standard', 'Axient Digital High Density']);
export const transmissionModeLabel = (v) => (v && v.length === 1 ? (TRANSMISSION_MODES[v[0]] ?? `Mode ${v[0]}`) : null);
export const transmissionModeRaw = (label) => {
  const i = TRANSMISSION_MODES.findIndex((m) => m.toLowerCase() === String(label).trim().toLowerCase());
  return i < 0 ? null : i;
};

/**
 * The ANX4's antenna selection per channel, by the byte the unit holds: the AB pair, the CD pair,
 * automatic switching between them, or all four as Quadversity. A mode the unit cannot offer on
 * a channel is refused by it.
 */
export const ANTENNA_SELECTIONS = Object.freeze(['AB', 'CD', 'Auto', 'Quad']);
/** Which antennas a channel is receiving on, by the byte `RF_ANTENNA:ACTIVE_ANTENNAS` holds. */
export const ACTIVE_ANTENNAS = Object.freeze(['AB', 'CD', 'ABCD']);

/**
 * Whether the ANX4's channel band object holds a band. In a ULX-D mode it holds the antenna-pair
 * string instead; only that case is filtered, so no band name of an unfamiliar shape is hidden.
 */
export const isBandName = (s) => { const t = String(s ?? '').trim(); return t.length > 0 && !['AB', 'CD', 'ABCD'].includes(t.toUpperCase()); };

/**
 * The earliest ANX4 firmware that is sent string-keyed requests (the licence, the antenna pairs,
 * the transmission mode). Below this floor none are sent and those features are absent.
 */
export const STRING_KEYS_FROM = '1.2.0';
/** `1.2.18.0` >= `1.2.0`? Numeric, dotted; a missing or malformed version compares as 0. */
export function versionAtLeast(version, floor) {
  const parts = (v) => String(v ?? '').trim().split('.').map((x) => (/^\d+$/.test(x) ? Number(x) : 0));
  const a = parts(version); const b = parts(floor);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d > 0;
  }
  return true;
}

/** A model whose channel count is a licence, read from the unit. */
export const isLicensedModel = (model) => MODELS[String(model ?? '').toUpperCase()]?.licensed === true;

export const isReceiverAdvert = (unit) => modelOf(unit?.fctn) !== null;

/** How many channels a model has; an unrecognised one is assumed to be the largest. */
export const channelsFor = (model) => MODELS[String(model ?? '').toUpperCase()]?.channels ?? CHANNEL_COUNT;
const CHANNEL_CLASS = 0x02;

/** Per-channel objects. */
export const CH = Object.freeze({
  NAME: 0x0001,
  // identify: the channel's display flashes. The AD4Q/AD4D take a start and a stop action; the ANX4 a flag
  START_FLASH: 0x0022,
  STOP_FLASH: 0x0023,
  FLASH: 0x0025,
  GAIN_DB: 0x0102,
  MUTE: 0x0104,
  AUDIO_LEVEL: 0x0114,
  TALK_ROUTING: 0x0123,
  OVERLOAD_HOLD: 0x0125,
  /** the overload hold's own light: set once a peak has been caught, cleared by writing false */
  PEAK_HOLD: 0x0126,
  TONE_FREQ_HZ: 0x0127,
  TONE_LEVEL_DB: 0x0128,
  /** the audio output clipping, and the transmitter's own input clipping as the receiver hears it */
  CLIP: 0x0143,
  TX_CLIP: 0x014a,
  FREQ_KHZ: 0x0804,
  /** whether the frequency is on the frequency server's compatible list: 0 not, 1 on it, 2 no server */
  FREQ_COMPAT: 0x0805,
  /** the second frequency a channel in frequency diversity uses */
  SECONDARY_FREQ_KHZ: 0x0808,
  INTERFERENCE: 0x080b,
  INTERFERENCE_AVOIDANCE: 0x080c,
  INTERFERENCE_SENSITIVITY: 0x080d,
  RF_LEVEL_A: 0x0812,
  RF_LEVEL_B: 0x0813,
  /** the third and fourth antennas, metered when the channel receives on all four */
  RF_LEVEL_C: 0x0819,
  RF_LEVEL_D: 0x081a,
  /** the channel quality the unit's own display shows, 0..5; 255 while no transmitter is received */
  QUALITY: 0x081b,
  DIVERSITY: 0x0860,
  /** in frequency diversity selection: whether the audio level is weighed when choosing the signal */
  FD_AUDIO_EVAL: 0x0861,
  UNREGISTERED_TX: 0x08b0,
  // the channel's tunable range and band; an AD4Q/AD4D keeps one band for the unit
  BAND_LOW_KHZ: 0x08f1,
  BAND_HIGH_KHZ: 0x08f2,
  BAND: 0x08f3,
  ENCRYPTION: 0x2000,
  ENCRYPTION_ERROR: 0x2002,
  // newer firmware only: the ShowLink preference set remotely, per channel
  /** newer firmware (AD4Q/AD4D): the audio measurement mode, a flag the unit names and nothing more */
  MEASUREMENT_MODE: 0x01a0,
  /** newer firmware: browsing for transmitters that could be linked; the browse and its stop are empty SETs */
  BROWSE_LINKS: 0x1f06,
  LINK_CANDIDATES: 0x1f07,
  BROWSE_COMPLETE: 0x1f08,
  STOP_BROWSE: 0x1f09,
  BROWSE_STATUS: 0x1f0a,
  REMOTE_PREFERRED_ID: 0x4500, // byte: the access point ID the channel's linked transmitters prefer, 0..254; 255 (the default) is Open, any access point
  REMOTE_ACCESS_MODE: 0x4501, // byte: 0 Priority (the matching access points first), 1 Strict (only them)
  // the channel's Dante output: its name on the network and its mute (AD4Q/AD4D; an ANX4 numbers its outputs differently)
  DANTE_NAME: 0x4001,
  DANTE_MUTE: 0x4004,
  // the transmitter being received: sentinel values (255, 65535, -128) until one is on the channel
  TX_BATT_BARS: 0x1100,
  TX_LOCK: 0x1101,
  TX_GAIN: 0x1102,
  TX_RF_POWER: 0x1103,
  TX_MUTED: 0x1104,
  TX_TYPE: 0x1106,
  TX_BATT_TYPE: 0x1107,
  TX_BATT_MINUTES: 0x110a,
  TX_SERIAL: 0x110e,
  TX_NAME: 0x110f,
  TX_ENCRYPTION: 0x1110,
  TX_BATT_HEALTH: 0x1111,
  TX_BATT_CHARGE: 0x1112,
  TX_MUTE_MODE: 0x111b,
  TX_POWER_MW: 0x1123,
  TX_POWER_SOURCE: 0x1126,
  TX_TALK_SWITCH: 0x1134,
});

/**
 * The sync presets: what the next IR sync sends to the transmitter, one object per setting. The
 * AD4Q and AD4D keep them from 0x1200, the ANX4 from 0x1500, with the same offsets.
 */
export const SYNC_BASE = Object.freeze({ ad4q: 0x1200, anx4: 0x1500 });

/** The registered-transmitter roster: eight slots, each an identity, a model GUID and a name. */
export const ROSTER_SLOTS = 8;
const ROSTER_ID_BASE = 0x08c0;
const ROSTER_GUID_BASE = 0x08d0;
const ROSTER_NAME_BASE = 0x08e0;

/**
 * The transmitters linked to a channel over ShowLink: eight slots, each a component id, an
 * online flag and a name, plus the count. A slot's id is zero when it is empty.
 */
export const LINK_SLOTS = 8;
export const LINK = Object.freeze({ COUNT: 0x0f00, CID_BASE: 0x0f10, STATUS_BASE: 0x0f30, NAME_BASE: 0x1000 });

/** Device-level addresses. */
export const DEV = Object.freeze({
  MODEL: 0x01000000,
  SERIAL: 0x01000002,
  FIRMWARE: 0x01000009, // string, "1.2.18.0"
  NAME: 0x01000012,
  // identify: the unit's display flashes. The AD4Q/AD4D take a start and a stop action; the ANX4 a flag
  FLASH: 0x01000021,
  STOP_FLASH: 0x01000027,
  POWER_LOCK: 0x01000023,
  /** AD4Q/AD4D: a fault the unit reports on itself (non-zero) */
  SYSTEM_FAULT: 0x01000029,
  TEMPERATURE_C: 0x01000024,
  FAN_ALWAYS_ON: 0x01000025,
  SERVICE_FANS: 0x01000026,
  OVER_TEMPERATURE: 0x01000028,
  UPTIME: 0x0100002b,
  BAND: 0x01070003,
  HD_MODE: 0x01070004,
  QUADVERSITY: 0x01070009,
  // AD4Q/AD4D: the RF front end overloaded at an antenna, and a fault on an antenna's DC power
  RF_OVERLOAD_A: 0x01070042,
  RF_OVERLOAD_B: 0x01070043,
  RF_OVERLOAD_C: 0x01070044,
  RF_OVERLOAD_D: 0x01070045,
  ANTENNA_BIAS: 0x01070405,
  ANTENNA_FAULT_A: 0x01070406,
  ANTENNA_FAULT_B: 0x01070407,
  ANTENNA_FAULT_C: 0x01070408,
  ANTENNA_FAULT_D: 0x01070409,
  // ANX4: its four antenna inputs, named, and a DC fault flag for each
  ANTENNA_A: 0x01070241,
  ANTENNA_B: 0x01070242,
  ANTENNA_C: 0x01070243,
  ANTENNA_D: 0x01070244,
  ANX4_ANTENNA_FAULT_A: 0x01070480,
  ANX4_ANTENNA_FAULT_B: 0x01070481,
  ANX4_ANTENNA_FAULT_C: 0x01070482,
  ANX4_ANTENNA_FAULT_D: 0x01070483,
  BRIGHTNESS: 0x010c0001,
  PANEL_LOCK: 0x010c0010,
  // the display: inverted colours (AD4Q/AD4D), a light or dark theme (ANX4), and sleep after a pause
  DISPLAY_INVERT: 0x010c0002,
  SCREEN_THEME: 0x010c000b,
  DISPLAY_SLEEP: 0x010c0004,
  // the headphone output: what it hears, the channel it follows (ANX4) and its limiter threshold
  HEADPHONE_MODE: 0x01060011,
  HEADPHONE_CHANNEL: 0x01060012,
  HEADPHONE_LIMITER_DB: 0x0106001d,
  /** the TV channel width the display's TV number assumes */
  TV_FORMAT: 0x01070005,
  /** ANX4: DC power on the antenna inputs (the AD4Q's lives at ANTENNA_BIAS) */
  ANX4_ANTENNA_BIAS: 0x01070470,
  /** the unit's name on the Dante network */
  DANTE_NAME: 0x01400112,
  /** an external DC supply: -1 unknown, 0 none fitted, 1 fitted but not supplying, 2 available, 3 in use */
  EXT_DC_STATUS: 0x010f0100,
  /** another Dante device has this unit's Dante name */
  DANTE_NAME_CONFLICT: 0x01400120,
  // the unit's fault flags; the first three on every model, the rest on an ANX4
  FAULT_DANTE: 0x01301001,
  FAULT_FPGA: 0x01301002,
  FAULT_CPLD: 0x01301003,
  FAULT_FPGA_AUTH: 0x01301008,
  FAULT_SYSTEM: 0x0130100f,
  FAULT_RF_CALIBRATION: 0x01301013,
  FAULT_DC_MODULE: 0x01301015,
  FAULT_SELF_TEST: 0x0130101b,
  FAULT_SM_OFFLINE: 0x0130101c,
});

export function chanAddr(channel, obj) {
  if (!Number.isInteger(channel) || channel < 1 || channel > MAX_CHANNELS)
    throw new RangeError(`channel must be 1..${MAX_CHANNELS} (got ${channel})`);
  return ((CHANNEL_CLASS << 24) | ((channel - 1) << 16) | obj) >>> 0;
}

/** `{ channel, obj }` for a channel-class address, or null. */
export function splitAddr(addr) {
  if (addr >>> 24 !== CHANNEL_CLASS) return null;
  const channel = ((addr >>> 16) & 0xff) + 1;
  if (channel < 1 || channel > MAX_CHANNELS) return null;
  return { channel, obj: addr & 0xffff };
}

// --- codecs --------------------------------------------------------------------

export function decodeString(value) {
  if (!value || value.length < 2 || value.readUInt16BE(0) !== value.length) return null;
  const body = value.subarray(2);
  for (const byte of body) if (byte < 0x20 || byte > 0x7e) return null;
  return body.toString('ascii');
}

export function encodeString(text) {
  const body = Buffer.from(String(text), 'ascii');
  const out = Buffer.alloc(2 + body.length);
  out.writeUInt16BE(out.length, 0);
  body.copy(out, 2);
  return out;
}

export const decodeUint = (value) =>
  value && value.length >= 1 && value.length <= 6 ? value.readUIntBE(0, value.length) : null;
export const decodeInt = (value) =>
  value && value.length >= 1 && value.length <= 6 ? value.readIntBE(0, value.length) : null;
export const decodeBool = (value) => (value && value.length === 1 ? value[0] === 1 : null);
/** A one-byte enum by label table; the unit's "unknown" (255) and anything unlisted are null. */
const decodeEnum = (labels) => (value) => (value && value.length === 1 ? labels[value[0]] ?? null : null);

export const encodeU8 = (n) => Buffer.from([n & 0xff]);
export const encodeBool = (on) => Buffer.from([on ? 1 : 0]);
export const encodeU16 = (n) => {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n & 0xffff, 0);
  return b;
};
export const encodeU32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0, 0);
  return b;
};

// --- settings ranges -----------------------------------------------------------

export const GAIN_MIN_DB = -18;
export const GAIN_MAX_DB = 42;

/** The tone generator offers two frequencies. */
export const TONE_FREQS_HZ = Object.freeze([400, 1000]);
/** The tone frequency the unit holds for a request: the nearer of the two it offers. */
export const nearestToneFreq = (hz) => TONE_FREQS_HZ.reduce((best, f) => (Math.abs(f - hz) < Math.abs(best - hz) ? f : best));
/** The tone generator's level is a signed dB byte in 6 dB steps from -60 to 0; this value turns it off. */
export const TONE_OFF_DB = -128;
export const TONE_LEVELS_DB = Object.freeze([-60, -54, -48, -42, -36, -30, -24, -18, -12, -6, 0]);

export const FREQ_RASTER_KHZ = 25;
/** The widest tunable range any of these receivers has; a unit's own band limits narrow it. */
export const FREQ_MIN_KHZ = 470_000;
export const FREQ_MAX_KHZ = 1_000_000;

export const CHANNEL_NAME_MAX = 8;
/** The unit's name: 8 characters on an AD4Q or AD4D, 31 on an ANX4. */
export const DEVICE_NAME_MAX = 31;
export const deviceNameMax = (anx4) => (anx4 ? 31 : 8);
/** The characters a name may not hold, besides anything outside printable ASCII. */
export const NAME_DISALLOWED = /[{}|]/g;

export const DIVERSITY_MODES = Object.freeze(['Off', 'Selection', 'Combining']);
const DIVERSITY_BY_RAW = Object.freeze({ 0: 'Off', 2: 'Selection', 4: 'Combining' });
const DIVERSITY_RAW = Object.freeze({ off: 0, selection: 2, combining: 4 });

export const IA_MODES = Object.freeze(['Off', 'Manual', 'Automatic']);
/** How hard the unit looks for interference. */
/** The two ShowLink access modes, by their byte. */
export const ACCESS_MODES = Object.freeze(['Priority', 'Strict']);
/** The two modes with what each means, as the dropdown words them. */
export const ACCESS_MODE_LABELS = Object.freeze({
  Priority: 'Priority — Linked portables prioritize connection to Access Points with matching ID',
  Strict: 'Strict — Linked portables only connect to Access Points with matching ID',
});
export const accessModeValue = () => ({ type: 'enum', options: [...ACCESS_MODES], labels: { ...ACCESS_MODE_LABELS } });

export const BROWSE_STATES = Object.freeze(['Ready', 'Busy']);
export const BROWSE_RESULTS = Object.freeze(['Success', 'Aborted']);
export const PREFERRED_ID_MAX = 255;
/**
 * The preferred access point ID as the dialog offers it: Open (any access point; 255 on the wire)
 * first, then the IDs 0 to 254. A command still carries the number.
 */
export const PREFERRED_ID_OPEN = 255;
export const preferredIdValue = () => ({ type: 'enum', options: [PREFERRED_ID_OPEN, ...Array.from({ length: PREFERRED_ID_OPEN }, (_, i) => i)], labels: { [PREFERRED_ID_OPEN]: 'Open' } });
export const INTERFERENCE_SENSITIVITIES = Object.freeze(['Conservative', 'Aggressive']);
/** What the unit reports about interference on a channel. */
export const INTERFERENCE_STATES = Object.freeze({ 0: 'None', 1: 'Moderate', 2: 'Critical', 3: 'Inactive', 4: 'IEM' });
/** What the unit does about a transmitter that is not registered to the channel, in its own words. */
export const UNREGISTERED_ACTIONS = Object.freeze(['Ignore', 'Warn', 'Treat as interference']);
const UNREGISTERED_ALIASES = Object.freeze({ allow: 'Ignore', warning: 'Warn', block: 'Treat as interference' });
/** The display brightness. */
export const BRIGHTNESS_MODES = Object.freeze(['Auto', 'Low', 'Medium', 'High']);
/** How long the display and panel lights stay on after the last touch, by the byte the unit holds. */
export const DISPLAY_SLEEP_MODES = Object.freeze(['Never', 'After 10 s', 'After 30 s', 'After 60 s']);
/** The ANX4's display theme. */
export const SCREEN_THEMES = Object.freeze(['Light', 'Dark']);
/** What the headphone output hears: the channel's audio output, or its audio before the mute. */
export const HEADPHONE_MODES = Object.freeze(['Audio output', 'Before mute']);
export const HEADPHONE_LIMITER_MIN_DB = -30;
export const HEADPHONE_LIMITER_MAX_DB = 0;
/** The TV channel widths the unit can assume, by the byte it holds; 0 is "not set". */
export const TV_FORMATS = Object.freeze({ 1: 'US TV', 2: 'EU', 4: 'Japan', 5: 'Australia' });
export const TV_FORMAT_OPTIONS = Object.freeze(Object.values(TV_FORMATS));
export const tvFormatLabel = (raw) => (raw == null ? null : TV_FORMATS[raw] ?? null);
export const tvFormatRaw = (label) => {
  const wanted = String(label).trim().toLowerCase();
  const hit = Object.entries(TV_FORMATS).find(([, l]) => l.toLowerCase() === wanted);
  return hit ? Number(hit[0]) : null;
};
/** A Dante name: letters, digits and hyphens, not starting or ending with a hyphen, up to 31. */
export const DANTE_DEVICE_NAME_PATTERN = '^[a-zA-Z0-9][a-zA-Z0-9-]{0,29}[a-zA-Z0-9]$|^[a-zA-Z0-9]$';
export const DANTE_DEVICE_NAME_MAX = 31;
/** A Dante channel label: up to 31 characters, none of = . @ */
export const DANTE_CHANNEL_NAME_PATTERN = '^[^=.@]{1,31}$';
export const DANTE_CHANNEL_NAME_MAX = 31;
export const isDanteDeviceName = (s) => new RegExp(DANTE_DEVICE_NAME_PATTERN).test(String(s ?? ''));
export const isDanteChannelName = (s) => new RegExp(DANTE_CHANNEL_NAME_PATTERN).test(String(s ?? ''));

/**
 * The Axient Digital bands and their edges in kHz. An AD4Q or AD4D is built for one range of
 * them (A, B or C); an ANX4 tunes any of them on either antenna pair.
 */
export const BAND_RANGES_KHZ = Object.freeze({
  G53: [470_125, 509_875], G54: [479_125, 564_875], G55: [470_125, 636_000], G56: [470_150, 636_000],
  G57: [470_125, 607_875], 'G57+': [470_125, 615_875], G62: [510_100, 529_900], G63: [487_125, 635_875],
  H54: [520_125, 636_000], JB: [806_125, 809_750], K53: [606_000, 697_875], K54: [606_000, 662_875],
  K55: [606_125, 693_875], K56: [606_000, 713_850], K57: [606_125, 789_875], K58: [622_125, 697_875],
  L54: [630_125, 786_875], L60: [630_125, 697_875], P55: [694_500, 805_700], R52: [794_125, 805_875],
  X51: [925_125, 937_375], X55: [941_625, 959_725], X56: [960_125, 1_000_000], Z16: [1_240_125, 1_259_875],
});
/** The bands an AD4Q or AD4D of each frequency range offers, in the order the unit lists them. */
export const BANDS_BY_RANGE = Object.freeze({
  A: Object.freeze(['G53', 'G54', 'G55', 'G56', 'G57', 'G57+', 'G62', 'G63', 'H54']),
  B: Object.freeze(['K53', 'K54', 'K55', 'K56', 'K57', 'K58', 'L54', 'L60', 'P55', 'R52', 'JB']),
  C: Object.freeze(['R52', 'JB', 'X51', 'X55', 'X56']),
});
/** The bands an ANX4 offers an antenna pair, and a channel, in an Axient Digital mode. */
export const ANX4_BANDS = Object.freeze(['G53', 'G54', 'G55', 'G56', 'G57', 'G57+', 'G62', 'G63', 'H54', 'JB', 'K53', 'K54', 'K55', 'K56', 'K57', 'K58', 'L54', 'L60', 'P55', 'R52', 'X51', 'X55', 'X56', 'Z16']);
/** A band name as the unit spells it, from any case, or null. */
export const bandNamed = (list, value) => list.find((b) => b.toLowerCase() === String(value ?? '').trim().toLowerCase()) ?? null;
/** The ANX4 tunes from 174 MHz to 2 GHz; a tuning range start is held inside that. */
export const ANX4_TUNE_MIN_KHZ = 174_000;
export const ANX4_TUNE_MAX_KHZ = 2_000_000;

const byIndex = (labels) => (raw) => labels[raw] ?? null;
const indexOf = (labels, aliases = {}) => (label) => {
  const text = String(label).trim().toLowerCase();
  const wanted = (aliases[text] ?? text).toLowerCase();
  const i = labels.findIndex((l) => l.toLowerCase() === wanted);
  return i < 0 ? null : i;
};

export const diversityLabel = (raw) => DIVERSITY_BY_RAW[raw] ?? null;
export const diversityRaw = (label) => DIVERSITY_RAW[String(label).trim().toLowerCase()] ?? null;
export const iaLabel = byIndex(IA_MODES);
export const iaIndex = indexOf(IA_MODES);
export const sensitivityLabel = byIndex(INTERFERENCE_SENSITIVITIES);
export const sensitivityIndex = indexOf(INTERFERENCE_SENSITIVITIES);
export const unregisteredLabel = byIndex(UNREGISTERED_ACTIONS);
export const unregisteredIndex = indexOf(UNREGISTERED_ACTIONS, UNREGISTERED_ALIASES);
export const brightnessLabel = byIndex(BRIGHTNESS_MODES);
export const brightnessIndex = indexOf(BRIGHTNESS_MODES, { med: 'Medium', hi: 'High' });
export const displaySleepLabel = byIndex(DISPLAY_SLEEP_MODES);
export const displaySleepIndex = indexOf(DISPLAY_SLEEP_MODES, { off: 'Never', '10 s': 'After 10 s', '30 s': 'After 30 s', '60 s': 'After 60 s' });
export const screenThemeLabel = byIndex(SCREEN_THEMES);
export const screenThemeIndex = indexOf(SCREEN_THEMES);
export const headphoneModeLabel = byIndex(HEADPHONE_MODES);
export const headphoneModeIndex = indexOf(HEADPHONE_MODES, { output: 'Audio output', 'pre-mute': 'Before mute', 'pre mute': 'Before mute' });
/** "Channel 3" for the byte 2, as the unit numbers the headphone source. */
export const headphoneChannelLabel = (raw) => (raw == null ? null : `Channel ${raw + 1}`);
export const headphoneChannelRaw = (label, channels) => {
  const m = /^(?:channel\s*)?(\d+)$/i.exec(String(label).trim());
  const n = m ? Number(m[1]) : NaN;
  return Number.isInteger(n) && n >= 1 && n <= channels ? n - 1 : null;
};

export const khzToMhz = (khz) => Math.round(khz) / 1000;
export const mhzToKhz = (mhz) => Math.round(mhz * 1000);
export const quantizeKhz = (khz) => Math.round(khz / FREQ_RASTER_KHZ) * FREQ_RASTER_KHZ;
/** Held inside `[lo, hi]` kHz: a unit's own band limits when known, else the widest range. */
export const clampKhz = (khz, lo = FREQ_MIN_KHZ, hi = FREQ_MAX_KHZ) => Math.min(hi, Math.max(lo, khz));

/** Tone level as the dB the unit holds, or null when it is off. */
export const toneLevelDb = (raw) => (raw == null || raw <= TONE_OFF_DB ? null : raw);

// --- talk-switch routing ---------------------------------------------------------

/**
 * The talk switch gives each output two routings, one for each switch state, and one byte holds
 * them all. On an AD4Q or AD4D the byte covers the XLR, TRS, AES3 and Dante outputs and a SET bit
 * means that routing is OFF. On an ANX4 it covers the Dante and alternate Dante outputs and a SET
 * bit means that routing is ON.
 */
export const TALK_OUTPUTS = Object.freeze([
  { id: 'xlrNormal', bit: 0 },
  { id: 'trsNormal', bit: 1 },
  { id: 'aes3Normal', bit: 2 },
  { id: 'danteNormal', bit: 3 },
  { id: 'xlrPressed', bit: 4 },
  { id: 'trsPressed', bit: 5 },
  { id: 'aes3Pressed', bit: 6 },
  { id: 'dantePressed', bit: 7 },
]);
export const ANX4_TALK_OUTPUTS = Object.freeze([
  { id: 'danteNormal', bit: 0 },
  { id: 'danteAltNormal', bit: 1 },
  { id: 'dantePressed', bit: 4 },
  { id: 'danteAltPressed', bit: 5 },
]);
export const talkOutputsFor = (anx4) => (anx4 ? ANX4_TALK_OUTPUTS : TALK_OUTPUTS);
/** Whether a set bit in the routing byte means the output is on (ANX4) or off (AD4Q, AD4D). */
const talkSetMeansOn = (anx4) => anx4 === true;

/** `{ xlrNormal: true, … }`: true when that routing is on. */
export function decodeTalk(value, { anx4 = false } = {}) {
  if (!value || value.length !== 1) return null;
  const out = {};
  const on = talkSetMeansOn(anx4);
  for (const { id, bit } of talkOutputsFor(anx4)) out[id] = (((value[0] >> bit) & 1) === 1) === on;
  return out;
}

/** The routing byte with one output switched on or off, the others as they were. */
export function withTalkOutput(current, outputId, on, { anx4 = false } = {}) {
  const output = talkOutputsFor(anx4).find((o) => o.id === outputId);
  if (!output) throw new RangeError(`${outputId} is not a talk-switch output`);
  const mask = 1 << output.bit;
  const set = on === talkSetMeansOn(anx4);
  return set ? (current | mask) & 0xff : current & ~mask & 0xff;
}

// --- the transmitter being received, and the roster --------------------------------

/** Transmitter models by the type byte the unit reports. */
export const TX_TYPES = Object.freeze({
  12: 'AD1', 13: 'AD2', 14: 'ADX1', 15: 'ADX2', 16: 'ADX2FD', 17: 'ADX1M',
  20: 'AD3', 21: 'Q5X', 22: 'ADX3', 23: 'ADTD', 24: 'ADTQ', 25: 'ADX1S',
});
export const TX_RF_POWERS = Object.freeze({ 0: 'Normal', 1: 'High', 2: 'Low' });
export const TX_LOCKS = Object.freeze({ 0: 'Unlocked', 1: 'Locked', 2: 'Power lock', 4: 'Menu lock' });
export const TX_BATTERY_TYPES = Object.freeze({ 1: 'Alkaline', 2: 'Lithium', 3: 'NiMH', 4: 'Li-ion' });
export const TX_POWER_SOURCES = Object.freeze({ 1: 'Battery', 16: 'USB' });

/** Transmitter type GUIDs, as the roster reports them, and the model each names. */
export const TX_MODEL_BY_GUID = Object.freeze({
  'cd24aa1c-e139-11df-9057-0015c5f3f612': 'ADX2',
  '049c6918-fd5a-11e3-a641-0015c5f3f612': 'AD3',
});

const guidText = (v) => {
  const h = v.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};

/** The transmitter's model from its type byte, or null when none is on the channel. */
export const decodeTxType = (v) => (v && v.length === 1 && v[0] !== 0xff ? (TX_TYPES[v[0]] ?? `Type ${v[0]}`) : null);
/** The transmitter's own name, or null when none is on the channel. */
export const decodeTxName = (v) => decodeString(v) || null;
/** Eight hex digits, or null for the all-ones "none" sentinel. */
export const decodeTxSerial = (v) =>
  v && v.length === 4 && v.readUInt32BE(0) !== 0xffffffff ? v.toString('hex') : null;
/** A percentage, or null for the unit's "unknown" sentinels. */
export const decodePercent = (v) => (v && v.length === 1 && v[0] <= 100 ? v[0] : null);
/** Battery charge percent, or null when unknown. */
export const decodeTxBattery = decodePercent;
/** Minutes of battery left, or null for the sentinels (65535 unknown, 65529 and up are notices). */
export const decodeTxMinutes = (v) => (v && v.length === 2 && v.readUInt16BE(0) < 65529 ? v.readUInt16BE(0) : null);
/** Transmitter RF power in mW, or null when none is reported (0 on an AD4Q, -1 on an ANX4). */
export const decodeTxPowerMw = (v) => (v && v.length === 2 && v.readInt16BE(0) > 0 ? v.readInt16BE(0) : null);
/** The transmitter's gain in dB, or null for the -128 sentinel. */
export const decodeTxGain = (v) => (v && v.length === 1 && v.readInt8(0) !== -128 ? v.readInt8(0) : null);
/** 0..5 battery bars, or null when unknown. */
export const decodeTxBars = (v) => (v && v.length === 1 && v[0] <= 5 ? v[0] : null);
/** A yes/no the unit reports as 0, 1 or 255 unknown. */
const decodeTxFlag = (v) => (v && v.length === 1 && v[0] <= 1 ? v[0] === 1 : null);

const rosterSlotOf = (obj, base) => (obj >= base && obj < base + ROSTER_SLOTS ? obj - base + 1 : null);
const isZero = (v) => v.every((b) => b === 0);

/** One roster identity: `{ slot, serial }`, or null for an empty slot. */
const decodeRosterId = (slot) => (v) => (v.length === 16 && !isZero(v) ? { slot, serial: v.subarray(1, 4).toString('hex') } : null);
/** One roster type GUID: `{ slot, guid, model }`, or null for an empty slot. */
const decodeRosterGuid = (slot) => (v) => {
  if (v.length !== 16 || isZero(v)) return null;
  const guid = guidText(v);
  return { slot, guid, model: TX_MODEL_BY_GUID[guid] ?? null };
};
/** One roster slot's transmitter name: `{ slot, name }`, or null for an empty slot. */
const decodeRosterName = (slot) => (v) => {
  const name = decodeString(v);
  return name ? { slot, name } : null;
};

/** One ShowLink slot's part: `{ slot, cid }`, `{ slot, online }` or `{ slot, name }`; an empty slot's id is null. */
const decodeLinkCid = (slot) => (v) => ({ slot, cid: v.length === 16 && !isZero(v) ? v.toString('hex') : null });
const decodeLinkStatus = (slot) => (v) => ({ slot, online: v.length === 1 ? v[0] === 1 : null });
const decodeLinkName = (slot) => (v) => ({ slot, name: decodeString(v) || null });

/** Addresses of every ShowLink slot on a channel, and the count: read on the refresh. */
export const linkAddrs = (channel) => [
  chanAddr(channel, LINK.COUNT),
  ...Array.from({ length: LINK_SLOTS }, (_, i) => [
    chanAddr(channel, LINK.CID_BASE + i),
    chanAddr(channel, LINK.STATUS_BASE + i),
    chanAddr(channel, LINK.NAME_BASE + i),
  ]).flat(),
];
/** The ShowLink addresses that are subscribed to: the count and each slot's online flag. */
export const linkEventAddrs = (channel) => [
  chanAddr(channel, LINK.COUNT),
  ...Array.from({ length: LINK_SLOTS }, (_, i) => chanAddr(channel, LINK.STATUS_BASE + i)),
];

/** Addresses of every roster slot on a channel: identity, type and name. */
export const rosterAddrs = (channel) =>
  Array.from({ length: ROSTER_SLOTS }, (_, i) => [
    chanAddr(channel, ROSTER_ID_BASE + i),
    chanAddr(channel, ROSTER_GUID_BASE + i),
    chanAddr(channel, ROSTER_NAME_BASE + i),
  ]).flat();

/** The address that holds roster slot `slot` (1-based) on `channel`. */
export const rosterIdAddr = (channel, slot) => chanAddr(channel, ROSTER_ID_BASE + slot - 1);

// --- the sync presets ------------------------------------------------------------

/**
 * Each preset's offset from its model's `SYNC_BASE`, the values the unit takes with the label the
 * card shows for each, and how "no change" is written: 255 unless `noChange` says otherwise, and
 * never for a preset that has no such value (`noChange: null`). The gain presets and the pads are
 * signed bytes.
 */
export const SYNC_NO_CHANGE = 'No change';
const dbRange = (lo, hi) => Object.fromEntries(Array.from({ length: hi - lo + 1 }, (_, i) => [`${lo + i} dB`, lo + i]));
const hzSteps = (lo, hi, step) => Object.fromEntries(Array.from({ length: (hi - lo) / step + 1 }, (_, i) => [`${lo + i * step} Hz`, lo + i * step]));
export const SYNC_PRESETS = Object.freeze({
  syncLocks: { offset: 0x10, values: { 'Unlock all': 0, 'Lock all': 1, 'Power lock': 2, 'Menu lock': 4 } },
  syncRfPower: { offset: 0x12, values: { Normal: 0, High: 1, Low: 2 } },
  syncBodypackPad: { offset: 0x13, values: { Off: 0, '-12 dB': -12 }, signed: true, noChange: -1 },
  syncBattery: { offset: 0x14, values: { Alkaline: 1, Lithium: 2, NiMH: 3 } },
  syncCustomGroups: { offset: 0x15, values: { 'Do not update': 0, Update: 1 }, noChange: null },
  syncHandheldOffset: { offset: 0x16, values: dbRange(-12, 21), signed: true, noChange: -128 },
  syncBodypackOffset: { offset: 0x17, values: dbRange(-12, 21), signed: true, noChange: -128 },
  syncMuteMode: { offset: 0x19, values: { Off: 0, On: 1 } },
  syncPolarity: { offset: 0x1b, values: { Positive: 0, Negative: 1 } },
  syncPlugOnPhantom: { offset: 0x2a, values: { Off: 0, '+12 V': 12, '+48 V': 48 } },
  syncPlugOnOffset: { offset: 0x2b, values: dbRange(-12, 21), signed: true, noChange: -128 },
  syncPlugOnHpf: { offset: 0x2c, values: { Off: 0, ...hzSteps(40, 240, 20) } },
  syncPlugOnPad: { offset: 0x2d, values: { '-12 dB': -12, Off: 0, '+12 dB': 12 }, signed: true, noChange: -1 },
});
const syncNoChangeRaw = (key) => {
  const p = SYNC_PRESETS[key];
  return p.noChange === null ? null : (p.noChange ?? 0xff) & 0xff;
};
/** The object a preset lives at on a model. */
export const syncObj = (key, anx4) => SYNC_BASE[anx4 ? 'anx4' : 'ad4q'] + SYNC_PRESETS[key].offset;
export const syncOptions = (key) => [...Object.keys(SYNC_PRESETS[key].values), ...(syncNoChangeRaw(key) === null ? [] : [SYNC_NO_CHANGE])];
export function syncLabel(key, v) {
  if (!v || v.length !== 1) return null;
  if (v[0] === syncNoChangeRaw(key)) return SYNC_NO_CHANGE;
  const n = SYNC_PRESETS[key].signed ? v.readInt8(0) : v[0];
  const hit = Object.entries(SYNC_PRESETS[key].values).find(([, raw]) => raw === n);
  return hit ? hit[0] : `#${n}`;
}
export function syncRaw(key, label) {
  if (label === SYNC_NO_CHANGE) return syncNoChangeRaw(key);
  const wanted = String(label).trim().toLowerCase();
  const hit = Object.entries(SYNC_PRESETS[key].values).find(([l]) => l.toLowerCase() === wanted);
  return hit ? hit[1] & 0xff : null;
}

/** The IR preset's RF power, the sync preset the AD4Q's card has always shown on its own row. */
export const RF_POWER_MODES = Object.freeze([...Object.keys(SYNC_PRESETS.syncRfPower.values), SYNC_NO_CHANGE]);
export const rfPowerLabel = (raw) => (raw == null ? null : syncLabel('syncRfPower', Buffer.from([raw])));
export const rfPowerRaw = (label) => syncRaw('syncRfPower', label);

// --- what is read --------------------------------------------------------------

/**
 * Channel settings, read at connect and refreshed on a timer; each also arrives as an EVENT unless
 * `subscribe: false`. `only` names the model a property exists on; `nullable` means absence is a
 * value to publish (a transmitter leaving must clear what was shown). A decoder may take the model
 * as its second argument.
 */
const syncEntries = (model) => Object.keys(SYNC_PRESETS).map((key) => ({
  key, obj: SYNC_BASE[model] + SYNC_PRESETS[key].offset, decode: (v) => syncLabel(key, v), only: model, subscribe: false,
}));
export const CHANNEL_PROPS = Object.freeze([
  { key: 'name', obj: CH.NAME, decode: decodeString },
  // ANX4: the channel's own band and tunable range
  { key: 'band', obj: CH.BAND, decode: (v) => { const s = decodeString(v); return isBandName(s) ? s : null; }, nullable: true, only: 'anx4' },
  { key: 'bandLowKhz', obj: CH.BAND_LOW_KHZ, decode: (v) => (v.length === 4 ? decodeUint(v) : null), only: 'anx4' },
  { key: 'bandHighKhz', obj: CH.BAND_HIGH_KHZ, decode: (v) => (v.length === 4 ? decodeUint(v) : null), only: 'anx4' },
  // the sync presets change only from a controller, so they are read on the refresh and not subscribed
  ...syncEntries('ad4q'),
  ...syncEntries('anx4'),
  { key: 'gainDb', obj: CH.GAIN_DB, decode: (v) => (v.length === 1 ? decodeInt(v) : null) },
  { key: 'muted', obj: CH.MUTE, decode: decodeBool },
  { key: 'clip', obj: CH.CLIP, decode: decodeBool },
  { key: 'txClip', obj: CH.TX_CLIP, decode: decodeBool },
  { key: 'freqCompat', obj: CH.FREQ_COMPAT, decode: (v) => (v.length === 1 && v[0] <= 2 ? v[0] : null) },
  { key: 'overloadHold', obj: CH.OVERLOAD_HOLD, decode: decodeBool },
  { key: 'peakHold', obj: CH.PEAK_HOLD, decode: decodeBool },
  { key: 'talk', obj: CH.TALK_ROUTING, decode: (v, ctx) => decodeTalk(v, ctx) },
  { key: 'toneFreqHz', obj: CH.TONE_FREQ_HZ, decode: (v) => (v.length === 2 ? decodeUint(v) : null) },
  { key: 'toneLevelDb', obj: CH.TONE_LEVEL_DB, decode: (v) => (v.length === 1 ? decodeInt(v) : null) },
  { key: 'frequencyMhz', obj: CH.FREQ_KHZ, decode: (v) => (v.length === 4 ? khzToMhz(decodeUint(v)) : null) },
  { key: 'secondaryFrequencyMhz', obj: CH.SECONDARY_FREQ_KHZ, decode: (v) => (v.length === 4 && decodeUint(v) > 0 ? khzToMhz(decodeUint(v)) : null), nullable: true },
  { key: 'diversity', obj: CH.DIVERSITY, decode: (v) => diversityLabel(decodeUint(v)) },
  { key: 'fdAudioEval', obj: CH.FD_AUDIO_EVAL, decode: decodeBool },
  { key: 'interference', obj: CH.INTERFERENCE, decode: (v) => (v.length === 1 ? INTERFERENCE_STATES[v[0]] ?? null : null) },
  { key: 'interferenceAvoidance', obj: CH.INTERFERENCE_AVOIDANCE, decode: (v) => iaLabel(decodeUint(v)) },
  { key: 'interferenceSensitivity', obj: CH.INTERFERENCE_SENSITIVITY, decode: (v) => sensitivityLabel(decodeUint(v)) },
  { key: 'unregisteredTx', obj: CH.UNREGISTERED_TX, decode: (v) => unregisteredLabel(decodeUint(v)) },
  { key: 'encryption', obj: CH.ENCRYPTION, decode: (v) => (decodeUint(v) ? 'On' : 'Off') },
  { key: 'encryptionError', obj: CH.ENCRYPTION_ERROR, decode: decodeBool },
  // `newer`: only newer firmware holds these; a unit is asked once per connection (see `Ad4qDevice.connect`)
  { key: 'remotePreferredId', obj: CH.REMOTE_PREFERRED_ID, decode: (v) => (v.length === 1 ? v[0] : null), newer: true },
  // newer firmware, each probed once at connect (`feature`): the measurement mode, and the link browse
  { key: 'measurementMode', obj: CH.MEASUREMENT_MODE, decode: decodeBool, only: 'ad4q', feature: 'measurementMode' },
  { key: 'browseStatus', obj: CH.BROWSE_STATUS, decode: (v) => (v.length === 1 ? BROWSE_STATES[v[0]] ?? null : null), feature: 'linkBrowse' },
  // pushed only: how the last browse ended, and the candidates it found (the unit's own list, kept as its bytes)
  { key: 'browseResult', obj: CH.BROWSE_COMPLETE, decode: (v) => (v.length === 1 ? BROWSE_RESULTS[v[0]] ?? null : null), feature: 'linkBrowse', nullable: true },
  { key: 'linkCandidates', obj: CH.LINK_CANDIDATES, decode: (v) => v.toString('hex'), feature: 'linkBrowse', nullable: true },
  { key: 'remoteAccessMode', obj: CH.REMOTE_ACCESS_MODE, decode: (v) => (v.length === 1 ? ACCESS_MODES[v[0]] ?? null : null), newer: true },
  // the channel's Dante output; an ANX4 numbers its outputs differently, so only an AD4Q/AD4D's are modelled
  { key: 'danteName', obj: CH.DANTE_NAME, decode: decodeString, only: 'ad4q', subscribe: false },
  { key: 'danteMuted', obj: CH.DANTE_MUTE, decode: decodeBool, only: 'ad4q' },
  // the transmitter being received; absence is a value here
  { key: 'txModel', obj: CH.TX_TYPE, decode: decodeTxType, nullable: true },
  { key: 'txName', obj: CH.TX_NAME, decode: decodeTxName, nullable: true },
  { key: 'txSerial', obj: CH.TX_SERIAL, decode: decodeTxSerial, nullable: true },
  { key: 'txBattery', obj: CH.TX_BATT_CHARGE, decode: decodeTxBattery, nullable: true },
  { key: 'txBatteryHealth', obj: CH.TX_BATT_HEALTH, decode: decodePercent, nullable: true },
  { key: 'txBatteryBars', obj: CH.TX_BATT_BARS, decode: decodeTxBars, nullable: true },
  { key: 'txBatteryMinutes', obj: CH.TX_BATT_MINUTES, decode: decodeTxMinutes, nullable: true },
  { key: 'txBatteryType', obj: CH.TX_BATT_TYPE, decode: decodeEnum(TX_BATTERY_TYPES), nullable: true },
  { key: 'txRfPower', obj: CH.TX_RF_POWER, decode: decodeEnum(TX_RF_POWERS), nullable: true },
  { key: 'txPowerMw', obj: CH.TX_POWER_MW, decode: decodeTxPowerMw, nullable: true },
  { key: 'txGainDb', obj: CH.TX_GAIN, decode: decodeTxGain, nullable: true },
  { key: 'txMuted', obj: CH.TX_MUTED, decode: decodeTxFlag, nullable: true },
  { key: 'txMuteMode', obj: CH.TX_MUTE_MODE, decode: decodeTxFlag, nullable: true },
  { key: 'txLock', obj: CH.TX_LOCK, decode: decodeEnum(TX_LOCKS), nullable: true },
  { key: 'txTalkSwitch', obj: CH.TX_TALK_SWITCH, decode: decodeTxFlag, nullable: true },
  { key: 'txEncryption', obj: CH.TX_ENCRYPTION, decode: decodeTxFlag, nullable: true },
  { key: 'txPowerSource', obj: CH.TX_POWER_SOURCE, decode: decodeEnum(TX_POWER_SOURCES), nullable: true },
]);

/**
 * The live meters, subscribed to rather than polled: the RF level at each antenna
 * (tenths of a dBm on the wire), the audio level (dB, -115 at silence) and the channel
 * quality (0..5; null while no transmitter is received).
 */
export const METER_PROPS = Object.freeze([
  { key: 'rfADbm', obj: CH.RF_LEVEL_A, decode: (v) => (v.length === 2 ? v.readInt16BE(0) / 10 : null) },
  { key: 'rfBDbm', obj: CH.RF_LEVEL_B, decode: (v) => (v.length === 2 ? v.readInt16BE(0) / 10 : null) },
  { key: 'rfCDbm', obj: CH.RF_LEVEL_C, decode: (v) => (v.length === 2 ? v.readInt16BE(0) / 10 : null) },
  { key: 'rfDDbm', obj: CH.RF_LEVEL_D, decode: (v) => (v.length === 2 ? v.readInt16BE(0) / 10 : null) },
  { key: 'audioDb', obj: CH.AUDIO_LEVEL, decode: (v) => (v.length === 4 ? v.readInt32BE(0) : null) },
  { key: 'quality', obj: CH.QUALITY, decode: (v) => (v.length === 1 && v[0] <= 5 ? v[0] : null) },
]);

const decodeFlagByte = (v) => (v && v.length === 1 ? v[0] !== 0 : null);
export const DEVICE_PROPS = Object.freeze([
  { key: 'model', addr: DEV.MODEL, decode: decodeString },
  { key: 'serial', addr: DEV.SERIAL, decode: decodeString },
  { key: 'name', addr: DEV.NAME, decode: decodeString },
  { key: 'firmware', addr: DEV.FIRMWARE, decode: decodeString },
  { key: 'powerLock', addr: DEV.POWER_LOCK, decode: decodeBool },
  { key: 'temperatureC', addr: DEV.TEMPERATURE_C, decode: (v) => (v.length === 1 ? v.readInt8(0) : null) },
  { key: 'fanAlwaysOn', addr: DEV.FAN_ALWAYS_ON, decode: decodeBool },
  { key: 'serviceFans', addr: DEV.SERVICE_FANS, decode: decodeFlagByte },
  { key: 'overTemperature', addr: DEV.OVER_TEMPERATURE, decode: decodeFlagByte },
  { key: 'brightness', addr: DEV.BRIGHTNESS, decode: (v) => brightnessLabel(decodeUint(v)) },
  { key: 'panelLock', addr: DEV.PANEL_LOCK, decode: decodeBool },
  { key: 'hdMode', addr: DEV.HD_MODE, decode: decodeBool },
  { key: 'displaySleep', addr: DEV.DISPLAY_SLEEP, decode: (v) => displaySleepLabel(decodeUint(v)) },
  { key: 'displayInvert', addr: DEV.DISPLAY_INVERT, decode: (v) => (v.length === 1 ? v[0] === 1 : null), only: 'ad4q' },
  { key: 'screenTheme', addr: DEV.SCREEN_THEME, decode: (v) => screenThemeLabel(decodeUint(v)), only: 'anx4' },
  { key: 'headphoneMode', addr: DEV.HEADPHONE_MODE, decode: (v) => headphoneModeLabel(decodeUint(v)) },
  { key: 'headphoneChannel', addr: DEV.HEADPHONE_CHANNEL, decode: (v) => headphoneChannelLabel(decodeUint(v)), only: 'anx4' },
  { key: 'headphoneLimiterDb', addr: DEV.HEADPHONE_LIMITER_DB, decode: (v) => (v.length === 1 ? v.readInt8(0) : null) },
  // 0 is "not set": published as null so the row is blank rather than wrong
  { key: 'tvFormat', addr: DEV.TV_FORMAT, decode: (v) => tvFormatLabel(decodeUint(v)), nullable: true },
  { key: 'danteName', addr: DEV.DANTE_NAME, decode: decodeString },
  { key: 'antennaBias', addr: DEV.ANX4_ANTENNA_BIAS, decode: decodeBool, only: 'anx4' },
  { key: 'extDc', addr: DEV.EXT_DC_STATUS, decode: (v) => (v.length === 1 ? v.readInt8(0) : null) },
  { key: 'danteNameConflict', addr: DEV.DANTE_NAME_CONFLICT, decode: decodeFlagByte },
  { key: 'faultDante', addr: DEV.FAULT_DANTE, decode: decodeBool },
  { key: 'faultFpga', addr: DEV.FAULT_FPGA, decode: decodeBool },
  { key: 'faultCpld', addr: DEV.FAULT_CPLD, decode: decodeBool },
  { key: 'systemFault', addr: DEV.SYSTEM_FAULT, decode: decodeFlagByte, only: 'ad4q' },
  { key: 'faultFpgaAuth', addr: DEV.FAULT_FPGA_AUTH, decode: decodeBool, only: 'anx4' },
  { key: 'systemFault', addr: DEV.FAULT_SYSTEM, decode: decodeBool, only: 'anx4' },
  { key: 'faultRfCalibration', addr: DEV.FAULT_RF_CALIBRATION, decode: decodeBool, only: 'anx4' },
  { key: 'faultDcModule', addr: DEV.FAULT_DC_MODULE, decode: decodeBool, only: 'anx4' },
  { key: 'faultSelfTest', addr: DEV.FAULT_SELF_TEST, decode: decodeBool, only: 'anx4' },
  { key: 'faultSmOffline', addr: DEV.FAULT_SM_OFFLINE, decode: decodeBool, only: 'anx4' },
  // AD4Q/AD4D: one band for the unit, its RF front end and antenna power
  { key: 'band', addr: DEV.BAND, decode: decodeString, only: 'ad4q' },
  { key: 'quadversity', addr: DEV.QUADVERSITY, decode: decodeBool, only: 'ad4q' },
  { key: 'antennaBias', addr: DEV.ANTENNA_BIAS, decode: decodeBool, only: 'ad4q' },
  { key: 'rfOverloadA', addr: DEV.RF_OVERLOAD_A, decode: decodeBool, only: 'ad4q' },
  { key: 'rfOverloadB', addr: DEV.RF_OVERLOAD_B, decode: decodeBool, only: 'ad4q' },
  { key: 'rfOverloadC', addr: DEV.RF_OVERLOAD_C, decode: decodeBool, only: 'ad4q' },
  { key: 'rfOverloadD', addr: DEV.RF_OVERLOAD_D, decode: decodeBool, only: 'ad4q' },
  { key: 'antennaFaultA', addr: DEV.ANTENNA_FAULT_A, decode: decodeFlagByte, only: 'ad4q' },
  { key: 'antennaFaultB', addr: DEV.ANTENNA_FAULT_B, decode: decodeFlagByte, only: 'ad4q' },
  { key: 'antennaFaultC', addr: DEV.ANTENNA_FAULT_C, decode: decodeFlagByte, only: 'ad4q' },
  { key: 'antennaFaultD', addr: DEV.ANTENNA_FAULT_D, decode: decodeFlagByte, only: 'ad4q' },
  // what the unit will scan, in kHz; the start and stop follow the band and are pushed when it changes
  { key: 'scanStartKhz', addr: SCAN_LIMITS.START, decode: decodeUint, only: 'ad4q' },
  { key: 'scanStopKhz', addr: SCAN_LIMITS.STOP, decode: decodeUint, only: 'ad4q' },
  // ANX4: its four antenna inputs, named, and a DC fault flag for each
  { key: 'antennaA', addr: DEV.ANTENNA_A, decode: decodeString, only: 'anx4' },
  { key: 'antennaB', addr: DEV.ANTENNA_B, decode: decodeString, only: 'anx4' },
  { key: 'antennaC', addr: DEV.ANTENNA_C, decode: decodeString, only: 'anx4' },
  { key: 'antennaD', addr: DEV.ANTENNA_D, decode: decodeString, only: 'anx4' },
  { key: 'antennaFaultA', addr: DEV.ANX4_ANTENNA_FAULT_A, decode: decodeBool, only: 'anx4' },
  { key: 'antennaFaultB', addr: DEV.ANX4_ANTENNA_FAULT_B, decode: decodeBool, only: 'anx4' },
  { key: 'antennaFaultC', addr: DEV.ANX4_ANTENNA_FAULT_C, decode: decodeBool, only: 'anx4' },
  { key: 'antennaFaultD', addr: DEV.ANX4_ANTENNA_FAULT_D, decode: decodeBool, only: 'anx4' },
]);

/** The properties of `list` a model has: those marked for it, and those marked for neither. */
/**
 * The properties a unit has: not those marked for another model, and of the newer ones only those
 * its firmware answered for. `features` is `{ showLinkPreference, measurementMode, linkBrowse }`;
 * a bare boolean is the ShowLink preference alone, as older callers pass it.
 */
export const propsFor = (list, anx4, features = false) => {
  const held = typeof features === 'object' && features !== null ? features : { showLinkPreference: features === true };
  return list.filter((p) => (!p.only || p.only === (anx4 ? 'anx4' : 'ad4q')) && (!p.newer || held.showLinkPreference) && (!p.feature || held[p.feature]));
};

const CHANNEL_PROP_BY_OBJ = new Map(
  [...CHANNEL_PROPS, ...METER_PROPS].map((prop) => [prop.obj, prop])
);
const DEVICE_PROP_BY_ADDR = new Map(DEVICE_PROPS.map((prop) => [prop.addr, prop]));

/**
 * Decodes one property into `{ channel, key, value }` (`channel` is null for a
 * device property), or null for an address the plugin does not model. `ctx`
 * names the model where a value's meaning depends on it.
 */
export function decodeProp(addr, value, ctx = { anx4: false }) {
  const split = splitAddr(addr);
  if (split) {
    const prop = CHANNEL_PROP_BY_OBJ.get(split.obj);
    if (prop) return { channel: split.channel, key: prop.key, value: prop.decode(value, ctx), nullable: !!prop.nullable };
    const idSlot = rosterSlotOf(split.obj, ROSTER_ID_BASE);
    if (idSlot) return { channel: split.channel, key: 'rosterId', value: decodeRosterId(idSlot)(value), nullable: false };
    const guidSlot = rosterSlotOf(split.obj, ROSTER_GUID_BASE);
    if (guidSlot) return { channel: split.channel, key: 'rosterGuid', value: decodeRosterGuid(guidSlot)(value), nullable: false };
    const nameSlot = rosterSlotOf(split.obj, ROSTER_NAME_BASE);
    if (nameSlot) return { channel: split.channel, key: 'rosterName', value: decodeRosterName(nameSlot)(value), nullable: false };
    // the ShowLink slots: each part arrives as `{ slot, … }` under one key, merged by the caller
    if (split.obj === LINK.COUNT) return { channel: split.channel, key: 'linkCount', value: decodeUint(value), nullable: false };
    const cidSlot = rosterSlotOf(split.obj, LINK.CID_BASE);
    if (cidSlot) return { channel: split.channel, key: 'link', value: decodeLinkCid(cidSlot)(value), nullable: false };
    const statusSlot = rosterSlotOf(split.obj, LINK.STATUS_BASE);
    if (statusSlot) return { channel: split.channel, key: 'link', value: decodeLinkStatus(statusSlot)(value), nullable: false };
    const linkNameSlot = rosterSlotOf(split.obj, LINK.NAME_BASE);
    if (linkNameSlot) return { channel: split.channel, key: 'link', value: decodeLinkName(linkNameSlot)(value), nullable: false };
    return null;
  }
  const prop = DEVICE_PROP_BY_ADDR.get(addr);
  return prop ? { channel: null, key: prop.key, value: prop.decode(value, ctx), nullable: false } : null;
}
