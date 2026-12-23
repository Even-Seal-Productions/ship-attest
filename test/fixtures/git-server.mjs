/**
 * Copyright (c) 2026 Alan Seales, Even Seal Productions
 * MIT License: see LICENSE.
 */
// A private git host for the tests: git's own HTTP backend behind the check GitHub makes of a job token.
// Run: node git-server.mjs <folder of repos> <token> <log>. Prints its port. Each request is logged as "<status> <path>".
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';

const [root, token, log] = process.argv.slice(2);
const wanted = `basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
createServer((req, res) => {
  const { pathname, search } = new URL(req.url, 'http://localhost');
  const allowed = req.headers.authorization === wanted;
  appendFileSync(log, `${allowed ? 200 : 401} ${pathname}\n`);
  if (!allowed) { res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="private"' }).end(); return; }
  const cgi = spawn('git', ['http-backend'], {
    env: {
      PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: '1', REQUEST_METHOD: req.method, PATH_INFO: pathname,
      QUERY_STRING: search.slice(1), CONTENT_TYPE: req.headers['content-type'] ?? '',
      HTTP_CONTENT_ENCODING: req.headers['content-encoding'] ?? '', GIT_PROTOCOL: req.headers['git-protocol'] ?? '',
    },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  req.pipe(cgi.stdin);
  cgi.stdin.on('error', () => {});
  const parts = [];
  cgi.stdout.on('data', (d) => parts.push(d));
  cgi.on('close', () => {
    const all = Buffer.concat(parts);
    const end = all.indexOf('\r\n\r\n');
    const headers = all.subarray(0, end).toString().split('\r\n').map((l) => l.split(/: (.*)/).slice(0, 2));
    const status = headers.find(([k]) => k === 'Status');
    res.writeHead(status ? Number.parseInt(status[1], 10) : 200, Object.fromEntries(headers.filter((h) => h !== status)));
    res.end(all.subarray(end + 4));
  });
}).listen(0, '127.0.0.1', function ready() { console.log(this.address().port); });
