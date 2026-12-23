// The ADX transmitters through an AD610: how an access point's advert is read, the property
// map per model, the driver against a fake transmitter behind a fake access point, and the card
// adapter.

import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeAd610, fakeAdx } from '../driver/fake/fake-ad610.js';
import { AdxDevice } from '../driver/adx/device.js';
import { ADX_BY_ID, adxModelOf, decodeValue, encodeValue, propsFor, valueError } from '../driver/adx/properties.js';
import { ADX_KEY, ADX_UNIT_KEY, APPLY_ID, AdxMonitoringAdapter, LEAVE, adxProperties } from '../driver/adx/monitor.js';
import { AccessPointRoster } from '../driver/adx/access-points.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseAttrRplies } from '../driver/acn/slp.js';
import { ADX_ID_PREFIX, PRODUCT_ADX, SIM_ADX_DEVICE_ID, adxModelOfProduct, createMonitoringAdapter, discoveredTransmitter, shutdownDiscovery, transmitterCid } from '../adapter.js';

const FAST = { advertGapMs: 20, connectTimeoutMs: 3000, sendGapMs: 2 };
const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = async (fn, ms, what) => {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) assert.fail(`timed out waiting for ${what}`);
    await settle(40);
  }
};

async function gateway(t, model = 'ADX2', overrides = {}, { newer = true } = {}) {
  const ap = new FakeAd610({ name: 'FOH AP', hostId: 3 });
  await ap.listen();
  const tx = await ap.addPortable(fakeAdx(model, { overrides: { deviceId: 'Lead HH', channelName: 'Lead', ...overrides }, newer }));
  t.after(() => ap.stop());
  return { ap, tx };
}
const connect = (tx, model = 'ADX2') => new AdxDevice({ host: '127.0.0.1', port: tx.controlPort, cid: tx.id, model, localIp: '127.0.0.1', advert: false, timings: FAST });

test('an access point advertises itself and its transmitters in one reply; each becomes a row by model', async (t) => {
  const { ap, tx } = await gateway(t);
  const units = parseAttrRplies(ap.advert());
  assert.deepEqual(units.map((u) => [u.fctn, u.port]), [['AD610', ap.controlPort], ['ADX2', tx.controlPort]]);
  assert.equal(adxModelOf(units[1].fctn), 'ADX2');
  assert.equal(adxModelOf(units[0].fctn), null);
  assert.deepEqual([adxModelOf('Shure ADX1M'), adxModelOf('ADX2FD G57'), adxModelOf('ADX1 G57'), adxModelOf('ADXR')], ['ADX1M', 'ADX2FD', 'ADX1', null]);
  const row = discoveredTransmitter(units[1]);
  assert.deepEqual(row, {
    id: `${ADX_ID_PREFIX}${tx.id}`,
    name: 'ADX2 G57 (via 127.0.0.1)',
    product: PRODUCT_ADX('ADX2'),
    transport: { kind: 'network', port: tx.controlPort },
    config: { host: '127.0.0.1', cid: units[1].cidText, port: tx.controlPort },
  });
  assert.equal(adxModelOfProduct(row.product), 'ADX2');
  assert.equal(adxModelOfProduct('plugin:shure-ad4q/adx2fd'), 'ADX2FD');
  assert.equal(adxModelOfProduct('plugin:shure-ad4q/ad4q'), null);
  assert.equal(transmitterCid({ id: row.id, config: {} }), tx.id);
  assert.equal(transmitterCid({ id: 'net:1.2.3.4', config: { cid: row.config.cid } }), tx.id);
});

test('the property map follows the model: what each carries, how it encodes, what it refuses', () => {
  const ids = (model) => propsFor(model).map((p) => p.id);
  assert.ok(ids('ADX1').includes('sensitivity') && ids('ADX1').includes('polarity') && ids('ADX1').includes('mute'));
  assert.ok(!ids('ADX1M').includes('sensitivity') && ids('ADX1M').includes('buttonHelp') && ids('ADX1M').includes('polarity'));
  assert.ok(!ids('ADX2').includes('sensitivity') && !ids('ADX2').includes('polarity') && ids('ADX2').includes('muteButtonMode'));
  assert.ok(ids('ADX2FD').includes('secondaryFrequency') && ids('ADX2FD').includes('secondaryActive') && !ids('ADX2').includes('secondaryFrequency'));
  assert.ok(ids('ADX3').includes('highPass') && ids('ADX3').includes('phantom') && ids('ADX3').includes('chargingStatus') && !ids('ADX3').includes('mute') && !ids('ADX3').includes('muteButtonMode'));
  const sens = ADX_BY_ID.get('sensitivity');
  assert.deepEqual(encodeValue(sens, 'Pad (−12 dB)', 'ADX1'), Buffer.of(0xf4));
  assert.equal(decodeValue(sens, Buffer.of(0xf4)), 'Pad (−12 dB)');
  assert.match(valueError(sens, 'Boost (+12 dB)', 'ADX1'), /one of Off, Pad/);
  assert.deepEqual(encodeValue(sens, 'Boost (+12 dB)', 'ADX3'), Buffer.of(12));
  assert.deepEqual(encodeValue(ADX_BY_ID.get('gain'), -7), Buffer.of(0xf9));
  assert.match(valueError(ADX_BY_ID.get('gain'), 22), /-12 to 21/);
  assert.deepEqual(encodeValue(ADX_BY_ID.get('toneFrequency'), '1 kHz'), Buffer.from([0x03, 0xe8]));
  assert.equal(decodeValue(ADX_BY_ID.get('toneFrequency'), Buffer.from([0x01, 0x90])), '400 Hz');
  assert.deepEqual(encodeValue(ADX_BY_ID.get('toneLevel'), '−12 dB'), Buffer.of(0xf4));
  assert.equal(decodeValue(ADX_BY_ID.get('toneLevel'), Buffer.of(0x80)), 'Off');
  assert.deepEqual(encodeValue(ADX_BY_ID.get('highPass'), '120 Hz', 'ADX3'), Buffer.of(120));
  assert.match(valueError(ADX_BY_ID.get('highPass'), '120 Hz', 'ADX2'), /has no highPass/);
  const f = Buffer.alloc(4);
  f.writeUInt32BE(500_125, 0);
  assert.equal(decodeValue(ADX_BY_ID.get('frequency'), f), 500.125);
  assert.deepEqual(encodeValue(ADX_BY_ID.get('frequency'), 500.125), f);
  assert.equal(decodeValue(ADX_BY_ID.get('showLinkChannel'), Buffer.of(0)), null, '0 means no channel');
  assert.equal(decodeValue(ADX_BY_ID.get('batteryMinutes'), Buffer.from([0xff, 0xfd])), null);
  assert.throws(() => encodeValue(ADX_BY_ID.get('band'), 'G57'), /not a setting/);
  // the descriptors follow the model too
  const adx3 = adxProperties('ADX3').map((p) => p.id);
  assert.ok(adx3.includes('highPass') && adx3.includes('phantom') && !adx3.includes('polarity') && !adx3.includes('secondaryFrequency'));
  const fd = adxProperties('ADX2FD', { bandLow: 470, bandHigh: 616 });
  assert.deepEqual(fd.find((p) => p.id === 'secondaryFrequency').value, { type: 'number', min: 470, max: 616, step: 0.025, unit: 'MHz' });
  assert.deepEqual(fd.find((p) => p.id === 'sensitivity'), undefined);
});

test('the driver joins through the access point, reads the transmitter, writes with read-back and leaves its channel', async (t) => {
  const { tx } = await gateway(t, 'ADX1');
  const device = connect(tx, 'ADX1');
  t.after(() => device.close());
  const changes = [];
  device.on('prop', (c) => changes.push(c));
  const identity = await device.connect();
  assert.deepEqual(identity, { model: 'ADX1', name: 'Lead HH', serial: 'ADX1000001', band: 'G57' });
  const ctl = [...tx.controllers.values()][0];
  assert.equal(ctl.declared, true);
  assert.equal(ctl.peerAssociated, true, "the transmitter's own declaration is answered on its channel");
  const all = await device.readAll();
  assert.equal(all.unanswered, 0);
  assert.deepEqual([all.values.gain, all.values.frequency, all.values.sensitivity, all.values.polarity, all.values.txPowerMode, all.values.toneLevel, all.values.linkBars, all.values.range1Low], [0, 500.125, 'Off', 'Positive', 'Normal', 'Off', 5, 470]);
  const written = await device.write('txPowerMode', 'High');
  assert.deepEqual([written.ok, written.value], [true, 'High']);
  assert.deepEqual(tx.writes.at(-1), { addr: 0x02000811, value: Buffer.of(1), committed: true });
  await assert.rejects(device.write('txPowerMode', 'Max'), /one of Normal/);
  tx.checks.set(0x02000102, () => false);
  const refused = await device.write('gain', 6);
  assert.equal(refused.ok, false);
  assert.equal(refused.refused, 5);
  tx.checks.delete(0x02000102);
  await device.subscribe(['batteryBars']);
  // sent is not yet received: the push comes once the transmitter holds the subscription
  await waitFor(() => ctl.subscribed.has(0x010f0003), 1000, 'the subscription');
  tx.setRaw(0x010f0003, Buffer.of(2));
  await waitFor(() => changes.find((c) => c.id === 'batteryBars' && c.value === 2), 1000, 'a pushed battery level');
  await device.pulse('flash');
  assert.deepEqual(tx.pulsed, [0x01000021]);
  const left = new Promise((resolve) => tx.once('left', resolve));
  await device.close();
  const leave = await left;
  assert.equal(leave.channel, tx.devChan);
  assert.equal(leave.member, 1);
});

test('the adapter: one card with battery, frequency, gain, mute and ShowLink, and every setting of the model', async (t) => {
  const { tx } = await gateway(t, 'ADX2FD', { range1Low: 470, range1High: 530, range2Low: 560, range2High: 608 });
  const adapter = new AdxMonitoringAdapter(
    { id: `adx:${tx.id}`, product: PRODUCT_ADX('ADX2FD') },
    { model: 'ADX2FD', host: '127.0.0.1', port: tx.controlPort, cid: tx.id, localIp: '127.0.0.1', advert: false, timings: FAST, refreshMs: 5000, alerts: { txBattery: true, txBatteryBars: 1 }, log: () => {} }
  );
  const state = {};
  const warnings = [];
  adapter.onState = (k, v) => {
    state[k] = v;
  };
  adapter.onWarnings = (w) => warnings.push(w);
  t.after(() => adapter.close());
  const opened = await adapter.open();
  assert.equal(opened.channelCount, 1);
  assert.deepEqual(opened.identity, { model: 'ADX2FD', serial: 'ADX2FD000001', firmware: null });
  assert.deepEqual(opened.propertyGroups.map((g) => g.label), ['RF', 'Audio', 'ShowLink', 'Power', 'Unit']);
  assert.ok(opened.propertyGroups.every((g) => g.collapsed === true));
  const ids = opened.properties.map((p) => p.id);
  for (const id of ['channelName', 'deviceId', 'frequency', 'secondaryFrequency', 'secondaryActive', 'gain', 'rfMute', 'txPowerMode', 'hdMode', 'encryption', 'toneFrequency', 'toneLevel', 'muteButtonMode', 'showLinkPower', 'newNetworkId', 'applyNetworkId', 'batteryType', 'locks', 'identify']) assert.ok(ids.includes(id), id);
  assert.ok(!ids.includes('polarity') && !ids.includes('sensitivity') && !ids.includes('highPass'));
  assert.deepEqual(opened.properties.find((p) => p.id === 'frequency').value, { type: 'number', min: 470, max: 616, step: 0.025, unit: 'MHz' });
  assert.deepEqual(opened.properties.find((p) => p.id === 'gain').stateBinding, { key: ADX_UNIT_KEY, path: ['gain'] });
  // the RF section in the pairs the two columns draw
  assert.deepEqual(opened.properties.filter((p) => p.group === 'rf').map((p) => p.id), ['band', 'frequency', 'secondaryFrequency', 'secondaryActive', 'txPowerMode', 'rfMute', 'encryption', 'hdMode']);
  // one transmitter, one tab: nothing is channel-scoped
  assert.ok(opened.properties.every((p) => p.scope === 'device'), 'every property is device-scoped');
  assert.deepEqual(state[ADX_UNIT_KEY].channelName, 'Lead');
  for (const p of opened.properties) {
    assert.ok(p.label, `${p.id} has a label`);
    if (p.id !== 'channelName' && p.role !== 'identify') assert.ok(p.group, `${p.id} has a section`);
  }
  assert.equal(state.deviceName, 'Lead HH');
  assert.deepEqual(state.channelName, { channels: { 1: 'Lead' } });
  assert.deepEqual(state.frequency, { channels: { 1: 500.125 } });
  assert.deepEqual(state.gain, { channels: { 1: 0 } });
  assert.deepEqual(state.mute, { channels: { 1: false } });
  assert.deepEqual(state.battery, { channels: { 1: { percent: 76, lifetimeInMinutes: 420 } } });
  const card = state[ADX_KEY].channels[1];
  assert.deepEqual([card.showLink, card.rfPower, card.locks, card.rfMuted, card.band, card.hdMode, card.encryption, card.linkedOnline, card.secondaryFrequency, card.secondaryActive], ['SL 5', 'Normal Power', 'No locks', false, 'G57', 'Standard', false, true, 550, false]);
  assert.deepEqual(warnings.at(-1), []);

  await adapter.setProperty({ propertyId: 'gain', channelIndex: 1, value: 6 });
  assert.deepEqual(state.gain, { channels: { 1: 6 } });
  await adapter.setProperty({ propertyId: 'frequency', channelIndex: 1, value: 520.113 });
  assert.deepEqual(state.frequency, { channels: { 1: 520.125 } }, 'snapped to the 25 kHz raster');
  await assert.rejects(adapter.setProperty({ propertyId: 'frequency', channelIndex: 1, value: 545 }), /not in a range this transmitter can tune/);
  await assert.rejects(adapter.setProperty({ propertyId: 'frequency', channelIndex: 1, value: 650 }), /outside the transmitter's band G57/);
  await adapter.setProperty({ propertyId: 'secondaryFrequency', channelIndex: 1, value: 570 });
  assert.equal(state[ADX_KEY].channels[1].secondaryFrequency, 570);
  await adapter.setProperty({ propertyId: 'rfMute', value: true });
  assert.equal(state[ADX_KEY].channels[1].rfMuted, true);
  await adapter.setProperty({ propertyId: 'channelName', channelIndex: 1, value: 'Vox' });
  assert.deepEqual(state.channelName, { channels: { 1: 'Vox' } });
  await adapter.setProperty({ propertyId: 'deviceId', value: 'LeadVox' });
  assert.equal(state.deviceName, 'LeadVox');
  await assert.rejects(adapter.setProperty({ propertyId: 'polarity', value: 'Negative' }), /No setting polarity on an ADX2FD/);
  await assert.rejects(adapter.setProperty({ propertyId: 'networkId', value: 'ABCD' }), /No setting/);
  await assert.rejects(adapter.setProperty({ propertyId: 'applyNetworkId', value: APPLY_ID.go }), /enter the new/);
  await adapter.setProperty({ propertyId: 'newNetworkId', value: 'BEEF' });
  await adapter.setProperty({ propertyId: 'applyNetworkId', value: APPLY_ID.go });
  assert.equal(state[ADX_UNIT_KEY].networkId, 'B.E.E.F');
  await adapter.setProperty({ propertyId: 'identify', value: true });
  assert.equal(tx.pulsed.at(-1), 0x01000021);
  assert.equal(state[ADX_UNIT_KEY].identify, true);
  // what the transmitter pushes arrives at once, and a low battery is a warning
  tx.setRaw(0x010f0003, Buffer.of(1));
  tx.setRaw(0x010f000d, Buffer.of(9));
  await waitFor(() => warnings.at(-1)?.some((w) => w.id === 'battery'), 3000, 'a battery warning');
  assert.match(warnings.at(-1).find((w) => w.id === 'battery').message, /1 bar of 5, 9%/);
  assert.deepEqual(state.battery.channels[1], { percent: 9, lifetimeInMinutes: 420 });
});

test('newer firmware: the preferred id and access mode, and leave-and-re-evaluate; older firmware shows none of them', async (t) => {
  const { tx } = await gateway(t, 'ADX1');
  const adapter = new AdxMonitoringAdapter(
    { id: `adx:${tx.id}`, product: PRODUCT_ADX('ADX1') },
    { model: 'ADX1', host: '127.0.0.1', port: tx.controlPort, cid: tx.id, localIp: '127.0.0.1', advert: false, timings: FAST, refreshMs: 5000, alerts: { txBattery: true, txBatteryBars: 1 }, log: () => {} }
  );
  const state = {};
  adapter.onState = (k, v) => {
    state[k] = v;
  };
  adapter.onWarnings = () => {};
  adapter.onFatal = () => {};
  t.after(() => adapter.close());
  const opened = await adapter.open();
  const ids = opened.properties.map((p) => p.id);
  assert.ok(ids.includes('preferredId') && ids.includes('preferredAccessMode') && ids.includes('leaveAndReevaluate'));
  assert.equal(opened.properties.find((p) => p.id === 'leaveAndReevaluate').group, 'showlink');
  assert.deepEqual(opened.properties.find((p) => p.id === 'preferredAccessMode').value, { type: 'enum', options: ['Priority', 'Strict'], labels: { Priority: 'Priority — Linked portables prioritize connection to Access Points with matching ID', Strict: 'Strict — Linked portables only connect to Access Points with matching ID' } });
  assert.equal(state[ADX_UNIT_KEY].leaveAndReevaluate, LEAVE.ready);
  await adapter.setProperty({ propertyId: 'preferredId', value: 7 });
  assert.equal(state[ADX_UNIT_KEY].preferredId, 7);
  await adapter.setProperty({ propertyId: 'leaveAndReevaluate', value: LEAVE.go });
  assert.equal(tx.pulsed.at(-1), 0x01021050);
  assert.deepEqual(tx.writes.at(-1), { addr: 0x01021050, value: Buffer.alloc(0), committed: true });

  const { tx: old } = await gateway(t, 'ADX1', {}, { newer: false });
  const older = new AdxMonitoringAdapter(
    { id: `adx:${old.id}`, product: PRODUCT_ADX('ADX1') },
    { model: 'ADX1', host: '127.0.0.1', port: old.controlPort, cid: old.id, localIp: '127.0.0.1', advert: false, timings: FAST, refreshMs: 5000, alerts: { txBattery: true, txBatteryBars: 1 }, log: () => {} }
  );
  older.onState = () => {};
  older.onWarnings = () => {};
  older.onFatal = () => {};
  t.after(() => older.close());
  const oldIds = (await older.open()).properties.map((p) => p.id);
  assert.ok(!oldIds.includes('preferredId') && !oldIds.includes('preferredAccessMode') && !oldIds.includes('leaveAndReevaluate'));
  assert.ok(oldIds.includes('showLinkPower'));
  await assert.rejects(older.setProperty({ propertyId: 'preferredId', value: 1 }), /No setting preferredId/);
  await assert.rejects(older.setProperty({ propertyId: 'leaveAndReevaluate', value: LEAVE.go }), /No setting leaveAndReevaluate/);
});

test('the preferred access point id is chosen by name: the access points heard, read for their host ids, and remembered', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'adx-roster-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { ap, tx } = await gateway(t, 'ADX2');
  const browse = () => [{ cid: ap.id, ip: '127.0.0.1', port: ap.controlPort, uacn: 'FOH AP' }];
  const session = { localIp: '127.0.0.1', advert: false, timings: FAST };
  const roster = new AccessPointRoster({ browse, dataDir: dir, session, log: () => {} });
  assert.deepEqual(await roster.refresh(), [{ cid: ap.id, name: 'FOH AP', hostId: 3, ip: '127.0.0.1', lastSeen: roster.list()[0].lastSeen, readAt: roster.list()[0].readAt, heard: true }]);
  assert.deepEqual(roster.value(255), { type: 'enum', options: [255, 3], labels: { 255: 'Open', 3: '3 · FOH AP' } });
  // a value the unit holds that no access point was seen with stays choosable
  assert.deepEqual(roster.value(9).options, [255, 3, 9]);
  assert.equal(roster.value([3, 9]).labels[9], '9 (no access point seen with it)');
  // the transmitter's dialog takes the choices
  const adapter = new AdxMonitoringAdapter(
    { id: `adx:${tx.id}`, product: PRODUCT_ADX('ADX2') },
    { model: 'ADX2', host: '127.0.0.1', port: tx.controlPort, cid: tx.id, localIp: '127.0.0.1', advert: false, timings: FAST, refreshMs: 5000, alerts: { txBattery: true, txBatteryBars: 1 }, roster, log: () => {} }
  );
  adapter.onState = () => {};
  adapter.onWarnings = () => {};
  adapter.onFatal = () => {};
  t.after(() => adapter.close());
  const opened = await adapter.open();
  assert.deepEqual(opened.properties.find((p) => p.id === 'preferredId').value, { type: 'enum', options: [255, 3], labels: { 255: 'Open', 3: '3 · FOH AP' } });
  // remembered: a roster that hears nothing still offers it, marked
  const later = new AccessPointRoster({ browse: () => [], dataDir: dir, session, log: () => {} });
  await later.refresh();
  assert.deepEqual(later.value().labels, { 255: 'Open', 3: '3 · FOH AP (remembered)' });
});

test('the simulated ADX2 opens through the adapter factory', async (t) => {
  t.after(() => shutdownDiscovery());
  const adapter = createMonitoringAdapter({ id: SIM_ADX_DEVICE_ID, product: PRODUCT_ADX('ADX2'), config: {} }, {});
  const state = {};
  adapter.onState = (k, v) => {
    state[k] = v;
  };
  t.after(() => adapter.close());
  const opened = await adapter.open();
  assert.equal(opened.channelCount, 1);
  assert.equal(state.deviceName, 'Lead HH');
  assert.equal(state[ADX_KEY].channels[1].showLink, 'SL 5');
  assert.deepEqual(state.frequency, { channels: { 1: 500.125 } });
});
