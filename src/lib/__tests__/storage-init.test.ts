import { beforeEach, describe, expect, it } from 'vitest';
import { UserStorage, ProfileStorage, initializeStorage } from '../storage';

function installLocalStorage(): void {
  const store = new Map<string, string>();
  const localStorageMock = {
    getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
    setItem: (key: string, value: string) => {
      store.set(key, String(value));
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    clear: () => {
      store.clear();
    },
    key: (index: number) => Array.from(store.keys())[index] ?? null,
    get length() {
      return store.size;
    },
  };
  Object.defineProperty(globalThis, 'localStorage', {
    value: localStorageMock,
    configurable: true,
  });
}

installLocalStorage();

beforeEach(() => {
  localStorage.clear();
});

describe('initializeStorage default admin', () => {
  it('creates admin/admin123 on a completely fresh storage', () => {
    initializeStorage();
    const user = UserStorage.validatePassword('admin', 'admin123');
    expect(user).not.toBeNull();
    const profile = ProfileStorage.getProfile(user!.id);
    expect(profile?.role).toBe('admin');
  });

  it('creates admin/admin123 when only app_settings was loaded from config.ini', () => {
    // loadStorageFromServer() sets app_settings from config.ini before initializeStorage().
    localStorage.setItem('app_settings', JSON.stringify({ active_year: '2026' }));
    initializeStorage();
    const user = UserStorage.validatePassword('admin', 'admin123');
    expect(user).not.toBeNull();
    expect(UserStorage.getAllUsers()).toHaveLength(1);
  });

  it('does not add a default admin when users already exist', () => {
    UserStorage.createUser('operator', 'secret', 'Оператор');
    localStorage.setItem('app_settings', JSON.stringify({ active_year: '2026' }));
    initializeStorage();
    expect(UserStorage.validatePassword('operator', 'secret')).not.toBeNull();
    expect(UserStorage.validatePassword('admin', 'admin123')).toBeNull();
    expect(UserStorage.getAllUsers()).toHaveLength(1);
  });
});
