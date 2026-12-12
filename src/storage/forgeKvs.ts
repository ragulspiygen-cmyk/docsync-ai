import { kvs } from '@forge/kvs';
import type { KeyValueStore } from './kv';

/** Forge KVS adapter. Requires the storage:app scope. */
export const forgeStore: KeyValueStore = {
  get: <T>(key: string) => kvs.get<T>(key),

  async set<T>(key: string, value: T, ttlDays?: number) {
    await kvs.set(key, value, ttlDays ? { ttl: { value: ttlDays, unit: 'DAYS' } } : undefined);
  },

  async setIfAbsent<T>(key: string, value: T, ttlSeconds?: number) {
    try {
      await kvs.set(key, value, {
        keyPolicy: 'FAIL_IF_EXISTS',
        ...(ttlSeconds ? { ttl: { value: ttlSeconds, unit: 'SECONDS' as const } } : {}),
      });
      return true;
    } catch (err) {
      // FAIL_IF_EXISTS rejects when the key is present. Confirm that is the
      // reason before reporting "exists", so real storage errors still surface.
      if ((await kvs.get(key)) !== undefined) return false;
      throw err;
    }
  },

  delete: (key: string) => kvs.delete(key),
};
