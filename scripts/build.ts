import { mkdir, copyFile } from 'node:fs/promises';
await mkdir('dist', { recursive: true });
const result = await Bun.build({ entrypoints: ['src/client/app.ts'], outdir: 'dist', target: 'browser', minify: true, sourcemap: 'external' });
if (!result.success) throw new AggregateError(result.logs, 'Browser build failed');
await Promise.all(['index.html', 'style.css', 'pcm-worklet.js'].map(name => copyFile(`src/client/${name}`, `dist/${name}`)));
console.log('Built browser app into dist/');

const version = new Bun.CryptoHasher('sha256');
for (const name of ['app.js', 'index.html', 'style.css', 'pcm-worklet.js']) version.update(await Bun.file(`dist/${name}`).arrayBuffer());
await Bun.write('dist/sw.js', (await Bun.file('src/client/sw.js').text()).replace('__BUILD_VERSION__', version.digest('hex').slice(0, 16)));
