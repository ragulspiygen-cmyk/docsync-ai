/** Local stand-in for @forge/kvs. In memory: links, drafts and history are gone when the server stops. */
import { MemoryStore } from '../src/storage/kv';

export const store = new MemoryStore();
export const kvs = {
  get: <T>(key: string) => store.get<T>(key),
  delete: (key: string) => store.delete(key),
  async set(key: string, value: unknown, options?: { keyPolicy?: string }) {
    if (options?.keyPolicy !== 'FAIL_IF_EXISTS') return store.set(key, value);
    if (!(await store.setIfAbsent(key, value))) throw new Error('KEY_ALREADY_EXISTS');
  },
};
