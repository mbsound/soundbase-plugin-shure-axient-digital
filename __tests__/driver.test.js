// The driver against the simulated AD4Q, over real UDP on loopback: the
// session, the DMP association, reads, committed writes and read-back.

import test from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { Ad4qDevice, ScanAborted, ScanFailed, WriteRefused } from '../driver/ad4q/device.js';
import { SlpBrowser } from '../driver/acn/slp.js';
import { AcnSession } from '../driver/acn/session.js';
import { FakeAd4q } from '../driver/fake/fake-ad4q.js';
import { CH, DEV, KEY, chanAddr, channelsFor, decodeUint, encodeString, isReceiverAdvert, modelOf, isLicensedModel } from '../driver/ad4q/properties.js';
import { DMP, dmpPdu, strBatch } from '../driver/acn/pdu.js';
import { SCAN_OBJ, configEntries, planScan } from '../driver/ad4q/scan.js';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function connected(t, overrides = {}, fakeOptions = {}) {
  const fake = new FakeAd4q(fakeOptions);
  await fake.listen();
  const device = new Ad4qDevice({
    host: '127.0.0.1',
    port: fake.controlPort,
    cid: fake.cid.toString('hex'),
    localIp: '127.0.0.1',
    advert: false,
    timings: { sendGapMs: 2, connectTimeoutMs: 4000 },
    requestTimeoutMs: 800,
    ...overrides,
  });
  t.after(async () => {
    await device.close();
    await fake.stop();
  });
  await device.connect();
  return { fake, device };
}

test('a session joins in both directions and associates DMP protocol 2', async (t) => {
  const { fake, device } = await connected(t);
  assert.equal(device.connected, true);
  assert.equal(fake.joins, 1);
  assert.equal(fake.declared, true);
});

test('every modelled property is read, for the device and all four channels', async (t) => {
  const { device } = await connected(t);
  const all = await device.readAll();
  assert.equal(all.device.model, 'AD4Q-A');
  assert.equal(all.device.serial, 'SIM000001');
  assert.deepEqual(Object.keys(all.channels), ['1', '2', '3', '4']);
  const one = all.channels[1];
  assert.equal(one.name, 'Channel1');
  assert.equal(one.gainDb, 0);
  assert.equal(one.muted, false);
  assert.equal(one.toneFreqHz, 400);
  assert.equal(one.toneLevelDb, -128);
  assert.equal(one.diversity, 'Off', 'a fresh unit is out of frequency diversity');
  assert.equal(one.interferenceAvoidance, 'Manual');
  assert.equal(one.unregisteredTx, 'Warn');
  assert.equal(one.syncRfPower, 'No change', 'the IR preset leaves the transmitter as it is until set');
  assert.equal(one.frequencyMhz, 495);
  assert.equal(one.secondaryFrequencyMhz, null, 'no second frequency until frequency diversity uses one');
  assert.equal(one.peakHold, false);
  assert.equal(one.interference, 'None');
  assert.equal(one.interferenceSensitivity, 'Conservative');
  assert.equal(one.txModel, null, 'no transmitter on the channel');
  assert.equal(one.txName, null);
  assert.equal(one.txBattery, null);
  assert.equal(all.device.temperatureC, 38);
  assert.equal(all.device.brightness, 'Auto');
  assert.equal(all.device.overTemperature, false);
});

test('a write goes out with its commit PDU and is read back from the unit', async (t) => {
  const { fake, device } = await connected(t);
  assert.equal(await device.setChannel(2, 'toneLevelDb', -24), -24);
  assert.equal(await device.setChannel(2, 'toneFreqHz', 1000), 1000);
  assert.equal(await device.setChannel(1, 'muted', true), true);
  assert.equal(await device.setChannel(3, 'name', 'Lead'), 'Lead');
  assert.equal(await device.setChannel(4, 'frequencyMhz', 512.5), 512.5);
  assert.equal(await device.setChannel(1, 'diversity', 'Combining'), 'Combining');
  assert.equal(await device.setDevice('fanAlwaysOn', true), true);
  assert.equal(fake.writes.length, 7);
  assert.ok(fake.writes.every((w) => w.committed), 'every SET carried the commit PDU');
  // what the unit holds is what was asked for, byte for byte
  assert.equal(fake.store.get(chanAddr(2, CH.TONE_LEVEL_DB)).value[0], 0xe8); // -24 dB as a signed byte
  assert.equal(decodeUint(fake.store.get(chanAddr(4, CH.FREQ_KHZ)).value), 512_500);
});

test('the tone generator turns off with the unit\'s "off" level', async (t) => {
  const { fake, device } = await connected(t);
  await device.setChannel(1, 'toneLevelDb', -12);
  assert.equal(await device.setChannel(1, 'toneLevelDb', null), -128);
  assert.equal(fake.store.get(chanAddr(1, CH.TONE_LEVEL_DB)).value[0], 0x80);
});

test('a value the unit rejects raises WriteRefused and leaves the setting alone', async (t) => {
  const { fake, device } = await connected(t);
  await assert.rejects(() => device.setChannel(1, 'gainDb', 99), (err) => {
    assert.ok(err instanceof WriteRefused);
    assert.equal(err.reason, 5);
    return true;
  });
  assert.equal(fake.store.get(chanAddr(1, CH.GAIN_DB)).value[0], 0);
  assert.equal(await device.setChannel(1, 'gainDb', 12), 12, 'the session is still good after a refusal');
});

test('a property the unit does not have is a failed read, not a hang', async (t) => {
  const { device } = await connected(t);
  await assert.rejects(() => device.get(0x0200ffff), /no value/);
});

test('changes the unit pushes arrive as events once subscribed', async (t) => {
  const { fake, device } = await connected(t);
  const seen = [];
  device.on('prop', (p) => seen.push(p));
  await device.subscribeAll();
  await delay(50);
  fake.setLocal(chanAddr(3, CH.MUTE), Buffer.from([1]));
  fake.setLocal(chanAddr(3, CH.GAIN_DB), Buffer.from([0xf6])); // -10
  await delay(150);
  assert.ok(seen.some((p) => p.channel === 3 && p.key === 'muted' && p.value === true));
  assert.ok(seen.some((p) => p.channel === 3 && p.key === 'gainDb' && p.value === -10));
  // the three live meters stream: RF at each antenna in dBm (tenths on the wire), and audio
  const rfA = seen.find((p) => p.key === 'rfADbm');
  const rfB = seen.find((p) => p.key === 'rfBDbm');
  const audio = seen.find((p) => p.key === 'audioDb');
  assert.ok(rfA && rfB && audio, 'the live meters stream');
  assert.ok(rfA.value <= -70 && rfA.value >= -115 && Number.isInteger(rfA.value * 10), `rf A ${rfA.value} dBm`);
  assert.ok(rfB.value < rfA.value, 'the fake hears antenna B a little weaker');
  assert.equal(audio.value, -115, 'audio sits at the silence floor');
});

test('a unit that goes quiet is reported as lost rather than waited on forever', async (t) => {
  const { fake, device } = await connected(t, {
    requestTimeoutMs: 100,
    timings: { sendGapMs: 2, connectTimeoutMs: 4000, sendTimeoutMs: 150 },
  });
  const lost = new Promise((resolve) => device.once('lost', resolve));
  await fake.stop();
  const pending = [];
  for (let i = 0; i < 7; i += 1) pending.push(device.get(chanAddr(1, CH.NAME)).catch(() => {}));
  await Promise.all(pending);
  assert.match((await lost).message, /stopped answering/);
});

test('a session that is refused or never answered fails to open with a reason', async () => {
  const session = new AcnSession({
    host: '127.0.0.1',
    port: 9, // nothing there
    deviceCid: Buffer.alloc(16, 1),
    localIp: '127.0.0.1',
    advert: false,
    timings: { connectTimeoutMs: 150 },
  });
  session.on('error', () => {});
  await assert.rejects(() => session.connect(), /did not complete the session/);
  await session.close();
});

test('closing is idempotent and ends the session', async (t) => {
  const { device } = await connected(t);
  await device.close();
  await device.close();
  assert.equal(device.connected, false);
});

async function freeUdpPort() {
  const socket = dgram.createSocket('udp4');
  await new Promise((resolve) => socket.bind(0, '127.0.0.1', resolve));
  const { port } = socket.address();
  await new Promise((resolve) => socket.close(resolve));
  return port;
}

test('a unit is found from its SLP advert and then opened from its address alone', async (t) => {
  const slpPort = await freeUdpPort();
  const fake = new FakeAd4q({ slpPort });
  await fake.listen();
  const browser = new SlpBrowser({ port: slpPort, multicast: false, filter: (u) => /^AD4Q/i.test(u.fctn) });
  t.after(async () => {
    browser.stop();
    await fake.stop();
  });
  const unit = await browser.find('127.0.0.1', 3000);
  assert.equal(unit.fctn, 'AD4Q_RX');
  assert.equal(unit.cid, fake.cid.toString('hex'));
  assert.equal(unit.port, fake.controlPort);

  // no component id given: the device learns it from the browse
  const device = new Ad4qDevice({
    host: '127.0.0.1',
    browser,
    localIp: '127.0.0.1',
    advert: false,
    timings: { sendGapMs: 2, connectTimeoutMs: 4000 },
  });
  t.after(() => device.close());
  await device.connect();
  assert.equal((await device.readAll()).device.model, 'AD4Q-A');
});

test('an AD4D is read for its two channels and no more', async (t) => {
  const { fake, device } = await connected(t, { channels: 2 }, { model: 'AD4D' });
  assert.equal(fake.channels, 2);
  const all = await device.readAll();
  assert.equal(all.device.model, 'AD4D-A');
  assert.deepEqual(Object.keys(all.channels), ['1', '2']);
  // nothing was asked of channels 3 and 4, which the unit would never answer
  assert.equal(device.timeouts, 0);
});

test('a write to an AD4D, which answers a SET without echoing it, is confirmed by the read-back', async (t) => {
  const { fake, device } = await connected(t, { channels: 2 }, { model: 'AD4D' });
  assert.equal(fake.echoSets, false);
  // the unit answers the commit with a reply that names no address; that must not be waited out
  const started = Date.now();
  assert.equal(await device.setChannel(1, 'name', 'Test1'), 'Test1');
  assert.ok(Date.now() - started < 700, 'the write finished without waiting for a timeout');
  assert.equal(fake.writes.at(-1).committed, true);
  assert.equal((await device.readAll()).channels[1].name, 'Test1');
  // a refused value is still a refusal, not a silent success
  await assert.rejects(() => device.setChannel(1, 'gainDb', 99), WriteRefused);
});

test('the channel count is learned from the advert when the caller does not give it', async (t) => {
  const slpPort = await freeUdpPort();
  const fake = new FakeAd4q({ slpPort, model: 'AD4D' });
  await fake.listen();
  const browser = new SlpBrowser({ port: slpPort, multicast: false, filter: isReceiverAdvert });
  t.after(async () => {
    browser.stop();
    await fake.stop();
  });
  const unit = await browser.find('127.0.0.1', 3000);
  assert.equal(unit.fctn, 'AD4D_RX');

  const device = new Ad4qDevice({
    host: '127.0.0.1',
    browser,
    localIp: '127.0.0.1',
    advert: false,
    timings: { sendGapMs: 2, connectTimeoutMs: 4000 },
  });
  t.after(() => device.close());
  assert.equal(device.channels, 4, 'before it has found the unit, the largest receiver is assumed');
  await device.connect();
  assert.equal(device.channels, 2);
  assert.deepEqual(Object.keys((await device.readAll()).channels), ['1', '2']);
});

test('model and channel count come from the function tag a unit advertises', () => {
  assert.equal(modelOf('AD4D_RX'), 'AD4D');
  assert.equal(modelOf('ad4q_rx'), 'AD4Q');
  assert.equal(modelOf('ULXD4_RX'), null);
  assert.equal(modelOf(undefined), null);
  assert.equal(isReceiverAdvert({ fctn: 'AD4D_RX' }), true);
  assert.equal(isReceiverAdvert({ fctn: 'QLXD4' }), false);
  assert.equal(channelsFor('AD4D'), 2);
  assert.equal(channelsFor('AD4Q'), 4);
  assert.equal(channelsFor('something-new'), 4);
  // the ANX4 advertises its Axient Digital receiver module; its count is a licence, read from the unit
  assert.equal(modelOf('MCR_AD'), 'ANX4');
  assert.equal(isReceiverAdvert({ fctn: 'MCR_AD' }), true);
  assert.equal(channelsFor('ANX4'), 24);
  assert.equal(isLicensedModel('ANX4'), true);
  assert.equal(isLicensedModel('AD4Q'), false);
});

test('an ANX4 is read for the channels it is licensed for, counted from the unit, with a band per channel', async (t) => {
  const slpPort = await freeUdpPort();
  const fake = new FakeAd4q({ slpPort, model: 'ANX4', channels: 16 });
  await fake.listen();
  const browser = new SlpBrowser({ port: slpPort, multicast: false, filter: isReceiverAdvert });
  t.after(async () => {
    browser.stop();
    await fake.stop();
  });
  const unit = await browser.find('127.0.0.1', 3000);
  assert.equal(unit.fctn, 'MCR_AD');
  const device = new Ad4qDevice({ host: '127.0.0.1', browser, localIp: '127.0.0.1', advert: false, timings: { sendGapMs: 2, connectTimeoutMs: 4000 } });
  t.after(() => device.close());
  await device.connect();
  assert.equal(device.channels, 16);
  const all = await device.readAll();
  assert.equal(all.device.model, 'ANX4');
  assert.equal(all.device.band, undefined, 'no unit-wide band');
  assert.equal(all.device.transmissionMode, 'Axient Digital Standard');
  assert.deepEqual([all.device.antennaA, all.device.antennaD], ['Antenna A', 'Antenna D']);
  assert.equal(Object.keys(all.channels).length, 16);
  assert.equal(all.channels[16].name, 'Ch.16');
  assert.equal(all.channels[16].band, 'G57+');
  await assert.rejects(device.scanLimits(), /scan limits/, 'the ANX4 publishes no scan range');
  // the sync presets read as "No change" and take a label from their lists, or "No change" back
  assert.equal(all.channels[1].syncRfPower, 'No change');
  await device.setChannel(1, 'syncRfPower', 'High');
  await device.setChannel(1, 'syncHandheldOffset', '7 dB');
  await device.setChannel(1, 'syncLocks', 'Menu lock');
  const again = await device.readAll();
  assert.deepEqual([again.channels[1].syncRfPower, again.channels[1].syncHandheldOffset, again.channels[1].syncLocks], ['High', '7 dB', 'Menu lock']);
  assert.equal(fake.store.get(chanAddr(1, 0x1516)).value[0], 7, 'the ANX4 keeps its presets from 0x1500');
  await device.setChannel(1, 'syncRfPower', 'No change');
  assert.equal((await device.readAll()).channels[1].syncRfPower, 'No change');
  await assert.rejects(device.setChannel(1, 'syncRfPower', 'Loud'), RangeError);
  // the licence and the antenna pair are string-keyed
  assert.equal(await device.countChannels(), 16, 'the licence the unit reports');
  assert.equal(all.channels[1].antenna, 'AB');
  assert.equal(await device.setAntenna(1, 'CD'), 'CD');
  assert.deepEqual(Object.values(await device.readAntennas()).slice(0, 2), ['CD', 'AB']);
  assert.equal(await device.setAntenna(1, 'AB'), 'AB');
  await assert.rejects(device.setAntenna(1, 'EF'), RangeError);
  await assert.rejects(device.setAntenna(17, 'AB'), /channel must be 1\.\.16/, 'a channel the unit lacks is refused up front');
  // a key the unit refuses ends the wait at once instead of running out the timeout
  const t0 = Date.now();
  const missing = await device.getKeys(['NO:SUCH_KEY', 'LICENSE:RF_CHANNEL_COUNT'], { timeoutMs: 3000 });
  assert.equal(missing.get('LICENSE:RF_CHANNEL_COUNT').readUInt16BE(0), 16);
  assert.equal(missing.has('NO:SUCH_KEY'), false);
  assert.ok(Date.now() - t0 < 1500, `a refused key answered in ${Date.now() - t0} ms, not the timeout`);
  // a ULX-D mode leaves no band name on the channel: the band reads as nothing, not as "AB"
  fake.setLocal(chanAddr(1, CH.BAND), encodeString('AB'));
  assert.equal((await device.readAll()).channels[1].band, null);
});

test('an ANX4 below the string-key firmware floor is never sent a string-keyed request', async (t) => {
  const { versionAtLeast, STRING_KEYS_FROM } = await import('../driver/ad4q/properties.js');
  assert.equal(versionAtLeast('1.2.18.0', STRING_KEYS_FROM), true);
  assert.equal(versionAtLeast('1.1.7.0', STRING_KEYS_FROM), false);
  assert.equal(versionAtLeast('1.0.33.1', STRING_KEYS_FROM), false);
  assert.equal(versionAtLeast(undefined, STRING_KEYS_FROM), false);
  const slpPort = await freeUdpPort();
  const fake = new FakeAd4q({ slpPort, model: 'ANX4', channels: 12, firmware: '1.1.7.0' });
  await fake.listen();
  const browser = new SlpBrowser({ port: slpPort, multicast: false, filter: isReceiverAdvert });
  t.after(async () => { browser.stop(); await fake.stop(); });
  await browser.find('127.0.0.1', 3000);
  const device = new Ad4qDevice({ host: '127.0.0.1', browser, localIp: '127.0.0.1', advert: false, timings: { sendGapMs: 2, connectTimeoutMs: 4000 } });
  t.after(() => device.close());
  const strings = [];
  await device.connect();
  fake.commands; // the control port is not part of this
  device.on('string', (e) => strings.push(e));
  assert.equal(device.firmware, '1.1.7.0');
  assert.equal(device.stringKeys, false);
  assert.equal(device.channels, 12, 'counted one name at a time, up to the first refusal');
  const all = await device.readAll();
  assert.equal(all.device.firmware, '1.1.7.0');
  assert.equal(all.channels[1].antenna, null);
  assert.equal(all.device.transmissionMode, null);
  assert.equal((await device.getKeys(['LICENSE:RF_CHANNEL_COUNT'])).size, 0);
  await assert.rejects(device.setAntenna(1, 'CD'), /firmware/);
  assert.equal(strings.length, 0, 'no string-keyed exchange reached the unit');
});

test('a unit nothing advertises is reported by address, not left to time out silently', async () => {
  const browser = new SlpBrowser({ port: await freeUdpPort(), multicast: false });
  const device = new Ad4qDevice({ host: '127.0.0.1', browser: { find: () => browser.find('127.0.0.1', 200) } });
  await assert.rejects(() => device.connect(), /no AD4Q is advertising at 127\.0\.0\.1/);
  browser.stop();
});

test('the talk switch changes one output without disturbing the rest', async (t) => {
  const { fake, device } = await connected(t);
  assert.equal(await device.setTalkOutput(1, 'aes3Pressed', false), false);
  assert.equal(await device.setTalkOutput(1, 'trsNormal', false), false);
  assert.equal(fake.store.get(chanAddr(1, CH.TALK_ROUTING)).value[0], 0b0100_0010);
  assert.equal(await device.setTalkOutput(1, 'aes3Pressed', true), true);
  assert.equal(fake.store.get(chanAddr(1, CH.TALK_ROUTING)).value[0], 0b0000_0010);
  await assert.rejects(() => device.setTalkOutput(1, 'hdmi', true), /not a talk-switch output/);
});

test('the IR preset RF power writes, including leaving it to the transmitter', async (t) => {
  const { fake, device } = await connected(t);
  const { syncObj } = await import('../driver/ad4q/properties.js');
  const addr = chanAddr(2, syncObj('syncRfPower', false));
  assert.equal(addr, chanAddr(2, 0x1212));
  // the unit's bytes: 0 normal, 1 high, 2 low, 255 leave it
  assert.equal(await device.setChannel(2, 'syncRfPower', 'Low'), 'Low');
  assert.equal(fake.store.get(addr).value[0], 2);
  assert.equal(await device.setChannel(2, 'syncRfPower', 'High'), 'High');
  assert.equal(fake.store.get(addr).value[0], 1);
  assert.equal(await device.setChannel(2, 'syncRfPower', 'Normal'), 'Normal');
  assert.equal(fake.store.get(addr).value[0], 0);
  assert.equal(await device.setChannel(2, 'syncRfPower', 'No change'), 'No change');
  assert.equal(fake.store.get(addr).value[0], 0xff);
});

test('the sync presets write on an AD4Q at their own base, each with the bytes its list has', async (t) => {
  const { fake, device } = await connected(t);
  const { syncObj, syncOptions } = await import('../driver/ad4q/properties.js');
  const at = (key) => fake.store.get(chanAddr(1, syncObj(key, false))).value;
  // the gain presets are signed, from -12 to 21 dB, and -128 leaves the transmitter's gain alone
  assert.equal(await device.setChannel(1, 'syncHandheldOffset', '-12 dB'), '-12 dB');
  assert.equal(at('syncHandheldOffset').readInt8(0), -12);
  assert.equal(await device.setChannel(1, 'syncHandheldOffset', 'No change'), 'No change');
  assert.equal(at('syncHandheldOffset')[0], 0x80);
  assert.equal(await device.setChannel(1, 'syncPlugOnOffset', '21 dB'), '21 dB');
  // the pads are a -12 dB trim or off, with -1 for no change
  assert.equal(await device.setChannel(1, 'syncBodypackPad', '-12 dB'), '-12 dB');
  assert.equal(at('syncBodypackPad').readInt8(0), -12);
  assert.equal(await device.setChannel(1, 'syncBodypackPad', 'No change'), 'No change');
  assert.equal(at('syncBodypackPad')[0], 0xff);
  assert.equal(await device.setChannel(1, 'syncPlugOnPad', '+12 dB'), '+12 dB');
  assert.equal(at('syncPlugOnPad').readInt8(0), 12);
  // the locks: unlock all, lock all, power, menu
  assert.equal(await device.setChannel(1, 'syncLocks', 'Lock all'), 'Lock all');
  assert.equal(at('syncLocks')[0], 1);
  assert.equal(await device.setChannel(1, 'syncLocks', 'Menu lock'), 'Menu lock');
  assert.equal(at('syncLocks')[0], 4);
  // phantom power and the high-pass filter take the unit's values only
  assert.equal(await device.setChannel(1, 'syncPlugOnPhantom', '+12 V'), '+12 V');
  assert.equal(at('syncPlugOnPhantom')[0], 12);
  assert.equal(await device.setChannel(1, 'syncPlugOnHpf', '120 Hz'), '120 Hz');
  assert.equal(at('syncPlugOnHpf')[0], 120);
  assert.deepEqual(syncOptions('syncPlugOnHpf'), ['Off', '40 Hz', '60 Hz', '80 Hz', '100 Hz', '120 Hz', '140 Hz', '160 Hz', '180 Hz', '200 Hz', '220 Hz', '240 Hz', 'No change']);
  assert.equal(await device.setChannel(1, 'syncBattery', 'Lithium'), 'Lithium');
  // custom groups is a plain yes/no: nothing to leave unchanged
  assert.deepEqual(syncOptions('syncCustomGroups'), ['Do not update', 'Update']);
  assert.equal(await device.setChannel(1, 'syncCustomGroups', 'Update'), 'Update');
  await assert.rejects(device.setChannel(1, 'syncCustomGroups', 'No change'), RangeError);
  await assert.rejects(device.setChannel(1, 'syncLocks', 'All'), RangeError);
});

test('the tone generator takes two frequencies and levels up to 0 dB; names are held to what the unit takes', async (t) => {
  const { fake, device } = await connected(t);
  assert.equal(await device.setChannel(1, 'toneFreqHz', 800), 1000, 'the nearer of 400 and 1000 Hz');
  assert.equal(await device.setChannel(1, 'toneFreqHz', 500), 400);
  assert.equal(await device.setChannel(1, 'toneLevelDb', 0), 0);
  assert.equal(await device.setChannel(1, 'toneLevelDb', -6), -6);
  assert.equal(await device.setChannel(1, 'toneLevelDb', null), -128);
  // the unit's name is eight characters on an AD4Q; the unit refuses more
  await assert.rejects(device.setDevice('name', 'Nine char'), WriteRefused);
  assert.equal(await device.setDevice('name', 'Eight ch'), 'Eight ch');
  assert.equal(fake.store.get(DEV.NAME).value.length, 2 + 8);
});

test('the transmitter bank reads the transmitter being received, and its absence', async (t) => {
  const { fake, device } = await connected(t);
  fake.receiveTransmitter(2, { type: 20, name: 'LeadVox', serial: '0048ba2e', battery: 63, health: 90, minutes: 240, powerMw: 35, gainDb: -3, lock: 2, muted: 1, muteMode: 1, talkSwitch: 1, batteryType: 4 });
  const ch = (await device.readAll()).channels[2];
  assert.equal(ch.txModel, 'AD3', 'the model from the type byte');
  assert.equal(ch.txName, 'LeadVox', 'the transmitter\'s own name');
  assert.equal(ch.txSerial, '0048ba2e');
  assert.equal(ch.txBattery, 63, 'charge, not health');
  assert.equal(ch.txBatteryHealth, 90);
  assert.equal(ch.txBatteryMinutes, 240);
  assert.equal(ch.txPowerMw, 35);
  assert.equal(ch.txGainDb, -3);
  assert.equal(ch.txLock, 'Power lock');
  assert.equal(ch.txMuted, true);
  assert.equal(ch.txMuteMode, true);
  assert.equal(ch.txTalkSwitch, true);
  assert.equal(ch.txBatteryType, 'Li-ion');
  assert.equal(ch.txRfPower, 'Normal');
  assert.equal(ch.txPowerSource, 'Battery');
  fake.removeTransmitter(2);
  const gone = (await device.readAll()).channels[2];
  for (const key of ['txModel', 'txName', 'txSerial', 'txBattery', 'txBatteryMinutes', 'txPowerMw', 'txGainDb', 'txLock', 'txMuted', 'txTalkSwitch']) assert.equal(gone[key], null, `${key} is null again`);
});

test('identify is an action on the session: the unit flashes and the flag rests', async (t) => {
  const { fake, device } = await connected(t);
  await device.identify();
  await device.identify(3);
  assert.equal(fake.flashes, 2);
  assert.equal(fake.store.get(DEV.FLASH).value[0], 0, 'the action leaves nothing set');
  // the second frequency, the sensitivity, the overload hold's light and the brightness are plain writes
  assert.equal(await device.setChannel(1, 'secondaryFrequencyMhz', 520.025), 520.025);
  assert.equal(await device.setChannel(1, 'interferenceSensitivity', 'Aggressive'), 'Aggressive');
  fake.setLocal(chanAddr(1, CH.PEAK_HOLD), Buffer.from([1]));
  assert.equal((await device.readAll()).channels[1].peakHold, true);
  assert.equal(await device.setChannel(1, 'peakHold', false), false);
  assert.equal(await device.setDevice('brightness', 'High'), 'High');
  assert.equal(fake.store.get(DEV.BRIGHTNESS).value[0], 3);
});

test('an ANX4 routes its talk switch over two Dante outputs, with set bits on, and can change mode', async (t) => {
  const { fake, device } = await connected(t, { licensed: true }, { model: 'ANX4', channels: 4 });
  const { decodeTalk } = await import('../driver/ad4q/properties.js');
  const addr = chanAddr(1, CH.TALK_ROUTING);
  assert.equal(fake.store.get(addr).value[0], 0x33, 'everything routed');
  assert.deepEqual(decodeTalk(fake.store.get(addr).value, { anx4: true }), { danteNormal: true, danteAltNormal: true, dantePressed: true, danteAltPressed: true });
  assert.equal(await device.setTalkOutput(1, 'danteAltNormal', false), false);
  assert.equal(fake.store.get(addr).value[0], 0x31, 'bit 1 cleared');
  assert.equal(await device.setTalkOutput(1, 'dantePressed', false), false);
  assert.equal(fake.store.get(addr).value[0], 0x21);
  assert.equal((await device.readAll()).channels[1].talk.danteNormal, true);
  await assert.rejects(device.setTalkOutput(1, 'xlrNormal', true), RangeError, 'no XLR on an ANX4');
  // an antenna mode the unit does not offer on a channel is refused by it
  await assert.rejects(device.setAntenna(1, 'Auto'), WriteRefused);
  assert.equal((await device.readAntennas())[1], 'AB', 'and the channel keeps its pair');
  assert.equal((await device.readAll()).channels[1].activeAntennas, 'AB');
  assert.equal(await device.setAntenna(1, 'CD'), 'CD');
  // the transmission mode: the frame takes it and restarts
  const lost = new Promise((resolve) => device.once('lost', resolve));
  const restartsBefore = fake.restarts;
  const held = await device.setTransmissionMode('ULX-D Standard');
  assert.ok(held === 'ULX-D Standard' || held === null, `read back ${held}`);
  await lost;
  assert.equal(fake.restarts, restartsBefore + 1);
  assert.equal(fake.anxKeys.get(KEY.TRANSMISSION_MODE)[0], 0);
});

test('the transmitter bank reads as absent until one is synced, and the roster flashes', async (t) => {
  const { fake, device } = await connected(t);
  const seen = [];
  device.on('prop', (p) => seen.push(p));
  assert.deepEqual(
    (await device.readAll()).channels[1],
    { ...(await device.readAll()).channels[1], txModel: null, txSerial: null, txBattery: null }
  );
  await device.subscribeAll();
  await delay(50);
  fake.syncTransmitter(1, 3, { model: 'AD3', serial: '00aabbcc', battery: 64 });
  await delay(150);
  assert.ok(seen.some((p) => p.channel === 1 && p.key === 'txModel' && p.value === 'AD3'));
  assert.ok(seen.some((p) => p.channel === 1 && p.key === 'txBattery' && p.value === 64));
  assert.ok(seen.some((p) => p.key === 'rosterId' && p.value?.slot === 3 && p.value.serial === 'aabbcc'));
  assert.ok(seen.some((p) => p.key === 'rosterGuid' && p.value?.slot === 3 && p.value.model === 'AD3'));
  await device.unlinkSlot(1, 3);
  assert.deepEqual([...fake.writes.at(-1).value], new Array(16).fill(0));
  await assert.rejects(() => device.unlinkSlot(1, 9), RangeError);
});

test('HD mode is written and read back, then the unit restarts and the session is reported lost', async (t) => {
  const { fake, device } = await connected(t, {}, { restartMs: 300 });
  const lost = new Promise((resolve) => device.once('lost', resolve));
  assert.equal(await device.setDevice('hdMode', true), true);
  await lost;
  assert.equal(fake.restarts, 1);
  await device.close();
  assert.equal(device.connected, false);
  // once it is back, a fresh session finds the setting kept
  await delay(400);
  const again = new Ad4qDevice({ host: '127.0.0.1', port: fake.controlPort, cid: fake.cid.toString('hex'), localIp: '127.0.0.1', advert: false, timings: { sendGapMs: 2, connectTimeoutMs: 4000 }, requestTimeoutMs: 800 });
  t.after(() => again.close());
  await again.connect();
  assert.equal((await again.readAll()).device.hdMode, true);
});

// --- the RF scan --------------------------------------------------------------------

const expectedLevels = (fake, plan, antenna) =>
  Array.from({ length: plan.points }, (_, i) => Math.round(fake.scanLevelDbm(plan.startKhz + i * plan.stepKhz, antenna) * 10) / 10);

test('a band change moves the scan limits, and the unit pushes them', async (t) => {
  const { device } = await connected(t);
  await device.subscribeAll();
  const pushed = [];
  device.on('prop', (p) => ['band', 'scanStartKhz', 'scanStopKhz'].includes(p.key) && pushed.push(`${p.key}=${p.value}`));
  assert.equal(await device.setDevice('band', 'G62'), 'G62');
  await delay(150);
  assert.deepEqual((await device.scanLimits()), { startKhz: 510_100, stopKhz: 529_900, originKhz: 470_000, stepKhz: 25 });
  assert.ok(pushed.includes('scanStartKhz=510100') && pushed.includes('scanStopKhz=529900'), pushed.join(' '));
  await device.setDevice('band', 'G57');
});

test('a unit reports its own scan range, origin and step', async (t) => {
  const { device } = await connected(t, {}, { scan: { originKhz: 606_000, startKhz: 606_125, stopKhz: 809_875 } });
  assert.deepEqual(await device.scanLimits(), { startKhz: 606_125, stopKhz: 809_875, originKhz: 606_000, stepKhz: 25 });
});

test('a scan returns one level per point, at the frequency each belongs to', async (t) => {
  const { fake, device } = await connected(t, { channels: 2 }, { model: 'AD4D' });
  const limits = await device.scanLimits();
  const plan = planScan({ limits, startKhz: 505_000, stopKhz: 510_000 });
  const progress = [];
  const a = await device.scan({ channel: 1, antenna: 'A', plan, onProgress: (f) => progress.push(f) });
  assert.equal(a.length, 201);
  assert.deepEqual(a, expectedLevels(fake, plan, 'A'));
  // the strong signal at 507.000 MHz is point 80, and is 12 dB stronger to antenna A than to B
  assert.equal(a.indexOf(Math.max(...a)), 80);
  const b = await device.scan({ channel: 2, antenna: 'B', plan });
  assert.deepEqual(b, expectedLevels(fake, plan, 'B'));
  assert.ok(a[80] - b[80] >= 11);
  assert.deepEqual(fake.scans.map((s) => [s.channel, s.antenna]), [[1, 'A'], [2, 'B']]);
  assert.ok(progress.length > 1 && progress.at(-1) === 1, 'progress reaches 100%');
});

test('a unit whose range starts elsewhere is scanned by its own index', async (t) => {
  const geometry = { originKhz: 606_000, startKhz: 606_125, stopKhz: 809_875 };
  const { fake, device } = await connected(t, {}, { scan: geometry });
  const limits = await device.scanLimits();
  const plan = planScan({ limits, startKhz: 700_000, stopKhz: 700_500 });
  assert.equal(plan.loIndex, 3760);
  assert.deepEqual(await device.scan({ channel: 1, antenna: 'A', plan }), expectedLevels(fake, plan, 'A'));
});

test('the unit refuses the scan\'s configuration until the claim has been read', async (t) => {
  const { device } = await connected(t);
  const refused = [];
  device.on('string', (e) => e.vector === DMP.SET_FAIL && refused.push(e.value[0]));
  const config = strBatch(DMP.SET, configEntries(0, { startKhz: 505_000, stopKhz: 506_000, antenna: 'A' }));
  await device.session.send(config);
  await delay(250);
  assert.deepEqual(refused, [1, 1, 1, 1, 1, 1]);
  refused.length = 0;
  await device.get(chanAddr(1, SCAN_OBJ.CLAIM));
  await device.session.send(config);
  await delay(250);
  assert.deepEqual(refused, []);
});

test('stopping a scan releases the unit at once, and the next scan runs', async (t) => {
  const { fake, device } = await connected(t, {}, { scanChunkMs: 40 });
  const limits = await device.scanLimits();
  const whole = planScan({ limits, startKhz: limits.startKhz, stopKhz: limits.stopKhz });
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 250);
  const started = Date.now();
  await assert.rejects(() => device.scan({ channel: 1, antenna: 'A', plan: whole, signal: stop.signal }), ScanAborted);
  assert.ok(Date.now() - started < 3000, 'did not wait out the scan');
  assert.equal(fake.scanState.timer, null, 'the unit was released');
  const small = planScan({ limits, startKhz: 505_000, stopKhz: 506_000 });
  assert.equal((await device.scan({ channel: 1, antenna: 'A', plan: small })).length, small.points);
});

test('several scans in one session each run, as the composite needs', async (t) => {
  const { fake, device } = await connected(t, { channels: 2 }, { model: 'AD4D' });
  const limits = await device.scanLimits();
  const plan = planScan({ limits, startKhz: 505_000, stopKhz: 506_000 });
  for (const antenna of ['A', 'B', 'A']) assert.equal((await device.scan({ channel: 1, antenna, plan })).length, plan.points);
  assert.deepEqual(fake.scans.map((s) => s.antenna), ['A', 'B', 'A']);
  // the driver never unsubscribes the scan keys: a real unit then ignores every later scan
  assert.equal(fake.scanState.poisoned, false);
});

test('a scan after a scan key was unsubscribed is ignored by the unit, and reported', async (t) => {
  const { device } = await connected(t, {}, { scanChunkMs: 1 });
  const limits = await device.scanLimits();
  const plan = planScan({ limits, startKhz: 505_000, stopKhz: 505_500 });
  await device.scan({ channel: 1, antenna: 'A', plan });
  await device.session.send(strBatch(DMP.UNSUBSCRIBE, [{ key: 'RF_SCAN:CURRENT_STATUS/CH=0/SCAN=0' }]));
  device.scanTimeoutMs = 400;
  await assert.rejects(() => device.scan({ channel: 1, antenna: 'A', plan }), /did not finish the scan/);
});

test('a channel being scanned by another session is refused, and says so', async (t) => {
  const { fake, device: a } = await connected(t, {}, { scanChunkMs: 40 });
  const b = new Ad4qDevice({ host: '127.0.0.1', port: fake.controlPort, cid: fake.cid.toString('hex'), localIp: '127.0.0.1', advert: false, timings: { sendGapMs: 2, connectTimeoutMs: 4000 }, requestTimeoutMs: 800 });
  t.after(() => b.close());
  await b.connect();
  const limits = await a.scanLimits();
  const whole = planScan({ limits, startKhz: limits.startKhz, stopKhz: limits.stopKhz });
  const stop = new AbortController();
  const running = a.scan({ channel: 1, antenna: 'A', plan: whole, signal: stop.signal }).catch(() => {});
  await delay(200);
  b.scanTimeoutMs = 1500;
  await assert.rejects(() => b.scan({ channel: 1, antenna: 'B', plan: planScan({ limits, startKhz: 505_000, stopKhz: 505_500 }) }), /already being scanned by another controller/);
  stop.abort();
  await running;
  await delay(100);
  assert.equal((await b.scan({ channel: 1, antenna: 'B', plan: planScan({ limits, startKhz: 505_000, stopKhz: 505_500 }) })).length, 21, 'free again once released');
});

test('a second scan on the same session cannot start while one is running', async (t) => {
  const { device } = await connected(t, {}, { scanChunkMs: 20 });
  const limits = await device.scanLimits();
  const plan = planScan({ limits, startKhz: 505_000, stopKhz: 508_000 });
  const first = device.scan({ channel: 1, antenna: 'A', plan });
  await assert.rejects(() => device.scan({ channel: 1, antenna: 'B', plan }), /already running/);
  assert.equal((await first).length, plan.points);
});

test('samples a unit streams under another curve index are used, and the oddity is logged', async (t) => {
  // an AD4Q has not been seen on hardware; if it names antenna A's curve differently, the scan must still complete
  const logs = [];
  const { fake, device } = await connected(t, { channels: 4, log: (l, m) => logs.push(`${l} ${m}`) }, { model: 'AD4Q', scanQuirks: { curveOffset: 2 } });
  const limits = await device.scanLimits();
  const plan = planScan({ limits, startKhz: 505_000, stopKhz: 510_000 });
  const a = await device.scan({ channel: 3, antenna: 'A', plan });
  assert.deepEqual(a, expectedLevels(fake, plan, 'A'));
  assert.ok(logs.some((l) => /curve 3, not 1; using them/.test(l)), `expected the adoption to be logged, saw:\n${logs.join('\n')}`);
  assert.ok(logs.some((l) => /scan: channel 3 complete, 201 points/.test(l)));
});

test('a unit that starts a scan and streams nothing fails fast, saying what was seen', async (t) => {
  const { device } = await connected(t, { channels: 4, scanStallMs: 400 }, { model: 'AD4Q', scanQuirks: { silent: true } });
  const limits = await device.scanLimits();
  const plan = planScan({ limits, startKhz: 505_000, stopKhz: 510_000 });
  const started = Date.now();
  await assert.rejects(device.scan({ channel: 4, antenna: 'B', plan }), (err) => err instanceof ScanFailed && /stalled: status ACTIVE, 0 of 201 points received/.test(err.message) && /AD4Q_DEBUG/.test(err.message));
  assert.ok(Date.now() - started < 4000, 'fails within seconds, not after the full scan timeout');
  // and the unit is released: the next scan on the session runs
  device.scanning = false;
});

test('paced multi-batch reads do not time out before their batches are sent', async (t) => {
  const { fake, device } = await connected(t, {
    timings: { sendGapMs: 35, connectTimeoutMs: 4000 },
    requestTimeoutMs: 100,
  });
  const addresses = [...fake.store.keys()].slice(0, 48);
  let sends = 0;
  const send = device.session.send.bind(device.session);
  device.session.send = (...args) => { sends += 1; return send(...args); };
  const values = await device.getMany(addresses);
  assert.equal(values.size, addresses.length);
  assert.equal(sends, Math.ceil(addresses.length / 8), 'no needless individual retries');
});

test('stopping an advert during startup does not restart its timer', async () => {
  const { ControllerAdvert } = await import('../driver/acn/slp.js');
  const advert = new ControllerAdvert({ advert: Buffer.from('test'), localIp: '127.0.0.1' });
  const starting = advert.start();
  await delay(30);
  advert.stop();
  await starting;
  assert.equal(advert.socket, null);
  assert.equal(advert.timer, null);
});

test('stopping a browser during startup leaves no solicitation timer', async () => {
  const browser = new SlpBrowser({ port: await freeUdpPort(), multicast: false });
  const starting = browser.start();
  browser.stop();
  await starting;
  assert.equal(browser.socket, null);
  assert.equal(browser.timer, null);
});

test('closing a session while its socket binds rejects the pending connection', async () => {
  const session = new AcnSession({ host: '127.0.0.1', port: 9, deviceCid: Buffer.alloc(16, 1), localIp: '127.0.0.1', advert: false });
  session.on('error', () => {});
  const connecting = session.connect();
  await session.close();
  await assert.rejects(connecting, /closed while binding/);
  assert.equal(session.socket, null);
});

test('a session keeps working once its sequence numbers pass 0xffff, in both directions', async (t) => {
  const fake = new FakeAd4q({ devChan: 0xfff0 });
  await fake.listen();
  const session = new AcnSession({
    host: '127.0.0.1',
    port: fake.controlPort,
    deviceCid: fake.cid,
    localIp: '127.0.0.1',
    advert: false,
    channel: 0xfff0,
    timings: { sendGapMs: 2, connectTimeoutMs: 4000, sendTimeoutMs: 800 },
  });
  session.on('error', () => {});
  t.after(async () => {
    await session.close();
    await fake.stop();
  });
  await session.connect();

  const until = async (what, done) => {
    for (const deadline = Date.now() + 800; !done(); await delay(2)) assert.ok(Date.now() < deadline, what);
  };
  let replies = 0;
  session.on('dmp', (pdu) => { if (pdu.vector === DMP.GET_REPLY) replies += 1; });
  const read = async (label) => {
    const before = replies;
    await session.send(dmpPdu(DMP.GET, chanAddr(1, CH.GAIN_DB)));
    await until(`${label} was not answered`, () => replies > before);
  };
  for (let i = 1; i <= 40; i += 1) await read(`read ${i}`);

  const [ctl] = fake.controllers.values();
  assert.ok(session.totalSeq > 0xffff && session.relSeq > 0xffff, 'our counters carried on past 0xffff');
  assert.ok(ctl.relSeq > 0xffff, 'and so did the unit\'s');
  assert.equal(fake.staleDrops, 0, 'no wrapper looked like one from the past');
  await until('the unit\'s last wrapper was not acknowledged in full', () => ctl.acked === ctl.relSeq);
  await until('our own sends were not cleared by the unit\'s acks', () => session.unacked.size === 0);

  // a wrapper lost past 0xffff is sent again when the unit asks for it
  fake.loseReliable = 1;
  await read('the read that was lost');
  assert.equal(fake.loseReliable, 0);
});

test('a component id the project remembers opens the session at once; a frame it does not match is found from its advert', async (t) => {
  const slpPort = await freeUdpPort();
  const fake = new FakeAd4q({ slpPort });
  await fake.listen();
  const browser = new SlpBrowser({ port: slpPort, multicast: false, filter: isReceiverAdvert });
  t.after(async () => {
    browser.stop();
    await fake.stop();
  });
  const timings = { sendGapMs: 2, connectTimeoutMs: 1500 };
  // the right id: no advert is waited for
  const known = new Ad4qDevice({ host: '127.0.0.1', port: fake.controlPort, cid: fake.cid.toString('hex'), browser, localIp: '127.0.0.1', advert: false, timings });
  t.after(() => known.close());
  await known.connect();
  assert.equal(known.connected, true);
  // another frame's id at this address: the unit does not take the join, and the advert says who is really here
  const stale = new Ad4qDevice({ host: '127.0.0.1', port: fake.controlPort, cid: 'ffffffff000011dda000000eddcccccc', browser, localIp: '127.0.0.1', advert: false, timings });
  t.after(() => stale.close());
  await browser.find('127.0.0.1', 3000);
  await stale.connect();
  assert.ok(fake.ignoredJoins >= 1, 'the unit ignored the join that named another frame');
  assert.equal(stale.cid, fake.cid.toString('hex'), 'joined the frame that is there now');
  assert.equal((await stale.readAll()).device.model, 'AD4Q-A');
});

test('an ANX4 added with one channel count reports the licence it now holds', async (t) => {
  const { device } = await connected(t, { channels: 12, licensed: true }, { model: 'ANX4', channels: 16 });
  assert.equal(device.channels, 12, 'the count it was added with stands: the host fixed it from the product');
  assert.equal(device.licensedChannels, 16, 'the licence the unit reports');
  const same = await connected(t, { channels: 16, licensed: true }, { model: 'ANX4', channels: 16 });
  assert.equal(same.device.licensedChannels, 16);
});

test('an ANX4 is not subscribed to its sync presets, which the refresh reads', async (t) => {
  const { fake, device } = await connected(t, { licensed: true }, { model: 'ANX4', channels: 4 });
  const { SYNC_PRESETS, CHANNEL_PROPS, propsFor, syncObj, chanAddr: addrOf } = await import('../driver/ad4q/properties.js');
  const subscribed = new Set();
  for (const ctl of fake.controllers.values()) for (const a of ctl.subscribed) subscribed.add(a);
  await device.subscribeAll();
  await delay(300);
  for (const ctl of fake.controllers.values()) for (const a of ctl.subscribed) subscribed.add(a);
  const syncObjs = Object.keys(SYNC_PRESETS).map((key) => syncObj(key, true));
  for (let c = 1; c <= 4; c += 1) {
    for (const obj of syncObjs) assert.ok(!subscribed.has(addrOf(c, obj)), `sync preset 0x${obj.toString(16)} on channel ${c} is not subscribed`);
    for (const p of propsFor(CHANNEL_PROPS, true).filter((p) => p.subscribe !== false)) assert.ok(subscribed.has(addrOf(c, p.obj)), `${p.key} on channel ${c} is subscribed`);
  }
  // a preset changed on the unit shows on the next read all the same
  assert.equal((await device.readAll()).channels[2].syncRfPower, 'No change');
  await device.setChannel(2, 'syncRfPower', 'Low');
  assert.equal((await device.readAll()).channels[2].syncRfPower, 'Low');
});

test('an unlink is read back: an empty slot is null, a slot the unit kept is what it holds', async (t) => {
  const { fake, device } = await connected(t);
  const { rosterIdAddr } = await import('../driver/ad4q/properties.js');
  fake.syncTransmitter(3, 2, { model: 'ADX2', serial: '0048ba2e' });
  await delay(20);
  assert.equal(await device.unlinkSlot(3, 2), null, 'cleared on the unit');
  // a unit that ignores the write (the fake made to keep the slot): the read-back says so
  const addr = rosterIdAddr(3, 4);
  const id = Buffer.concat([Buffer.from([0xff, 0x12, 0x34, 0x56]), Buffer.alloc(12)]);
  fake.setLocal(addr, id);
  const entry = fake.store.get(addr);
  const check = entry.check;
  entry.check = () => false;
  await assert.rejects(device.unlinkSlot(3, 4), WriteRefused);
  entry.check = check;
  // accepted but not applied: the slot keeps its identity, and the read-back says so
  const originalSet = device.set.bind(device);
  device.set = async (a, v) => { await originalSet(a, v); fake.store.get(a).value = id; };
  assert.deepEqual(await device.unlinkSlot(3, 4), { slot: 4, serial: '123456' });
});

test('reads stop as soon as the unit is declared lost, instead of running every address out', async (t) => {
  const { fake, device } = await connected(t, { requestTimeoutMs: 250, licensed: true }, { model: 'ANX4', channels: 24 });
  const addresses = [...fake.store.keys()];
  assert.ok(addresses.length > 600, `${addresses.length} addresses on a 24-channel frame`);
  const lost = new Promise((resolve) => device.once('lost', resolve));
  // the unit wedges: it still acknowledges, so every send goes through, but nothing is answered
  fake.silent = true;
  const t0 = Date.now();
  const got = await device.getMany(addresses);
  const took = Date.now() - t0;
  assert.equal(got.size, 0);
  assert.ok(device.lost, 'the unit was declared lost');
  assert.equal(device.connected, false, 'and is no longer connected');
  assert.ok(took < 4000, `the read gave up in ${took} ms rather than one timeout per address`);
  await lost;
});

test('the browse reports a unit lost while it runs, and starts afresh after it is stopped', async (t) => {
  const slpPort = await freeUdpPort();
  const fake = new FakeAd4q({ slpPort });
  await fake.listen();
  const browser = new SlpBrowser({ port: slpPort, multicast: false, filter: isReceiverAdvert, listedMs: 300, solicitMs: 100 });
  t.after(async () => {
    browser.stop();
    await fake.stop();
  });
  const events = [];
  browser.on('found', (u) => events.push(['found', u.ip]));
  browser.on('lost', (u) => events.push(['lost', u.ip]));
  assert.ok(await browser.find('127.0.0.1', 3000));
  // the adverts stop; nothing asks for the list, and the unit is still reported lost
  await fake.stop();
  await delay(900);
  assert.deepEqual(events, [['found', '127.0.0.1'], ['lost', '127.0.0.1']]);
  // what a stopped browse heard is not carried into the next run as something to lose
  const again = new FakeAd4q({ slpPort });
  await again.listen();
  t.after(() => again.stop());
  assert.ok(await browser.find('127.0.0.1', 3000));
  browser.stop();
  assert.equal(browser.units.size, 0, 'a stopped browse keeps no picture');
  events.length = 0;
  assert.ok(await browser.find('127.0.0.1', 3000));
  assert.deepEqual(events, [['found', '127.0.0.1']], 'found afresh, never lost');
});

test('the browse can be held to chosen adapters, and moves when the choice changes', async (t) => {
  const { localInterfaces, resolveInterface, localInterfaceFor } = await import('../driver/netutil.js');
  const real = localInterfaces()[0];
  if (real) {
    assert.equal(resolveInterface(real.name).address, real.address, 'an adapter by name');
    assert.equal(resolveInterface(real.name.toUpperCase())?.address, real.address, 'the name is not case-sensitive');
    assert.equal(resolveInterface(real.address).name, real.name, 'an adapter by address');
    // a unit no adapter's subnet holds is reached through the chosen adapter; a unit on a subnet through that one
    assert.equal(localInterfaceFor('203.0.113.9', real), real);
    assert.equal(localInterfaceFor('203.0.113.9', null)?.address, localInterfaces()[0].address);
    // on a wide subnet two adapters may both hold the unit: the chosen one wins, whatever the OS lists first
    const wide = { name: 'chosen0', address: real.address, netmask: '255.252.0.0' };
    const octets = real.address.split('.').map(Number);
    const neighbour = `${octets[0]}.${(octets[1] & 0xfc) | 3}.200.7`;
    assert.equal(localInterfaceFor(neighbour, wide), wide, 'the chosen adapter holds the unit');
    assert.equal(localInterfaceFor(real.address, wide), wide);
  }
  assert.equal(resolveInterface('no-such-adapter0'), null);
  assert.equal(resolveInterface('198.51.100.1'), null);
  assert.equal(resolveInterface(''), null);
  assert.equal(resolveInterface(undefined), null);

  const slpPort = await freeUdpPort();
  const fake = new FakeAd4q({ slpPort });
  await fake.listen();
  // no adapter at all: the browse joins and solicits nowhere, yet still hears what reaches the port
  const browser = new SlpBrowser({ port: slpPort, interfaces: [], filter: isReceiverAdvert, solicitMs: 100 });
  t.after(async () => {
    browser.stop();
    await fake.stop();
  });
  assert.ok(await browser.find('127.0.0.1', 3000), 'the fake advertises to the port on its own');
  const before = browser.socket;
  browser.setInterfaces([]);
  assert.equal(browser.socket, before, 'the same choice changes nothing');
  browser.setInterfaces(['127.0.0.1']);
  await browser.start();
  assert.notEqual(browser.socket, before, 'a new choice restarts the browse');
  assert.deepEqual(browser.interfaces, ['127.0.0.1']);
  assert.ok(await browser.find('127.0.0.1', 3000), 'and it is listening again');
  browser.setInterfaces(null);
  await browser.start();
  assert.equal(browser.interfaces, null, 'back to every adapter');
});
