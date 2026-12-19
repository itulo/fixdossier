'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');

test('action.yml wires artifact_name into upload-artifact and aligns max_pages with src/index.js', () => {
  const actionYml = fs.readFileSync(path.join(ROOT, 'action.yml'), 'utf8');
  const indexJs = fs.readFileSync(path.join(ROOT, 'src/index.js'), 'utf8');

  assert.match(actionYml, /artifact_name:.*default:\s*'security-record'/);
  assert.match(actionYml, /uses:\s*actions\/upload-artifact@v4[\s\S]*?name:\s*\$\{\{\s*inputs\.artifact_name\s*\|\|\s*'security-record'\s*\}\}/);

  const actionMaxPages = actionYml.match(/max_pages:.*default:\s*'(\d+)'/);
  const indexMaxPages = indexJs.match(/arg\('max_pages',\s*'(\d+)'\)/);
  assert.ok(actionMaxPages, 'action.yml should declare max_pages default');
  assert.ok(indexMaxPages, 'src/index.js should declare max_pages default');
  assert.strictEqual(actionMaxPages[1], '10');
  assert.strictEqual(indexMaxPages[1], actionMaxPages[1]);
});

test('src/index.js entrypoint runs with zero git checkout, uses max_pages default 10, writes outputs and surfaces gaps', async () => {
  let commitPagesSeen = 0;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const page = Number(u.searchParams.get('page') || '1');
    res.setHeader('content-type', 'application/json');

    if (u.pathname.endsWith('/releases')) {
      res.end(JSON.stringify([{ tag_name: 'v1.0.0', published_at: '2026-06-01T00:00:00Z', html_url: 'https://example.test/r1' }]));
      return;
    }
    if (u.pathname.endsWith('/tags')) {
      res.end(JSON.stringify([{ name: 'v1.0.0', commit: { sha: '1111111111111111111111111111111111111111' } }]));
      return;
    }
    if (u.pathname.endsWith('/pulls')) {
      res.end(JSON.stringify([]));
      return;
    }
    if (u.pathname.endsWith('/security-advisories')) {
      res.statusCode = 403;
      res.end(JSON.stringify({ message: 'Forbidden' }));
      return;
    }
    if (u.pathname.endsWith('/commits')) {
      commitPagesSeen++;
      // Serve 7 pages to verify default max_pages is 10 (old default 5 would truncate here)
      if (page < 7) {
        const nextUrl = `http://127.0.0.1:${server.address().port}${u.pathname}?per_page=100&page=${page + 1}`;
        res.setHeader('link', `<${nextUrl}>; rel="next"`);
      }
      const items = page === 7
        ? [{
            sha: '1111111111111111111111111111111111111111',
            html_url: 'https://example.test/c7',
            author: { login: 'alice' },
            commit: { message: 'fix: prevent SSRF (CVE-2026-9999)', committer: { date: '2026-05-15T00:00:00Z' } },
          }]
        : [];
      res.end(JSON.stringify(items));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ message: 'Not Found' }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fixdossier-smoke-'));
  const ghOutput = path.join(tmpDir, 'github_output.txt');
  const outDir = path.join(tmpDir, 'artifacts');

  try {
    // Run in tmpDir (no .git directory — proves zero-checkout artifact mode works)
    assert.strictEqual(fs.existsSync(path.join(tmpDir, '.git')), false);
    const proc = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(ROOT, 'src/index.js')], {
        cwd: tmpDir,
        env: {
          PATH: process.env.PATH,
          GITHUB_API_URL: `http://127.0.0.1:${port}`,
          GITHUB_REPOSITORY: 'acme/widget',
          GITHUB_OUTPUT: ghOutput,
          INPUT_TOKEN: 'test-token',
          INPUT_OUTPUT_DIR: outDir,
          INPUT_SUPPORT_PERIOD_MONTHS: '24',
          INPUT_CONTACT: 'security@acme.test',
        },
      });
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error('smoke test child timed out after 10s'));
      }, 10_000);
      child.stdout.on('data', (c) => { stdout += c; });
      child.stderr.on('data', (c) => { stderr += c; });
      child.on('error', (err) => { clearTimeout(timer); reject(err); });
      child.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
    });

    assert.strictEqual(proc.status, 0, `expected exit 0, got ${proc.status}: ${proc.stderr}`);
    assert.strictEqual(commitPagesSeen, 7, 'default max_pages should fetch all 7 pages without truncating at 5');

    const mdPath = path.join(outDir, 'SECURITY-RECORD.md');
    const jsonPath = path.join(outDir, 'security-record.json');
    const supportPath = path.join(outDir, 'SUPPORT.md');
    assert.ok(fs.existsSync(mdPath));
    assert.ok(fs.existsSync(jsonPath));
    assert.ok(fs.existsSync(supportPath));

    const rec = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    assert.strictEqual(rec.schema, 'fixdossier/v1');
    assert.strictEqual(rec.security_fixes.length, 1);
    assert.strictEqual(rec.security_fixes[0].release, 'v1.0.0');
    assert.strictEqual(rec.security_fixes[0].mapping, 'tag commit match');
    assert.strictEqual(rec.gaps.length, 1);

    const md = fs.readFileSync(mdPath, 'utf8');
    assert.match(md, /Incomplete record \(1 gap\)/);
    assert.match(md, /CVE-2026-9999/);

    const outputs = fs.readFileSync(ghOutput, 'utf8');
    assert.match(outputs, /fix_count=1/);
    assert.match(outputs, /gap_count=1/);
    assert.match(outputs, /record_file=.*SECURITY-RECORD\.md/);
  } finally {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
