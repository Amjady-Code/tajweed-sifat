#!/usr/bin/env node
/**
 * Multi-Page Automated Layout, Overflow, Link, SVG Bounds & Script Syntax Verifier.
 * Auto-discovers every *.html file in the repository and every [data-tab] on each page.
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

const THEMES = ['light', 'dark'];
const IGNORED_DIRS = new Set(['.git', '.github', 'node_modules', 'scripts']);

function discoverHtmlPages(dir, relPrefix = '') {
  const pages = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      pages.push(...discoverHtmlPages(path.join(dir, entry.name), path.join(relPrefix, entry.name)));
    } else if (entry.isFile() && entry.name.endsWith('.html')) {
      pages.push(path.join(relPrefix, entry.name).split(path.sep).join('/'));
    }
  }
  return pages.sort((a, b) => (a === 'index.html' ? -1 : b === 'index.html' ? 1 : a.localeCompare(b)));
}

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
      const stat = fs.statSync(fullPath);
      const target = stat.isDirectory() ? path.join(fullPath, 'index.html') : fullPath;
      if (!fs.existsSync(target)) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      const ext = path.extname(target);
      res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'application/octet-stream' });
      fs.createReadStream(target).pipe(res);
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

function verifyInlineScriptSyntax(pages) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tajweed-syntax-'));
  try {
    for (const relPage of pages) {
      const fullPath = path.join(REPO_ROOT, relPage);
      const html = fs.readFileSync(fullPath, 'utf8');
      const scriptBlocks = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
      scriptBlocks.forEach((match, idx) => {
        const safeName = relPage.replace(/[^a-z0-9]/gi, '_');
        const tmpFile = path.join(tmpDir, `${safeName}_${idx}.js`);
        fs.writeFileSync(tmpFile, match[1], 'utf8');
        execFileSync(process.execPath, ['--check', tmpFile], { stdio: 'pipe' });
      });
      console.log(`✓ Script syntax verified: ${relPage} (${scriptBlocks.length} inline blocks)`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function verifyInternalLinks(pages, failures) {
  for (const relPage of pages) {
    const fullPath = path.join(REPO_ROOT, relPage);
    const html = fs.readFileSync(fullPath, 'utf8');
    const hrefs = [...html.matchAll(/<a\b[^>]*\bhref="([^"]+)"/gi)].map((m) => m[1]);
    for (const href of hrefs) {
      if (/^(https?:|mailto:|tel:|#|javascript:)/i.test(href)) continue;
      const clean = href.split(/[?#]/)[0];
      const resolved = clean === './' || clean === '/' || clean === ''
        ? path.join(REPO_ROOT, 'index.html')
        : path.resolve(path.dirname(fullPath), clean);
      const target = fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()
        ? path.join(resolved, 'index.html')
        : resolved;
      if (!target.startsWith(REPO_ROOT) || !fs.existsSync(target)) {
        failures.push(`Broken internal link in ${relPage}: href="${href}"`);
      }
    }
  }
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
  const pages = discoverHtmlPages(REPO_ROOT);
  if (pages.length === 0) {
    throw new Error('No HTML pages found in repository.');
  }
  console.log(`Discovered ${pages.length} HTML page(s): ${pages.join(', ')}`);

  const failures = [];
  verifyInlineScriptSyntax(pages);
  verifyInternalLinks(pages, failures);

  const chromeBin = findChromeBinary();
  const cdpPort = await getFreePort();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tajweed-chrome-'));
  const { server, baseUrl } = await startStaticServer(REPO_ROOT);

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

  try {
    const { ws, send, exceptions } = await connectCDP(cdpPort);

    await send('Page.enable');
    await send('Runtime.enable');

    for (const relPage of pages) {
      const pageUrl = `${baseUrl}/${relPage}`;
      const exceptionsBefore = exceptions.length;

      await send('Emulation.setDeviceMetricsOverride', {
        width: 1360,
        height: 1200,
        deviceScaleFactor: 1.5,
        mobile: false
      });
      await send('Page.navigate', { url: pageUrl });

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
          const tabs = Array.from(document.querySelectorAll('[data-tab]')).map(b => b.dataset.tab);
          return {
            tailwindReady: parseFloat(getComputedStyle(document.querySelector('header') || document.body).borderTopLeftRadius) > 0,
            loadedFonts: Array.from(document.fonts).filter(f => f.status === 'loaded').map(f => f.family + ':' + f.weight),
            tabs
          };
        })()`
      });

      const readyInfo = readiness.result.value;
      if (!readyInfo?.tailwindReady) {
        failures.push(`${relPage}: Tailwind CSS did not finish applying styles within timeout.`);
      }
      const discoveredTabs = readyInfo?.tabs?.length ? readyInfo.tabs : [null];
      console.log(`✓ Loaded ${relPage} | tabs: [${discoveredTabs.filter(Boolean).join(', ') || 'none'}] | fonts: ${readyInfo?.loadedFonts?.length ?? 0}`);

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

          for (const tab of discoveredTabs) {
            const tabLabel = tab || 'main';
            const evalRes = await send('Runtime.evaluate', {
              awaitPromise: true,
              returnByValue: true,
              expression: `(async () => {
                const tabId = ${JSON.stringify(tab)};
                if (tabId) {
                  const btn = document.querySelector('[data-tab="' + tabId + '"]');
                  if (!btn) return { error: '${relPage}: Missing tab button ' + tabId };
                  btn.click();
                  await new Promise(r => setTimeout(r, 110));
                }

                const checkCurrentDom = (contextLabel) => {
                  const issues = [];
                  const docOverflow = document.documentElement.scrollWidth - window.innerWidth;
                  if (docOverflow > 1) {
                    issues.push({ type: 'page-overflow', context: contextLabel, overflowPx: docOverflow });
                  }

                  // 1. Check ALL visible HTML elements across the full page (including top nav, header, cards, footer)
                  document.querySelectorAll('body *').forEach((el) => {
                    const st = getComputedStyle(el);
                    if (st.display === 'none' || st.visibility === 'hidden') return;
                    if (el.closest('.overflow-x-auto')) return;
                    if (el.tagName === 'svg' || el.closest('svg')) return;
                    if (el.offsetParent === null && st.position !== 'fixed') return;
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

                  // 2. Check child bounding boxes inside diagram, staircase, tree & card containers
                  document.querySelectorAll('.diagram-outer, .diagram-inner, .stair-bar, .makhraj-half, .branch-leaf-card, .branch-meta-card').forEach((box) => {
                    const st = getComputedStyle(box);
                    if (st.display === 'none' || box.offsetParent === null) return;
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

                  // 3. Future-proofing: ensure no visible SVG <text> overflows its enclosing <rect>/<circle>/viewBox
                  document.querySelectorAll('svg').forEach((svg, sIdx) => {
                    if (svg.id && svg.id.includes('mindmap')) return;
                    if (svg.offsetParent === null) return;
                    const vb = svg.viewBox?.baseVal;
                    const shapes = [
                      ...Array.from(svg.querySelectorAll('rect')).map((r, ri) => ({
                        kind: 'rect',
                        idx: ri,
                        x: +r.getAttribute('x'),
                        y: +r.getAttribute('y'),
                        w: +r.getAttribute('width'),
                        h: +r.getAttribute('height')
                      })),
                      ...Array.from(svg.querySelectorAll('circle')).map((c, ci) => {
                        const cx = +c.getAttribute('cx');
                        const cy = +c.getAttribute('cy');
                        const rad = +c.getAttribute('r');
                        return { kind: 'circle', idx: ci, x: cx - rad, y: cy - rad, w: rad * 2, h: rad * 2 };
                      })
                    ];

                    svg.querySelectorAll('text').forEach((t) => {
                      const b = t.getBBox();
                      if (b.width === 0) return;
                      const tcx = b.x + b.width / 2;
                      const tcy = b.y + b.height / 2;
                      const enc = shapes
                        .filter((s) => tcx >= s.x - 4 && tcx <= s.x + s.w + 4 && tcy >= s.y - 4 && tcy <= s.y + s.h + 4)
                        .sort((a, b) => (a.w * a.h) - (b.w * b.h))[0]
                        || { kind: 'viewBox', idx: -1, x: 0, y: 0, w: vb?.width || 0, h: vb?.height || 0 };
                      const minPad = Math.min(b.x - enc.x, (enc.x + enc.w) - (b.x + b.width));
                      if (minPad < 8) {
                        issues.push({
                          type: 'svg-text-overflow',
                          context: contextLabel,
                          svgIndex: sIdx,
                          enclosing: enc.kind + '#' + enc.idx,
                          text: t.textContent.trim(),
                          textWidth: Math.round(b.width * 10) / 10,
                          boxWidth: enc.w,
                          minPad: Math.round(minPad * 10) / 10
                        });
                      }
                    });
                  });

                  return issues;
                };

                const baseCtx = '${relPage}/${theme}/${vp.name}/${tabLabel}';
                let allIssues = checkCurrentDom(baseCtx);

                // Interactive check: if a letter tester grid is visible, test every letter button
                const letterGrid = document.querySelector('#letter-grid');
                if (letterGrid && letterGrid.offsetParent !== null && '${theme}' === 'light' && ('${vp.name}' === 'mobile' || '${vp.name}' === 'desktop')) {
                  const letterBtns = Array.from(letterGrid.querySelectorAll('button'));
                  if (letterBtns.length === 0) {
                    allIssues.push({ type: 'empty-letter-grid', context: baseCtx });
                  }
                  for (const lb of letterBtns) {
                    lb.click();
                    allIssues = allIssues.concat(checkCurrentDom(baseCtx + ':letter=' + lb.textContent));
                  }
                }

                // Interactive check: if quiz options are visible, click one to verify feedback layout
                const quizOpt = document.querySelector('.quiz-opt:not(:disabled)');
                if (quizOpt && quizOpt.offsetParent !== null && '${theme}' === 'light' && '${vp.name}' === 'mobile') {
                  quizOpt.click();
                  allIssues = allIssues.concat(checkCurrentDom(baseCtx + ':quiz-answered'));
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

            if (SCREENSHOTS_DIR && ((theme === 'light' && (vp.name === 'desktop' || vp.name === 'mobile')) || (theme === 'dark' && vp.name === 'desktop'))) {
              const safePage = relPage.replace(/\.html$/, '').replace(/[^a-z0-9]/gi, '_');
              if (tabLabel === 'visual' || tabLabel === 'relations') {
                const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
                const shotFile = path.join(SCREENSHOTS_DIR, `${safePage}_${tabLabel}_${theme}_${vp.name}.png`);
                fs.writeFileSync(shotFile, Buffer.from(shot.data, 'base64'));
              }
            }
          }
        }
      }

      if (exceptions.length > exceptionsBefore) {
        failures.push(`${relPage}: Uncaught page exceptions: ${exceptions.slice(exceptionsBefore).join('; ')}`);
      }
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

  console.log(`\n✓ All checks PASSED across ${pages.length} page(s) (${pages.join(', ')}), all tabs, light/dark themes, and desktop/tablet/mobile viewports.`);
}

runAudit().catch((err) => {
  console.error('✗ Verification crashed:', err);
  process.exit(1);
});
