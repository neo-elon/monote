const { chromium } = require('playwright');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const manuscript = { id: 'local-test', title: '보존 검증 원고', chapters: [{ id: 'ch-test', title: '첫 장', content: '원고 보존 확인' }], updatedAt: '2026-10-14T00:00:00Z', createdAt: '2026-10-14T00:00:00Z', coverColor: 'charcoal' };
async function waitForQueue(page, count) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (await page.evaluate(async expected => {
      const count = await getOutboxCount();
      return count === expected && !isOfflineSyncing && pendingSaveProject === null;
    }, count)) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error('Timed out waiting for settled queue count ' + count);
}
async function main() {
  const server = http.createServer((req, res) => {
    const file = path.join(process.cwd(), decodeURIComponent(req.url.split('?')[0] === '/' ? '/index.html' : req.url.split('?')[0]));
    if (!file.startsWith(process.cwd() + path.sep)) { res.writeHead(403).end(); return; }
    try { res.setHeader('Content-Type', file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html'); res.end(fs.readFileSync(file)); }
    catch { res.writeHead(404).end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let browser;
  try {
    browser = await chromium.launch({ headless: true, ...(process.env.MONOTE_BROWSER_CHANNEL ? { channel: process.env.MONOTE_BROWSER_CHANNEL } : {}) });
    const base = 'http://127.0.0.1:' + server.address().port;
    const signedInScenarios = ['signed-in', 'server-error', 'connection-error', 'offline'];
    for (const scenario of ['desktop', 'mobile', 'missing-sdk', 'legacy-apis', ...signedInScenarios, 'cancelled']) {
      const context = await browser.newContext({ viewport: scenario === 'mobile' ? { width: 412, height: 915 } : { width: 1000, height: 750 } });
      await context.addInitScript(({ manuscript, scenario }) => {
        localStorage.setItem('monote-projects', JSON.stringify([manuscript]));
        if (scenario === 'legacy-apis') { window.AbortController = undefined; window.globalThis = undefined; Object.fromEntries = undefined; }
        if (['signed-in', 'server-error', 'connection-error', 'offline'].includes(scenario)) {
          localStorage.setItem('sb-opucvfqiavvcujtzwzvz-auth-token', JSON.stringify({
            access_token: 'test-access-token', refresh_token: 'test-refresh-token', token_type: 'bearer',
            expires_at: Math.floor(Date.now()/1000) + 3600,
            user: { id: 'test-user', email: 'test@example.com', user_metadata: { pen_name: '검증 작가' } }
          }));
        }
      }, { manuscript, scenario });
      await context.route(/fonts\.(googleapis|gstatic)\.com/, route => route.abort());
      let oauthURL;
      const probeRequests = [], savedWorks = [];
      let saveMode = 'ok';
      await context.route('https://opucvfqiavvcujtzwzvz.supabase.co/**', route => {
        const request = route.request();
        if (request.method() === 'HEAD' && new URL(request.url()).pathname === '/') {
          probeRequests.push(request.url());
          // Any accidental reintroduction of the root probe fails the assertion below.
          return route.fulfill({ status: 404, body: '' });
        }
        if (request.method() === 'POST' && request.url().includes('/rest/v1/open_projects')) {
          const data = request.postDataJSON();
          if (data.id === manuscript.id) {
            if (saveMode === 'server-error') return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ message: 'Test service unavailable' }) });
            if (saveMode === 'connection-error') return route.abort('connectionfailed');
            savedWorks.push(data);
          }
        }
        if (route.request().url().includes('/auth/v1/authorize')) {
          oauthURL = route.request().url();
          return route.fulfill({ contentType: 'text/html', body: '<h1>OAuth navigation captured</h1>' });
        }
        return route.fulfill({ contentType: 'application/json', body: '[]' });
      });
      if (scenario === 'missing-sdk') await context.route('**/vendor/supabase.js', route => route.abort());
      const page = await context.newPage();
      page.setDefaultTimeout(15000);
      const errors = [], dialogs = [];
      page.on('pageerror', error => errors.push(error.message));
      page.on('dialog', async dialog => { dialogs.push(dialog.message()); await dialog.accept(); });
      await page.goto(base + (scenario === 'cancelled' ? '/#error=access_denied' : '/'));
      await page.waitForFunction(() => document.querySelector('#google-login-btn') || document.querySelector('#auth-container').textContent === 'G');
      await page.waitForFunction(() => document.body.textContent.includes('보존 검증 원고'));
      assert.deepEqual(errors, [], scenario);
      const saved = JSON.parse(await page.evaluate(() => localStorage.getItem('monote-projects')));
      assert.equal(saved.find(p => p.id === 'local-test').chapters[0].content, manuscript.chapters[0].content);
      if (signedInScenarios.includes(scenario)) {
        assert.equal(await page.locator('#auth-container').textContent(), 'G');
        await page.evaluate(() => {
          window.authChangesDuringInput = 0;
          new MutationObserver(() => { window.authChangesDuringInput++; })
            .observe(document.getElementById('auth-container'), { childList: true, subtree: true, attributes: true, characterData: true });
          openProject('local-test');
        });
        const synopsis = '테스트 작품: 시놉시스 저장 및 동기화 검증';
        const ideas = '테스트 작품: 아이디어 저장 및 동기화 검증';
        saveMode = scenario;
        if (scenario === 'offline') await context.setOffline(true);
        await page.locator('#project-synopsis').fill(synopsis);
        await page.waitForFunction(expected => JSON.parse(localStorage.getItem('monote-projects')).find(p => p.id === 'local-test').synopsis === expected, synopsis);
        if (scenario !== 'signed-in') {
          const expected = { 'server-error': '서버 오류 · 재시도 대기', 'connection-error': '연결 오류 · 재시도 대기', offline: '오프라인 · 재시도 대기' }[scenario];
          await page.waitForFunction(text => document.querySelector('#cloud-sync-status .sync-text').textContent === text, expected);
          assert.equal(await page.evaluate(() => getOutboxCount()), 1);
          await page.locator('#project-ideas').fill(ideas);
          await waitForQueue(page, 2);
          assert.equal(await page.locator('#cloud-sync-status .sync-text').textContent(), expected);
          assert.equal(savedWorks.length, 0);
          assert.equal(await page.evaluate(() => getOldestOutboxItem().then(item => item.payload.synopsis)), synopsis);
          // Recovery must drain the existing queue automatically, without a new edit.
          saveMode = 'ok';
          if (scenario === 'offline') await context.setOffline(false);
          await waitForQueue(page, 0);
          assert.ok(savedWorks.some(work => work.synopsis === synopsis && work.ideas === ideas));
          console.log('PASS ' + scenario + ': failure classified, two saves retained, automatic retry recovered');
        }
        await page.waitForFunction(() => document.querySelector('#cloud-sync-status .sync-text').textContent === '동기화 완료');
        // Wait for a real queue drain, not the initial status left over from loading.
        await page.waitForFunction(() => !isOfflineSyncing && pendingSaveProject === null && window.pendingSyncCount === 0);
        assert.ok(savedWorks.some(work => work.synopsis === synopsis));
        await page.locator('#project-ideas').fill(ideas);
        await page.waitForFunction(expected => JSON.parse(localStorage.getItem('monote-projects')).find(p => p.id === 'local-test').ideas === expected, ideas);
        await page.waitForFunction(() => !isOfflineSyncing && pendingSaveProject === null && window.pendingSyncCount === 0);
        assert.ok(savedWorks.some(work => work.synopsis === synopsis && work.ideas === ideas));
        assert.equal(probeRequests.length, 0, 'no root HEAD probe during saving or retries');
        assert.equal(await page.locator('#auth-container').textContent(), 'G');
        assert.equal(await page.locator('#auth-container img, #auth-container image').count(), 0);
        assert.equal(await page.evaluate(() => window.authChangesDuringInput), 0);
        assert.deepEqual(errors, []);
        assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('monote-projects')).find(p => p.id === 'local-test').chapters[0].content), manuscript.chapters[0].content);
        console.log('PASS synopsis/ideas: local persistence and mocked cloud payloads match; no HEAD probes; G and manuscript unchanged');
      } else if (scenario === 'missing-sdk') {
        await page.locator('#cloud-sync-status').click();
        assert.ok(dialogs.some(value => value.includes('지원 브라우저')));
      } else if (scenario === 'cancelled') {
        assert.ok(dialogs.some(value => value.includes('취소')));
        assert.equal(new URL(page.url()).hash, '');
      } else {
        await page.locator('#cloud-sync-status').click();
        await page.waitForURL('**/auth/v1/authorize**');
        assert.equal(new URL(oauthURL).searchParams.get('provider'), 'google');
        assert.equal(new URL(oauthURL).searchParams.get('redirect_to'), base + '/');
      }
      console.log('PASS ' + scenario + ': no page errors, local manuscript preserved');
      await context.close();
    }
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
}
main().catch(err => { console.error(err); process.exitCode = 1; });
