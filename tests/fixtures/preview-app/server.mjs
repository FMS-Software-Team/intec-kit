import http from 'node:http';

const port = Number(process.env.PORT || 3000);
const commit = process.env.COMMIT_SHA || 'fixture';
const imageDigest = process.env.IMAGE_DIGEST || 'fixture';
const builtAt = process.env.BUILT_AT || new Date().toISOString();

const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/healthz') {
    const body = JSON.stringify({ commit, imageDigest, builtAt });
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(body);
    return;
  }

  if (url === '/' || url === '/index.html') {
    const html = `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8" /><title>Intec Preview Fixture</title></head>
  <body>
    <main>
      <h1 data-testid="preview-title">Intec Preview Fixture</h1>
      <p data-testid="preview-commit">${commit}</p>
    </main>
  </body>
</html>`;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ error: 'not found' }));
});

server.listen(port, '0.0.0.0', () => {
  console.log(`preview-app listening on ${port}`);
});
