const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync('app-cover.js', 'utf8');
function harness({ offline = false, metadataStatus = 200, saveError, signedIn = true, empty = false } = {}) {
  const payload = { id: 'test-only', synopsis: 'original synopsis', ideas: 'original ideas', chapters: [{ content: 'original manuscript' }] };
  const queue = empty ? [] : [{ action: 'SAVE', projectId: payload.id, queueId: 1, payload }];
  const statuses = [], timers = [];
  const context = vm.createContext({
    navigator: { onLine: !offline }, console: { error() {} },
    isOfflineSyncing: false, queueRetryTimer: null, consecutiveSyncFailures: 0,
    baseRetryDelay: 1000, maxRetryDelay: 30000, pendingSaveProject: null,
    currentUser: signedIn ? { id: 'test-user' } : null,
    supabaseClient: { from: () => ({ select() { return this; }, eq() { return this; }, maybeSingle: async () => ({ data: null, status: metadataStatus, error: metadataStatus === 200 ? null : { message: 'HTTP error' } }) }) },
    updateSyncStatus: (status, message) => statuses.push({ status, message }),
    getOldestOutboxItem: async () => queue[0], deleteFromOutbox: async () => { queue.shift(); },
    saveProjectToCloud: async () => { if (context.saveError) throw context.saveError; }, saveError,
    setTimeout: (fn, delay) => { timers.push({ fn, delay }); return timers.length; }, clearTimeout() {}
  });
  vm.runInContext(source.slice(source.indexOf('function showSyncFailure('), source.indexOf('// Add saving action')), context);
  vm.runInContext(source.slice(source.indexOf('async function processOfflineQueue('), source.indexOf('// Network Online/Offline')), context);
  return { context, queue, statuses, timers, original: JSON.stringify(payload) };
}
for (const [name, options, expected] of [
  ['metadata server error', { metadataStatus: 503 }, '서버 오류'],
  ['save server error', { saveError: { httpStatus: 503 } }, '서버 오류'],
  ['save connection error', { saveError: { message: 'TypeError: Failed to fetch', httpStatus: 0 } }, '연결 오류'],
  ['offline', { offline: true }, '오프라인'],
  ['permission error', { saveError: { httpStatus: 403 } }, '인증/권한 오류']
]) test(name + ' retains queued payload and schedules retry', async () => {
  const { context, queue, statuses, timers, original } = harness(options);
  await context.processOfflineQueue();
  assert.equal(queue.length, 1);
  assert.equal(JSON.stringify(queue[0].payload), original);
  assert.ok(statuses.at(-1).message.startsWith(expected));
  assert.equal(timers.length, 1);
  assert.ok(!statuses.some(s => s.status === 'success'));
});
test('repeated connection failures continue retrying and recovery acknowledges the save', async () => {
  const { context, queue, timers, statuses } = harness({ saveError: { message: 'Failed to fetch' } });
  await context.processOfflineQueue();
  await timers[0].fn();
  // The timer intentionally launches the processor without returning a promise.
  while (context.isOfflineSyncing) await new Promise(resolve => setImmediate(resolve));
  assert.equal(queue.length, 1);
  assert.equal(timers.length, 2);
  assert.ok(timers[1].delay > timers[0].delay);
  context.saveError = null;
  await context.processOfflineQueue();
  assert.equal(queue.length, 0);
  assert.equal(statuses.at(-1).message, '동기화 완료');
});
test('empty queue does not claim a successful save; signed out queue is retained', async () => {
  const empty = harness({ empty: true });
  await empty.context.processOfflineQueue();
  assert.equal(empty.statuses.length, 0);
  const signedOut = harness({ signedIn: false });
  await signedOut.context.processOfflineQueue();
  assert.equal(signedOut.queue.length, 1);
  assert.equal(signedOut.statuses.at(-1).message, '로컬 모드');
});
test('unrelated successful responses do not overwrite pending manuscript failure', () => {
  const badge = { className: 'sync-status error', querySelector: () => text };
  const text = { textContent: '서버 오류 · 재시도 대기' };
  const context = vm.createContext({ window: { pendingSyncCount: 1 }, pendingSaveProject: null, currentLang: 'ko', document: { getElementById: () => badge } });
  vm.runInContext(source.slice(source.indexOf('function updateSyncStatus('), source.indexOf('async function saveProjectToCloud(')), context);
  context.updateSyncStatus('success', '동기화 완료');
  assert.equal(text.textContent, '서버 오류 · 재시도 대기');
  context.window.pendingSyncCount = 0;
  context.pendingSaveProject = {};
  context.updateSyncStatus('success', '동기화 완료');
  assert.equal(text.textContent, '서버 오류 · 재시도 대기');
  context.pendingSaveProject = null;
  context.updateSyncStatus('success', '동기화 완료');
  assert.equal(text.textContent, '동기화 완료');
});
