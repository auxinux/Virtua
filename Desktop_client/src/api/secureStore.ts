import { invoke } from "@tauri-apps/api/core";

/** Settings of this installation, plus the single session slot of 0.7. */
const ENDPOINT_KEY = "auxinux:virtua:endpoint";
const DEVICE_NAME_KEY = "auxinux:virtua:device-name";
const INSTALLATION_ID_KEY = "auxinux:virtua:installation-id";
const WEB_REFRESH_KEY = "auxinux:virtua:refresh-token:fallback";

export const isTauri = () => "__TAURI_INTERNALS__" in window || "__TAURI__" in window;

type DesktopSettingKey = "endpoint" | "deviceName" | "installationId";

async function loadNativeSetting(key: DesktopSettingKey) {
  if (!isTauri()) return null;
  return invoke<string | null>("load_desktop_setting", { key }).catch(() => null);
}

async function saveNativeSetting(key: DesktopSettingKey, value: string) {
  if (!isTauri()) return;
  await invoke("save_desktop_setting", { key, value }).catch(() => undefined);
}

export const secureStore = {
  getDeviceName() {
    return window.localStorage.getItem(DEVICE_NAME_KEY) ?? `AuxiNux Desktop ${navigator.platform || "Client"}`;
  },

  async getDeviceNameAsync() {
    const nativeValue = await loadNativeSetting("deviceName");
    if (nativeValue) {
      window.localStorage.setItem(DEVICE_NAME_KEY, nativeValue);
      return nativeValue;
    }
    return this.getDeviceName();
  },

  setDeviceName(deviceName: string) {
    window.localStorage.setItem(DEVICE_NAME_KEY, deviceName);
    void saveNativeSetting("deviceName", deviceName);
  },

  async getInstallationIdAsync() {
    const nativeValue = await loadNativeSetting("installationId");
    const known = nativeValue || window.localStorage.getItem(INSTALLATION_ID_KEY);
    const id = known || (globalThis.crypto?.randomUUID?.() ?? `desktop-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    window.localStorage.setItem(INSTALLATION_ID_KEY, id);
    if (id !== nativeValue) await saveNativeSetting("installationId", id);
    return id;
  },

  /** The server and refresh token saved by 0.7 and earlier, if any. */
  async legacySession(): Promise<{ endpoint: string; token: string } | null> {
    const endpoint = (await loadNativeSetting("endpoint")) || window.localStorage.getItem(ENDPOINT_KEY);
    if (!endpoint) return null;
    const token = (isTauri() ? await invoke<string | null>("load_refresh_token").catch(() => null) : null)
      || window.localStorage.getItem(WEB_REFRESH_KEY);
    return token ? { endpoint, token } : null;
  },

  async clearLegacySession() {
    window.localStorage.removeItem(WEB_REFRESH_KEY);
    window.localStorage.removeItem(ENDPOINT_KEY);
    if (!isTauri()) return;
    await invoke("clear_refresh_token").catch(() => undefined);
    await invoke("clear_desktop_setting", { key: "endpoint" }).catch(() => undefined);
  },
};
