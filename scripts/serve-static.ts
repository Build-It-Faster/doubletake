// A static development server. No auth, provider keys, or application API.
const port = Number(process.env.PORT || 3000);
const hostname = process.env.HOST || '127.0.0.1';
const assets = new Set(['index.html', 'record.html', 'app.js', 'record.js', 'style.css', 'sw.js', 'pcm-worklet.js', 'mic-meter-worklet.js']);
Bun.serve({ hostname, port, async fetch(request) {
  const path = new URL(request.url).pathname;
  const name = path === '/' ? 'index.html' : path.slice(1);
  if (!['GET', 'HEAD'].includes(request.method)) return new Response('Method not allowed', { status: 405 });
  if (!assets.has(name) && !/^(?:(?:app|record)\.[a-f0-9]{16}\.js|style\.[a-f0-9]{16}\.css)$/.test(name)) return new Response('Not found', { status: 404 });
  const file = Bun.file('dist/' + name);
  if (!await file.exists()) return new Response('Run bun run build first.', { status: 503 });
  return new Response(request.method === 'HEAD' ? null : file, { headers: { 'Cache-Control': 'no-cache', 'Referrer-Policy': 'no-referrer' } });
} });
console.log(`Static client: http://${hostname}:${port}`);
