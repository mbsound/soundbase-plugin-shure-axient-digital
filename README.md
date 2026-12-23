# Shure Axient Digital Wireless for SoundBase

A [SoundBase](https://soundbase.app) plugin that puts a Shure **AD4Q**
four-channel or **AD4D** two-channel Axient Digital receiver, or an **ANX4**
multichannel receiver, into SoundBase,
over the network, with no Wireless Workbench in between. In device monitoring:
each channel's name, frequency, gain, mute, tone generator and diversity on a
card, with the settings that are safe to change writable from SoundBase. In the
spectrum analyzer: the receiver's own RF scan, from the channel and antenna you
choose.

> **Status:** monitoring, writes and the RF scan have run on an AD4D; the AD4Q is
> the same unit with four channels. Every setting is read and written at the
> unit's own address with the unit's own value range, read back after every
> write, and the test suite drives the plugin against a simulator that speaks the
> same wire protocol. [First hour with hardware](#first-hour-with-hardware) lists
> what to check first on a unit.

## Requirements

- **macOS** with SoundBase Desktop.
- **The AD4Q on the same network as this computer**, on a show network or
  cabled straight to it. Discovery and control rely on traffic that does not
  cross a router.
- Node 20 or newer, to run from source. SoundBase Desktop ships its own.

## What is exposed

| Setting | Where in SoundBase | Writable |
|---|---|---|
| Channel name | channel card | yes |
| Frequency | channel card | yes (25 kHz steps, held inside the unit's band) |
| Second frequency (frequency diversity) | channel settings | yes (25 kHz steps, held inside the unit's band) |
| Gain | channel card | yes (-18 to +42 dB) |
| Mute | channel card | yes |
| Tone generator level | channel card | yes (Off, or -60 to 0 dB in 6 dB steps) |
| Tone generator frequency | list view | yes (a choice of 400 Hz or 1 kHz; a request for another figure lands on the nearer) |
| Tone generator quick toggle | channel settings | yes: one switch, on = -30 dB, off = off. Hidden by the "Quick toggles" plugin setting |
| Diversity mode | channel card | yes (Off, Selection, Combining) |
| FD-S audio level evaluation | channel settings | yes; shown while the channel is in selection mode |
| RF band (ANX4) | channel settings | yes: one of the Axient Digital bands. The unit takes only a band one of its antenna pairs is set to, and refuses the rest |
| Dante channel name and mute (AD4Q/AD4D) | channel settings | yes (up to 31 characters, none of = . @) |
| Overload hold, and its light | list view | yes; switching the light off clears a caught peak |
| Interference avoidance, and its sensitivity | list view | yes (Off, Manual, Automatic; Conservative, Aggressive) |
| Unregistered transmitter action | list view | yes (Ignore, Warn, Treat as interference) |
| Sync presets: what the next IR sync sends to the transmitter | channel settings | yes: RF power, locks, bodypack pad and offset, handheld offset, plug-on phantom power, pad, offset and high-pass filter, polarity, mute mode, battery type, custom groups |
| Talk-switch routing, for each switch position | channel settings | yes (one switch per output: XLR, TRS, AES3 and Dante on an AD4Q/AD4D; Dante and Dante alt on an ANX4) |
| Unlink a registered transmitter | channel settings | yes (pick a slot; it returns to None) |
| Linked transmitters, the eight ShowLink slots | channel settings | read-only: the transmitter in each slot (model and name) and whether it is online; an ANX4 shows them in its Axient Digital modes |
| ShowLink preference, per channel (newer firmware) | channel settings | yes: the access point the channel's linked transmitters prefer (Open, or an ID from 0 to 254) and the mode (Priority: matching access points first; Strict: only them). A change is confirmed first, since the transmitters leave ShowLink briefly to apply it. The unit is asked once, when it is opened, whether it holds them; one that does not shows no such rows and is not asked again. The preferred access point ID is chosen by name, from the AD610s the plugin has heard, each read for its host ID and remembered between sessions |
| Link browse, per channel (newer firmware) | channel settings | yes: Browse for link candidates and Stop the browse, with the browse's state in a read-only row beside them; the unit answers with its own list of candidates. Offered only when the unit's firmware answers for it |
| Measurement mode, per channel (newer AD4Q/AD4D firmware) | channel settings | yes: a flag the unit names; offered only when the unit's firmware answers for it |
| Identify | device and channel | yes: the unit's or the channel's display flashes |
| Unit name | device settings | yes (8 characters on an AD4Q/AD4D, 31 on an ANX4) |
| Encryption | device settings | yes (Off/On), one setting for the whole unit; the transmitters need an IR sync afterwards |
| Antenna bias | device settings | yes |
| Antenna pairs A/B and C/D (ANX4): band, tuning range start | device settings | yes: each pair takes a band, and where its 72 MHz tuning range starts inside it; the range the unit settles on is shown beside them |
| Headphones: what they hear (audio output or before the mute), limiter threshold, channel (ANX4) | device settings | yes |
| TV format | device settings | yes (US TV, EU, Japan, Australia) |
| Display sleep; inverted display (AD4Q/AD4D) or display theme (ANX4) | device settings | yes |
| Dante device name | device settings | yes (letters, digits and hyphens, up to 31) |
| Require ShowLink for changes | device settings | yes, per device: while on, a frequency or channel-name change (a coordination push, or one typed here) is refused on a channel with no transmitter online over ShowLink, and a notice names the channels being held |
| Fan mode, power-switch lock, front-panel lock, display brightness | device settings | yes |
| HD mode (AD4Q/AD4D), transmission mode (ANX4) | device settings | yes; the unit restarts itself (about 30 s off the air) and unpairs its transmitters, which need an IR sync again. The plugin reconnects on its own |
| Quadversity | device settings | no: the receiver refuses it over the network, so it is shown only |
| RF level, audio level | channel meter | read-only |
| Transmitter being received: model, name, battery with runtime, power, audio state, lock, talk switch | channel card, list view | read-only. A transmitter on primary cells reports no charge, only its five bars: the card draws them as a gauge, low at the last bar |
| Last transmitter synced to the channel: slot, serial, model, name | list view | read-only |
| Interference (a lamp over the RF bars), encryption mismatch, unregistered transmitter | channel card, list view | read-only |
| Transmitters linked over ShowLink: name and whether each is online | list view | read-only |
| Quadversity: four RF meters and antenna dots | channel card | read-only; shown while the channel receives on four antennas |
| Frequency diversity combining: one merged card for the pair | channel card | the host draws channels 1+2 or 3+4 as one card; the even channel's frequency is the pair's second frequency |
| Band (AD4Q/AD4D) | device settings | yes on a unit whose range is known (AD4Q-A, -B or -C); it applies live and the channels retune |
| Temperature, firmware, Quadversity | device settings | read-only |
| Over-temperature, fans needing service, antenna power faults, RF overload | device notices | read-only |

**The settings dialog.** Each channel's tab opens with its name, frequency,
gain and mute, then sections for RF, audio, transmitters, the sync presets and
the talk-switch routing; the last two start folded. The Device tab opens with
the unit's name, an Identify button, its band (AD4Q/AD4D) and encryption, then
sections for the antenna pairs (ANX4), the receiver, the headphones, the front
panel, Dante and the plugin's own setting. The second frequency appears only
while the channel is in frequency diversity, and the FD-S audio level
evaluation only in selection mode. A SoundBase older than PropertyControl 1.1
shows the same rows in one list.

**Settings not offered.** The unit's IP, DNS and Dante network addressing,
its FTP, Telnet and CLI services, the frequency server and the custom groups
are left to the front panel and to Shure's own software: a wrong value there
can take the unit off the network or is a long list this dialog has no row
for.

**Transmitters and the roster.** The receiver reports the transmitter it is
receiving (model, name, battery and runtime, power, audio state, lock, talk
switch) as soon as one is on the channel, and clears them when it leaves. Its
registered-transmitter slots only fill for a moment during a sync, so they are
shown as "last synced" rather than as a standing list. Unlinking clears one slot
on the unit. The sync presets are what a transmitter takes on at its next IR
sync, not its live state; "No change" leaves a setting as the transmitter has it.

Out-of-range values are snapped to what the unit accepts, and what the unit
reports back is what SoundBase shows. Changes made on the unit's front panel or
in Workbench appear in SoundBase as they happen.

### Alerts

Conditions a person should hear about are raised as notices on the device, each
kind switchable off in the plugin's settings ("Alerts"):

| Alert | Raised when | Default |
|---|---|---|
| Transmitter battery low | the transmitter a channel is receiving is at or below the bars set ("Transmitter battery alert at", 1 of 5 unless changed); empty is critical | on |
| Linked transmitter offline | a transmitter linked to a channel over ShowLink is not reachable | on |
| Receiver faults | the unit's own fault flags: system, self-test, DC module, RF calibration, FPGA and Dante processor | on |
| External DC power lost | a DC module is fitted but not supplying power | on |
| Audio clipping | a channel's audio is clipping, or the transmitter on it clips its own input | on |
| Dante name conflict | another Dante device has this unit's Dante name | on |
| Frequency not on the compatible list | a channel's frequency is not on the frequency server's list (silent with no server) | on |

Always on, since they are the unit's own alarms: interference, an unregistered
transmitter, an encryption mismatch, over-temperature, fans needing service,
antenna power faults and RF overload.

### Quadversity and frequency diversity

A channel receiving on four antennas (the AD4Q's Quadversity, or an ANX4 channel
whose antenna selection is Quadversity) shows four RF meters and four antenna
dots; on two antennas the card keeps two. The channel quality the unit's own
display shows (0 to 5) is a fourth column beside the audio on two antennas and,
where the four RF meters leave the footer to the audio bar, a cell ("Q 5") on
four. A lamp over the RF bars lights while the unit reports interference.
Every card has a ShowLink cell ("SL 4"): the link quality, 1 to 5, the unit
reports for the transmitter linked over ShowLink, blank while none is. ShowLink
serves Axient Digital transmitters, so an ANX4 in a ULX-D mode has no such
cell. A channel in frequency diversity
**Combining** pairs with the next (1 with 2, 3 with 4): SoundBase draws the pair
as one card, and the even channel's frequency is the pair's second frequency,
read and written through the leader. In **Selection** the two channels stay
separate, each on its own frequency.

While every channel of a unit receives on two antennas, the unit reports itself
as an AD4Q so that SoundBase's own Axient card (with its quality dots) is drawn
where SoundBase picks the card from the reported model, as Remote View does;
once a channel receives on four, the plugin's own four-meter card takes over.
The desktop grid picks the card from the product the unit was added as, so it
always draws the plugin's card.

### The transmitter, ShowLink and the unit's alarms

Beside its control session the plugin also opens Shure's documented control port (TCP 2202, the
"command strings" protocol) and keeps it open. From there it shows whether a registered ADX
transmitter is online over **ShowLink** and how good that link is, the channel quality, and the
unit's own alarms (interference, an unregistered transmitter, an encryption mismatch) as device
notices. The transmitter being received, interference and an encryption mismatch are also read
from the control session itself, so they are shown whether or not that port answers; without the
port, ShowLink, the quality meter and the unregistered-transmitter alarm are the details missing.

### The RF scan

The same unit is also a spectrum-analyzer source in the plot's Live Scan
picker. Starting a sweep takes **one scan** from the chosen channel
and antenna and then holds the result; start again for a fresh one. With
**A + B** it scans each antenna in turn and shows the stronger of the two at
every point, with each antenna's own curve overlaid. A scan covers the unit's
whole range by default (about two minutes per antenna at 25 kHz steps) or the
span you set, snapped to the unit's raster. The range, raster and index origin
are read from the unit, so a 470, 606 or 750 MHz model each scans its own band.
Audio is not interrupted by a scan.

## Using it

Units on the computer's network appear in SoundBase's device setup by
themselves, named as the unit announces itself. To add one by hand, give its IP
address, or list addresses under **Additional AD4Q addresses** in the plugin's
settings. Tick **Simulate an AD4Q** to get a pretend four-channel unit with no
hardware at all.

Set **Network adapter** to the adapter the Shure units are on (its name, such
as `en0`, or its IPv4 address). Discovery then multicasts on that adapter
alone instead of on every adapter the computer has, which keeps the plugin's
traffic off office, Wi-Fi and VPN networks that have no units on them. Left
blank, every adapter is used.

Opening a unit takes a few seconds: the AD4Q wants a paced handshake before it
will talk. If something else already controls it, such as Wireless Workbench on
another computer, check there first.

## Try it

```sh
npm install
npm run doctor      # is the plugin well-formed?
npm test            # the codec, the driver and the adapter, with nothing attached
npm run smoke       # boots main.js as a child process, as SoundBase does
```

### First hour with hardware

The command-line tool talks to a real unit through the plugin's own driver,
with SoundBase out of the picture. Every write is read back and reported
`CONFIRMED` or `NOT APPLIED`.

```sh
npm run ad4q -- discover                    # who answers on this network?
npm run ad4q -- status  <ip>                # every modelled setting, all four channels
npm run ad4q -- watch   <ip>                # print what the unit pushes as you touch it
npm run ad4q -- tone    <ip> 1 -24 1000     # tone generator, channel 1: -24 dB at 1 kHz
npm run ad4q -- tone    <ip> 1 off
npm run ad4q -- mute    <ip> 2 on
```

Things worth confirming before trusting the card:

1. **The RF level meter.** The channel's live level is shown as an RF level in
   dBm; `watch` shows it moving against a transmitter.
2. **Pacing.** Requests are paced and batched conservatively. If the unit drops
   some, or the session ends under load, loosen `sendGapMs` and `maxInFlight` in
   `driver/acn/session.js`.
3. **Transmitter battery and unlink.** Sync a transmitter and compare the
   battery percentage with the transmitter's own display, then try unlinking a
   slot on a spare channel.
4. **Ranges.** Tone frequency, the tone level steps and the channel name length
   are limited to what has been seen; the unit rejects anything else and the
   plugin leaves the setting alone.

## Developing

```
adapter.js                  discovery, descriptors, state, setProperty
driver/
  acn/pdu.js                the packet codec
  acn/slp.js                finding units; advertising this controller
  acn/session.js            one held-open session: join, acks, pacing
  ad4q/properties.js        the property map and value encodings
  ad4q/device.js            typed reads and writes, with read-back
  fake/fake-ad4q.js         a simulated unit speaking the real wire on loopback
scripts/ad4q.mjs            the command-line tool for a real unit
```

Environment variables, all optional: `SB_AD4Q_SIMULATE=1` adds the simulated
unit; `SB_AD4Q_NO_DISCOVERY=1` turns off network discovery (the tests use it).

The guide set the plugin template ships is in [docs/](docs/README.md), and
[CLAUDE.md](CLAUDE.md) is the short version of the plugin model.

### If a scan stalls

A scan that starts and then receives nothing is reported within about 20 s as
"the scan stalled: …" with what the plugin saw: the unit's scan status, how many
points arrived, and whether samples arrived under a curve index other than the
one asked for (those are used automatically, and logged). The plugin log
(SoundBase's plugin manager, or `pluginLogs/shure-ad4q.log`) carries the same
milestones for every scan: claimed, status changes, first samples, complete.

If a scan stalls, send that log together with the unit's firmware, band and
Quadversity setting; `AD4Q_DEBUG=1` in the plugin's environment logs every
packet, which is enough to find the difference.

## The ANX4

The ANX4 is a one-rack-space frame that receives up to 16 channels of Axient
Digital or 24 of ULX-D, with as many channels active as it has licences for
(bought in one- and four-channel steps, so any count from 1 to 24). On the wire
it is an AD4Q with more channels: the same session, the same channel objects,
the same device settings. The differences this plugin handles:

- **It advertises its receiver module, not the frame.** The SLP function tag is
  `MCR_AD` (the Axient Digital module); the model string on the unit reads
  `ANX4`. Discovery accepts the tag and, because the channel count is a licence
  only the unit knows, opens a short session to count the channels before
  listing it. SoundBase fixes a device's channel count from its product, so the
  ANX4 is offered as `anx4-1` … `anx4-24` and discovery lists the one that
  matches.
- **The band is per channel**, where an AD4Q has one for the unit. Each
  channel's band is a cell on its card (`x.shure-ad4q.band`) and a choice in
  its settings; the unit cell shows the channels' bands. Each antenna pair
  (A/B, C/D) is a frequency engine with its own band and a 72 MHz tuning range
  inside it, both settable on the Device tab; a channel can only take a band
  one of its pairs is set to, and the unit refuses any other. In a ULX-D mode
  the band object holds the antenna pair instead, so the band is not changed
  there.
- **Four named antennas** (A–D) are shown with the unit's settings, each with a
  power-fault notice. There is no Quadversity flag and no antenna-bias flag at
  the AD4Q's addresses.
- **Antenna selection per channel.** Each channel listens on antennas A/B, C/D,
  switches between the pairs automatically, or uses all four (Quad); it
  is shown and set on the card (`x.shure-ad4q.antenna`), beside the antennas
  the channel is receiving on (`x.shure-ad4q.activeAntennas`). A mode the unit
  cannot offer on a channel is refused by it and the card keeps what it holds.
- **The transmission mode is writable.** Switching between the ULX-D and Axient
  Digital modes, standard or high density, restarts the frame, which the plugin
  rides out as it does an HD-mode change on an AD4Q. The talk switch routes the
  frame's Dante and alternate Dante outputs.
- **The licence is read, not guessed.** The unit reports its licensed channel
  count, and discovery offers the product of that size; counting the channels
  that answer is the fallback. A count more than ten minutes old is re-read in
  the background the next time the unit is listed, so licences added or moved
  are picked up without holding the listing up. A device already added keeps
  the count it was added with (SoundBase fixes it from the product); when the
  unit's licence no longer matches, the device shows a notice saying to remove
  and re-add it.
- **Four transmission modes.** ULX-D Standard, ULX-D High Density, Axient
  Digital Standard and Axient Digital High Density, read from the unit and
  shown on the unit's card, read-only: a change restarts the frame. The unit advertises `MCR_ULXD` in the
  ULX-D modes and `MCR_AD` in the Axient Digital ones, and discovery accepts
  both. Every mode keeps the licensed channel count; the 24-channel ULX-D
  ceiling needs 24 licences. In the ULX-D modes the unit reports no band name for
  a channel, and the card's Band cell is empty.
- **Sync presets.** What the next IR sync sends to a transmitter — RF power level,
  bodypack pad and offset, handheld offset, the plug-on's phantom power, pad,
  offset and high-pass filter, polarity, mute mode, locks, battery type and
  custom groups — are shown and set per channel (`x.shure-ad4q.sync`, a
  "Sync presets" group on the card). Each row offers the values read from a
  unit plus their obvious neighbours and "No change"; the unit's read-back is
  the check. The AD4Q's own IR-preset RF power control is not offered on the
  ANX4, which keeps that setting here instead.
- **No RF scan yet.** The ANX4 has no per-channel scan trigger (the antennas are
  shared), and its scan has not been captured from Workbench; the ANX4 products
  do not declare the spectrum analyzer.
- Command strings (TCP 2202) are off until enabled on the unit, under Device
  Configuration > Network Services; the option arrived with a later firmware
  (1.0.16.0 lacked it, 1.2.18.0 has it). Without it, transmitter details come
  from the ACN bank alone.

**Firmware.** An ANX4 on firmware below 1.2 (before command strings existed)
can restart repeatedly under a controller's session. The plugin reads the
firmware first and sends no string-keyed request (the licence, the antenna
selection, the transmission mode) to such a unit: the channel count is taken
one name at a time, and those three features are absent on it, so the card does
not show them. A unit that drops its session twice in ten minutes without
having been asked to restart (or that stops answering, or does not come back
after a restart) is left alone for fifteen minutes, with the reason in the
plugin log, rather than reconnected into another restart. **Update ANX4 units
to firmware 1.2.18.0 or later before monitoring them**; that is the firmware the
plugin was built against, and the older firmware has not been tried with these
limits in place.

## The ADX transmitters

The plugin also serves the ADX1, ADX1M, ADX2, ADX2FD and ADX3 transmitters,
each as a product of its own, reached through the AD610 access point they are
on. An access point announces itself and every transmitter it carries in one
reply, each transmitter with its own component id and a port of its own at the
access point's address; discovery lists each as `<model and band> (via <access
point>)`, named by its component id, so a transmitter that roams to another
access point keeps its card. One can also be added by hand, with the access
point's address and the transmitter's component id.

One card shows the transmitter: battery (charge and minutes, or the five
bars), frequency, gain, audio mute, the ShowLink level ("SL 4"), the RF power
worded as the unit does ("Normal Power") and which locks are on, with RF mute,
the talk switch, encryption and the linked receiver as lamps, and the band,
group and channel, transmission mode and tone in the detail. The settings
dialog is one tab, since a transmitter is one channel, and carries every
setting of the model in sections that start folded:

| Section | Settings |
|---|---|
| RF | frequency (25 kHz raster, inside the band and one of the ranges the transmitter reports it can tune; a frequency outside them is refused, not moved), RF mute, RF power (Normal, High, Low), transmission mode (Standard or High density), encryption; on the ADX2FD the second frequency and its switch |
| Audio | gain (−12 to +21 dB), tone generator frequency and level, mute button mode; the ADX1's pad and polarity, the ADX1M's polarity, the ADX3's pad or boost, high-pass filter and phantom power |
| ShowLink | ShowLink power, and the network ID in two steps: enter the new ID, then apply it, since the transmitter may leave this access point for another network. On newer firmware also the preferred access point (Open, or an ID from 0 to 254) and its mode (Priority, Strict); a transmitter without them shows neither; on newer firmware the preferred access point ID, the access mode, and Leave and Re-evaluate, which makes the transmitter leave its access point and choose again. The preferred access point ID is chosen by name: Open, then every host ID an AD610 on the network was seen with, named after the access point; access points heard before but off now are offered too, marked remembered, and a value no access point was seen with stays choosable. Several access points may carry the same ID, and then share one entry: give every access point covering an area the one ID, and a transmitter preferring it stays on them as it moves |
| Power | battery type; the ADX3 also shows whether it runs on its battery or the USB cable, and its charging state |
| Unit | Device ID, Identify (the flash), locks (none, all, power or menu); the ADX1M's button help |

Every write is read back, and the card shows what the transmitter holds,
whether or not that is what was asked. The transmitter's own alerts are a low
battery and a low talk-switch battery.

Nothing in the transmitter support has been run against a real ADX or AD610.
The addresses and values come from the devices' own descriptions; the first
things to confirm on a transmitter are a setting written and read back, a
frequency change the linked receiver follows, and a clean leave.

## Known limits

- **SoundBase cannot yet push coordinated frequencies to a plugin device** (SoundBase Desktop as of
  October 2026). Frequencies link to the plugin's channels, but the push option never appears: the
  plot's push logic only offers devices whose record has `sessionStarted`, a flag SoundBase sets from a
  `communicationStarted` event it raises for its first-party device sessions only; plugin devices arrive
  through `DeviceManagerService.applyExternalState`, which never raises it, and the contract gives a
  plugin no way to set the flag. Reported to SoundBase. Until it is fixed, a frequency change from the
  coordination view has to go through SoundBase's own Shure AD4 integration, which talks to the unit
  directly and so is not held by this plugin's "Require ShowLink for changes" lock.

- Run against a unit on macOS only. Windows x64 is declared: the test suite
  and the boot smoke check pass there, but no unit has been driven from it yet.
- The ShowLink lock holds changes made through this plugin. SoundBase's own
  Shure AD4 integration talks to a unit directly and is not held by it.
- One controller per unit is the safe assumption: running this beside Wireless
  Workbench on the same AD4Q has not been tried.
- Unlinking has been seen on one roster slot; the other seven are assumed to
  behave the same.

## What you are trusting

Installing a plugin means trusting its author. SoundBase runs it as a separate
process, which isolates faults but is not a security sandbox: this code runs with
your user's privileges, like a VST or a Companion module. It talks only to the
AD4Q units on your network and to SoundBase. Its source is all in this
repository, and the author is listed in the manifest.

Maintained by Matt Bell, <matt@mbsound.org>.

This plugin is not affiliated with, authorized or endorsed by Shure
Incorporated. "Shure", "AD4Q", "Axient" and "Wireless Workbench" are trademarks
of their owner, used here only to say what the plugin works with.

## License

MIT. See [LICENSE](LICENSE).

The SoundBase SDK this plugin runs on (`@soundbase/plugin-contract` and
`@soundbase/plugin-shell`) is a separate work under its own licence, the Business
Source License 1.1, which permits building and distributing plugins for SoundBase.
It is installed as a dependency and is not part of this repository.
