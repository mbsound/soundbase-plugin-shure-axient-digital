// The ShowLink preference only newer firmware holds: set remotely per channel on a receiver,
// and on an ADX transmitter itself. A unit that lacks it is asked once and then left alone.

import test from 'node:test';
import assert from 'node:assert/strict';
import { Ad4qDevice } from '../driver/ad4q/device.js';
import { FakeAd4q } from '../driver/fake/fake-ad4q.js';
import { ACCESS_MODE_LABELS, CH, chanAddr } from '../driver/ad4q/properties.js';
import { FakeAd610, fakeAdx } from '../driver/fake/fake-ad610.js';
import { ADX_NEWER_IDS } from '../driver/adx/properties.js';
import { ADX_UNIT_KEY, AdxMonitoringAdapter } from '../driver/adx/monitor.js';
import { KEYS, PRODUCT_ADX, propertyDescriptors } from '../adapter.js';

const NEWER = [CH.REMOTE_PREFERRED_ID, CH.REMOTE_ACCESS_MODE];
const isNewer = (addr) => (addr >>> 24) === 0x02 && NEWER.includes(addr & 0xffff);

async function receiver(t, fakeOptions = {}) {
  const fake = new FakeAd4q(fakeOptions);
  await fake.listen();
  // every address the unit is asked for
  const asked = [];
  const get = fake.store.get.bind(fake.store);
  fake.store.get = (addr) => {
    asked.push(addr >>> 0);
    return get(addr);
  };
  const device = new Ad4qDevice({
    host: '127.0.0.1', port: fake.controlPort, cid: fake.cid.toString('hex'), localIp: '127.0.0.1', advert: false,
    timings: { sendGapMs: 2, connectTimeoutMs: 4000 }, requestTimeoutMs: 800,
  });
  t.after(async () => {
    await device.close();
    await fake.stop();
  });
  await device.connect();
  return { fake, device, asked };
}

for (const model of ['AD4Q', 'AD4D', 'ANX4']) {
  const options = model === 'ANX4' ? { model, channels: 4 } : { model };

  test(`${model} on newer firmware: the remote preferred ID and access mode are read and written per channel`, async (t) => {
    const { fake, device } = await receiver(t, options);
    assert.equal(device.showLinkPreference, true);
    const all = await device.readAll();
    assert.equal(all.channels[2].remotePreferredId, 255, 'the default');
    assert.equal(all.channels[2].remoteAccessMode, 'Priority');
    assert.equal(await device.setChannel(2, 'remotePreferredId', 9), 9);
    assert.equal(await device.setChannel(2, 'remoteAccessMode', 'Strict'), 'Strict');
    assert.deepEqual(fake.store.get(chanAddr(2, CH.REMOTE_PREFERRED_ID)).value, Buffer.from([9]));
    assert.deepEqual(fake.store.get(chanAddr(2, CH.REMOTE_ACCESS_MODE)).value, Buffer.from([1]));
    assert.deepEqual(fake.store.get(chanAddr(1, CH.REMOTE_PREFERRED_ID)).value, Buffer.from([255]), 'channel 1 is untouched');
    await assert.rejects(device.setChannel(1, 'remoteAccessMode', 'Loose'), /Priority, Strict/);
  });

  test(`${model} on older firmware: asked once at connection, then never again`, async (t) => {
    const { device, asked } = await receiver(t, { ...options, showLinkPreference: false });
    assert.equal(device.showLinkPreference, false);
    assert.deepEqual(asked.filter(isNewer), [chanAddr(1, CH.REMOTE_PREFERRED_ID)], 'one read');
    asked.length = 0;
    for (let i = 0; i < 2; i += 1) {
      const all = await device.readAll();
      assert.equal('remotePreferredId' in all.channels[1], false);
      assert.equal(all.channels[1].name != null, true, 'the rest reads as before');
    }
    await device.subscribeAll();
    assert.deepEqual(asked.filter(isNewer), [], 'no refresh or subscription touches what the unit lacks');
  });
}

test('the receiver dialog offers the preference only where the unit holds it', () => {
  for (const model of ['AD4Q-A', 'AD4D-A', 'ANX4']) {
    const older = propertyDescriptors({ model }).map((p) => p.id);
    assert.equal(older.includes('remotePreferredId') || older.includes('remoteAccessMode'), false, `${model}: not offered by default`);
    const newer = propertyDescriptors({ model, showLinkPreference: true });
    const byId = new Map(newer.map((p) => [p.id, p]));
    assert.deepEqual(byId.get('remotePreferredId').value, { type: 'enum', options: [255, ...Array.from({ length: 255 }, (_, i) => i)], labels: { 255: 'Open' } });
    assert.equal(byId.get('remotePreferredId').scope, 'channel');
    assert.deepEqual(byId.get('remotePreferredId').stateBinding, { key: KEYS.showLinkPreference, path: ['preferredId'] });
    assert.deepEqual(byId.get('remoteAccessMode').value, { type: 'enum', options: ['Priority', 'Strict'], labels: { ...ACCESS_MODE_LABELS } });
    assert.deepEqual(byId.get('remoteAccessMode').stateBinding, { key: KEYS.showLinkPreference, path: ['accessMode'] });
    assert.equal(byId.get('remoteAccessMode').group, 'transmitters');
    assert.deepEqual([byId.get('remotePreferredId').label, byId.get('remoteAccessMode').label], ['Preferred access point ID', 'Preferred access point mode']);
    for (const id of ['remotePreferredId', 'remoteAccessMode']) assert.deepEqual(byId.get(id).effects, ['communicationRestart']);
    // nothing else moves
    assert.deepEqual(newer.map((p) => p.id).filter((id) => !['remotePreferredId', 'remoteAccessMode'].includes(id)), older);
  }
});

const FAST = { sendGapMs: 2, connectTimeoutMs: 4000 };
async function transmitter(t, overrides = {}) {
  const ap = new FakeAd610({ name: 'FOH AP' });
  await ap.listen();
  const tx = await ap.addPortable(fakeAdx('ADX2', { overrides: { deviceId: 'Lead HH', ...overrides } }));
  t.after(() => ap.stop());
  const asked = [];
  const get = tx.props.get.bind(tx.props);
  tx.props.get = (addr) => {
    asked.push(addr);
    return get(addr);
  };
  const adapter = new AdxMonitoringAdapter(
    { id: `adx:${tx.id}`, product: PRODUCT_ADX('ADX2') },
    { model: 'ADX2', host: '127.0.0.1', port: tx.controlPort, cid: tx.id, localIp: '127.0.0.1', advert: false, timings: FAST, refreshMs: 5000, log: () => {} }
  );
  const state = {};
  adapter.onState = (k, v) => { state[k] = v; };
  adapter.onWarnings = () => {};
  t.after(() => adapter.close());
  const opened = await adapter.open();
  return { tx, adapter, state, opened, asked };
}

test('an ADX on newer firmware: the preferred ID and access mode are settings', async (t) => {
  const { tx, adapter, state, opened } = await transmitter(t);
  const byId = new Map(opened.properties.map((p) => [p.id, p]));
  assert.deepEqual(byId.get('preferredId').value, { type: 'enum', options: [255, ...Array.from({ length: 255 }, (_, i) => i)], labels: { 255: 'Open' } });
  assert.equal(byId.get('preferredId').group, 'showlink');
  assert.deepEqual([byId.get('preferredId').label, byId.get('preferredAccessMode').label], ['Preferred Access Point ID', 'Preferred Access Point Mode']);
  for (const id of ['preferredId', 'preferredAccessMode']) assert.deepEqual(byId.get(id).effects, ['communicationRestart']);
  assert.deepEqual(byId.get('preferredAccessMode').value, { type: 'enum', options: ['Priority', 'Strict'], labels: { ...ACCESS_MODE_LABELS } });
  assert.equal(state[ADX_UNIT_KEY].preferredId, 255);
  assert.equal(state[ADX_UNIT_KEY].preferredAccessMode, 'Priority');
  await adapter.setProperty({ propertyId: 'preferredId', value: 4 });
  await adapter.setProperty({ propertyId: 'preferredAccessMode', value: 'Strict' });
  assert.deepEqual(tx.props.get(0x01021041), Buffer.from([4]));
  assert.deepEqual(tx.props.get(0x01021042), Buffer.from([1]));
  assert.equal(state[ADX_UNIT_KEY].preferredId, 4);
  assert.equal(state[ADX_UNIT_KEY].preferredAccessMode, 'Strict');
});

test('an ADX on older firmware: neither is offered, read again or written', async (t) => {
  const { adapter, state, opened, asked } = await transmitter(t, { preferredId: undefined, preferredAccessMode: undefined });
  const ids = opened.properties.map((p) => p.id);
  for (const id of ADX_NEWER_IDS) assert.equal(ids.includes(id), false, `${id} is not offered`);
  assert.ok(ids.includes('showLinkPower'), 'the rest of the ShowLink section stands');
  const newer = (a) => a === 0x01021041 || a === 0x01021042;
  assert.equal(asked.filter(newer).length, 2, 'one read each, at connection');
  asked.length = 0;
  await adapter.refresh?.();
  assert.deepEqual(asked.filter(newer), [], 'never asked again');
  assert.equal(state[ADX_UNIT_KEY].preferredId ?? null, null);
  await assert.rejects(adapter.setProperty({ propertyId: 'preferredId', value: 4 }), /No setting/);
});
