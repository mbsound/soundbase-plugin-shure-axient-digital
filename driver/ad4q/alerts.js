// Alerts: conditions on the receiver and on the transmitters linked to it that a person should
// hear about. Each kind can be switched off in the plugin's settings. They are built from the
// state the adapter already holds (`buildAlerts`); nothing extra is read for them.

/** The kinds of alert, in the order the settings list them. `configId` is the plugin setting that switches one off. */
export const ALERT_KINDS = Object.freeze([
  { id: 'txBattery', configId: 'alertTxBattery', default: true, label: 'Transmitter battery low', help: 'The transmitter a channel is receiving is at or below the bars set below.' },
  { id: 'linkedOffline', configId: 'alertLinkedOffline', default: true, label: 'Linked transmitter offline', help: 'A transmitter linked to a channel over ShowLink is not reachable (off, out of range, or on another ShowLink network).' },
  { id: 'unitFault', configId: 'alertUnitFault', default: true, label: 'Receiver faults', help: "The receiver's own fault flags: system, self-test, DC module, RF calibration, FPGA and Dante processor." },
  { id: 'externalPower', configId: 'alertExternalPower', default: true, label: 'External DC power lost', help: 'A DC module is fitted but is not supplying power.' },
  { id: 'audioOverload', configId: 'alertAudioOverload', default: true, label: 'Audio clipping', help: "A channel's audio is clipping, or the transmitter on it is clipping its own input." },
  { id: 'danteNameConflict', configId: 'alertDanteNameConflict', default: true, label: 'Dante name conflict', help: "Another Dante device on the network has this unit's Dante name." },
  { id: 'frequencyNotCompatible', configId: 'alertFrequencyNotCompatible', default: true, label: 'Frequency not on the compatible list', help: "A channel's frequency is not on the frequency server's compatible list. Silent when there is no frequency server." },
]);

/** The transmitter battery threshold, in bars: an alert at this many bars or fewer (0 to 4, 1 unless changed). */
export const BATTERY_BARS = Object.freeze({ configId: 'alertTxBatteryBars', default: 1, min: 0, max: 4 });

/** `{ txBattery: true, …, txBatteryBars: 1 }` from the plugin's settings; a setting that is absent takes its default. */
export function alertSettings(pluginConfig = {}) {
  const out = {};
  for (const kind of ALERT_KINDS) out[kind.id] = typeof pluginConfig[kind.configId] === 'boolean' ? pluginConfig[kind.configId] : kind.default;
  const bars = Number(pluginConfig[BATTERY_BARS.configId]);
  out.txBatteryBars = Number.isInteger(bars) && bars >= BATTERY_BARS.min && bars <= BATTERY_BARS.max ? bars : BATTERY_BARS.default;
  return out;
}

/** The unit's fault flags, by the key the adapter's device state holds them under. */
export const FAULTS = Object.freeze([
  { key: 'systemFault', id: 'fault-system', severity: 'critical', text: 'reports a system fault' },
  { key: 'faultSelfTest', id: 'fault-self-test', severity: 'critical', text: 'failed its firmware self-test' },
  { key: 'faultFpgaAuth', id: 'fault-fpga-authentication', severity: 'critical', text: 'reports an FPGA authentication fault' },
  { key: 'faultDcModule', id: 'fault-dc-module', severity: 'warning', text: 'reports a DC module fault' },
  { key: 'faultRfCalibration', id: 'fault-rf-calibration', severity: 'warning', text: 'reports an RF calibration fault' },
  { key: 'faultFpga', id: 'fault-fpga', severity: 'warning', text: 'reports a problem with its FPGA processor' },
  { key: 'faultCpld', id: 'fault-cpld', severity: 'warning', text: 'reports a problem with its CPLD' },
  { key: 'faultDante', id: 'fault-dante', severity: 'warning', text: 'reports a problem with its Dante processor' },
  { key: 'faultSmOffline', id: 'fault-system-module', severity: 'warning', text: 'reports its system module offline' },
]);

/**
 * `{ severity, text }` for a transmitter's battery when it is low, else null: the transmitter
 * reports its bars (not unknown) and they are at or below the threshold. An empty battery is
 * marked critical.
 */
export function batteryAlert({ bars, percent } = {}, thresholdBars = BATTERY_BARS.default) {
  if (typeof bars !== 'number' || bars > thresholdBars) return null;
  const parts = [bars === 1 ? '1 bar of 5' : `${bars} of 5 bars`];
  if (typeof percent === 'number') parts.push(`${percent}%`);
  return { severity: bars === 0 ? 'critical' : 'warning', text: parts.join(', ') };
}

/**
 * The alerts to raise, as the host's `{ id, severity, message }` list.
 *
 *   state     the adapter's cache: `{ device, channels }` (channel fields as the property map names them)
 *   links     `{ channel: { slot: { cid, online, name } } }`, the ShowLink slots
 *   settings  `alertSettings(...)`
 *   unit      the name to call the receiver by
 *
 * Ids are stable per condition and place (`linked-offline-<id>`, `audio-clip-ch2`), so the host
 * can tell a condition that persists from one that recurs.
 */
export function buildAlerts({ state, links = {}, settings, unit = 'The receiver' }) {
  const out = [];
  const channels = state?.channels ?? {};
  const dev = state?.device ?? {};
  const chName = (n) => {
    const name = channels[n]?.name;
    return name ? `channel ${n} ("${name}")` : `channel ${n}`;
  };
  if (settings.unitFault) {
    // ids are lower-case kebab-case, as the host requires of a warning id
    for (const f of FAULTS) if (dev[f.key] === true) out.push({ id: f.id, severity: f.severity, message: `${unit} ${f.text}. Check the unit's front panel; if it persists after a restart, the unit needs service.` });
  }
  if (settings.externalPower && dev.extDc === 1) {
    out.push({ id: 'external-power', severity: 'warning', message: `${unit} has a DC module fitted but it is not supplying power. Check the DC supply and its cable.` });
  }
  if (settings.danteNameConflict && dev.danteNameConflict === true) {
    out.push({ id: 'dante-name-conflict', severity: 'warning', message: `${unit}'s Dante name is also used by another device on the network. Rename one of them.` });
  }
  for (const [n, ch] of Object.entries(channels)) {
    if (settings.audioOverload) {
      if (ch.clip === true) out.push({ id: `audio-clip-ch${n}`, severity: 'warning', message: `The audio on ${chName(n)} is clipping. Lower its gain.` });
      if (ch.txClip === true) out.push({ id: `tx-clip-ch${n}`, severity: 'warning', message: `The transmitter on ${chName(n)} is clipping its audio input. Lower the transmitter's gain or pad its input.` });
    }
    if (settings.frequencyNotCompatible && ch.freqCompat === 0) out.push({ id: `frequency-not-compatible-ch${n}`, severity: 'warning', message: `The frequency of ${chName(n)} is not on the frequency server's compatible list.` });
    if (settings.txBattery) {
      const tx = ch.txName ? `Transmitter "${ch.txName}"` : ch.txModel ? `The ${ch.txModel}` : 'The transmitter';
      const alert = batteryAlert({ bars: ch.txBatteryBars ?? undefined, percent: ch.txBattery ?? undefined }, settings.txBatteryBars);
      if (alert) out.push({ id: `tx-battery-ch${n}`, severity: alert.severity, message: `${tx} on ${chName(n)} is low on battery: ${alert.text}. Change or charge its battery.` });
    }
    if (settings.linkedOffline) {
      for (const link of Object.values(links[n] ?? {})) {
        if (!link?.cid || link.online !== false) continue;
        const who = link.name ? `Transmitter "${link.name}"` : 'A transmitter';
        out.push({ id: `linked-offline-${link.cid}`, severity: 'warning', message: `${who} linked to ${chName(n)} is offline over ShowLink. Check that it is switched on, in range and on the same ShowLink network.` });
      }
    }
  }
  return out;
}
