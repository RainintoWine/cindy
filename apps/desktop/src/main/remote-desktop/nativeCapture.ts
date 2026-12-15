import {
  isRemoteDesktopCursor,
  REMOTE_DESKTOP_OFFER_BUDGET,
  type RemoteDesktopCursorFrame,
  type RemoteDesktopVideoSettings,
} from '@cindy/device-link';
import { isStrictBase64Chars } from '@cindy/maker-shared';
import { app, nativeImage, screen } from 'electron';
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { NativeVideoFrame } from '../../shared/remoteDesktop';
import { MacCaptureReply, type CaptureMetadata } from './macCaptureReply';
import { MacGpuCapture, macGpuCaptureEnabled, type MacGpuOptions } from './macGpuCapture';
import { desktopVideoFramerate, desktopVideoProfile } from '../../shared/remoteDesktopQuality';
import { createLogger } from '../logger';
import { openWindowsDesktopConnection, type WindowsDesktopConnection } from './windowsHost';
import { decodeWindowsCursorFrame } from './windowsCursorFrame';

import { resolveLinuxCaptureBinary } from './linuxCapture';
import { WAYLAND_DISPLAY_ID } from './waylandCapture';
import { linuxMonitor } from './linuxDesktop';
import {
  isX11Desktop,
  resolveX11InputGeometry,
  x11InputGeometry,
  x11LayoutSignature,
  type X11DisplayLike,
  type X11RandrOutputBounds,
} from './linuxInput';
import { linuxX11Modes } from './linuxX11Modes';
import { GNOME_DISPLAY, gnomeMonitor, resolveGnomeCaptureBinary } from './gnomeDesktop';

const log = createLogger('remote-desktop:native-capture');
const exec = promisify(execFile);
const name = 'cindy-macos-desktop-capture';
const FRAME_MS = 3000;
const RESTART_BACKOFF_MS = [250, 500, 1000, 2000] as const;
const CAPTURE_SHUTDOWN_MS = 6000;
function stopCaptureProcess(child: ChildProcessWithoutNullStreams): void {
  if (process.platform !== 'darwin') {
    child.stdin.destroy();
    child.kill();
    return;
  }
  if (child.exitCode != null || child.signalCode != null) return;
  const timer = setTimeout(() => child.kill('SIGKILL'), CAPTURE_SHUTDOWN_MS);
  timer.unref();
  const closed = () => {
    clearTimeout(timer);
    child.off('exit', closed);
    child.off('close', closed);
  };
  child.once('exit', closed);
  child.once('close', closed);
  child.stdout.resume();
  child.stdin.end();
}
let building: Promise<string> | null = null;
async function binary(): Promise<string> {
  if (process.platform === 'linux') return resolveLinuxCaptureBinary();
  if (app.isPackaged) return path.join(process.resourcesPath, 'tools', 'remote-desktop', name);
  if (building) return building;
  building = (async () => {
    const source = path.join(app.getAppPath(), 'native', 'remote-desktop', 'macos-capture.m');
    const hash = createHash('sha256')
      .update(await fs.readFile(source))
      .update(process.arch)
      .digest('hex');
    const directory = path.join(app.getPath('userData'), 'remote-desktop', 'native', hash);
    const output = path.join(directory, name);
    try {
      await fs.access(output);
      return output;
    } catch {
    }
    await fs.mkdir(directory, { recursive: true });
    const temporary = `${output}.${process.pid}.tmp`;
    try {
      await exec(
        'xcrun',
        [
          'clang',
          source,
          '-fobjc-arc',
          '-fblocks',
          '-O2',
          '-framework',
          'Foundation',
          '-framework',
          'AppKit',
          '-framework',
          'CoreGraphics',
          '-framework',
          'CoreImage',
          '-framework',
          'IOSurface',
          '-framework',
          'ImageIO',
          '-framework',
          'IOKit',
          '-weak_framework',
          'ScreenCaptureKit',
          '-framework',
          'CoreAudio',
          '-framework',
          'CoreMedia',
          '-framework',
          'CoreVideo',
          '-o',
          temporary,
        ],
        { timeout: 120_000 },
      );
      await fs.rename(temporary, output);
    } finally {
      await fs.rm(temporary, { force: true });
    }
    return output;
  })().finally(() => {
    building = null;
  });
  return building;
}

let captureServiceProbe: Promise<boolean> | undefined;
let captureServiceRetryAt = 0;

export function macCaptureServicesReady(): Promise<boolean> {
  if (process.platform !== 'darwin') return Promise.resolve(true);
  if (captureServiceProbe) return captureServiceProbe;
  if (performance.now() < captureServiceRetryAt) return Promise.resolve(false);
  captureServiceProbe = binary()
    .then((helper) =>
      exec(helper, ['--check-coreaudio'], { timeout: 1200, killSignal: 'SIGKILL' }),
    )
    .then(() => true)
    .catch(() => {
      captureServiceRetryAt = performance.now() + 5000;
      log.warn('macOS capture services unavailable, skipping Chromium screen enumeration');
      return false;
    })
    .finally(() => {
      captureServiceProbe = undefined;
    });
  return captureServiceProbe;
}

export async function photographMacWindow(
  displayId: string,
  windowId: number,
): Promise<Buffer | null> {
  if (process.platform !== 'darwin' || !/^[0-9]{1,10}$/.test(displayId)) return null;
  if (!Number.isSafeInteger(windowId) || windowId <= 0 || windowId > 0xffff_ffff) return null;
  const executable = await binary();
  return new Promise((resolve) => {
    const child = spawn(
      executable,
      [displayId, 'cursor-overlay', '30', '0.9', '2800', '3000000', `window:${windowId}`],
      { stdio: 'pipe' },
    );
    let text = '';
    let done = false;
    const finish = (jpeg: Buffer | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stopCaptureProcess(child);
      resolve(jpeg);
    };
    const timer = setTimeout(() => finish(null), 5000);
    child.stderr.resume();
    child.stdin.on('error', () => undefined);
    child.on('error', () => finish(null));
    child.on('exit', () => finish(null));
    child.stdout.on('data', (chunk: Buffer) => {
      text += chunk.toString('ascii');
      if (text.length > 4_200_000) return finish(null);
      const end = text.indexOf('\n');
      if (end < 0) return;
      try {
        const frame = JSON.parse(text.slice(0, end)) as { jpeg?: unknown };
        const jpeg =
          typeof frame.jpeg === 'string' && isStrictBase64Chars(frame.jpeg) ? frame.jpeg : '';
        finish(jpeg ? Buffer.from(jpeg, 'base64') : null);
      } catch {
        finish(null);
      }
    });
    child.stdin.write('f');
  });
}

function formatX11CaptureDisplay(
  displays: readonly { id: number; scaleFactor: number }[],
  display: string,
  geometry: readonly string[],
): { output: string; scale: number } | null {
  const [, , width, height] = geometry.map(Number);
  if (width > 8192 || height > 8192 || width * height > 16_777_216) return null;
  const scale = displays.find((item) => String(item.id) === display)?.scaleFactor ?? 1;
  return { output: `x11:${geometry.join(',')}`, scale };
}

export function x11CaptureDisplay(
  display: string,
  randrOutputs?: readonly X11RandrOutputBounds[],
): { output: string; scale: number } | null {
  try {
    const displays = screen.getAllDisplays();
    const geometry = x11InputGeometry(
      displays,
      display,
      randrOutputs,
      screen.getPrimaryDisplay?.()?.id,
    );
    return formatX11CaptureDisplay(displays, display, geometry);
  } catch {
    return null;
  }
}

type CachedX11CaptureLayout = {
  signature: string;
  results: Map<string, Promise<{ output: string; scale: number } | null>>;
};
let cachedX11CaptureLayout: CachedX11CaptureLayout | null = null;

function x11CaptureLayoutKey(
  displays: readonly (X11DisplayLike & { rotation?: number })[],
  primaryDisplayId?: number,
): string {
  const extra = displays.map((d) => `${d.rotation ?? 0}:${d.label ?? ''}`).join('\0');
  return `${process.env.DISPLAY ?? ''}|${primaryDisplayId ?? ''}|${x11LayoutSignature(displays)}|${extra}`;
}

export function clearX11CaptureDisplayCache(): void {
  cachedX11CaptureLayout = null;
}

export async function resolveX11CaptureDisplay(
  display: string,
): Promise<{ output: string; scale: number } | null> {
  let displays: ReturnType<typeof screen.getAllDisplays>;
  let primaryDisplayId: number | undefined;
  try {
    displays = screen.getAllDisplays();
    primaryDisplayId = screen.getPrimaryDisplay?.()?.id;
  } catch {
    return null;
  }
  const signature = x11CaptureLayoutKey(displays, primaryDisplayId);
  if (cachedX11CaptureLayout?.signature !== signature) {
    cachedX11CaptureLayout = { signature, results: new Map() };
  }
  const cache = cachedX11CaptureLayout;
  const existing = cache.results.get(display);
  if (existing) return existing;
  let pending: Promise<{ output: string; scale: number } | null> | undefined;
  let transientFailure = false;
  pending = (async () => {
    try {
      const geometry = await resolveX11InputGeometry(displays, display, {
        primaryDisplayId,
        readOutputs: async () => {
          try {
            return await linuxX11Modes.readOutputs();
          } catch (error) {
            transientFailure = true;
            throw error;
          }
        },
      });
      return formatX11CaptureDisplay(displays, display, geometry);
    } catch {
      return null;
    } finally {
      try {
        const afterDisplays = screen.getAllDisplays();
        const afterSignature = x11CaptureLayoutKey(
          afterDisplays,
          screen.getPrimaryDisplay?.()?.id,
        );
        const layoutChanged = afterSignature !== signature;
        if ((transientFailure || layoutChanged) && pending && cache.results.get(display) === pending) {
          cache.results.delete(display);
          if (layoutChanged && cachedX11CaptureLayout === cache) cachedX11CaptureLayout = null;
        }
      } catch {
        if (pending && cache.results.get(display) === pending) cache.results.delete(display);
        if (cachedX11CaptureLayout === cache) cachedX11CaptureLayout = null;
      }
    }
  })();
  cache.results.set(display, pending);
  return pending;
}

type VideoRequest = {
  unchanged: true;
  keyframe?: boolean;
  texture?: Pick<MacGpuOptions, 'target' | 'current'>;
};

export class NativeDesktopCapture {
  constructor(private readonly options: { encodeOnRequest?: boolean } = {}) {}

  private lastJpeg: string | Uint8Array<ArrayBuffer> = '';
  private binarySupported = false;
  private lastCursor: RemoteDesktopCursorFrame['cursor'] = null;
  private pictureVersion = 0;
  private deliveredVersion = 0;
  private retryAt = 0;
  private failures = 0;
  deferRestart(ms: number): void {
    this.retryAt = Math.max(this.retryAt, Date.now() + ms);
  }

  private excludedWindows = '';
  private confirmedExclusion = '';
  setExcludedWindows(ids: number[]): void {
    const unique: number[] = [];
    const seen = new Set<number>();
    for (const id of ids) {
      if (!Number.isSafeInteger(id) || id <= 0 || id > 0xffff_ffff || seen.has(id)) continue;
      seen.add(id);
      unique.push(id);
    }
    const next = unique.join(',');
    if (next === this.excludedWindows) return;
    this.stop();
    this.excludedWindows = next;
  }
  private onlyWindow = '';
  setWindow(id: number | null): void {
    const next =
      id && Number.isSafeInteger(id) && id > 0 && id <= 0xffff_ffff ? `window:${id}` : '';
    if (next === this.onlyWindow) return;
    this.stop();
    this.onlyWindow = next;
  }
  get privacyReady(): boolean {
    return !!this.excludedWindows && this.confirmedExclusion === this.excludedWindows;
  }
  async preparePrivacy(
    display: string,
    settings?: RemoteDesktopVideoSettings,
    overlay = true,
  ): Promise<void> {
    if (process.platform !== 'darwin' && !(process.platform === 'linux' && isX11Desktop())) return;
    this.stop();
    const frame = await this.frame(display, overlay, settings);
    if (!frame || !this.privacyReady) throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
  }
  private windows: WindowsDesktopConnection | null = null;
  private macGpu: MacGpuCapture | null = null;
  private macGpuFailed = false;
  noteInput(): void {
    this.macGpu?.noteActivity();
  }
  private child: ChildProcessWithoutNullStreams | null = null;
  private display = '';
  private config = '';
  private generation = 0;
  private busy = false;
  private cancel: ((error?: Error) => void) | null = null;

  frame(
    display: string,
    overlay?: boolean,
    settings?: RemoteDesktopVideoSettings,
  ): Promise<string | RemoteDesktopCursorFrame | null>;
  frame(
    display: string,
    overlay: boolean,
    settings: RemoteDesktopVideoSettings | undefined,
    request: VideoRequest,
  ): Promise<NativeVideoFrame>;
  async frame(
    display: string,
    overlay = false,
    settings?: RemoteDesktopVideoSettings,
    request?: VideoRequest,
  ): Promise<NativeVideoFrame> {
    const profile = desktopVideoProfile(settings);
    const fps = desktopVideoFramerate(settings);
    if (process.platform === 'win32') {
      if (this.busy) return null;
      const config = overlay ? 'overlay:' + profile.windowsBitrate : '';
      if (this.windows && (this.display !== display || this.config !== config)) this.stop();
      const selected = screen.getAllDisplays().find((item) => String(item.id) === display);
      if (!selected) return null;
      this.busy = true;
      const generation = this.generation;
      try {
        if (!this.windows) {
          const bounds = screen.dipToScreenRect(null, selected.bounds);
          const connection = await openWindowsDesktopConnection({
            mode: 'capture',
            rect: [bounds.x, bounds.y, bounds.width, bounds.height],
            ...(overlay ? { cursorOverlay: true, bitrate: profile.windowsBitrate } : {}),
          });
          if (generation !== this.generation) {
            connection.close();
            return null;
          }
          this.windows = connection;
          this.display = display;
          this.config = config;
        }
        const raw = (await this.windows.request('f')).trim();
        if (generation !== this.generation) return null;
        if (overlay) {
          const decoded = decodeWindowsCursorFrame(raw, selected.scaleFactor, (pixels, size) =>
            nativeImage.createFromBitmap(pixels, size).toPNG(),
          );
          if (typeof decoded === 'string') return decoded;
          if ('unchanged' in decoded) {
            if (!this.lastJpeg || typeof this.lastJpeg !== 'string')
              throw new Error('INVALID_CURSOR_FRAME');
            if (
              request?.unchanged &&
              !request.keyframe &&
              this.deliveredVersion === this.pictureVersion
            )
              return decoded;
            if (request?.unchanged) this.deliveredVersion = this.pictureVersion;
            return { jpeg: this.lastJpeg, cursor: decoded.cursor };
          }
          const follows = this.deliveredVersion === this.pictureVersion;
          this.pictureVersion++;
          this.lastJpeg = decoded.jpeg;
          if (!request?.unchanged) return { jpeg: decoded.jpeg, cursor: decoded.cursor };
          this.deliveredVersion = this.pictureVersion;
          return follows && typeof decoded.change === 'number'
            ? decoded
            : { jpeg: decoded.jpeg, cursor: decoded.cursor };
        }
        return generation === this.generation && raw.length <= 240000 && isStrictBase64Chars(raw)
          ? raw
          : null;
      } catch (error) {
        log.warn('Windows native capture failed', {
          display,
          overlay,
          error: error instanceof Error ? error.message : String(error),
        });
        if (generation === this.generation) this.stop();
        return null;
      } finally {
        if (generation === this.generation) this.busy = false;
      }
    }
    const config = [overlay, fps, settings?.quality ?? 'auto'].join(':');
    if ((this.child || this.macGpu) && this.config !== config) this.stop();
    const linux = process.platform === 'linux';
    const x11 = linux && isX11Desktop() && /^[0-9]{1,20}$/.test(display);
    const gnome = linux && GNOME_DISPLAY.test(display);
    if (
      linux
        ? !x11 &&
          !gnome &&
          display !== WAYLAND_DISPLAY_ID &&
          !/^hyprland:[A-Za-z0-9_.-]{1,80}$/.test(display)
        : process.platform !== 'darwin' || !/^[0-9]{1,10}$/.test(display)
    )
      return null;
    if (this.busy) return null;
    if (this.onlyWindow && (linux || !overlay)) return null;
    if (this.display && this.display !== display) this.stop();
    if (this.macGpu && request && (!request.texture || request.texture.target !== this.macGpu.options.target))
      this.stop();
    const texture = !this.onlyWindow && !this.macGpuFailed && request?.texture && macGpuCaptureEnabled()
      ? request.texture : undefined;
    if (texture && this.child && !this.macGpu) this.stop();
    const restartDelay = this.child ? 0 : this.retryAt - Date.now();
    if (restartDelay > 0 && request && !request.keyframe) return null;
    this.busy = true;
    const generation = this.generation;
    try {
      if (restartDelay > 0) {
        await new Promise((resolve) => setTimeout(resolve, restartDelay));
        if (generation !== this.generation) return null;
      }
      if (texture) {
        try {
          if (!this.macGpu) {
            const cursorHelper = overlay ? await binary() : undefined;
            if (this.generation !== generation || !texture.current()) return null;
            this.display = display;
            this.config = config;
            this.macGpu = new MacGpuCapture({
              ...texture, display, fps, cursorHelper, edge: profile.physicalMaxEdge,
              adaptive: (settings?.quality ?? 'auto') === 'auto',
              excluded: this.excludedWindows ? this.excludedWindows.split(',').map(Number) : [],
            });
          }
          const frame = await this.macGpu.frame(request?.keyframe === true);
          if (generation !== this.generation || !texture.current()) return null;
          if (frame && 'textureId' in frame) this.confirmedExclusion = this.excludedWindows;
          return frame;
        } catch (error) {
          if (generation !== this.generation || !texture.current()) return null;
          this.macGpu?.stop();
          this.macGpu = null;
          this.macGpuFailed = true;
          this.confirmedExclusion = '';
          log.warn('Mac GPU capture falling back to native JPEG', {
            reason: error instanceof Error ? error.message : 'screen unavailable',
          });
        }
      }
      const cold = !this.child;
      if (!this.child) {
        const x11Display = x11 ? await resolveX11CaptureDisplay(display) : null;
        if (x11 && !x11Display) return null;
        const gnomeOutput = gnome ? await gnomeMonitor(display) : null;
        const output =
          linux && !x11 && !gnome && display !== WAYLAND_DISPLAY_ID
            ? await linuxMonitor(display)
            : null;
        const executable = gnome ? await resolveGnomeCaptureBinary() : await binary();
        if (generation !== this.generation) return null;
        const quality = profile.jpegQuality;
        const args = linux
          ? [
              overlay ? 'cursor-overlay' : 'video',
              String(
                x11Display?.scale ??
                  gnomeOutput?.scale ??
                  output?.scale ??
                  screen.getAllDisplays()[0]?.scaleFactor ??
                  1,
              ),
              String(Math.round(quality * 100)),
              ...(x11Display
                ? [x11Display.output]
                : gnomeOutput
                  ? [display]
                  : output
                    ? [output.name]
                    : []),
            ]
          : [
              display,
              overlay
                ? this.options.encodeOnRequest
                  ? 'cursor-overlay-demand'
                  : 'cursor-overlay'
                : this.options.encodeOnRequest
                  ? 'video-demand'
                  : 'video',
              String(fps),
              String(quality),
              String(profile.physicalMaxEdge),
              String(profile.maxFrameBytes),
            ];
        if (!linux && this.onlyWindow) args.push(this.onlyWindow);
        else if (!linux && this.excludedWindows) args.push(this.excludedWindows);
        else if (x11Display && this.excludedWindows) args.push(`exclude:${this.excludedWindows}`);
        const child = spawn(executable, args, { stdio: 'pipe' });
        this.child = child;
        this.display = display;
        this.config = config;
        child.stderr.resume();
        child.stdin.on('error', () => {
          if (this.child === child) this.stop();
        });
        child.on('error', () => {
          if (this.child === child) this.stop();
        });
        child.on('exit', (code) => {
          if (this.child !== child) return;
          log.warn(`Native capture helper exited code=${code}`);
          if (process.platform === 'darwin' && code === 5) {
            this.failures++;
            const pause =
              RESTART_BACKOFF_MS[Math.min(this.failures, RESTART_BACKOFF_MS.length) - 1];
            this.retryAt = Math.max(this.retryAt, Date.now() + pause);
          }
          this.cancel?.(
            new Error(
              code === 3 ? 'DESKTOP_SCREEN_PERMISSION_REQUIRED' : 'DESKTOP_VIDEO_UNAVAILABLE',
            ),
          );
          this.stop();
        });
      }
      const child = this.child;
      const frameBytes = !linux ? profile.maxFrameBytes : 1_000_000;
      const jpegLimit = Math.ceil(frameBytes / 3) * 4;
      const textLimit = jpegLimit + 166_664;
      const binaryReply =
        this.binarySupported && request?.unchanged ? new MacCaptureReply(frameBytes) : undefined;
      return await new Promise<NativeVideoFrame>(
        (resolve, reject) => {
          const chunks: Buffer[] = [];
          let size = 0;
          const finish = (frame: NativeVideoFrame, error?: Error) => {
            if (frame && generation === this.generation) {
              this.confirmedExclusion = this.excludedWindows;
              this.failures = 0;
            }
            clearTimeout(timer);
            child.stdout.off('data', receive);
            this.cancel = null;
            if (error) reject(error);
            else resolve(frame);
          };
          const receive = (chunk: Buffer) => {
            let text = '';
            if (!binaryReply) {
              chunks.push(chunk);
              size += chunk.length;
              if (size > textLimit) {
                this.stop();
                return;
              }
              if (chunk[chunk.length - 1] !== 0x0a) return;
              text = Buffer.concat(chunks, size).toString('ascii');
            }
            if (overlay || !linux) {
              try {
                const value: CaptureMetadata | undefined =
                  binaryReply ? binaryReply.push(chunk) : JSON.parse(text);
                if (!value) {
                  if (binaryReply) return;
                  throw new Error('INVALID_CURSOR_FRAME');
                }
                const cursor = !overlay
                  ? null
                  : value.same === true && value.cursor === undefined
                    ? this.lastCursor
                    : value.cursor;
                if (cursor !== null && !isRemoteDesktopCursor(cursor))
                  throw new Error('INVALID_CURSOR_FRAME');
                if (generation !== this.generation) return finish(null);
                this.lastCursor = cursor;
                if (value.same === true) {
                  if (!this.lastJpeg) throw new Error('INVALID_CURSOR_FRAME');
                  if (
                    request?.unchanged &&
                    !request.keyframe &&
                    this.deliveredVersion === this.pictureVersion
                  )
                    return finish({ unchanged: true, cursor });
                  if (request?.unchanged) {
                    this.deliveredVersion = this.pictureVersion;
                    return finish(
                      typeof this.lastJpeg === 'string'
                        ? { jpeg: this.lastJpeg, cursor }
                        : { jpegBytes: this.lastJpeg, cursor },
                    );
                  }
                  const jpeg =
                    typeof this.lastJpeg === 'string'
                      ? this.lastJpeg
                      : Buffer.from(this.lastJpeg.buffer).toString('base64');
                  return finish(overlay ? { jpeg, cursor } : jpeg);
                }
                const jpeg = value.jpeg;
                if (
                  !(jpeg instanceof Uint8Array) &&
                  (typeof jpeg !== 'string' || jpeg.length > jpegLimit || !isStrictBase64Chars(jpeg))
                )
                  throw new Error('INVALID_CURSOR_FRAME');
                if (
                  value.binary === true &&
                  process.platform === 'darwin' &&
                  this.options.encodeOnRequest
                )
                  this.binarySupported = true;
                const follows = this.deliveredVersion === this.pictureVersion;
                this.pictureVersion++;
                this.lastJpeg = process.platform === 'darwin' ? jpeg : '';
                if (!request?.unchanged && typeof jpeg === 'string')
                  return finish(overlay ? { jpeg, cursor } : jpeg);
                this.deliveredVersion = this.pictureVersion;
                const change = value.change;
                const picture =
                  typeof jpeg === 'string'
                    ? { jpeg, cursor }
                    : {
                        jpegBytes: jpeg,
                        cursor,
                        ...(value.pacedFps === fps ? { pacedFps: fps } : {}),
                      };
                return finish(
                  follows &&
                    typeof change === 'number' &&
                    Number.isFinite(change) &&
                    change >= 0 &&
                    change <= 1
                    ? { ...picture, change }
                    : picture,
                );
              } catch {
                this.stop();
              }
              return;
            }
            const jpeg = text.slice(0, -1);
            if (!isStrictBase64Chars(jpeg)) {
              this.stop();
              return;
            }
            finish(generation === this.generation ? jpeg : null);
          };
          const waitMs = cold ? REMOTE_DESKTOP_OFFER_BUDGET.captureReadyMs : FRAME_MS;
          const timer = setTimeout(() => {
            if (generation === this.generation)
              log.warn(`Native capture produced no frame within ${waitMs}ms cold=${cold}`);
            this.stop();
          }, waitMs);
          this.cancel = (error) => finish(null, error);
          child.stdout.on('data', receive);
          child.stdin.write(binaryReply ? 'b' : 'f');
        },
      );
    } finally {
      if (generation === this.generation) this.busy = false;
    }
  }

  stop(): void {
    clearX11CaptureDisplayCache();
    this.confirmedExclusion = '';
    this.generation++;
    this.macGpu?.stop();
    this.macGpu = null;
    this.macGpuFailed = false;
    this.windows?.close();
    this.windows = null;
    this.cancel?.();
    this.cancel = null;
    const child = this.child;
    this.child = null;
    this.display = '';
    this.busy = false;
    this.lastJpeg = '';
    this.binarySupported = false;
    this.lastCursor = null;
    this.pictureVersion = this.deliveredVersion = 0;
    if (child) {
      stopCaptureProcess(child);
    }
  }
}
