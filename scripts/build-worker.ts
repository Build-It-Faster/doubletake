import { builtAssets as _type } from '../src/worker/assets';
const assets: typeof _type = {};
const mime: Record<string, string> = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8' };
const pages = await Promise.all(['index.html', 'record.html'].map(name => Bun.file('dist/' + name).text()));
const versionedAssets = new Set([...pages.join('\n').matchAll(/\.\/((?:app|record)\.[a-f0-9]{16}\.js|style\.[a-f0-9]{16}\.css)/g)].map(match => match[1]!));
for (const name of ['index.html', 'record.html', 'app.js', 'record.js', 'style.css', 'sw.js', 'pcm-worklet.js', 'mic-meter-worklet.js', ...versionedAssets]) {
  const data = new Uint8Array(await Bun.file(`dist/${name}`).arrayBuffer());
  assets[`/${name === 'index.html' ? '' : name}`] = { body: Buffer.from(data).toString('base64'), type: mime[name.split('.').at(-1)!], etag: `"${new Bun.CryptoHasher('sha256').update(data).digest('hex')}"` };
}
const result = await Bun.build({ entrypoints: ['src/worker/index.ts'], outdir: '.worker-build', target: 'browser', minify: true, external: ['cloudflare:workers', 'node:*'], plugins: [{ name: 'embedded-ui', setup(build) {
  build.onLoad({ filter: /\/src\/worker\/assets\.ts$/ }, () => ({ contents: `export const builtAssets = ${JSON.stringify(assets)}`, loader: 'js' }));
} }] });
if (!result.success) throw new AggregateError(result.logs, 'Worker build failed');
console.log('Built Worker with embedded UI for OpenTofu deployment.');
