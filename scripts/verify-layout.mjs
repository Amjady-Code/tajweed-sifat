#!/usr/bin/env node
/**
 * Automated Layout, Overflow, SVG Bounds & Script Syntax Verifier.
 * Zero external dependencies — uses Node built-ins + headless Chrome via CDP.
 *
 * Usage:
 *   node scripts/verify-layout.mjs
 *   node scripts/verify-layout.mjs --screenshots /tmp/tajweed-shots
 */

import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const INDEX_PATH = path.join(REPO_ROOT, 'index.html');

const args = process.argv.slice(2);
const shotsFlagIdx = args.indexOf('--screenshots');
const SCREENSHOTS_DIR = shotsFlagIdx !== -1 && args[shotsFlagIdx + 1]
  ? path.resolve(args[shotsFlagIdx + 1])
  : null;

const VIEWPORTS = [
  { name: 'desktop', width: 1360, height: 1200, mobile: false },
  { name: 'tablet', width: 768, height: 1024, mobile: false },
  { name: 'mobile', width: 375, height: 812, mobile: true }
];

const TABS = ['mindmap', 'relations', 'tester'];
const THEMES = ['light', 'dark'];

function findChromeBinary() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser'
  ].filter(Boolean);

  for (const bin of candidates) {
    if (fs.existsSync(bin)) return bin;
  }

  for (const cmd of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']) {
    try {
      const resolved = execFileSync('which', [cmd], { encoding: 'utf8' }).trim();
      if (resolved) return resolved;
    } catch {
      // continue
    }
  }
  throw new Error('Could not find Chrome/Chromium binary. Set CHROME_PATH env var.');
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function startStaticServer(rootDir) {
  const mimeTypes = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.woff2': 'font/woff2'
  };

  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const cleanUrl = (req.url || '/').split('?')[0];
      const relPath = cleanUrl === '/' ? 'index.html' : cleanUrl.replace(/^\/+/, '');
      const fullPath = path.resolve(rootDir, relPath);
      if (!fullPath.startsWith(rootDir) || !fs.existsSync(fullPath)) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      const ext = path.extname(fullPath);
      res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'application/octet-stream' });
      fs.createReadStream(fullPath).pipe(res);
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, url: `http://127.0.0.1:${port}/index.html` });
    });
  });
}

function verifyInlineScriptSyntax(htmlPath) {
  const html = fs.readFileSync(htmlPath, 'utf8');
  const scriptBlocks = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  if (scriptBlocks.length === 0) {
    throw new Error('No inline <script> blocks found in index.html');
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tajweed-syntax-'));
  try {
    scriptBlocks.forEach((match, idx) => {
      const tmpFile = path.join(tmpDir, `script_${idx}.js`);
      fs.writeFileSync(tmpFile, match[1], 'utf8');
      execFileSync(process.execPath, ['--check', tmpFile], { stdio: 'pipe' });
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  console.log(`✓ Inline script syntax verified (${scriptBlocks.length} blocks)`);
}

async function connectCDP(port) {
  let wsUrl = null;
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      const targets = await res.json();
      const page = targets.find((t) => t.type === 'page');
      if (page?.webSocketDebuggerUrl) {
        wsUrl = page.webSocketDebuggerUrl;
        break;
      }
    } catch {
      // wait for Chrome startup
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  if (!wsUrl) throw new Error('Timed out waiting for Chrome DevTools target');

  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });

  let nextId = 0;
  const pending = new Map();
  const exceptions = [];

  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.method === 'Runtime.exceptionThrown') {
      exceptions.push(msg.params?.exceptionDetails?.text || 'Runtime exception');
      return;
    }
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    }
  };

  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });

  return { ws, send, exceptions };
}

async function runAudit() {
  verifyInlineScriptSyntax(INDEX_PATH);

  const chromeBin = findChromeBinary();
  const cdpPort = await getFreePort();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tajweed-chrome-'));
  const { server, url } = await startStaticServer(REPO_ROOT);

  if (SCREENSHOTS_DIR) {
    fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });
  }

  const chromeFlags = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--hide-scrollbars',
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${profileDir}`,
    'about:blank'
  ];
  if (process.platform === 'linux') {
    chromeFlags.push('--no-sandbox', '--disable-dev-shm-usage');
  }

  const chrome = spawn(chromeBin, chromeFlags, { stdio: 'ignore' });
  const failures = [];

  try {
    const { ws, send, exceptions } = await connectCDP(cdpPort);

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Emulation.setDeviceMetricsOverride', {
      width: 1360,
      height: 1200,
      deviceScaleFactor: 1.5,
      mobile: false
    });
    await send('Page.navigate', { url });

    // Wait for Tailwind CSS & Cairo fonts to finish loading
    const readiness = await send('Runtime.evaluate', {
      awaitPromise: true,
      returnByValue: true,
      expression: `(async () => {
        const deadline = Date.now() + 12000;
        while (Date.now() < deadline) {
          const header = document.querySelector('header');
          if (header && parseFloat(getComputedStyle(header).borderTopLeftRadius) > 0) break;
          await new Promise(r => setTimeout(r, 100));
        }
        if (document.fonts && document.fonts.ready) await document.fonts.ready;
        await new Promise(r => setTimeout(r, 250));
        return {
          tailwindReady: parseFloat(getComputedStyle(document.querySelector('header')).borderTopLeftRadius) > 0,
          loadedFonts: Array.from(document.fonts).filter(f => f.status === 'loaded').map(f => f.family + ':' + f.weight)
        };
      })()`
    });

    const readyInfo = readiness.result.value;
    if (!readyInfo?.tailwindReady) {
      failures.push('Tailwind CSS did not finish applying styles within timeout.');
    }
    console.log(`✓ Page ready | Tailwind: ${readyInfo?.tailwindReady} | Loaded font faces: ${readyInfo?.loadedFonts?.length ?? 0}`);

    for (const theme of THEMES) {
      await send('Runtime.evaluate', {
        returnByValue: true,
        expression: `(() => {
          document.documentElement.classList.toggle('dark', ${theme === 'dark'});
          window.dispatchEvent(new Event('resize'));
        })()`
      });

      for (const vp of VIEWPORTS) {
        await send('Emulation.setDeviceMetricsOverride', {
          width: vp.width,
          height: vp.height,
          deviceScaleFactor: 1.5,
          mobile: vp.mobile
        });
        await new Promise((r) => setTimeout(r, 120));

        for (const tab of TABS) {
          const evalRes = await send('Runtime.evaluate', {
            awaitPromise: true,
            returnByValue: true,
            expression: `(async () => {
              const btn = document.querySelector('[data-tab="${tab}"]');
              if (!btn) return { error: 'Missing tab button ${tab}' };
              btn.click();
              await new Promise(r => setTimeout(r, 100));

              const checkCurrentDom = (contextLabel) => {
                const issues = [];
                const docOverflow = document.documentElement.scrollWidth - window.innerWidth;
                if (docOverflow > 1) {
                  issues.push({ type: 'page-overflow', context: contextLabel, overflowPx: docOverflow });
                }

                // 1. Check HTML element scrollWidth overflow outside deliberate horizontal scrollers
                document.querySelectorAll('#tab-${tab} *, header *').forEach((el) => {
                  const st = getComputedStyle(el);
                  if (st.display === 'none' || st.visibility === 'hidden') return;
                  if (el.closest('.overflow-x-auto')) return;
                  if (el.tagName === 'svg' || el.closest('svg')) return;
                  const diff = el.scrollWidth - el.clientWidth;
                  if (diff > 2 && st.overflowX !== 'auto' && st.overflowX !== 'scroll') {
                    issues.push({
                      type: 'html-overflow',
                      context: contextLabel,
                      tag: el.tagName,
                      text: (el.textContent || '').trim().slice(0, 60),
                      overflowPx: diff
                    });
                  }
                });

                // 2. Check child bounding boxes inside nested diagram & card containers
                document.querySelectorAll('#tab-${tab} .diagram-outer, #tab-${tab} .diagram-inner, #tab-${tab} .branch-leaf-card, #tab-${tab} .branch-meta-card').forEach((box) => {
                  const st = getComputedStyle(box);
                  if (st.display === 'none') return;
                  const br = box.getBoundingClientRect();
                  if (br.width === 0) return;
                  box.querySelectorAll(':scope > *').forEach((child) => {
                    const cr = child.getBoundingClientRect();
                    if (cr.width === 0) return;
                    const leftOut = br.left - cr.left;
                    const rightOut = cr.right - br.right;
                    if (leftOut > 1.5 || rightOut > 1.5) {
                      issues.push({
                        type: 'box-child-overflow',
                        context: contextLabel,
                        text: (child.textContent || '').trim().slice(0, 60),
                        leftOut: Math.round(leftOut * 10) / 10,
                        rightOut: Math.round(rightOut * 10) / 10
                      });
                    }
                  });
                });

                // 3. Future-proofing: ensure no SVG <text> overflows its enclosing <rect> or viewBox
                document.querySelectorAll('#tab-${tab} svg').forEach((svg, sIdx) => {
                  if (svg.id === 'mindmap-svg') return;
                  const vb = svg.viewBox?.baseVal;
                  const rects = Array.from(svg.querySelectorAll('rect')).map((r, ri) => ({
                    ri,
                    x: +r.getAttribute('x'),
                    y: +r.getAttribute('y'),
                    w: +r.getAttribute('width'),
                    h: +r.getAttribute('height')
                  }));
                  svg.querySelectorAll('text').forEach((t) => {
                    const b = t.getBBox();
                    const enc = rects
                      .filter((r) => b.y >= r.y - 2 && (b.y + b.height) <= (r.y + r.h + 2))
                      .sort((a, b) => a.w - b.w)[0]
                      || { ri: -1, x: 0, y: 0, w: vb?.width || 0, h: vb?.height || 0 };
                    const minPad = Math.min(b.x - enc.x, (enc.x + enc.w) - (b.x + b.width));
                    if (minPad < 8) {
                      issues.push({
                        type: 'svg-text-overflow',
                        context: contextLabel,
                        svgIndex: sIdx,
                        text: t.textContent.trim(),
                        textWidth: Math.round(b.width * 10) / 10,
                        rectWidth: enc.w,
                        minPad: Math.round(minPad * 10) / 10
                      });
                    }
                  });
                });

                return issues;
              };

              let allIssues = checkCurrentDom('${theme}/${vp.name}/${tab}');

              // On tester tab, verify every single one of the 29 letters
              if ('${tab}' === 'tester' && '${theme}' === 'light' && ('${vp.name}' === 'mobile' || '${vp.name}' === 'desktop')) {
                const letterBtns = Array.from(document.querySelectorAll('#letter-grid button'));
                if (letterBtns.length !== 29) {
                  allIssues.push({ type: 'letter-count', expected: 29, actual: letterBtns.length });
                }
                for (const lb of letterBtns) {
                  lb.click();
                  allIssues = allIssues.concat(checkCurrentDom('${theme}/${vp.name}/tester:' + lb.textContent));
                }
              }

              return { issues: allIssues };
            })()`
          });

          const tabResult = evalRes.result.value;
          if (tabResult?.error) {
            failures.push(tabResult.error);
          } else if (tabResult?.issues?.length) {
            failures.push(...tabResult.issues.map((i) => JSON.stringify(i)));
          }

          if (SCREENSHOTS_DIR && tab === 'relations' && ((theme === 'light' && (vp.name === 'desktop' || vp.name === 'mobile')) || (theme === 'dark' && vp.name === 'desktop'))) {
            const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
            const shotFile = path.join(SCREENSHOTS_DIR, `relations_${theme}_${vp.name}.png`);
            fs.writeFileSync(shotFile, Buffer.from(shot.data, 'base64'));
          }
        }
      }
    }

    if (exceptions.length > 0) {
      failures.push(`Uncaught page exceptions: ${exceptions.join('; ')}`);
    }

    ws.close();
  } finally {
    if (!chrome.killed && chrome.exitCode === null) {
      const exited = new Promise((resolve) => chrome.once('exit', resolve));
      chrome.kill('SIGTERM');
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 1500))]);
    }
    server.close();
    try {
      fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // ignore OS temp cleanup races after browser exit
    }
  }

  if (failures.length > 0) {
    console.error(`\n✗ Layout verification FAILED with ${failures.length} issue(s):`);
    for (const f of failures) console.error('  -', f);
    process.exit(1);
  }

  console.log('✓ All layout, overflow, SVG bounds, theme, and 29-letter checks PASSED across desktop (1360px), tablet (768px), and mobile (375px).');
}

runAudit().catch((err) => {
  console.error('✗ Verification crashed:', err);
  process.exit(1);
});
