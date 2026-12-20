import { DecimalPipe } from '@angular/common';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { ActivatedRoute } from '@angular/router';
import { Component, ElementRef, EventEmitter, HostListener, effect, Output, QueryList, ViewChild, ViewChildren, inject, ChangeDetectionStrategy, signal, isDevMode } from '@angular/core';
import { CommonModule } from '@angular/common';
import {MatButtonModule} from '@angular/material/button';
import {MatButtonToggleModule} from '@angular/material/button-toggle';
import {MatCheckboxModule} from '@angular/material/checkbox';
import {MatIconModule} from '@angular/material/icon';
import {MatSnackBar} from '@angular/material/snack-bar';
import {FormsModule} from '@angular/forms';
import {MatExpansionModule, MatExpansionPanel} from '@angular/material/expansion';
import {MatFormFieldModule} from '@angular/material/form-field';
import {MatInputModule} from '@angular/material/input';
import {MatSelectModule} from '@angular/material/select';
import {MatRadioModule} from '@angular/material/radio';
import {MatSliderModule} from '@angular/material/slider';


import { BAND_LIMITS_KHZ, DecoderLevel, Group, RdsPipeline, RdsReportEvent, RdsReportEventType, RdsSource, SeekDirection } from "../../../../core/drivers/input";
import { AudioInput } from "../../../../core/drivers/audio";
import { Si470x } from "../../../../core/drivers/si470x";
import { RtlSdr } from "../../../../core/drivers/rtlsdr";
import { FileSource } from "../../../../core/drivers/file";
import { NetworkSource } from "../../../../core/drivers/network";
import { XdrSerialSource } from "../../../../core/drivers/xdr";
import { BitStreamSynchronizer } from "../../../../core/signals/bitstream";
import { Demodulator, FREQ_STREAMS, MpxAudioPlayer, SpectrumAnalyzer } from "../../../../core/signals/mpx";
import { GroupEvent, ReceiverEvent, ReceiverEventKind, StationChangeDetector } from "../../../../core/protocol/station_change";
import { Pref, prefs } from '../prefs';
import { catchError } from 'rxjs';
import { BlerGraphComponent } from "../bler-graph/bler-graph.component";
import { ConstellationDiagramComponent } from "../constellation-diagram/constellation-diagram.component";
import { SpectrumDiagramComponent } from "../spectrum-diagram/spectrum-diagram.component";
import { formatMhz, parseFrequencyKhz } from "./frequency";

@Component({
    selector: 'app-input-pane',
    imports: [CommonModule, DecimalPipe, MatButtonModule, MatButtonToggleModule, MatCheckboxModule, MatIconModule, MatExpansionModule, MatFormFieldModule, MatInputModule, MatSelectModule, MatRadioModule, MatSliderModule, FormsModule, BlerGraphComponent, ConstellationDiagramComponent, SpectrumDiagramComponent],
    templateUrl: './input-pane.component.html',
    changeDetection: ChangeDetectionStrategy.Eager,
    styleUrl: './input-pane.component.scss'
})
export class InputPaneComponent implements RdsPipeline  {
  @ViewChildren('blerGraph') public blerGraph!: QueryList<BlerGraphComponent>;
  @ViewChild('constellationDiagram') public constellationDiagram!: ConstellationDiagramComponent;
  @ViewChild('spectrumDiagram') public spectrumDiagram!: SpectrumDiagramComponent;
  @ViewChild('frequencyInput') private frequencyInput?: ElementRef<HTMLInputElement>;
  @Output() groupReceived = new EventEmitter<ReceiverEvent>();
  isDragging = false;

  // Exposed for the template, so it can compare against capabilities.decoderLevel.
  readonly DecoderLevel = DecoderLevel;

  stationChangeDetector = new StationChangeDetector();
  currentSource?: RdsSource;
  audioSource = new AudioInput(this);
  fileSource = new FileSource(this);
  networkSource = new NetworkSource(this);
  rtlSdrSource = new RtlSdr(this);
  // The network source is only offered in development builds.
  sources: RdsSource[] = [
    this.fileSource, new Si470x(this), this.rtlSdrSource, new XdrSerialSource(this), this.audioSource,
    ...(isDevMode() ? [this.networkSource] : []),
  ];
  selectedSource: RdsSource = this.sources[0];
  audioDevices: MediaDeviceInfo[] = [];
  private lastSourceWasFile = false;
  frequency: number = -1;
  // Text being typed in the tuner display, or null when not editing.
  frequencyDraft: string | null = null;
  signalStrength: number = 0;
  // For tuners directly providing RDS data, this indicator (for Stream 0)
  // replaces the demodulator's locked and the synchronizer's synced indicators.
  rdsSync: boolean = false;
  logDirHandle: FileSystemDirectoryHandle | null = null;
  logFileStream: FileSystemWritableFileStream | null = null;
  // PI of the currently tuned station.
  private currentPi: number | null = null;
  // Whether a log file has been started for the current logDirHandle.
  private logFileStarted = false;
  // Chains pending log writes so they execute in order, one at a time, off
  // to the side of the (synchronous) group-processing path. A failed write
  // is caught so it doesn't break the chain for subsequent writes.
  private logWriteChain: Promise<void> = Promise.resolve();
  // Lines waiting to be batched into the next write(), so we don't issue one
  // costly write() per group.
  private logBuffer: string[] = [];
  private static readonly LOG_FLUSH_LINES = 100;
  synchronizer = new Array<BitStreamSynchronizer>(FREQ_STREAMS.length);
  demodulator = new Array<Demodulator>(FREQ_STREAMS.length);
  spectrumAnalyzer = new SpectrumAnalyzer();
  mpxAudioPlayer = new MpxAudioPlayer();
  private constellationRedrawScheduled = false;

  readonly prefs = prefs;
  prefTunedFrequency = new Pref<number>("pref.tuned_frequency", 100000);

  private snackBar = inject(MatSnackBar);

  constructor(private httpClient: HttpClient, private route: ActivatedRoute) {
    for (let i=0; i<FREQ_STREAMS.length; i++) {
      this.synchronizer[i] = new BitStreamSynchronizer(i, this);
      // Streams >= 1 are often absent: only let them synchronize when a signal is detected.
      this.demodulator[i] = new Demodulator(
        FREQ_STREAMS[i], this.synchronizer[i], /* requireBiphaseForSync= */ i > 0);
    }

    // Apply preferences now and whenever they change.
    effect(() => this.fileSource.realtimePlayback = prefs.playbackSpeed.value == "realtime");
    effect(() => this.rtlSdrSource.setGain(prefs.rtlSdrAgc.value ? null : prefs.rtlSdrGain.value));
    // An empty or invalid field means no correction.
    effect(() => this.rtlSdrSource.setFrequencyCorrection(prefs.rtlSdrPpm.value || 0));
    effect(() => this.mpxAudioPlayer.setVolume(prefs.volume.value / 100));
    effect(() => this.mpxAudioPlayer.setDeemphasis(prefs.preemphasis.value));
    effect(() => this.mpxAudioPlayer.setStereo(prefs.stereo.value));
    effect(async () => {
      const band = prefs.band.value;
      await Promise.all(this.sources.map(s => s.setBand?.(band)));
      if (this.currentSource?.capabilities.supportsTune && this.frequency > 0) {
        this.tuneTo(this.clampToBand(this.frequency));
      }
    });
  }

  private async handleHttpError(error: HttpErrorResponse) {
    console.error(error);
    this.snackBar.open(
      `Unable to load RDS sample file from ${error.url}.`
      + 'The URL provided in the play_url parameter may be incorrect.',
      'Dismiss');
  }

  public ngOnInit() {
    // Populate the audio device list if permission was already granted in a
    // previous session; otherwise the settings panel offers a button to ask.
    this.refreshAudioDevices();

    // If a play_url param is provided, try to load a file from the provided URL.
    const httpClient = this.httpClient;
    const sub = this.route.queryParams.subscribe(params => {
      if (!params['play_url']) {
        return;
      }
      const url = params["play_url"];

      httpClient.get(url, {responseType: 'blob'})
        .pipe(catchError(err => this.handleHttpError(err)))
        .subscribe(response => {
          if (response) {
            console.log("Contents", response);
            this.fileSource.setBlob(response);
            this.setSource(this.fileSource);
            this.fileSource.start();
          }
        });
    });
  }

  private setSource(source: RdsSource) {
    this.currentSource = source;
    this.lastSourceWasFile = source === this.fileSource;
    // Clear constellation diagram.
    this.constellationDiagram.updateConstellationDiagram([], []);
    // Clear spectrum diagram.
    this.spectrumAnalyzer.reset();
    this.spectrumDiagram.updateSpectrumDiagram(new Float32Array());
  }

  private resetDemodulationChain() {
    for (let i=0; i<4; i++) {
      this.demodulator[i].reset();
      this.synchronizer[i].reset();
    }
    this.spectrumAnalyzer.reset();
    this.spectrumDiagram.reset();
  }

  private unsetSource() {
    this.currentSource = undefined;
    this.signalStrength = 0;
    this.rdsSync = false;
    this.resetDemodulationChain();
  }

  get sourceActive(): boolean {
    return this.currentSource != undefined;
  }

  get canReplay(): boolean {
    return this.lastSourceWasFile && !this.sourceActive;
  }

  get fileSourceActive(): boolean {
    return this.currentSource === this.fileSource;
  }

  togglePause() {
    if (this.fileSource.isPaused) {
      this.fileSource.resume();
    } else {
      this.fileSource.pause();
    }
  }

  emitGroup(stream: number, group: Group, maxErrors: number) {
    // Apply the error tolerance (narrowing group.blocks[i].ok) before
    // updating the BLER graph, so groups with more than maxErrors are rendered
    // as uncorrectable.
    const events = this.stationChangeDetector.processGroup(stream, group, maxErrors);
    this.blerGraph.get(stream)?.updateBlerGraph(true, group);
    for (let event of events) {
      switch (event.kind) {
        case ReceiverEventKind.NewStationEvent:
          for (let s = 0; s < 4; s++) {
            this.blerGraph.get(s)?.reset();
          }
          this.currentPi = event.pi;
          this.startNewLogFile(event.pi);
          if (prefs.autoPauseOnStationChange.value && this.fileSourceActive) {
            this.fileSource.pause();
          }
          break;

        case ReceiverEventKind.GroupEvent:
          // Covers the case where a log dir is picked after NewStationEvent was
          // received.
          if (!this.logFileStarted && this.currentPi != null) {
            this.startNewLogFile(this.currentPi);
          }
          // Drop groups until the new PI is known, to avoid misattributing them.
          if (this.logFileStarted) {
            this.logGroupEvent(event);
          }
          break;
      }
      this.groupReceived.emit(event);
    }
  }

  async processMpxSamples(samples: Float32Array, length?: number) {
    if (length == undefined) {
      length = samples.length;
    }
    for (let demIndex = 0; demIndex<FREQ_STREAMS.length; demIndex++) {
      const dem = this.demodulator[demIndex];
      for (let i=0; i<length; i++) {
        dem.addSample(samples[i]);

      }
    }
    this.spectrumAnalyzer.addSamples(samples, length);
    if (this.currentSource?.capabilities.realtime) {
      this.mpxAudioPlayer.play(samples, length);
    }
    this.scheduleConstellationRedraw();
  }

  // Coalesces bursts of processMpxSamples() calls (which can arrive much
  // faster than the display can usefully show) into at most one redraw per
  // animation frame.
  private scheduleConstellationRedraw() {
    if (this.constellationRedrawScheduled) {
      return;
    }
    this.constellationRedrawScheduled = true;
    requestAnimationFrame(() => {
      this.constellationRedrawScheduled = false;
      // TODO: allow selection of stream(s).
      this.constellationDiagram.updateConstellationDiagram(this.demodulator[0].syncOutI, this.demodulator[0].syncOutQ);
      this.spectrumDiagram.updateSpectrumDiagram(this.spectrumAnalyzer.spectrum);
    });
  }

  async processBit(bit: boolean) {
    this.synchronizer[0].addBit(bit);    // TODO: need to choose stream?
  }

  async processBits(bytes: Uint8Array) {
    this.synchronizer[0].addBits(bytes);    // TODO: need to choose stream?
  }

  onDrop(e: any) {
    e.preventDefault();
    e.stopPropagation();
    this.isDragging = false;
    this.handleFileDrop(e.dataTransfer.files);
  }

  onDragOver(event: any): void {
    event.preventDefault();
    this.isDragging = true;
  }

  stopDrag(event: any): void {
    this.isDragging = false;
    event.preventDefault();
    event.stopPropagation();
  }

  async handleFileDrop(files: FileList) {
    for (let f of Array.from(files)) {
      this.fileSource.setBlob(f);
      this.setSource(this.fileSource);
      this.fileSource.start();
    }
  }

  onFileSelect(event: any) {
    this.handleFileDrop(event.target.files);
  }

  replayFile() {
    if (!this.canReplay) {
      return;
    }
    this.setSource(this.fileSource);
    this.fileSource.start();
  }

  // Exactly one radio source panel must stay expanded at all times, so undo
  // an attempt to collapse the currently selected one.
  keepSelectedPanelOpen(panel: MatExpansionPanel, source: RdsSource) {
    if (this.selectedSource === source) {
      panel.open();
    }
  }

  // Whether we currently have a real device list to show, as opposed to an
  // unlabeled placeholder returned before input permission was granted.
  get hasAudioDeviceAccess(): boolean {
    return this.audioDevices.length > 0 && this.audioDevices.every((d) => d.label !== "");
  }

  // Devices usable in the audio source's currently selected mode.
  get usableAudioDevices(): MediaDeviceInfo[] {
    return this.audioSource.mode === "bitstream"
      ? this.audioDevices.filter((d) => this.isStereoCapable(d))
      : this.audioDevices;
  }

  // Whether a device is known to support the 2 channels a data/clock
  // bitstream needs. Browsers that don't expose per-device capabilities are
  // assumed to qualify, since we have no way to tell otherwise.
  private isStereoCapable(device: MediaDeviceInfo): boolean {
    if (typeof InputDeviceInfo === "undefined" || !(device instanceof InputDeviceInfo)) {
      return true;
    }
    const channelCount = device.getCapabilities().channelCount;
    return channelCount?.max == undefined || channelCount.max >= 2;
  }

  // Lists available audio input devices. Device labels (and, where the
  // browser supports it, the capabilities used by isStereoCapable()) are
  // only populated once input permission has been granted; call
  // requestAudioAccess() first if needed.
  private async listAudioDevices(): Promise<MediaDeviceInfo[]> {
    if (!("mediaDevices" in navigator)) {
      return [];
    }
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter((d) => d.kind === "audioinput");
  }

  async refreshAudioDevices() {
    this.audioDevices = await this.listAudioDevices();
    this.ensureAudioDeviceSelected();
  }

  // Prompts the browser's input-permission dialog, so the device list above
  // starts returning real device labels and capabilities.
  async requestAudioAccess() {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((track) => track.stop());
    } catch (e) {
      console.error("audio: could not get input permission.", e);
      this.snackBar.open(
        "Could not get access to audio devices.",
        "Dismiss");
    }
    await this.refreshAudioDevices();
  }

  // Re-run device selection when the mode changes, since it may make the
  // currently selected device unusable (e.g. a mono device while in
  // bitstream mode).
  onAudioModeChange() {
    this.ensureAudioDeviceSelected();
  }

  private ensureAudioDeviceSelected() {
    const usable = this.usableAudioDevices;
    if (!usable.some((d) => d.deviceId === this.audioSource.deviceId)) {
      this.audioSource.deviceId = usable[0]?.deviceId;
    }
  }

  async startSelectedRadioSource() {
    console.log(this.selectedSource);

    if (this.selectedSource == undefined || this.selectedSource === this.fileSource) {
      return;
    }
    const success = await this.selectedSource.start();
    if (!success) {
      this.snackBar.open(
        `Cannot start source ${this.selectedSource.name}.`,
        "Dismiss");
      return;
    }
    this.setSource(this.selectedSource);
    await this.selectedSource.tune(this.clampToBand(this.prefTunedFrequency.value));
  }

  async stopSource() {
    if (this.currentSource == undefined) {
      return;
    }
    await this.currentSource.stop();
    this.unsetSource();
    this.stopLoggingCurrentStation();
  }

  async processRdsReportEvent(event: RdsReportEvent) {
    if (event.type == RdsReportEventType.GROUP && event.group != undefined) {
      this.emitGroup(event.stream || 0, event.group, prefs.maxErrors.value);
    }
    if (event.type == RdsReportEventType.UNSYNCED_GROUP_DURATION) {
      if (event.stream == undefined) {
        console.error(`No stream in ${event}`);
        return;
      }
      this.blerGraph.get(event.stream)?.updateBlerGraph(false, undefined);
    }
  }

  reportReceiverStatus(frequencyKhz: number, signalStrength: number, rdsSync: boolean) {
    this.prefTunedFrequency.value = frequencyKhz;
    this.frequency = frequencyKhz;
    this.signalStrength = Math.min(Math.max(signalStrength * 100, 0), 100);
    this.rdsSync = rdsSync;
  }

  reportSourceEnd(): void {
    this.unsetSource();
    this.stopLoggingCurrentStation();
  }

  seekUp() {
    if (this.currentSource != undefined) {
      this.currentSource.seek(SeekDirection.UP);
      this.stopLoggingCurrentStation();
    }
  }

  seekDown() {
    if (this.currentSource != undefined) {
      this.currentSource.seek(SeekDirection.DOWN);
      this.stopLoggingCurrentStation();
    }
  }

  private clampToBand(frequencyKhz: number) {
    const { min, max } = BAND_LIMITS_KHZ[prefs.band.value];
    return Math.min(Math.max(frequencyKhz, min), max);
  }

  private tuneTo(frequencyKhz: number) {
    if (this.currentSource != undefined) {
      this.currentSource.tune(frequencyKhz);
      this.frequency = frequencyKhz;
      this.prefTunedFrequency.value = frequencyKhz;
      this.stopLoggingCurrentStation();
    }
  }

  // Wraps around at band edges.
  private wrapToBand(frequencyKhz: number) {
    const { min, max } = BAND_LIMITS_KHZ[prefs.band.value];
    return frequencyKhz > max ? min : frequencyKhz < min ? max : frequencyKhz;
  }

  tuneBy(frequencyDiff: number) {
    this.tuneTo(this.wrapToBand(this.frequency + frequencyDiff));
  }

  tuneUp() {
    this.tuneBy(50);
  }

  tuneDown() {
    this.tuneBy(-50);
  }

  get frequencyLabel() {
    return this.frequency > 0 ? formatMhz(this.frequency) : "";
  }

  get bandHint() {
    const { min, max } = BAND_LIMITS_KHZ[prefs.band.value];
    return `Type a frequency, e.g. 94.8 (${min / 1000}–${max / 1000} MHz)`;
  }

  // The frequency being typed, or null if it isn't valid and in band.
  get draftFrequencyKhz() {
    const khz = parseFrequencyKhz(this.frequencyDraft ?? "");
    return khz != null && khz == this.clampToBand(khz) ? khz : null;
  }

  onFrequencyMousedown(event: MouseEvent, input: HTMLInputElement) {
    // Focus manually, so that the caret doesn't undo the select-all.
    if (document.activeElement != input) {
      event.preventDefault();
      input.focus();
    }
  }

  startFrequencyEntry(input: HTMLInputElement) {
    this.frequencyDraft = this.frequencyLabel;
    input.select();
  }

  onFrequencyKeydown(event: KeyboardEvent, input: HTMLInputElement) {
    switch (event.key) {
      case "Enter": {
        const khz = this.draftFrequencyKhz;
        if (khz != null) {
          this.tuneTo(khz);
          input.blur();
        }
        break;
      }
      case "Escape": input.blur(); break;
      default:
        // Let through editing keys, shortcuts and frequency characters.
        if (event.key.length > 1 || event.ctrlKey || event.metaKey
            || /[\d.,]/.test(event.key)) {
          return;
        }
    }
    event.preventDefault();
  }

  // Typing a digit anywhere starts entering a frequency, like on a radio,
  // and the up and down arrows tune anywhere.
  @HostListener("document:keydown", ["$event"])
  onDocumentKeydown(event: KeyboardEvent) {
    const input = this.frequencyInput?.nativeElement;
    const target = event.target as HTMLElement;
    if (!input || event.ctrlKey || event.metaKey || event.altKey
        || (target != input && (target.isContentEditable
          || target.closest("input, textarea, select, [role=combobox], "
            + "[role=tab], [role=radiogroup], .cdk-overlay-container")))) {
      return;
    }
    if (event.key == "ArrowUp" || event.key == "ArrowDown") {
      // Without a tunable source, leave the arrows to scroll the page.
      if (this.currentSource?.capabilities.supportsTune) {
        input.blur();  // Abandons any frequency being typed.
        if (event.key == "ArrowUp") {
          this.tuneUp();
        } else {
          this.tuneDown();
        }
        event.preventDefault();
      }
    } else if (target != input && /^\d$/.test(event.key)) {
      // Focusing during keydown makes the key land in the input, replacing
      // the selected text.
      input.focus();
    }
  }

  async selectLogDir() {
    try {
      if ("showDirectoryPicker" in self) {  // Prefer the File System Access API.
        this.logDirHandle = await window.showDirectoryPicker({
          mode: "readwrite"
        });
      } else if ("storage" in navigator) {  // Fall back to Origin Private File System (OPFS ).
        const isPersistent = await navigator.storage.persisted();
        if (!isPersistent) {
          // A dialog window may be shown here.
          await navigator.storage.persist();
        }
        this.logDirHandle = await navigator.storage.getDirectory();
      } else {
        this.logDirHandle = null;
      }
      console.log(this.logDirHandle);
    } catch (error) {
      this.logDirHandle = null;
      console.error(error);
      this.snackBar.open(
        "Unable to start group recording: cannot get a location for storing files.",
        "Dismiss");
    }
    this.logFileStarted = false;
  }

  async stopLogging() {
    // Stop accepting new writes, then wait for whatever's already queued
    // (including a possible file-rotation) to actually land on disk before
    // closing, so recording stops only once every group up to this point
    // has really been written out.
    this.logDirHandle = null;
    this.logFileStarted = false;
    this.flushLogBuffer();
    await this.logWriteChain;
    if (this.logFileStream != null) {
      await this.logFileStream.close();
      this.logFileStream = null;
    }
  }

  // Appends `op` to the log write queue, so pending writes run strictly in
  // order, one at a time, without blocking group processing on disk I/O.
  private enqueueLogOp(op: () => Promise<void>) {
    this.logWriteChain = this.logWriteChain.then(op)
      .catch(err => console.error('Recording write failed', err));
  }

  startNewLogFile(pi: number) {
    if (this.logDirHandle == null) {
      return;
    }
    this.logFileStarted = true;
    const dirHandle = this.logDirHandle;

    const date = new Date();
    const fileName = pi.toString(16).toUpperCase().padStart(4, '0')
      + ' ' + date.getFullYear().toString().padStart(4, '0')
      + '-' + (date.getMonth() + 1).toString().padStart(2, '0')
      + '-' + date.getDate().toString().padStart(2, '0')
      + ' ' + date.getHours().toString().padStart(2, '0')
      + '-' + date.getMinutes().toString().padStart(2, '0')
      + '-' + date.getSeconds().toString().padStart(2, '0')
      + '.hexrds'

    // Flush what's buffered to the previous file before rotating.
    this.flushLogBuffer();

    this.enqueueLogOp(async () => {
      if (this.logFileStream != null) {
        // Write out pending log data to the previous log file.
        await this.logFileStream.close();
      }
      const logFileHandle = await dirHandle.getFileHandle(fileName, { create: true });
      this.logFileStream = await logFileHandle.createWritable();
      await this.logFileStream.write(
        '% RDS recording by RDS Surveyor 2.\n' +
        '% format=corrected_hex_groups_with_error_count\n');
    });
  }

  logGroupEvent(evt: GroupEvent) {
    if (this.logDirHandle == null) {
      return;
    }

    const logLine = (evt.stream > 0 ? `#S${evt.stream} ` : "") + evt.group;
    this.logBuffer.push(logLine + "\n");
    if (this.logBuffer.length >= InputPaneComponent.LOG_FLUSH_LINES) {
      this.flushLogBuffer();
    }
  }

  // Batches buffered lines into a single write(), instead of issuing one
  // write() per group; called both periodically (once the buffer fills up)
  // and whenever the buffer must be fully drained (file rotation, stop).
  private flushLogBuffer() {
    if (this.logBuffer.length == 0) {
      return;
    }
    const chunk = this.logBuffer.join('');
    this.logBuffer = [];
    this.enqueueLogOp(async () => {
      if (this.logFileStream != null) {
        await this.logFileStream.write(chunk);
      }
    });
  }

  // On stop/tune/seek: flush the old file, then stop writing to it until a
  // new NewStationEvent confirms the next station's PI.
  private stopLoggingCurrentStation() {
    this.flushLogBuffer();
    this.logFileStarted = false;
    this.currentPi = null;
  }
}
