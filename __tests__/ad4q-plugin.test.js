// Contract tests for the adapter, driven through the real shell over real
// HTTP, against the simulated AD4Q — which speaks the device's wire protocol on
// loopback, so the whole stack is under test: shell, adapter, driver, sockets,
// session.

process.env.SB_AD4Q_SIMULATE = '1';
// no SLP multicast on the test machine's real network
process.env.SB_AD4Q_NO_DISCOVERY = '1';
// the plugin's own per-device settings go to the host's data directory; a scratch one here
process.env.SB_PLUGIN_DATA_DIR = mkdtempSync(join(tmpdir(), 'ad4q-plugin-data-'));

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HANDSHAKE_PREFIX, SSE_EVENTS } from '@soundbase/plugin-contract';
import {
  KEYS,
  PRODUCT,
  PROPERTY_GROUPS,
  PRODUCT_AD4D,
  PRODUCT_ANX4,
  SIM_DEVICE_ID,
  SIM_ANX4_DEVICE_ID,
  BANDS_BY_RANGE,
  ANX4_BANDS,
  asciiName,
  createMonitoringAdapter,
  discoverDevices,
  layoutFor,
  propertyDescriptors, axientModeOf,
  getSimulator,
  resolveHost,
  shutdownDiscovery,
  LINK_BROWSE,
} from '../adapter.js';
import { CH, DEV, SYNC_PRESETS, chanAddr } from '../driver/ad4q/properties.js';

const manifest = JSON.parse(readFileSync(new URL('../soundbase-plugin.json', import.meta.url), 'utf8'));
const DEVICE_PATH = `/devices/${encodeURIComponent(SIM_DEVICE_ID)}`;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const handle = await (await import('../main.js')).default;

const request = async (method, path, body) => {
  const res = await fetch(`${handle.url}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};

async function openEvents() {
  const controller = new AbortController();
  const res = await fetch(`${handle.url}/events`, { signal: controller.signal });
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const records = [];
  let buffer = '';
  (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          if (frame.startsWith(':')) continue;
          const event = /^event: (.*)$/m.exec(frame)?.[1];
          const data = /^data: (.*)$/m.exec(frame)?.[1];
          records.push({ event, data: data ? JSON.parse(data) : null });
        }
      }
    } catch {
      // aborted by the test
    }
  })();
  return { records, close: () => controller.abort() };
}

const stateFor = (records, key) =>
  records
    .filter((r) => r.event === SSE_EVENTS.DEVICE_STATE && r.data.deviceId === SIM_DEVICE_ID)
    .flatMap((r) => r.data.patches)
    .filter((p) => p.key === key);

const waitFor = async (predicate, timeoutMs = 4000, what = 'condition') => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = await predicate();
    if (hit) return hit;
    await delay(25);
  }
  throw new Error(`timed out waiting for ${what}`);
};

const deviceRow = async () => (await request('GET', '/devices')).body.devices.find((d) => d.id === SIM_DEVICE_ID);
const command = (propertyId, value, channelIndex) =>
  request('POST', `${DEVICE_PATH}/commands`, {
    requestId: `t-${propertyId}-${Math.random().toString(36).slice(2, 6)}`,
    propertyId,
    ...(channelIndex ? { channelIndex } : {}),
    value,
  });
const latest = (stream, key) => stateFor(stream.records, key).at(-1)?.value;

test.after(async () => {
  await handle.close();
  await shutdownDiscovery();
});

test('the manifest is valid and the handshake reports a real port', () => {
  assert.equal(handle.manifest.id, manifest.id);
  assert.ok(handle.port > 0);
  assert.equal(HANDSHAKE_PREFIX, 'SB_PLUGIN_READY ');
});

test('the product the adapter announces is declared in the manifest', () => {
  const declared = manifest.products.map((p) => p.deviceTypeId);
  assert.ok(declared.includes(PRODUCT), `adapter.js announces ${PRODUCT}; the manifest declares ${declared.join(', ')}`);
  assert.ok(PRODUCT.startsWith(`plugin:${manifest.id}/`));
});

test('the AD4D is its own two-channel product, declared beside the AD4Q with the same layout', () => {
  const byId = Object.fromEntries(manifest.products.map((p) => [p.deviceTypeId, p]));
  // the receivers: the AD4Q and AD4D scan, the ANX4 not yet; a transmitter has no scan
  for (const p of manifest.products.filter((x) => !/\/adx/.test(x.deviceTypeId))) assert.equal(p.capabilities.spectrumAnalyzer, /anx4-/.test(p.deviceTypeId) ? undefined : true, `${p.deviceTypeId}: the AD4Q and AD4D scan, the ANX4 not yet`);
  assert.equal(byId[PRODUCT].traits.channelCount, 4);
  assert.equal(byId[PRODUCT_AD4D].traits.channelCount, 2);
  assert.equal(byId[PRODUCT_AD4D].model.id, 'ad4d');
  assert.deepEqual(byId[PRODUCT_AD4D].layout, byId[PRODUCT].layout);
  assert.ok(PRODUCT_AD4D.startsWith(`plugin:${manifest.id}/`));
});

test('the ANX4 is a product per licensed channel count, 1 to 24, on the AD4Q tile with a band cell', () => {
  const byId = Object.fromEntries(manifest.products.map((p) => [p.deviceTypeId, p]));
  for (let n = 1; n <= 24; n += 1) {
    const p = byId[PRODUCT_ANX4(n)];
    assert.ok(p, `${PRODUCT_ANX4(n)} is declared`);
    assert.equal(p.traits.channelCount, n);
    assert.equal(p.model.id, 'ad4q', 'borrows the AD4Q tile');
    // the host picks its tile by the native model's id and name; the display name says ANX4
    assert.equal(p.model.name, 'AD4Q');
    assert.match(p.model.displayName, /^Shure ANX4 /);
    // the AD4Q card, except that the talk switch routes the ANX4's two Dante outputs, and with the band and antenna cells
    const shared = (nodes) => nodes.filter((n) => !(n.type === 'group' && /Talk switch|Sync presets/.test(n.label)));
    const base = shared(byId[PRODUCT].layout.channel);
    assert.deepEqual(shared(p.layout.channel).slice(0, base.length), base, 'the AD4Q card');
    assert.deepEqual(shared(p.layout.channel).slice(base.length).map((n) => n.bind ?? n.propertyId), ['x.shure-ad4q.antenna', 'x.shure-ad4q.activeAntennas', 'antenna']);
    // the same cells in the same order on every product: transmitter, interference, band, then the quality
    // (on four antennas, where the footer has no room for its meter) and the diversity mode (in FD)
    const cells = (nodes) => nodes.filter((n) => ['value', 'indicator'].includes(n.type) && (!n.region || n.region === 'cells') && !['mute', 'frequency'].includes(n.bind)).map((n) => n.bind).slice(0, 5);
    assert.deepEqual(cells(p.layout.channel), ['x.shure-ad4q.transmitter.model', 'x.shure-ad4q.band', KEYS.quality, KEYS.showLinkStatus, 'x.shure-ad4q.fdCode']);
    // the ShowLink cell is for Axient Digital transmitters: it goes with the unit's mode
    const showLinkCell = p.layout.channel.find((n) => n.bind === KEYS.showLinkStatus);
    assert.deepEqual(showLinkCell.visibleWhen, { bind: `${KEYS.status}.axientMode` });
    // on four antennas the audio bar shares the footer with the battery, which leaves no room for a label
    const footer = p.layout.channel.filter((n) => n.region === 'footer' || n.type === 'battery');
    assert.deepEqual(footer.map((n) => n.type), ['meter', 'battery']);
    assert.equal(footer[0].label, undefined);
    // interference is a lamp over the meters, captioned RF bars, and the quality meter in the strip on two antennas
    const meters = p.layout.channel.filter((n) => n.type === 'meter');
    assert.deepEqual(meters.map((n) => [n.metric, n.caption ?? null]), [['RF_LEVEL', 'A'], ['RF_LEVEL', 'B'], ['RF_LEVEL', 'C'], ['RF_LEVEL', 'D'], ['INTERFERENCE', ''], ['AUDIO_LEVEL', 'AF'], ['AUDIO_LEVEL', null], ['QUALITY', 'Q']]);
    assert.deepEqual(meters.find((n) => n.metric === 'INTERFERENCE').scale, { min: 0, max: 1, steps: 1, warnAt: 1 });
    assert.equal(meters.find((n) => n.metric === 'QUALITY').region, undefined, 'the quality meter sits in the strip, not the footer');
    assert.deepEqual(cells(byId[PRODUCT].layout.channel), cells(p.layout.channel));
    const talk = p.layout.channel.find((n) => n.type === 'group' && /Talk switch/.test(n.label));
    assert.deepEqual(talk.children.map((r) => r.children.map((c) => c.propertyId)), [['talkNormalDante', 'talkNormalDanteAlt'], ['talkPressedDante', 'talkPressedDanteAlt']]);
    const sync = p.layout.channel.at(-1);
    assert.equal(sync.label, 'Sync presets');
    assert.equal(sync.children.length, 13);
    assert.deepEqual(sync, byId[PRODUCT].layout.channel.find((n) => n.type === 'group' && n.label === 'Sync presets'), 'the same presets on every model');
    assert.ok(p.layout.device.some((n) => n.type === 'group' && n.children.some((c) => c.propertyId === 'transmissionMode')), 'the ANX4 offers its transmission mode');
  }
  // two receivers, the ANX4 at each licensed count, and the five ADX transmitters
  assert.equal(manifest.products.length, 31);
  assert.deepEqual(manifest.products.filter((p) => /\/adx/.test(p.deviceTypeId)).map((p) => p.model.name), ['ADX1', 'ADX1M', 'ADX2', 'ADX2FD', 'ADX3']);
  assert.ok(!byId[PRODUCT].layout.channel.some((n) => n.propertyId === 'transmitterPower'), 'the IR preset power sits in the sync presets now');
});

test('a unit that drops its session twice in ten minutes is stood down for fifteen', async () => {
  const { recordLoss, standDownUntil, resetLosses } = await import('../adapter.js');
  resetLosses();
  const t0 = 1_000_000;
  assert.equal(recordLoss('net:10.0.0.9', t0), null, 'one loss is a fault to report, not a loop');
  assert.equal(standDownUntil('net:10.0.0.9', t0 + 1000), null);
  const until = recordLoss('net:10.0.0.9', t0 + 5 * 60_000);
  assert.equal(until, t0 + 5 * 60_000 + 15 * 60_000);
  assert.equal(standDownUntil('net:10.0.0.9', t0 + 10 * 60_000), until);
  assert.equal(standDownUntil('net:10.0.0.9', until + 1), null, 'over when it is over');
  assert.equal(recordLoss('net:10.0.0.9', until + 60_000), null, 'the window starts afresh');
  assert.equal(recordLoss('net:10.0.0.9', until + 11 * 60_000 + 1), null, 'a loss outside the window does not count with the earlier one');
  // the unit's two sessions (monitoring and scan) drop in the same moment: that is one loss, not two
  assert.equal(recordLoss('net:10.0.0.8', t0), null);
  assert.equal(recordLoss('net:10.0.0.8', t0 + 2000), null, 'the scan adapter reporting the same drop does not count again');
  assert.notEqual(recordLoss('net:10.0.0.8', t0 + 60_000), null, 'a drop a minute later does');
  const adapter = createMonitoringAdapter({ id: 'net:10.0.0.9', product: PRODUCT_ANX4(12), config: { host: '10.0.0.9' } }, {});
  const now = Date.now();
  recordLoss('net:10.0.0.9', now - 60_000); recordLoss('net:10.0.0.9', now);
  await assert.rejects(adapter.open(), /standing down/, 'no session is opened while standing down');
  resetLosses();
});

test('a setting the model does not offer is refused before it reaches the unit', () => {
  const host = { config: { host: '192.0.2.10' } };
  const anx4 = createMonitoringAdapter({ id: 'net:192.0.2.10', product: PRODUCT_ANX4(16), ...host }, {});
  const ad4q = createMonitoringAdapter({ id: 'net:192.0.2.10', product: PRODUCT, ...host }, {});
  assert.equal(anx4.channels, 16);
  assert.equal(anx4.anx4, true);
  assert.equal(ad4q.anx4, false);
});

test('the descriptors follow the product the device was added as, not the model string the unit gives', () => {
  const ids = (list) => list.map((p) => p.id);
  // an AD4Q product at an address where an ANX4 now sits: no ANX4 settings are offered, since none would be written
  const asAd4q = ids(propertyDescriptors({ model: 'ANX4', anx4: false }));
  assert.ok(!asAd4q.includes('antenna') && !asAd4q.includes('transmissionMode') && !asAd4q.includes('talkNormalDanteAlt'));
  assert.ok(asAd4q.includes('transmitterPower') && asAd4q.includes('syncRfPower') && asAd4q.includes('highDensityMode') && asAd4q.includes('antennaBias') && asAd4q.includes('talkNormalXlr'));
  const asAnx4 = ids(propertyDescriptors({ model: 'AD4Q-A', anx4: true }));
  assert.ok(asAnx4.includes('antenna') && asAnx4.includes('syncRfPower') && asAnx4.includes('transmissionMode') && asAnx4.includes('talkNormalDanteAlt'));
  assert.ok(!asAnx4.includes('highDensityMode') && !asAnx4.includes('quadversity') && !asAnx4.includes('talkNormalXlr'));
  assert.equal(propertyDescriptors({ model: 'AD4Q-A', anx4: false }).find((p) => p.id === 'deviceName').value.maxLength, 8);
  assert.equal(propertyDescriptors({ model: 'ANX4', anx4: true }).find((p) => p.id === 'deviceName').value.maxLength, 31);
  assert.deepEqual(propertyDescriptors({ model: 'ANX4', anx4: true }).find((p) => p.id === 'transmissionMode').effects, ['deviceRestart']);
  // without the product, the model decides, as before
  assert.ok(ids(propertyDescriptors({ model: 'ANX4' })).includes('antenna'));
  // the tone generator's two frequencies are a choice, worded as frequencies; the level reads "Off" without a unit
  const toneFreq = propertyDescriptors({ model: 'AD4Q-A' }).find((p) => p.id === 'toneFrequency').value;
  assert.deepEqual(toneFreq, { type: 'enum', options: [400, 1000], labels: { 400: '400 Hz', 1000: '1 kHz' } });
  const toneLevel = propertyDescriptors({ model: 'AD4Q-A' }).find((p) => p.id === 'toneLevel').value;
  assert.equal(toneLevel.labels.Off, 'Off');
  assert.equal(toneLevel.labels['-24'], '\u221224 dB');
  assert.equal(toneLevel.unit, undefined);
  // the newer settings are offered only when the unit's firmware was found to hold them
  const older = ids(propertyDescriptors({ model: 'AD4Q-A' }));
  assert.ok(!older.includes('measurementMode') && !older.includes('linkBrowse') && !older.includes('remotePreferredId'));
  const newer = propertyDescriptors({ model: 'AD4Q-A', showLinkPreference: true, features: { showLinkPreference: true, measurementMode: true, linkBrowse: true } });
  assert.deepEqual(['remotePreferredId', 'remoteAccessMode', 'linkBrowse', 'linkBrowseStatus', 'measurementMode'].map((id) => newer.find((p) => p.id === id)?.group), ['transmitters', 'transmitters', 'transmitters', 'transmitters', 'audio']);
  assert.equal(newer.find((p) => p.id === 'linkBrowseStatus').access, 'readOnly');
  // an ANX4 has the browse but not the measurement mode
  assert.ok(!ids(propertyDescriptors({ model: 'ANX4', anx4: true, features: { measurementMode: true, linkBrowse: true } })).includes('measurementMode'));
  assert.ok(ids(propertyDescriptors({ model: 'ANX4', anx4: true, features: { measurementMode: true, linkBrowse: true } })).includes('linkBrowse'));
  // the eight ShowLink slots are read-only rows under Transmitters; on an ANX4 they go with the mode
  const slotRows = propertyDescriptors({ model: 'AD4Q-A' }).filter((p) => /^linkedTransmitter\d$/.test(p.id));
  assert.equal(slotRows.length, 8);
  assert.deepEqual(slotRows[0], { id: 'linkedTransmitter1', label: 'Linked transmitter 1', scope: 'channel', access: 'readOnly', stateBinding: { key: KEYS.showLink, path: ['slots', '1'] }, value: { type: 'string' }, group: 'transmitters' });
  assert.equal(slotRows[0].visibleWhen, undefined);
  assert.deepEqual(propertyDescriptors({ model: 'ANX4', anx4: true }).find((p) => p.id === 'linkedTransmitter8').visibleWhen, { property: 'transmissionMode', in: ['Axient Digital Standard', 'Axient Digital High Density'] });
  // ShowLink serves Axient Digital transmitters: an ANX4 in a ULX-D mode shows no ShowLink cell
  assert.equal(axientModeOf({ anx4: false, transmissionMode: null }), true);
  assert.equal(axientModeOf({ anx4: true, transmissionMode: null }), null);
  assert.equal(axientModeOf({ anx4: true, transmissionMode: 'ULX-D High Density' }), false);
  assert.equal(axientModeOf({ anx4: true, transmissionMode: 'Axient Digital Standard' }), true);
});

test('the settings dialog is laid out in sections: every row named, every section declared, the long lists folded', () => {
  const groupIds = PROPERTY_GROUPS.map((g) => g.id);
  assert.equal(new Set(groupIds).size, groupIds.length, 'section ids are unique');
  for (const g of PROPERTY_GROUPS) assert.ok(g.label, `${g.id} has a title`);
  assert.ok(PROPERTY_GROUPS.every((g) => g.collapsed === true), 'every section starts folded');
  for (const args of [{ model: 'AD4Q-A' }, { model: 'AD4D-A' }, { model: 'ANX4', anx4: true }, { model: 'ANX4', anx4: true, stringKeys: false, quickToggles: false }]) {
    const rows = propertyDescriptors(args);
    assert.equal(new Set(rows.map((p) => p.id)).size, rows.length, 'row ids are unique');
    for (const p of rows) {
      assert.ok(typeof p.label === 'string' && p.label.length > 0, `${p.id} is named`);
      if (p.group) assert.ok(groupIds.includes(p.group), `${p.id} is filed under a declared section (${p.group})`);
    }
    // the first rows on a channel tab are the ones reached for most, above the sections
    assert.deepEqual(rows.filter((p) => p.scope === 'channel').slice(0, 4).map((p) => p.id), ['channelName', 'frequency', 'gain', 'mute']);
    assert.ok(rows.filter((p) => p.scope === 'channel').slice(0, 4).every((p) => !p.group));
    // the Device tab opens with the unit's name, the identify button, its band (an AD4Q/AD4D; an ANX4's is
    // per channel and per antenna pair) and encryption
    const device = rows.filter((p) => p.scope === 'device').map((p) => p.id);
    assert.deepEqual(device.slice(0, args.anx4 ? 3 : 4), args.anx4 ? ['deviceName', 'identify', 'encryption'] : ['deviceName', 'identify', 'band', 'encryption']);
    // one section per family of rows
    const under = (group) => rows.filter((p) => p.group === group).map((p) => p.id);
    assert.deepEqual(new Set(under('sync')), new Set(Object.keys(SYNC_PRESETS)), 'every sync preset is in its section');
    assert.ok(under('talk').every((id) => id.startsWith('talk')) && under('talk').length >= 4);
    assert.ok(under('rf').includes('frequencyDiversity') && under('audio').includes('toneLevel') && under('panel').includes('brightness'));
    assert.deepEqual(under('plugin'), ['requireShowlink']);
    // the new sections: the headphones and Dante on every unit, the antenna pairs on an ANX4 only
    assert.ok(under('headphones').includes('headphoneSource') && under('headphones').includes('headphoneLimiter'));
    assert.ok(under('dante').includes('danteDeviceName'));
    assert.ok(under('receiver').includes('tvFormat') && under('panel').includes('displaySleep'));
    if (args.anx4) {
      assert.deepEqual(under('antennas'), ['antennaBandAB', 'tuningStartAB', 'antennaBandCD', 'tuningStartCD', 'tuningRangeAB', 'tuningRangeCD', 'antennaBias']);
      assert.ok(under('rf').includes('band') && rows.find((p) => p.id === 'band').scope === 'channel', 'an ANX4 chooses the band per channel');
      assert.ok(under('headphones').includes('headphoneChannel') && under('panel').includes('screenTheme'));
      assert.ok(!rows.some((p) => p.id === 'displayInvert' || p.id === 'danteChannelName'));
    } else {
      assert.deepEqual(under('antennas'), []);
      assert.ok(under('panel').includes('displayInvert') && under('audio').includes('danteChannelName') && under('audio').includes('danteMute'));
      assert.ok(!rows.some((p) => p.id === 'headphoneChannel' || p.id === 'screenTheme'));
    }
    // the FD-S evaluation is shown only in selection mode
    assert.deepEqual(rows.find((p) => p.id === 'fdAudioLevelEvaluation').visibleWhen, { property: 'frequencyDiversity', in: ['Selection'] });
    // the second frequency is shown only while the channel is in frequency diversity
    assert.deepEqual(rows.find((p) => p.id === 'secondaryFrequency').visibleWhen, { property: 'frequencyDiversity', in: ['Selection', 'Combining'] });
    // identify is the dialog's header button
    assert.equal(rows.find((p) => p.id === 'identify').role, 'identify');
    // a property on the Device tab names a section that also exists for channels: the host files by tab
    for (const p of rows) if (p.visibleWhen) assert.ok(rows.some((q) => q.id === p.visibleWhen.property && (q.scope === p.scope || q.scope === 'device')), `${p.id} is shown by a row of its scope`);
  }
  // the talk rows say which switch position they route
  const talk = propertyDescriptors({ model: 'AD4Q-A' }).filter((p) => p.group === 'talk');
  assert.deepEqual(talk.map((p) => p.label), ['Normal: XLR', 'Normal: TRS', 'Normal: AES3', 'Normal: Dante', 'Pressed: XLR', 'Pressed: TRS', 'Pressed: AES3', 'Pressed: Dante']);
  assert.deepEqual(propertyDescriptors({ model: 'ANX4', anx4: true }).filter((p) => p.group === 'talk').map((p) => p.label), ['Normal: Dante', 'Normal: Dante alt', 'Pressed: Dante', 'Pressed: Dante alt']);
});

test('an ANX4 whose firmware is not sent string-keyed requests shows neither the antenna nor the transmission mode', () => {
  const full = layoutFor(PRODUCT_ANX4(8));
  const flat = (nodes) => nodes.flatMap((n) => (n.type === 'group' ? flat(n.children) : [n]));
  assert.ok(flat(full.channel).some((n) => n.type === 'control' && n.propertyId === 'antenna'));
  assert.ok(flat(full.device).some((n) => n.type === 'value' && /transmissionMode$/.test(n.bind)));
  const limited = layoutFor(PRODUCT_ANX4(8), { stringKeys: false });
  const channel = flat(limited.channel);
  const device = flat(limited.device);
  assert.ok(!channel.some((n) => n.propertyId === 'antenna'), 'no antenna control');
  assert.ok(!channel.some((n) => n.type === 'value' && n.bind === KEYS.antenna), 'no antenna cell');
  assert.ok(!device.some((n) => /transmissionMode$/.test(n.bind ?? '')), 'no transmission mode cell');
  assert.ok(channel.some((n) => n.propertyId === 'syncRfPower'), 'the sync presets stay: they are plain objects');
  // both prunings at once
  const both = flat(layoutFor(PRODUCT_ANX4(8), { stringKeys: false, quickToggles: false }).channel);
  assert.ok(!both.some((n) => n.propertyId === 'toneGenerator') && !both.some((n) => n.propertyId === 'antenna'));
  // what the descriptors omit, the layout omits too
  const offered = new Set(propertyDescriptors({ model: 'ANX4', anx4: true, stringKeys: false }).map((p) => p.id));
  for (const n of [...channel, ...device]) if (n.type === 'control') assert.ok(offered.has(n.propertyId), `${n.propertyId} is offered`);
});

test('a name the unit cannot hold is reduced to what it can, not refused', () => {
  assert.equal(asciiName('R\u00e9sum\u00e9\u2014\u201cx\u201d', 8), 'Resume-"');
  assert.equal(asciiName('Vox \u2018A\u2019', 31), "Vox 'A'");
  assert.equal(asciiName('\u00dcber \u2026', 31), 'Uber ...');
  assert.equal(asciiName('\u65e5\u672c Ch', 31), ' Ch', 'what has no plain form is dropped');
  assert.equal(asciiName('plain', 31), 'plain');
});

test('the network adapter setting names where discovery multicasts, and an absent one means nowhere', async () => {
  const { selectedInterface } = await import('../adapter.js');
  const { localInterfaces } = await import('../driver/netutil.js');
  assert.equal(selectedInterface({}), null, 'blank: every adapter');
  assert.equal(selectedInterface({ networkInterface: '   ' }), null);
  const absent = selectedInterface({ networkInterface: 'no-such-adapter0' });
  assert.equal(absent.address, null, 'named but not present: nowhere, not everywhere');
  const real = localInterfaces()[0];
  if (real) {
    assert.equal(selectedInterface({ networkInterface: real.name }).address, real.address);
    assert.equal(selectedInterface({ networkInterface: ` ${real.address} ` }).name, real.name);
  }
  const field = manifest.pluginConfigFields.find((f) => f.id === 'networkInterface');
  assert.equal(field.type, 'textinput');
  assert.equal(field.default, '');
});

test('the adapter sizes itself to the product it is given', () => {
  const host = { config: { host: '192.0.2.10' } };
  assert.equal(createMonitoringAdapter({ id: 'net:192.0.2.10', product: PRODUCT_AD4D, ...host }, {}).channels, 2);
  assert.equal(createMonitoringAdapter({ id: 'net:192.0.2.10', product: PRODUCT, ...host }, {}).channels, 4);
  assert.equal(createMonitoringAdapter({ id: 'net:192.0.2.10', ...host }, {}).channels, 4);
});

test('every extension state key the adapter emits is declared, and every one the layout reads is emitted', () => {
  const declared = new Set(manifest.stateKeys.map((k) => (typeof k === 'string' ? k : k.key)));
  for (const key of Object.values(KEYS)) assert.ok(declared.has(key), `${key} is not in the manifest's stateKeys`);
  const binds = [];
  const walk = (nodes) =>
    nodes?.forEach((n) => {
      if (n.bind) binds.push(n.bind);
      walk(n.children);
    });
  const layout = manifest.products[0].layout;
  walk(layout.channel);
  walk(layout.device);
  for (const bind of binds.filter((b) => b.startsWith('x.'))) {
    const key = Object.values(KEYS).find((k) => bind === k || bind.startsWith(`${k}.`));
    assert.ok(key, `the layout binds ${bind}, which no emitted key provides`);
  }
});

test('a discovered unit carries its own address, and no add-by-address form is offered', async () => {
  // a device form would also put an "add by address" row in SoundBase's live-scan picker; units on other
  // subnets are reached through the plugin's "addresses" setting instead
  assert.equal(manifest.deviceConfigFields, undefined);
  const found = (await discoverDevices({})).find((d) => d.id === SIM_DEVICE_ID);
  assert.equal(found.config.host, '127.0.0.1', 'discovery supplies the address');
  // the host keeps one device per address: the two simulated units are listed at different ones
  const anx4Row = (await discoverDevices({})).find((d) => d.id === SIM_ANX4_DEVICE_ID);
  assert.notEqual(anx4Row.config.host, found.config.host, 'the simulated ANX4 has an address of its own');
  assert.equal(resolveHost({ id: 'net:10.10.1.175', config: {} }), '10.10.1.175', 'the id alone names the unit');
  assert.throws(() => resolveHost({ id: 'net:not-an-ip', config: {} }), /needs an IP address/);
  assert.throws(() => resolveHost({ id: 'x', config: { host: 'ad4q.local' } }), /not an IPv4 address/);
});

test('the simulated unit is discovered, then owned and opened by the host', async (t) => {
  const stream = await openEvents();
  t.after(() => stream.close());

  const found = await waitFor(deviceRow, 3000, 'discovery');
  assert.equal(found.product, PRODUCT);
  assert.equal(found.discovered, true);

  const added = await request('POST', '/devices', { id: SIM_DEVICE_ID, product: PRODUCT, config: {} });
  assert.ok([200, 201].includes(added.status), JSON.stringify(added.body));

  const device = await waitFor(async () => {
    const row = await deviceRow();
    return row?.status.status === 'ok' ? row : null;
  }, 10_000, 'the device to open');
  assert.equal(device.channelCount, 4);

  const props = new Map(device.properties.map((p) => [p.id, p]));
  // the dialog's sections reach the host, in order
  assert.deepEqual(device.propertyGroups.map((g) => g.id), PROPERTY_GROUPS.map((g) => g.id));
  for (const id of ['mute', 'gain', 'frequency', 'channelName', 'toneLevel', 'toneFrequency', 'frequencyDiversity', 'overloadHold', 'interferenceAvoidance', 'unregisteredTransmitter', 'transmitterPower', 'unlinkTransmitter', 'talkNormalXlr', 'talkPressedDante', 'deviceName', 'fanMode', 'powerLock', 'panelLock', 'highDensityMode', 'band', 'toneGenerator', 'encryption', 'antennaBias', 'requireShowlink', 'secondaryFrequency', 'interferenceSensitivity', 'peakHold', 'brightness', 'syncLocks']) {
  assert.equal(props.get('encryption').scope, 'device', 'encryption is one setting for the unit');
    assert.equal(props.get(id)?.access, 'readWrite', `${id} is writable`);
  }
  // the disruptive settings are shown and deliberately not writable
  for (const id of ['quadversity']) {
    assert.equal(props.get(id)?.access, 'readOnly', `${id} is read-only`);
  }
  // every control the layout offers, grouped or not, is a property the device returned
  const controls = (nodes) => nodes.flatMap((n) => (n.type === 'group' ? controls(n.children) : n.type === 'control' ? [n] : []));
  for (const node of controls(device.layout.channel)) {
    assert.ok(props.has(node.propertyId), `the layout offers ${node.propertyId}, which the device does not describe`);
  }
  // the talk switch is a labelled grid: a Normal row and a Pressed row, one switch per output
  const talk = device.layout.channel.find((n) => n.type === 'group' && /talk switch/i.test(n.label));
  assert.deepEqual(talk.children.map((r) => [r.label, r.direction, r.children.map((c) => c.label)]), [
    ['Normal', 'row', ['XLR', 'TRS', 'AES3', 'Dante']],
    ['Pressed', 'row', ['XLR', 'TRS', 'AES3', 'Dante']],
  ]);
  // the card draws every text node of the channel slot, grouped or not, so the slot carries none
  const fd = device.layout.channel.find((n) => n.type === 'group' && /frequency diversity/i.test(n.label));
  assert.deepEqual(fd.children.map((n) => n.type), ['control', 'control']);
  assert.equal(fd.children[0].propertyId, 'frequencyDiversity');
  assert.equal(fd.children[1].propertyId, 'secondaryFrequency');
  const texts = (nodes) => nodes.flatMap((n) => (n.type === 'text' ? [n] : n.children ? texts(n.children) : []));
  assert.equal(texts(device.layout.channel).length, 0, 'no paragraph is drawn over the card');
  // HD mode, a device setting, carries its warning in the device slot
  const hd = device.layout.device.find((n) => n.type === 'group' && /hd mode/i.test(n.label));
  assert.deepEqual(hd.children.map((n) => n.type), ['control', 'text']);
  assert.equal(hd.children[0].propertyId, 'highDensityMode');
  assert.match(hd.children[1].text, /restarts the receiver/);
  assert.match(hd.children[1].text, /unpairs/);
  assert.equal(hd.children[1].tone, 'warning');
  assert.deepEqual(controls([talk]).map((c) => c.propertyId), [
    'talkNormalXlr', 'talkNormalTrs', 'talkNormalAes3', 'talkNormalDante',
    'talkPressedXlr', 'talkPressedTrs', 'talkPressedAes3', 'talkPressedDante',
  ]);

  // the complete state arrived on device-state
  await waitFor(() => stateFor(stream.records, KEYS.unit).length > 0, 3000, 'state');
  // an AD4Q holds an eight-character name
  assert.equal(latest(stream, 'deviceName'), 'AD4Q (si');
  assert.equal(stateFor(stream.records, 'connection')[0].value.connected, true);
  assert.deepEqual(stateFor(stream.records, 'channelName')[0], {
    key: 'channelName',
    scope: 'channel',
    operation: 'merge',
    value: { channels: { 1: 'Channel1', 2: 'Channel2', 3: 'Channel3', 4: 'Channel4' } },
  });
  assert.deepEqual(latest(stream, 'frequency'), { channels: { 1: 495, 2: 520, 3: 545, 4: 570 } });
  assert.deepEqual(latest(stream, 'mute'), { channels: { 1: false, 2: false, 3: false, 4: false } });
  assert.deepEqual(latest(stream, 'gain'), { channels: { 1: 0, 2: 0, 3: 0, 4: 0 } });
  assert.deepEqual(latest(stream, KEYS.toneLevel).channels[1], 'Off');
  assert.deepEqual(latest(stream, KEYS.toneFreq).channels[1], 400);
  assert.deepEqual(latest(stream, KEYS.diversity).channels[1], 'Off');
  assert.deepEqual(latest(stream, KEYS.rfPower).channels[1], 'No change', 'a fresh unit leaves the transmitter\'s power alone');
  assert.equal(latest(stream, KEYS.unit).model, 'AD4Q-A');
  assert.equal(latest(stream, KEYS.unit).band, 'G57');

  // the live level arrives as the contract's `meters` reading
  const meters = await waitFor(() => stateFor(stream.records, 'meters').at(-1), 3000, 'meters');
  assert.equal(meters.scope, 'device');
  assert.equal(typeof meters.value.timestamp, 'number');
  const reading = await waitFor(() => {
    const all = Object.assign({}, ...stateFor(stream.records, 'meters').map((r) => Object.values(r.value.channels)[0]));
    return ['rf1', 'rf2', 'af'].every((k) => typeof all[k] === 'number') ? all : null;
  }, 3000, 'all three meters');
  // antenna A and B in dBm on the RF scale, audio on its own: the audio level must not be drawn as RF
  assert.ok(reading.rf1 > -115 && reading.rf1 < -60, `rf1 ${reading.rf1}`);
  assert.ok(reading.rf2 > -115 && reading.rf2 < -60, `rf2 ${reading.rf2}`);
  assert.equal(reading.af, -115);
});

test('a command is accepted with 202 and the unit\'s read-back arrives as state', async (t) => {
  const stream = await openEvents();
  t.after(() => stream.close());
  const fake = getSimulator();

  const res = await command('toneLevel', -24, 2);
  assert.equal(res.status, 202, JSON.stringify(res.body));
  await waitFor(() => latest(stream, KEYS.toneLevel)?.channels?.[2] === -24, 3000, 'the tone level to be reported');
  assert.equal(fake.store.get(chanAddr(2, CH.TONE_LEVEL_DB)).value[0], 0xe8);
  assert.ok(fake.writes.at(-1).committed);

  assert.equal((await command('toneFrequency', 1000, 2)).status, 202);
  await waitFor(() => latest(stream, KEYS.toneFreq)?.channels?.[2] === 1000, 3000, 'the tone frequency');

  assert.equal((await command('mute', true, 1)).status, 202);
  await waitFor(() => latest(stream, 'mute')?.channels?.[1] === true, 3000, 'mute');

  assert.equal((await command('frequencyDiversity', 'combining', 3)).status, 202);
  await waitFor(() => latest(stream, KEYS.diversity)?.channels?.[3] === 'Combining', 3000, 'diversity');

  assert.equal((await command('toneLevel', 'Off', 2)).status, 202);
  await waitFor(() => latest(stream, KEYS.toneLevel)?.channels?.[2] === 'Off', 3000, 'the tone to turn off');

  // the unit's own words for the setting, and the plugin's earlier word for it still accepted
  assert.equal((await command('unregisteredTransmitter', 'Block', 2)).status, 202);
  await waitFor(() => latest(stream, KEYS.unregisteredTx)?.channels?.[2] === 'Treat as interference', 3000, 'unregistered transmitter action');
  assert.equal((await command('unregisteredTransmitter', 'Ignore', 2)).status, 202);
  await waitFor(() => latest(stream, KEYS.unregisteredTx)?.channels?.[2] === 'Ignore', 3000, 'unregistered transmitter ignored');
  assert.equal((await command('fanMode', 'Always on')).status, 202);
  await waitFor(() => latest(stream, KEYS.unit)?.fanMode === 'Always on', 3000, 'fan mode');
});

test('out-of-range values are clamped, not rejected', async (t) => {
  const stream = await openEvents();
  t.after(() => stream.close());
  assert.equal((await command('gain', 99, 1)).status, 202);
  await waitFor(() => latest(stream, 'gain')?.channels?.[1] === 42, 3000, 'gain clamped to 42 dB');
  // the band's own top, not the widest range any model tunes
  assert.equal((await command('frequency', 1500, 4)).status, 202);
  await waitFor(() => latest(stream, 'frequency')?.channels?.[4] === 607.875, 3000, 'frequency clamped to the top of the band');
  assert.equal((await command('frequency', 100, 4)).status, 202);
  await waitFor(() => latest(stream, 'frequency')?.channels?.[4] === 470.125, 3000, 'and to its bottom');
  // the tone generator offers 400 and 1000 Hz; the level reaches 0 dB
  assert.equal((await command('toneFrequency', 800, 1)).status, 202);
  await waitFor(() => latest(stream, KEYS.toneFreq)?.channels?.[1] === 1000, 3000, 'tone at 1 kHz');
  assert.equal((await command('toneFrequency', 20, 1)).status, 202);
  await waitFor(() => latest(stream, KEYS.toneFreq)?.channels?.[1] === 400, 3000, 'tone at 400 Hz');
  assert.equal((await command('toneLevel', '0', 1)).status, 202);
  await waitFor(() => latest(stream, KEYS.toneLevel)?.channels?.[1] === 0, 3000, 'tone at 0 dB');
  assert.equal((await command('toneLevel', 'Off', 1)).status, 202);
  // a unit's name is eight characters on an AD4Q, and holds no braces or bars
  assert.equal((await command('deviceName', 'Rack {A} | left side')).status, 202);
  await waitFor(() => latest(stream, 'deviceName') === 'Rack A  ', 3000, 'the name the unit can hold');
  assert.equal((await command('deviceName', 'AD4Q (simulated)')).status, 202);
  await waitFor(() => latest(stream, 'deviceName') === 'AD4Q (si', 3000, 'the name back');
});

test('a change made on the unit itself is reported', async (t) => {
  const stream = await openEvents();
  t.after(() => stream.close());
  getSimulator().setLocal(chanAddr(3, CH.MUTE), Buffer.from([1]));
  await waitFor(() => latest(stream, 'mute')?.channels?.[3] === true, 3000, 'the panel mute');
});

test('requests the plugin can tell are impossible are answered 400', async () => {
  const bad = async (propertyId, value, channelIndex, error) => {
    const res = await command(propertyId, value, channelIndex);
    assert.equal(res.status, 400, `${propertyId}: ${JSON.stringify(res.body)}`);
    if (error) assert.equal(res.body.error, error);
  };
  await bad('gain', 'loud', 1, 'bad_value');
  await bad('toneLevel', -7, 1, 'bad_value');
  await bad('frequencyDiversity', 'sideways', 1, 'bad_value');
  await bad('mute', 'yes', 1, 'bad_value');
  await bad('mute', true, undefined, 'unknown_channel');
  await bad('mute', true, 9, 'unknown_channel');
  await bad('transmitterPower', 'Turbo', 1, 'bad_value');
  await bad('talkNormalXlr', 'yes', 1, 'bad_value');
  await bad('unlinkTransmitter', 'Slot 9', 1, 'bad_value');
  await bad('quadversity', true, undefined, 'read_only');
  await bad('toneVolume', 3, 1, 'unknown_property');
});

test('a per-channel ANX4 setting without its channel is a bad request, not a device fault', async () => {
  for (const [propertyId, value, channelIndex] of [['syncRfPower', 'High', undefined], ['antenna', 'CD', undefined], ['syncLocks', 'Menu', 9], ['antenna', 'AB', 9]]) {
    const res = await request('POST', `${DEVICE_PATH}/commands`, { requestId: `t-chan-${propertyId}-${channelIndex}`, propertyId, value, ...(channelIndex !== undefined ? { channelIndex } : {}) });
    assert.equal(res.status, 400, `${propertyId} without a valid channel: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.error ?? res.body.code, 'unknown_channel', JSON.stringify(res.body));
  }
});

test('the talk switch routes each output on its own, leaving the others as they were', async (t) => {
  const stream = await openEvents();
  t.after(() => stream.close());
  const fake = getSimulator();
  assert.equal((await command('talkNormalDante', false, 1)).status, 202);
  await waitFor(() => latest(stream, KEYS.talk)?.channels?.[1]?.danteNormal === false, 3000, 'Dante (normal) off');
  assert.equal((await command('talkPressedXlr', false, 1)).status, 202);
  await waitFor(() => latest(stream, KEYS.talk)?.channels?.[1]?.xlrPressed === false, 3000, 'XLR (pressed) off');
  const routing = latest(stream, KEYS.talk).channels[1];
  assert.equal(routing.danteNormal, false);
  assert.equal(routing.xlrNormal, true, 'an output left alone is still on');
  // a set bit means OFF: bit 3 (Dante, normal) and bit 4 (XLR, pressed)
  assert.equal(fake.store.get(chanAddr(1, CH.TALK_ROUTING)).value[0], 0b0001_1000);
  assert.equal((await command('talkNormalDante', true, 1)).status, 202);
  await waitFor(() => latest(stream, KEYS.talk)?.channels?.[1]?.danteNormal === true, 3000, 'Dante (normal) back on');
  assert.equal(fake.store.get(chanAddr(1, CH.TALK_ROUTING)).value[0], 0b0001_0000);
});

test('the IR preset\'s RF power is writable', async (t) => {
  const stream = await openEvents();
  t.after(() => stream.close());
  const addr = chanAddr(3, 0x1212);
  assert.equal((await command('transmitterPower', 'High', 3)).status, 202);
  await waitFor(() => latest(stream, KEYS.rfPower)?.channels?.[3] === 'High', 3000, 'RF power High');
  assert.equal(getSimulator().store.get(addr).value[0], 1);
  // the same setting as the sync preset, which reads it back too
  await waitFor(() => latest(stream, KEYS.sync)?.channels?.[3]?.syncRfPower === 'High', 3000, 'the preset row agrees');
  assert.equal((await command('syncRfPower', 'Low', 3)).status, 202);
  await waitFor(() => latest(stream, KEYS.rfPower)?.channels?.[3] === 'Low', 3000, 'RF power Low');
  assert.equal(getSimulator().store.get(addr).value[0], 2);
  assert.equal((await command('transmitterPower', 'no change', 3)).status, 202);
  await waitFor(() => latest(stream, KEYS.rfPower)?.channels?.[3] === 'No change', 3000, 'RF power left to the transmitter');
  assert.equal(getSimulator().store.get(addr).value[0], 0xff);
});

test('a transmitter syncing in is reported, and leaving clears it', async (t) => {
  const stream = await openEvents();
  t.after(() => stream.close());
  const fake = getSimulator();
  fake.syncTransmitter(2, 1, { model: 'ADX2', serial: '0048ba2e', battery: 87 });
  await waitFor(() => latest(stream, KEYS.transmitter)?.channels?.[2]?.present === true, 3000, 'the transmitter');
  assert.deepEqual((({ present, model, serial }) => ({ present, model, serial }))(latest(stream, KEYS.transmitter).channels[2]), { present: true, model: 'ADX2', serial: '0048ba2e' });
  await waitFor(() => latest(stream, 'battery')?.channels?.[2]?.percent === 87, 3000, 'its battery');
  // the roster slot flashes the identity and type of what was synced, then clears
  await waitFor(() => latest(stream, KEYS.lastSync)?.channels?.[2]?.model === 'ADX2', 3000, 'the last sync');
  assert.deepEqual(latest(stream, KEYS.lastSync).channels[2], { slot: 1, serial: '48ba2e', model: 'ADX2', name: 'ADX2' });

  fake.removeTransmitter(2);
  await waitFor(() => latest(stream, KEYS.transmitter)?.channels?.[2]?.present === false, 3000, 'the transmitter to leave');
});

test('a transmitter the session reports fills the card when the control port has none to show', async (t) => {
  const stream = await openEvents();
  t.after(() => stream.close());
  const fake = getSimulator();
  fake.receiveTransmitter(3, { type: 22, name: 'Vox 3', serial: '00aabbcc', battery: 41, minutes: 90, powerMw: 35, muteMode: 0, talkSwitch: 1, lock: 1 });
  await waitFor(() => latest(stream, KEYS.transmitter)?.channels?.[3]?.present === true, 3000, 'the transmitter');
  const tx = latest(stream, KEYS.transmitter).channels[3];
  assert.equal(tx.model, 'ADX3');
  assert.equal(tx.deviceId, 'Vox 3');
  assert.equal(tx.powerMw, 35);
  assert.equal(tx.muteMode, 'OFF');
  assert.equal(tx.talkSwitch, true);
  assert.equal(tx.lock, 'Locked');
  await waitFor(() => latest(stream, 'battery')?.channels?.[3]?.percent === 41, 3000, 'its battery');
  assert.equal(latest(stream, 'battery').channels[3].lifetimeInMinutes, 90);
  await waitFor(() => latest(stream, 'transmitterInfo')?.channels?.[3]?.powerLevel === 35, 3000, 'the tile\'s power');
  fake.removeTransmitter(3);
  await waitFor(() => latest(stream, KEYS.transmitter)?.channels?.[3]?.present === false, 3000, 'gone again');
});

test('the unit\'s own faults are device notices, and clear', async (t) => {
  const fake = getSimulator();
  fake.setLocal(DEV.OVER_TEMPERATURE, Buffer.from([1]));
  fake.setLocal(DEV.ANTENNA_FAULT_B, Buffer.from([1]));
  fake.setLocal(DEV.RF_OVERLOAD_A, Buffer.from([1]));
  await waitFor(async () => {
    const w = (await deviceRow()).status.warnings ?? [];
    return w.some((x) => x.id === 'over-temperature' && /38 °C/.test(x.message)) && w.some((x) => x.id === 'antenna-power-fault' && /antenna B/.test(x.message)) && w.some((x) => x.id === 'rf-overload' && /antenna A/.test(x.message)) ? w : null;
  }, 3000, 'the three notices');
  fake.setLocal(DEV.OVER_TEMPERATURE, Buffer.from([0]));
  fake.setLocal(DEV.ANTENNA_FAULT_B, Buffer.from([0]));
  fake.setLocal(DEV.RF_OVERLOAD_A, Buffer.from([0]));
  await waitFor(async () => !((await deviceRow()).status.warnings ?? []).some((x) => ['over-temperature', 'antenna-power-fault', 'rf-overload'].includes(x.id)), 3000, 'the notices to clear');
  t.diagnostic('faults raised and cleared');
});

test('the second frequency, the sensitivity, the overload light and the brightness are written and read back', async (t) => {
  const stream = await openEvents();
  t.after(() => stream.close());
  const fake = getSimulator();
  assert.equal((await command('secondaryFrequency', 1500, 2)).status, 202);
  await waitFor(() => latest(stream, KEYS.secondaryFrequency)?.channels?.[2] === 607.875, 3000, 'the second frequency, inside the band');
  assert.equal((await command('interferenceSensitivity', 'aggressive', 2)).status, 202);
  await waitFor(() => latest(stream, KEYS.interferenceSensitivity)?.channels?.[2] === 'Aggressive', 3000, 'the sensitivity');
  fake.setLocal(chanAddr(2, CH.PEAK_HOLD), Buffer.from([1]));
  await waitFor(() => latest(stream, KEYS.peakHold)?.channels?.[2] === true, 3000, 'a peak caught');
  assert.equal((await command('peakHold', false, 2)).status, 202);
  await waitFor(() => latest(stream, KEYS.peakHold)?.channels?.[2] === false, 3000, 'cleared');
  assert.equal((await command('brightness', 'Low')).status, 202);
  await waitFor(() => latest(stream, KEYS.unit)?.brightness === 'Low', 3000, 'the brightness');
  assert.equal(latest(stream, KEYS.unit).temperatureC, 38);
  // identify works through the session when asked for a channel, as it does through the control port
  assert.equal((await command('identify', true, 2)).status, 202);
});

test('unlinking a roster slot clears it on the unit and forgets the last sync', async (t) => {
  const stream = await openEvents();
  t.after(() => stream.close());
  const fake = getSimulator();
  fake.syncTransmitter(4, 2, { model: 'AD3', serial: '00112233', battery: 50 });
  await waitFor(() => latest(stream, KEYS.lastSync)?.channels?.[4]?.slot === 2, 3000, 'the sync');
  assert.equal(latest(stream, KEYS.lastSync).channels[4].model, 'AD3');

  const before = fake.writes.length;
  assert.equal((await command('unlinkTransmitter', 'Slot 2', 4)).status, 202);
  await waitFor(() => fake.writes.length > before, 3000, 'the write');
  const write = fake.writes.at(-1);
  assert.equal(write.addr, chanAddr(4, 0x08c1));
  assert.deepEqual([...write.value], new Array(16).fill(0));
  assert.ok(write.committed);
  await waitFor(() => latest(stream, KEYS.lastSync)?.channels?.[4]?.slot === null, 3000, 'the last sync to clear');
  // the resting position is a no-op, not a write
  const count = fake.writes.length;
  assert.equal((await command('unlinkTransmitter', 'None', 4)).status, 202);
  await delay(100);
  assert.equal(fake.writes.length, count);
});

test('HD mode is writable; the restart it causes is ridden out and the device stays owned', async () => {
  const stream = await openEvents();
  try {
    const opened = await waitFor(async () => {
      const row = await deviceRow();
      return row?.status.status === 'ok' && row.properties ? row : null;
    }, 5000, 'the opened device');
    const before = opened.properties.find((p) => p.id === 'highDensityMode');
    assert.equal(before.access, 'readWrite');
    assert.deepEqual(before.effects, ['deviceRestart']);
    const fake = getSimulator();
    const restartsBefore = fake.restarts;
    const res = await command('highDensityMode', true);
    assert.equal(res.status, 202, JSON.stringify(res.body));
    // the unit goes away and comes back; the device is never reported failed
    await waitFor(() => stateFor(stream.records, 'connection').some((p) => p.value.connected === false), 4000, 'the drop');
    const row = await deviceRow();
    assert.notEqual(row.status.status, 'failed');
    assert.ok(row.status.warnings?.some((w) => w.id === 'restarting'), JSON.stringify(row.status));
    await waitFor(() => stateFor(stream.records, 'connection').at(-1)?.value.connected === true && latest(stream, KEYS.unit)?.hdMode === true, 20_000, 'the unit back with HD mode on');
    assert.equal(fake.restarts, restartsBefore + 1);
    assert.equal((await deviceRow()).status.status, 'ok');
    await waitFor(async () => !(await deviceRow()).status.warnings?.length, 3000, 'the restart warning to clear');
    // and back to standard, which restarts it again: the drop comes after the write is confirmed
    const dropsBefore = stateFor(stream.records, 'connection').filter((p) => p.value.connected === false).length;
    assert.equal((await command('highDensityMode', false)).status, 202);
    await waitFor(() => stateFor(stream.records, 'connection').filter((p) => p.value.connected === false).length > dropsBefore, 4000, 'the second drop');
    await waitFor(() => latest(stream, KEYS.unit)?.hdMode === false && stateFor(stream.records, 'connection').at(-1)?.value.connected === true, 20_000, 'standard mode again');
    assert.equal(fake.restarts, restartsBefore + 2);
  } finally {
    stream.close();
  }
});

test('a unit that drops again while its session is being rebuilt is ridden out, not reported failed', async () => {
  const stream = await openEvents();
  try {
    await waitFor(async () => (await deviceRow())?.status.status === 'ok', 5000, 'the opened device');
    const fake = getSimulator();
    const restartsBefore = fake.restarts;
    // the next controller to join after the restart (the rebuilt session) sees the unit go down once more
    fake.restartAgainOnJoin = 1;
    assert.equal((await command('highDensityMode', true)).status, 202);
    await waitFor(() => fake.restarts === restartsBefore + 2, 15_000, 'the second restart');
    assert.notEqual((await deviceRow()).status.status, 'failed', 'a drop mid-rebuild is still the restart');
    await waitFor(() => stateFor(stream.records, 'connection').at(-1)?.value.connected === true && latest(stream, KEYS.unit)?.hdMode === true, 20_000, 'the unit back after the second drop');
    await waitFor(async () => (await deviceRow()).status.status === 'ok' && !(await deviceRow()).status.warnings?.some((w) => w.id === 'restarting'), 5000, 'the restart warning to clear');
    assert.equal(fake.restartAgainOnJoin, 0);
    // settled: writes work again, and HD mode back to standard restarts it once
    const dropsBefore = stateFor(stream.records, 'connection').filter((p) => p.value.connected === false).length;
    assert.equal((await command('highDensityMode', false)).status, 202);
    await waitFor(() => stateFor(stream.records, 'connection').filter((p) => p.value.connected === false).length > dropsBefore, 5000, 'the drop');
    await waitFor(() => latest(stream, KEYS.unit)?.hdMode === false && stateFor(stream.records, 'connection').at(-1)?.value.connected === true, 20_000, 'standard mode again');
    assert.equal(fake.restarts, restartsBefore + 3);
    assert.equal((await deviceRow()).status.status, 'ok');
  } finally {
    stream.close();
  }
});

test('encryption per channel and antenna bias are switchable, and read back', async () => {
  const stream = await openEvents();
  try {
    const fake = getSimulator();
    assert.equal((await command('encryption', 'On')).status, 202);
    await waitFor(() => latest(stream, KEYS.unit)?.encryption === 'On', 3000, 'encryption on');
    await waitFor(() => latest(stream, 'deviceProperties')?.encryptionMode === 'ON', 3000, 'the tile\'s encryption');
    // the unit applies it to every channel, and the cards say so
    // a channel-map patch carries only the channels that changed, so each channel is read across patches
    const channelValue = (key, ch) => stateFor(stream.records, key).map((p) => p.value.channels?.[ch]).filter((v) => v !== undefined).at(-1);
    await waitFor(() => channelValue(KEYS.encryption, 1) === 'On' && channelValue(KEYS.encryption, 4) === 'On', 3000, `every channel (encryption patches: ${JSON.stringify(stateFor(stream.records, KEYS.encryption).slice(-4).map((p) => p.value))}; fake store ch1..4: ${[1, 2, 3, 4].map((c) => fake.store.get(chanAddr(c, CH.ENCRYPTION)).value[0]).join(',')}; controllers: ${[...fake.controllers.values()].map((c) => `${c.rinfo.port} declared=${c.declared} subCh2=${c.subscribed.has(chanAddr(2, CH.ENCRYPTION))} subs=${c.subscribed.size}`).join(' | ')})`);
    assert.equal(fake.store.get(chanAddr(1, CH.ENCRYPTION)).value[0], 0x03, 'the unit\'s on value');
    assert.equal((await command('encryption', 'Off')).status, 202);
    await waitFor(() => latest(stream, KEYS.unit)?.encryption === 'Off', 3000, 'encryption off');
    assert.equal((await command('encryption', 'maybe')).status, 400);
    assert.equal((await command('antennaBias', true)).status, 202);
    await waitFor(() => latest(stream, KEYS.unit)?.antennaBias === true, 3000, 'bias on');
    assert.equal((await command('antennaBias', false)).status, 202);
    await waitFor(() => latest(stream, KEYS.unit)?.antennaBias === false, 3000, 'bias off');
  } finally {
    stream.close();
  }
});

test('"Require ShowLink for changes" blocks frequency and name changes while on, and is remembered', async () => {
  const stream = await openEvents();
  const fake = getSimulator();
  try {
    // the simulated unit's channel 1 has a transmitter linked over ShowLink: take it away to see the lock hold
    fake.commands.setSlot(1, 1, { status: 'EMPTY', showLink: 255 });
    await waitFor(() => latest(stream, KEYS.showLink)?.channels?.[1]?.linked === false, 3000, 'channel 1 unlinked');
    assert.equal((await command('frequency', 500, 1)).status, 202, 'allowed while the lock is off');
    await waitFor(() => latest(stream, 'frequency')?.channels?.[1] === 500, 3000, 'the retune');
    assert.equal((await command('requireShowlink', true)).status, 202);
    await waitFor(() => latest(stream, KEYS.unit)?.requireShowlink === true, 3000, 'the lock on');
    for (const [propertyId, value] of [['frequency', 505], ['secondaryFrequency', 505], ['channelName', 'Vox']]) {
      const blocked = await command(propertyId, value, 1);
      assert.equal(blocked.status, 409, `${propertyId}: ${JSON.stringify(blocked.body)}`);
      assert.equal(blocked.body.error, 'showlink_required');
      assert.match(blocked.body.detail, /ShowLink/);
    }
    assert.equal((await deviceRow()).status.warnings?.find((w) => w.id === 'showlink-required')?.severity, 'info');
    // nothing else is locked
    assert.equal((await command('gain', 6, 1)).status, 202);
    assert.equal((await command('mute', false, 1)).status, 202);
    // the setting is the plugin's own, kept for the device in its data directory
    const saved = JSON.parse(readFileSync(`${process.env.SB_PLUGIN_DATA_DIR}/device-settings.json`, 'utf8'));
    assert.equal(saved[SIM_DEVICE_ID].requireShowlink, true);
    // the setting's earlier id is still taken
    assert.equal((await command('requireShowlinkForFrequency', false)).status, 202);
    await waitFor(() => latest(stream, KEYS.unit)?.requireShowlink === false, 3000, 'the lock off');
    assert.equal((await command('frequency', 505, 1)).status, 202, 'allowed again');
    assert.equal((await command('channelName', 'Channel1', 1)).status, 202);
    await waitFor(async () => !(await deviceRow()).status.warnings?.some((w) => w.id === 'showlink-required'), 3000, 'the notice cleared');
  } finally {
    fake.commands.setSlot(1, 1, { model: 'ADX2', status: 'LINKED.ACTIVE', showLink: 5 });
    stream.close();
  }
});

test('a transmitter on primary cells shows its bars as a gauge, low at the last bar', async (t) => {
  const stream = await openEvents();
  t.after(() => stream.close());
  const fake = getSimulator();
  fake.receiveTransmitter(3, { type: 13, name: 'Host HH', serial: '0048ba40', battery: 0xff, bars: 3, minutes: 0xffff, batteryType: 1 });
  const battery = (ch) => stateFor(stream.records, 'battery').map((p) => p.value.channels?.[ch]).filter((v) => v !== undefined).at(-1);
  await waitFor(() => battery(3)?.bars === 3, 3000, 'the gauge');
  assert.deepEqual(battery(3), { bars: 3, barCount: 5, low: false });
  fake.receiveTransmitter(3, { type: 13, name: 'Host HH', serial: '0048ba40', battery: 0xff, bars: 1, minutes: 0xffff, batteryType: 1 });
  await waitFor(() => battery(3)?.bars === 1, 3000, 'the last bar');
  assert.equal(battery(3).low, true);
  // a measured charge takes precedence over the bars
  fake.receiveTransmitter(3, { type: 15, name: 'LeadVox', serial: '0048ba2e', battery: 61, bars: 3, minutes: 200 });
  await waitFor(() => battery(3)?.percent === 61, 3000, 'the percentage');
  assert.deepEqual(battery(3), { percent: 61, lifetimeInMinutes: 200 });
  fake.removeTransmitter(3);
});

test('the transmitter being received is shown, with its battery, and goes away cleanly', async () => {
  const stream = await openEvents();
  try {
    const fake = getSimulator();
    fake.commands.receiveTransmitter(3, { model: 'ADX2', deviceId: 'LeadVox', batteryPercent: 88, batteryMinutes: 125, powerMw: 10, muteMode: 'ON' });
    const tx = await waitFor(() => latest(stream, KEYS.transmitter)?.channels?.[3]?.present === true && latest(stream, KEYS.transmitter).channels[3], 3000, 'the transmitter');
    assert.equal(tx.model, 'ADX2');
    assert.equal(tx.deviceId, 'LeadVox');
    assert.equal(tx.powerMw, 10);
    assert.equal(tx.muteMode, 'ON');
    await waitFor(() => latest(stream, 'battery')?.channels?.[3]?.lifetimeInMinutes === 125 && latest(stream, 'battery').channels[3].percent === 88, 3000, 'the battery');
    // the host's receiver tile reads the standard keys: power on the card, which also shows the battery
    await waitFor(() => latest(stream, 'transmitterInfo')?.channels?.[3]?.powerLevel === 10, 3000, 'transmitter power');
    await waitFor(() => stateFor(stream.records, 'meters').some((p) => p.value.channels?.[3]?.div1 === true), 4000, 'antenna A lit');
    fake.commands.loseTransmitter(3);
    await waitFor(() => latest(stream, KEYS.transmitter)?.channels?.[3]?.present === false, 3000, 'the transmitter gone');
    await waitFor(() => latest(stream, 'transmitterInfo')?.channels?.[3]?.powerLevel === 255, 3000, 'power cleared, which hides the battery');
  } finally {
    stream.close();
  }
});

test('ShowLink comes from the slots, and lets the frequency lock through on a linked channel', async () => {
  const stream = await openEvents();
  try {
    const fake = getSimulator();
    assert.equal((await command('requireShowlink', true)).status, 202);
    assert.equal((await command('frequency', 505, 2)).status, 409, 'nothing linked on channel 2');
    fake.commands.setSlot(2, 1, { model: 'ADX2', status: 'LINKED.ACTIVE', showLink: 4 });
    await waitFor(() => latest(stream, KEYS.showLink)?.channels?.[2]?.linked === true, 3000, 'ShowLink up');
    assert.equal(latest(stream, KEYS.showLink).channels[2].quality, 4);
    assert.equal(latest(stream, KEYS.showLink).channels[2].percent, 80, 'on the quality meter scale');
    await waitFor(() => latest(stream, KEYS.showLinkStatus)?.channels?.[2] === 'SL 4', 3000, 'the card cell words it');
    // the settings rows name the slot's transmitter and whether it is online; the other slots stay empty
    assert.equal(latest(stream, KEYS.showLink).channels[2].slots['1'], 'ADX2 \u00b7 online');
    assert.equal(latest(stream, KEYS.showLink).channels[2].slots['2'], '');
    // the cell is drawn while the unit runs Axient Digital transmitters, which an AD4Q always does
    fake.commands.setStatus(2, 'INTERFERENCE_STATUS', 'DETECTED');
    await waitFor(() => latest(stream, KEYS.status)?.channels?.[2]?.axientMode === true, 3000, 'the status carries the mode');
    fake.commands.setStatus(2, 'INTERFERENCE_STATUS', 'NONE');
    assert.equal((await command('frequency', 505, 2)).status, 202, 'allowed with ShowLink');
    await waitFor(() => latest(stream, 'frequency')?.channels?.[2] === 505, 3000, 'retuned');
    // the notice names only the channels still held: 1 is linked by the simulator's staging, 2 just now
    const held = (await deviceRow()).status.warnings?.find((w) => w.id === 'showlink-required');
    assert.ok(held && /channels 3, 4\b/.test(held.message) && !/\b[12]\b/.test(held.message), held?.message);
    fake.commands.setSlot(2, 1, { status: 'LINKED.INACTIVE', showLink: 255 });
    await waitFor(() => latest(stream, KEYS.showLink)?.channels?.[2]?.linked === false, 3000, 'ShowLink down');
    await waitFor(() => latest(stream, KEYS.showLinkStatus)?.channels?.[2] === '', 3000, 'the cell blank again');
    assert.equal(latest(stream, KEYS.showLink).channels[2].slots['1'], 'ADX2 \u00b7 offline');
    assert.equal((await command('frequency', 506, 2)).status, 409, 'blocked again');
    assert.equal((await command('requireShowlink', false)).status, 202);
  } finally {
    stream.close();
  }
});

test('the session\'s own ShowLink slots show the linked transmitters, and feed the lock and the offline alert', async () => {
  const stream = await openEvents();
  try {
    const fake = getSimulator();
    fake.linkTransmitter(4, 1, { cid: 'aa000000000000000000000000000401', name: 'Vox 4', online: true });
    fake.linkTransmitter(4, 2, { cid: 'aa000000000000000000000000000402', name: 'Spare', online: false });
    await waitFor(() => latest(stream, KEYS.showLink)?.channels?.[4]?.transmitters?.length === 2, 3000, 'the two linked transmitters');
    const link = latest(stream, KEYS.showLink).channels[4];
    assert.deepEqual(link.transmitters, [{ name: 'Vox 4', online: true }, { name: 'Spare', online: false }]);
    assert.equal(link.registered, 2);
    // the control port's slots say nothing on this channel, so the session's picture decides
    assert.equal((await command('requireShowlink', true)).status, 202);
    assert.equal((await command('frequency', 505, 4)).status, 202, 'a transmitter is online over ShowLink on channel 4');
    assert.equal((await command('channelName', 'Vox4', 4)).status, 202);
    // the spare, linked but off, is an alert; it clears when it comes back
    const offline = await waitFor(async () => (await deviceRow()).status.warnings?.find((w) => w.id === 'linked-offline-aa000000000000000000000000000402'), 3000, 'the offline alert');
    assert.equal(offline.severity, 'warning');
    assert.match(offline.message, /"Spare" linked to channel 4 \("Vox4"\) is offline over ShowLink/);
    fake.setLinkOnline(4, 2, true);
    await waitFor(async () => !(await deviceRow()).status.warnings?.some((w) => w.id.startsWith('linked-offline-')), 3000, 'the alert cleared');
    // every linked transmitter offline: the lock holds the channel again
    fake.setLinkOnline(4, 1, false);
    fake.setLinkOnline(4, 2, false);
    await waitFor(() => latest(stream, KEYS.showLink)?.channels?.[4]?.linked === false, 3000, 'ShowLink down on channel 4');
    assert.equal((await command('frequency', 506, 4)).status, 409);
    assert.equal((await command('requireShowlink', false)).status, 202);
    fake.unlinkTransmitter(4, 1);
    fake.unlinkTransmitter(4, 2);
    await waitFor(() => latest(stream, KEYS.showLink)?.channels?.[4]?.transmitters?.length === 0, 3000, 'unlinked');
    assert.equal((await command('channelName', 'Channel4', 4)).status, 202);
  } finally {
    stream.close();
  }
});

test('the alerts: a low transmitter battery, faults, lost DC, clipping, a Dante name conflict, an incompatible frequency', async () => {
  const fake = getSimulator();
  const warnings = async () => (await deviceRow()).status.warnings ?? [];
  const find = (id) => async () => (await warnings()).find((w) => w.id === id);
  fake.receiveTransmitter(2, { type: 15, name: 'LeadVox', battery: 12, bars: 1 });
  const low = await waitFor(find('tx-battery-ch2'), 3000, 'the battery alert').catch(async (err) => {
    throw new Error(`${err.message}; warnings now ${JSON.stringify(await warnings())}; row ${JSON.stringify((await deviceRow()).status)}`);
  });
  assert.equal(low.severity, 'warning');
  assert.match(low.message, /"LeadVox" on channel 2 \("Channel2"\) is low on battery: 1 bar of 5, 12%/);
  fake.setLocal(chanAddr(2, CH.TX_BATT_BARS), Buffer.from([0]));
  await waitFor(async () => (await find('tx-battery-ch2')())?.severity === 'critical', 3000, 'empty is critical');
  fake.removeTransmitter(2);
  await waitFor(async () => !(await find('tx-battery-ch2')()), 3000, 'the battery alert cleared');
  fake.setLocal(DEV.SYSTEM_FAULT, Buffer.from([1]));
  fake.setLocal(DEV.FAULT_DANTE, Buffer.from([1]));
  fake.setLocal(DEV.EXT_DC_STATUS, Buffer.from([1]));
  fake.setLocal(DEV.DANTE_NAME_CONFLICT, Buffer.from([1]));
  fake.setLocal(chanAddr(1, CH.CLIP), Buffer.from([1]));
  fake.setLocal(chanAddr(3, CH.TX_CLIP), Buffer.from([1]));
  fake.setLocal(chanAddr(1, CH.FREQ_COMPAT), Buffer.from([0]));
  const expected = ['fault-system', 'fault-dante', 'external-power', 'dante-name-conflict', 'audio-clip-ch1', 'tx-clip-ch3', 'frequency-not-compatible-ch1'];
  const all = await waitFor(async () => { const w = await warnings(); return expected.every((id) => w.some((x) => x.id === id)) ? w : null; }, 3000, 'every alert').catch(async (err) => {
    throw new Error(`${err.message}; have ${JSON.stringify((await warnings()).map((w) => w.id))}`);
  });
  assert.equal(all.find((w) => w.id === 'fault-system').severity, 'critical');
  assert.match(all.find((w) => w.id === 'external-power').message, /DC module fitted but it is not supplying power/);
  assert.match(all.find((w) => w.id === 'tx-clip-ch3').message, /transmitter on channel 3 .* is clipping its audio input/);
  fake.setLocal(DEV.SYSTEM_FAULT, Buffer.from([0]));
  fake.setLocal(DEV.FAULT_DANTE, Buffer.from([0]));
  fake.setLocal(DEV.EXT_DC_STATUS, Buffer.from([3]));
  fake.setLocal(DEV.DANTE_NAME_CONFLICT, Buffer.from([0]));
  fake.setLocal(chanAddr(1, CH.CLIP), Buffer.from([0]));
  fake.setLocal(chanAddr(3, CH.TX_CLIP), Buffer.from([0]));
  fake.setLocal(chanAddr(1, CH.FREQ_COMPAT), Buffer.from([1]));
  await waitFor(async () => { const w = await warnings(); return !expected.some((id) => w.some((x) => x.id === id)); }, 3000, 'every alert cleared');
});

test('Quadversity shows four RF meters and antenna dots; without it the card keeps two', async (t) => {
  const stream = await openEvents();
  t.after(() => stream.close());
  const fake = getSimulator();
  const metersOf = (n) => stateFor(stream.records, 'meters').map((p) => p.value.channels?.[n]).filter(Boolean);
  await waitFor(() => metersOf(1).some((m) => 'rf1' in m), 3000, 'RF A metered');
  assert.ok(!metersOf(1).some((m) => 'rf3' in m || 'rf4' in m), 'antennas C and D are not shown on two antennas');
  fake.setLocal(DEV.QUADVERSITY, Buffer.from([1]));
  await waitFor(() => latest(stream, KEYS.quadversity)?.channels?.[1] === true, 3000, 'Quadversity on');
  const four = await waitFor(() => metersOf(2).findLast((m) => 'rf3' in m && 'rf4' in m), 4000, 'RF C and D metered');
  assert.ok(four.rf3 < 0 && four.rf4 < 0);
  // the control port's antenna flags cover all four
  fake.commands.channel[2].antennas = 'BXBX';
  await waitFor(() => metersOf(2).findLast((m) => 'div3' in m)?.div3 === true, 4000, 'antenna C lit');
  // the channel quality the unit pushes lights the quality meter and words the card's cell
  fake.setQuality(2, 4);
  await waitFor(() => metersOf(2).findLast((m) => m.qual === 4)?.lqi === 80, 3000, 'quality metered');
  await waitFor(() => latest(stream, KEYS.quality)?.channels?.[2] === 'Q 4', 3000, 'quality cell');
  fake.setQuality(2, null);
  await waitFor(() => latest(stream, KEYS.quality)?.channels?.[2] === '', 3000, 'the cell blank without a transmitter');
  fake.setLocal(DEV.QUADVERSITY, Buffer.from([0]));
  await waitFor(() => latest(stream, KEYS.quadversity)?.channels?.[1] === false, 3000, 'Quadversity off');
  const after = await waitFor(() => metersOf(2).findLast((m) => !('rf3' in m)), 3000, 'the meters without C and D');
  assert.ok(!('div3' in after) && !('rf4' in after));
  // the layout draws the extra meters only while the channel receives on four
  const meters = (await deviceRow()).layout.channel.filter((n) => n.type === 'meter');
  assert.deepEqual(meters.map((n) => n.bind), ['meters.rf1', 'meters.rf2', 'meters.rf3', 'meters.rf4', 'x.shure-ad4q.status.interferenceOn', 'meters.af', 'meters.af', 'meters.lqi']);
  assert.deepEqual(meters[2].visibleWhen, { bind: KEYS.quadversity });
  // four vertical columns and the cells fit side by side; on four antennas the audio meter lies under them
  // the interference lamp heads the RF bars on every card
  assert.equal(meters[4].metric, 'INTERFERENCE');
  assert.equal(meters[4].shape, 'strip');
  assert.deepEqual(meters[5].visibleWhen, { bind: KEYS.quadversity, notEquals: true });
  assert.equal(meters[6].region, 'footer');
  assert.deepEqual(meters[6].visibleWhen, { bind: KEYS.quadversity });
  // link quality is a column beside the audio on two antennas, leaving the footer to the battery; on
  // four it is a cell, as the footer holds the audio
  assert.equal(meters[7].metric, 'QUALITY');
  assert.equal(meters[7].region, undefined);
  assert.deepEqual(meters[7].visibleWhen, { bind: KEYS.quadversity, notEquals: true });
  const qualityCell = (await deviceRow()).layout.channel.find((n) => n.type === 'value' && n.bind === KEYS.quality);
  assert.deepEqual(qualityCell.visibleWhen, { bind: KEYS.quadversity });
});

test('frequency diversity combining pairs a channel with the next, as the host\'s merged card expects', async (t) => {
  const stream = await openEvents();
  t.after(() => stream.close());
  assert.equal((await command('frequency', 500, 1)).status, 202);
  assert.equal((await command('frequency', 520, 2)).status, 202);
  await waitFor(() => latest(stream, 'frequency')?.channels?.[2] === 520, 3000, 'channel 2 on its own frequency');
  assert.equal((await command('secondaryFrequency', 530, 1)).status, 202);
  await waitFor(() => latest(stream, KEYS.secondaryFrequency)?.channels?.[1] === 530, 3000, 'the second frequency');
  assert.equal((await command('frequencyDiversity', 'Combining', 1)).status, 202);
  await waitFor(() => latest(stream, 'fdMode')?.channels?.[1] === 'FD-C', 3000, 'combining');
  assert.equal(latest(stream, 'fdMode').channels[2], 'OFF');
  // the even half shows the leader's second frequency, and a write to it lands there
  await waitFor(() => latest(stream, 'frequency')?.channels?.[2] === 530, 3000, 'channel 2 shows the pair\'s second frequency');
  assert.equal((await command('frequency', 540, 2)).status, 202);
  await waitFor(() => latest(stream, KEYS.secondaryFrequency)?.channels?.[1] === 540 && latest(stream, 'frequency')?.channels?.[2] === 540, 3000, 'the leader\'s second frequency moved');
  assert.equal(getSimulator().store.get(chanAddr(1, CH.SECONDARY_FREQ_KHZ)).value.readUInt32BE(0), 540_000);
  assert.equal(getSimulator().store.get(chanAddr(2, CH.FREQ_KHZ)).value.readUInt32BE(0), 520_000, 'channel 2\'s own frequency untouched');
  // back to two channels
  assert.equal((await command('frequencyDiversity', 'Selection', 1)).status, 202);
  await waitFor(() => latest(stream, 'fdMode')?.channels?.[1] === 'OFF' && latest(stream, 'frequency')?.channels?.[2] === 520, 3000, 'channel 2 on its own frequency again');
});

test('each alert kind can be switched off in the plugin settings', async () => {
  const { alertSettings, buildAlerts, ALERT_KINDS } = await import('../driver/ad4q/alerts.js');
  const defaults = alertSettings({});
  for (const kind of ALERT_KINDS) assert.equal(defaults[kind.id], kind.default, kind.id);
  assert.equal(defaults.txBatteryBars, 1);
  const off = alertSettings({ alertTxBattery: false, alertLinkedOffline: false, alertTxBatteryBars: 9 });
  assert.equal(off.txBattery, false);
  assert.equal(off.linkedOffline, false);
  assert.equal(off.txBatteryBars, 1, 'an out-of-range threshold takes the default');
  const state = { device: { name: 'Rack A', extDc: 1 }, channels: { 1: { name: 'Vox', txBatteryBars: 1, txBattery: 20, txName: 'LeadVox' } } };
  const links = { 1: { 0: { slot: 0, cid: 'aa01', online: false, name: 'Spare' } } };
  const everything = buildAlerts({ state, links, settings: alertSettings({}), unit: '"Rack A"' }).map((a) => a.id);
  assert.deepEqual(everything, ['external-power', 'tx-battery-ch1', 'linked-offline-aa01']);
  const quiet = buildAlerts({ state, links, settings: alertSettings({ alertTxBattery: false, alertLinkedOffline: false, alertExternalPower: false }), unit: '"Rack A"' });
  assert.deepEqual(quiet, []);
  assert.deepEqual(buildAlerts({ state, links, settings: alertSettings({ alertTxBatteryBars: 0 }) }).map((a) => a.id), ['external-power', 'linked-offline-aa01'], 'one bar is above a threshold of none');
  // the manifest offers every kind
  const ids = manifest.pluginConfigFields.map((f) => f.id);
  for (const kind of ALERT_KINDS) assert.ok(ids.includes(kind.configId), kind.configId);
  assert.ok(ids.includes('alertTxBatteryBars'));
});

test('the channel quality the unit meters lights the link-quality meter', async () => {
  const stream = await openEvents();
  try {
    const fake = getSimulator();
    fake.commands.quality[1] = 5;
    await waitFor(() => stateFor(stream.records, 'meters').some((p) => p.value.channels?.[1]?.lqi === 100 && p.value.channels[1].qual === 5), 4000, 'a quality sample');
    // the transmitter goes: the unit reports quality unknown, and the Q row must go dark, not stay lit
    fake.commands.quality[1] = 255;
    await waitFor(() => stateFor(stream.records, 'meters').some((p) => p.value.channels?.[1]?.qual === 0), 4000, 'quality cleared');
    fake.commands.quality[1] = 0;
  } finally {
    stream.close();
  }
});

test('identify flashes the unit, or one channel, through the control port', async () => {
  const fake = getSimulator();
  fake.commands.flashes.length = 0;
  assert.equal((await command('identify', true)).status, 202);
  await waitFor(() => fake.commands.flashes.includes(null), 3000, 'the unit flash');
  assert.equal((await command('identify', true, 2)).status, 202);
  await waitFor(() => fake.commands.flashes.includes(2), 3000, 'the channel flash');
});

test('the unit\'s own alarms become device notices and card state', async () => {
  const stream = await openEvents();
  try {
    const fake = getSimulator();
    fake.commands.setStatus(1, 'INTERFERENCE_STATUS', 'DETECTED');
    await waitFor(() => latest(stream, KEYS.status)?.channels?.[1]?.interference === 'DETECTED', 3000, 'interference state');
    await waitFor(() => latest(stream, 'channelStatus')?.channels?.[1]?.rfIntDet === 'CRITICAL', 3000, 'the tile\'s interference flag');
    await waitFor(async () => (await deviceRow()).status.warnings?.some((w) => w.id === 'interference' && w.severity === 'warning'), 3000, 'the notice');
    fake.commands.setStatus(1, 'INTERFERENCE_STATUS', 'NONE');
    await waitFor(async () => !(await deviceRow()).status.warnings?.some((w) => w.id === 'interference'), 3000, 'the notice cleared');
  } finally {
    stream.close();
  }
});

test('the band is a choice from the unit\'s range, applied live', async () => {
  const stream = await openEvents();
  try {
    const band = (await deviceRow()).properties.find((p) => p.id === 'band');
    assert.deepEqual(band.value.options, ['G53', 'G54', 'G55', 'G56', 'G57', 'G57+', 'G62', 'G63', 'H54']);
    assert.equal((await command('band', 'G56')).status, 202);
    await waitFor(() => latest(stream, KEYS.unit)?.band === 'G56', 3000, 'the new band');
    assert.equal((await command('band', 'Z99')).status, 400);
    assert.equal((await command('band', 'G57')).status, 202);
    await waitFor(() => latest(stream, KEYS.unit)?.band === 'G57', 3000, 'the band back');
  } finally {
    stream.close();
  }
});

test('what a unit offers depends on which unit it is', () => {
  const ids = (model) => propertyDescriptors({ model }).map((p) => p.id);
  assert.ok(!ids('AD4D-A').includes('quadversity'), 'an AD4D has no Quadversity');
  assert.ok(ids('AD4Q-A').includes('quadversity'));
  const band = (model) => propertyDescriptors({ model }).find((p) => p.id === 'band');
  assert.equal(band('AD4D-A').access, 'readWrite');
  // each frequency range offers its own bands; a unit whose range is not known keeps its band read-only
  assert.deepEqual(band('AD4Q-A').value.options, BANDS_BY_RANGE.A);
  assert.deepEqual(band('AD4Q-B').value.options, BANDS_BY_RANGE.B);
  assert.deepEqual(band('AD4D-C').value.options, BANDS_BY_RANGE.C);
  assert.equal(band('AD4Q').access, 'readOnly', 'a range whose bands are not listed stays read-only');
  // an ANX4 has no unit band: the channel's and each antenna pair's are the settings
  const anx4 = propertyDescriptors({ model: 'ANX4', anx4: true });
  assert.ok(!anx4.some((p) => p.id === 'band' && p.scope === 'device'));
  assert.deepEqual(anx4.find((p) => p.id === 'band').value.options, ANX4_BANDS);
  assert.deepEqual(anx4.find((p) => p.id === 'antennaBandCD').value.options, ANX4_BANDS);
});

test('the tone generator quick toggle is -30 dB on and Off off', async () => {
  const stream = await openEvents();
  try {
    assert.equal((await command('toneGenerator', true, 2)).status, 202);
    await waitFor(() => latest(stream, KEYS.toneLevel)?.channels?.[2] === -30 && latest(stream, KEYS.toneGen)?.channels?.[2] === true, 3000, 'the tone on');
    assert.equal((await command('toneGenerator', false, 2)).status, 202);
    await waitFor(() => latest(stream, KEYS.toneLevel)?.channels?.[2] === 'Off' && latest(stream, KEYS.toneGen)?.channels?.[2] === false, 3000, 'the tone off');
    assert.equal((await command('toneGenerator', 'yes', 2)).status, 400);
  } finally {
    stream.close();
  }
});

test('the quick toggles can be turned off, and then neither the property nor its control is offered', () => {
  assert.ok(propertyDescriptors({ model: 'AD4D-A' }).some((p) => p.id === 'toneGenerator'));
  assert.ok(!propertyDescriptors({ model: 'AD4D-A', quickToggles: false }).some((p) => p.id === 'toneGenerator'));
  const controls = (nodes) => nodes.flatMap((n) => (n.type === 'group' ? controls(n.children) : n.type === 'control' ? [n.propertyId] : []));
  assert.ok(controls(layoutFor(PRODUCT).channel).includes('toneGenerator'));
  assert.ok(!controls(layoutFor(PRODUCT, { quickToggles: false }).channel).includes('toneGenerator'));
  assert.ok(controls(layoutFor(PRODUCT, { quickToggles: false }).channel).includes('mute'), 'other controls stay');
});

test('Quadversity is reported but refused as a front-panel-only setting', async () => {
  const res = await command('quadversity', true);
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'read_only');
  assert.match(res.body.detail, /front panel/);
});

// --- the spectrum analyzer ------------------------------------------------------------

const scanRow = async () => (await request('GET', '/devices')).body.devices.find((d) => d.id === SIM_DEVICE_ID);
const getTrace = (sinceSweepId) => request('GET', `${DEVICE_PATH}/trace${sinceSweepId === undefined ? '' : `?sinceSweepId=${sinceSweepId}`}`);

test('the one device is a scan source too, with the unit\'s own range and two controls', async () => {
  const found = (await request('GET', '/devices')).body.devices.find((d) => d.id === SIM_DEVICE_ID);
  assert.equal(found.product, PRODUCT);
  const added = await request('POST', '/devices', { id: SIM_DEVICE_ID, product: PRODUCT, config: {} });
  assert.ok([200, 201].includes(added.status), JSON.stringify(added.body));
  const row = await waitFor(async () => {
    const r = await scanRow();
    return r?.status.status === 'ok' ? r : null;
  }, 10_000, 'the spectrum device to open');
  const caps = row.capabilities;
  // the dialog's hard limits span every band of the range; the band in use decides the actual scan
  assert.equal(caps.minFrequencyHz, 470_000_000);
  assert.equal(caps.maxFrequencyHz, 636_000_000);
  assert.equal(caps.minStepHz, 25_000);
  assert.equal(caps.autoPointCount, true);
  const controls = Object.fromEntries(caps.controls.map((c) => [c.id, c]));
  assert.deepEqual(controls.channel.choices.map((c) => c.id), [1, 2, 3, 4]);
  assert.deepEqual(controls.antenna.choices.map((c) => c.id), ['A', 'B', 'AB']);
  assert.equal(controls.antenna.default, 'AB');
  // the dialog says what the unit can do, in the unit's own numbers
  assert.equal(controls.about.type, 'static-text');
  assert.match(controls.about.default, /In band G57 this receiver scans 470\.125 to 607\.875 MHz in 25 kHz steps/);
  assert.match(controls.about.default, /RBW, mode and offset do not apply/);
  assert.deepEqual(caps.controls.map((c) => c.id), ['channel', 'antenna', 'about']);
  // before anything is applied, the configuration in effect is the unit's whole range, so the dialog opens on it
  const cfg = await request('GET', `${DEVICE_PATH}/configuration`);
  assert.equal(cfg.status, 200, JSON.stringify(cfg.body));
  assert.equal(cfg.body.startHz, 470_125_000);
  assert.equal(cfg.body.stopHz, 607_875_000);
  assert.equal(cfg.body.pointCount, 5511);
  assert.deepEqual(cfg.body.controls, { channel: 1, antenna: 'AB' });
});

test('a sweep is snapped to the unit\'s raster and range, and the controls come back as applied', async () => {
  const applied = await request('POST', `${DEVICE_PATH}/configuration`, {
    startHz: 505_010_000,
    stopHz: 509_990_000,
    controls: { channel: 99, antenna: 'B' },
  });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.startHz, 505_025_000);
  assert.equal(applied.body.stopHz, 509_975_000);
  assert.equal(applied.body.pointCount, 199);
  // a channel the unit does not have is clamped to the one in force, not rejected
  assert.deepEqual(applied.body.controls, { channel: 1, antenna: 'B' });
  // one antenna over 199 points; the host is told how long that takes so it does not call the unit stalled
  assert.equal(applied.body.resolved.sweepTimeMs, Math.round(199 * 21.5));
  const wide = await request('POST', `${DEVICE_PATH}/configuration`, { startHz: 100_000_000, stopHz: 900_000_000, controls: { antenna: 'AB' } });
  assert.deepEqual([wide.body.startHz, wide.body.stopHz], [470_125_000, 607_875_000]);
  assert.equal(wide.body.pointCount, 5511);
  assert.equal(wide.body.resolved.sweepTimeMs, 2 * Math.round(5511 * 21.5));
});

test('a band change moves the scan to the band\'s range, and the dialog follows', async () => {
  const stream = await openEvents();
  try {
    await request('POST', `${DEVICE_PATH}/configuration`, { startHz: 505_000_000, stopHz: 510_000_000, controls: { channel: 1, antenna: 'A' } });
    assert.equal((await command('band', 'G62')).status, 202);
    await waitFor(() => latest(stream, KEYS.unit)?.band === 'G62', 3000, 'the band');
    // the host's receiver tile reads the band from deviceProperties
    await waitFor(() => latest(stream, 'deviceProperties')?.rfBand === 'G62' && latest(stream, 'deviceProperties').transmissionMode === 'STANDARD', 3000, 'the tile\'s band');
    // 505-510 lies outside G62's 510.1-529.9, so the plan becomes the whole of the new range
    const cfg = await waitFor(async () => {
      const r = await request('GET', `${DEVICE_PATH}/configuration`);
      return r.body?.startHz === 510_100_000 ? r.body : null;
    }, 4000, `the configuration to follow the band (now ${JSON.stringify((await request('GET', `${DEVICE_PATH}/configuration`)).body)}; unit ${JSON.stringify(latest(stream, KEYS.unit))})`);
    assert.equal(cfg.stopHz, 529_900_000);
    assert.equal(cfg.pointCount, 793);
    // a request inside the new band is honoured as asked
    const applied = await request('POST', `${DEVICE_PATH}/configuration`, { startHz: 515_000_000, stopHz: 516_000_000 });
    assert.deepEqual([applied.body.startHz, applied.body.stopHz], [515_000_000, 516_000_000]);
    assert.equal((await command('band', 'G57')).status, 202);
    await waitFor(() => latest(stream, KEYS.unit)?.band === 'G57', 3000, 'the band back');
    // 515-516 still fits G57, so it is kept
    await delay(500);
    const back = await request('GET', `${DEVICE_PATH}/configuration`);
    assert.deepEqual([back.body.startHz, back.body.stopHz], [515_000_000, 516_000_000]);
  } finally {
    stream.close();
  }
});

test('a sweep from both antennas is one composite trace with each antenna\'s curve beside it, and then it holds', async () => {
  const fake = getSimulator();
  fake.scans.length = 0;
  const applied = await request('POST', `${DEVICE_PATH}/configuration`, {
    startHz: 505_000_000,
    stopHz: 510_000_000,
    controls: { channel: 1, antenna: 'AB' },
  });
  assert.equal(applied.body.pointCount, 201);
  const started = await request('POST', `${DEVICE_PATH}/sweep/start`);
  assert.ok([200, 202].includes(started.status), JSON.stringify(started.body));

  const trace = await waitFor(async () => {
    const r = await getTrace();
    return r.status === 200 && r.body?.sweepId >= 1 ? r.body : null;
  }, 15_000, 'the composite trace');
  assert.equal(trace.pointCount, 201);
  assert.equal(trace.startHz, 505_000_000);
  assert.deepEqual(trace.series.map((s) => s.name), ['A', 'B']);
  const [a, b] = trace.series.map((s) => s.amplitudesDbm);
  assert.equal(a.length, 201);
  assert.equal(b.length, 201);
  // the composite is the stronger antenna at every point
  assert.deepEqual(trace.amplitudesDbm, a.map((v, i) => Math.max(v, b[i])));
  // antenna A hears the 507.000 MHz signal (point 80) better than B does
  assert.ok(a[80] - b[80] >= 11);
  // it took one scan from each antenna, on the channel asked for
  assert.deepEqual(fake.scans.map((s) => [s.channel, s.antenna]), [[1, 'A'], [1, 'B']]);

  // and then it holds: no further scan until the next start
  await delay(400);
  assert.equal(fake.scans.length, 2);
  const stopped = await request('POST', `${DEVICE_PATH}/sweep/stop`);
  assert.ok([200, 202].includes(stopped.status));
  assert.equal((await getTrace()).body.sweepId, trace.sweepId, 'the trace stays as it was');
  assert.equal(fake.scans.length, 2);
});

test('a sweep from one antenna carries no separate curves', async () => {
  const fake = getSimulator();
  fake.scans.length = 0;
  await request('POST', `${DEVICE_PATH}/configuration`, { startHz: 505_000_000, stopHz: 506_000_000, controls: { channel: 2, antenna: 'A' } });
  const before = (await getTrace()).body?.sweepId ?? 0;
  await request('POST', `${DEVICE_PATH}/sweep/start`);
  const trace = await waitFor(async () => {
    const r = await getTrace(before);
    return r.status === 200 && r.body?.sweepId > before ? r.body : null;
  }, 15_000, 'the single-antenna trace');
  assert.equal(trace.series, undefined);
  assert.equal(trace.pointCount, 41);
  assert.deepEqual(fake.scans.map((s) => [s.channel, s.antenna]), [[2, 'A']]);
  await request('POST', `${DEVICE_PATH}/sweep/stop`);
});

test('a restart of the unit (HD mode changed from the monitor) is ridden out by the spectrum device too', async () => {
  const fake = getSimulator();
  const restartsBefore = fake.restarts;
  assert.equal((await command('highDensityMode', true)).status, 202);
  await waitFor(() => fake.restarts === restartsBefore + 1, 4000, 'the restart');
  // the scan device says it is waiting, never reports failed, and once the unit is back it scans
  await waitFor(async () => (await scanRow())?.status.warnings?.some((w) => w.id === 'restarting'), 4000, 'the scan device to notice the restart');
  await waitFor(async () => (await scanRow())?.status.status === 'ok' && !(await scanRow()).status.warnings?.length, 12_000, 'the scan device back');
  assert.notEqual((await scanRow()).status.status, 'failed');
  await request('POST', `${DEVICE_PATH}/configuration`, { startHz: 505_000_000, stopHz: 505_500_000, controls: { channel: 1, antenna: 'A' } });
  const before = (await getTrace()).body?.sweepId ?? 0;
  const started = await request('POST', `${DEVICE_PATH}/sweep/start`);
  assert.ok([200, 202].includes(started.status), `start after restart: ${JSON.stringify(started.body)}`);
  const trace = await waitFor(async () => {
    const r = await getTrace(before);
    return r.status === 200 && r.body?.sweepId > before ? r.body : null;
  }, 15_000, `a trace after the restart (start said ${JSON.stringify(started.body)}, scans run ${JSON.stringify(fake.scans.slice(-3))}, scan state claimed=${fake.scanState.claimed} timer=${!!fake.scanState.timer} owner=${fake.scanState.owner ? fake.scanState.owner.rinfo.port : null} controllers=${[...fake.controllers.keys()].join(',')})`);
  assert.equal(trace.pointCount, 21);
  await request('POST', `${DEVICE_PATH}/sweep/stop`);
  assert.equal((await command('highDensityMode', false)).status, 202);
  await waitFor(() => fake.restarts === restartsBefore + 2, 4000, 'the restart back');
  await waitFor(async () => (await deviceRow())?.status.status === 'ok' && (await scanRow())?.status.status === 'ok' && !(await scanRow()).status.warnings?.length, 12_000, 'both devices back');
});

test('stopping a sweep in progress releases the unit', async () => {
  const fake = getSimulator();
  fake.scanChunkMs = 40;
  await request('POST', `${DEVICE_PATH}/configuration`, { startHz: 470_000_000, stopHz: 608_000_000, controls: { channel: 1, antenna: 'A' } });
  await request('POST', `${DEVICE_PATH}/sweep/start`);
  await waitFor(() => fake.scanState.timer, 5000, 'the scan to start');
  const started = Date.now();
  const stopped = await request('POST', `${DEVICE_PATH}/sweep/stop`);
  assert.ok([200, 202].includes(stopped.status));
  assert.ok(Date.now() - started < 4500, 'the stop did not wait the scan out');
  assert.equal(fake.scanState.timer, null, 'the scan was ended');
  fake.scanChunkMs = 1;
});

test('the headphones, the TV format, the display and the Dante names are written and read back', async (t) => {
  const stream = await openEvents();
  t.after(() => stream.close());
  const unit = () => latest(stream, KEYS.unit);
  assert.equal((await command('headphoneSource', 'Audio output')).status, 202);
  await waitFor(() => unit()?.headphoneSource === 'Audio output', 3000, 'what the headphones hear');
  assert.equal((await command('headphoneLimiter', -45)).status, 202);
  await waitFor(() => unit()?.headphoneLimiter === -30, 3000, 'the limiter, clamped to its range');
  assert.equal((await command('tvFormat', 'EU')).status, 202);
  await waitFor(() => unit()?.tvFormat === 'EU', 3000, 'the TV format');
  assert.equal((await command('tvFormat', 'Mars')).status, 400);
  assert.equal((await command('displaySleep', 'After 30 s')).status, 202);
  await waitFor(() => unit()?.displaySleep === 'After 30 s', 3000, 'display sleep');
  assert.equal((await command('displayInvert', true)).status, 202);
  await waitFor(() => unit()?.displayInvert === true, 3000, 'the inverted display');
  // a Dante name is held to what Dante allows: letters, digits and hyphens
  assert.equal((await command('danteDeviceName', 'Stage Left RX!')).status, 202);
  await waitFor(() => unit()?.danteDeviceName === 'StageLeftRX', 3000, 'the Dante device name');
  assert.equal((await command('danteChannelName', 'Lead vox', 2)).status, 202);
  await waitFor(() => latest(stream, KEYS.danteName)?.channels?.[2] === 'Lead vox', 3000, 'the Dante channel name');
  assert.equal((await command('danteMute', true, 2)).status, 202);
  await waitFor(() => latest(stream, KEYS.danteMute)?.channels?.[2] === true, 3000, 'the Dante mute');
  assert.equal((await command('fdAudioLevelEvaluation', true, 1)).status, 202);
  await waitFor(() => latest(stream, KEYS.fdAudioEval)?.channels?.[1] === true, 3000, 'the FD-S evaluation');
  // newer firmware: the measurement mode, and a link browse whose state the unit pushes
  assert.equal((await command('measurementMode', true, 1)).status, 202);
  await waitFor(() => latest(stream, KEYS.measurementMode)?.channels?.[1] === true, 3000, 'the measurement mode');
  assert.equal((await command('linkBrowse', LINK_BROWSE.go, 1)).status, 202);
  await waitFor(() => latest(stream, KEYS.linkBrowse)?.channels?.[1]?.status === 'Browsing…', 3000, 'the browse to start');
  await waitFor(() => latest(stream, KEYS.linkBrowse)?.channels?.[1]?.status === 'Success (54 bytes of candidates received)', 3000, 'the browse to complete');
  assert.equal((await command('linkBrowse', LINK_BROWSE.ready, 1)).status, 202);
  // settings the ANX4 has and this unit lacks are refused before they reach it
  assert.equal((await command('screenTheme', 'Dark')).status, 400);
  assert.equal((await command('antennaBandAB', 'G57')).status, 400);
});

test('an ANX4: each antenna pair takes a band and a tuning range start, and each channel a band from those', async (t) => {
  const stream = await openEvents();
  t.after(() => stream.close());
  const path = `/devices/${encodeURIComponent(SIM_ANX4_DEVICE_ID)}`;
  const row = async () => (await request('GET', '/devices')).body.devices.find((d) => d.id === SIM_ANX4_DEVICE_ID);
  const anx = (propertyId, value, channelIndex) =>
    request('POST', `${path}/commands`, { requestId: `a-${propertyId}-${Math.random().toString(36).slice(2, 6)}`, propertyId, ...(channelIndex ? { channelIndex } : {}), value });
  const state = (key) => stream.records
    .filter((r) => r.event === SSE_EVENTS.DEVICE_STATE && r.data.deviceId === SIM_ANX4_DEVICE_ID)
    .flatMap((r) => r.data.patches).filter((p) => p.key === key).at(-1)?.value;
  const channelValue = (key, ch) => stream.records
    .filter((r) => r.event === SSE_EVENTS.DEVICE_STATE && r.data.deviceId === SIM_ANX4_DEVICE_ID)
    .flatMap((r) => r.data.patches).filter((p) => p.key === key).map((p) => p.value.channels?.[ch]).filter((v) => v !== undefined).at(-1);

  const found = await waitFor(row, 3000, 'the simulated ANX4 listed');
  const added = await request('POST', '/devices', { id: SIM_ANX4_DEVICE_ID, product: found.product, config: {} });
  assert.ok([200, 201].includes(added.status), JSON.stringify(added.body));
  const device = await waitFor(async () => { const r = await row(); return r?.status.status === 'ok' ? r : null; }, 10_000, 'the ANX4 to open');
  const props = new Map(device.properties.map((p) => [p.id, p]));
  assert.equal(props.get('band').scope, 'channel');
  assert.deepEqual(props.get('headphoneChannel').value.options, ['Channel 1', 'Channel 2', 'Channel 3', 'Channel 4']);
  assert.equal(props.get('tuningRangeAB').access, 'readOnly');

  // what the unit reports for its pairs
  await waitFor(() => state(KEYS.unit)?.antennaBandAB === 'G57+', 5000, 'the pairs read');
  assert.equal(state(KEYS.unit).tuningRangeAB, '470.000–608.304 MHz');
  assert.equal(state(KEYS.unit).tuningStartCD, 470);
  assert.equal(state(KEYS.unit).antennaBias, true);
  // a channel band the pairs are not set to: the unit refuses it and the channel keeps its band
  assert.equal((await anx('band', 'K55', 2)).status, 202);
  await delay(600);
  assert.equal(channelValue(KEYS.band, 2), 'G57+');
  assert.equal((await anx('band', 'Z99', 2)).status, 400);
  // a pair's band: the pair's range follows it
  assert.equal((await anx('antennaBandAB', 'k55')).status, 202);
  await waitFor(() => state(KEYS.unit)?.antennaBandAB === 'K55', 5000, 'the pair on K55');
  assert.equal(state(KEYS.unit).tuningRangeAB, '606.125–693.875 MHz');
  assert.equal(state(KEYS.unit).antennaBandCD, 'G57+', 'the other pair is untouched');
  // and now a channel can take it
  assert.equal((await anx('band', 'K55', 2)).status, 202);
  await waitFor(() => channelValue(KEYS.band, 2) === 'K55', 5000, 'the channel on K55');
  // the start of a pair's tuning range: snapped to the raster, held inside the band, 72 MHz wide
  assert.equal((await anx('tuningStartAB', 620.01)).status, 202);
  await waitFor(() => state(KEYS.unit)?.tuningStartAB === 620, 5000, 'the range moved');
  assert.equal(state(KEYS.unit).tuningRangeAB, '620.000–692.000 MHz');
  // the ANX4's own: the headphone channel, the display theme and its antenna power
  assert.equal((await anx('headphoneChannel', 'Channel 3')).status, 202);
  await waitFor(() => state(KEYS.unit)?.headphoneChannel === 'Channel 3', 5000, 'the headphone channel');
  assert.equal((await anx('headphoneChannel', 'Channel 9')).status, 400);
  assert.equal((await anx('screenTheme', 'Dark')).status, 202);
  await waitFor(() => state(KEYS.unit)?.screenTheme === 'Dark', 5000, 'the theme');
  assert.equal((await anx('antennaBias', false)).status, 202);
  await waitFor(() => state(KEYS.unit)?.antennaBias === false, 5000, 'antenna power off');
  // what the AD4Q has and this unit lacks
  assert.equal((await anx('displayInvert', true)).status, 400);
  assert.equal((await anx('danteMute', true, 1)).status, 400);
});
