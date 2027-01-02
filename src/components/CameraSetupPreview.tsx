/**
 * Live/test snapshot panel for camera setup in Settings.
 */
import { useCallback, useMemo, useState } from 'react';
import { Eye, ListChecks, Loader2, RefreshCw } from 'lucide-react';
import {
  buildSnapshotUrlVariants,
  formatSnapshotBytes,
  isLowResolutionSnapshot,
  photoUrl,
  probeSnapshotUrls,
  takeSnapshotPreview,
  type CameraCapabilities,
  type SnapshotProbeResult,
} from '@/lib/cameras';
import type { Camera, CameraRoi } from '@/lib/storage';
import { CameraImageLightbox } from '@/components/CameraImageLightbox';

interface Props {
  camera: Camera;
  caps?: CameraCapabilities | null;
  /** Persist draft before snapshot-by-id; parent may upsert. */
  onBeforeCapture?: () => void;
  /** Apply a suggested snapshot URL to the camera form draft. */
  onApplyUrl?: (url: string) => void;
  className?: string;
}

function looksLikeRtsp(url: string, kind: string): boolean {
  const u = url.trim().toLowerCase();
  if (u.startsWith('rtsp://')) return true;
  if (u.startsWith('http://') || u.startsWith('https://')) return false;
  return kind === 'rtsp';
}

function RoiOverlay({ roi }: { roi: CameraRoi }) {
  const left = `${Math.max(0, Math.min(1, roi.x)) * 100}%`;
  const top = `${Math.max(0, Math.min(1, roi.y)) * 100}%`;
  const width = `${Math.max(0.01, Math.min(1 - roi.x, roi.w)) * 100}%`;
  const height = `${Math.max(0.01, Math.min(1 - roi.y, roi.h)) * 100}%`;
  return (
    <div
      className="pointer-events-none absolute border-2 border-amber-400 bg-amber-400/10 shadow-[0_0_0_9999px_rgba(15,23,42,0.35)]"
      style={{ left, top, width, height }}
      title="Область ROI"
    />
  );
}

export function CameraSetupPreview({
  camera,
  caps,
  onBeforeCapture,
  onApplyUrl,
  className = '',
}: Props) {
  const [previewPath, setPreviewPath] = useState<string | null>(null);
  const [previewDataUrl, setPreviewDataUrl] = useState<string | null>(null);
  const [snapshotInfo, setSnapshotInfo] = useState<{
    width: number | null;
    height: number | null;
    bytes: number | null;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [displayError, setDisplayError] = useState<string | null>(null);
  const [capturedAt, setCapturedAt] = useState<string | null>(null);
  const [probing, setProbing] = useState(false);
  const [probeResults, setProbeResults] = useState<SnapshotProbeResult[] | null>(null);
  const [lightbox, setLightbox] = useState<{ src: string; alt: string } | null>(null);

  const needsOpenCv = useMemo(
    () => looksLikeRtsp(camera.capture_url, camera.capture_kind),
    [camera.capture_url, camera.capture_kind],
  );
  const opencvMissing = needsOpenCv && caps != null && caps.opencv_available === false;

  const runSnapshot = useCallback(
    async (urlOverride?: string, kindOverride?: string) => {
      const targetUrl = (urlOverride ?? camera.capture_url).trim();
      const targetKind = kindOverride ?? camera.capture_kind;
      if (!targetUrl) {
        setError('Укажите URL захвата');
        return;
      }
      const usesRtsp = looksLikeRtsp(targetUrl, targetKind);
      const missingOpenCv = usesRtsp && caps != null && caps.opencv_available === false;
      if (missingOpenCv) {
        setError(
          'RTSP требует OpenCV. Установите: pip install opencv-python-headless — или укажите HTTP snapshot URL и тип «HTTP snapshot».',
        );
        return;
      }
      setBusy(true);
      setError(null);
      setDisplayError(null);
      try {
        if (!urlOverride) onBeforeCapture?.();
        // Always use the form URL so unsaved edits are tested (server prefers camera_id from DB).
        const snapshot = await takeSnapshotPreview({
          captureUrl: targetUrl,
          captureKind: targetKind,
        });
        if (!snapshot.path && !snapshot.dataUrl) {
          setError('Снимок не получен');
          return;
        }
        setPreviewPath(snapshot.path);
        setPreviewDataUrl(snapshot.dataUrl);
        setSnapshotInfo({
          width: snapshot.width,
          height: snapshot.height,
          bytes: snapshot.bytes,
        });
        setCapturedAt(new Date().toLocaleTimeString('ru-RU'));
      } catch (err: unknown) {
        setPreviewPath(null);
        setPreviewDataUrl(null);
        setSnapshotInfo(null);
        setDisplayError(null);
        const message = err instanceof Error ? err.message : 'Не удалось получить снимок';
        if (/opencv|rtsp недоступен/i.test(message)) {
          setError(
            `${message} Установите opencv-python-headless или используйте HTTP snapshot URL.`,
          );
        } else {
          setError(message);
        }
      } finally {
        setBusy(false);
      }
    },
    [camera.capture_url, camera.capture_kind, caps, onBeforeCapture],
  );

  const urlVariants = useMemo(
    () => buildSnapshotUrlVariants(camera.capture_url),
    [camera.capture_url],
  );
  const currentVariant = urlVariants.includes(camera.capture_url.trim())
    ? camera.capture_url.trim()
    : '';
  const lowResolution =
    snapshotInfo != null &&
    isLowResolutionSnapshot(snapshotInfo.width, snapshotInfo.height);

  const runProbeAll = useCallback(async () => {
    if (!urlVariants.length) return;
    setProbing(true);
    setError(null);
    setDisplayError(null);
    try {
      const results = await probeSnapshotUrls(urlVariants);
      setProbeResults(results);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Не удалось проверить варианты URL';
      setError(message);
    } finally {
      setProbing(false);
    }
  }, [urlVariants]);

  const src = previewDataUrl ?? photoUrl(previewPath);
  const refNormal = photoUrl(camera.reference_normal_path);
  const refSpare = photoUrl(camera.reference_spare_path);
  const showRoi = camera.role === 'overview' && camera.roi && src;

  return (
    <div className={`space-y-2 rounded-lg border border-slate-200 bg-slate-50 p-3 ${className}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-xs font-semibold text-slate-700">Проверка изображения</div>
        <button
          type="button"
          disabled={busy || !camera.capture_url.trim() || opencvMissing}
          onClick={() => void runSnapshot()}
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
        >
          {busy ? (
            <Loader2 size={14} className="animate-spin" />
          ) : previewPath ? (
            <RefreshCw size={14} />
          ) : (
            <Eye size={14} />
          )}
          {busy ? 'Съёмка…' : previewPath ? 'Обновить снимок' : 'Показать снимок'}
        </button>
      </div>

      {opencvMissing && (
        <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          URL выглядит как RTSP, но текущий backend сообщает, что OpenCV недоступен. Снимок
          недоступен. Варианты:{' '}
          <code className="rounded bg-amber-100 px-1">pip install opencv-python-headless</code> и
          перезапуск сервера, запуск свежей portable-сборки, либо HTTP snapshot URL (тип
          «HTTP snapshot»), например{' '}
          <code className="rounded bg-amber-100 px-1">
            http://IP/ISAPI/Streaming/channels/101/picture
          </code>
          .
        </div>
      )}

      <div className="relative aspect-video overflow-hidden rounded-md border border-slate-200 bg-slate-900/90">
        {src ? (
          <>
            <img
              src={src}
              alt={`Превью: ${camera.name || 'камера'}`}
              className="h-full w-full cursor-zoom-in object-contain"
              title="Нажмите, чтобы увеличить"
              onClick={() => setLightbox({ src, alt: `Превью: ${camera.name || 'камера'}` })}
              onError={() => {
                setDisplayError(
                  'Снимок получен, но браузер не смог его показать. Проверьте URL камеры — возможно, она вернула не JPEG (нужен другой путь snapshot).',
                );
              }}
            />
            {showRoi && camera.roi ? <RoiOverlay roi={camera.roi} /> : null}
          </>
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-1 px-4 text-center text-xs text-slate-400">
            <Eye size={22} className="opacity-60" />
            <span>
              Нажмите «Показать снимок», чтобы проверить URL, ракурс
              {camera.role === 'overview' ? ' и ROI' : ''}.
            </span>
          </div>
        )}
        {busy && (
          <div className="absolute inset-0 flex items-center justify-center bg-slate-950/40 text-white">
            <Loader2 size={28} className="animate-spin" />
          </div>
        )}
      </div>

      {capturedAt && !error && !displayError && (
        <p className="text-[11px] text-slate-500">
          Снимок обновлён: {capturedAt}
          {snapshotInfo?.width && snapshotInfo?.height
            ? ` · ${snapshotInfo.width}×${snapshotInfo.height}`
            : ''}
          {snapshotInfo?.bytes ? ` · ${formatSnapshotBytes(snapshotInfo.bytes)}` : ''}
        </p>
      )}
      {lowResolution && !error && !displayError && (
        <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          Низкое разрешение снимка: {snapshotInfo?.width}×{snapshotInfo?.height}
          {snapshotInfo?.bytes ? ` (${formatSnapshotBytes(snapshotInfo.bytes)})` : ''}.
          Возможно, камера отдаёт субпоток или превью — проверьте URL/поток камеры или выберите
          другой вариант URL ниже.
        </div>
      )}
      {(error || displayError) && (
        <p className="text-xs text-rose-600">{error ?? displayError}</p>
      )}

      {urlVariants.length > 0 && (
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="text-[11px] font-medium text-slate-600">
              Варианты URL снимка (путь зависит от модели камеры)
            </label>
            <button
              type="button"
              disabled={busy || probing}
              onClick={() => void runProbeAll()}
              className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
            >
              {probing ? <Loader2 size={12} className="animate-spin" /> : <ListChecks size={12} />}
              {probing ? 'Проверка…' : 'Проверить все варианты'}
            </button>
          </div>
          <select
            value={currentVariant}
            disabled={busy}
            onChange={(e) => {
              const variant = e.target.value;
              if (!variant) return;
              onApplyUrl?.(variant);
              void runSnapshot(variant, 'http_snapshot');
            }}
            className="w-full rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-xs text-slate-700 focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20 outline-none disabled:opacity-50"
          >
            <option value="">Выберите вариант URL…</option>
            {urlVariants.map((url) => {
              const pathLabel = url.replace(/^https?:\/\/[^/]+/, '') || url;
              return (
                <option key={url} value={url} title={url}>
                  {pathLabel}
                </option>
              );
            })}
          </select>
          {probeResults && (
            <div className="space-y-1">
              <div className="text-[10px] text-slate-500">
                Проверено: {probeResults.length}, рабочих JPEG:{' '}
                {probeResults.filter((item) => item.ok && !item.placeholder).length}
              </div>
              <div className="max-h-48 space-y-1 overflow-auto rounded-md border border-slate-200 bg-white p-1.5">
                {probeResults.map((item) => {
                  const pathLabel = item.url.replace(/^https?:\/\/[^/]+/, '') || item.url;
                  const finalLabel = item.final_url
                    ? item.final_url.replace(/^([a-z]+:\/\/)[^@/]*@/i, '$1')
                    : null;
                  const details = item.ok
                    ? `${
                        item.width && item.height ? `${item.width}×${item.height} · ` : ''
                      }${formatSnapshotBytes(item.bytes) || `${item.bytes} Б`}`
                    : item.error || 'Ошибка';
                  return (
                    <div
                      key={item.url}
                      role={item.ok && !item.placeholder ? 'button' : undefined}
                      tabIndex={item.ok && !item.placeholder ? 0 : undefined}
                      onClick={
                        item.ok && !item.placeholder
                          ? () => {
                              onApplyUrl?.(item.url);
                              void runSnapshot(item.url, 'http_snapshot');
                            }
                          : undefined
                      }
                      title={item.ok ? item.url : `${item.url}\n${details}`}
                      className={`flex w-full items-start gap-2 rounded px-2 py-1 text-left text-[11px] ${
                        item.ok && !item.placeholder
                          ? 'cursor-pointer bg-emerald-50 text-emerald-800 hover:bg-emerald-100'
                          : 'text-slate-500'
                      }`}
                    >
                      <span className="shrink-0 font-mono">{item.ok ? '✓' : '✗'}</span>
                      <span className="min-w-0 flex-1 break-all">
                        <span className="font-medium">{pathLabel}</span>
                        <span className="block text-[10px] text-slate-500">{details}</span>
                        {finalLabel ? (
                          <span className="block text-[10px] text-amber-700">
                            редирект → {finalLabel}
                          </span>
                        ) : null}
                      </span>
                      {item.ok && item.placeholder ? (
                        <span className="shrink-0 text-[10px] text-rose-600">
                          заглушка (не кадр)
                        </span>
                      ) : item.ok &&
                        item.width &&
                        item.height &&
                        isLowResolutionSnapshot(item.width, item.height) ? (
                        <span className="shrink-0 text-[10px] text-amber-600">
                          низкое разрешение
                        </span>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}

      {(refNormal || refSpare) && (
        <div className="grid grid-cols-2 gap-2">
          <div className="overflow-hidden rounded border border-slate-200 bg-white">
            <div className="border-b border-slate-100 px-2 py-1 text-[10px] font-medium text-slate-500">
              Эталон primary
            </div>
            {refNormal ? (
              <img
                src={refNormal}
                alt="Эталон primary"
                className="aspect-video w-full cursor-zoom-in object-cover"
                title="Нажмите, чтобы увеличить"
                onClick={() => setLightbox({ src: refNormal, alt: 'Эталон primary' })}
              />
            ) : (
              <div className="flex aspect-video items-center justify-center text-[10px] text-slate-400">
                нет
              </div>
            )}
          </div>
          <div className="overflow-hidden rounded border border-slate-200 bg-white">
            <div className="border-b border-slate-100 px-2 py-1 text-[10px] font-medium text-slate-500">
              Эталон spare
            </div>
            {refSpare ? (
              <img
                src={refSpare}
                alt="Эталон spare"
                className="aspect-video w-full cursor-zoom-in object-cover"
                title="Нажмите, чтобы увеличить"
                onClick={() => setLightbox({ src: refSpare, alt: 'Эталон spare' })}
              />
            ) : (
              <div className="flex aspect-video items-center justify-center text-[10px] text-slate-400">
                нет
              </div>
            )}
          </div>
        </div>
      )}
      {lightbox && (
        <CameraImageLightbox
          src={lightbox.src}
          alt={lightbox.alt}
          onClose={() => setLightbox(null)}
        />
      )}
    </div>
  );
}
