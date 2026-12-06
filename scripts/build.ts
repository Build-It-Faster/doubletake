import { mkdir, copyFile } from 'node:fs/promises';
await mkdir('dist', { recursive: true });
const result = await Bun.build({ entrypoints: ['src/client/app.ts', 'src/client/record.ts'], outdir: 'dist', target: 'browser', minify: true, sourcemap: 'external' });
if (!result.success) throw new AggregateError(result.logs, 'Browser build failed');
await Promise.all(['index.html', 'pcm-worklet.js', 'mic-meter-worklet.js'].map(name => copyFile(`src/client/${name}`, `dist/${name}`)));
const css = Bun.spawn(['bun', 'node_modules/@tailwindcss/cli/dist/index.mjs', '-i', 'src/client/style.css', '-o', 'dist/style.css', '--minify'], { stdout: 'inherit', stderr: 'inherit' });
if (await css.exited !== 0) throw new Error('Tailwind build failed');
console.log('Built browser app and Tailwind CSS into dist/');

// A previous worker may still control open tabs. New filenames bypass its
// cache-first entries on refresh without force-activating during capture.
const fingerprint = async (name: string) => {
  const hash = new Bun.CryptoHasher('sha256').update(await Bun.file(`dist/${name}`).arrayBuffer()).digest('hex').slice(0, 16);
  const versioned = name.replace('.', `.${hash}.`);
  await copyFile(`dist/${name}`, `dist/${versioned}`);
  return versioned;
};
const appAsset = await fingerprint('app.js'), styleAsset = await fingerprint('style.css'), recordAsset = await fingerprint('record.js');
await Bun.write('dist/index.html', (await Bun.file('src/client/index.html').text()).replace('./app.js', `./${appAsset}`).replace('./style.css', `./${styleAsset}`));

const version = new Bun.CryptoHasher('sha256');
await Bun.write('dist/record.html', (await Bun.file('src/client/record.html').text()).replace('./record.js', `./${recordAsset}`).replace('./style.css', `./${styleAsset}`));
for (const name of ['app.js', 'index.html', 'record.js', 'record.html', 'style.css', 'pcm-worklet.js', 'mic-meter-worklet.js']) version.update(await Bun.file(`dist/${name}`).arrayBuffer());
await Bun.write('dist/sw.js', (await Bun.file('src/client/sw.js').text()).replace('__BUILD_VERSION__', version.digest('hex').slice(0, 16)).replace('__APP_ASSET__', appAsset).replace('__RECORD_ASSET__', recordAsset).replace('__STYLE_ASSET__', styleAsset));

await Bun.write('dist/.nojekyll', '');
