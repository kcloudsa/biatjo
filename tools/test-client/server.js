/**
 * Test console server: serves the browser test client for the backend's
 * Socket.IO events and HTTP actions. No dependencies.
 *
 *   node tools/test-client/server.js
 *   env: TEST_CLIENT_PORT (default 5173), API_URL (default http://localhost:3001)
 *
 * Then open http://localhost:5173. The page loads the Socket.IO client from
 * the backend itself (<API_URL>/socket.io/socket.io.js), so the backend must
 * be running.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.TEST_CLIENT_PORT || 5173);
const API_URL = (process.env.API_URL || 'http://localhost:3001').replace(/\/$/, '');
const ROOT = __dirname;

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

http
  .createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/config.js') {
      res.writeHead(200, { 'Content-Type': TYPES['.js'], 'Cache-Control': 'no-store' });
      return res.end(`window.TEST_CLIENT_CONFIG = ${JSON.stringify({ apiUrl: API_URL })};`);
    }
    const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const full = path.join(ROOT, file);
    if (!full.startsWith(ROOT) || !['index.html', 'client.js', 'style.css'].includes(file)) {
      res.writeHead(404);
      return res.end('Not found');
    }
    fs.readFile(full, (err, data) => {
      if (err) {
        res.writeHead(500);
        return res.end(String(err));
      }
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(full)] || 'application/octet-stream' });
      res.end(data);
    });
  })
  .listen(PORT, () => {
    console.log(`Test client: http://localhost:${PORT}  (backend: ${API_URL})`);
  });
