import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as store from '../app/remote/device-store.mjs';
assert.equal(await readFile(new URL('../app/remote/device-store.mjs', import.meta.url), 'utf8'), await readFile(new URL('../relay-server/device-store.mjs', import.meta.url), 'utf8'));
const record = { deviceId: '12345678-1234-1234-1234-123456789abc', token: 'a'.repeat(32), secret: 'b'.repeat(32) };
let tests = 0;
const original = globalThis.indexedDB;
try {
  for (const operation of ['writeDevice', 'clearDevice', 'readDevice']) {
    for (const outcome of ['complete', 'abort', 'error', 'request-error']) {
      let transaction, request, closed = 0;
      globalThis.indexedDB = { open() {
        const open = {};
        queueMicrotask(() => {
          open.result = { close(){ closed++; }, transaction() {
            transaction = { objectStore: () => Object.fromEntries(['get', 'put', 'delete'].map(name => [name, () => (request = {})])) };
            return transaction;
          }};
          open.onsuccess();
        });
        return open;
      }};
      let settled = false;
      const task = store[operation](record).then(value => { settled = true; return { value }; }, error => { settled = true; return { error }; });
      await new Promise(resolve => setImmediate(resolve));
      request.result = operation === 'readDevice' ? record : 'current';
      request.onsuccess();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(settled, false, `${operation}: request success is not transaction commit`);
      assert.equal(closed, 0, 'database stays open until transaction settles');
      if (outcome === 'complete') transaction.oncomplete();
      else if (outcome === 'abort') transaction.onabort();
      else if (outcome === 'error') { transaction.error = new Error('transaction failed'); transaction.onerror(); }
      else { request.error = new Error('request failed'); request.onerror(); }
      const result = await task;
      if (outcome === 'complete') {
        assert.equal(result.error, undefined);
        assert.deepEqual(result.value, operation === 'clearDevice' ? undefined : record);
      } else if (operation === 'readDevice') assert.equal(result.value, null);
      else assert.ok(result.error instanceof Error);
      assert.equal(closed, 1);
      console.log(`ok ${operation}: request success then ${outcome}`); tests++;
    }
  }
} finally { if (original === undefined) delete globalThis.indexedDB; else globalThis.indexedDB = original; }
console.log(`${tests}/${tests} passed; device-store mirrors identical`);
