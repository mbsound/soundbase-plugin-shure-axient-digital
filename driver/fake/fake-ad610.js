// A fake AD610 access point with the transmitters it proxies, for tests and the in-app
// simulator: the real wire, no hardware. The access point advertises itself and every
// portable in one SLP reply, each portable with a port of its own at the access point's
// address; each is a device of this family: it joins a controller back on a channel of its
// own, declares DMP and accepts the controller's declaration, answers GETs, applies committed
// SETs and echoes them, accepts subscriptions and pushes what changes, and acknowledges every
// reliable wrapper.

import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import {
  COMMIT_PDU,
  DMP,
  SDT,
  buildJoin,
  buildJoinAccept,
  buildWrapper,
  clientBlock,
  dmpPdu,
  mgmtAck,
  parseDmp,
  parseWrapper,
  pduEncode,
  rootParse,
  sdtMessages,
} from '../acn/pdu.js';
import { SLP_PORT, buildGatewayAttrRply } from '../acn/slp.js';
import { ADX_BY_ID, ADX_NEWER_IDS, adxDefaults } from '../adx/properties.js';

const noop = () => {};
const PLAIN = 2;
const FAIL_NOT_A_PROPERTY = 2;
const FAIL_DATA_ERROR = 5;
const u32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0, 0);
  return b;
};
/** a reply that names no address: how a unit answers the commit after a write-only SET */
const NO_ADDRESS_REPLY = Buffer.from([0x70, 0x06, DMP.GET_REPLY, 0x00, 0x00, 0x00]);
const SUBSCRIBE = 7;
const SUB_ACCEPT = 12;
const SUB_REJECT = 13;
const TAIL = '000011dda000000eddcccccc';

/** A component id in Shure's form: four bytes of identity, then the fixed tail. */
export const fakeCid = (lead = 'ff2c') => Buffer.concat([Buffer.from(lead, 'hex'), randomBytes(2), Buffer.from(TAIL, 'hex')]);

/** One device of the family behind an access point: a property store on the real wire. */
export class FakeProxiedDevice extends EventEmitter {
  /**
   * @param {object} options
   * @param {Buffer} [options.cid]
   * @param {string} [options.fctn] the model tag its record carries (`ADX2`, `AD610`)
   * @param {string} [options.uacn] the name its record carries
   * @param {string} [options.host]
   * @param {Map<number, Buffer>} [options.props]
   * @param {Set<number>} [options.actions] write-only addresses, answered with a reply that names no address
   * @param {boolean} [options.echoSets=true] answer a committed SET with an EVENT
   * @param {boolean} [options.declares=true] declare DMP to the controller once joined
   */
  constructor({ cid = fakeCid(), fctn = 'ADX2', uacn = fctn, host = '127.0.0.1', props = new Map(), actions = new Set(), echoSets = true, declares = true } = {}) {
    super();
    this.cid = Buffer.from(cid);
    this.fctn = fctn;
    this.uacn = uacn;
    this.host = host;
    this.props = props;
    this.actions = actions;
    this.echoSets = echoSets;
    this.declares = declares;
    this.devChan = 0x4200 | (randomBytes(1)[0] << 4);
    this.controllers = new Map(); // "ip:port" -> controller state
    this.checks = new Map(); // address -> (value: Buffer) => boolean
    this.socket = null;
    this.controlPort = 0;
    this.powered = true;
    this.writes = []; // every SET, `{ addr, value, committed }`
    this.pulsed = []; // every action address written
    this.joins = 0;
    this.ignoredJoins = 0;
  }

  get id() {
    return this.cid.toString('hex');
  }

  async listen() {
    this.socket = dgram.createSocket('udp4');
    this.socket.on('error', noop);
    this.socket.on('message', (data, rinfo) => this.onDatagram(data, rinfo));
    await new Promise((resolve) => this.socket.bind({ port: 0, address: this.host }, resolve));
    this.controlPort = this.socket.address().port;
    return this;
  }

  async stop() {
    const socket = this.socket;
    this.socket = null;
    this.controllers.clear();
    if (socket) await new Promise((resolve) => socket.close(resolve));
  }

  get(addr) {
    return this.props.get(addr) ?? null;
  }

  /** Changes a property as the unit itself would and pushes it to the controllers that subscribed. */
  setRaw(addr, value, { notify = true } = {}) {
    this.props.set(addr, Buffer.from(value));
    if (notify) for (const ctl of this.controllers.values()) if (ctl.declared && ctl.subscribed.has(addr)) this.dmp(ctl, dmpPdu(DMP.EVENT, addr, this.props.get(addr)));
  }

  sendTo(ctl, packet) {
    if (ctl && this.powered) this.socket?.send(packet, ctl.rinfo.port, ctl.rinfo.address, noop);
  }

  onDatagram(data, rinfo) {
    if (!this.powered) return;
    const root = rootParse(data);
    if (!root) return;
    for (const { vector, data: body } of sdtMessages(root.sdt)) {
      if (vector === SDT.JOIN) this.onJoin(root.cid, body, rinfo);
      else if (vector === SDT.REL_WRAP || vector === SDT.UNREL_WRAP) this.onWrapper(this.controllers.get(`${rinfo.address}:${rinfo.port}`), vector === SDT.REL_WRAP, body);
      else if (vector === 8) {
        // the member's root-layer LEAVING: our cid, our channel, its member number
        const key = `${rinfo.address}:${rinfo.port}`;
        if (this.controllers.has(key)) {
          this.controllers.delete(key);
          this.emit('left', { channel: body.length >= 25 ? body.readUInt16BE(16) : null, member: body.length >= 25 ? body.readUInt16BE(18) : null });
        }
      }
    }
  }

  onJoin(controllerCid, body, rinfo) {
    // a JOIN for another component at this address is not this unit's to answer
    if (!body.subarray(0, 16).equals(this.cid)) {
      this.ignoredJoins += 1;
      return;
    }
    const chan = body.readUInt16BE(18);
    const relSeq = body.readUInt32BE(26);
    const ctl = { cid: controllerCid, chan, rinfo, lastTotal: body.readUInt32BE(22), totalSeq: 1, relSeq: this.devChan, firstRel: null, declared: false, declaredToPeer: false, peerAssociated: false, subscribed: new Set() };
    this.controllers.set(`${rinfo.address}:${rinfo.port}`, ctl);
    this.joins += 1;
    this.sendTo(ctl, buildJoinAccept(this.cid, controllerCid, chan, relSeq, this.devChan));
    // the unit joins the controller back on its own channel, as member 1
    this.sendTo(ctl, buildJoin(this.cid, controllerCid, this.devChan));
  }

  onWrapper(ctl, reliable, body) {
    const wrapper = parseWrapper(body);
    if (!wrapper || !ctl) return;
    const ahead = (wrapper.total - ctl.lastTotal) >>> 0;
    if (ahead === 0 || ahead >= 0x80000000) return;
    ctl.lastTotal = wrapper.total;
    for (const { payload } of wrapper.blocks) {
      if (payload.length >= 7 && payload[0] === 0x70 && payload[2] === 0x09 && payload.readUInt32BE(3) === PLAIN) {
        ctl.declared = true;
        this.reliable(ctl, clientBlock(1, 1, 0, pduEncode(0x0a, null, u32(PLAIN))));
        if (this.declares && !ctl.declaredToPeer) {
          // the unit declares DMP too, on the controller's channel
          ctl.declaredToPeer = true;
          this.reliable(ctl, clientBlock(1, 1, ctl.chan, pduEncode(0x09, null, u32(PLAIN))));
        }
      } else if (payload.length >= 7 && payload[0] === 0x70 && payload[2] === 0x0a && payload.readUInt32BE(3) === PLAIN) {
        ctl.peerAssociated = true;
      } else if (ctl.declared && payload.length >= 6) {
        // management PDUs (acks, leave, disassociate) name no address and fall out of the parse
        this.onDmp(ctl, payload);
      }
    }
    if (reliable) this.unreliable(ctl, clientBlock(1, 1, ctl.chan, mgmtAck(wrapper.rel)));
  }

  reliable(ctl, ...blocks) {
    ctl.relSeq = (ctl.relSeq + 1) >>> 0;
    ctl.firstRel ??= ctl.relSeq;
    const total = ctl.totalSeq;
    ctl.totalSeq = (ctl.totalSeq + 1) >>> 0;
    this.sendTo(ctl, buildWrapper(this.cid, this.devChan, total, ctl.relSeq, ctl.firstRel, blocks, true));
  }

  unreliable(ctl, ...blocks) {
    const total = ctl.totalSeq;
    ctl.totalSeq = (ctl.totalSeq + 1) >>> 0;
    this.sendTo(ctl, buildWrapper(this.cid, this.devChan, total, ctl.relSeq, ctl.relSeq, blocks, false));
  }

  dmp(ctl, ...pdus) {
    this.reliable(ctl, clientBlock(1, PLAIN, 0, Buffer.concat(pdus)));
  }

  onDmp(ctl, payload) {
    const committed = payload.length >= COMMIT_PDU.length && payload.subarray(-COMMIT_PDU.length).equals(COMMIT_PDU);
    const replies = [];
    for (const { vector, addr, value } of parseDmp(payload)) {
      if (addr === null || addr === undefined) continue;
      const entry = this.props.get(addr);
      if (vector === DMP.GET) {
        replies.push(entry ? dmpPdu(DMP.GET_REPLY, addr, entry) : dmpPdu(DMP.GET_FAIL, addr, Buffer.of(FAIL_NOT_A_PROPERTY)));
      } else if (vector === SUBSCRIBE) {
        if (entry) ctl.subscribed.add(addr);
        replies.push(entry ? dmpPdu(SUB_ACCEPT, addr) : dmpPdu(SUB_REJECT, addr, Buffer.of(FAIL_NOT_A_PROPERTY)));
      } else if (vector === DMP.SET) {
        this.writes.push({ addr, value: Buffer.from(value), committed });
        if (this.actions.has(addr)) {
          this.pulsed.push(addr);
          this.emit('action', addr);
          if (committed) replies.push(NO_ADDRESS_REPLY);
          continue;
        }
        const check = this.checks.get(addr);
        if (!entry || (check && !check(value))) {
          if (committed) replies.push(dmpPdu(DMP.SET_FAIL, addr, Buffer.of(entry ? FAIL_DATA_ERROR : FAIL_NOT_A_PROPERTY)));
          continue;
        }
        this.props.set(addr, Buffer.from(value));
        // a bare SET takes effect and is never answered; a committed one is echoed
        if (committed && this.echoSets) replies.push(dmpPdu(DMP.EVENT, addr, this.props.get(addr)));
        this.emit('set', { addr, value: Buffer.from(value) });
        for (const other of this.controllers.values()) if (other !== ctl && other.declared && other.subscribed.has(addr)) this.dmp(other, dmpPdu(DMP.EVENT, addr, this.props.get(addr)));
      }
    }
    // each reply in its own wrapper, as the unit's are, back to the controller that asked
    for (const pdu of replies) this.dmp(ctl, pdu);
  }
}

/**
 * A transmitter of `model`, seeded with plausible values; `flash`, `stopFlash` and, on newer
 * firmware, `leaveAndReevaluate` are its actions. `newer: false` is older firmware, which refuses
 * the newer addresses as not a property.
 */
export function fakeAdx(model = 'ADX2', { uacn = `${model} G57`, overrides = {}, host, newer = true } = {}) {
  const actions = new Set([ADX_BY_ID.get('flash').addr, ADX_BY_ID.get('stopFlash').addr]);
  const props = adxDefaults(model, overrides);
  if (newer) actions.add(ADX_BY_ID.get('leaveAndReevaluate').addr);
  else for (const id of ADX_NEWER_IDS) props.delete(ADX_BY_ID.get(id).addr);
  return new FakeProxiedDevice({ fctn: model, uacn, host, props, actions });
}

/**
 * The access point: a device of its own, plus SLP for itself and for every portable it
 * proxies. Adverts go to `slpPort` on loopback (a browser bound there hears them, as it would
 * the multicast group) and in answer to any request.
 */
export class FakeAd610 extends FakeProxiedDevice {
  /** `hostId` is the preferred host id the access point holds (255 none), read by the roster */
  constructor({ slpPort = 0, name = 'AD610', advertMs = 400, hostId = 255, ...options } = {}) {
    const text = (s) => Buffer.from([0, s.length + 2, ...Buffer.from(s)]);
    const props = options.props ?? new Map([[0x01000000, text('AD610')], [0x01000012, text(name.slice(0, 8))], [0x01021000, Buffer.of(0)], [0x01021040, Buffer.of(hostId)]]);
    super({ fctn: 'AD610', uacn: name, ...options, props });
    this.slpTarget = slpPort || null;
    this.advertMs = advertMs;
    this.portables = new Map(); // cid hex -> FakeProxiedDevice
    this.slpSocket = null;
    this.timer = null;
  }

  async listen() {
    await super.listen();
    this.slpSocket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.slpSocket.on('error', noop);
    this.slpSocket.on('message', (data, rinfo) => {
      if (this.powered && data.length > 5 && data[0] === 0x02 && data[1] === 0x01) this.slpSocket?.send(this.advert(), rinfo.port, rinfo.address, noop);
    });
    await new Promise((resolve) => this.slpSocket.bind({ port: 0, address: this.host }, resolve));
    if (this.slpTarget) {
      const send = () => this.powered && this.slpSocket?.send(this.advert(), this.slpTarget, this.host, noop);
      send();
      this.timer = setInterval(send, this.advertMs);
      this.timer.unref?.();
    }
    return this;
  }

  /** The records the advert carries: the access point first, then each portable at this address. */
  records() {
    return [
      { cid: this.cid, fctn: this.fctn, uacn: this.uacn, ip: this.host, port: this.controlPort },
      ...[...this.portables.values()].map((p) => ({ cid: p.cid, fctn: p.fctn, uacn: p.uacn, ip: this.host, port: p.controlPort })),
    ];
  }

  advert() {
    return buildGatewayAttrRply(this.records());
  }

  /** Puts a portable on this access point, listening at the access point's address if it is not yet. */
  async addPortable(device) {
    device.host = this.host;
    if (!device.socket) await device.listen();
    this.portables.set(device.id, device);
    this.setRaw(0x01021000, Buffer.of(this.portables.size));
    return device;
  }

  async removePortable(id) {
    const device = this.portables.get(String(id).toLowerCase());
    if (!device) return;
    this.portables.delete(device.id);
    await device.stop();
    this.setRaw(0x01021000, Buffer.of(this.portables.size));
  }

  async stop() {
    clearInterval(this.timer);
    this.timer = null;
    for (const p of this.portables.values()) await p.stop();
    this.portables.clear();
    const slp = this.slpSocket;
    this.slpSocket = null;
    if (slp) await new Promise((resolve) => slp.close(resolve));
    await super.stop();
  }
}

export { SLP_PORT };
