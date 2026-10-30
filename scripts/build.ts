import { mkdir, copyFile } from 'node:fs/promises';
await mkdir('dist', { recursive: true });
const result = await Bun.build({ entrypoints: ['src/client/app.ts'], outdir: 'dist', target: 'browser', minify: true, sourcemap: 'external' });
if (!result.success) throw new AggregateError(result.logs, 'Browser build failed');
await Promise.all(['index.html', 'style.css', 'pcm-worklet.js'].map(name => copyFile(`src/client/${name}`, `dist/${name}`)));
console.log('Built browser app into dist/');
