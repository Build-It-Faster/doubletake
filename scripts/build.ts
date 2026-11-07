import { mkdir, copyFile } from 'node:fs/promises';
await mkdir('dist', { recursive: true });
const result = await Bun.build({ entrypoints: ['src/client/app.ts'], outdir: 'dist', target: 'browser', minify: true, sourcemap: 'external' });
if (!result.success) throw new AggregateError(result.logs, 'Browser build failed');
await Promise.all(['index.html', 'pcm-worklet.js', 'mic-meter-worklet.js'].map(name => copyFile(`src/client/${name}`, `dist/${name}`)));
const css = Bun.spawn(['bun', 'node_modules/@tailwindcss/cli/dist/index.mjs', '-i', 'src/client/style.css', '-o', 'dist/style.css', '--minify'], { stdout: 'inherit', stderr: 'inherit' });
if (await css.exited !== 0) throw new Error('Tailwind build failed');
console.log('Built browser app and Tailwind CSS into dist/');

const version = new Bun.CryptoHasher('sha256');
for (const name of ['app.js', 'index.html', 'style.css', 'pcm-worklet.js', 'mic-meter-worklet.js']) version.update(await Bun.file(`dist/${name}`).arrayBuffer());
await Bun.write('dist/sw.js', (await Bun.file('src/client/sw.js').text()).replace('__BUILD_VERSION__', version.digest('hex').slice(0, 16)));

await Bun.write('dist/.nojekyll', '');
