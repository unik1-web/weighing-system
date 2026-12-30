import { apiGet, apiPost } from '../api';
import type { ScaleAdapterId, ScaleConnectionProfile, ScaleReading, ScaleTransportKind } from './types';

export interface ScaleContextResponse {
  success: boolean;
  site_id: string;
  scale_id: string;
  scale_role: string;
  adapter_id: ScaleAdapterId;
  connection: ScaleConnectionProfile;
  transport: ScaleTransportKind;
}

export interface ScaleStatusResponse {
  success: boolean;
  connected: boolean;
  adapter_id: ScaleAdapterId | null;
  scale_id: string | null;
  transport: ScaleTransportKind | null;
  last_reading: ScaleReading | null;
  error: string | null;
}

export interface ScaleReadingResponse {
  success: boolean;
  reading: ScaleReading | null;
  connected: boolean;
  bytes_received?: number;
  last_raw_line?: string | null;
  error?: string | null;
}

export interface SerialPortInfo {
  device: string;
  description: string;
  hwid: string;
}

export interface SerialDriverInfo {
  friendly_name?: string;
  manufacturer?: string;
  driver_key?: string;
  service?: string;
  name?: string;
  provider?: string;
  version?: string;
  date?: string;
  inf?: string;
}

export interface SerialDriverCheckResponse {
  success: boolean;
  port: string;
  found: boolean;
  device: SerialPortInfo | null;
  driver: SerialDriverInfo | null;
  is_ch340: boolean;
  driver_present: boolean;
  busy_by_app: boolean;
  supported: boolean;
  ok: boolean;
  message: string;
}

export async function fetchSerialPorts(): Promise<SerialPortInfo[]> {
  const res = await apiGet<{ success: boolean; ports: SerialPortInfo[] }>('/api/scales/serial-ports');
  return res.ports ?? [];
}

export async function checkSerialDriver(port: string): Promise<SerialDriverCheckResponse> {
  return apiGet<SerialDriverCheckResponse>('/api/scales/check-driver', { port });
}

export async function fetchScaleContext(): Promise<ScaleContextResponse> {
  return apiGet<ScaleContextResponse>('/api/scales/context');
}

export async function fetchScaleStatus(): Promise<ScaleStatusResponse> {
  return apiGet<ScaleStatusResponse>('/api/scales/status');
}

export async function connectBackendScale(overrides?: {
  host?: string;
  tcpPort?: number;
  serialPath?: string;
  oleProgId?: string;
  oleDeviceId?: number;
}): Promise<{ success: boolean; connected: boolean; adapter_id: ScaleAdapterId; transport: ScaleTransportKind }> {
  return apiPost('/api/scales/connect', overrides ?? {});
}

export async function disconnectBackendScale(): Promise<{ success: boolean; connected: boolean }> {
  return apiPost('/api/scales/disconnect', {});
}

export async function fetchScaleReading(): Promise<ScaleReadingResponse> {
  return apiGet<ScaleReadingResponse>('/api/scales/reading');
}
