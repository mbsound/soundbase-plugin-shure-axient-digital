// The Shure AD4Q as a SoundBase monitored device.
//
//   discoverDevices          a standing SLP browse of the network segment, plus
//                            any addresses the plugin config lists
//   createMonitoringAdapter  open -> connect, read everything, subscribe, report;
//                            then keep the picture current from the unit's own
//                            EVENTs and a slow refresh. setProperty -> write,
//                            read back, report what the unit now holds.
//   createSpectrumAnalyzerAdapter  the unit's own RF scan as a spectrum analyzer:
//                            one scan per antenna from a chosen channel, shown as
//                            a composite with each antenna's curve beside it.
//
// Everything about the wire lives in driver/; this file maps the unit onto the
// contract. Every setting the unit takes over the network is writable; the ones
// that restart it (HD mode, the ANX4's transmission mode) say so, and the restart
// is ridden out.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { HttpError } from '@soundbase/plugin-shell';
import { Ad4qDevice, ScanAborted, WriteRefused } from './driver/ad4q/device.js';
import { alertSettings, buildAlerts } from './driver/ad4q/alerts.js';
import { AdxMonitoringAdapter } from './driver/adx/monitor.js';
import { ADX_MODELS, adxModelOf, isAccessPointAdvert, isAdxAdvert } from './driver/adx/properties.js';
import { AccessPointRoster } from './driver/adx/access-points.js';
import { FakeAd610, fakeAdx } from './driver/fake/fake-ad610.js';
import {
  CHANNEL_NAME_MAX,
  DIVERSITY_MODES,
  FREQ_MAX_KHZ,
  FREQ_MIN_KHZ,
  FREQ_RASTER_KHZ,
  GAIN_MAX_DB,
  GAIN_MIN_DB,
  IA_MODES,
  INTERFERENCE_SENSITIVITIES,
  ACCESS_MODES,
  PREFERRED_ID_MAX,
  preferredIdValue,
  BRIGHTNESS_MODES,
  RF_POWER_MODES,
  DEV,
  channelsFor,
  decodeString,
  encodeString,
  encodeU32,
  chanAddr,
  CH,
  KEY,
  deviceNameMax,
  NAME_DISALLOWED,
  isReceiverAdvert,
  modelOf,
  ROSTER_SLOTS,
  TALK_OUTPUTS,
  ANX4_TALK_OUTPUTS,
  talkOutputsFor,
  TONE_FREQS_HZ,
  nearestToneFreq,
  TONE_LEVELS_DB,
  UNREGISTERED_ACTIONS,
  clampKhz,
  khzToMhz,
  mhzToKhz,
  quantizeKhz,
  toneLevelDb,
  MAX_CHANNELS,
  SYNC_PRESETS,
  syncOptions,
  ANTENNA_SELECTIONS,
  TRANSMISSION_MODES,
  STRING_KEYS_FROM,
  BANDS_BY_RANGE,
  ANX4_BANDS,
  ANX4_TUNE_MIN_KHZ,
  ANX4_TUNE_MAX_KHZ,
  bandNamed,
  ENGINES,
  DISPLAY_SLEEP_MODES,
  SCREEN_THEMES,
  HEADPHONE_MODES,
  HEADPHONE_LIMITER_MIN_DB,
  HEADPHONE_LIMITER_MAX_DB,
  TV_FORMAT_OPTIONS,
  DANTE_DEVICE_NAME_PATTERN,
  DANTE_DEVICE_NAME_MAX,
  DANTE_CHANNEL_NAME_PATTERN,
  DANTE_CHANNEL_NAME_MAX,
  isDanteDeviceName,
  isDanteChannelName,
  headphoneChannelRaw,} from './driver/ad4q/properties.js';
export { BANDS_BY_RANGE, ANX4_BANDS };
import { SCAN_LIMITS, defaultSpan, peakOf, planScan, scanDurationMs } from './driver/ad4q/scan.js';
import { SlpBrowser } from './driver/acn/slp.js';
import { COMMAND_PORT, CommandClient, STATUS_PROPS, TX_PROPS, decodeShowLink, decodeTransmitter } from './driver/cmdstrings/client.js';
import { FakeAd4q } from './driver/fake/fake-ad4q.js';
import { isIpv4, parseAddressList, resolveInterface } from './driver/netutil.js';

const manifest = JSON.parse(readFileSync(new URL('./soundbase-plugin.json', import.meta.url), 'utf8'));

// ---------------------------------------------------------------------------
// settings that are the plugin's, not the unit's: kept per device in the host's
// data directory (SB_PLUGIN_DATA_DIR survives plugin updates); in memory without one
// ---------------------------------------------------------------------------

const SETTINGS_FILE = 'device-settings.json';
let settingsCache = null;

function settingsPath() {
  const dir = process.env.SB_PLUGIN_DATA_DIR;
  return dir ? `${dir}/${SETTINGS_FILE}` : null;
}

function loadAllSettings() {
  if (settingsCache) return settingsCache;
  const path = settingsPath();
  try {
    settingsCache = path ? JSON.parse(readFileSync(path, 'utf8')) : {};
  } catch {
    settingsCache = {};
  }
  return settingsCache;
}

/** The plugin's own settings for one device, `{}` when none are saved. */
export function deviceSettings(deviceId) {
  return { ...(loadAllSettings()[deviceId] ?? {}) };
}

/** Save a change to one device's plugin-side settings; the write is best-effort, the memory copy always holds. */
export function saveDeviceSettings(deviceId, patch) {
  const all = loadAllSettings();
  all[deviceId] = { ...(all[deviceId] ?? {}), ...patch };
  const path = settingsPath();
  if (path) {
    try {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify(all, null, 2));
    } catch (err) {
      log('warn', `could not save device settings to ${path}: ${err.message}`);
    }
  }
  return { ...all[deviceId] };
}

/** For tests: forget what was loaded, so the next read comes from the file. */
export function resetSettingsCache() {
  settingsCache = null;
}

export const PRODUCT = 'plugin:shure-ad4q/ad4q';
export const PRODUCT_AD4D = 'plugin:shure-ad4q/ad4d';
/** The ANX4 is a product per licensed channel count (SoundBase fixes a device's channel count from its product). */
export const PRODUCT_ANX4 = (channels) => `plugin:shure-ad4q/anx4-${channels}`;
/** An ADX transmitter's product, by model: `plugin:shure-ad4q/adx2fd`. */
export const PRODUCT_ADX = (model) => `plugin:shure-ad4q/${String(model).toLowerCase()}`;
const ADX_PRODUCT_RE = /\/(adx1m|adx1|adx2fd|adx2|adx3)$/;
/** The transmitter model a product names, or null. */
export const adxModelOfProduct = (product) => ADX_PRODUCT_RE.exec(String(product ?? ''))?.[1]?.toUpperCase() ?? null;
/** A discovered transmitter's id: its component id, which stays with it when it roams to another access point. */
export const ADX_ID_PREFIX = 'adx:';
const ANX4_PRODUCT_RE = /\/anx4-(\d+)$/;

/** The product a unit is announced as, from the function tag it advertises; an ANX4 needs its channel count too. */
const productFor = (fctn, channels = null) => {
  const model = modelOf(fctn);
  if (model === 'ANX4') return PRODUCT_ANX4(channels ?? MAX_CHANNELS);
  return model === 'AD4D' ? PRODUCT_AD4D : PRODUCT;
};
/** The channel count of a product; anything not recognised is the four-channel AD4Q. */
const channelsOfProduct = (product) => {
  const anx4 = ANX4_PRODUCT_RE.exec(String(product ?? ''));
  if (anx4) return Math.min(MAX_CHANNELS, Math.max(1, Number(anx4[1])));
  return channelsFor(product === PRODUCT_AD4D ? 'AD4D' : 'AD4Q');
};
export const NET_ID_PREFIX = 'net:';
/** The simulated units: an AD4Q, and a four-channel ANX4 staged with a channel in each mode. */
export const SIM_DEVICE_ID = 'sim:ad4q';
export const SIM_ANX4_DEVICE_ID = 'sim:anx4';
export const SIM_ADX_DEVICE_ID = 'sim:adx2';
/** The address the simulated ADX2 is listed at; it is reached, like every simulated unit, on 127.0.0.1. */
const SIM_ADX_HOST = '127.0.0.3';
const SIM_ANX4_CHANNELS = 4;
/** The address the simulated ANX4 is listed at, distinct from the AD4Q's so the host takes both. */
const SIM_ANX4_HOST = '127.0.0.2';
const isSimulatedDevice = (device) => String(device?.id ?? '').startsWith('sim:') || device?.config?.simulated === true;

// One unit is one device to the host: its product declares both channel monitoring and the
// spectrum analyzer, and the shell opens an adapter of each kind on it.

const ns = (name) => `x.shure-ad4q.${name}`;
export const KEYS = Object.freeze({
  toneLevel: ns('toneLevel'),
  toneFreq: ns('toneFreq'),
  // the overload hold's light: a peak was caught since it was last cleared
  peakHold: ns('peakHold'),
  // the second frequency of a channel in frequency diversity
  secondaryFrequency: ns('secondaryFrequency'),
  diversity: ns('frequencyDiversity'),
  // the diversity mode in the unit's short form (Off, FD-S, FD-C), for the card's cell
  diversityCode: ns('fdCode'),
  // the channel quality as the unit's display words it ("Q 5"), for the four-antenna card's cell
  quality: ns('quality'),
  // the ShowLink link quality (1 to 5) as the card's cell words it ("SL 4"); blank while nothing is linked
  showLinkStatus: ns('showLinkStatus'),
  // { channels: { n: { preferredId, accessMode } } }: only from a unit whose firmware holds them
  showLinkPreference: ns('showLinkPreference'),
  // { channels: { n: boolean } }: the audio measurement mode, only from an AD4Q/AD4D whose firmware holds it
  measurementMode: ns('measurementMode'),
  // { channels: { n: { command, status } } }: the link browse, only from a unit whose firmware holds it
  linkBrowse: ns('linkBrowse'),
  overloadHold: ns('overloadHold'),
  interferenceAvoidance: ns('interferenceAvoidance'),
  interferenceSensitivity: ns('interferenceSensitivity'),
  unregisteredTx: ns('unregisteredTx'),
  rfPower: ns('rfPower'),
  encryption: ns('encryption'),
  talk: ns('talk'),
  transmitter: ns('transmitter'),
  lastSync: ns('lastSync'),
  unlink: ns('unlink'),
  unit: ns('unit'),
  toneGen: ns('toneGen'),
  showLink: ns('showLink'),
  status: ns('status'),
  // ANX4: the channel's own band
  band: ns('band'),
  // in frequency diversity selection: whether the audio level is weighed when choosing the signal
  fdAudioEval: ns('fdAudioEval'),
  // AD4Q/AD4D: the channel's Dante output, its name and its mute
  danteName: ns('danteName'),
  danteMute: ns('danteMute'),
  // ANX4: the sync presets, one object per channel with a label per row
  sync: ns('sync'),
  // ANX4: the antenna selection each channel is set to, and the antennas it is receiving on
  antenna: ns('antenna'),
  activeAntennas: ns('activeAntennas'),
  // whether the channel receives on four antennas (Quadversity): the card then shows four RF meters
  quadversity: ns('quadversity'),
});
const SYNC_IDS = Object.keys(SYNC_PRESETS);
/** The link browse's state as its read-only row words it. */
const browseText = (c) => {
  if (c.browseStatus === 'Busy') return 'Browsing…';
  if (c.browseResult == null) return 'Ready';
  const found = typeof c.linkCandidates === 'string' && c.linkCandidates.length ? ` (${c.linkCandidates.length / 2} bytes of candidates received)` : '';
  return `${c.browseResult}${found}`;
};
/** Properties only an ANX4 has, and the AD4Q/AD4D ones an ANX4 lacks (its HD mode is one of four transmission modes, it has no Quadversity, and its antenna power lives elsewhere). */
const ANX4_ONLY = new Set(['antenna', 'transmissionMode', 'antennaBandAB', 'antennaBandCD', 'tuningStartAB', 'tuningStartCD', 'headphoneChannel', 'screenTheme']);
const ANX4_LACKS = new Set(['highDensityMode', 'quadversity', 'displayInvert', 'danteChannelName', 'danteMute']);

/** The transmitters' battery display: five bars. */
const TX_BATTERY_BARS = 5;
const SLOT_OPTIONS = ['None', ...Array.from({ length: ROSTER_SLOTS }, (_, i) => `Slot ${i + 1}`)];
// `xlrNormal` -> `talkNormalXlr`: switch position first, then the output
const talkPropertyId = (outputId) => {
  const [, output, position] = /^([a-zA-Z0-9]+)(Normal|Pressed)$/.exec(outputId);
  return `talk${position}${output[0].toUpperCase()}${output.slice(1)}`;
};
const TALK_BY_PROPERTY = new Map([...TALK_OUTPUTS, ...ANX4_TALK_OUTPUTS].map((o) => [talkPropertyId(o.id), o.id]));

// what the unit pushes, by the driver's key, onto the contract's meter fields
const METER_KEYS = Object.freeze({ rfADbm: 'rf1', rfBDbm: 'rf2', rfCDbm: 'rf3', rfDDbm: 'rf4', audioDb: 'af', quality: 'qual' });
/** the meter fields that belong to antennas C and D: shown only while the channel receives on four */
const QUAD_METER_FIELDS = Object.freeze(['rf3', 'rf4', 'div3', 'div4']);
/** the host's word for frequency diversity combining on a channel, which merges it with the next */
const FD_COMBINING = 'FD-C';
/** the model the host draws its own Axient card for */
const NATIVE_CARD_MODEL = 'AD4Q';

// how long a dropped session after an HD mode change is taken for the unit restarting (it takes about 30 s)
const RESTART_WINDOW_MS = 120_000;
const COMMAND_RETRY_MS = 10_000;
/** the command-port retry backs off this far while the port keeps refusing (an ANX4 before command strings) */
const COMMAND_RETRY_MAX_MS = 60_000;
// A unit that drops the session twice in LOSS_WINDOW_MS without being asked to restart is left
// alone for STAND_DOWN_MS: an ANX4 on firmware below 1.2 can restart under a controller's session,
// and a reconnect straight away only starts the next cycle.
const LOSS_WINDOW_MS = 10 * 60_000;
const STAND_DOWN_MS = 15 * 60_000;
/** losses this close together are one event: the unit's two sessions (monitoring and scan) drop at the same moment */
const LOSS_DEBOUNCE_MS = 5000;
const losses = new Map(); // device id -> { at: [ms...], until: ms, lastAt: ms }
/** Record a session loss that was not an expected restart; returns the stand-down end when one begins. */
export function recordLoss(id, now = Date.now()) {
  const entry = losses.get(id) ?? { at: [], until: 0, lastAt: 0 };
  if (entry.lastAt && now - entry.lastAt < LOSS_DEBOUNCE_MS) return entry.until > now ? entry.until : null;
  entry.lastAt = now;
  entry.at = entry.at.filter((t) => now - t < LOSS_WINDOW_MS);
  entry.at.push(now);
  if (entry.at.length >= 2) { entry.until = now + STAND_DOWN_MS; entry.at = []; }
  losses.set(id, entry);
  return entry.until > now ? entry.until : null;
}
/** When a stand-down for this device ends, or null if it is not standing down. */
export function standDownUntil(id, now = Date.now()) {
  const entry = losses.get(id);
  return entry && entry.until > now ? entry.until : null;
}
export const resetLosses = () => losses.clear();
const SAMPLE_MS = 1000;
/** how long after a ShowLink slot changes its channel's slots are re-read, so a burst of changes is one read */
const LINK_SETTLE_MS = 250;
/** how long close() waits in all for the unit to confirm the meter rates set back to 0 */
const METER_RESET_MS = 3000;
const RECONNECT_GAP_MS = 2000;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const DEFAULT_REFRESH_MS = 5000;
const MIN_REFRESH_MS = 1000;
const MAX_REFRESH_MS = 60_000;
// how long the SLP browse keeps running after the shell last asked
const BROWSE_IDLE_MS = 90_000;
const SIMULATED_TIMINGS = { sendGapMs: 2, connectTimeoutMs: 5000 };

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

const log = (level, message) => process.stderr.write(`[shure-ad4q] [${level}] ${message}\n`);
const env = (name) => process.env[name];

// ---------------------------------------------------------------------------
// the simulator
// ---------------------------------------------------------------------------

let simulators = null; // { ad4q: FakeAd4q, anx4: FakeAd4q }
let simulatorStarting = null;

const simulateWanted = (pluginConfig) => pluginConfig?.simulate === true || env('SB_AD4Q_SIMULATE') === '1';
/** The one-step switches (tone generator at -30 dB), on unless the plugin setting turns them off. */
const quickTogglesWanted = (pluginConfig) => pluginConfig?.quickToggles !== false;
/**
 * The ShowLink lock, a plugin-side setting kept per device: while on, no frequency or channel-name
 * change (a coordination push, or one typed here) reaches a channel whose transmitter is not online
 * over ShowLink, so a change cannot leave a transmitter on the old frequency or name.
 */
const SHOWLINK_LOCK = 'requireShowlink';
/** the lock's earlier id, still taken from projects and settings files that hold it */
const SHOWLINK_LOCK_OLD = 'requireShowlinkForFrequency';
const LOCKED_PROPERTIES = Object.freeze(['frequency', 'secondaryFrequency', 'channelName']);
const QUICK_TOGGLE_PROPERTIES = Object.freeze(['toneGenerator']);
const QUICK_TONE_DB = -30;

/** The ANX4 settings that reach the unit as string-keyed requests, and the cells that show them. */
const STRING_KEY_CONTROLS = Object.freeze(['antenna', 'transmissionMode']);
const STRING_KEY_BINDS = Object.freeze([KEYS.antenna, `${KEYS.unit}.transmissionMode`]);

/**
 * The manifest's layout for a product, without the controls of properties the unit does not offer:
 * the quick toggles when the plugin setting turns them off, and the antenna pair and transmission
 * mode on an ANX4 whose firmware is not sent string-keyed requests (`stringKeys`).
 */
export function layoutFor(product, { quickToggles = true, stringKeys = true } = {}) {
  const layout = manifest.products.find((p) => p.deviceTypeId === product)?.layout;
  if (!layout || (quickToggles && stringKeys)) return layout;
  const dropped = (n) =>
    (n.type === 'control' && !quickToggles && QUICK_TOGGLE_PROPERTIES.includes(n.propertyId)) ||
    (n.type === 'control' && !stringKeys && STRING_KEY_CONTROLS.includes(n.propertyId)) ||
    (n.type === 'value' && !stringKeys && STRING_KEY_BINDS.includes(n.bind));
  const prune = (nodes) =>
    nodes?.filter((n) => !dropped(n)).map((n) => (n.type === 'group' ? { ...n, children: prune(n.children) } : n));
  return { ...layout, channel: prune(layout.channel), device: prune(layout.device) };
}

/** The running simulated AD4Q, for tests; null until simulation is on. */
export const getSimulator = () => simulators?.ad4q ?? null;
/** Both simulated units, `{ ad4q, anx4 }`, or null. */
export const getSimulators = () => simulators;

/**
 * The simulated ANX4 as a show might have it: channel 1 on all four antennas with a transmitter on
 * it and one linked over ShowLink, channel 2 plain with a linked transmitter that is off, and
 * channels 3 and 4 a frequency-diversity combining pair.
 */
function stageAnx4(fake) {
  const name = (c, text) => fake.setLocal(chanAddr(c, CH.NAME), encodeString(text));
  name(1, 'Quad');
  name(2, 'Normal');
  name(3, 'FD lead');
  name(4, 'FD pair');
  fake.anxKeys.set(KEY.antennaSelection(1), Buffer.from([3]));
  fake.anxKeys.set(KEY.activeAntennas(1), Buffer.from([2]));
  fake.receiveTransmitter(1, { type: 15, name: 'LeadVox', serial: '0048ba2e', battery: 76, bars: 4, minutes: 310, powerMw: 10 });
  fake.setQuality(1, 5);
  // a handheld on primary cells: the unit knows its bars and nothing else about its charge
  fake.receiveTransmitter(2, { type: 13, name: 'Host HH', serial: '0048ba40', battery: 0xff, bars: 3, minutes: 0xffff, batteryType: 1, powerMw: 10 });
  fake.setQuality(2, 4);
  fake.linkTransmitter(1, 1, { cid: 'aa000000000000000000000000000101', name: 'LeadVox', online: true });
  fake.linkTransmitter(2, 1, { cid: 'aa000000000000000000000000000201', name: 'Spare BP', online: false });
  // the control port's picture of the same slots, with the link quality ShowLink reports
  fake.commands.setSlot(1, 1, { model: 'ADX2', status: 'LINKED.ACTIVE', showLink: 4 });
  fake.commands.setSlot(2, 1, { model: 'ADX1', status: 'LINKED.INACTIVE', showLink: 255 });
  fake.setLocal(chanAddr(3, CH.DIVERSITY), Buffer.from([4]));
  fake.setLocal(chanAddr(3, CH.SECONDARY_FREQ_KHZ), encodeU32(550_000));
}

async function ensureSimulator(device = null) {
  if (!simulators) {
    simulatorStarting ??= (async () => {
      const ad4q = new FakeAd4q({ uacn: 'AD4Q (simulated)' });
      const anx4 = new FakeAd4q({ model: 'ANX4', channels: SIM_ANX4_CHANNELS, uacn: 'ANX4 (simulated)' });
      await ad4q.listen();
      await anx4.listen();
      stageAnx4(anx4);
      ad4q.receiveTransmitter(1, { type: 15, name: 'Host', serial: '0048ba31', battery: 54, bars: 3, minutes: 190, powerMw: 10 });
      ad4q.setQuality(1, 3);
      ad4q.commands.setSlot(1, 1, { model: 'ADX2', status: 'LINKED.ACTIVE', showLink: 5 });
      // an access point with one handheld on it, so the transmitter card can be tried with no hardware
      const gateway = new FakeAd610({ name: 'AD610 (simulated)', hostId: 3 });
      await gateway.listen();
      await gateway.addPortable(fakeAdx('ADX2', { overrides: { deviceId: 'Lead HH', channelName: 'Lead', batteryCharge: 76, batteryMinutes: 310, frequency: 500.125 } }));
      log('info', `simulated AD4Q listening on 127.0.0.1:${ad4q.controlPort}, ANX4 on 127.0.0.1:${anx4.controlPort}, AD610 on 127.0.0.1:${gateway.controlPort} with an ADX2`);
      simulators = { ad4q, anx4, gateway };
    })().finally(() => {
      simulatorStarting = null;
    });
    await simulatorStarting;
  }
  return device?.id === SIM_ANX4_DEVICE_ID ? simulators.anx4 : simulators.ad4q;
}

/** The simulated ADX2's endpoint, starting the simulator if need be. */
async function simulatedAdx() {
  await ensureSimulator();
  const tx = [...simulators.gateway.portables.values()][0];
  return { host: '127.0.0.1', port: tx.controlPort, cid: tx.id };
}

async function stopSimulator() {
  const fakes = simulators;
  simulators = null;
  if (fakes) await Promise.all(Object.values(fakes).map((f) => f.stop()));
}

// ---------------------------------------------------------------------------
// discovery
// ---------------------------------------------------------------------------

let browser = null;
let lastDiscoverAt = 0;

// the browse keeps the receivers and the ADX transmitters the access points advertise
const isAd4q = (unit) => isReceiverAdvert(unit) || isAdxAdvert(unit) || isAccessPointAdvert(unit);

// the access points heard, read for their names and host ids so a preferred access point id is chosen by name
let roster = null;
let simRoster = null;
function accessPointRoster(pluginConfig) {
  const preferred = selectedInterface(pluginConfig);
  if (!roster) {
    roster = new AccessPointRoster({
      browse: () => (browser?.devices() ?? []).filter(isAccessPointAdvert),
      dataDir: process.env.SB_PLUGIN_DATA_DIR || null,
      session: { preferredInterface: preferred?.address ? preferred : null },
      log,
    });
  } else roster.session = { preferredInterface: preferred?.address ? preferred : null };
  return roster;
}
/** The simulated access point alone, remembered nowhere. */
function simulatedRoster() {
  simRoster ??= new AccessPointRoster({
    browse: () => (simulators?.gateway ? [{ cid: simulators.gateway.id, ip: '127.0.0.1', port: simulators.gateway.controlPort, uacn: simulators.gateway.uacn }] : []),
    session: { localIp: '127.0.0.1', advert: false, timings: SIMULATED_TIMINGS },
    log,
  });
  return simRoster;
}

// The adapter the plugin is set to use ("Network adapter"): discovery's multicast goes out on it alone,
// and a unit no adapter's subnet holds is reached through it. Blank means every adapter, as a plugin
// with nothing configured must still find the units; an adapter named but not present is said once.
let warnedInterface = null;
export function selectedInterface(pluginConfig) {
  const wanted = String(pluginConfig?.networkInterface ?? '').trim();
  if (!wanted) return null;
  const found = resolveInterface(wanted);
  if (!found && warnedInterface !== wanted) {
    warnedInterface = wanted;
    log('warn', `the network adapter "${wanted}" is not present on this computer; discovery is not multicasting anywhere until it is, or the setting is changed`);
  }
  // named but absent: multicast nowhere rather than everywhere, which is what the setting is for
  return found ?? { name: wanted, address: null, netmask: null };
}
/** The browse's interface list for a setting: null for every adapter, [] for one that is absent. */
const browseInterfaces = (pluginConfig) => {
  const selected = selectedInterface(pluginConfig);
  return selected ? (selected.address ? [selected.address] : []) : null;
};

function ensureBrowser(pluginConfig) {
  const targets = parseAddressList(pluginConfig?.addresses);
  if (!browser) {
    browser = new SlpBrowser({ targets, interfaces: browseInterfaces(pluginConfig), filter: isAd4q, log });
    browser.on('found', (u) => log('info', `found ${u.fctn} "${u.uacn}" at ${u.ip}:${u.port} (${u.cidText})`));
    browser.on('lost', (u) => log('info', `lost ${u.fctn} "${u.uacn}" at ${u.ip}`));
  } else {
    browser.setTargets(targets);
    browser.setInterfaces(browseInterfaces(pluginConfig));
  }
  void browser.start();
  return browser;
}

const idleCheck = () => {
  if (browser && Date.now() - lastDiscoverAt > BROWSE_IDLE_MS) browser.stop();
};

const discoveredDevice = (unit, probe = null) => ({
  id: `${NET_ID_PREFIX}${unit.ip}`,
  // an ANX4 advertises its module's fixed string ("MCR AD"), so its own name comes from the probe
  name: `${probe ? `ANX4 ${probe.name ?? ''}`.trim() : unit.uacn || unit.fctn} (${unit.ip})`,
  product: productFor(unit.fctn, probe?.channels ?? null),
  transport: { kind: 'network', host: unit.ip, port: unit.port },
  // the component id and port from the advert: the unit is opened on them without waiting for another advert
  config: { host: unit.ip, cid: unit.cidText, port: unit.port },
});

/**
 * An ADX transmitter as discovery offers it: named by its component id, which stays with it when
 * it roams to another access point; the access point's address and the transmitter's port on it
 * go in its configuration. The portables share the access point's address, so none claims it
 * as its transport host.
 */
export const discoveredTransmitter = (unit) => ({
  id: `${ADX_ID_PREFIX}${unit.cid}`,
  name: `${unit.uacn || adxModelOf(unit.fctn)} (via ${unit.ip})`,
  product: PRODUCT_ADX(adxModelOf(unit.fctn)),
  transport: { kind: 'network', port: unit.port },
  config: { host: unit.ip, cid: unit.cidText, port: unit.port },
});

// An ANX4's product is its licensed channel count, which only the unit knows: a short session
// counts the channels (and reads the unit's name) once per frame and the answer is kept while that
// frame (by component id) is the one advertising at the address; until it is in, the unit is not
// listed. A probe that fails is not repeated for a while. A count older than ANX4_RECOUNT_MS is
// verified again in the background the next time the unit is listed (its licences may have
// changed), without holding the listing up.
const ANX4_PROBE_RETRY_MS = 60_000;
const ANX4_RECOUNT_MS = 10 * 60_000;
const anx4Probes = new Map(); // ip -> { cid, channels, name, at, recount? } | { cid, promise } | { cid, failedAt }
export const resetAnx4Probes = () => anx4Probes.clear();
export async function probeAnx4(unit) {
  // no channel count is given, so the connect counts the channels itself (the licence where the firmware reports it)
  const probe = new Ad4qDevice({ host: unit.ip, cid: unit.cid, port: unit.port, licensed: true, log });
  try {
    await probe.connect();
    const channels = probe.channels;
    const name = decodeString(await probe.get(DEV.NAME).catch(() => null)) || null;
    return { channels, name };
  } finally {
    await probe.close().catch(() => {});
  }
}
function anx4ProbeFor(unit) {
  const known = anx4Probes.get(unit.ip);
  // what is known of another frame at this address (by component id) says nothing about this one
  const same = known && known.cid === unit.cid ? known : null;
  if (same?.promise) return null;
  if (same?.failedAt && Date.now() - same.failedAt < ANX4_PROBE_RETRY_MS) return null;
  const counted = same && typeof same.channels === 'number' ? same : null;
  const standingDown = standDownUntil(`${NET_ID_PREFIX}${unit.ip}`);
  if (counted && (standingDown || counted.recount || Date.now() - counted.at < ANX4_RECOUNT_MS)) return counted;
  if (standingDown) return null; // no session to a unit that is being left alone
  const promise = probeAnx4(unit).then(
    ({ channels, name }) => {
      anx4Probes.set(unit.ip, { cid: unit.cid, channels, name, at: Date.now() });
      if (counted?.channels !== channels) log('info', `${unit.ip}: ANX4 licensed for ${channels} channel${channels === 1 ? '' : 's'}`);
    },
    (err) => {
      // a recount that fails keeps the count it had until the next is due; a first count is tried again sooner
      if (counted) anx4Probes.set(unit.ip, { ...counted, at: Date.now(), recount: null });
      else anx4Probes.set(unit.ip, { cid: unit.cid, failedAt: Date.now() });
      log('warn', `${unit.ip}: could not count the ANX4's channels (${err.message}); retrying in ${(counted ? ANX4_RECOUNT_MS : ANX4_PROBE_RETRY_MS) / 1000} s`);
    }
  );
  anx4Probes.set(unit.ip, counted ? { ...counted, recount: promise } : { cid: unit.cid, promise });
  return counted;
}


/** What the SLP browse has heard from lately. Returns at once; polled about once a second. */
export async function discoverDevices(pluginConfig = {}) {
  lastDiscoverAt = Date.now();
  const found = [];
  if (simulateWanted(pluginConfig)) {
    await ensureSimulator();
    const { ad4q, anx4 } = simulators;
    found.push({
      id: SIM_DEVICE_ID,
      name: 'AD4Q (simulated)',
      product: PRODUCT,
      transport: { kind: 'simulated', host: '127.0.0.1', port: ad4q.controlPort },
      config: { host: '127.0.0.1', simulated: true },
    });
    // the host keeps one device per address, so the second simulated unit is listed at a second
    // loopback address. It is a label only: a simulated device is always reached on 127.0.0.1
    found.push({
      id: SIM_ANX4_DEVICE_ID,
      name: 'ANX4 (simulated)',
      product: PRODUCT_ANX4(SIM_ANX4_CHANNELS),
      transport: { kind: 'simulated', host: SIM_ANX4_HOST, port: anx4.controlPort },
      config: { host: SIM_ANX4_HOST, simulated: true },
    });
    const tx = [...simulators.gateway.portables.values()][0];
    found.push({
      id: SIM_ADX_DEVICE_ID,
      name: 'ADX2 "Lead HH" (simulated)',
      product: PRODUCT_ADX('ADX2'),
      transport: { kind: 'simulated', host: SIM_ADX_HOST, port: tx.controlPort },
      config: { host: SIM_ADX_HOST, cid: tx.id, simulated: true },
    });
  } else if (simulators) {
    await stopSimulator();
  }
  if (env('SB_AD4Q_NO_DISCOVERY') === '1') return found;
  const b = ensureBrowser(pluginConfig);
  setTimeout(idleCheck, BROWSE_IDLE_MS + 1000).unref?.();
  for (const unit of b.devices()) {
    if (isAccessPointAdvert(unit)) continue; // heard for the roster, not a device of this plugin
    if (isAdxAdvert(unit)) found.push(discoveredTransmitter(unit));
    else if (modelOf(unit.fctn) === 'ANX4') {
      const probe = anx4ProbeFor(unit);
      if (probe) found.push(discoveredDevice(unit, probe));
    } else found.push(discoveredDevice(unit));
  }
  return found;
}

/** Stop the background browse and the simulator (tests and shutdown). */
export async function shutdownDiscovery() {
  browser?.stop();
  browser = null;
  await stopSimulator();
}

/** The unit's address: `device.config.host`, else the `net:<ip>` id. */
export function resolveHost(device) {
  const configured = device?.config?.host;
  if (typeof configured === 'string' && configured.trim()) {
    const host = configured.trim();
    if (!isIpv4(host)) throw new Error(`"${host}" is not an IPv4 address; the AD4Q is addressed by IP`);
    return host;
  }
  const id = typeof device?.id === 'string' ? device.id : '';
  if (id.startsWith(NET_ID_PREFIX) && isIpv4(id.slice(NET_ID_PREFIX.length))) return id.slice(NET_ID_PREFIX.length);
  throw new Error('an AD4Q needs an IP address (the "IP address" field)');
}

// ---------------------------------------------------------------------------
// PropertyControl descriptors
// ---------------------------------------------------------------------------

const TONE_OPTIONS = ['Off', ...TONE_LEVELS_DB];
/** How the tone level's choices read: "Off", then the levels in dB (the minus sign, not a hyphen). */
const TONE_LABELS = Object.freeze(Object.fromEntries(TONE_OPTIONS.map((o) => [String(o), o === 'Off' ? 'Off' : `${String(o).replace('-', '\u2212')} dB`])));
/** How the tone frequencies read: "400 Hz", "1 kHz". */
const TONE_FREQ_LABELS = Object.freeze(Object.fromEntries(TONE_FREQS_HZ.map((hz) => [String(hz), hz >= 1000 ? `${hz / 1000} kHz` : `${hz} Hz`])));
/** The ANX4's transmission modes that run Axient Digital transmitters. */
const AXIENT_MODES = Object.freeze(TRANSMISSION_MODES.filter((m) => /^Axient/.test(m)));
/**
 * Whether a unit runs Axient Digital transmitters, which is what ShowLink serves: always on an
 * AD4Q or AD4D; on an ANX4 only in its Axient Digital modes, and unknown (null) until its mode is read.
 */
export const axientModeOf = ({ anx4, transmissionMode }) => (!anx4 ? true : transmissionMode == null ? null : /^Axient/i.test(String(transmissionMode)));
const FAN_MODES = Object.freeze(['Automatic', 'Always on']);
/** `A`, `B` or `C` from a model such as `AD4D-A`, or null. */
/** The range letter of a model string: "AD4Q-A", or the newer "AD4Q A REV4" form, with or without a NONSEC suffix. */
const rangeOf = (model) => /^AD4[QD][- ]([ABC])(?:\s+REV\d+)?(?:\s+NONSEC)?$/i.exec(String(model ?? '').trim())?.[1]?.toUpperCase() ?? null;
const isAd4d = (model) => /^AD4D/i.test(String(model ?? ''));
const isAnx4 = (model) => /^ANX4/i.test(String(model ?? ''));
const fanModeOf = (alwaysOn) => (alwaysOn == null ? undefined : alwaysOn ? FAN_MODES[1] : FAN_MODES[0]);

/**
 * The settings dialog's sections, in the order they are shown (PropertyControl 1.1). A row names
 * its section by `group`; rows with none sit above the sections. Every section starts folded, so a
 * tab opens on the few rows above them.
 * A host on PropertyControl 1.0 shows every row flat, in the order the descriptors come.
 */
export const PROPERTY_GROUPS = Object.freeze([
  { id: 'rf', label: 'RF', collapsed: true },
  { id: 'audio', label: 'Audio', collapsed: true },
  { id: 'transmitters', label: 'Transmitters', collapsed: true },
  { id: 'sync', label: 'Sync presets', collapsed: true },
  { id: 'talk', label: 'Talk switch: output routing', collapsed: true },
  { id: 'antennas', label: 'Antennas', collapsed: true },
  { id: 'receiver', label: 'Receiver', collapsed: true },
  { id: 'headphones', label: 'Headphones', collapsed: true },
  { id: 'panel', label: 'Front panel', collapsed: true },
  { id: 'dante', label: 'Dante', collapsed: true },
  { id: 'plugin', label: 'Plugin', collapsed: true },
]);

/** The sync presets' rows, in the order the dialog lists them, with their names. */
const SYNC_LABELS = Object.freeze({
  syncRfPower: 'RF power level',
  syncBodypackPad: 'Bodypack pad',
  syncBodypackOffset: 'Bodypack offset',
  syncHandheldOffset: 'Handheld offset',
  syncPlugOnPhantom: 'Plug-on phantom power',
  syncPlugOnPad: 'Plug-on input pad / boost',
  syncPlugOnOffset: 'Plug-on offset',
  syncPlugOnHpf: 'Plug-on high pass filter',
  syncPolarity: 'Polarity',
  syncMuteMode: 'Mute mode',
  syncLocks: 'Locks',
  syncBattery: 'Battery type',
  syncCustomGroups: 'Sync custom groups',
});
const TALK_OUTPUT_NAMES = Object.freeze({ xlr: 'XLR', trs: 'TRS', aes3: 'AES3', dante: 'Dante', danteAlt: 'Dante alt' });
/** `xlrNormal` -> "Normal: XLR": which switch position the row routes, then the output. */
const talkLabel = (outputId) => {
  const [, output, position] = /^([a-zA-Z0-9]+)(Normal|Pressed)$/.exec(outputId);
  return `${position}: ${TALK_OUTPUT_NAMES[output] ?? output}`;
};

/**
 * The properties a unit offers: a few depend on which unit it is. `anx4` is the product the device
 * was added as (what the adapter writes to and publishes for), not the model string the unit gives,
 * so the two never disagree; it defaults to the model for callers that have only that.
 *
 * The order is the dialog's: on each channel's tab the four settings people reach for most, then
 * the sections; on the Device tab the unit's name and identity, then its sections.
 */
/** the link browse as its control words it: a resting position, start, and stop */
export const LINK_BROWSE = Object.freeze({ ready: 'Ready', go: 'Browse for link candidates', stop: 'Stop the browse' });
export const propertyDescriptors = ({ model, anx4 = isAnx4(model), quickToggles = true, stringKeys = true, channels = channelsFor(model), showLinkPreference = false, features = {}, accessPoints = null } = {}) => {
  const bands = BANDS_BY_RANGE[rangeOf(model)];
  const tuningStart = { type: 'number', min: ANX4_TUNE_MIN_KHZ / 1000, max: ANX4_TUNE_MAX_KHZ / 1000, step: FREQ_RASTER_KHZ / 1000, unit: 'MHz' };
  const frequencyValue = {
    type: 'number',
    min: FREQ_MIN_KHZ / 1000,
    max: FREQ_MAX_KHZ / 1000,
    step: FREQ_RASTER_KHZ / 1000,
    unit: 'MHz',
  };
  const channel = (id, label, value, key, extra = {}) => ({
    id,
    label,
    scope: 'channel',
    access: 'readWrite',
    stateBinding: { key: key ?? id },
    value,
    ...extra,
  });
  const unitProp = (id, label, value, { access = 'readWrite', ...extra } = {}) => ({
    id,
    label,
    scope: 'device',
    access,
    stateBinding: { key: KEYS.unit, path: [id] },
    value,
    ...extra,
  });
  const rf = { group: 'rf' };
  const audio = { group: 'audio' };
  const transmitters = { group: 'transmitters' };
  const antennas = { group: 'antennas' };
  const receiver = { group: 'receiver' };
  const headphones = { group: 'headphones' };
  const panel = { group: 'panel' };
  const dante = { group: 'dante' };
  return [
    channel('channelName', 'Channel name', { type: 'string', maxLength: CHANNEL_NAME_MAX }),
    channel('frequency', 'Frequency', frequencyValue),
    channel('gain', 'Gain', { type: 'number', min: GAIN_MIN_DB, max: GAIN_MAX_DB, step: 1, unit: 'dB' }),
    channel('mute', 'Mute', { type: 'boolean' }),
    // RF
    channel('frequencyDiversity', 'Frequency diversity', { type: 'enum', options: [...DIVERSITY_MODES] }, KEYS.diversity, rf),
    // the second frequency of a channel in frequency diversity: shown only while it is in one
    channel('secondaryFrequency', 'Frequency 2', frequencyValue, KEYS.secondaryFrequency, {
      ...rf,
      visibleWhen: { property: 'frequencyDiversity', in: DIVERSITY_MODES.filter((m) => m !== 'Off') },
    }),
    // the IR preset's RF power on its own row: the same setting as the syncRfPower preset below
    channel('transmitterPower', 'Transmitter RF power', { type: 'enum', options: [...RF_POWER_MODES] }, KEYS.rfPower, rf),
    // in selection mode: whether the audio level is weighed when choosing between the two signals
    channel('fdAudioLevelEvaluation', 'FD-S audio level evaluation', { type: 'boolean' }, KEYS.fdAudioEval, {
      ...rf,
      visibleWhen: { property: 'frequencyDiversity', in: ['Selection'] },
    }),
    // ANX4: the channel's own band (one of those its antenna pairs are set to), and which antennas it listens on
    ...(anx4 ? [channel('band', 'RF band', { type: 'enum', options: [...ANX4_BANDS] }, KEYS.band, rf)] : []),
    ...(anx4 && stringKeys ? [channel('antenna', 'Antennas', { type: 'enum', options: [...ANTENNA_SELECTIONS] }, KEYS.antenna, rf)] : []),
    channel('interferenceAvoidance', 'Interference avoidance', { type: 'enum', options: [...IA_MODES] }, KEYS.interferenceAvoidance, rf),
    channel('interferenceSensitivity', 'Interference sensitivity', { type: 'enum', options: [...INTERFERENCE_SENSITIVITIES] }, KEYS.interferenceSensitivity, rf),
    // Audio
    // the one-step tone switch: on is the tone at -30 dB, off is the tone off
    ...(quickToggles ? [channel('toneGenerator', 'Tone generator −30 dB', { type: 'boolean' }, KEYS.toneGen, audio)] : []),
    channel('toneLevel', 'Tone level', { type: 'enum', options: TONE_OPTIONS, labels: TONE_LABELS }, KEYS.toneLevel, audio),
    // the tone generator offers two frequencies, so they are a choice; a request for another figure lands on the nearer
    channel('toneFrequency', 'Tone frequency', { type: 'enum', options: [...TONE_FREQS_HZ], labels: TONE_FREQ_LABELS }, KEYS.toneFreq, audio),
    channel('overloadHold', 'Overload hold', { type: 'boolean' }, KEYS.overloadHold, audio),
    // the overload hold's light; switching it off clears a caught peak
    channel('peakHold', 'Overload caught (off clears)', { type: 'boolean' }, KEYS.peakHold, audio),
    // AD4Q/AD4D: the channel's Dante output
    ...(anx4 ? [] : [
      channel('danteChannelName', 'Dante channel name', { type: 'string', maxLength: DANTE_CHANNEL_NAME_MAX, pattern: DANTE_CHANNEL_NAME_PATTERN }, KEYS.danteName, audio),
      channel('danteMute', 'Dante mute', { type: 'boolean' }, KEYS.danteMute, audio),
    ]),
    // Transmitters
    channel('unregisteredTransmitter', 'Unregistered transmitter', { type: 'enum', options: [...UNREGISTERED_ACTIONS] }, KEYS.unregisteredTx, transmitters),
    // clearing a registered-transmitter slot is an action; the control rests on "None"
    channel('unlinkTransmitter', 'Unlink registered transmitter', { type: 'enum', options: SLOT_OPTIONS }, KEYS.unlink, transmitters),
    // the eight ShowLink slots, read-only: the transmitter linked in each and whether it is online.
    // ShowLink serves Axient Digital transmitters, so an ANX4 shows them only in its Axient Digital modes
    // (its mode is a string-key row: without those keys the mode is unknown and the rows stay)
    ...Array.from({ length: ROSTER_SLOTS }, (_, i) => channel(`linkedTransmitter${i + 1}`, `Linked transmitter ${i + 1}`, { type: 'string' }, KEYS.showLink, {
      ...transmitters,
      access: 'readOnly',
      stateBinding: { key: KEYS.showLink, path: ['slots', String(i + 1)] },
      ...(anx4 && stringKeys ? { visibleWhen: { property: 'transmissionMode', in: AXIENT_MODES } } : {}),
    })),
    // newer firmware only: the ShowLink preference set remotely, per channel; left out for a unit that does not hold it
    ...(showLinkPreference ? [
      // which access points the channel's linked transmitters use: any (Open) or those with this ID, first
      // (Priority) or only (Strict). They leave ShowLink briefly to apply a change, so it is confirmed.
      channel('remotePreferredId', 'Preferred access point ID', accessPoints ?? preferredIdValue(), KEYS.showLinkPreference, { ...transmitters, stateBinding: { key: KEYS.showLinkPreference, path: ['preferredId'] }, effects: ['communicationRestart'] }),
      channel('remoteAccessMode', 'Preferred access point mode', { type: 'enum', options: [...ACCESS_MODES] }, KEYS.showLinkPreference, { ...transmitters, stateBinding: { key: KEYS.showLinkPreference, path: ['accessMode'] }, effects: ['communicationRestart'] }),
    ] : []),
    // newer firmware only: the link browse, per channel, with its state in a read-only row beside it
    ...(features.linkBrowse ? [
      channel('linkBrowse', 'Link candidates', { type: 'enum', options: Object.values(LINK_BROWSE) }, KEYS.linkBrowse, { ...transmitters, stateBinding: { key: KEYS.linkBrowse, path: ['command'] } }),
      channel('linkBrowseStatus', 'Link browse status', { type: 'string', maxLength: 64 }, KEYS.linkBrowse, { ...transmitters, access: 'readOnly', stateBinding: { key: KEYS.linkBrowse, path: ['status'] } }),
    ] : []),
    // newer AD4Q/AD4D firmware only: the audio measurement mode, as the unit names it
    ...(features.measurementMode && !anx4 ? [channel('measurementMode', 'Measurement mode', { type: 'boolean' }, KEYS.measurementMode, audio)] : []),
    // the sync presets: what the next IR sync sends to the transmitter
    ...Object.entries(SYNC_LABELS).map(([id, label]) => ({
      id,
      label,
      scope: 'channel',
      access: 'readWrite',
      stateBinding: { key: KEYS.sync, path: [id] },
      value: { type: 'enum', options: syncOptions(id) },
      group: 'sync',
    })),
    // each routing of the talk switch is its own switch; true means that output is on
    ...talkOutputsFor(anx4).map((o) => ({
      id: talkPropertyId(o.id),
      label: talkLabel(o.id),
      scope: 'channel',
      access: 'readWrite',
      stateBinding: { key: KEYS.talk, path: [o.id] },
      value: { type: 'boolean' },
      group: 'talk',
    })),
    // Device
    { id: 'deviceName', label: 'Device name', scope: 'device', access: 'readWrite', stateBinding: { key: 'deviceName' }, value: { type: 'string', maxLength: deviceNameMax(anx4) } },
    // identify: the unit flashes its display (a channel index flashes that channel's). A 1.1 host
    // shows it as a button in the dialog's header
    { id: 'identify', label: 'Identify', role: 'identify', scope: 'device', access: 'readWrite', value: { type: 'boolean' } },
    // AD4Q/AD4D: the band is a choice when this unit's range is known; it applies live and the channels
    // retune. An ANX4's band is per channel and per antenna pair, each on its own row
    ...(anx4 ? [] : [bands ? unitProp('band', 'Band', { type: 'enum', options: [...bands] }) : unitProp('band', 'Band', { type: 'string' }, { access: 'readOnly' })]),
    // one setting for the whole unit (the wire carries it per channel, but a write to one changes every channel);
    // switching it changes the key, so the transmitters need an IR sync afterwards
    unitProp('encryption', 'Encryption', { type: 'enum', options: ['Off', 'On'] }),
    // Receiver
    // writable by decision: the unit restarts itself after the change, which the adapter rides out.
    // The AD4Q/AD4D have an HD flag; an ANX4 has four transmission modes instead
    ...(anx4
      ? (stringKeys ? [unitProp('transmissionMode', 'Transmission mode', { type: 'enum', options: [...TRANSMISSION_MODES] }, { ...receiver, effects: ['deviceRestart'] })] : [])
      : [unitProp('highDensityMode', 'High density mode', { type: 'boolean' }, { ...receiver, effects: ['deviceRestart'] })]),
    // the AD4D has no Quadversity; on an AD4Q it is shown, and only the front panel can change it.
    // The ANX4 has neither Quadversity nor the antenna-bias flag at the AD4Q's address
    ...(isAd4d(model) || anx4 ? [] : [unitProp('quadversity', 'Quadversity', { type: 'string' }, { ...receiver, access: 'readOnly' })]),
    // Antennas (ANX4): each antenna pair's band and where its tuning range starts; the range it
    // ends up with is shown below them. DC power on the inputs sits here too. The dialog flows a
    // section's rows into two columns, so a pair's band and start share a row, one pair per row,
    // which keeps the two bands in one column and the two starts in the other
    ...(anx4 ? [
      ...ENGINES.flatMap(({ pair }) => [
        unitProp(`antennaBand${pair}`, `Antennas ${pair[0]}/${pair[1]}: band`, { type: 'enum', options: [...ANX4_BANDS] }, antennas),
        unitProp(`tuningStart${pair}`, `Antennas ${pair[0]}/${pair[1]}: tuning range start`, tuningStart, antennas),
      ]),
      ...ENGINES.map(({ pair }) =>
        unitProp(`tuningRange${pair}`, `Antennas ${pair[0]}/${pair[1]}: tuning range`, { type: 'string' }, { ...antennas, access: 'readOnly' })),
    ] : []),
    unitProp('antennaBias', 'Antenna bias', { type: 'boolean' }, anx4 ? antennas : receiver),
    // the unit's fan setting, and the TV channel width its display's TV number assumes
    unitProp('fanMode', 'Fan', { type: 'enum', options: [...FAN_MODES] }, receiver),
    unitProp('tvFormat', 'TV format', { type: 'enum', options: [...TV_FORMAT_OPTIONS] }, receiver),
    // Headphones
    ...(anx4 ? [unitProp('headphoneChannel', 'Headphone channel', { type: 'enum', options: Array.from({ length: channels }, (_, i) => `Channel ${i + 1}`) }, headphones)] : []),
    unitProp('headphoneSource', 'Headphones hear', { type: 'enum', options: [...HEADPHONE_MODES] }, headphones),
    unitProp('headphoneLimiter', 'Headphone limiter threshold', { type: 'number', min: HEADPHONE_LIMITER_MIN_DB, max: HEADPHONE_LIMITER_MAX_DB, step: 1, unit: 'dB' }, headphones),
    // Front panel
    unitProp('brightness', 'Display brightness', { type: 'enum', options: [...BRIGHTNESS_MODES] }, panel),
    unitProp('displaySleep', 'Display sleep', { type: 'enum', options: [...DISPLAY_SLEEP_MODES] }, panel),
    ...(anx4
      ? [unitProp('screenTheme', 'Display theme', { type: 'enum', options: [...SCREEN_THEMES] }, panel)]
      : [unitProp('displayInvert', 'Invert display', { type: 'boolean' }, panel)]),
    unitProp('panelLock', 'Panel lock', { type: 'boolean' }, panel),
    unitProp('powerLock', 'Power lock', { type: 'boolean' }, panel),
    // Dante
    unitProp('danteDeviceName', 'Dante device name', { type: 'string', maxLength: DANTE_DEVICE_NAME_MAX, pattern: DANTE_DEVICE_NAME_PATTERN }, dante),
    // Plugin
    // the plugin's own: while on, no frequency or name change (SoundBase's or a typed one) reaches a
    // channel whose transmitter has no ShowLink, so a change cannot leave a transmitter behind
    unitProp(SHOWLINK_LOCK, 'Require ShowLink for changes', { type: 'boolean' }, { group: 'plugin' }),
  ];
};

const badValue = (propertyId, expected) => new HttpError(400, 'bad_value', `${propertyId} expects ${expected}`);

/**
 * A name as the unit can hold it: printable ASCII, at most `max` characters. Accented letters lose
 * their accents, typographic quotes and dashes become the plain ones, and what is left over is
 * dropped: clamped and echoed back, not refused.
 */
export const asciiName = (text, max) =>
  String(text)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u2018\u2019\u201a\u201b\u2032]/g, "'")
    .replace(/[\u201c\u201d\u201e\u201f\u2033]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/[^\x20-\x7e]/g, '')
    .replace(NAME_DISALLOWED, '')
    .slice(0, max);

const oneOf = (value, options) =>
  typeof value === 'string' ? options.find((o) => o.toLowerCase() === value.trim().toLowerCase()) : undefined;

// ---------------------------------------------------------------------------
// the monitoring adapter
// ---------------------------------------------------------------------------

class Ad4qMonitoringAdapter {
  constructor(device, pluginConfig = {}) {
    this.device = device;
    this.pluginConfig = pluginConfig;
    this.channels = channelsOfProduct(device?.product);
    /** an ANX4 product: the unit has the per-channel band, antenna pair and sync presets, and lacks the AD4Q-only settings */
    this.anx4 = ANX4_PRODUCT_RE.test(String(device?.product ?? ''));
    this.quickToggles = quickTogglesWanted(pluginConfig);
    this.settings = deviceSettings(device?.id);
    // the lock under its earlier name is the same setting
    if (typeof this.settings[SHOWLINK_LOCK] !== 'boolean' && typeof this.settings[SHOWLINK_LOCK_OLD] === 'boolean') this.settings[SHOWLINK_LOCK] = this.settings[SHOWLINK_LOCK_OLD];
    /** which alerts are raised, from the plugin's settings */
    this.alerts = alertSettings(pluginConfig);
    this.alertIds = new Set();
    /** the transmitters linked to each channel over ShowLink: links[channel][slot] = { slot, cid, online, name } */
    this.links = {};
    // the command-strings side: the transmitter being received, the slots and ShowLink, the status flags
    this.commands = null;
    this.commandValues = {}; // channel -> { PROP: value }
    this.commandSlots = {}; // channel -> { SLOT_STATUS: {slot: v}, SLOT_SHOWLINK_STATUS: {...}, SLOT_TX_MODEL: {...} }
    this.commandRetry = null;
    // every condition shown on the device, by id; the host gets the whole set on each change
    this.conditions = new Map();
    this.simulated = isSimulatedDevice(device);
    this.host = null;
    this.hostError = null;
    if (this.simulated) this.host = '127.0.0.1';
    else {
      try {
        this.host = resolveHost(device);
      } catch (err) {
        this.hostError = err;
      }
    }
    const refresh = Number(pluginConfig.refreshIntervalMs);
    this.refreshMs = isNum(refresh) ? clamp(refresh, MIN_REFRESH_MS, MAX_REFRESH_MS) : DEFAULT_REFRESH_MS;
    this.unit = null;
    this.state = { channels: {}, device: {} };
    // the latest of each live meter, per channel
    this.meters = {};
    // until when a dropped session is the unit restarting after an HD mode change, not a fault
    this.restartExpectedUntil = 0;
    this.reconnecting = null;
    this.reconnectWanted = false;
    // what each roster slot has most recently been seen holding: roster[channel][slot]
    this.roster = {};
    this.refreshTimer = null;
    this.refreshing = null;
    this.writes = Promise.resolve();
    // false until the first full read lands: a reply mid-read is not a change
    this.live = false;
    this.closed = false;
    // set once a fault has been reported: the shell hears it once
    this.failed = false;
    // assigned by the shell before open()
    this.onState = null;
    this.onWarnings = null;
    this.onFatal = null;
  }

  log(level, message) {
    log(level, `[${this.device.id}] ${message}`);
  }

  /**
   * A session to the unit, wired to this adapter; the caller connects it. The component id the project
   * holds opens it at once; `fromAdvert` waits for the unit's own advert instead, which after a restart
   * is also the word that it is back (a join sent while it boots waits a connect timeout for nothing).
   */
  async #newUnit({ fromAdvert = false } = {}) {
    let options = { host: this.host, channels: this.channels, licensed: this.anx4, log: (l, m) => this.log(l, m) };
    if (this.simulated) {
      const fake = await ensureSimulator(this.device);
      options = {
        ...options,
        port: fake.controlPort,
        cid: fake.cid.toString('hex'),
        localIp: '127.0.0.1',
        advert: false,
        timings: SIMULATED_TIMINGS,
        requestTimeoutMs: 1000,
      };
    } else {
      const preferred = selectedInterface(this.pluginConfig);
      options = { ...options, cid: fromAdvert ? null : deviceCid(this.device), port: devicePort(this.device), browser: ensureBrowser(this.pluginConfig), preferredInterface: preferred?.address ? preferred : null };
    }
    const unit = new Ad4qDevice(options);
    unit.on('prop', (change) => this.#onChange(change));
    unit.on('lost', (err) => this.#lost(unit, err));
    return unit;
  }

  async open() {
    try {
      return await this.#open();
    } catch (err) {
      await this.close().catch(() => {});
      throw err;
    }
  }

  async #open() {
    if (this.hostError) throw this.hostError;
    const until = standDownUntil(this.device?.id);
    if (until) {
      throw new Error(`${this.host}: standing down until ${new Date(until).toISOString()}: the unit dropped the session twice in ${LOSS_WINDOW_MS / 60_000} minutes without being asked to restart, which on an ANX4 with firmware below ${STRING_KEYS_FROM} has meant the unit restarting under this plugin's traffic`);
    }
    const unit = await this.#newUnit();
    this.unit = unit;
    await unit.connect();
    if (this.closed) {
      await unit.close();
      throw new Error('closed while connecting');
    }
    this.onState?.('connection', { connected: true, since: new Date().toISOString() });
    await this.#refresh({ initial: true });
    this.#reportIdentity(unit);
    this.live = true;
    // ask the unit to push changes, so the picture stays current between refreshes
    await unit.subscribeAll();
    await this.#openCommands();
    // a full read grows with the channel count (an ANX4 with 16 channels takes ~8 s), and the unit
    // pushes changes between reads anyway, so a big unit is re-read less often
    const refreshEvery = Math.max(this.refreshMs * Math.max(1, Math.ceil(this.channels / 4)), this.anx4 ? 60_000 : 0);
    this.refreshTimer = setInterval(() => this.#refresh().catch(() => {}), refreshEvery);
    this.refreshTimer.unref?.();
    const stringKeys = !this.anx4 || unit.stringKeys;
    return {
      channelCount: this.channels,
      properties: propertyDescriptors({ model: this.state.device.model, anx4: this.anx4, quickToggles: this.quickToggles, stringKeys, channels: this.channels, showLinkPreference: unit.showLinkPreference, features: unit.features, accessPoints: await this.#accessPointChoices() }),
      propertyGroups: [...PROPERTY_GROUPS],
      layout: layoutFor(this.device?.product, { quickToggles: this.quickToggles, stringKeys }),
      identity: {
        model: this.state.device.model ?? 'AD4Q',
        serial: this.state.device.serial ?? undefined,
        firmware: null,
      },
    };
  }

  async close() {
    this.closed = true;
    clearInterval(this.refreshTimer);
    clearTimeout(this.commandRetry);
    for (const timer of this.linkRefreshes?.values() ?? []) clearTimeout(timer);
    this.refreshTimer = null;
    const unit = this.unit;
    this.unit = null;
    await unit?.close();
    await this.#closeCommands();
  }

  #fatal(err) {
    if (this.closed || this.failed) return;
    this.failed = true;
    this.log('error', err.message);
    this.onFatal?.(err);
  }

  /** A loss that was not an expected restart: counted towards the stand-down, then reported as a fault. */
  #unexpectedLoss(err) {
    if (this.closed || this.failed) return;
    const until = recordLoss(this.device?.id);
    if (until) this.log('warn', `${this.host}: the unit dropped the session twice in ${LOSS_WINDOW_MS / 60_000} minutes; standing down until ${new Date(until).toISOString()} so it is not driven into another restart`);
    this.#fatal(err);
  }

  /**
   * The unit against the product it was added as: another kind of unit at the address, or an ANX4
   * whose licence has changed, is said so on the device rather than half-driven.
   */
  #reportIdentity(unit) {
    const model = this.state.device.model;
    const kind = this.anx4 ? 'an ANX4' : 'an AD4Q or AD4D';
    this.#setCondition('model-mismatch', model && isAnx4(model) !== this.anx4
      ? { severity: 'warning', message: `This device was added as ${kind}, but the unit at ${this.host} reports itself as ${model}. Remove it and add it again so it is listed as what it is.` }
      : null);
    this.#setCondition('licence-changed', unit.licensedChannels != null && unit.licensedChannels !== this.channels
      ? { severity: 'warning', message: `The ANX4 at ${this.host} is licensed for ${unit.licensedChannels} channel${unit.licensedChannels === 1 ? '' : 's'} but was added with ${this.channels}. Remove it and add it again to pick up the new licence.` }
      : null);
  }

  /** One condition shown on the device, replaced by id; `null` clears it. The host hears only changes. */
  #setCondition(id, warning) {
    const before = this.conditions.get(id);
    if (warning) this.conditions.set(id, { id, ...warning });
    else this.conditions.delete(id);
    const after = this.conditions.get(id);
    if (JSON.stringify(before) === JSON.stringify(after)) return;
    this.onWarnings?.([...this.conditions.values()]);
  }

  // -- the command-strings side ---------------------------------------------------------

  /** Shure's documented control port, read once and then kept current from the unit's own reports. */
  async #openCommands() {
    if (this.closed || this.commands) return;
    const port = this.simulated ? (await ensureSimulator(this.device)).commandPort : COMMAND_PORT;
    const client = new CommandClient({ host: this.host, port, log: (l, m) => this.log(l, m) });
    try {
      await client.connect();
    } catch (err) {
      this.log('warn', `no command connection (${err.message}); transmitter and ShowLink details are unavailable`);
      this.#setCondition('commands-unavailable', { severity: 'info', message: `The receiver's control port (${port}) did not answer, so transmitter and ShowLink details are not shown. Retrying.` });
      this.#retryCommands();
      return;
    }
    if (this.closed) {
      await client.close();
      return;
    }
    this.commands = client;
    this.commandRetryMs = null;
    client.on('rep', (rep) => this.#onCommandReport(rep));
    client.on('lost', (err) => {
      if (this.closed || this.commands !== client) return;
      this.commands = null;
      this.log('info', `the command connection dropped (${err.message})`);
      this.#retryCommands();
    });
    const unread = [];
    for (let c = 1; c <= this.channels; c += 1) {
      if (this.closed || this.commands !== client) return;
      try {
        const values = {};
        for (const prop of [...TX_PROPS, ...STATUS_PROPS]) values[prop] = (await client.getChannel(c, prop))[0];
        this.commandValues[c] = values;
        this.commandSlots[c] = {
          SLOT_STATUS: await client.getSlots(c, 'SLOT_STATUS'),
          SLOT_SHOWLINK_STATUS: await client.getSlots(c, 'SLOT_SHOWLINK_STATUS'),
          SLOT_TX_MODEL: await client.getSlots(c, 'SLOT_TX_MODEL'),
        };
      } catch (err) {
        // one channel's silence (a slot report short of its eight lines, say) does not cost the rest their read;
        // what was missed fills in as the unit reports it
        unread.push(`${c} (${err.message})`);
        if (!client.connected) break;
      }
    }
    if (unread.length) this.log('warn', `the command read did not complete for channel${unread.length > 1 ? 's' : ''} ${unread.join(', ')}`);
    this.#setCondition('commands-unavailable', null);
    this.#applyCommandState();
    // The adapter can close while the initial reads are in flight.
    if (this.closed || this.commands !== client) return;
    // the channel quality is a metered value: one SAMPLE a second per channel lights the card's Q row
    try {
      for (let c = 1; c <= this.channels; c += 1) await client.setMeterRate(c, SAMPLE_MS);
    } catch (err) {
      this.log('warn', `metering did not start (${err.message})`);
    }
  }

  #retryCommands() {
    if (this.closed) return;
    clearTimeout(this.commandRetry);
    // doubling up to a minute while the port keeps refusing; the unit is not knocked on every 10 s for hours
    this.commandRetryMs = Math.min(COMMAND_RETRY_MAX_MS, (this.commandRetryMs ?? COMMAND_RETRY_MS / 2) * 2);
    this.commandRetry = setTimeout(() => this.#openCommands().catch(() => {}), this.commandRetryMs);
    this.commandRetry.unref?.();
  }

  async #closeCommands() {
    clearTimeout(this.commandRetry);
    const client = this.commands;
    this.commands = null;
    if (client?.connected) {
      // the unit keeps streaming SAMPLE lines to every client until the rate is set back to 0: the resets go
      // out together and are given a few seconds in all, not one timeout per channel on a unit that is gone
      await Promise.race([
        Promise.allSettled(Array.from({ length: this.channels }, (_, i) => client.setMeterRate(i + 1, 0))),
        delay(METER_RESET_MS),
      ]);
    }
    await client?.close();
  }

  /**
   * The channel quality (0..5, null while no transmitter is received) onto the card's meters: `qual`
   * as the unit's display shows it, and the 0..100 link quality the quality meter draws. Unknown is
   * published as 0: a reading left out would keep its old value on the host. The unit pushes it over
   * ACN (`RF:CHANNEL_QUALITY`) and repeats it on each SAMPLE line. It is kept in the channel's state
   * as well, for the card's cell; true when that changed.
   */
  #setQuality(channel, reading, quality) {
    reading.qual = quality ?? 0;
    reading.lqi = (quality ?? 0) * 20;
    const ch = (this.state.channels[channel] ??= {});
    const value = quality ?? null;
    if (ch.quality === value) return false;
    ch.quality = value;
    return true;
  }

  /** A report the unit sent on its own: a transmitter arriving or leaving, a slot linking, a flag changing. */
  #onCommandReport({ channel, prop, args, sample }) {
    if (channel == null || this.closed) return;
    if (prop === 'SAMPLE') {
      // the unit's channel quality (0..5: `qual` as the receiver tile draws it, and on the 0..100 link
      // meter), and which antennas are receiving (the tile's A/B dots)
      const reading = (this.meters[channel] ??= {});
      const changed = this.#setQuality(channel, reading, sample.quality);
      if (sample.antennas) {
        reading.div1 = sample.antennas[0] === true;
        reading.div2 = sample.antennas[1] === true;
        if (this.#quadversity(channel) && sample.antennas.length >= 4) {
          reading.div3 = sample.antennas[2] === true;
          reading.div4 = sample.antennas[3] === true;
        }
      }
      if (this.live) this.onState?.('meters', { timestamp: Date.now(), channels: { [channel]: { ...reading } } });
      if (changed && this.live) this.#emitAll();
      return;
    }
    if (prop.startsWith('SLOT_')) {
      const [slot, ...rest] = args;
      ((this.commandSlots[channel] ??= {})[prop] ??= {})[Number(slot)] = rest.join(' ');
    } else if (TX_PROPS.includes(prop) || STATUS_PROPS.includes(prop)) {
      (this.commandValues[channel] ??= {})[prop] = args[0];
    } else return;
    this.#applyCommandState();
  }

  /** What the command side knows, folded into the channel state, and published. */
  #applyCommandState() {
    for (let c = 1; c <= this.channels; c += 1) {
      const ch = (this.state.channels[c] ??= {});
      const values = this.commandValues[c] ?? {};
      const slots = this.commandSlots[c] ?? {};
      ch.tx = Object.keys(values).length ? decodeTransmitter(values) : undefined;
      const link = decodeShowLink(slots.SLOT_STATUS ?? {}, slots.SLOT_SHOWLINK_STATUS ?? {});
      ch.showLink = link.linked;
      ch.showLinkDetail = link;
      ch.commandStatus = {
        encryption: values.ENCRYPTION_STATUS ?? null,
        interference: values.INTERFERENCE_STATUS ?? null,
        unregisteredTx: values.UNREGISTERED_TX_STATUS ?? null,
      };
    }
    if (this.live) this.#emitAll();
  }

  /**
   * A channel's status flags: the control port's words where it is connected, else the same
   * answers from the session's own interference and encryption-error properties.
   */
  #statusOf(c) {
    const fromPort = c.commandStatus ?? {};
    const interference = fromPort.interference ?? (c.interference == null ? null : ['Moderate', 'Critical'].includes(c.interference) ? 'DETECTED' : 'NONE');
    const encryption = fromPort.encryption ?? (c.encryptionError == null ? null : c.encryptionError ? 'ERROR' : 'OK');
    const unregisteredTx = fromPort.unregisteredTx ?? null;
    // ShowLink serves Axient Digital transmitters only: an ANX4 in a ULX-D mode has none, and the card hides its cell
    const axientMode = axientModeOf({ anx4: this.anx4, transmissionMode: this.state.device?.transmissionMode });
    if (interference == null && encryption == null && unregisteredTx == null && axientMode == null) return undefined;
    // `interferenceOn` lights the card's lamp (a meter reads a number or a boolean, not the word)
    return { encryption, interference, unregisteredTx, interferenceOn: interference === 'DETECTED', axientMode };
  }

  /**
   * The transmitter on a channel: the control port's record where it is connected, else the same
   * picture from the session's own transmitter bank.
   */
  #transmitterOf(c) {
    if (c.tx?.present) {
      return { present: true, model: c.tx.model ?? c.txModel ?? null, serial: c.txSerial ?? null, deviceId: c.tx.deviceId ?? c.txName ?? null, name: c.tx.deviceId ?? c.txName ?? null, powerMw: c.tx.powerMw ?? c.txPowerMw ?? null, muteMode: c.tx.muteMode, talkSwitch: c.tx.talkSwitch, lock: c.tx.lock, batteryType: c.tx.batteryType, rfPower: c.txRfPower ?? null, gainDb: c.txGainDb ?? null };
    }
    if (c.tx === undefined && c.txModel === undefined && c.txSerial === undefined && c.txName === undefined) return undefined;
    const present = !!(c.txModel || c.txSerial || c.txName);
    return {
      present,
      model: c.txModel ?? null,
      serial: c.txSerial ?? null,
      deviceId: c.txName ?? null,
      name: c.txName ?? null,
      powerMw: c.txPowerMw ?? null,
      muteMode: c.txMuteMode == null ? null : c.txMuteMode ? 'ON' : 'OFF',
      talkSwitch: c.txTalkSwitch ?? null,
      lock: c.txLock ?? null,
      batteryType: c.txBatteryType ?? null,
      rfPower: c.txRfPower ?? null,
      gainDb: c.txGainDb ?? null,
    };
  }

  /** The battery of the transmitter on a channel, from the control port where connected, else the bank. */
  #batteryOf(c) {
    if (isNum(c.tx?.batteryPercent)) return { percent: c.tx.batteryPercent, ...(isNum(c.tx.batteryMinutes) ? { lifetimeInMinutes: c.tx.batteryMinutes } : {}) };
    if (isNum(c.txBattery)) return { percent: c.txBattery, ...(isNum(c.txBatteryMinutes) ? { lifetimeInMinutes: c.txBatteryMinutes } : {}) };
    // a transmitter on primary cells reports no charge, only the five bars its own display shows:
    // a bar gauge, low at the last bar, as the receiver's display words it
    const bars = isNum(c.tx?.batteryBars) ? c.tx.batteryBars : c.txBatteryBars;
    if (isNum(bars) && bars >= 0 && bars <= TX_BATTERY_BARS) return { bars, barCount: TX_BATTERY_BARS, low: bars <= 1 };
    return undefined;
  }

  /** The unit's own faults, as device notices: heat, fans, antenna power, RF overload. */
  #reportUnitConditions() {
    const dev = this.state.device;
    this.#setCondition('over-temperature', dev.overTemperature === true ? { severity: 'warning', message: `The unit reports over-temperature${isNum(dev.temperatureC) ? ` (${dev.temperatureC} °C)` : ''}.` } : null);
    this.#setCondition('service-fans', dev.serviceFans === true ? { severity: 'warning', message: 'The unit asks for its fans to be serviced.' } : null);
    const faulted = ['A', 'B', 'C', 'D'].filter((a) => dev[`antennaFault${a}`] === true);
    this.#setCondition('antenna-power-fault', faulted.length ? { severity: 'warning', message: `Antenna power fault on antenna ${faulted.join(', ')}: check the antenna and its cable.` } : null);
    const overloaded = ['A', 'B', 'C', 'D'].filter((a) => dev[`rfOverload${a}`] === true);
    this.#setCondition('rf-overload', overloaded.length ? { severity: 'warning', message: `RF overload at antenna ${overloaded.join(', ')}: the signal reaching the receiver is too strong.` } : null);
  }

  /** The unit's own alarms, as device notices: interference, an unregistered transmitter, an encryption mismatch. */
  #reportStatusConditions() {
    const list = (pick) => Array.from({ length: this.channels }, (_, i) => i + 1).filter((c) => pick(this.#statusOf(this.state.channels[c] ?? {}) ?? {}));
    const say = (chs) => `channel${chs.length > 1 ? 's' : ''} ${chs.join(', ')}`;
    const interference = list((s) => s.interference === 'DETECTED');
    this.#setCondition('interference', interference.length ? { severity: 'warning', message: `Interference detected on ${say(interference)}.` } : null);
    const unregistered = list((s) => s.unregisteredTx === 'ERROR');
    this.#setCondition('unregistered-transmitter', unregistered.length ? { severity: 'warning', message: `An unregistered transmitter is on ${say(unregistered)}.` } : null);
    const mismatch = list((s) => s.encryption === 'ERROR');
    this.#setCondition('encryption-mismatch', mismatch.length ? { severity: 'warning', message: `Encryption mismatch on ${say(mismatch)}: the transmitter needs an IR sync.` } : null);
  }

  #expectRestart(message = 'HD mode changed: the receiver is restarting itself and its transmitters are unpaired. It is back in about half a minute; IR-sync the transmitters again afterwards.') {
    this.restartExpectedUntil = Date.now() + RESTART_WINDOW_MS;
    this.#setCondition('restarting', { severity: 'info', message });
  }

  /** A frequency as the unit will hold it: on its raster, inside the channel's tunable range when that is known. */
  #tunable(channelIndex, mhz) {
    const ch = this.state.channels[channelIndex] ?? {};
    const dev = this.state.device;
    const lo = (this.anx4 ? ch.bandLowKhz : dev.scanStartKhz) ?? FREQ_MIN_KHZ;
    const hi = (this.anx4 ? ch.bandHighKhz : dev.scanStopKhz) ?? FREQ_MAX_KHZ;
    return khzToMhz(quantizeKhz(clampKhz(mhzToKhz(mhz), lo, hi)));
  }

  /** The session dropped: the restart that follows an HD mode change, which is ridden out, or a fault. */
  #lost(unit, err) {
    if (this.closed || unit !== this.unit) return;
    if (Date.now() > this.restartExpectedUntil) {
      this.#unexpectedLoss(err);
      return;
    }
    this.log('info', `the unit dropped the session (${err.message}); waiting for it to restart`);
    // a drop that lands while a reconnect is in progress means that session is dead too: go round again
    this.reconnectWanted = true;
    this.reconnecting ??= (async () => {
      while (this.reconnectWanted && !this.closed) {
        this.reconnectWanted = false;
        await this.#reconnect();
      }
      // the unit is fully back (or given up on): a drop from here on is not the restart
      this.restartExpectedUntil = 0;
    })()
      .catch((err) => this.#fatal(err))
      .finally(() => {
        this.reconnecting = null;
      });
  }

  async #reconnect() {
    this.live = false;
    this.onState?.('connection', { connected: false, since: new Date().toISOString() });
    const old = this.unit;
    this.unit = null;
    await old?.close();
    // the window the HD write opened holds until the unit is fully back: a drop while the state is being
    // re-read (the unit going down once more, or a join that landed as it went) is ridden out too, and
    // the window is not reopened by it, so a unit that never settles is still given up on
    const deadline = this.restartExpectedUntil;
    while (!this.closed) {
      const unit = await this.#newUnit({ fromAdvert: true });
      try {
        await unit.connect();
      } catch (err) {
        await unit.close();
        if (Date.now() > deadline) {
          this.#unexpectedLoss(new Error(`the unit did not come back after restarting: ${err.message}`));
          return;
        }
        await delay(RECONNECT_GAP_MS);
        continue;
      }
      if (this.closed) {
        await unit.close();
        return;
      }
      this.unit = unit;
      try {
        await this.#refresh({ initial: true });
        if (!unit.connected || this.reconnectWanted) throw new Error('the unit dropped the session again');
        this.live = true;
        await unit.subscribeAll();
      } catch (err) {
        // the session died while it was being rebuilt (a second restart): the loop goes round again
        this.log('info', `the rebuilt session was lost (${err.message})`);
        if (Date.now() > deadline) {
          this.#unexpectedLoss(new Error(`the unit did not settle after restarting: ${err.message}`));
          return;
        }
        this.reconnectWanted = true;
        return;
      }
      if (unit !== this.unit) return; // replaced meanwhile
      // only now is the unit fully back: state read, every property subscribed, the command side reopened
      await this.#closeCommands();
      await this.#openCommands();
      this.onState?.('connection', { connected: true, since: new Date().toISOString() });
      this.#setCondition('restarting', null);
      this.log('info', 'the unit is back after restarting');
      return;
    }
  }

  // -- state ----------------------------------------------------------------------

  async #refresh({ initial = false } = {}) {
    if (this.refreshing) return this.refreshing;
    const unit = this.unit;
    if (!unit?.connected) return null;
    this.refreshing = (async () => {
      const all = await unit.readAll();
      if (this.closed || unit !== this.unit) return;
      const answered = Object.keys(all.device).length + Object.values(all.channels).reduce((n, c) => n + Object.keys(c).length, 0);
      if (answered === 0) {
        const err = new Error(`the AD4Q at ${this.host} stopped answering`);
        // on a session's first read the open (or the rebuild) fails; later it is a loss like a dropped
        // session, ridden out inside a restart window and counted towards the stand-down outside one
        if (initial) throw err;
        this.#lost(unit, err);
        return;
      }
      Object.assign(this.state.device, all.device);
      for (const [n, props] of Object.entries(all.channels)) {
        const { links, ...rest } = props;
        Object.assign((this.state.channels[n] ??= {}), rest);
        if (links) this.links[n] = links;
      }
      this.#emitAll();
      if (initial) this.log('info', `${this.state.device.name ?? this.host}: ${answered} properties read`);
    })().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  /** A property the unit pushed: someone changed it on the panel or from another controller. */
  #onChange({ channel, key, value }) {
    if (this.closed || !this.live) return;
    if (channel != null && METER_KEYS[key]) {
      // the live meters go out as one reading per channel (each antenna in dBm, audio in dBFS),
      // each carrying every field heard so far, so a patch is always a consistent sample. Antennas
      // C and D are shown only while the channel receives on all four
      const field = METER_KEYS[key];
      if (QUAD_METER_FIELDS.includes(field) && !this.#quadversity(channel)) return;
      const reading = (this.meters[channel] ??= {});
      let changed = false;
      if (field === 'qual') changed = this.#setQuality(channel, reading, value);
      else reading[field] = value;
      this.onState?.('meters', { timestamp: Date.now(), channels: { [channel]: { ...reading } } });
      if (changed) this.#emitAll();
      return;
    }
    if (key === 'rosterId' || key === 'rosterGuid' || key === 'rosterName') {
      this.#onRoster(channel, key, value);
      return;
    }
    if (key === 'link' || key === 'linkCount') {
      // a slot's online flag or the count is pushed; the slot's id and name are not, so a change is
      // followed by a read of that channel's slots
      if (key === 'link') Object.assign(((this.links[channel] ??= {})[value.slot] ??= { slot: value.slot }), value);
      this.#refreshLinks(channel);
      this.#emitAll();
      return;
    }
    if (channel == null) this.state.device[key] = value;
    else (this.state.channels[channel] ??= {})[key] = value;
    this.#emitAll();
  }

  /** A roster slot filled: that is a transmitter being synced to the channel. */
  #onRoster(channel, key, value) {
    if (!value) return;
    const slot = ((this.roster[channel] ??= {})[value.slot] ??= {});
    if (key === 'rosterId') slot.serial = value.serial;
    else if (key === 'rosterName') slot.name = value.name;
    else {
      slot.guid = value.guid;
      slot.model = value.model;
    }
    (this.state.channels[channel] ??= {}).lastSync = {
      slot: value.slot,
      serial: slot.serial ?? null,
      model: slot.model ?? null,
      name: slot.name ?? null,
    };
    this.#emitAll();
  }

  /** The preferred access point id's choices, by name, from the access points the browse has heard; null when the unit has no such setting. */
  async #accessPointChoices() {
    if (!this.unit?.showLinkPreference) return null;
    const points = isSimulatedDevice(this.device) ? simulatedRoster() : accessPointRoster(this.pluginConfig);
    await points.refresh().catch((err) => this.log('info', `access points: ${err.message}`));
    return points.value(Object.values(this.state.channels ?? {}).map((c) => c.remotePreferredId));
  }

  #channelMap(pick) {
    const channels = {};
    for (const [n, ch] of Object.entries(this.state.channels)) {
      const v = pick(ch, Number(n));
      if (v !== undefined && v !== null) channels[n] = v;
    }
    return Object.keys(channels).length ? { channels } : null;
  }

  /** Every key, from the cache; the shell drops the ones that did not change. */
  #emitAll() {
    const emit = (key, value) => {
      if (value != null) this.onState?.(key, value);
    };
    const dev = this.state.device;
    if (dev.name) emit('deviceName', dev.name);
    emit('channelName', this.#channelMap((c) => c.name));
    // the even half of a combining pair shows the leader's second frequency, as the host's merged card expects
    emit('frequency', this.#channelMap((c, n) => {
      const leader = this.#fdLeaderOf(n);
      return leader ? (this.state.channels[leader].secondaryFrequencyMhz ?? c.frequencyMhz) : c.frequencyMhz;
    }));
    emit('fdMode', this.#channelMap((c) => (c.diversity == null ? undefined : c.diversity === 'Combining' ? FD_COMBINING : 'OFF')));
    this.#pruneQuadMeters();
    emit(KEYS.quadversity, this.#channelMap((c, n) => (this.anx4 ? (c.antenna === undefined && c.activeAntennas === undefined ? undefined : this.#quadversity(n)) : (dev.quadversity == null ? undefined : dev.quadversity === true))));
    emit('mute', this.#channelMap((c) => c.muted));
    emit('gain', this.#channelMap((c) => c.gainDb));
    emit(KEYS.toneLevel, this.#channelMap((c) => (c.toneLevelDb == null ? undefined : toneLevelDb(c.toneLevelDb) ?? 'Off')));
    emit(KEYS.toneFreq, this.#channelMap((c) => c.toneFreqHz));
    emit(KEYS.peakHold, this.#channelMap((c) => c.peakHold));
    emit(KEYS.toneGen, this.#channelMap((c) => (c.toneLevelDb == null ? undefined : toneLevelDb(c.toneLevelDb) != null)));
    // a channel out of frequency diversity has no second frequency: published as null, not left out
    emit(KEYS.secondaryFrequency, this.#channelMap((c) => (c.secondaryFrequencyMhz === undefined ? undefined : c.secondaryFrequencyMhz)));
    emit(KEYS.diversity, this.#channelMap((c) => c.diversity));
    emit(KEYS.diversityCode, this.#channelMap((c, n) => {
      const mode = this.#fdLeaderOf(n) ? 'Combining' : c.diversity;
      return mode == null ? undefined : { Off: 'Off', Selection: 'FD-S', Combining: 'FD-C' }[mode] ?? mode;
    }));
    // as the unit's own display words it ("Q 5"); no transmitter received is an explicit blank, since a
    // value left out would keep the last one on the host
    emit(KEYS.quality, this.#channelMap((c) => (c.quality === undefined ? undefined : c.quality == null ? '' : `Q ${c.quality}`)));
    // the ShowLink link quality of the linked transmitter, from the control port's slots; blank while none is linked
    emit(KEYS.showLinkStatus, this.#channelMap((c) => (c.showLinkDetail?.quality == null ? '' : `SL ${c.showLinkDetail.quality}`)));
    if (this.unit?.showLinkPreference) emit(KEYS.showLinkPreference, this.#channelMap((c) => (c.remotePreferredId == null && c.remoteAccessMode == null ? undefined : { preferredId: c.remotePreferredId ?? undefined, accessMode: c.remoteAccessMode ?? undefined })));
    if (this.unit?.features?.measurementMode && !this.anx4) emit(KEYS.measurementMode, this.#channelMap((c) => c.measurementMode));
    if (this.unit?.features?.linkBrowse) emit(KEYS.linkBrowse, this.#channelMap((c) => (c.browseStatus == null ? undefined : { command: LINK_BROWSE.ready, status: browseText(c) })));
    emit(KEYS.overloadHold, this.#channelMap((c) => c.overloadHold));
    emit(KEYS.interferenceAvoidance, this.#channelMap((c) => c.interferenceAvoidance));
    emit(KEYS.interferenceSensitivity, this.#channelMap((c) => c.interferenceSensitivity));
    emit(KEYS.unregisteredTx, this.#channelMap((c) => c.unregisteredTx));
    emit(KEYS.rfPower, this.#channelMap((c) => c.syncRfPower));
    emit(KEYS.encryption, this.#channelMap((c) => c.encryption));
    emit(KEYS.talk, this.#channelMap((c) => c.talk));
    emit(KEYS.transmitter, this.#channelMap((c) => this.#transmitterOf(c)));
    emit(KEYS.showLink, this.#channelMap((c, n) => {
      const links = this.#linksOf(n);
      const linked = this.#showLink(n);
      if (!c.showLinkDetail && !this.links[n]) return undefined;
      const d = c.showLinkDetail;
      return {
        linked: linked === true,
        quality: d?.quality ?? null,
        percent: d?.quality == null ? 0 : d.quality * 20,
        // the port knows the slots it was asked about; the session's picture fills in what it lacks
        activeSlots: d?.activeSlots?.length ? d.activeSlots : links.filter((l) => l.online === true).map((l) => l.slot),
        registered: Math.max(d?.registered ?? 0, links.length),
        // the session's own picture: every linked transmitter, online or not, by name
        transmitters: links.map((l) => ({ name: l.name ?? null, online: l.online ?? null })),
        // each of the eight slots as the settings rows word it: model and name, then online or offline
        slots: Object.fromEntries(Array.from({ length: ROSTER_SLOTS }, (_, i) => [String(i + 1), this.#slotText(n, i + 1)])),
      };
    }));
    emit(KEYS.status, this.#channelMap((c) => this.#statusOf(c)));
    emit(KEYS.sync, this.#channelMap((c) => Object.fromEntries(SYNC_IDS.map((id) => [id, c[id] ?? null]))));
    // channel maps merge on the host, so a value that is gone is published as null, not left out
    emit(KEYS.band, this.#channelMap((c) => (this.anx4 ? c.band ?? null : dev.band === undefined ? undefined : dev.band ?? null)));
    emit(KEYS.fdAudioEval, this.#channelMap((c) => c.fdAudioEval));
    if (!this.anx4) {
      emit(KEYS.danteName, this.#channelMap((c) => c.danteName));
      emit(KEYS.danteMute, this.#channelMap((c) => c.danteMuted));
    }
    if (this.anx4) {
      emit(KEYS.antenna, this.#channelMap((c) => c.antenna ?? null));
      emit(KEYS.activeAntennas, this.#channelMap((c) => c.activeAntennas ?? null));
    }
    // the host's receiver tile reads these standard keys: the transmitter's power (255 = none, which
    // also hides the battery), the unit's mode/band/encryption, and interference on the RF meters
    emit('transmitterInfo', this.#channelMap((c) => {
      const tx = this.#transmitterOf(c);
      return tx === undefined ? undefined : { powerLevel: isNum(tx.powerMw) ? tx.powerMw : 255 };
    }));
    emit('channelStatus', this.#channelMap((c) => {
      const status = this.#statusOf(c);
      return status ? { rfIntDet: status.interference === 'DETECTED' ? 'CRITICAL' : 'NONE' } : undefined;
    }));
    // an ANX4 has no unit-wide band: show the channels' when they agree, else list them
    const channelBands = [...new Set(Object.values(this.state.channels).map((c) => c.band).filter(Boolean))];
    const unitBand = dev.band ?? (channelBands.length ? channelBands.join(', ') : undefined);
    {
      // `model` is what the host's views pick a card by. While every channel receives on two antennas
      // the unit is reported as an AD4Q, so the host draws its own Axient card (quality dots, the
      // transmitter, encryption, gain); once a channel receives on four, the product's catalog id
      // brings the plugin's own card, the only one with four RF meters
      emit('deviceProperties', {
        model: this.#anyQuadversity() ? (this.device?.product ?? PRODUCT) : NATIVE_CARD_MODEL,
        rfBand: unitBand ?? null,
        transmissionMode: dev.transmissionMode ? (/High Density/.test(dev.transmissionMode) ? 'HIGH_DENSITY' : 'STANDARD') : dev.hdMode == null ? null : dev.hdMode ? 'HIGH_DENSITY' : 'STANDARD',
        encryptionMode: this.state.channels[1]?.encryption == null ? null : this.state.channels[1].encryption === 'On' ? 'ON' : 'OFF',
      });
    }
    emit(KEYS.lastSync, this.#channelMap((c) => c.lastSync));
    emit(KEYS.unlink, { channels: Object.fromEntries(Array.from({ length: this.channels }, (_, i) => [i + 1, 'None'])) });
    // the transmitter's battery: percent and runtime from the control port, else from the session's bank
    const battery = this.#channelMap((c) => this.#batteryOf(c));
    if (battery) emit('battery', { timestamp: Date.now(), channels: battery.channels });
    this.#reportStatusConditions();
    this.#reportUnitConditions();
    this.#reportLock();
    this.#reportAlerts();
    emit(KEYS.unit, {
      fanMode: fanModeOf(dev.fanAlwaysOn),
      model: dev.model,
      serial: dev.serial,
      firmware: dev.firmware,
      temperatureC: dev.temperatureC,
      brightness: dev.brightness,
      band: unitBand,
      hdMode: dev.hdMode,
      transmissionMode: dev.transmissionMode,
      antennas: [dev.antennaA, dev.antennaB, dev.antennaC, dev.antennaD].filter(Boolean).join(', ') || undefined,
      quadversity: dev.quadversity == null ? undefined : dev.quadversity ? 'On' : 'Off',
      antennaBias: dev.antennaBias,
      // ANX4: each antenna pair's band and tuning range, as "470.000–608.304 MHz"
      ...Object.fromEntries(ENGINES.flatMap(({ pair }) => {
        const e = dev.engines?.[pair];
        if (!e) return [];
        const range = e.lowKhz != null && e.highKhz != null ? `${khzToMhz(e.lowKhz).toFixed(3)}–${khzToMhz(e.highKhz).toFixed(3)} MHz` : null;
        return [[`antennaBand${pair}`, e.band], [`tuningStart${pair}`, e.lowKhz == null ? null : khzToMhz(e.lowKhz)], [`tuningRange${pair}`, range]];
      })),
      headphoneSource: dev.headphoneMode,
      headphoneChannel: dev.headphoneChannel,
      headphoneLimiter: dev.headphoneLimiterDb,
      tvFormat: dev.tvFormat,
      displaySleep: dev.displaySleep,
      displayInvert: dev.displayInvert,
      screenTheme: dev.screenTheme,
      danteDeviceName: dev.danteName,
      encryption: this.state.channels[1]?.encryption,
      [SHOWLINK_LOCK]: this.settings[SHOWLINK_LOCK] === true,
      powerLock: dev.powerLock,
      panelLock: dev.panelLock,
    });
  }

  // -- PropertyControl --------------------------------------------------------------

  setProperty(command) {
    // one write at a time: the unit's receive buffer is small
    const run = this.writes.then(() => this.#setProperty(command));
    this.writes = run.catch(() => {});
    return run;
  }

  /** Re-read one channel's ShowLink slots, shortly after a change to them and once for a burst. */
  #refreshLinks(channel) {
    this.linkRefreshes ??= new Map();
    if (this.linkRefreshes.has(channel)) return;
    const timer = setTimeout(async () => {
      this.linkRefreshes.delete(channel);
      const unit = this.unit;
      if (this.closed || !unit?.connected) return;
      try {
        const got = await unit.readLinks(channel);
        if (this.closed || unit !== this.unit) return;
        this.links[channel] = got;
        this.#emitAll();
      } catch (err) {
        this.log('debug', `ShowLink slots of channel ${channel}: ${err.message}`);
      }
    }, LINK_SETTLE_MS);
    timer.unref?.();
    this.linkRefreshes.set(channel, timer);
  }

  /** Whether any channel receives on four antennas, which decides which card the host draws. */
  #anyQuadversity() {
    return Array.from({ length: this.channels }, (_, i) => i + 1).some((c) => this.#quadversity(c));
  }

  /**
   * Whether a channel receives on four antennas: the AD4Q's unit-wide Quadversity, or an ANX4
   * channel whose antenna selection is Quadversity (or that reports all four antennas in use).
   */
  #quadversity(channelIndex) {
    if (!this.anx4) return this.state.device.quadversity === true;
    const ch = this.state.channels[channelIndex] ?? {};
    return ch.antenna === 'Quad' || ch.activeAntennas === 'ABCD';
  }

  /**
   * In frequency diversity combining an odd channel and the next form one pair: the host draws them
   * as one card, and the even channel's frequency is the leader's second frequency. The leader of
   * `channelIndex` when it is the even half of such a pair, else null.
   */
  #fdLeaderOf(channelIndex) {
    if (channelIndex % 2 !== 0) return null;
    const leader = channelIndex - 1;
    return this.state.channels[leader]?.diversity === 'Combining' ? leader : null;
  }

  /** Drop antennas C and D from a channel's meter picture once it no longer receives on four. */
  #pruneQuadMeters() {
    for (const [n, reading] of Object.entries(this.meters)) {
      if (this.#quadversity(Number(n))) continue;
      if (!QUAD_METER_FIELDS.some((f) => f in reading)) continue;
      for (const f of QUAD_METER_FIELDS) delete reading[f];
      if (this.live) this.onState?.('meters', { timestamp: Date.now(), channels: { [n]: { ...reading } } });
    }
  }

  /** The ShowLink slots of a channel the session has read, as a list. */
  #linksOf(channelIndex) {
    return Object.values(this.links[channelIndex] ?? {}).filter((l) => l?.cid);
  }

  /**
   * A ShowLink slot in words: the transmitter's model (from the control port) and name (from the
   * session), then whether it is online; empty for an empty slot. The session's online flag wins;
   * the port's slot status stands in where the session has not said.
   */
  #slotText(channelIndex, slot) {
    const link = this.links[channelIndex]?.[slot];
    const port = this.commandSlots[channelIndex] ?? {};
    const model = port.SLOT_TX_MODEL?.[slot];
    const status = port.SLOT_STATUS?.[slot];
    const who = [model && model !== 'UNKNOWN' ? model : null, link?.cid ? link.name ?? null : null].filter(Boolean).join(' ');
    if (!who && !(status && status !== 'EMPTY')) return '';
    const online = link?.cid && typeof link.online === 'boolean' ? link.online : status === 'LINKED.ACTIVE' ? true : status?.startsWith('LINKED') ? false : null;
    return [who || 'Transmitter', online == null ? null : online ? 'online' : 'offline'].filter(Boolean).join(' \u00b7 ');
  }

  /**
   * ShowLink on a channel: `true` when a linked transmitter is online over ShowLink, `false` when
   * not, `null` while unknown. The control port's slots where it is connected (a slot LINKED.ACTIVE),
   * else the session's own link slots.
   */
  #showLink(channelIndex) {
    const ch = this.state.channels[channelIndex] ?? {};
    const port = ch.showLinkDetail && typeof ch.showLink === 'boolean' ? ch.showLink : null;
    const session = this.links[channelIndex] ? this.#linksOf(channelIndex).some((l) => l.online === true) : null;
    if (port === true || session === true) return true;
    return port === null && session === null ? null : false;
  }

  /** The lock holds `propertyId` on a channel whose transmitter has no ShowLink. */
  #assertShowLink(propertyId, channelIndex) {
    if (this.settings[SHOWLINK_LOCK] !== true || !LOCKED_PROPERTIES.includes(propertyId)) return;
    if (this.#showLink(channelIndex) === true) return;
    throw new HttpError(
      409,
      'showlink_required',
      `${propertyId} changes on channel ${channelIndex} are blocked until a transmitter is online over ShowLink ("Require ShowLink for changes" is on for this device)`
    );
  }

  /** While the lock is on, say which channels it is holding, so a refused change is no surprise. */
  #reportLock() {
    const held = this.settings[SHOWLINK_LOCK] === true
      ? Array.from({ length: this.channels }, (_, i) => i + 1).filter((c) => this.#showLink(c) !== true)
      : [];
    this.#setCondition('showlink-required', held.length
      ? { severity: 'info', message: `Frequency and name changes are blocked on channel${held.length > 1 ? 's' : ''} ${held.join(', ')}: no transmitter online over ShowLink. Turn off "Require ShowLink for changes" to allow them.` }
      : null);
  }

  /** The alerts the plugin's settings ask for, as device notices; one that has cleared is withdrawn. */
  #reportAlerts() {
    const unit = this.state.device.name ? `"${this.state.device.name}"` : `The ${this.state.device.model ?? 'receiver'}`;
    const alerts = buildAlerts({ state: this.state, links: this.links, settings: this.alerts, unit });
    const current = new Set(alerts.map((a) => a.id));
    for (const id of this.alertIds) if (!current.has(id)) this.#setCondition(id, null);
    for (const a of alerts) this.#setCondition(a.id, { severity: a.severity, message: a.message });
    this.alertIds = current;
  }

  async #setProperty({ propertyId, channelIndex, value }) {
    const unit = this.unit;
    if (!unit?.connected) throw new HttpError(503, 'device_unavailable', `no live session with the AD4Q at ${this.host}`);

    const channelScoped = new Set([
      'mute', 'gain', 'frequency', 'secondaryFrequency', 'channelName', 'toneLevel', 'toneFrequency',
      'frequencyDiversity', 'overloadHold', 'peakHold', 'interferenceAvoidance', 'interferenceSensitivity', 'unregisteredTransmitter', 'toneGenerator',
      'transmitterPower', 'unlinkTransmitter', 'remotePreferredId', 'remoteAccessMode', 'linkBrowse', 'measurementMode', 'antenna', 'fdAudioLevelEvaluation', 'danteChannelName', 'danteMute',
      ...(this.anx4 ? ['band'] : []), ...SYNC_IDS, ...TALK_BY_PROPERTY.keys(),
    ]);
    if (channelScoped.has(propertyId) && (!Number.isInteger(channelIndex) || channelIndex < 1 || channelIndex > this.channels)) {
      throw new HttpError(400, 'unknown_channel', `${propertyId} is per channel; channelIndex must be 1..${this.channels}`);
    }
    // a setting this model does not offer is not written to it, whatever a stale project asks for
    const notOffered = this.anx4 ? ANX4_LACKS : ANX4_ONLY;
    if (notOffered.has(propertyId)) throw new HttpError(400, 'unknown_property', `No property ${propertyId} on ${this.device?.product ?? PRODUCT}`);

    // Each case settles on a `[scope, key, encoded value]` for the driver, written to `writeChannel`.
    let target;
    let writeChannel = channelIndex;
    switch (propertyId) {
      case 'mute':
      case 'overloadHold':
        if (typeof value !== 'boolean') throw badValue(propertyId, 'true or false');
        target = ['channel', propertyId === 'mute' ? 'muted' : 'overloadHold', value];
        break;
      case 'gain':
        if (!isNum(value)) throw badValue(propertyId, 'a number in dB');
        target = ['channel', 'gainDb', clamp(Math.round(value), GAIN_MIN_DB, GAIN_MAX_DB)];
        break;
      case 'identify': {
        // the unit's own flash; a channel index flashes that channel's display. The control port's command
        // where it is connected, else the session's own action
        const which = Number.isInteger(channelIndex) && channelIndex >= 1 && channelIndex <= this.channels ? channelIndex : null;
        try {
          if (this.commands?.connected) await this.commands.identify(which);
          else await unit.identify(which);
        } catch (err) {
          throw new HttpError(503, 'device_unavailable', err.message);
        }
        return null;
      }
      case SHOWLINK_LOCK:
      case SHOWLINK_LOCK_OLD:
        if (typeof value !== 'boolean') throw badValue(propertyId, 'true or false');
        this.settings = saveDeviceSettings(this.device.id, { [SHOWLINK_LOCK]: value });
        this.#emitAll();
        return null;
      case 'frequency': {
        this.#assertShowLink(propertyId, channelIndex);
        if (!isNum(value)) throw badValue(propertyId, 'a number in MHz');
        // the even half of a combining pair has no frequency of its own: the write goes to the leader's second
        const leader = this.#fdLeaderOf(channelIndex);
        if (leader) {
          writeChannel = leader;
          target = ['channel', 'secondaryFrequencyMhz', this.#tunable(leader, value)];
        } else target = ['channel', 'frequencyMhz', this.#tunable(channelIndex, value)];
        break;
      }
      case 'secondaryFrequency':
        this.#assertShowLink(propertyId, channelIndex);
        if (!isNum(value)) throw badValue(propertyId, 'a number in MHz');
        target = ['channel', 'secondaryFrequencyMhz', this.#tunable(channelIndex, value)];
        break;
      case 'peakHold':
        if (typeof value !== 'boolean') throw badValue(propertyId, 'true or false');
        target = ['channel', 'peakHold', value];
        break;
      case 'channelName':
        this.#assertShowLink(propertyId, channelIndex);
        if (typeof value !== 'string') throw badValue(propertyId, 'text');
        target = ['channel', 'name', asciiName(value, CHANNEL_NAME_MAX)];
        break;
      case 'toneLevel': {
        if (value === 'Off' || value === null) target = ['channel', 'toneLevelDb', null];
        else {
          const level = Number(value);
          if (!TONE_LEVELS_DB.includes(level)) throw badValue(propertyId, `Off or one of ${TONE_LEVELS_DB.join(', ')} dB`);
          target = ['channel', 'toneLevelDb', level];
        }
        break;
      }
      case 'toneGenerator':
        if (!this.quickToggles) throw new HttpError(400, 'unknown_property', 'the quick toggles are turned off in the plugin settings');
        if (typeof value !== 'boolean') throw badValue(propertyId, 'true or false');
        target = ['channel', 'toneLevelDb', value ? QUICK_TONE_DB : null];
        break;
      case 'toneFrequency': {
        const hz = Number(value);
        if (!Number.isFinite(hz)) throw badValue(propertyId, `one of ${TONE_FREQS_HZ.join(', ')} Hz`);
        target = ['channel', 'toneFreqHz', nearestToneFreq(hz)];
        break;
      }
      case 'frequencyDiversity': {
        const mode = oneOf(value, DIVERSITY_MODES);
        if (!mode) throw badValue(propertyId, `one of ${DIVERSITY_MODES.join(', ')}`);
        target = ['channel', 'diversity', mode];
        break;
      }
      case 'interferenceAvoidance': {
        const mode = oneOf(value, IA_MODES);
        if (!mode) throw badValue(propertyId, `one of ${IA_MODES.join(', ')}`);
        target = ['channel', 'interferenceAvoidance', mode];
        break;
      }
      case 'interferenceSensitivity': {
        const mode = oneOf(value, INTERFERENCE_SENSITIVITIES);
        if (!mode) throw badValue(propertyId, `one of ${INTERFERENCE_SENSITIVITIES.join(', ')}`);
        target = ['channel', 'interferenceSensitivity', mode];
        break;
      }
      case 'unregisteredTransmitter': {
        // the unit's own words, and the plugin's earlier ones (Allow, Block) for projects that hold them
        const action = oneOf(value, UNREGISTERED_ACTIONS) ?? oneOf(value, ['Allow', 'Warning', 'Block']);
        if (!action) throw badValue(propertyId, `one of ${UNREGISTERED_ACTIONS.join(', ')}`);
        target = ['channel', 'unregisteredTx', action];
        break;
      }
      case 'remotePreferredId':
      case 'remoteAccessMode': {
        if (!unit.showLinkPreference) throw new HttpError(400, 'unknown_property', `this unit's firmware has no ${propertyId}`);
        if (propertyId === 'remotePreferredId') {
          if (!Number.isInteger(value) || value < 0 || value > PREFERRED_ID_MAX) throw badValue(propertyId, `a whole number 0..${PREFERRED_ID_MAX}`);
          target = ['channel', 'remotePreferredId', value];
        } else {
          const mode = oneOf(value, ACCESS_MODES);
          if (!mode) throw badValue(propertyId, `one of ${ACCESS_MODES.join(', ')}`);
          target = ['channel', 'remoteAccessMode', mode];
        }
        break;
      }
      case 'deviceName': {
        if (typeof value !== 'string') throw badValue(propertyId, 'text');
        const name = asciiName(value, deviceNameMax(this.anx4));
        if (!name) throw badValue(propertyId, 'at least one character');
        target = ['device', 'name', name];
        break;
      }
      case 'brightness': {
        const mode = oneOf(value, BRIGHTNESS_MODES) ?? oneOf(value, ['Med', 'Hi']);
        if (!mode) throw badValue(propertyId, `one of ${BRIGHTNESS_MODES.join(', ')}`);
        target = ['device', 'brightness', mode];
        break;
      }
      case 'transmissionMode': {
        const mode = oneOf(value, TRANSMISSION_MODES);
        if (!mode) throw badValue(propertyId, `one of ${TRANSMISSION_MODES.join(', ')}`);
        target = ['transmissionMode', 'transmissionMode', mode];
        break;
      }
      case 'fanMode': {
        const mode = oneOf(value, FAN_MODES);
        if (!mode) throw badValue(propertyId, `one of ${FAN_MODES.join(', ')}`);
        target = ['device', 'fanAlwaysOn', mode === FAN_MODES[1]];
        break;
      }
      case 'powerLock':
      case 'panelLock':
        if (typeof value !== 'boolean') throw badValue(propertyId, 'true or false');
        target = ['device', propertyId, value];
        break;
      case 'syncRfPower': case 'syncBodypackPad': case 'syncBodypackOffset': case 'syncHandheldOffset': case 'syncPlugOnPhantom':
      case 'syncPlugOnPad': case 'syncPlugOnOffset': case 'syncPlugOnHpf': case 'syncPolarity': case 'syncMuteMode':
      case 'syncLocks': case 'syncBattery': case 'syncCustomGroups': {
        const label = oneOf(value, syncOptions(propertyId));
        if (!label) throw badValue(propertyId, `one of ${syncOptions(propertyId).join(', ')}`);
        target = ['channel', propertyId, label];
        break;
      }
      case 'antenna': {
        // the four-antenna mode by its full name too
        const pair = oneOf(value, ANTENNA_SELECTIONS) ?? (/^quadversity$/i.test(String(value).trim()) ? 'Quad' : undefined);
        if (!pair) throw badValue(propertyId, `one of ${ANTENNA_SELECTIONS.join(', ')}`);
        target = ['antenna', 'antenna', pair];
        break;
      }
      case 'transmitterPower': {
        const mode = oneOf(value, RF_POWER_MODES);
        if (!mode) throw badValue(propertyId, `one of ${RF_POWER_MODES.join(', ')}`);
        target = ['channel', 'syncRfPower', mode];
        break;
      }
      case 'unlinkTransmitter': {
        const slot = oneOf(value, SLOT_OPTIONS);
        if (!slot) throw badValue(propertyId, `one of ${SLOT_OPTIONS.join(', ')}`);
        target = slot === 'None' ? null : ['unlink', null, Number(slot.slice(5))];
        if (!target) return; // resting position: nothing to do
        break;
      }
      case 'highDensityMode':
        if (typeof value !== 'boolean') throw badValue(propertyId, 'true or false');
        target = ['device', 'hdMode', value];
        break;
      case 'quadversity':
        // the unit refuses this write over the network (SET_FAIL reason 4) and the panel toggle restarts it
        throw new HttpError(400, 'read_only', 'Quadversity can only be switched on the unit\'s front panel; the receiver refuses it over the network');
      case 'band': {
        if (this.anx4) {
          // the channel's own band, a plain string the unit takes live. In a ULX-D mode the object
          // holds the antenna pair instead, so a band means nothing there
          if (/^ULX-D/i.test(String(this.state.device.transmissionMode ?? ''))) throw new HttpError(400, 'read_only', 'the band is per channel only in an Axient Digital mode');
          const band = bandNamed(ANX4_BANDS, value);
          if (!band) throw badValue(propertyId, `one of ${ANX4_BANDS.join(', ')}`);
          target = ['channel', 'band', band];
          break;
        }
        const bands = BANDS_BY_RANGE[rangeOf(this.state.device.model)];
        if (!bands) throw new HttpError(400, 'read_only', 'the band of this unit\'s frequency range is not changeable from this plugin yet');
        const band = bandNamed(bands, value);
        if (!band) throw badValue(propertyId, `one of ${bands.join(', ')}`);
        target = ['device', 'band', band];
        break;
      }
      case 'antennaBandAB':
      case 'antennaBandCD': {
        const band = bandNamed(ANX4_BANDS, value);
        if (!band) throw badValue(propertyId, `one of ${ANX4_BANDS.join(', ')}`);
        target = ['engine', propertyId.slice(-2), { band }];
        break;
      }
      case 'tuningStartAB':
      case 'tuningStartCD': {
        if (!isNum(value)) throw badValue(propertyId, 'a number in MHz');
        const khz = clamp(quantizeKhz(mhzToKhz(value)), ANX4_TUNE_MIN_KHZ, ANX4_TUNE_MAX_KHZ);
        target = ['engine', propertyId.slice(-2), { lowKhz: khz }];
        break;
      }
      case 'fdAudioLevelEvaluation':
        if (typeof value !== 'boolean') throw badValue(propertyId, 'true or false');
        target = ['channel', 'fdAudioEval', value];
        break;
      case 'measurementMode':
        if (!unit.features?.measurementMode || this.anx4) throw new HttpError(400, 'unknown_property', `this unit's firmware has no ${propertyId}`);
        if (typeof value !== 'boolean') throw badValue(propertyId, 'true or false');
        target = ['channel', 'measurementMode', value];
        break;
      case 'linkBrowse': {
        if (!unit.features?.linkBrowse) throw new HttpError(400, 'unknown_property', `this unit's firmware has no ${propertyId}`);
        const command = oneOf(value, Object.values(LINK_BROWSE));
        if (!command) throw badValue(propertyId, `one of ${Object.values(LINK_BROWSE).join(', ')}`);
        if (command === LINK_BROWSE.ready) return; // resting position: nothing to do
        target = ['browse', command === LINK_BROWSE.go ? 'start' : 'stop', null];
        break;
      }
      case 'danteMute':
        if (typeof value !== 'boolean') throw badValue(propertyId, 'true or false');
        target = ['channel', 'danteMuted', value];
        break;
      case 'danteChannelName': {
        if (typeof value !== 'string') throw badValue(propertyId, 'text');
        const name = asciiName(value, DANTE_CHANNEL_NAME_MAX).replace(/[=.@]/g, '');
        if (!isDanteChannelName(name)) throw badValue(propertyId, 'up to 31 characters, none of = . @');
        target = ['channel', 'danteName', name];
        break;
      }
      case 'danteDeviceName': {
        if (typeof value !== 'string') throw badValue(propertyId, 'text');
        const name = asciiName(value, DANTE_DEVICE_NAME_MAX).replace(/[^a-zA-Z0-9-]/g, '').replace(/^-+|-+$/g, '');
        if (!isDanteDeviceName(name)) throw badValue(propertyId, 'letters, digits and hyphens, up to 31');
        target = ['device', 'danteName', name];
        break;
      }
      case 'headphoneSource': {
        const mode = oneOf(value, HEADPHONE_MODES);
        if (!mode) throw badValue(propertyId, `one of ${HEADPHONE_MODES.join(', ')}`);
        target = ['device', 'headphoneMode', mode];
        break;
      }
      case 'headphoneChannel': {
        const raw = headphoneChannelRaw(value, this.channels);
        if (raw === null) throw badValue(propertyId, `Channel 1 to Channel ${this.channels}`);
        target = ['device', 'headphoneChannel', raw];
        break;
      }
      case 'headphoneLimiter':
        if (!isNum(value)) throw badValue(propertyId, 'a number in dB');
        target = ['device', 'headphoneLimiterDb', clamp(Math.round(value), HEADPHONE_LIMITER_MIN_DB, HEADPHONE_LIMITER_MAX_DB)];
        break;
      case 'tvFormat': {
        const mode = oneOf(value, TV_FORMAT_OPTIONS);
        if (!mode) throw badValue(propertyId, `one of ${TV_FORMAT_OPTIONS.join(', ')}`);
        target = ['device', 'tvFormat', mode];
        break;
      }
      case 'displaySleep': {
        const mode = oneOf(value, DISPLAY_SLEEP_MODES) ?? oneOf(value, ['Off', '10 s', '30 s', '60 s']);
        if (!mode) throw badValue(propertyId, `one of ${DISPLAY_SLEEP_MODES.join(', ')}`);
        target = ['device', 'displaySleep', mode];
        break;
      }
      case 'screenTheme': {
        const mode = oneOf(value, SCREEN_THEMES);
        if (!mode) throw badValue(propertyId, `one of ${SCREEN_THEMES.join(', ')}`);
        target = ['device', 'screenTheme', mode];
        break;
      }
      case 'displayInvert':
        if (typeof value !== 'boolean') throw badValue(propertyId, 'true or false');
        target = ['device', 'displayInvert', value];
        break;
      case 'encryption': {
        const mode = oneOf(value, ['Off', 'On']);
        if (!mode) throw badValue(propertyId, 'Off or On');
        target = ['encryption', mode === 'On'];
        break;
      }
      case 'antennaBias':
        if (typeof value !== 'boolean') throw badValue(propertyId, 'true or false');
        target = ['device', 'antennaBias', value];
        break;
      default:
        if (TALK_BY_PROPERTY.has(propertyId)) {
          const outputId = TALK_BY_PROPERTY.get(propertyId);
          if (!talkOutputsFor(this.anx4).some((o) => o.id === outputId)) throw new HttpError(400, 'unknown_property', `No property ${propertyId} on ${this.device?.product ?? PRODUCT}`);
          if (typeof value !== 'boolean') throw badValue(propertyId, 'true or false');
          target = ['talk', outputId, value];
          break;
        }
        throw new HttpError(400, 'unknown_property', `No property ${propertyId} on ${this.device?.product ?? PRODUCT}`);
    }

    const [scope, key, encoded] = target;
    let held;
    try {
      if (scope === 'channel') held = await unit.setChannel(writeChannel, key, encoded);
      else if (scope === 'device') {
        held = await unit.setDevice(key, encoded);
        if (key === 'hdMode') this.#expectRestart();
      }
      else if (scope === 'talk') held = await unit.setTalkOutput(channelIndex, key, encoded);
      else if (scope === 'encryption') held = await unit.setChannel(1, 'encryption', key);
      else if (scope === 'antenna') held = await unit.setAntenna(channelIndex, encoded);
      else if (scope === 'engine') {
        // an antenna pair's band or tuning range start; the pair's whole record is read again afterwards,
        // since the range follows the band and the channels on the pair may retune
        if (encoded.band !== undefined) held = await unit.setEngineBand(key, encoded.band);
        else held = await unit.setEngineLowKhz(key, encoded.lowKhz);
      }
      else if (scope === 'transmissionMode') {
        // the frame restarts into the new mode; what it answers before going is the read-back, else the request stands
        held = (await unit.setTransmissionMode(encoded)) ?? encoded;
        this.#expectRestart('Transmission mode changed: the frame is restarting itself into the new mode and its transmitters are unpaired. It is back in about half a minute; IR-sync the transmitters again afterwards.');
      }
      else if (scope === 'browse') {
        // an empty SET either way; the unit pushes the browse's state, its result and its candidates
        if (key === 'start') await unit.browseLinks(channelIndex);
        else await unit.stopBrowse(channelIndex);
        this.log('info', `channel ${channelIndex}: link browse ${key === 'start' ? 'started' : 'stopped'}`);
        return;
      }
      else {
        // unlink: the slot is cleared on the unit, and what it reported last is no longer true
        const kept = await unit.unlinkSlot(channelIndex, encoded);
        if (kept) {
          // the unit kept the slot: nothing changed, and the card goes on showing what it holds
          this.log('warn', `${propertyId} on channel ${channelIndex}: the unit still holds slot ${encoded} (${kept.serial})`);
          return;
        }
        const ch = this.state.channels[channelIndex];
        // channel maps merge, so "nothing" must be published, not left out
        if (ch?.lastSync?.slot === encoded) ch.lastSync = { slot: null, serial: null, model: null, name: null };
        if (this.roster[channelIndex]) delete this.roster[channelIndex][encoded];
        this.#emitAll();
        return;
      }
    } catch (err) {
      if (err instanceof WriteRefused) {
        this.log('warn', `${propertyId}${channelIndex ? ` on channel ${channelIndex}` : ''}: the unit refused ${JSON.stringify(value)} (reason ${err.reason})`);
        // the unit is the truth: show what it still holds
        await this.#refresh().catch(() => {});
        return;
      }
      throw new HttpError(503, 'device_unavailable', err.message);
    }
    if (held == null) {
      this.log('warn', `${propertyId}: no read-back from the unit; state unconfirmed`);
      return;
    }
    if (scope === 'talk') ((this.state.channels[channelIndex] ??= {}).talk ??= {})[key] = held;
    else if (scope === 'channel' || scope === 'antenna') (this.state.channels[writeChannel] ??= {})[key] = held;
    else if (scope === 'transmissionMode') this.state.device.transmissionMode = held;
    else if (scope === 'engine') {
      const engines = await unit.readEngines().catch(() => null);
      if (engines) this.state.device.engines = engines;
      // the channels on the pair retune with it
      await this.#refresh().catch(() => {});
    }
    else if (scope === 'encryption') {
      // one setting for the unit: every channel now holds what channel 1 read back
      for (let c = 1; c <= this.channels; c += 1) (this.state.channels[c] ??= {}).encryption = held;
    } else this.state.device[key] = held;
    this.#emitAll();
  }
}

// a unit found by SLP carries its component id and port in its config (see `discoveredDevice`); a manual
// add has neither, and the unit is found from its advert when it is opened
const deviceCid = (device) => {
  const cid = String(device?.config?.cid ?? '').replace(/[^0-9a-f]/gi, '').toLowerCase();
  return cid.length === 32 ? cid : null;
};
const devicePort = (device) => {
  const port = Number(device?.config?.port);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined;
};

// ---------------------------------------------------------------------------
// the spectrum analyzer adapter
// ---------------------------------------------------------------------------

const ANTENNA_CHOICES = [
  { id: 'A', label: 'Antenna A' },
  { id: 'B', label: 'Antenna B' },
  { id: 'AB', label: 'A + B (composite)' },
];
const ANTENNAS_OF = { A: ['A'], B: ['B'], AB: ['A', 'B'] };
const fmtMhz = (khz) => (khz / 1000).toFixed(3).replace(/\.?0+$/, '');
/** The highest stop frequency any band of a range reaches, where known (A: H54 ends at 636 MHz). */
const RANGE_CEILING_KHZ = Object.freeze({ A: 636_000 });

class Ad4qSpectrumAdapter {
  constructor(device, pluginConfig = {}) {
    this.device = device;
    this.pluginConfig = pluginConfig;
    this.channels = channelsOfProduct(device?.product);
    this.simulated = isSimulatedDevice(device);
    this.host = null;
    this.hostError = null;
    if (this.simulated) this.host = '127.0.0.1';
    else {
      try {
        this.host = resolveHost(device);
      } catch (err) {
        this.hostError = err;
      }
    }
    this.unit = null;
    this.limits = null;
    this.plan = null;
    this.controls = { channel: 1, antenna: 'AB' };
    // one scan at a time: the run in flight, and what stops it
    this.run = null;
    this.stopRun = null;
    this.closed = false;
    this.unitOptions = null;
    this.reconnecting = null;
    this.reconnectWanted = false;
    this.relimiting = null;
    this.band = null;
    this.failed = false;
    // assigned by the shell before open()
    this.onWarnings = null;
    this.onFatal = null;
    this.onEffectiveConfig = null;
  }

  log(level, message) {
    log(level, `[${this.device.id}] ${message}`);
  }

  async open() {
    try {
      return await this.#open();
    } catch (err) {
      await this.close().catch(() => {});
      throw err;
    }
  }

  async #open() {
    if (this.hostError) throw this.hostError;
    const anx4 = ANX4_PRODUCT_RE.test(String(this.device?.product ?? ''));
    // the ANX4 has no per-channel scan trigger (its four antennas are shared); its scan is not supported yet
    if (anx4) throw new Error('the ANX4\'s RF scan is not supported by this plugin yet');
    let options = { host: this.host, channels: this.channels, licensed: anx4, log: (l, m) => this.log(l, m) };
    if (this.simulated) {
      const fake = await ensureSimulator(this.device);
      options = {
        ...options,
        port: fake.controlPort,
        cid: fake.cid.toString('hex'),
        localIp: '127.0.0.1',
        advert: false,
        timings: SIMULATED_TIMINGS,
        requestTimeoutMs: 1000,
      };
    } else {
      const preferred = selectedInterface(this.pluginConfig);
      options = { ...options, cid: deviceCid(this.device), port: devicePort(this.device), browser: ensureBrowser(this.pluginConfig), preferredInterface: preferred?.address ? preferred : null };
    }
    const unit = new Ad4qDevice(options);
    unit.on('lost', (err) => this.#lost(unit, err));
    unit.on('prop', (change) => this.#onProp(change));
    this.unit = unit;
    await unit.connect();
    if (this.closed) {
      await unit.close();
      throw new Error('closed while connecting');
    }
    // the range, origin and step are the unit's own: a 470, 606 or 750 MHz receiver says which it is
    this.limits = await unit.scanLimits();
    this.unitOptions = options;
    // the start and stop follow the band, and the unit pushes them when it changes
    await unit.subscribe([SCAN_LIMITS.START, SCAN_LIMITS.STOP, DEV.BAND]);
    const model = decodeString(await unit.get(DEV.MODEL).catch(() => Buffer.alloc(0)));
    const serial = decodeString(await unit.get(DEV.SERIAL).catch(() => Buffer.alloc(0)));
    this.plan = planScan({ limits: this.limits, ...defaultSpan(this.limits) });
    const { stepKhz } = this.limits;
    this.band = decodeString(await unit.get(DEV.BAND).catch(() => Buffer.alloc(0)));
    // the dialog's hard limits are reported once, so they span every band of this range; the plan clamps to the band in use
    const ceilingKhz = Math.max(this.limits.stopKhz, RANGE_CEILING_KHZ[rangeOf(model)] ?? 0);
    // the unit's whole range is the configuration in effect until the host applies one, so the
    // dialog opens on this unit's own start and stop rather than the host's generic defaults.
    // Reported just after open() returns (nothing may be awaited after this): the shell only
    // takes it once it holds this adapter.
    const announce = setTimeout(() => {
      if (!this.closed && this.plan) this.onEffectiveConfig?.(this.#applied());
    }, 0);
    announce.unref?.();
    return {
      capabilities: {
        minFrequencyHz: this.limits.originKhz * 1000,
        maxFrequencyHz: ceilingKhz * 1000,
        minStepHz: stepKhz * 1000,
        maxStepHz: stepKhz * 1000,
        autoPointCount: true,
        controls: [
          {
            id: 'channel',
            type: 'dropdown',
            label: 'Scan from channel',
            default: 1,
            choices: Array.from({ length: this.channels }, (_, i) => ({ id: i + 1, label: `Channel ${i + 1}` })),
            help: 'The receiver channel whose antennas the scan is taken from.',
          },
          {
            id: 'antenna',
            type: 'dropdown',
            label: 'Antenna',
            default: 'AB',
            choices: ANTENNA_CHOICES,
            help: 'A + B scans each antenna in turn and shows the stronger of the two, with each antenna\'s own curve beside it.',
          },
          {
            id: 'about',
            type: 'static-text',
            label: 'About this scan',
            default:
              `In band ${this.band ?? '?'} this receiver scans ${fmtMhz(this.limits.startKhz)} to ${fmtMhz(this.limits.stopKhz)} MHz in ${stepKhz} kHz steps; ` +
              'the range follows the band. One scan at the unit\'s own fixed resolution, about two minutes per antenna over the whole range. ' +
              'Start and Stop narrow the scan to part of that range, which is faster; RBW, mode and offset do not apply.',
          },
        ],
      },
      identity: { model: model ?? 'AD4Q', serial: serial ?? undefined, firmware: null },
    };
  }

  async close() {
    this.closed = true;
    await this.#stop();
    const unit = this.unit;
    this.unit = null;
    await unit?.close();
  }

  #fatal(err) {
    if (this.closed || this.failed) return;
    this.failed = true;
    this.log('error', err.message);
    this.onFatal?.(err);
  }

  /**
   * The session dropped. A unit says goodbye only when it is restarting (an HD mode change, from
   * anywhere), so that is waited out and the session reopened; anything else is a fault, counted
   * with the monitoring adapter's losses so a unit that keeps failing is stood down.
   */
  #lost(unit, err) {
    if (this.closed || unit !== this.unit) return;
    if (!/ended the session/.test(err.message)) {
      const until = recordLoss(this.device?.id);
      if (until) this.log('warn', `${this.host}: standing down until ${new Date(until).toISOString()}`);
      this.#fatal(err);
      return;
    }
    this.log('info', 'the unit is restarting; waiting for it to come back');
    this.reconnectWanted = true;
    this.reconnecting ??= (async () => {
      while (this.reconnectWanted && !this.closed) {
        this.reconnectWanted = false;
        await this.#reconnect();
      }
    })()
      .catch((e) => this.#fatal(e))
      .finally(() => {
        this.reconnecting = null;
      });
  }

  async #reconnect() {
    this.stopRun?.();
    this.#warn([{ id: 'restarting', severity: 'info', message: 'The receiver is restarting; it is back in about half a minute.' }]);
    const old = this.unit;
    this.unit = null;
    await old?.close();
    const deadline = Date.now() + RESTART_WINDOW_MS;
    while (!this.closed) {
      // after a restart the unit's fresh advert is the word that it is back (see the monitoring adapter's #newUnit)
      const unit = new Ad4qDevice(this.unitOptions.browser ? { ...this.unitOptions, cid: null } : this.unitOptions);
      unit.on('lost', (e) => this.#lost(unit, e));
      unit.on('prop', (change) => this.#onProp(change));
      try {
        await unit.connect();
        this.limits = await unit.scanLimits();
        await unit.subscribe([SCAN_LIMITS.START, SCAN_LIMITS.STOP, DEV.BAND]);
      } catch (e) {
        await unit.close();
        if (Date.now() > deadline) throw new Error(`the unit did not come back after restarting: ${e.message}`);
        await delay(RECONNECT_GAP_MS);
        continue;
      }
      if (this.closed) {
        await unit.close();
        return;
      }
      this.unit = unit;
      if (this.reconnectWanted) return; // it dropped again meanwhile: the loop goes round
      this.#warn([]);
      this.log('info', 'the unit is back after restarting');
      return;
    }
  }

  /** What the sweep will cover and how it is taken, as the unit will actually do it. */
  async applyConfig(cfg = {}) {
    const requested = cfg.controls ?? {};
    const channel = Math.trunc(Number(requested.channel));
    if (Number.isInteger(channel) && channel >= 1 && channel <= this.channels) this.controls.channel = channel;
    if (typeof requested.antenna === 'string' && ANTENNAS_OF[requested.antenna]) this.controls.antenna = requested.antenna;

    const wanted = {
      startKhz: isNum(cfg.startHz) ? cfg.startHz / 1000 : (this.plan?.startKhz ?? this.limits.startKhz),
      stopKhz: isNum(cfg.stopHz) ? cfg.stopHz / 1000 : (this.plan?.stopKhz ?? this.limits.stopKhz),
    };
    this.plan = planScan({ limits: this.limits, ...wanted }) ?? planScan({ limits: this.limits, ...defaultSpan(this.limits) });
    return this.#applied();
  }

  /** A pushed property: the band's new scan limits, which the plan and the dialog follow. */
  #onProp({ channel, key }) {
    if (channel != null || !['scanStartKhz', 'scanStopKhz', 'band'].includes(key) || this.closed) return;
    this.relimiting ??= this.#relimit().finally(() => {
      this.relimiting = null;
    });
  }

  async #relimit() {
    // one re-read after the burst of pushes a band change makes
    await delay(300);
    if (this.closed || !this.unit?.connected) return;
    let limits;
    try {
      limits = await this.unit.scanLimits();
    } catch {
      return;
    }
    if (limits.startKhz === this.limits.startKhz && limits.stopKhz === this.limits.stopKhz) return;
    this.limits = limits;
    const current = this.plan;
    // the plan is kept where it still fits the new range, else it becomes the whole of the new range
    this.plan = planScan({ limits, startKhz: current.startKhz, stopKhz: current.stopKhz }) ?? planScan({ limits, ...defaultSpan(limits) });
    this.log('info', `the band changed: the unit now scans ${fmtMhz(limits.startKhz)} to ${fmtMhz(limits.stopKhz)} MHz`);
    this.onEffectiveConfig?.(this.#applied());
  }

  /** The configuration in effect, as the contract's echo: the plan the unit will actually scan. */
  #applied() {
    const { plan } = this;
    return {
      startHz: plan.startKhz * 1000,
      stopHz: plan.stopKhz * 1000,
      pointCount: plan.points,
      controls: { ...this.controls },
      // the host waits a few of these before it calls a quiet device stalled
      resolved: { sweepTimeMs: scanDurationMs(plan.points) * ANTENNAS_OF[this.controls.antenna].length },
    };
  }

  /**
   * One scan per chosen antenna, taken in turn, delivered as a single trace: with both antennas the
   * strongest of the two at each point, with each antenna's own curve alongside. Then it holds; the
   * next scan is the next start.
   */
  async startSweep(onTrace) {
    await this.#stop();
    // a start while the unit is restarting waits for it rather than failing
    if (this.reconnecting) await this.reconnecting;
    if (!this.unit?.connected) throw new HttpError(503, 'device_unavailable', `no live session with the unit at ${this.host}`);
    const stop = new AbortController();
    this.stopRun = () => stop.abort();
    const { plan } = this;
    const { channel, antenna } = this.controls;
    this.run = this.#scan({ onTrace, plan, channel, antennas: ANTENNAS_OF[antenna], signal: stop.signal }).finally(() => {
      this.stopRun = null;
    });
  }

  async stopSweep() {
    await this.#stop();
  }

  async #stop() {
    this.stopRun?.();
    await this.run?.catch(() => {});
    this.run = null;
  }

  #warn(warnings) {
    this.onWarnings?.(warnings);
  }

  async #scan({ onTrace, plan, channel, antennas, signal }) {
    const curves = [];
    let lastReported = -1;
    try {
      for (const [i, antenna] of antennas.entries()) {
        const levels = await this.unit.scan({
          channel,
          antenna,
          plan,
          signal,
          onProgress: (fraction) => {
            const percent = Math.floor(((i + fraction) / antennas.length) * 20) * 5;
            if (percent === lastReported) return;
            lastReported = percent;
            this.#warn([
              {
                id: 'scan-running',
                severity: 'info',
                message: `Scanning from channel ${channel}, antenna ${antenna}${antennas.length > 1 ? ` (${i + 1} of ${antennas.length})` : ''}: ${percent}% done.`,
              },
            ]);
          },
        });
        curves.push(levels);
      }
      if (signal.aborted) return;
      const primary = curves.length > 1 ? peakOf(curves) : curves[0];
      const series = curves.length > 1 ? antennas.map((name, i) => ({ name, amplitudesDbm: curves[i] })) : undefined;
      this.#warn([]);
      onTrace(primary, series);
    } catch (err) {
      if (err instanceof ScanAborted || signal.aborted) {
        this.log('info', 'scan stopped');
        this.#warn([]);
        return;
      }
      this.log('warn', `scan failed: ${err.message}`);
      this.#warn([{ id: 'scan-failed', severity: 'warning', message: `The scan did not complete: ${err.message}. Start the sweep again to retry.` }]);
      if (!this.unit?.connected) this.#fatal(err);
    }
  }
}

/** The transmitter's component id: from its configuration, else from the `adx:<id>` discovery id. */
export function transmitterCid(device) {
  const configured = deviceCid(device);
  if (configured) return configured;
  const id = typeof device?.id === 'string' ? device.id : '';
  if (id.startsWith(ADX_ID_PREFIX) && /^[0-9a-f]{32}$/.test(id.slice(ADX_ID_PREFIX.length))) return id.slice(ADX_ID_PREFIX.length);
  return null;
}

function createTransmitterAdapter(device, pluginConfig = {}) {
  const model = adxModelOfProduct(device.product);
  const simulated = isSimulatedDevice(device);
  let host = null;
  let hostError = null;
  if (!simulated) {
    const configured = String(device?.config?.host ?? '').trim();
    if (!configured) hostError = new Error(`an ${model} needs the address of its access point (the "IP address" field); discovery fills it in`);
    else if (!isIpv4(configured)) hostError = new Error(`"${configured}" is not an IPv4 address; the access point is addressed by IP`);
    else host = configured;
  }
  const preferred = simulated ? null : selectedInterface(pluginConfig);
  const refresh = Number(pluginConfig.refreshIntervalMs);
  return new AdxMonitoringAdapter(device, {
    model,
    host,
    port: devicePort(device) ?? (Number.isInteger(device?.transport?.port) ? device.transport.port : null),
    cid: transmitterCid(device),
    hostError,
    simulated: simulated ? simulatedAdx : null,
    roster: simulated ? simulatedRoster() : accessPointRoster(pluginConfig),
    timings: simulated ? SIMULATED_TIMINGS : undefined,
    advert: !simulated,
    localIp: simulated ? '127.0.0.1' : null,
    preferredInterface: preferred?.address ? preferred : null,
    // the browse knows which access point, and which port on it, the transmitter answers at
    lookup: simulated ? null : (cid) => ensureBrowser(pluginConfig).findCid(cid, 6000).then((u) => (u ? { ip: u.ip, port: u.port } : null)),
    refreshMs: isNum(refresh) ? clamp(refresh, MIN_REFRESH_MS, MAX_REFRESH_MS) : DEFAULT_REFRESH_MS,
    alerts: alertSettings(pluginConfig),
    log: (level, message) => log(level, `[${device?.id ?? model}] ${message}`),
  });
}

export function createMonitoringAdapter(device, pluginConfig) {
  if (adxModelOfProduct(device?.product)) return createTransmitterAdapter(device, pluginConfig);
  return new Ad4qMonitoringAdapter(device, pluginConfig);
}

export function createSpectrumAnalyzerAdapter(device, pluginConfig) {
  return new Ad4qSpectrumAdapter(device, pluginConfig);
}
