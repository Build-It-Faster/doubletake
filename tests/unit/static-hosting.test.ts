import { test, expect } from 'bun:test';
import { runInNewContext } from 'node:vm';

test('updating a Pages project never deletes another project’s offline cache', async () => {
  const listeners: Record<string, (event: any) => void> = {}, deleted: string[] = [];
  runInNewContext(await Bun.file('src/client/sw.js').text(), {
    URL,
    self: { location: { href: 'https://example.github.io/first/sw.js', origin: 'https://example.github.io' }, addEventListener: (name: string, handler: (event: any) => void) => { listeners[name] = handler; } },
    caches: { keys: async () => ['doubletake:/first/:old', 'doubletake:/second/:old'], delete: async (key: string) => { deleted.push(key); return true; } },
  });
  let pending: Promise<void> | undefined;
  listeners.activate({ waitUntil: (task: Promise<void>) => { pending = task; } });
  await pending;
  expect(deleted).toEqual(['doubletake:/first/:old']);
});
