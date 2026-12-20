import { Block, DecoderLevel, ErrorCount, Group, RdsPipeline, RdsReportEventType, RdsSource, RdsSourceCapabilities, SeekDirection, SupportedStreams, UNCORRECTABLE_ERRORS } from "./input";

// The XDR-GTK protocol runs at this rate. (The TEF6686_ESP32 firmware the
// DP-666 is based on switches to 19200 baud in its RDS Spy "USB mode", which
// this driver doesn't speak.)
const BAUD_RATE = 115200;
// ESP32 and Arduino boards may restart when the port is opened, so wait this
// long before the first handshake attempt, as XDR-GTK does.
const BOOT_DELAY_MS = 1750;
// The handshake is re-sent at this interval, in case the tuner was still
// booting, until it succeeds or HANDSHAKE_TIMEOUT_MS elapses.
const HANDSHAKE_RETRY_MS = 1000;
const HANDSHAKE_TIMEOUT_MS = 6000;
// RDS is considered synced if a group was received within this delay
// (a group lasts ~88 ms).
const RDS_SYNC_TIMEOUT_MS = 500;
// Signal level (in dBf) mapped to a full signal strength bar.
const MAX_SIGNAL_DBF = 90;

// Reads RDS data from a tuner speaking the XDR-GTK serial protocol (e.g. the
// DP-666 or other TEF668x-based radios in XDR-GTK mode), over Web Serial.
//
// The tuner sends text lines, among which:
//  - "P<PI>[?...]": block A, with one '?' per level of decreasing confidence;
//  - "R<B><C><D><EE>": blocks B, C and D, followed by a byte whose bit pairs
//    1-0, 3-2 and 5-4 are the error levels of blocks B, C and D respectively.
//    A "P" line, if any, precedes the "R" line of the same group;
//  - "S<mode><level dBf>,...": signal status, sent periodically;
//  - "T<kHz>": the tuned frequency;
//  - "C1"/"C2" then "C0": echo of a seek command, then end of the seek.
export class XdrSerialSource implements RdsSource {
  public name = "XDR-GTK tuner (USB serial)";
  public description: string | undefined = undefined;
  public readonly capabilities: RdsSourceCapabilities = {
    reportsFrequency: true,
    supportsTune: true,
    supportsSeek: true,
    // The tuner decodes RDS onboard and hands us already-assembled groups.
    decoderLevel: DecoderLevel.GROUPSTREAM,
    realtime: true,
    // Inferred from the arrival of groups.
    reportsSync: true,
    reportsLock: false,
    supportedStreams: SupportedStreams.STREAM_0,
  };

  private port?: SerialPort;
  private reader?: ReadableStreamDefaultReader<Uint8Array>;
  // Set just before the reader is cancelled from stop(), so the read loop can
  // tell an intentional stop apart from a disconnection.
  private stopping = false;
  private readLoopDone?: Promise<void>;
  // Resolves the pending handshake once "OK" is received.
  private onHandshake?: () => void;

  private frequencyKhz = 0;
  private signalStrength = 0;
  private lastGroupTime = 0;
  // Last PI received, and the one received for the current group (cleared
  // once the group's "R" line has been processed).
  private lastPi = 0;
  private currentPiBlock?: Block;
  // Whether a seek is in progress, and whether a "T" line was received since
  // it started.
  private seeking = false;
  private frequencyReportedDuringSeek = false;

  constructor(private pipeline: RdsPipeline) {}

  // "C2" seeks up, "C1" seeks down. The tuner seeks synchronously, then
  // answers "C0".
  async seek(direction: SeekDirection): Promise<void> {
    await this.write(direction == SeekDirection.UP ? "C2" : "C1");
  }

  async tune(frequencyKhz: number): Promise<void> {
    await this.write(`T${Math.round(frequencyKhz)}`);
  }

  async start(): Promise<boolean> {
    if (this.port != undefined) {
      // Already running.
      return true;
    }

    if (!("serial" in navigator)) {
      console.log("xdr: Web Serial API not supported.");
      return false;
    }

    let port: SerialPort;
    try {
      const ports = await navigator.serial.getPorts();
      if (ports.length == 1) {
        port = ports[0];
        console.log("xdr: re-using previously selected port", port);
      } else {
        port = await navigator.serial.requestPort();
      }
      await port.open({ baudRate: BAUD_RATE });
    } catch (e) {
      console.error("xdr: could not open serial port.", e);
      return false;
    }

    this.port = port;
    this.stopping = false;
    this.frequencyKhz = 0;
    this.signalStrength = 0;
    this.lastGroupTime = 0;
    this.lastPi = 0;
    this.currentPiBlock = undefined;
    this.seeking = false;
    this.readLoopDone = this.readLoop(port);

    if (!await this.handshake()) {
      console.error("xdr: no answer from tuner. Is it in XDR-GTK mode?");
      await this.stop();
      return false;
    }

    const info = port.getInfo();
    this.description = info.usbVendorId != undefined && info.usbProductId != undefined ?
      `USB ${hex4(info.usbVendorId)}:${hex4(info.usbProductId)}` : undefined;
    return true;
  }

  private async handshake(): Promise<boolean> {
    const ok = new Promise<void>((resolve) => this.onHandshake = resolve);
    let done = false;
    ok.then(() => done = true);

    await Promise.race([ok, delay(BOOT_DELAY_MS)]);
    const deadline = Date.now() + HANDSHAKE_TIMEOUT_MS;
    while (!done && this.port != undefined && Date.now() < deadline) {
      await this.write("x");
      await Promise.race([ok, delay(HANDSHAKE_RETRY_MS)]);
    }
    this.onHandshake = undefined;
    return done;
  }

  private async write(command: string) {
    const writable = this.port?.writable;
    if (writable == undefined || writable.locked) {
      return;
    }
    const writer = writable.getWriter();
    try {
      await writer.write(new TextEncoder().encode(command + "\n"));
    } finally {
      writer.releaseLock();
    }
  }

  private async readLoop(port: SerialPort) {
    const decoder = new TextDecoder();
    let pending = "";

    try {
      while (port.readable != null && !this.stopping) {
        this.reader = port.readable.getReader();
        try {
          while (true) {
            const { done, value } = await this.reader.read();
            if (done) {
              break;
            }
            pending += decoder.decode(value, { stream: true });
            const lines = pending.split("\n");
            pending = lines.pop()!;
            for (const line of lines) {
              this.processLine(line.trim());
            }
          }
        } finally {
          this.reader.releaseLock();
          this.reader = undefined;
        }
      }
    } catch (e) {
      if (!this.stopping) {
        console.error("xdr: serial port error.", e);
      }
    }

    if (!this.stopping) {
      // Not a user-requested stop (e.g. the cable was unplugged): close the
      // port and tell the pipeline so the UI resets.
      this.port = undefined;
      try {
        await port.close();
      } catch (e) {
        // The device may already be gone.
      }
      this.pipeline.reportSourceEnd();
    }
  }

  private processLine(line: string) {
    if (line.length == 0) {
      return;
    }
    const payload = line.substring(1);
    switch (line[0]) {
      case "O":
        if (line == "OK") {
          this.onHandshake?.();
        }
        break;

      case "C":
        if (payload == "1" || payload == "2") {
          this.seeking = true;
          this.frequencyReportedDuringSeek = false;
        } else if (payload == "0" && this.seeking) {
          this.seeking = false;
          if (!this.frequencyReportedDuringSeek) {
            // Some firmwares (e.g. TEF6686_ESP32) don't report the frequency
            // found by the seek: the previous one is stale, so report it as
            // unknown rather than show a wrong value.
            this.frequencyKhz = 0;
            this.reportStatus();
          }
        }
        break;

      case "T": {
        const khz = parseInt(payload, 10);
        if (!isNaN(khz)) {
          this.frequencyKhz = khz;
          this.frequencyReportedDuringSeek = true;
          this.reportStatus();
        }
        break;
      }

      case "S": {
        // payload[0] is the stereo/mono indicator, followed by the level.
        const dbf = parseFloat(payload.substring(1).split(",")[0]);
        if (!isNaN(dbf)) {
          this.signalStrength = Math.min(Math.max(dbf / MAX_SIGNAL_DBF, 0), 1);
          this.reportStatus();
        }
        break;
      }

      case "P": {
        const m = payload.match(/^([0-9A-Fa-f]{4})(\?*)$/);
        if (m) {
          this.lastPi = parseInt(m[1], 16);
          this.currentPiBlock = new Block(this.lastPi, piDoubtToErrorCount(m[2].length));
        }
        break;
      }

      case "R":
        this.processRdsLine(payload);
        break;
    }
  }

  private processRdsLine(payload: string) {
    if (!/^[0-9A-Fa-f]{14}$/.test(payload)) {
      console.log("xdr: unrecognized RDS line: R" + payload);
      return;
    }
    const errors = parseInt(payload.substring(12, 14), 16);
    const blocks = [0, 1, 2].map((i) => new Block(
      parseInt(payload.substring(4 * i, 4 * i + 4), 16),
      bleToMaxCorrectedErrors((errors >> (2 * i)) & 3)));
    // If no PI line was sent for this group, block A wasn't received
    // reliably: keep the last known PI but flag it as uncorrectable.
    const blockA = this.currentPiBlock ?? new Block(this.lastPi, UNCORRECTABLE_ERRORS);
    this.currentPiBlock = undefined;

    this.lastGroupTime = Date.now();
    this.pipeline.processRdsReportEvent({
      type: RdsReportEventType.GROUP,
      sourceInfo: "xdr",
      group: new Group([blockA, blocks[0], blocks[1], blocks[2]]),
    });
  }

  private reportStatus() {
    const rdsSync = Date.now() - this.lastGroupTime < RDS_SYNC_TIMEOUT_MS;
    this.pipeline.reportReceiverStatus(this.frequencyKhz, this.signalStrength, rdsSync);
  }

  async stop(): Promise<void> {
    const port = this.port;
    if (port == undefined) {
      return;
    }
    this.port = undefined;
    // Let the tuner leave XDR-GTK mode (restoring its own volume settings).
    try {
      const writer = port.writable?.getWriter();
      await writer?.write(new TextEncoder().encode("X\n"));
      writer?.releaseLock();
    } catch (e) {
      // Not critical.
    }
    this.stopping = true;
    try {
      await this.reader?.cancel();
      await this.readLoopDone;
      await port.close();
    } catch (e) {
      console.error("xdr: error while closing serial port.", e);
    }
    this.description = undefined;
  }
}

// Maps the tuner's 2-bit block error level.
function bleToMaxCorrectedErrors(ble: number): ErrorCount {
  switch (ble) {
    case 0: return 0;
    case 1: return 2;  // 1 or 2 corrected errors.
    case 2: return 5;  // 3 to 5 corrected errors.
    default: return UNCORRECTABLE_ERRORS;
  }
}

// Maps the number of '?' after a PI (0 = correct, 1 = very likely,
// 2 = likely, 3 = unlikely) to an error count.
function piDoubtToErrorCount(doubt: number): ErrorCount {
  switch (doubt) {
    case 0: return 0;
    case 1: return 2;
    case 2: return 5;
    default: return UNCORRECTABLE_ERRORS;
  }
}

function hex4(n: number): string {
  return n.toString(16).padStart(4, "0");
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
