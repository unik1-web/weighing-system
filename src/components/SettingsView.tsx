import { useState, useEffect, type ChangeEvent } from 'react';
import {
  SettingsStorage,
  DictionaryStorage,
  TicketStorage,
  PRINT_LAYOUT_LABELS,
  clearAllDictionaries,
  type AppSettings,
  type PrintLayout,
  type Scale,
  type Camera,
  type CameraRole,
  type CaptureKind,
  CamerasStorage,
} from '@/lib/storage';
import {
  CAMERA_ROLE_LABELS,
  createCameraDraft,
  discoverCameras,
  enforceMaxCameras,
  fetchCapabilities,
  isDiscoveredCameraConfigured,
  photoUrl,
  removeCamera,
  saveReference,
  shouldShowCameraSettings,
  takeSnapshotPreview,
  upsertCamera,
  type CameraCapabilities,
  type DiscoveredCamera,
} from '@/lib/cameras';
import { DRIVER_INPUT_MODE_LABELS, type DriverInputMode } from '@/lib/vehicle-resolve';
import { getErrorMessage } from '@/lib/errors';
import {
  ADAPTER_LIST,
  SCALE_DEVICES,
  OLE_DEFAULT_BAUD_RATE,
  type ScaleDeviceId,
  type ScaleTransportKind,
  type ScaleConnectionProfile,
} from '@/lib/scales';
import {
  MANUAL_WEIGHT_REASON_MODE_LABELS,
  type ManualWeightReasonMode,
} from '@/lib/manual-weight-reason';
import {
  ensureSiteMigrated,
  getDefaultSite,
  getActiveScaleContext,
  listScalesForSite,
  updateSite,
  upsertScale,
  enableSpareScale,
  disableSpareScale,
  connectionFromDevice,
  listSwitchHistory,
  ACTIVE_SCALE_SET_LABELS,
  SWITCH_REASON_LABELS,
  SITE_RUNTIME_UPDATED_EVENT,
  DEFAULT_SPARE_SCALE_NAME,
  isSpareEnabled,
} from '@/lib/site-runtime';
import { SpareSwitchWizard } from '@/components/SpareSwitchWizard';
import { Settings, Building2, Printer, Save, CheckCircle2, Radio, AlertCircle, Database, Scale as ScaleIcon, Download, Upload, FolderOpen, Trash2, Server, ArrowLeftRight, CalendarRange, Camera as CameraIcon, HelpCircle } from 'lucide-react';
import { apiPost } from '@/lib/api';
import { logger } from '@/lib/logger';
import { useAuth } from '@/hooks/useAuth';
import {
  exportStorageBackup,
  fetchStoragePaths,
  importExternalDictionaries,
  importStorageBackup,
  type StoragePaths,
} from '@/lib/storage-sync';
import {
  fetchRotatePreview,
  reloadStorageAfterRotate,
  rotateYear,
  type AutoClosedItem,
  type RotatePreview,
} from '@/lib/year-archive';
import { PathBrowserModal } from '@/components/PathBrowserModal';
import { MultiSelectDropdown } from '@/components/MultiSelectDropdown';
import { CameraSetupPreview } from '@/components/CameraSetupPreview';
import { SerialPortSelect } from '@/components/SerialPortSelect';

const LAYOUT_OPTIONS: PrintLayout[] = ['act', 'receipt'];
const TRANSPORT_OPTIONS: { id: ScaleTransportKind; label: string }[] = [
  { id: 'serial', label: 'Serial COM (сервер / exe)' },
  { id: 'ole', label: 'OLE-сервер Vescom (WeightOLE)' },
  { id: 'web_serial', label: 'Web Serial (браузер)' },
  { id: 'tcp', label: 'TCP (сервер)' },
];

/** Значок-подсказка: пояснение показывает стандартная светлая подсказка браузера. */
function HintIcon({ hint }: { hint: string }) {
  return (
    <HelpCircle
      size={13}
      className="shrink-0 text-slate-400"
      aria-hidden="true"
      title={hint}
    />
  );
}

/** Подпись настройки с пояснением, всплывающим при наведении. */
function FieldLabel({ text, hint }: { text: string; hint: string }) {
  return (
    <label className="block text-xs font-medium text-slate-600 mb-1" title={hint}>
      <span className="inline-flex items-center gap-1">
        {text}
        <HintIcon hint={hint} />
      </span>
    </label>
  );
}

function patchScaleConnection(
  scale: Scale,
  patch: Partial<ScaleConnectionProfile>,
): Scale {
  return {
    ...scale,
    connection: {
      ...connectionFromDevice(scale.adapter_id),
      ...scale.connection,
      ...patch,
    },
  };
}

interface Props {
  onSaved?: () => void;
}

type SettingsSection = 'general' | 'site' | 'cameras' | 'integrations' | 'data';

export function SettingsView({ onSaved }: Props) {
  const { isAdmin, session, displayName } = useAuth();
  const [settings, setSettings] = useState<AppSettings>(() => SettingsStorage.getAppSettings());
  const [cargoOptions, setCargoOptions] = useState<string[]>([]);
  const [saved, setSaved] = useState(false);
  const [rotatePreview, setRotatePreview] = useState<RotatePreview | null>(null);
  const [rotateTarget, setRotateTarget] = useState('');
  const [rotateBusy, setRotateBusy] = useState(false);
  const [rotateMessage, setRotateMessage] = useState<{ type: 'success' | 'error' | 'info'; text: string } | null>(null);
  const [lastAutoClosed, setLastAutoClosed] = useState<AutoClosedItem[]>([]);
  const [reoTestMessage, setReoTestMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [reoTesting, setReoTesting] = useState(false);
  const [vescomTestMessage, setVescomTestMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [vescomTesting, setVescomTesting] = useState(false);
  const [vescomImportingDict, setVescomImportingDict] = useState(false);
  const [metraTestMessage, setMetraTestMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [metraTesting, setMetraTesting] = useState(false);
  const [metraImportingDict, setMetraImportingDict] = useState(false);
  const [waTestMessage, setWaTestMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [waTesting, setWaTesting] = useState(false);
  const [waImportingDict, setWaImportingDict] = useState(false);
  const [storagePaths, setStoragePaths] = useState<StoragePaths | null>(null);
  const [backupMessage, setBackupMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [backupBusy, setBackupBusy] = useState(false);
  const [dictClearMessage, setDictClearMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [dictClearBusy, setDictClearBusy] = useState(false);
  const [pathPicker, setPathPicker] = useState<'vescom' | 'metra' | 'wa' | null>(null);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [siteName, setSiteName] = useState('');
  const [siteId, setSiteId] = useState('');
  const [primaryScale, setPrimaryScale] = useState<Scale | null>(null);
  const [spareScale, setSpareScale] = useState<Scale | null>(null);
  const [activeSetLabel, setActiveSetLabel] = useState(ACTIVE_SCALE_SET_LABELS.primary);
  const [spareEnabled, setSpareEnabled] = useState(false);
  const [switchHistory, setSwitchHistory] = useState<
    ReturnType<typeof listSwitchHistory>
  >([]);
  const [wizardDirection, setWizardDirection] = useState<'to_spare' | 'to_primary' | null>(null);
  const [siteMessage, setSiteMessage] = useState<string | null>(null);
  const [activeOnSpare, setActiveOnSpare] = useState(false);
  const [cameras, setCameras] = useState<Camera[]>([]);
  const [cameraCaps, setCameraCaps] = useState<CameraCapabilities | null>(null);
  const [cameraBusyId, setCameraBusyId] = useState<string | null>(null);
  const [discoverBusy, setDiscoverBusy] = useState(false);
  const [discoveredCameras, setDiscoveredCameras] = useState<DiscoveredCamera[]>([]);
  const [discoverError, setDiscoverError] = useState<string | null>(null);
  const [discoverLogin, setDiscoverLogin] = useState('');
  const [discoverPassword, setDiscoverPassword] = useState('');
  const [discoverSubnet, setDiscoverSubnet] = useState('');
  const [selectedDiscoveredKey, setSelectedDiscoveredKey] = useState<string | null>(null);
  const [discoverPreview, setDiscoverPreview] = useState<{
    key: string;
    path: string | null;
    dataUrl: string | null;
    loading: boolean;
    error: string | null;
  } | null>(null);
  const [activeSection, setActiveSection] = useState<SettingsSection>('general');

  const reloadSiteState = () => {
    ensureSiteMigrated();
    const site = getDefaultSite();
    setSiteId(site.id);
    setSiteName(site.name);
    const scales = listScalesForSite(site.id);
    setPrimaryScale(scales.find((s) => s.role === 'primary') ?? null);
    setSpareScale(scales.find((s) => s.role === 'spare') ?? null);
    const ctx = getActiveScaleContext();
    setActiveSetLabel(ACTIVE_SCALE_SET_LABELS[ctx.runtime.active_scale_set]);
    setActiveOnSpare(ctx.runtime.active_scale_set === 'spare');
    setSpareEnabled(isSpareEnabled(site.id));
    setSwitchHistory(listSwitchHistory(site.id).slice().reverse().slice(0, 10));
    setSettings(SettingsStorage.getAppSettings());
    setCameras(CamerasStorage.forSite(site.id));
  };

  const handleSelectDiscoveredCamera = async (item: DiscoveredCamera) => {
    const key = `${item.ip}|${item.source}|${item.capture_url}`;
    setSelectedDiscoveredKey(key);
    if (!item.capture_url) {
      setDiscoverPreview({
        key,
        path: null,
        dataUrl: null,
        loading: false,
        error: 'URL снимка не определён',
      });
      return;
    }
    setDiscoverPreview({ key, path: null, dataUrl: null, loading: true, error: null });
    try {
      const snapshot = await takeSnapshotPreview({
        captureUrl: item.capture_url,
        captureKind: item.capture_kind,
      });
      const hasImage = Boolean(snapshot.path || snapshot.dataUrl);
      setDiscoverPreview((prev) =>
        prev && prev.key === key
          ? {
              key,
              path: snapshot.path,
              dataUrl: snapshot.dataUrl,
              loading: false,
              error: hasImage ? null : 'Снимок не получен',
            }
          : prev,
      );
    } catch (err: unknown) {
      setDiscoverPreview((prev) =>
        prev && prev.key === key
          ? {
              key,
              path: null,
              dataUrl: null,
              loading: false,
              error: err instanceof Error ? err.message : 'Не удалось получить снимок',
            }
          : prev,
      );
    }
  };

  const handleDiscoverCameras = async () => {
    setDiscoverBusy(true);
    setDiscoverError(null);
    setSelectedDiscoveredKey(null);
    setDiscoverPreview(null);
    try {
      const found = await discoverCameras({
        subnet: discoverSubnet.trim() || undefined,
        username: discoverLogin.trim() || undefined,
        password: discoverPassword || undefined,
      });
      setDiscoveredCameras(found);
      const notConfigured = found.filter((item) => !isDiscoveredCameraConfigured(item, cameras));
      if (found.length === 0) {
        setDiscoverError('Камеры в сети не найдены');
      } else if (notConfigured.length === 0) {
        setDiscoverError('Все найденные камеры уже добавлены в настройки');
      } else {
        // Автоматически показываем снимок первой найденной камеры, которой ещё нет в конфиге.
        void handleSelectDiscoveredCamera(notConfigured[0]);
      }
    } catch (err: unknown) {
      setDiscoveredCameras([]);
      setSelectedDiscoveredKey(null);
      setDiscoverPreview(null);
      setDiscoverError(
        err instanceof Error ? err.message : 'Не удалось выполнить поиск камер',
      );
    } finally {
      setDiscoverBusy(false);
    }
  };

  const handleAddDiscoveredCamera = (item: DiscoveredCamera) => {
    if (!siteId || !item.capture_url || !enforceMaxCameras(siteId)) return;
    const draft = createCameraDraft(siteId, 'overview');
    const kind: CaptureKind = item.capture_kind === 'rtsp' ? 'rtsp' : 'http_snapshot';
    const camera: Camera = {
      ...draft,
      name: item.name || `Камера ${item.ip}`,
      capture_url: item.capture_url,
      capture_kind: kind,
    };
    try {
      upsertCamera(camera);
    } catch {
      /* лимит камер проверяется отдельно */
    }
    setCameras((prev) => [...prev, camera]);
    setDiscoveredCameras((prev) =>
      prev.filter((x) => !(x.ip === item.ip && x.capture_url === item.capture_url)),
    );
    setSaved(false);
  };

  const visibleDiscoveredCameras = discoveredCameras.filter(
    (item) => !isDiscoveredCameraConfigured(item, cameras),
  );

  useEffect(() => {
    setSettings(SettingsStorage.getAppSettings());
    reloadSiteState();
    const cargosFromDictionary = DictionaryStorage.getTable('cargos').map((item) => item.name);
    const cargosFromTickets = TicketStorage.getAll().map((ticket) => ticket.cargo_name);
    setCargoOptions(
      Array.from(new Set([...cargosFromDictionary, ...cargosFromTickets].filter(Boolean))).sort((a, b) =>
        a.localeCompare(b, 'ru'),
      ),
    );
    void fetchStoragePaths().then(setStoragePaths);
    void fetchCapabilities().then(setCameraCaps);
    void fetchRotatePreview()
      .then((preview) => {
        setRotatePreview(preview);
        setRotateTarget(String(preview.suggested_new_year));
      })
      .catch(() => {
        setRotatePreview(null);
      });

    const onRuntime = () => reloadSiteState();
    window.addEventListener(SITE_RUNTIME_UPDATED_EVENT, onRuntime);
    return () => window.removeEventListener(SITE_RUNTIME_UPDATED_EVENT, onRuntime);
  }, []);

  const handleYearRotate = async () => {
    if (!isAdmin || !rotatePreview) return;
    const target = Number(rotateTarget);
    if (!Number.isFinite(target) || target <= rotatePreview.active_year) {
      setRotateMessage({ type: 'error', text: 'Целевой год должен быть больше активного' });
      return;
    }
    let confirmReo = true;
    if (rotatePreview.reo_pending_count > 0) {
      confirmReo = window.confirm(
        `Есть ${rotatePreview.reo_pending_count} тикетов с ожидающей отправкой в РЭО. Продолжить ротацию?`,
      );
      if (!confirmReo) return;
    }
    if (
      !window.confirm(
        `Закрыть год ${rotatePreview.active_year} и открыть ${target}? Открытые тикеты будут автозакрыты, журнал останется в архиве.`,
      )
    ) {
      return;
    }

    setRotateBusy(true);
    setRotateMessage(null);
    try {
      const result = await rotateYear({
        target_year: target,
        operator_id: session?.user.id ?? null,
        operator_name: displayName || 'admin',
        confirm_reo_pending: confirmReo,
      });
      setLastAutoClosed(result.auto_closed);
      await reloadStorageAfterRotate();
      const preview = await fetchRotatePreview();
      setRotatePreview(preview);
      setRotateTarget(String(preview.suggested_new_year));
      void fetchStoragePaths().then(setStoragePaths);
      setRotateMessage({
        type: 'success',
        text: `Год сменён: ${result.previous_year} → ${result.active_year}. Автозакрыто: ${result.auto_closed.length}.`,
      });
      logger.info('settings', 'Ротация года выполнена', result);
      onSaved?.();
    } catch (err: unknown) {
      const e = err as Error & { error?: string; body?: { reo_pending_count?: number } };
      if (e.error === 'reo_pending_confirm_required') {
        setRotateMessage({
          type: 'error',
          text: 'Подтвердите ротацию при наличии тикетов, ожидающих РЭО',
        });
      } else {
        setRotateMessage({ type: 'error', text: e.message || 'Не удалось выполнить ротацию' });
      }
    }
    setRotateBusy(false);
  };

  const reloadCargoOptions = () => {
    const cargosFromDictionary = DictionaryStorage.getTable('cargos').map((item) => item.name);
    const cargosFromTickets = TicketStorage.getAll().map((ticket) => ticket.cargo_name);
    setCargoOptions(
      Array.from(new Set([...cargosFromDictionary, ...cargosFromTickets].filter(Boolean))).sort((a, b) =>
        a.localeCompare(b, 'ru'),
      ),
    );
  };

  const handleReoCargoChange = (selected: string[]) => {
    setSettings((prev) => ({ ...prev, reo_cargo_names: selected }));
    setSaved(false);
  };

  const updateField = <K extends keyof AppSettings>(key: K, value: AppSettings[K]) => {
    setSettings((prev) => ({ ...prev, [key]: value }));
    setSaved(false);
  };

  const handleSave = () => {
    setSettingsError(null);
    if (
      settings.tara_threshold < 0 ||
      settings.max_time_between < 0 ||
      settings.tara_default < 0 ||
      Number.isNaN(settings.tara_threshold) ||
      Number.isNaN(settings.max_time_between) ||
      Number.isNaN(settings.tara_default)
    ) {
      setSettingsError('Порог тары, интервал и тара по умолчанию должны быть ≥ 0.');
      return;
    }
    SettingsStorage.updateAppSettings(settings);
    try {
      if (siteId) {
        updateSite({ id: siteId, name: siteName });
      }
      if (primaryScale) {
        upsertScale({
          ...primaryScale,
          adapter_id: primaryScale.adapter_id,
          connection: primaryScale.connection ?? connectionFromDevice(primaryScale.adapter_id),
          name:
            primaryScale.adapter_id === 'custom'
              ? primaryScale.name || 'Произвольный разбор'
              : (SCALE_DEVICES[primaryScale.adapter_id]?.name ?? primaryScale.name),
        });
      }
      if (spareScale) {
        // Persist spare connection/adapter before enable/disable toggles
        upsertScale({
          ...spareScale,
          adapter_id: spareScale.adapter_id,
          connection: spareScale.connection ?? connectionFromDevice(spareScale.adapter_id),
          name: spareScale.name || DEFAULT_SPARE_SCALE_NAME,
          enabled: spareEnabled,
        });
        if (spareEnabled) {
          enableSpareScale({
            adapter_id: spareScale.adapter_id,
            name: spareScale.name || DEFAULT_SPARE_SCALE_NAME,
          });
        } else {
          disableSpareScale({
            adapter_id: spareScale.adapter_id,
            name: spareScale.name || DEFAULT_SPARE_SCALE_NAME,
          });
        }
      }
      // Keep settings cache in sync with active scale adapter
      const ctx = getActiveScaleContext();
      SettingsStorage.updateAppSettings({
        scale_device_id: ctx.adapter_id,
        manual_weight_reason_mode: settings.manual_weight_reason_mode,
        video_enabled: settings.video_enabled,
      });
      setSettings((prev) => ({
        ...prev,
        scale_device_id: ctx.adapter_id,
      }));
      for (const cam of cameras) {
        upsertCamera(cam);
      }
      reloadSiteState();
    } catch (err: unknown) {
      setSettingsError(err instanceof Error ? err.message : 'Ошибка сохранения площадки');
      return;
    }
    logger.info('settings', 'Сохранены настройки режимов взвешивания', {
      weighing_mode_default: settings.weighing_mode_default,
      stable_mode: settings.stable_mode,
      tara_threshold: settings.tara_threshold,
      max_time_between: settings.max_time_between,
      tara_default: settings.tara_default,
      driver_input_mode: settings.driver_input_mode,
      scale_device_id: settings.scale_device_id,
      manual_weight_reason_mode: settings.manual_weight_reason_mode,
      video_enabled: settings.video_enabled,
    });
    logger.info('settings', 'Настройки сохранены');
    setSaved(true);
    onSaved?.();
    setTimeout(() => setSaved(false), 2500);
  };

  const handleExportBackup = async () => {
    setBackupMessage(null);
    setBackupBusy(true);
    try {
      await exportStorageBackup();
      setBackupMessage({ type: 'success', text: 'Резервная копия сохранена в файл' });
    } catch (err: unknown) {
      setBackupMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'Ошибка экспорта',
      });
    } finally {
      setBackupBusy(false);
    }
  };

  const handleImportBackup = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;

    if (!confirm('Импорт заменит текущие данные и настройки. Продолжить?')) {
      return;
    }

    setBackupMessage(null);
    setBackupBusy(true);
    try {
      await importStorageBackup(file);
      setBackupMessage({ type: 'success', text: 'Импорт выполнен. Страница будет перезагружена.' });
      window.setTimeout(() => window.location.reload(), 800);
    } catch (err: unknown) {
      setBackupMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'Ошибка импорта',
      });
      setBackupBusy(false);
    }
  };

  const handleClearDictionaries = async () => {
    if (
      !confirm(
        'Удалить все записи из справочников?\n\n' +
          'Будут очищены: автомобили, водители, грузы, грузоотправители, грузополучатели, перевозчики.\n\n' +
          'Журнал взвешиваний, пользователи и настройки не изменятся.',
      )
    ) {
      return;
    }

    setDictClearMessage(null);
    setDictClearBusy(true);
    try {
      await clearAllDictionaries();
      const nextSettings = { ...settings, reo_cargo_names: [] };
      setSettings(nextSettings);
      SettingsStorage.updateAppSettings(nextSettings);
      reloadCargoOptions();
      setDictClearMessage({ type: 'success', text: 'Справочники очищены' });
      logger.info('settings', 'Справочники очищены');
      onSaved?.();
    } catch (err: unknown) {
      setDictClearMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'Ошибка очистки справочников',
      });
    } finally {
      setDictClearBusy(false);
    }
  };

  const handleTestReo = async () => {
    setReoTestMessage(null);
    if (!settings.reo_object_url.trim() || !settings.reo_access_key.trim()) {
      setReoTestMessage({ type: 'error', text: 'Укажите URL сервиса и ключ доступа' });
      return;
    }

    setReoTesting(true);
    try {
      await apiPost<{ success: true; message: string }>('/api/reo/test', {
        object_id: settings.reo_object_id.trim() || 'test',
        access_key: settings.reo_access_key.trim(),
        object_url: settings.reo_object_url.trim(),
      });
      setReoTestMessage({ type: 'success', text: 'Подключение к РЭО успешно' });
    } catch (err: unknown) {
      setReoTestMessage({ type: 'error', text: getErrorMessage(err, 'Ошибка подключения к РЭО') });
    } finally {
      setReoTesting(false);
    }
  };

  const handleTestVescom = async () => {
    setVescomTestMessage(null);
    if (!settings.vescom_db_path.trim()) {
      setVescomTestMessage({ type: 'error', text: 'Укажите путь к базе Vescom' });
      return;
    }
    if (!settings.vescom_db_password.trim()) {
      setVescomTestMessage({ type: 'error', text: 'Укажите пароль Firebird для базы Vescom' });
      return;
    }

    setVescomTesting(true);
    try {
      await apiPost<{ success: true; message: string }>('/api/vescom/test', {
        db_path: settings.vescom_db_path.trim(),
        user: settings.vescom_db_user.trim() || 'SYSDBA',
        password: settings.vescom_db_password,
      });
      setVescomTestMessage({ type: 'success', text: 'Подключение к Vescom успешно' });
    } catch (err: unknown) {
      setVescomTestMessage({ type: 'error', text: getErrorMessage(err, 'Ошибка подключения к Vescom') });
    } finally {
      setVescomTesting(false);
    }
  };

  const handleTestMetra = async () => {
    setMetraTestMessage(null);
    if (!settings.metra_db_path.trim()) {
      setMetraTestMessage({ type: 'error', text: 'Укажите путь к базе Metra' });
      return;
    }

    setMetraTesting(true);
    try {
      const response = await apiPost<{ success: true; message: string; count?: number }>('/api/metra/test', {
        db_path: settings.metra_db_path.trim(),
      });
      setMetraTestMessage({ type: 'success', text: response.message ?? 'Подключение к Metra успешно' });
    } catch (err: unknown) {
      setMetraTestMessage({ type: 'error', text: getErrorMessage(err, 'Ошибка подключения к Metra') });
    } finally {
      setMetraTesting(false);
    }
  };

  const handleImportVescomDictionaries = async () => {
    setVescomTestMessage(null);
    if (!settings.vescom_db_path.trim()) {
      setVescomTestMessage({ type: 'error', text: 'Укажите путь к базе Vescom' });
      return;
    }
    if (!settings.vescom_db_password.trim()) {
      setVescomTestMessage({ type: 'error', text: 'Укажите пароль Firebird для базы Vescom' });
      return;
    }

    setVescomImportingDict(true);
    try {
      const result = await importExternalDictionaries('vescom', {
        db_path: settings.vescom_db_path.trim(),
        user: settings.vescom_db_user.trim() || 'SYSDBA',
        password: settings.vescom_db_password,
      });
      reloadCargoOptions();
      setVescomTestMessage({ type: 'success', text: result.message });
    } catch (err: unknown) {
      setVescomTestMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'Ошибка импорта справочников Vescom',
      });
    } finally {
      setVescomImportingDict(false);
    }
  };

  const handleImportMetraDictionaries = async () => {
    setMetraTestMessage(null);
    if (!settings.metra_db_path.trim()) {
      setMetraTestMessage({ type: 'error', text: 'Укажите путь к базе Metra' });
      return;
    }

    setMetraImportingDict(true);
    try {
      const result = await importExternalDictionaries('metra', {
        db_path: settings.metra_db_path.trim(),
      });
      reloadCargoOptions();
      setMetraTestMessage({ type: 'success', text: result.message });
    } catch (err: unknown) {
      setMetraTestMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'Ошибка импорта справочников Metra',
      });
    } finally {
      setMetraImportingDict(false);
    }
  };

  const handleTestWa = async () => {
    setWaTestMessage(null);
    if (!settings.wa_db_path.trim()) {
      setWaTestMessage({ type: 'error', text: 'Укажите путь к базе WA' });
      return;
    }
    if (!settings.wa_db_password.trim()) {
      setWaTestMessage({ type: 'error', text: 'Укажите пароль Firebird для базы WA' });
      return;
    }

    setWaTesting(true);
    try {
      const response = await apiPost<{ success: true; message: string; count?: number }>('/api/wa/test', {
        db_path: settings.wa_db_path.trim(),
        user: settings.wa_db_user.trim() || 'SYSDBA',
        password: settings.wa_db_password,
      });
      setWaTestMessage({ type: 'success', text: response.message ?? 'Подключение к WA успешно' });
    } catch (err: unknown) {
      setWaTestMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'Ошибка подключения к WA',
      });
    } finally {
      setWaTesting(false);
    }
  };

  const handleImportWaDictionaries = async () => {
    setWaTestMessage(null);
    if (!settings.wa_db_path.trim()) {
      setWaTestMessage({ type: 'error', text: 'Укажите путь к базе WA' });
      return;
    }
    if (!settings.wa_db_password.trim()) {
      setWaTestMessage({ type: 'error', text: 'Укажите пароль Firebird для базы WA' });
      return;
    }

    setWaImportingDict(true);
    try {
      const result = await importExternalDictionaries('wa', {
        db_path: settings.wa_db_path.trim(),
        user: settings.wa_db_user.trim() || 'SYSDBA',
        password: settings.wa_db_password,
      });
      reloadCargoOptions();
      setWaTestMessage({ type: 'success', text: result.message });
    } catch (err: unknown) {
      setWaTestMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'Ошибка импорта справочников WA',
      });
    } finally {
      setWaImportingDict(false);
    }
  };

  const inputClass =
    'w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20 outline-none transition';
  const sectionCardClass = (section: SettingsSection) =>
    `${activeSection === section ? '' : 'hidden '}rounded-2xl border border-slate-200 bg-white p-5 shadow-sm space-y-4`;

  return (
    <div className="space-y-6 max-w-5xl">
      <div className="sticky top-16 z-20 -mx-1 bg-slate-100/95 px-1 py-2 backdrop-blur-sm">
        <div className="flex min-w-0 items-center gap-2 rounded-2xl border border-slate-200 bg-white p-1.5 pl-3 shadow-sm">
          <div className="flex shrink-0 items-center gap-2 pr-1">
            <Settings size={20} className="text-blue-600" />
            <h2 className="text-lg font-bold text-slate-800 whitespace-nowrap">Настройки</h2>
          </div>
          <div className="h-6 w-px shrink-0 bg-slate-200" aria-hidden="true" />
          <nav
            className="flex min-w-0 flex-1 flex-nowrap gap-1 overflow-x-auto rounded-xl bg-slate-50 p-1"
            aria-label="Разделы настроек"
          >
            {([
              ['general', 'Общие'],
              ['site', 'Площадка'],
              ['cameras', 'Камеры'],
              ['integrations', 'Интеграции'],
              ['data', 'Данные'],
            ] as const).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setActiveSection(id)}
                className={`shrink-0 whitespace-nowrap rounded-lg px-3 py-1.5 text-sm font-semibold transition ${
                  activeSection === id
                    ? 'bg-blue-600 text-white shadow-sm'
                    : 'text-slate-600 hover:bg-white hover:text-slate-800'
                }`}
              >
                {label}
              </button>
            ))}
          </nav>
        </div>
      </div>

      <div className={sectionCardClass('general')}>
        <div className="flex items-center gap-2 border-b border-slate-100 pb-3">
          <Building2 size={18} className="text-blue-600" />
          <h3 className="text-sm font-semibold text-slate-800">Реквизиты организации</h3>
        </div>
        <p className="text-xs text-slate-500">
          Используются в шапке талона (макет «Квитанция») и в актах взвешивания.
        </p>

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <FieldLabel text="Наименование организации" hint="Название организации — выводится в шапке талона (макет «Квитанция») и в актах взвешивания." />
            <input
              type="text"
              value={settings.org_name}
              onChange={(e) => updateField('org_name', e.target.value)}
              placeholder="ООО Мечта"
              className={inputClass}
            />
          </div>
          <div className="sm:col-span-2">
            <FieldLabel text="Адрес" hint="Адрес организации для шапки талона и актов взвешивания." />
            <input
              type="text"
              value={settings.org_address}
              onChange={(e) => updateField('org_address', e.target.value)}
              placeholder="г. Медногорск, ул. Чапаева, 1А"
              className={inputClass}
            />
          </div>
          <div>
            <FieldLabel text="Телефон" hint="Контактный телефон организации для печатных форм." />
            <input
              type="text"
              value={settings.org_phone}
              onChange={(e) => updateField('org_phone', e.target.value)}
              placeholder="+7 (xxx) xxx-xx-xx"
              className={inputClass}
            />
          </div>
          <div>
            <FieldLabel text="ИНН" hint="ИНН организации — реквизит для печатных форм." />
            <input
              type="text"
              value={settings.org_inn}
              onChange={(e) => updateField('org_inn', e.target.value)}
              className={inputClass}
            />
          </div>
          <div>
            <FieldLabel text="КПП" hint="КПП организации — реквизит для печатных форм." />
            <input
              type="text"
              value={settings.org_kpp}
              onChange={(e) => updateField('org_kpp', e.target.value)}
              className={inputClass}
            />
          </div>
          <div>
            <FieldLabel text="ОГРН" hint="ОГРН организации — реквизит для печатных форм." />
            <input
              type="text"
              value={settings.org_ogrn}
              onChange={(e) => updateField('org_ogrn', e.target.value)}
              className={inputClass}
            />
          </div>
          <div>
            <FieldLabel text="БИК" hint="БИК банка организации — реквизит для печатных форм." />
            <input
              type="text"
              value={settings.org_bik}
              onChange={(e) => updateField('org_bik', e.target.value)}
              className={inputClass}
            />
          </div>
        </div>
      </div>

      <div className={sectionCardClass('site')}>
        <div className="flex items-center gap-2 border-b border-slate-100 pb-3">
          <ArrowLeftRight size={18} className="text-blue-600" />
          <h3 className="text-sm font-semibold text-slate-800">Площадка и весы</h3>
        </div>
        <p className="text-xs text-slate-500">
          Основные и резервные весы одной площадки. Активный комплект:{' '}
          <span className="font-semibold text-slate-700">{activeSetLabel}</span>
          {spareEnabled ? '' : ' (резерв ещё не включён)'}
        </p>

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <FieldLabel text="Название площадки" hint="Название площадки (объекта) для отображения в интерфейсе и документах." />
            <input
              type="text"
              value={siteName}
              onChange={(e) => {
                setSiteName(e.target.value);
                setSaved(false);
              }}
              className={inputClass}
            />
          </div>

          <div>
            <FieldLabel text="Основные весы — адаптер" hint="Модель и протокол основного весового индикатора площадки. По выбранной модели подставляются типовые параметры подключения." />
            <select
              value={primaryScale?.adapter_id ?? settings.scale_device_id}
              onChange={(e) => {
                const id = e.target.value as ScaleDeviceId;
                setPrimaryScale((prev) =>
                  prev
                    ? {
                        ...prev,
                        adapter_id: id,
                        name: SCALE_DEVICES[id].name,
                        connection: connectionFromDevice(id),
                      }
                    : prev,
                );
                setSaved(false);
              }}
              className={inputClass}
            >
              {ADAPTER_LIST.map((device) => (
                <option key={device.id} value={device.id}>
                  {device.name}
                </option>
              ))}
            </select>
          </div>

          <div>
            <FieldLabel text="Резервные весы — адаптер" hint="Модель и протокол резервных весов, на которые можно переключиться при неисправности основных." />
            <select
              value={spareScale?.adapter_id ?? 'microsim-m0601'}
              onChange={(e) => {
                const id = e.target.value as ScaleDeviceId;
                setSpareScale((prev) =>
                  prev
                    ? {
                        ...prev,
                        adapter_id: id,
                        connection: connectionFromDevice(id),
                      }
                    : prev,
                );
                setSaved(false);
              }}
              className={inputClass}
            >
              {ADAPTER_LIST.map((device) => (
                <option key={device.id} value={device.id}>
                  {device.name}
                </option>
              ))}
            </select>
          </div>

          <div className="sm:col-span-2">
            <FieldLabel text="Имя резервных весов" hint="Отображаемое имя резервного комплекта весов." />
            <input
              type="text"
              value={spareScale?.name ?? DEFAULT_SPARE_SCALE_NAME}
              onChange={(e) => {
                setSpareScale((prev) => (prev ? { ...prev, name: e.target.value } : prev));
                setSaved(false);
              }}
              className={inputClass}
            />
          </div>

          <div className="sm:col-span-2">
            <label className="flex cursor-pointer items-start gap-2 text-sm text-slate-700">
              <input
                type="checkbox"
                checked={spareEnabled}
                onChange={(e) => {
                  const next = e.target.checked;
                  if (!next && activeOnSpare) {
                    setSiteMessage(
                      'Сначала вернитесь на основные весы, затем отключите резервный комплект.',
                    );
                    return;
                  }
                  setSpareEnabled(next);
                  setSaved(false);
                }}
                className="mt-0.5"
              />
              <span className="inline-flex items-start gap-1">
                Резервные весы включены (можно переключаться на резерв)
                <HintIcon hint="Разрешает переключение на резервный комплект весов, если основные недоступны." />
              </span>
            </label>
            {activeOnSpare && (
              <p className="mt-1 text-xs text-amber-700">
                Чтобы отключить резерв, сначала вернитесь на основные весы.
              </p>
            )}
          </div>

          {primaryScale && (
            <div className="sm:col-span-2 space-y-3 rounded-xl border border-slate-100 bg-slate-50/80 p-3">
              <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                Подключение основных весов
              </p>
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <FieldLabel text="Транспорт" hint="Способ подключения к весам: COM-порт (через сервер/exe), OLE-сервер Vescom, Web Serial (в браузере) или TCP." />
                  <select
                    value={primaryScale.connection?.transport ?? 'serial'}
                    onChange={(e) => {
                      const transport = e.target.value as ScaleTransportKind;
                      setPrimaryScale((prev) =>
                        prev
                          ? patchScaleConnection(
                              prev,
                              transport === 'ole'
                                ? { transport, baudRate: OLE_DEFAULT_BAUD_RATE }
                                : { transport },
                            )
                          : prev,
                      );
                      setSaved(false);
                    }}
                    className={inputClass}
                  >
                    {TRANSPORT_OPTIONS.map((t) => (
                      <option key={t.id} value={t.id}>{t.label}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <FieldLabel text="Скорость (baud)" hint="Скорость COM-порта в бит/с. Должна совпадать с настройкой весового индикатора; обычно 9600." />
                  <input
                    type="number"
                    value={
                      primaryScale.connection?.baudRate ??
                      ((primaryScale.connection?.transport ?? 'serial') === 'ole'
                        ? OLE_DEFAULT_BAUD_RATE
                        : 9600)
                    }
                    onChange={(e) => {
                      const fallbackBaud =
                        (primaryScale.connection?.transport ?? 'serial') === 'ole'
                          ? OLE_DEFAULT_BAUD_RATE
                          : 9600;
                      const baudRate = Number(e.target.value) || fallbackBaud;
                      setPrimaryScale((prev) =>
                        prev ? patchScaleConnection(prev, { baudRate }) : prev,
                      );
                      setSaved(false);
                    }}
                    className={inputClass}
                  />
                </div>
                <div>
                  <FieldLabel text="Parity" hint="Контроль чётности COM-порта. Обычно none." />
                  <select
                    value={primaryScale.connection?.parity ?? 'none'}
                    onChange={(e) => {
                      const parity = e.target.value as ScaleConnectionProfile['parity'];
                      setPrimaryScale((prev) =>
                        prev ? patchScaleConnection(prev, { parity }) : prev,
                      );
                      setSaved(false);
                    }}
                    className={inputClass}
                  >
                    <option value="none">none</option>
                    <option value="even">even</option>
                    <option value="odd">odd</option>
                  </select>
                </div>
                <div>
                  <FieldLabel text="Data / Stop bits" hint="Количество бит данных (обычно 8) и стоп-битов (обычно 1) при обмене по COM-порту." />
                  <div className="flex gap-2">
                    <select
                      value={primaryScale.connection?.dataBits ?? 8}
                      onChange={(e) => {
                        const dataBits = Number(e.target.value) === 7 ? 7 : 8;
                        setPrimaryScale((prev) =>
                          prev ? patchScaleConnection(prev, { dataBits }) : prev,
                        );
                        setSaved(false);
                      }}
                      className={inputClass}
                    >
                      <option value={7}>7</option>
                      <option value={8}>8</option>
                    </select>
                    <select
                      value={primaryScale.connection?.stopBits ?? 1}
                      onChange={(e) => {
                        const stopBits = Number(e.target.value) === 2 ? 2 : 1;
                        setPrimaryScale((prev) =>
                          prev ? patchScaleConnection(prev, { stopBits }) : prev,
                        );
                        setSaved(false);
                      }}
                      className={inputClass}
                    >
                      <option value={1}>1</option>
                      <option value={2}>2</option>
                    </select>
                  </div>
                </div>
                <div className="sm:col-span-2">
                  <FieldLabel text="Окончание строки (escape: \\r \\n)" hint="Символы конца строки в ответе весов: \r, \n или их сочетание. Обычно \r." />
                  <input
                    type="text"
                    value={(primaryScale.connection?.lineTerminator ?? '\r')
                      .replace(/\r/g, '\\r')
                      .replace(/\n/g, '\\n')}
                    onChange={(e) => {
                      const lineTerminator = e.target.value
                        .replace(/\\r/g, '\r')
                        .replace(/\\n/g, '\n');
                      setPrimaryScale((prev) =>
                        prev ? patchScaleConnection(prev, { lineTerminator }) : prev,
                      );
                      setSaved(false);
                    }}
                    className={inputClass}
                  />
                </div>
                {(primaryScale.connection?.transport ?? 'serial') === 'tcp' && (
                  <>
                    <div>
                      <FieldLabel text="TCP host" hint="IP-адрес или имя сервера/устройства, откуда приходят показания весов по TCP." />
                      <input
                        type="text"
                        value={primaryScale.connection?.host ?? '127.0.0.1'}
                        onChange={(e) => {
                          setPrimaryScale((prev) =>
                            prev ? patchScaleConnection(prev, { host: e.target.value }) : prev,
                          );
                          setSaved(false);
                        }}
                        className={inputClass}
                      />
                    </div>
                    <div>
                      <FieldLabel text="TCP port" hint="Номер TCP-порта источника показаний весов (по умолчанию 9001)." />
                      <input
                        type="number"
                        value={primaryScale.connection?.tcpPort ?? 9001}
                        onChange={(e) => {
                          const tcpPort = Number(e.target.value) || 9001;
                          setPrimaryScale((prev) =>
                            prev ? patchScaleConnection(prev, { tcpPort }) : prev,
                          );
                          setSaved(false);
                        }}
                        className={inputClass}
                      />
                    </div>
                  </>
                )}
                {(primaryScale.connection?.transport ?? 'serial') === 'serial' && (
                  <>
                    <div className="sm:col-span-2">
                      <FieldLabel text="COM-порт (сервер / exe)" hint="COM-порт, к которому подключены весы (например COM3). Закройте другие программы на этом порту перед подключением." />
                      <SerialPortSelect
                        value={primaryScale.connection?.serialPath ?? ''}
                        onChange={(serialPath) => {
                          setPrimaryScale((prev) =>
                            prev ? patchScaleConnection(prev, { serialPath }) : prev,
                          );
                          setSaved(false);
                        }}
                        inputClassName={inputClass}
                      />
                      <p className="mt-1 text-xs text-gray-500">
                        Выберите порт из списка или введите вручную (например COM3). Закройте другие
                        программы на этом порту перед подключением.
                      </p>
                    </div>
                    {primaryScale.adapter_id === 'microsim-m0601' && (
                      <div className="sm:col-span-2">
                        <FieldLabel text="Протокол Микросим" hint="Протокол обмена с Микросим: Metrabus — программа сама опрашивает прибор (Pu.6 = 6); ASCII — поток копии индикатора (Pu.6 = 1..4)." />
                        <select
                          value={primaryScale.connection?.protocol ?? 'metrabus'}
                          onChange={(e) => {
                            const protocol = e.target.value === 'ascii' ? 'ascii' : 'metrabus';
                            setPrimaryScale((prev) =>
                              prev ? patchScaleConnection(prev, { protocol }) : prev,
                            );
                            setSaved(false);
                          }}
                          className={inputClass}
                        >
                          <option value="metrabus">
                            Metrabus — активный опрос 2E 7F (Pu.6 = 6, как в ASNet)
                          </option>
                          <option value="ascii">
                            ASCII-поток копии индикатора (Pu.6 = 1..4)
                          </option>
                        </select>
                        <p className="mt-1 text-xs text-gray-500">
                          Metrabus: программа сама опрашивает прибор (запрос 2E 7F) и берёт вес из копии
                          индикатора; в приборе задайте Pu.6 = 6. Для ASCII-потока — Pu.6 = 1..4.
                        </p>
                      </div>
                    )}
                  </>
                )}
                {(primaryScale.connection?.transport ?? 'serial') === 'ole' && (
                  <>
                    <div>
                      <FieldLabel text="ProgID OLE-сервера" hint="ProgID зарегистрированного OLE-сервера весов. Обычно WeightOLE.Enhanced." />
                      <input
                        type="text"
                        value={primaryScale.connection?.oleProgId ?? 'WeightOLE.Enhanced'}
                        onChange={(e) => {
                          const oleProgId = e.target.value;
                          setPrimaryScale((prev) =>
                            prev ? patchScaleConnection(prev, { oleProgId }) : prev,
                          );
                          setSaved(false);
                        }}
                        placeholder="WeightOLE.Enhanced"
                        className={inputClass}
                      />
                    </div>
                    <div>
                      <FieldLabel text="OLE ID устройства" hint="Номер устройства в OLE-сервере Vescom: 2 — «Весы», 1 — терминал (StaticTruckScale)." />
                      <input
                        type="number"
                        min={1}
                        max={65535}
                        value={primaryScale.connection?.oleDeviceId ?? 2}
                        onChange={(e) => {
                          const oleDeviceId = Number(e.target.value) || 2;
                          setPrimaryScale((prev) =>
                            prev ? patchScaleConnection(prev, { oleDeviceId }) : prev,
                          );
                          setSaved(false);
                        }}
                        className={inputClass}
                      />
                      <p className="mt-1 text-xs text-slate-500">
                        Обычно 2 — устройство «Весы» в OLE-сервере Vescom; в StaticTruckScale может использоваться 1 — терминал.
                      </p>
                    </div>
                  </>
                )}
                {primaryScale.adapter_id === 'custom' && (
                  <>
                    <div className="sm:col-span-2">
                      <FieldLabel text="Regex разбора (группа weight)" hint="Регулярное выражение для извлечения веса из строки ответа весов; число должно попадать в именованную группу weight." />
                      <textarea
                        value={primaryScale.connection?.parseRegex ?? ''}
                        onChange={(e) => {
                          setPrimaryScale((prev) =>
                            prev ? patchScaleConnection(prev, { parseRegex: e.target.value }) : prev,
                          );
                          setSaved(false);
                        }}
                        rows={2}
                        placeholder={'(?<stable>ST|US),(?<weight>-?\\d+(?:[.,]\\d+)?)\\s*(?<unit>kg)?'}
                        className={inputClass}
                      />
                    </div>
                    <div className="sm:col-span-2">
                      <FieldLabel text="Маска (если regex пуст): # = цифра" hint="Упрощённый шаблон разбора строки весов, если regex не задан: символ # соответствует одной цифре." />
                      <input
                        type="text"
                        value={primaryScale.connection?.parseMask ?? ''}
                        onChange={(e) => {
                          setPrimaryScale((prev) =>
                            prev ? patchScaleConnection(prev, { parseMask: e.target.value }) : prev,
                          );
                          setSaved(false);
                        }}
                        placeholder="ST,######.#kg"
                        className={inputClass}
                      />
                    </div>
                  </>
                )}
              </div>
            </div>
          )}

          {spareScale && spareEnabled && (
            <div className="sm:col-span-2 space-y-3 rounded-xl border border-slate-100 bg-slate-50/80 p-3">
              <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                Подключение резервных весов
              </p>
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <FieldLabel text="Транспорт" hint="Способ подключения к весам: COM-порт (через сервер/exe), OLE-сервер Vescom, Web Serial (в браузере) или TCP." />
                  <select
                    value={spareScale.connection?.transport ?? 'serial'}
                    onChange={(e) => {
                      const transport = e.target.value as ScaleTransportKind;
                      setSpareScale((prev) =>
                        prev
                          ? patchScaleConnection(
                              prev,
                              transport === 'ole'
                                ? { transport, baudRate: OLE_DEFAULT_BAUD_RATE }
                                : { transport },
                            )
                          : prev,
                      );
                      setSaved(false);
                    }}
                    className={inputClass}
                  >
                    {TRANSPORT_OPTIONS.map((t) => (
                      <option key={t.id} value={t.id}>{t.label}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <FieldLabel text="Скорость (baud)" hint="Скорость COM-порта в бит/с. Должна совпадать с настройкой весового индикатора; обычно 9600." />
                  <input
                    type="number"
                    value={
                      spareScale.connection?.baudRate ??
                      ((spareScale.connection?.transport ?? 'serial') === 'ole'
                        ? OLE_DEFAULT_BAUD_RATE
                        : 9600)
                    }
                    onChange={(e) => {
                      const fallbackBaud =
                        (spareScale.connection?.transport ?? 'serial') === 'ole'
                          ? OLE_DEFAULT_BAUD_RATE
                          : 9600;
                      const baudRate = Number(e.target.value) || fallbackBaud;
                      setSpareScale((prev) =>
                        prev ? patchScaleConnection(prev, { baudRate }) : prev,
                      );
                      setSaved(false);
                    }}
                    className={inputClass}
                  />
                </div>
                {(spareScale.connection?.transport ?? 'serial') === 'tcp' && (
                  <>
                    <div>
                      <FieldLabel text="TCP host" hint="IP-адрес или имя сервера/устройства, откуда приходят показания весов по TCP." />
                      <input
                        type="text"
                        value={spareScale.connection?.host ?? '127.0.0.1'}
                        onChange={(e) => {
                          setSpareScale((prev) =>
                            prev ? patchScaleConnection(prev, { host: e.target.value }) : prev,
                          );
                          setSaved(false);
                        }}
                        className={inputClass}
                      />
                    </div>
                    <div>
                      <FieldLabel text="TCP port" hint="Номер TCP-порта источника показаний весов (по умолчанию 9001)." />
                      <input
                        type="number"
                        value={spareScale.connection?.tcpPort ?? 9001}
                        onChange={(e) => {
                          const tcpPort = Number(e.target.value) || 9001;
                          setSpareScale((prev) =>
                            prev ? patchScaleConnection(prev, { tcpPort }) : prev,
                          );
                          setSaved(false);
                        }}
                        className={inputClass}
                      />
                    </div>
                  </>
                )}
                {(spareScale.connection?.transport ?? 'serial') === 'ole' && (
                  <>
                    <div>
                      <FieldLabel text="ProgID OLE-сервера" hint="ProgID зарегистрированного OLE-сервера весов. Обычно WeightOLE.Enhanced." />
                      <input
                        type="text"
                        value={spareScale.connection?.oleProgId ?? 'WeightOLE.Enhanced'}
                        onChange={(e) => {
                          const oleProgId = e.target.value;
                          setSpareScale((prev) =>
                            prev ? patchScaleConnection(prev, { oleProgId }) : prev,
                          );
                          setSaved(false);
                        }}
                        placeholder="WeightOLE.Enhanced"
                        className={inputClass}
                      />
                    </div>
                    <div>
                      <FieldLabel text="OLE ID устройства" hint="Номер устройства в OLE-сервере Vescom: 2 — «Весы», 1 — терминал (StaticTruckScale)." />
                      <input
                        type="number"
                        min={1}
                        max={65535}
                        value={spareScale.connection?.oleDeviceId ?? 2}
                        onChange={(e) => {
                          const oleDeviceId = Number(e.target.value) || 2;
                          setSpareScale((prev) =>
                            prev ? patchScaleConnection(prev, { oleDeviceId }) : prev,
                          );
                          setSaved(false);
                        }}
                        className={inputClass}
                      />
                      <p className="mt-1 text-xs text-slate-500">
                        Обычно 2 — устройство «Весы» в OLE-сервере Vescom; в StaticTruckScale может использоваться 1 — терминал.
                      </p>
                    </div>
                  </>
                )}
                {spareScale.adapter_id === 'custom' && (
                  <>
                    <div className="sm:col-span-2">
                      <FieldLabel text="Regex разбора (группа weight)" hint="Регулярное выражение для извлечения веса из строки ответа весов; число должно попадать в именованную группу weight." />
                      <textarea
                        value={spareScale.connection?.parseRegex ?? ''}
                        onChange={(e) => {
                          setSpareScale((prev) =>
                            prev ? patchScaleConnection(prev, { parseRegex: e.target.value }) : prev,
                          );
                          setSaved(false);
                        }}
                        rows={2}
                        className={inputClass}
                      />
                    </div>
                    <div className="sm:col-span-2">
                      <FieldLabel text="Маска (если regex пуст)" hint="Упрощённый шаблон разбора строки весов, если regex не задан: символ # соответствует одной цифре." />
                      <input
                        type="text"
                        value={spareScale.connection?.parseMask ?? ''}
                        onChange={(e) => {
                          setSpareScale((prev) =>
                            prev ? patchScaleConnection(prev, { parseMask: e.target.value }) : prev,
                          );
                          setSaved(false);
                        }}
                        className={inputClass}
                      />
                    </div>
                  </>
                )}
              </div>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => {
              setSiteMessage(null);
              if (activeSetLabel === ACTIVE_SCALE_SET_LABELS.primary) {
                if (!spareEnabled) {
                  setSiteMessage(
                    'Сначала включите и сохраните резервные весы, затем переключайтесь.',
                  );
                  return;
                }
                setWizardDirection('to_spare');
              } else {
                setWizardDirection('to_primary');
              }
            }}
            className="inline-flex items-center gap-2 rounded-lg border border-blue-300 bg-blue-50 px-4 py-2 text-sm font-medium text-blue-700 hover:bg-blue-100"
          >
            <ArrowLeftRight size={16} />
            {activeSetLabel === ACTIVE_SCALE_SET_LABELS.primary
              ? 'Переключить на резервные'
              : 'Вернуться на основные'}
          </button>
          {siteMessage && <span className="text-sm text-amber-700">{siteMessage}</span>}
        </div>

        {switchHistory.length > 0 && (
          <div className="space-y-1 border-t border-slate-100 pt-3">
            <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">
              Журнал переключений
            </p>
            <ul className="max-h-40 space-y-1 overflow-y-auto text-xs text-slate-600">
              {switchHistory.map((ev) => (
                <li key={ev.id}>
                  {new Date(ev.at).toLocaleString('ru-RU')} —{' '}
                  {ACTIVE_SCALE_SET_LABELS[ev.from_set]} → {ACTIVE_SCALE_SET_LABELS[ev.to_set]},{' '}
                  {SWITCH_REASON_LABELS[ev.reason]}, {ev.operator_name}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>

      {shouldShowCameraSettings(cameraCaps, cameras.length > 0) && (
        <div className={sectionCardClass('cameras')}>
          <div className="flex items-center gap-2 border-b border-slate-100 pb-3">
            <CameraIcon size={18} className="text-blue-600" />
            <h3 className="text-sm font-semibold text-slate-800">Камеры и фото</h3>
          </div>
          <p className="text-xs text-slate-500">
            До 4 камер на площадку. Снимки сохраняются в каталог Photo рядом с программой.
            Для каждой камеры можно открыть окно проверки изображения по текущему URL.
            {cameraCaps && !cameraCaps.opencv_available && (
              <> RTSP требует полной сборки с OpenCV; HTTP snapshot доступен всегда.</>
            )}
            {cameraCaps && cameraCaps.success === false && (
              <> Не удалось связаться с API камер — проверьте, что запущен backend с модулем cameras.</>
            )}
          </p>

          <label className="flex cursor-pointer items-start gap-2 text-sm text-slate-700">
            <input
              type="checkbox"
              checked={settings.video_enabled}
              onChange={(e) => updateField('video_enabled', e.target.checked)}
              className="mt-0.5"
            />
            <span>
              <span className="inline-flex items-start gap-1">
                Видеофиксация при сохранении брутто/тары
                <HintIcon hint="При фиксации веса брутто и тары автоматически снимаются фото со включённых камер." />
              </span>
              <span className="block text-xs text-slate-500">
                При выключении взвешивание работает как обычно, фото не снимаются.
              </span>
            </span>
          </label>

          <div className="space-y-3">
            {cameras.map((cam, index) => (
              <div key={cam.id} className="rounded-xl border border-slate-200 p-3 space-y-2">
                <div className="grid gap-2 sm:grid-cols-2">
                  <div>
                    <FieldLabel text="Имя" hint="Произвольное имя камеры для отображения в списке настроек." />
                    <input
                      type="text"
                      value={cam.name}
                      onChange={(e) => {
                        const name = e.target.value;
                        setCameras((prev) =>
                          prev.map((c) => (c.id === cam.id ? { ...c, name } : c)),
                        );
                        setSaved(false);
                      }}
                      className={inputClass}
                    />
                  </div>
                  <div>
                    <FieldLabel text="Роль" hint="Роль камеры: въезд, выезд или обзор. Определяет, к какому снимку талона привязывается фото." />
                    <select
                      value={cam.role}
                      onChange={(e) => {
                        const role = e.target.value as CameraRole;
                        setCameras((prev) =>
                          prev.map((c) =>
                            c.id === cam.id
                              ? {
                                  ...c,
                                  role,
                                  roi:
                                    role === 'overview'
                                      ? c.roi ?? { x: 0, y: 0, w: 1, h: 1 }
                                      : null,
                                }
                              : c,
                          ),
                        );
                        setSaved(false);
                      }}
                      className={inputClass}
                    >
                      {(Object.keys(CAMERA_ROLE_LABELS) as CameraRole[]).map((role) => (
                        <option key={role} value={role}>
                          {CAMERA_ROLE_LABELS[role]}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="sm:col-span-2">
                    <FieldLabel text="URL захвата (HTTP snapshot или RTSP)" hint="Адрес получения кадров: HTTP-снимок (http://…/snap.jpg) или RTSP-поток (rtsp://…). Логин и пароль можно указать в самом URL." />
                    <input
                      type="text"
                      value={cam.capture_url}
                      placeholder="http://camera/snapshot.jpg или rtsp://…"
                      onChange={(e) => {
                        const capture_url = e.target.value;
                        setCameras((prev) =>
                          prev.map((c) => (c.id === cam.id ? { ...c, capture_url } : c)),
                        );
                        setSaved(false);
                      }}
                      className={inputClass}
                    />
                  </div>
                  <div>
                    <FieldLabel text="Тип" hint="Способ получения кадров: «Авто» определяет по URL (rtsp:// — RTSP, http(s):// — HTTP-снимок), можно выбрать принудительно." />
                    <select
                      value={cam.capture_kind}
                      onChange={(e) => {
                        const capture_kind = e.target.value as CaptureKind;
                        setCameras((prev) =>
                          prev.map((c) => (c.id === cam.id ? { ...c, capture_kind } : c)),
                        );
                        setSaved(false);
                      }}
                      className={inputClass}
                    >
                      <option value="auto">Авто</option>
                      <option value="http_snapshot">HTTP snapshot</option>
                      <option value="rtsp">RTSP</option>
                    </select>
                  </div>
                  <div className="flex items-end">
                    <label className="flex cursor-pointer items-center gap-2 text-sm text-slate-700">
                      <input
                        type="checkbox"
                        checked={cam.enabled}
                        onChange={(e) => {
                          const enabled = e.target.checked;
                          setCameras((prev) =>
                            prev.map((c) => (c.id === cam.id ? { ...c, enabled } : c)),
                          );
                          setSaved(false);
                        }}
                      />
                      <span className="inline-flex items-center gap-1">
                        Включена
                        <HintIcon hint="Участвует ли камера в фотофиксации при взвешивании." />
                      </span>
                    </label>
                  </div>
                  {cam.role === 'overview' && cam.roi && (
                    <div className="sm:col-span-2 grid grid-cols-4 gap-2">
                      {(['x', 'y', 'w', 'h'] as const).map((key) => (
                        <div key={key}>
                          <FieldLabel text={`ROI ${key}`} hint="Область интереса на кадре в долях (0..1): x, y — левый верхний угол, w и h — ширина и высота. Используется для сравнения с эталоном." />
                          <input
                            type="number"
                            min={0}
                            max={1}
                            step={0.01}
                            value={cam.roi?.[key] ?? 0}
                            onChange={(e) => {
                              const value = Number(e.target.value);
                              setCameras((prev) =>
                                prev.map((c) =>
                                  c.id === cam.id && c.roi
                                    ? { ...c, roi: { ...c.roi, [key]: value } }
                                    : c,
                                ),
                              );
                              setSaved(false);
                            }}
                            className={inputClass}
                          />
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <CameraSetupPreview
                  camera={cam}
                  caps={cameraCaps}
                  onBeforeCapture={() => {
                    try {
                      upsertCamera(cam);
                    } catch {
                      /* draft may exceed max only on add; ignore here */
                    }
                  }}
                  onApplyUrl={(capture_url) => {
                    setCameras((prev) =>
                      prev.map((c) => (c.id === cam.id ? { ...c, capture_url } : c)),
                    );
                    setSaved(false);
                  }}
                />

                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={cameraBusyId === cam.id}
                    onClick={async () => {
                      setCameraBusyId(cam.id);
                      try {
                        upsertCamera(cam);
                        const updated = await saveReference(cam.id, 'normal');
                        if (updated) {
                          setCameras((prev) =>
                            prev.map((c) => (c.id === cam.id ? updated : c)),
                          );
                        }
                      } catch (err: unknown) {
                        setSettingsError(
                          err instanceof Error ? err.message : 'Не удалось снять эталон',
                        );
                      } finally {
                        setCameraBusyId(null);
                      }
                    }}
                    className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                  >
                    Эталон primary
                  </button>
                  <button
                    type="button"
                    disabled={cameraBusyId === cam.id}
                    onClick={async () => {
                      setCameraBusyId(cam.id);
                      try {
                        upsertCamera(cam);
                        const updated = await saveReference(cam.id, 'spare');
                        if (updated) {
                          setCameras((prev) =>
                            prev.map((c) => (c.id === cam.id ? updated : c)),
                          );
                        }
                      } catch (err: unknown) {
                        setSettingsError(
                          err instanceof Error ? err.message : 'Не удалось снять эталон',
                        );
                      } finally {
                        setCameraBusyId(null);
                      }
                    }}
                    className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                  >
                    Эталон spare
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      removeCamera(cam.id);
                      setCameras((prev) => prev.filter((c) => c.id !== cam.id));
                      setSaved(false);
                    }}
                    className="rounded-lg border border-rose-200 px-3 py-1.5 text-xs font-medium text-rose-700 hover:bg-rose-50"
                  >
                    Удалить
                  </button>
                  <span className="self-center text-[10px] text-slate-400">#{index + 1}</span>
                </div>
              </div>
            ))}
          </div>

          <button
            type="button"
            disabled={!siteId || !enforceMaxCameras(siteId)}
            onClick={() => {
              if (!siteId || !enforceMaxCameras(siteId)) return;
              const draft = createCameraDraft(siteId, 'overview');
              setCameras((prev) => [...prev, draft]);
              setSaved(false);
            }}
            className="rounded-lg border border-dashed border-slate-300 px-4 py-2 text-sm text-slate-600 hover:bg-slate-50 disabled:opacity-50"
          >
            Добавить камеру
          </button>

          <div className="rounded-xl border border-slate-200 p-3 space-y-2">
            <div className="grid gap-2 sm:grid-cols-3">
              <div>
                <FieldLabel text="Логин камеры (необязательно)" hint="Логин для поиска камер в сети и получения снимков, если он не указан в URL." />
                <input
                  type="text"
                  value={discoverLogin}
                  onChange={(e) => setDiscoverLogin(e.target.value)}
                  placeholder="admin"
                  className={inputClass}
                />
              </div>
              <div>
                <FieldLabel text="Пароль камеры (необязательно)" hint="Пароль для поиска камер в сети и получения снимков, если он не указан в URL." />
                <input
                  type="password"
                  value={discoverPassword}
                  onChange={(e) => setDiscoverPassword(e.target.value)}
                  className={inputClass}
                />
              </div>
              <div>
                <FieldLabel text="Подсеть (необязательно)" hint="Диапазон адресов для поиска камер, например 192.168.1.0/24. Пусто — текущая подсеть." />
                <input
                  type="text"
                  value={discoverSubnet}
                  onChange={(e) => setDiscoverSubnet(e.target.value)}
                  placeholder="192.168.1.0/24"
                  className={inputClass}
                />
              </div>
            </div>
            <button
              type="button"
              disabled={discoverBusy}
              onClick={handleDiscoverCameras}
              className="rounded-lg border border-blue-200 px-4 py-2 text-sm font-medium text-blue-700 hover:bg-blue-50 disabled:opacity-50"
            >
              {discoverBusy ? 'Ищу камеры в сети…' : 'Найти камеры в сети'}
            </button>
            {discoverError && (
              <p className="text-xs text-rose-600">{discoverError}</p>
            )}
            {discoveredCameras.length > 0 && visibleDiscoveredCameras.length === 0 && (
              <p className="text-xs text-slate-500">
                Все найденные камеры уже добавлены в настройки.
              </p>
            )}
            {visibleDiscoveredCameras.length > 0 && (
              <div className="space-y-1">
                <p className="text-xs text-slate-500">
                  Найдено камер: {visibleDiscoveredCameras.length}. Нажмите на камеру в списке, чтобы автоматически получить снимок с неё.
                </p>
                {visibleDiscoveredCameras.map((item) => {
                  const key = `${item.ip}|${item.source}|${item.capture_url}`;
                  const isSelected = selectedDiscoveredKey === key;
                  const preview = discoverPreview && discoverPreview.key === key ? discoverPreview : null;
                  return (
                    <div
                      key={key}
                      role="button"
                      tabIndex={0}
                      onClick={() => void handleSelectDiscoveredCamera(item)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          void handleSelectDiscoveredCamera(item);
                        }
                      }}
                      className={`cursor-pointer space-y-2 rounded-lg border px-2 py-1.5 text-xs ${
                        isSelected ? 'border-blue-300 bg-blue-50/40' : 'border-slate-200 hover:bg-slate-50'
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="min-w-0 break-all">
                          <span className="font-medium">{item.name || item.ip}</span>{' '}
                          <span className="text-slate-500">
                            [{item.source === 'onvif' ? 'ONVIF' : 'HTTP'}] {item.capture_url || 'URL снимка не определён — попробуйте указать логин и пароль'}
                          </span>
                        </span>
                        <button
                          type="button"
                          disabled={!item.capture_url || !siteId || !enforceMaxCameras(siteId)}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleAddDiscoveredCamera(item);
                          }}
                          className="rounded-lg border border-emerald-200 px-2 py-1 text-emerald-700 hover:bg-emerald-50 disabled:opacity-50"
                        >
                          Добавить
                        </button>
                      </div>
                      {isSelected && preview && (
                        <div className="overflow-hidden rounded-md border border-slate-200 bg-slate-900/90">
                          {preview.loading ? (
                            <div className="flex h-36 items-center justify-center text-xs text-slate-200">
                              Получаю снимок…
                            </div>
                          ) : preview.dataUrl || preview.path ? (
                            <img
                              src={preview.dataUrl ?? photoUrl(preview.path) ?? ''}
                              alt="Снимок найденной камеры"
                              className="max-h-64 w-full object-contain"
                            />
                          ) : (
                            <div className="flex h-24 items-center justify-center px-3 text-center text-xs text-rose-300">
                              {preview.error || 'Снимок не получен'}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      <div className={sectionCardClass('general')}>
        <div className="flex items-center gap-2 border-b border-slate-100 pb-3">
          <ScaleIcon size={18} className="text-blue-600" />
          <h3 className="text-sm font-semibold text-slate-800">Режимы взвешивания</h3>
        </div>
        <p className="text-xs text-slate-500">
          Параметры одиночного и двойного режимов. Значение тары по умолчанию 0 означает «не задано».
        </p>

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <FieldLabel text="Режим по умолчанию" hint="Режим, с которым открывается форма взвешивания: одиночное — брутто и тара за один заезд; двойное — два раздельных проезда." />
            <select
              value={settings.weighing_mode_default}
              onChange={(e) =>
                updateField('weighing_mode_default', e.target.value === 'dual' ? 'dual' : 'single')
              }
              className={inputClass}
            >
              <option value="single">Одиночное</option>
              <option value="dual">Двойное</option>
            </select>
          </div>
          <div className="sm:col-span-2">
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={settings.stable_mode}
                onChange={(e) => updateField('stable_mode', e.target.checked)}
              />
              <span className="inline-flex items-center gap-1 text-sm text-slate-700">
                Разрешить фиксацию при нестабильном весе
                <HintIcon hint="Позволяет зафиксировать вес, даже если весы ещё не выдали признак стабильности. Применяйте с осторожностью." />
              </span>
            </label>
          </div>
          <div>
            <FieldLabel text="Порог тары, кг" hint="Граница автоопределения фазы: показание не больше порога считается тарой, больше — брутто." />
            <input
              type="number"
              min={0}
              value={settings.tara_threshold}
              onChange={(e) => updateField('tara_threshold', Number(e.target.value))}
              className={inputClass}
            />
          </div>
          <div>
            <FieldLabel text="Макс. интервал между проходами, ч" hint="Допустимый интервал между взвешиванием брутто и тарой. При превышении показывается предупреждение (сохранение не блокируется); 0 — не проверять." />
            <input
              type="number"
              min={0}
              value={settings.max_time_between}
              onChange={(e) => updateField('max_time_between', Number(e.target.value))}
              className={inputClass}
            />
          </div>
          <div className="sm:col-span-2">
            <FieldLabel text="Тара по умолчанию, кг" hint="Тара, подставляемая в одиночном режиме. 0 — не задана (автоподстановка не выполняется)." />
            <input
              type="number"
              min={0}
              value={settings.tara_default}
              onChange={(e) => updateField('tara_default', Number(e.target.value))}
              className={inputClass}
            />
            <p className="mt-1 text-xs text-slate-500">
              0 = не задано (автоподстановка в одиночном режиме не выполняется).
            </p>
          </div>
          <div>
            <FieldLabel text="Режим ввода водителя" hint="Как выбирать ФИО водителя: только по истории автомобиля, из всего справочника или свободным вводом." />
            <select
              value={settings.driver_input_mode}
              onChange={(e) =>
                updateField('driver_input_mode', e.target.value as DriverInputMode)
              }
              className={inputClass}
            >
              {(Object.keys(DRIVER_INPUT_MODE_LABELS) as DriverInputMode[]).map((mode) => (
                <option key={mode} value={mode}>
                  {DRIVER_INPUT_MODE_LABELS[mode]}
                </option>
              ))}
            </select>
          </div>
          <div>
            <FieldLabel text="Причина ручного ввода веса" hint="Показывать и требовать ли поле «Причина ручного ввода веса» при ручном вводе показания." />
            <select
              value={settings.manual_weight_reason_mode}
              onChange={(e) =>
                updateField(
                  'manual_weight_reason_mode',
                  e.target.value as ManualWeightReasonMode,
                )
              }
              className={inputClass}
            >
              {(Object.keys(MANUAL_WEIGHT_REASON_MODE_LABELS) as ManualWeightReasonMode[]).map(
                (mode) => (
                  <option key={mode} value={mode}>
                    {MANUAL_WEIGHT_REASON_MODE_LABELS[mode]}
                  </option>
                ),
              )}
            </select>
          </div>
          <div>
            <FieldLabel text="Модель весов активного комплекта" hint="Модель весов активного комплекта (основные или резервные). Синхронизируется с профилем комплекта." />
            <select
              value={settings.scale_device_id}
              onChange={(e) => {
                const id = e.target.value as ScaleDeviceId;
                updateField('scale_device_id', id);
                const ctx = getActiveScaleContext();
                if (ctx.scale_role === 'primary') {
                  setPrimaryScale((prev) =>
                    prev
                      ? {
                          ...prev,
                          adapter_id: id,
                          name: SCALE_DEVICES[id].name,
                          connection: connectionFromDevice(id),
                        }
                      : prev,
                  );
                } else {
                  setSpareScale((prev) =>
                    prev
                      ? {
                          ...prev,
                          adapter_id: id,
                          connection: connectionFromDevice(id),
                        }
                      : prev,
                  );
                }
              }}
              className={inputClass}
            >
              {ADAPTER_LIST.map((device) => (
                <option key={device.id} value={device.id}>
                  {device.name}
                </option>
              ))}
            </select>
            <p className="mt-1 text-xs text-slate-500">
              Синхронизируется с профилем активного комплекта (основные/резервные).
            </p>
          </div>
        </div>
      </div>

      <div className={sectionCardClass('general')}>
        <div className="flex items-center gap-2 border-b border-slate-100 pb-3">
          <Printer size={18} className="text-blue-600" />
          <h3 className="text-sm font-semibold text-slate-800">Макет печати</h3>
        </div>

        <div className="space-y-3">
          {LAYOUT_OPTIONS.map((layout) => (
            <label
              key={layout}
              className={`flex cursor-pointer items-start gap-3 rounded-xl border p-4 transition ${
                settings.print_layout === layout
                  ? 'border-blue-500 bg-blue-50/50 ring-1 ring-blue-500/30'
                  : 'border-slate-200 hover:border-slate-300 hover:bg-slate-50'
              }`}
            >
              <input
                type="radio"
                name="print_layout"
                value={layout}
                checked={settings.print_layout === layout}
                onChange={() => updateField('print_layout', layout)}
                className="mt-1"
              />
              <div>
                <div className="text-sm font-semibold text-slate-800">
                  {PRINT_LAYOUT_LABELS[layout]}
                </div>
                <div className="text-xs text-slate-500 mt-0.5">
                  {layout === 'act'
                    ? 'Классический акт с полными реквизитами, НДС и двумя экземплярами на листе.'
                    : 'Талон по образцу: шапка организации, таблица взвешиваний, три экземпляра на листе.'}
                </div>
              </div>
            </label>
          ))}
        </div>
      </div>

      <div className={sectionCardClass('integrations')}>
        <div className="flex items-center gap-2 border-b border-slate-100 pb-3">
          <Radio size={18} className="text-indigo-600" />
          <h3 className="text-sm font-semibold text-slate-800">Интеграция с РЭО</h3>
        </div>
        <p className="text-xs text-slate-500">
          Параметры подключения к сервису РЭО и виды груза для массовой отправки из журнала.
        </p>

        <label className="flex items-center gap-2 cursor-pointer">
          <input
            type="checkbox"
            checked={settings.reo_enabled}
            onChange={(e) => updateField('reo_enabled', e.target.checked)}
            className="rounded border-slate-300"
          />
          <span className="inline-flex items-center gap-1 text-sm text-slate-700">
            Включить интеграцию с РЭО
            <HintIcon hint="Включает отправку завершённых взвешиваний в РЭО из журнала." />
          </span>
        </label>

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <FieldLabel text="URL сервиса РЭО" hint="Адрес API сервиса РЭО, куда отправляются завершённые взвешивания." />
            <input
              type="url"
              value={settings.reo_object_url}
              onChange={(e) => updateField('reo_object_url', e.target.value)}
              placeholder="https://..."
              className={inputClass}
            />
          </div>
          <div>
            <FieldLabel text="Идентификатор объекта" hint="Идентификатор объекта размещения отходов в системе РЭО." />
            <input
              type="text"
              value={settings.reo_object_id}
              onChange={(e) => updateField('reo_object_id', e.target.value)}
              className={inputClass}
            />
          </div>
          <div>
            <FieldLabel text="Ключ доступа" hint="Ключ (токен) доступа к API РЭО." />
            <input
              type="password"
              value={settings.reo_access_key}
              onChange={(e) => updateField('reo_access_key', e.target.value)}
              className={inputClass}
            />
          </div>
        </div>

        <div>
          <FieldLabel text="Виды груза для отправки в РЭО" hint="Из журнала в РЭО отправляются только завершённые записи с отмеченными видами груза." />
          <p className="text-xs text-slate-500 mb-2">
            В журнале отправляются только завершённые записи с выбранным видом груза.
          </p>
          <MultiSelectDropdown
            options={cargoOptions}
            selected={settings.reo_cargo_names}
            onChange={handleReoCargoChange}
            placeholder="Выберите виды груза"
            emptyMessage="Справочник грузов пуст. Добавьте грузы в разделе «Справочники»."
          />
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={handleTestReo}
            disabled={reoTesting}
            className="rounded-lg border border-indigo-300 bg-indigo-50 px-4 py-2 text-sm font-semibold text-indigo-700 transition hover:bg-indigo-100 disabled:opacity-50"
          >
            {reoTesting ? 'Проверка...' : 'Проверка РЭО'}
          </button>
          {reoTestMessage && (
            <span className={`flex items-center gap-1.5 text-sm ${reoTestMessage.type === 'success' ? 'text-emerald-600' : 'text-red-600'}`}>
              {reoTestMessage.type === 'error' && <AlertCircle size={16} />}
              {reoTestMessage.type === 'success' && <CheckCircle2 size={16} />}
              {reoTestMessage.text}
            </span>
          )}
        </div>
      </div>

      <div className={sectionCardClass('integrations')}>
        <div className="flex items-center gap-2 border-b border-slate-100 pb-3">
          <Database size={18} className="text-blue-600" />
          <h3 className="text-sm font-semibold text-slate-800">База Vescom (Firebird)</h3>
        </div>

        <label className="flex items-center gap-2 cursor-pointer">
          <input
            type="checkbox"
            checked={settings.vescom_enabled}
            onChange={(e) => updateField('vescom_enabled', e.target.checked)}
            className="rounded border-slate-300"
          />
          <span className="inline-flex items-center gap-1 text-sm text-slate-700">
            Включить импорт из Vescom
            <HintIcon hint="Добавляет раздел «Импорт Vescom» в верхнее меню и импорт взвешиваний из базы Vescom." />
          </span>
        </label>

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <FieldLabel text="Путь к базе данных" hint="Путь к файлу базы Firebird Vescom (.gdb или .fdb)." />
            <div className="flex gap-2">
              <input
                type="text"
                value={settings.vescom_db_path}
                onChange={(e) => updateField('vescom_db_path', e.target.value)}
                placeholder="C:\\Path\\To\\VESCOM.GDB"
                className={inputClass}
              />
              <button
                type="button"
                onClick={() => setPathPicker('vescom')}
                className="shrink-0 rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-semibold text-slate-700 transition hover:bg-slate-50"
              >
                Обзор...
              </button>
            </div>
          </div>
          <div>
            <FieldLabel text="Пользователь Firebird" hint="Пользователь Firebird для подключения к базе (обычно SYSDBA)." />
            <input
              type="text"
              value={settings.vescom_db_user}
              onChange={(e) => updateField('vescom_db_user', e.target.value)}
              className={inputClass}
            />
          </div>
          <div>
            <FieldLabel text="Пароль Firebird" hint="Пароль пользователя Firebird." />
            <input
              type="password"
              value={settings.vescom_db_password}
              onChange={(e) => updateField('vescom_db_password', e.target.value)}
              className={inputClass}
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={handleTestVescom}
            disabled={vescomTesting || vescomImportingDict}
            className="rounded-lg border border-blue-300 bg-blue-50 px-4 py-2 text-sm font-semibold text-blue-700 transition hover:bg-blue-100 disabled:opacity-50"
          >
            {vescomTesting ? 'Проверка...' : 'Проверка Vescom'}
          </button>
          <button
            type="button"
            onClick={() => void handleImportVescomDictionaries()}
            disabled={vescomTesting || vescomImportingDict}
            className="rounded-lg border border-emerald-300 bg-emerald-50 px-4 py-2 text-sm font-semibold text-emerald-700 transition hover:bg-emerald-100 disabled:opacity-50"
          >
            {vescomImportingDict ? 'Импорт...' : 'Импорт справочников'}
          </button>
          {vescomTestMessage && (
            <span className={`flex items-center gap-1.5 text-sm ${vescomTestMessage.type === 'success' ? 'text-emerald-600' : 'text-red-600'}`}>
              {vescomTestMessage.type === 'error' && <AlertCircle size={16} />}
              {vescomTestMessage.type === 'success' && <CheckCircle2 size={16} />}
              {vescomTestMessage.text}
            </span>
          )}
        </div>
      </div>

      <div className={sectionCardClass('integrations')}>
        <div className="flex items-center gap-2 border-b border-slate-100 pb-3">
          <ScaleIcon size={18} className="text-violet-600" />
          <h3 className="text-sm font-semibold text-slate-800">База Metra (TWeights.db)</h3>
        </div>

        <label className="flex items-center gap-2 cursor-pointer">
          <input
            type="checkbox"
            checked={settings.metra_enabled}
            onChange={(e) => updateField('metra_enabled', e.target.checked)}
            className="rounded border-slate-300"
          />
          <span className="inline-flex items-center gap-1 text-sm text-slate-700">
            Включить импорт из Metra
            <HintIcon hint="Добавляет раздел «Импорт Metra» в верхнее меню и импорт взвешиваний из базы Metra." />
          </span>
        </label>

        <div>
          <FieldLabel text="Каталог базы Metra" hint="Папка, в которой находится файл базы TWeights.db." />
          <div className="flex gap-2">
            <input
              type="text"
              value={settings.metra_db_path}
              onChange={(e) => updateField('metra_db_path', e.target.value)}
              placeholder="C:\\Path\\To\\Metra"
              className={inputClass}
            />
            <button
              type="button"
              onClick={() => setPathPicker('metra')}
              className="shrink-0 rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-semibold text-slate-700 transition hover:bg-slate-50"
            >
              Обзор...
            </button>
          </div>
          <p className="mt-1 text-xs text-slate-500">Выберите каталог, в котором лежит файл <code>TWeights.db</code>.</p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={handleTestMetra}
            disabled={metraTesting || metraImportingDict}
            className="rounded-lg border border-violet-300 bg-violet-50 px-4 py-2 text-sm font-semibold text-violet-700 transition hover:bg-violet-100 disabled:opacity-50"
          >
            {metraTesting ? 'Проверка...' : 'Проверка Metra'}
          </button>
          <button
            type="button"
            onClick={() => void handleImportMetraDictionaries()}
            disabled={metraTesting || metraImportingDict}
            className="rounded-lg border border-emerald-300 bg-emerald-50 px-4 py-2 text-sm font-semibold text-emerald-700 transition hover:bg-emerald-100 disabled:opacity-50"
          >
            {metraImportingDict ? 'Импорт...' : 'Импорт справочников'}
          </button>
          {metraTestMessage && (
            <span className={`flex items-center gap-1.5 text-sm ${metraTestMessage.type === 'success' ? 'text-emerald-600' : 'text-red-600'}`}>
              {metraTestMessage.type === 'error' && <AlertCircle size={16} />}
              {metraTestMessage.type === 'success' && <CheckCircle2 size={16} />}
              {metraTestMessage.text}
            </span>
          )}
        </div>
      </div>

      <div className={sectionCardClass('integrations')}>
        <div className="flex items-center gap-2 border-b border-slate-100 pb-3">
          <Server size={18} className="text-teal-600" />
          <h3 className="text-sm font-semibold text-slate-800">База WA («Весы Авто»)</h3>
        </div>

        <label className="flex items-center gap-2 cursor-pointer">
          <input
            type="checkbox"
            checked={settings.wa_enabled}
            onChange={(e) => updateField('wa_enabled', e.target.checked)}
            className="rounded border-slate-300"
          />
          <span className="inline-flex items-center gap-1 text-sm text-slate-700">
            Включить импорт из WA
            <HintIcon hint="Добавляет раздел «Импорт WA» в верхнее меню и импорт взвешиваний из базы «Весы Авто»." />
          </span>
        </label>

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <FieldLabel text="Каталог или файл базы WA" hint="Папка или файл базы Firebird «Весы Авто» (VESYEVENT.GDB или *.fdb)." />
            <div className="flex gap-2">
              <input
                type="text"
                value={settings.wa_db_path}
                onChange={(e) => updateField('wa_db_path', e.target.value)}
                placeholder="C:\\Program Files (x86)\\WA"
                className={inputClass}
              />
              <button
                type="button"
                onClick={() => setPathPicker('wa')}
                className="shrink-0 rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-semibold text-slate-700 transition hover:bg-slate-50"
              >
                Обзор...
              </button>
            </div>
            <p className="mt-1 text-xs text-slate-500">
              Обычно <code>C:\Program Files (x86)\WA</code>. Ищется файл <code>VESYEVENT.GDB</code> / <code>*.fdb</code> в каталоге или в подпапке <code>DataBase</code>.
            </p>
          </div>
          <div>
            <FieldLabel text="Пользователь Firebird" hint="Пользователь Firebird для подключения к базе (обычно SYSDBA)." />
            <input
              type="text"
              value={settings.wa_db_user}
              onChange={(e) => updateField('wa_db_user', e.target.value)}
              className={inputClass}
            />
          </div>
          <div>
            <FieldLabel text="Пароль Firebird" hint="Пароль пользователя Firebird." />
            <input
              type="password"
              value={settings.wa_db_password}
              onChange={(e) => updateField('wa_db_password', e.target.value)}
              className={inputClass}
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={() => void handleTestWa()}
            disabled={waTesting || waImportingDict}
            className="rounded-lg border border-teal-300 bg-teal-50 px-4 py-2 text-sm font-semibold text-teal-700 transition hover:bg-teal-100 disabled:opacity-50"
          >
            {waTesting ? 'Проверка...' : 'Проверка WA'}
          </button>
          <button
            type="button"
            onClick={() => void handleImportWaDictionaries()}
            disabled={waTesting || waImportingDict}
            className="rounded-lg border border-emerald-300 bg-emerald-50 px-4 py-2 text-sm font-semibold text-emerald-700 transition hover:bg-emerald-100 disabled:opacity-50"
          >
            {waImportingDict ? 'Импорт...' : 'Импорт справочников'}
          </button>
          {waTestMessage && (
            <span className={`flex items-center gap-1.5 text-sm ${waTestMessage.type === 'success' ? 'text-emerald-600' : 'text-red-600'}`}>
              {waTestMessage.type === 'error' && <AlertCircle size={16} />}
              {waTestMessage.type === 'success' && <CheckCircle2 size={16} />}
              {waTestMessage.text}
            </span>
          )}
        </div>
      </div>

      <div className={sectionCardClass('data')}>
        <div className="flex items-center gap-2 border-b border-slate-100 pb-3">
          <CalendarRange size={18} className="text-slate-600" />
          <h3 className="text-sm font-semibold text-slate-800">Год и архив</h3>
        </div>
        <p className="text-xs text-slate-500">
          Рабочие данные хранятся в годовом файле <code>BD/weighing-ГГГГ.db</code>. Смена года — операция администратора: автозакрытие открытых тикетов, бэкап и перенос справочников.
        </p>
        {rotatePreview && (
          <div className="rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600 space-y-1">
            <div><span className="font-medium">Активный год:</span> {rotatePreview.active_year}</div>
            <div><span className="font-medium">Открытых тикетов:</span> {rotatePreview.open_count}</div>
            <div><span className="font-medium">Ожидают РЭО:</span> {rotatePreview.reo_pending_count}</div>
            {rotatePreview.active_year < new Date().getFullYear() && (
              <div className="text-amber-700 font-medium">
                Наступил новый календарный год — рекомендуется выполнить ротацию.
              </div>
            )}
          </div>
        )}
        {isAdmin && rotatePreview && (
          <div className="flex flex-wrap items-end gap-3">
            <label className="text-xs text-slate-500">
              <span className="inline-flex items-center gap-1" title="Год, на который выполняется ротация: открытые тикеты автозакрываются, создаётся новая база года, справочники переносятся.">
                Новый год
                <HelpCircle size={13} className="shrink-0 text-slate-400" aria-hidden="true" />
              </span>
              <input
                type="number"
                value={rotateTarget}
                onChange={(e) => setRotateTarget(e.target.value)}
                className="mt-1 block w-28 rounded-lg border border-slate-300 px-3 py-2 text-sm"
              />
            </label>
            <button
              type="button"
              disabled={rotateBusy}
              onClick={() => void handleYearRotate()}
              className="rounded-lg bg-slate-800 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-700 disabled:opacity-50"
            >
              {rotateBusy ? 'Ротация...' : 'Сменить год'}
            </button>
          </div>
        )}
        {!isAdmin && (
          <p className="text-xs text-slate-500">Ротацию года может выполнить только администратор.</p>
        )}
        {rotateMessage && (
          <div className={`text-sm ${rotateMessage.type === 'error' ? 'text-red-600' : rotateMessage.type === 'success' ? 'text-emerald-600' : 'text-slate-600'}`}>
            {rotateMessage.text}
          </div>
        )}
        {lastAutoClosed.length > 0 && (
          <div className="rounded-lg border border-slate-200 px-3 py-2 text-xs text-slate-600 max-h-40 overflow-y-auto">
            <div className="font-medium mb-1">Автозакрытые при последней ротации:</div>
            <ul className="space-y-0.5">
              {lastAutoClosed.map((item) => (
                <li key={item.id}>
                  №{item.ticket_number ?? '—'} · {item.vehicle_number || '—'} · тара:{' '}
                  {item.tare_source}
                  {item.tare_weight != null ? ` (${item.tare_weight})` : ''}
                  {item.attention ? ' · требует внимания' : ''}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>

      <div className={sectionCardClass('data')}>
        <div className="flex items-center gap-2 border-b border-slate-100 pb-3">
          <FolderOpen size={18} className="text-slate-600" />
          <h3 className="text-sm font-semibold text-slate-800">Данные и резервное копирование</h3>
        </div>
        <p className="text-xs text-slate-500">
          Настройки сохраняются в <code>config.ini</code>, журнал и справочники — в годовой SQLite-базе <code>BD/weighing-ГГГГ.db</code> рядом с приложением. Резервная копия — файл <code>.ini</code>.
        </p>
        {storagePaths && (
          <div className="rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600 space-y-1">
            <div><span className="font-medium">Конфиг:</span> {storagePaths.config_file}</div>
            <div><span className="font-medium">База:</span> {storagePaths.database_file}</div>
            {storagePaths.active_year && (
              <div><span className="font-medium">Активный год:</span> {storagePaths.active_year}</div>
            )}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={handleExportBackup}
            disabled={backupBusy}
            className="flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-semibold text-slate-700 transition hover:bg-slate-50 disabled:opacity-50"
          >
            <Download size={16} /> Экспорт
          </button>
          <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-semibold text-slate-700 transition hover:bg-slate-50 disabled:opacity-50">
            <Upload size={16} /> Импорт
            <input
              type="file"
              accept=".ini,text/plain,application/json,.json"
              className="hidden"
              disabled={backupBusy}
              onChange={handleImportBackup}
            />
          </label>
          <button
            type="button"
            onClick={handleClearDictionaries}
            disabled={backupBusy || dictClearBusy}
            className="flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-4 py-2 text-sm font-semibold text-red-700 transition hover:bg-red-100 disabled:opacity-50"
          >
            <Trash2 size={16} /> Очистить справочники
          </button>
          {backupMessage && (
            <span className={`flex items-center gap-1.5 text-sm ${backupMessage.type === 'success' ? 'text-emerald-600' : 'text-red-600'}`}>
              {backupMessage.type === 'error' && <AlertCircle size={16} />}
              {backupMessage.type === 'success' && <CheckCircle2 size={16} />}
              {backupMessage.text}
            </span>
          )}
          {dictClearMessage && (
            <span className={`flex items-center gap-1.5 text-sm ${dictClearMessage.type === 'success' ? 'text-emerald-600' : 'text-red-600'}`}>
              {dictClearMessage.type === 'error' && <AlertCircle size={16} />}
              {dictClearMessage.type === 'success' && <CheckCircle2 size={16} />}
              {dictClearMessage.text}
            </span>
          )}
        </div>
      </div>

      <PathBrowserModal
        open={pathPicker === 'vescom'}
        mode="file"
        title="Выбор файла базы Vescom"
        extensions={['.fdb', '.gdb']}
        initialPath={settings.vescom_db_path}
        onClose={() => setPathPicker(null)}
        onSelect={(path) => {
          updateField('vescom_db_path', path);
          setPathPicker(null);
        }}
      />

      <PathBrowserModal
        open={pathPicker === 'metra'}
        mode="directory"
        title="Выбор каталога базы Metra"
        initialPath={settings.metra_db_path}
        onClose={() => setPathPicker(null)}
        onSelect={(path) => {
          updateField('metra_db_path', path);
          setPathPicker(null);
        }}
      />

      <PathBrowserModal
        open={pathPicker === 'wa'}
        mode="directory"
        title="Выбор каталога базы WA"
        initialPath={settings.wa_db_path}
        onClose={() => setPathPicker(null)}
        onSelect={(path) => {
          updateField('wa_db_path', path);
          setPathPicker(null);
        }}
      />

      {wizardDirection && (
        <SpareSwitchWizard
          direction={wizardDirection}
          onCancel={() => setWizardDirection(null)}
          onDone={() => {
            setWizardDirection(null);
            reloadSiteState();
            setSiteMessage('Комплект переключён.');
          }}
        />
      )}

      <div className="flex items-center gap-3">
        <button
          onClick={handleSave}
          className="flex items-center gap-2 rounded-xl bg-blue-600 px-6 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-blue-500"
        >
          <Save size={16} /> Сохранить настройки
        </button>
        {saved && (
          <span className="flex items-center gap-1.5 text-sm text-emerald-600">
            <CheckCircle2 size={16} /> Сохранено
          </span>
        )}
        {settingsError && (
          <span className="flex items-center gap-1.5 text-sm text-red-600">
            <AlertCircle size={16} /> {settingsError}
          </span>
        )}
      </div>
    </div>
  );
}
