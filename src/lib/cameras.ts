/**
 * Camera registry and photo capture client (этап 7).
 */
import { apiGet, apiPost } from './api';
import {
  CamerasStorage,
  SettingsStorage,
  TicketPhotosStorage,
  TicketStorage,
  type Camera,
  type CameraRole,
  type CaptureKind,
  type PhotoPhase,
  type TicketPhoto,
} from './storage';
import {
  flushDatabaseSync,
  pauseDatabaseSync,
  resumeDatabaseSync,
} from './storage-sync';
import { logger } from './logger';

const API_BASE = import.meta.env.VITE_API_URL ?? '';
const MAX_CAMERAS_PER_SITE = 4;

/** Pause live weighing-monitor snapshots while ticket capture runs. */
export const CAPTURE_PAUSE_EVENT = 'weighing-capture-pause';
export const CAPTURE_RESUME_EVENT = 'weighing-capture-resume';

function dispatchCapturePause(paused: boolean): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new Event(paused ? CAPTURE_PAUSE_EVENT : CAPTURE_RESUME_EVENT));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const schedule = typeof globalThis.setTimeout === 'function' ? globalThis.setTimeout : setTimeout;
    schedule(resolve, ms);
  });
}

export const CAMERA_ROLE_LABELS: Record<CameraRole, string> = {
  entry: 'Въезд',
  exit: 'Выезд',
  overview: 'Обзор',
};

const PHOTO_PHASE_ORDER: Record<PhotoPhase, number> = { gross: 0, tare: 1 };
const PHOTO_PHASE_LABELS: Record<PhotoPhase, string> = {
  gross: 'Брутто',
  tare: 'Тара',
};

export interface TicketPhotoDisplayItem {
  key: string;
  role: CameraRole;
  path: string;
  label: string;
}

/**
 * Build all ticket photo cards (every camera x every weighing phase).
 * Do not collapse by camera_role: a site can have 4 cameras with duplicate
 * roles, and each pass must keep its own photos.
 */
export function collectTicketPhotoItems(
  photos: TicketPhoto[],
  cameras: Array<Pick<Camera, 'id' | 'name'>> = [],
): TicketPhotoDisplayItem[] {
  const cameraNames = new Map(cameras.map((camera) => [camera.id, camera.name]));
  return photos
    .map((photo, index) => ({ photo, index }))
    .filter(({ photo }) => photo.status === 'ok' && Boolean(photo.relative_path))
    .sort((a, b) => {
      const phaseDiff =
        (PHOTO_PHASE_ORDER[a.photo.phase] ?? 99) -
        (PHOTO_PHASE_ORDER[b.photo.phase] ?? 99);
      return phaseDiff !== 0 ? phaseDiff : a.index - b.index;
    })
    .map(({ photo }) => {
      const role = photo.camera_role;
      const roleLabel = CAMERA_ROLE_LABELS[role] ?? role;
      const cameraName = photo.camera_id ? cameraNames.get(photo.camera_id) : undefined;
      const phaseLabel = PHOTO_PHASE_LABELS[photo.phase] ?? photo.phase;
      return {
        key: photo.id,
        role,
        path: photo.relative_path as string,
        label: `${phaseLabel} · ${cameraName || roleLabel}`,
      };
    });
}

export interface CameraCapabilities {
  success: boolean;
  capture_available: boolean;
  backends: string[];
  video_enabled: boolean;
  photo_root: string;
  opencv_available?: boolean;
}

let capsCache: CameraCapabilities | null = null;
let capsFetchedAt = 0;
const CAPS_TTL_MS = 30_000;

export async function fetchCapabilities(force = false): Promise<CameraCapabilities> {
  const now = Date.now();
  if (!force && capsCache && now - capsFetchedAt < CAPS_TTL_MS) {
    return capsCache;
  }
  try {
    const data = await apiGet<CameraCapabilities>('/api/cameras/capabilities');
    capsCache = data;
    capsFetchedAt = now;
    return data;
  } catch (err) {
    logger.warn('cameras', 'capabilities unavailable', err);
    const fallback: CameraCapabilities = {
      success: false,
      capture_available: false,
      backends: [],
      video_enabled: false,
      photo_root: 'Photo',
    };
    return fallback;
  }
}

export function photoUrl(relativePath: string | null | undefined): string | null {
  if (!relativePath) return null;
  const params = new URLSearchParams({ path: relativePath });
  return `${API_BASE}/api/cameras/photo?${params.toString()}`;
}

export function listCamerasForSite(siteId: string): Camera[] {
  return CamerasStorage.forSite(siteId);
}

export function enforceMaxCameras(siteId: string): boolean {
  return CamerasStorage.forSite(siteId).length < MAX_CAMERAS_PER_SITE;
}

export function upsertCamera(camera: Camera): Camera {
  const existing = CamerasStorage.forSite(camera.site_id);
  const isNew = !existing.some((c) => c.id === camera.id);
  if (isNew && existing.length >= MAX_CAMERAS_PER_SITE) {
    throw new Error(`Не более ${MAX_CAMERAS_PER_SITE} камер на площадку`);
  }
  return CamerasStorage.upsert(camera);
}

export function removeCamera(id: string): void {
  CamerasStorage.remove(id);
}

export function createCameraDraft(siteId: string, role: CameraRole = 'overview'): Camera {
  const existing = CamerasStorage.forSite(siteId);
  return {
    id: crypto.randomUUID(),
    site_id: siteId,
    role,
    name: CAMERA_ROLE_LABELS[role],
    capture_url: '',
    capture_kind: 'auto' as CaptureKind,
    enabled: true,
    sort_order: existing.length,
    roi: role === 'overview' ? { x: 0, y: 0, w: 1, h: 1 } : null,
    reference_normal_path: null,
    reference_spare_path: null,
    created_at: new Date().toISOString(),
  };
}

export interface CaptureResult {
  success: boolean;
  photos: TicketPhoto[];
  stubs: {
    photo_entry_path: string | null;
    photo_exit_path: string | null;
    photo_overview_path: string | null;
  };
}

export async function captureForTicket(
  ticketId: string,
  phase: PhotoPhase,
  siteId?: string | null,
  cameras?: Camera[],
): Promise<CaptureResult | null> {
  try {
    const result = await apiPost<CaptureResult>('/api/cameras/capture', {
      ticket_id: ticketId,
      phase,
      site_id: siteId ?? undefined,
      cameras:
        cameras?.map((camera) => ({
          id: camera.id,
          site_id: camera.site_id,
          role: camera.role,
          name: camera.name,
          capture_url: camera.capture_url,
          capture_kind: camera.capture_kind,
          enabled: camera.enabled,
          sort_order: camera.sort_order,
          roi: camera.roi,
          reference_normal_path: camera.reference_normal_path,
          reference_spare_path: camera.reference_spare_path,
          created_at: camera.created_at,
        })) ?? undefined,
    });
    if (result.photos?.length) {
      TicketPhotosStorage.merge(result.photos);
    }
    if (result.stubs) {
      TicketStorage.update(ticketId, {
        photo_entry_path: result.stubs.photo_entry_path,
        photo_exit_path: result.stubs.photo_exit_path,
        photo_overview_path: result.stubs.photo_overview_path,
      });
    }
    return result;
  } catch (err) {
    logger.warn('cameras', `capture failed ticket=${ticketId} phase=${phase}`, err);
    return null;
  }
}

async function syncCaptureTicket(): Promise<void> {
  if (typeof localStorage === 'undefined') return;
  const tickets = localStorage.getItem('app_weighing_tickets');
  if (tickets === null) return;
  const data = { app_weighing_tickets: tickets };
  await apiPost<{ success: boolean }>('/api/database', { data });
}

async function syncCaptureConfig(): Promise<void> {
  if (typeof localStorage === 'undefined') return;
  const raw = localStorage.getItem('app_settings');
  if (!raw) return;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return;
  }
  const config = Object.fromEntries(
    Object.entries(parsed).map(([key, value]) => [key, String(value)]),
  );
  await apiPost<{ success: boolean }>('/api/config', { config });
}

function buildCaptureStatusMessage(
  kind: 'all_failed' | 'partial',
  detail?: string | null,
): string {
  const base =
    kind === 'all_failed' ? 'Фото для талона не сохранены' : 'Часть фото для талона не сохранена';
  const normalized = detail?.trim();
  return normalized ? `${base}: ${normalized}` : base;
}

/**
 * Capture after successful ticket save; never throws.
 * Flushes the ticket to SQLite before POST /api/cameras/capture (FK ticket_photos).
 * Callers may fire-and-forget (`void …then`) — awaits happen inside.
 */
export async function triggerCaptureAfterSave(
  ticketId: string,
  phases: PhotoPhase[],
  siteId?: string | null,
): Promise<{ ok: boolean; message?: string }> {
  if (!SettingsStorage.getAppSettings().video_enabled) {
    return { ok: true };
  }
  const enabledCameras = siteId
    ? CamerasStorage.forSite(siteId).filter((c) => c.enabled)
    : CamerasStorage.getAll().filter((c) => c.enabled);
  if (enabledCameras.length === 0) {
    return { ok: true };
  }

  let anyOk = false;
  let anyFail = false;
  let firstFailure: string | null = null;

  // Stop live monitor so snapshot polling does not contend with ticket capture.
  dispatchCapturePause(true);
  pauseDatabaseSync();
  try {
    // Let in-flight monitor snapshots finish or abort before grabbing.
    await delay(400);

    try {
      await flushDatabaseSync();
      await syncCaptureConfig();
      await syncCaptureTicket();
    } catch (err) {
      logger.warn('cameras', `flush before capture failed ticket=${ticketId}`, err);
      return {
        ok: false,
        message: buildCaptureStatusMessage(
          'all_failed',
          err instanceof Error ? err.message : null,
        ),
      };
    }

    for (const phase of phases) {
      const result = await captureForTicket(ticketId, phase, siteId, enabledCameras);
      if (result == null) {
        anyFail = true;
        firstFailure ??= 'backend не вернул результат захвата';
        continue;
      }
      const okCount = result.photos.filter((p) => p.status === 'ok').length;
      const failedPhotos = result.photos.filter((p) => p.status === 'failed');
      const failCount = failedPhotos.length;
      if (okCount > 0) anyOk = true;
      if (failCount > 0) {
        anyFail = true;
        firstFailure ??=
          failedPhotos.find((p) => typeof p.error_message === 'string' && p.error_message.trim())?.error_message?.trim() ??
          null;
      }
      if (result.photos.length === 0) {
        anyFail = true;
        firstFailure ??= 'не получен ни один снимок';
      }
    }
  } finally {
    resumeDatabaseSync();
    dispatchCapturePause(false);
  }

  try {
    await flushDatabaseSync();
  } catch (err) {
    logger.warn('cameras', `flush after capture failed ticket=${ticketId}`, err);
  }

  if (anyFail && !anyOk) {
    return { ok: false, message: buildCaptureStatusMessage('all_failed', firstFailure) };
  }
  if (anyFail) {
    return { ok: true, message: buildCaptureStatusMessage('partial', firstFailure) };
  }
  return { ok: true };
}

export async function saveReference(
  cameraId: string,
  mode: 'normal' | 'spare',
): Promise<Camera | null> {
  try {
    const result = await apiPost<{ success: boolean; camera: Camera }>(
      '/api/cameras/reference',
      { camera_id: cameraId, mode },
    );
    if (result.camera) {
      CamerasStorage.upsert(result.camera);
      return result.camera;
    }
    return null;
  } catch (err) {
    logger.warn('cameras', 'saveReference failed', err);
    throw err;
  }
}

export type SnapshotOptions =
  | string
  | {
      cameraId?: string;
      captureUrl?: string;
      captureKind?: CaptureKind | string;
    };

export interface SnapshotPreviewResult {
  path: string | null;
  dataUrl: string | null;
}

function buildSnapshotBody(cameraIdOrOpts: SnapshotOptions): Record<string, string> {
  const opts =
    typeof cameraIdOrOpts === 'string'
      ? { cameraId: cameraIdOrOpts }
      : cameraIdOrOpts;
  const body: Record<string, string> = {};
  if (opts.cameraId) body.camera_id = opts.cameraId;
  if (opts.captureUrl?.trim()) body.capture_url = opts.captureUrl.trim();
  if (opts.captureKind) body.capture_kind = String(opts.captureKind);
  if (!body.camera_id && !body.capture_url) {
    throw new Error('Укажите URL камеры или сохранённую камеру');
  }
  return body;
}

export async function takeSnapshotPreview(
  cameraIdOrOpts: SnapshotOptions,
): Promise<SnapshotPreviewResult> {
  const body = buildSnapshotBody(cameraIdOrOpts);
  try {
    const result = await apiPost<{
      success: boolean;
      relative_path?: string;
      image_data_url?: string | null;
    }>('/api/cameras/snapshot', body);
    return {
      path: result.relative_path ?? null,
      dataUrl: result.image_data_url ?? null,
    };
  } catch (err) {
    logger.warn('cameras', 'snapshot failed', err);
    throw err;
  }
}

export async function takeSnapshot(cameraIdOrOpts: SnapshotOptions): Promise<string | null> {
  const result = await takeSnapshotPreview(cameraIdOrOpts);
  return result.path;
}

export interface DiscoveredCamera {
  ip: string;
  source: 'onvif' | 'subnet';
  name: string;
  capture_url: string;
  capture_kind: CaptureKind | string;
  onvif_url?: string;
  needs_auth?: boolean;
}

function cameraUrlHost(url: string): string {
  try {
    return new URL(url.trim()).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/** True when a discovered camera's URL or host is already present in the configured cameras. */
export function isDiscoveredCameraConfigured(
  item: Pick<DiscoveredCamera, 'ip' | 'capture_url'>,
  cameras: Array<Pick<Camera, 'capture_url'>>,
): boolean {
  const itemUrl = (item.capture_url || '').trim().toLowerCase();
  const itemHost = (item.ip || '').trim().toLowerCase();
  return cameras.some((cam) => {
    const camUrl = (cam.capture_url || '').trim().toLowerCase();
    if (!camUrl) return false;
    if (itemUrl && camUrl === itemUrl) return true;
    const camHost = cameraUrlHost(cam.capture_url || '');
    return Boolean(itemHost && camHost && camHost === itemHost);
  });
}

export interface DiscoverCamerasOptions {
  subnet?: string;
  timeout?: number;
  username?: string;
  password?: string;
}

/** Find IP cameras in the local network (ONVIF WS-Discovery + HTTP snapshot scan). */
export async function discoverCameras(
  options: DiscoverCamerasOptions = {},
): Promise<DiscoveredCamera[]> {
  const body: Record<string, unknown> = {};
  if (options.subnet?.trim()) body.subnet = options.subnet.trim();
  if (options.timeout != null) body.timeout = options.timeout;
  if (options.username?.trim()) body.username = options.username.trim();
  if (options.password) body.password = options.password;
  try {
    const result = await apiPost<{ success: boolean; found?: DiscoveredCamera[] }>(
      '/api/cameras/discover',
      body,
    );
    return result.found ?? [];
  } catch (err) {
    logger.warn('cameras', 'discover failed', err);
    throw err;
  }
}

/**
 * Whether settings UI for cameras should be shown.
 * Always true: HTTP snapshot is always available, and hiding the block when
 * capabilities fail made it impossible to add the first camera.
 */
export function shouldShowCameraSettings(
  _caps: CameraCapabilities | null,
  _hasSavedCameras: boolean,
): boolean {
  // Signature kept for existing callers; the settings block is always shown.
  void _caps;
  void _hasSavedCameras;
  return true;
}
