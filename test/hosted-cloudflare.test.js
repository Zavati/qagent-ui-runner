import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, createHash } from 'node:crypto';
import { route, configuredScope } from '../cloudflare/protocol.js';
import { HostedController } from '../cloudflare/controller.js';

const scope = { organizationId: 'org_fixture', projectId: 'prj_fixture', environmentId: 'env_fixture' };
const payload = { contractVersion: 'qagent.ui-runner-dispatch.v1', scope, batchId: 'uieb_fixture' };
const secret = 'dispatch-test-secret-'.repeat(3), token = 'machine-test-token-'.repeat(3);
const env = { UI_RUNNER_DISPATCH_SECRET: secret, UI_RUNNER_SCOPES_JSON: JSON.stringify([{ ...scope, apiUrl: 'https://gateway.fixture.test', token }]) };
function signed(body = payload, { time = Math.floor(Date.now() / 1000), key = secret, path = '/internal/ui-runner/v1/dispatch' } = {}) {
  const text = JSON.stringify(body), digest = createHash('sha256').update(text).digest('hex');
  const signature = createHmac('sha256', key).update(`QAGENT_UI_RUNNER_HTTP_V1\nPOST\n${path}\n${time}\n${digest}`).digest('hex');
  return new Request('https://qagent-ui-runner.internal' + path, { method: 'POST', body: text, headers: { 'X-QAgent-Runner-Time': String(time), 'X-QAgent-Runner-Signature': signature } });
}
function fixture({ stored, running = false, phase = 'IDLE', batchStatus = 'QUEUED', startError = null, gatewayStatus = 200, gatewayBody } = {}) {
  let time = 1000000; const pending = [], values = new Map(stored ? [['job', structuredClone(stored)]] : []), requests = [], starts = [], logs = [];
  const storage = { alarm: null, async get(k) { return structuredClone(values.get(k)); }, async put(k, v) { values.set(k, structuredClone(v)); }, async setAlarm(v) { this.alarm = v; }, async deleteAlarm() { this.alarm = null; } };
  const container = { running, phase, destroyed: 0, signals: [], timeout: 0,
    start(options) { if (startError) throw startError; starts.push(options); this.running = true; this.phase = 'IDLE'; },
    async setInactivityTimeout(value) { this.timeout = value; }, monitor() { return new Promise((resolve, reject) => { this.resolveExit = resolve; this.rejectExit = reject; }); },
    signal(value) { this.signals.push(value); this.running = false; }, async destroy() { this.destroyed++; this.running = false; },
    getTcpPort(port) { assert.equal(port, 8080); return { fetch: async request => { requests.push(request); if (this.failProbe) throw new Error('probe failure'); assert.equal(request.headers.get('Authorization'), 'Bearer ' + values.get('job').runtimeToken); if (this.controlStatus) return Response.json(this.controlBody, { status: this.controlStatus }); if (new URL(request.url).pathname === '/run') this.phase = 'RUNNING'; return Response.json({ batchId: payload.batchId, phase: this.phase, exitCode: this.phase === 'COMPLETED' ? 2 : null, errorCode: this.phase === 'FAILED' ? 'UI_RUNNER_UPLOAD_FAILED' : null }); } }; }
  };
  const ctx = { storage, container, blockConcurrencyWhile(fn) { return fn(); }, waitUntil(p) { pending.push(p); } };
  const deps = { now: () => time, randomToken: () => 'runtime-token-'.repeat(5), log: entry => logs.push(entry), fetchImpl: async request => { requests.push(request); if (ctx.gatewayFails) throw new Error('gateway unavailable'); return Response.json(ctx.gatewayBody ?? { status: 'ok', data: { batchId: payload.batchId, scope, status: ctx.batchStatus } }, { status: ctx.gatewayStatus }); } };
  ctx.batchStatus = batchStatus; ctx.gatewayStatus = gatewayStatus; ctx.gatewayBody = gatewayBody;
  const controller = new HostedController(ctx, env, deps);
  return { controller, ctx, deps, values, starts, requests, logs, pending, advance(ms) { time += ms; }, replace() { return new HostedController(ctx, env, deps); } };
}
const dispatch = controller => controller.fetch(new Request('http://container-control/dispatch', { method: 'POST', body: JSON.stringify(payload) }));

test('signed dispatch is isolated by scope and routes without sending machine credentials', async () => {
  let routed;
  const response = await route(signed(), { ...env, UI_RUNNER_CONTAINERS: { getByName(id) { assert.match(id, /^[a-f0-9]{64}$/); return { async fetch(request) { routed = await request.json(); return Response.json({ status: 'ok', data: { accepted: true, batchId: routed.batchId } }, { status: 202 }); } }; } } });
  assert.equal(response.status, 202); assert.deepEqual(routed, payload); assert.ok(!JSON.stringify(routed).includes(token));
});

test('dispatch rejects wrong HMAC, expired timestamp, malformed scope and public routing', async () => {
  assert.equal((await route(signed(payload, { key: secret + 'x' }), env)).status, 401);
  assert.equal((await route(signed(payload, { time: Math.floor(Date.now() / 1000) - 301 }), env)).status, 401);
  assert.equal((await route(signed({ ...payload, scope: { ...scope, projectId: ['prj_fixture'] } }), env)).status, 400);
  assert.equal((await route(new Request('https://example.workers.dev/internal/ui-runner/v1/dispatch', signed()), env)).status, 404);
  assert.equal((await route(signed({ ...payload, scope: { ...scope, environmentId: 'env_other' } }), env)).status, 503);
});

test('configuration rejects duplicated scopes and URL credentials', () => {
  const row = JSON.parse(env.UI_RUNNER_SCOPES_JSON)[0];
  assert.throws(() => configuredScope({ UI_RUNNER_SCOPES_JSON: JSON.stringify([row, row]) }, scope), { code: 'UI_RUNNER_SCOPE_CONFIG_DUPLICATED' });
  assert.throws(() => configuredScope({ UI_RUNNER_SCOPES_JSON: JSON.stringify([{ ...row, apiUrl: 'https://secret@gateway.fixture.test' }]) }, scope), { code: 'UI_RUNNER_GATEWAY_URL_INVALID' });
});

test('202 follows durable intent and alarm; duplicate dispatch never launches a second runtime', async () => {
  const f = fixture();
  assert.equal((await dispatch(f.controller)).status, 202);
  assert.equal(f.values.get('job').phase, 'ACCEPTED'); assert.ok(f.ctx.storage.alarm); assert.equal(f.starts.length, 0);
  assert.equal((await dispatch(f.controller)).status, 202);
  await Promise.all([f.controller.alarm(), f.controller.alarm()]);
  assert.equal(f.starts.length, 1); assert.equal(f.controller.state.phase, 'RUNNING');
  assert.equal(f.starts[0].env.QAGENT_TOKEN, token); assert.equal(f.starts[0].env.UI_RUNNER_SCOPES_JSON, undefined);
  assert.equal(f.starts[0].enableInternet, true);
  assert.equal((await dispatch(f.controller)).status, 202); await f.controller.alarm(); assert.equal(f.starts.length, 1);
});

test('lost 202 or Durable Object restart restores intent and protects running work', async () => {
  const f = fixture(); await dispatch(f.controller);
  let restored = f.replace(); await restored.alarm(); assert.equal(f.starts.length, 1);
  f.advance(20 * 60 * 1000); restored = f.replace(); await restored.alarm();
  assert.equal(f.starts.length, 1); assert.equal(f.ctx.container.timeout, 600000); assert.equal(f.ctx.container.signals.length, 0);
  f.ctx.container.failProbe = true; await restored.alarm(); assert.equal(f.ctx.container.signals.length, 0); assert.ok(f.ctx.storage.alarm);
});

test('completed results stop runtime; a redelivery cannot replay a finished batch', async () => {
  const f = fixture(); await dispatch(f.controller); await f.controller.alarm();
  f.ctx.container.phase = 'COMPLETED'; f.ctx.batchStatus = 'COMPLETED'; await f.controller.alarm();
  assert.deepEqual(f.ctx.container.signals, [15]); assert.equal(f.controller.state.phase, 'COMPLETED');
  await f.controller.alarm(); assert.equal(f.ctx.storage.alarm, null);
  await dispatch(f.controller); await f.controller.alarm(); assert.equal(f.starts.length, 1);
});

test('runtime failures reconcile Gateway before restart; terminal claims are not reissued here', async () => {
  const f = fixture(); await dispatch(f.controller); await f.controller.alarm();
  f.ctx.container.phase = 'FAILED'; await f.controller.alarm(); await f.controller.alarm();
  assert.equal(f.controller.state.phase, 'RECOVERING'); assert.deepEqual(f.ctx.container.signals, [15]);
  f.ctx.batchStatus = 'COMPLETED'; await f.controller.alarm(); assert.equal(f.starts.length, 1); assert.equal(f.controller.state.phase, 'COMPLETED');
});

test('container startup errors keep an alarm and durable intent', async () => {
  const f = fixture({ startError: new Error('no capacity') }); await dispatch(f.controller); await f.controller.alarm();
  assert.equal(f.starts.length, 0); assert.equal(f.values.get('job').phase, 'STARTING'); assert.ok(f.ctx.storage.alarm);
  assert.equal((await dispatch(f.controller)).status, 202);
});

test('already completed Gateway batch never starts a browser container', async () => {
  const f = fixture({ batchStatus: 'COMPLETED' }); await dispatch(f.controller); await f.controller.alarm();
  assert.equal(f.starts.length, 0); assert.equal(f.controller.state.phase, 'COMPLETED');
});

test('a failed control probe only stops work after Gateway authoritatively ended the batch', async () => {
  const f = fixture(); await dispatch(f.controller); await f.controller.alarm();
  f.ctx.container.failProbe = true; await f.controller.alarm(); assert.equal(f.ctx.container.signals.length, 0);
  f.ctx.batchStatus = 'COMPLETED'; await f.controller.alarm(); assert.deepEqual(f.ctx.container.signals, [15]);
});

test('a runtime completion without durable Gateway result is not accepted as complete', async () => {
  const f = fixture(); await dispatch(f.controller); await f.controller.alarm();
  f.ctx.container.phase = 'COMPLETED'; await f.controller.alarm();
  assert.equal(f.controller.state.phase, 'RUNNING'); assert.equal(f.controller.state.lastError, 'UI_RUNNER_RUNTIME_COMPLETION_UNCONFIRMED');
  assert.equal(f.ctx.container.signals.length, 0); assert.ok(f.ctx.storage.alarm);
});

test('five-minute continuous loss of runtime and Gateway ends compute technically without resetting work', async () => {
  const f = fixture(); await dispatch(f.controller); await f.controller.alarm();
  f.ctx.container.failProbe = true; f.ctx.gatewayFails = true; await f.controller.alarm();
  f.advance(299000); await f.controller.alarm(); assert.equal(f.ctx.container.signals.length, 0);
  f.advance(1001); await f.controller.alarm(); assert.deepEqual(f.ctx.container.signals, [15]);
  assert.equal(f.controller.state.lastError, 'UI_RUNNER_INFRASTRUCTURE_UNREACHABLE');
  await f.controller.alarm(); assert.equal(f.controller.state.phase, 'RECOVERING'); await f.controller.alarm(); assert.equal(f.starts.length, 1);
});

test('a successful runtime or Gateway probe resets the double-outage watchdog', async () => {
  const f = fixture(); await dispatch(f.controller); await f.controller.alarm();
  f.ctx.container.failProbe = true; f.ctx.gatewayFails = true; await f.controller.alarm(); f.advance(299000);
  f.ctx.gatewayFails = false; await f.controller.alarm(); assert.equal(f.controller.state.unreachableSince, undefined);
  f.ctx.gatewayFails = true; await f.controller.alarm(); f.advance(299000); await f.controller.alarm(); assert.equal(f.ctx.container.signals.length, 0);
  f.ctx.container.failProbe = false; await f.controller.alarm(); assert.equal(f.controller.state.unreachableSince, undefined);
});

test('terminal runtime is stopped while Gateway is unavailable without declaring the batch complete', async () => {
  for (const phase of ['COMPLETED', 'FAILED']) {
    const f = fixture(); await dispatch(f.controller); await f.controller.alarm();
    f.ctx.container.phase = phase; f.ctx.gatewayFails = true; await f.controller.alarm();
    assert.deepEqual(f.ctx.container.signals, [15]); assert.notEqual(f.controller.state.phase, 'COMPLETED');
    await f.controller.alarm(); assert.equal(f.controller.state.phase, 'RECOVERING');
    await f.controller.alarm(); assert.equal(f.starts.length, 1);
  }
});

test('Gateway read rejection stays accepted but exposes its stage, HTTP status and safe code before any container starts', async () => {
  for (const [httpStatus, upstreamCode] of [[401, 'UI_EXECUTION_AUTH_INVALID'], [403, 'UI_EXECUTION_AUTH_FORBIDDEN']]) {
    const f = fixture({ gatewayStatus: httpStatus, gatewayBody: { status: 'error', code: upstreamCode, message: 'private upstream message ' + token } });
    await dispatch(f.controller); await f.controller.alarm();
    const response = await dispatch(f.controller), receipt = (await response.json()).data;
    assert.equal(response.status, 202); assert.equal(receipt.accepted, true);
    assert.equal(receipt.phase, 'ACCEPTED'); assert.equal(receipt.attempts, 0); assert.equal(receipt.runtimeRunning, false); assert.equal(f.starts.length, 0);
    assert.equal(receipt.lastError, 'UI_RUNNER_GATEWAY_RECONCILIATION_FAILED');
    assert.deepEqual(receipt.lastErrorDetails, { stage: 'GATEWAY_RECONCILIATION', httpStatus, upstreamCode });
    assert.equal(f.logs.at(-1).event, 'ui.hosted.controller.error');
    assert.deepEqual(f.logs.at(-1).details, receipt.lastErrorDetails);
    const status = await f.replace().fetch(new Request('http://container-control/status', { method: 'POST', body: JSON.stringify(payload) }));
    assert.deepEqual((await status.json()).data.lastErrorDetails, receipt.lastErrorDetails);
    const diagnostics = JSON.stringify([receipt, f.logs]);
    for (const secret of [token, 'private upstream message', f.values.get('job').runtimeToken, 'gateway.fixture.test']) assert.ok(!diagnostics.includes(secret));
    f.ctx.gatewayStatus = 200; f.ctx.gatewayBody = undefined; await f.controller.alarm();
    assert.equal(f.starts.length, 1); assert.equal(f.controller.view().lastError, null); assert.equal(f.controller.view().lastErrorDetails, null);
  }
});

test('untrusted and oversized upstream error text is discarded while HTTP diagnostics remain bounded', async () => {
  for (const body of [{ code: 'contains secret ' + token }, { code: 'X'.repeat(129) }, { code: 'UI_EXECUTION_AUTH_INVALID', message: 'x'.repeat(20000) }]) {
    const f = fixture({ gatewayStatus: 401, gatewayBody: body }); await dispatch(f.controller); await f.controller.alarm();
    assert.deepEqual(f.controller.view().lastErrorDetails, { stage: 'GATEWAY_RECONCILIATION', httpStatus: 401 });
    assert.equal(f.starts.length, 0); assert.ok(JSON.stringify(f.logs).length < 1024); assert.ok(!JSON.stringify(f.logs).includes(token));
  }
});

test('runtime control authorization failures identify port readiness separately from Gateway authentication', async () => {
  const f = fixture(); f.ctx.container.controlStatus = 401; f.ctx.container.controlBody = { code: 'UI_RUNNER_RUNTIME_UNAUTHORIZED', message: token };
  await dispatch(f.controller); await f.controller.alarm();
  assert.equal(f.starts.length, 1); assert.equal(f.controller.view().runtimeRunning, true);
  assert.deepEqual(f.controller.view().lastErrorDetails, { stage: 'RUNTIME_STATUS', httpStatus: 401, upstreamCode: 'UI_RUNNER_RUNTIME_UNAUTHORIZED' });
  assert.ok(!JSON.stringify(f.logs).includes(token));
});

test('container launch errors log their stage without logging the exception message', async () => {
  const f = fixture({ startError: new Error('private startup failure ' + token) }); await dispatch(f.controller); await f.controller.alarm();
  assert.deepEqual(f.controller.view().lastErrorDetails, { stage: 'CONTAINER_START' });
  assert.equal(f.logs.at(-1).event, 'ui.hosted.controller.error'); assert.ok(!JSON.stringify(f.logs).includes(token));
  assert.ok(f.ctx.storage.alarm);
});

test('asynchronous container failure is retained and logged with a safe numeric exit code', async () => {
  const f = fixture(); await dispatch(f.controller); await f.controller.alarm();
  f.ctx.container.running = false;
  f.ctx.container.rejectExit(Object.assign(new Error('private monitor failure ' + token), { exitCode: 137 }));
  await Promise.all(f.pending);
  assert.deepEqual(f.controller.view().lastContainerExit, { at: 1000000, failed: true, code: 'UI_RUNNER_CONTAINER_FAILED', exitCode: 137 });
  assert.deepEqual(f.controller.view().lastErrorDetails, { stage: 'CONTAINER_MONITOR' });
  assert.equal(f.logs.at(-1).event, 'ui.hosted.controller.exit'); assert.ok(!JSON.stringify(f.logs).includes(token)); assert.ok(f.ctx.storage.alarm);
});

test('a stale monitor cannot overwrite successful state from a newer runtime generation', async () => {
  const f = fixture(); await dispatch(f.controller); await f.controller.alarm();
  f.controller.state.runtimeToken = 'new-generation-token-'.repeat(3); f.controller.state.lastError = null; f.controller.state.lastErrorDetails = null;
  await f.controller.save();
  f.ctx.container.rejectExit(new Error('old container failed')); await Promise.all(f.pending);
  assert.equal(f.controller.view().lastContainerExit, null); assert.equal(f.controller.view().lastError, null); assert.equal(f.controller.view().phase, 'RUNNING');
  assert.ok(!f.logs.some(entry => entry.event === 'ui.hosted.controller.exit'));
});

test('a diagnostic logger failure cannot prevent successful dispatch or runtime startup', async () => {
  const f = fixture(); f.controller.log = () => { throw new Error('logger failure'); };
  await dispatch(f.controller); await f.controller.alarm();
  assert.equal(f.controller.view().phase, 'RUNNING'); assert.equal(f.controller.view().lastError, null); assert.equal(f.starts.length, 1);
});

test('Gateway service binding reaches startup while public fetch is unavailable and retains the real Host and machine authority', async () => {
  const f = fixture(); let boundCalls = 0, publicCalls = 0;
  f.controller.fetchImpl = async () => { publicCalls++; throw new Error('public Worker Route cannot be reached'); };
  f.controller.env = { ...env, GATEWAY_SERVICE: { async fetch(request) {
    boundCalls++;
    assert.equal(request.url, 'https://gateway.fixture.test/v1/automation/projects/prj_fixture/environments/env_fixture/ui-executions/batches/uieb_fixture');
    assert.equal(request.method, 'GET'); assert.equal(request.redirect, 'manual'); assert.equal(request.body, null);
    assert.equal(request.headers.get('Host'), 'gateway.fixture.test'); assert.equal(request.headers.get('Authorization'), 'Bearer ' + token);
    return Response.json({ status: 'ok', data: { batchId: payload.batchId, scope, status: 'QUEUED' } });
  } } };
  await dispatch(f.controller); await f.controller.alarm();
  assert.equal(boundCalls, 1); assert.equal(publicCalls, 0); assert.equal(f.starts.length, 1);
  assert.equal(f.controller.view().phase, 'RUNNING'); assert.equal(f.controller.view().gatewayTransport, 'SERVICE_BINDING');
  assert.equal(f.values.get('job').gatewayTransport, 'SERVICE_BINDING');
  assert.ok(f.logs.some(entry => entry.event === 'ui.hosted.controller.start' && entry.gatewayTransport === 'SERVICE_BINDING'));
  assert.equal(f.starts[0].env.QAGENT_API_URL, 'https://gateway.fixture.test');
  assert.equal(f.starts[0].env.GATEWAY_SERVICE, undefined);
  for (const secret of [token, f.values.get('job').runtimeToken]) assert.ok(!JSON.stringify(f.logs).includes(secret));
});

test('a bound Gateway HTTP or transport failure never falls back to public fetch', async () => {
  for (const mode of [401, 403, 503, 'network']) {
    const f = fixture(); let publicCalls = 0;
    f.controller.fetchImpl = async () => { publicCalls++; return Response.json({ status: 'ok', data: { batchId: payload.batchId, scope, status: 'QUEUED' } }); };
    f.controller.env = { ...env, GATEWAY_SERVICE: { async fetch() {
      if (mode === 'network') throw new Error('private transport failure ' + token);
      return Response.json({ status: 'error', code: mode === 401 ? 'UI_EXECUTION_AUTH_INVALID' : mode === 403 ? 'UI_EXECUTION_AUTH_FORBIDDEN' : 'UI_EXECUTION_AUTH_NOT_CONFIGURED' }, { status: mode });
    } } };
    await dispatch(f.controller); await f.controller.alarm();
    assert.equal(publicCalls, 0); assert.equal(f.starts.length, 0); assert.equal(f.controller.view().gatewayTransport, 'SERVICE_BINDING');
    assert.equal(f.controller.view().lastErrorDetails.stage, 'GATEWAY_RECONCILIATION');
    if (typeof mode === 'number') assert.equal(f.controller.view().lastErrorDetails.httpStatus, mode);
    assert.ok(!JSON.stringify(f.logs).includes(token)); assert.ok(f.ctx.storage.alarm);
  }
});

test('a present but invalid Gateway binding fails closed instead of selecting public fetch', async () => {
  for (const binding of [{}, null, { fetch: true }]) {
    const f = fixture(); let publicCalls = 0;
    f.controller.env = { ...env, GATEWAY_SERVICE: binding };
    f.controller.fetchImpl = async () => { publicCalls++; throw new Error('must not call public fetch'); };
    await dispatch(f.controller); await f.controller.alarm();
    assert.equal(publicCalls, 0); assert.equal(f.starts.length, 0);
    assert.equal(f.controller.view().lastError, 'UI_RUNNER_GATEWAY_BINDING_INVALID');
    assert.equal(f.controller.view().gatewayTransport, 'SERVICE_BINDING');
  }
});

test('an absent Gateway binding retains the existing public transport for older configurations', async () => {
  const f = fixture(); await dispatch(f.controller); await f.controller.alarm();
  assert.equal(f.starts.length, 1); assert.equal(f.controller.view().phase, 'RUNNING');
  assert.equal(f.controller.view().gatewayTransport, 'PUBLIC_FETCH');
  assert.equal(f.requests.filter(request => typeof request === 'string' && request.startsWith('https://gateway.fixture.test/')).length, 1);
});

for (const bound of [true, false]) {
  test(`Gateway ${bound ? 'service binding' : 'public fetch'} rejects HTTP 302 without following Location or starting compute`, async () => {
    const f = fixture(), calls = [], redirectTarget = 'https://untrusted.example.test/redirect';
    const respond = request => {
      calls.push(request);
      assert.equal(request.redirect, 'manual');
      assert.equal(request.url, 'https://gateway.fixture.test/v1/automation/projects/prj_fixture/environments/env_fixture/ui-executions/batches/uieb_fixture');
      return new Response('private redirect response ' + token, { status: 302, headers: { Location: redirectTarget } });
    };
    f.controller.fetchImpl = async (url, init) => {
      assert.equal(bound, false, 'a bound response must not fall back to public fetch');
      return respond(new Request(url, init));
    };
    if (bound) f.controller.env = { ...env, GATEWAY_SERVICE: { fetch: respond } };
    await dispatch(f.controller); await f.controller.alarm();
    assert.equal(calls.length, 1); assert.equal(f.starts.length, 0); assert.equal(f.controller.view().attempts, 0);
    assert.equal(f.controller.view().gatewayTransport, bound ? 'SERVICE_BINDING' : 'PUBLIC_FETCH');
    assert.equal(f.controller.view().lastError, 'UI_RUNNER_GATEWAY_RECONCILIATION_FAILED');
    assert.deepEqual(f.controller.view().lastErrorDetails, { stage: 'GATEWAY_RECONCILIATION', httpStatus: 302 });
    const output = JSON.stringify([f.logs, f.controller.view()]);
    assert.ok(!output.includes(token)); assert.ok(!output.includes(redirectTarget)); assert.ok(!output.includes('private redirect response'));
  });
}
