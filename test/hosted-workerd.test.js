/**
 * Real workerd Request/Response and HTTP service-binding regression.
 * HostedController is loaded from production source. Storage, alarms, and the
 * container control port are stubs: this does not launch Docker or Chromium.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
// Use Wrangler's pinned transitive dependency; do not add another Miniflare
// version. The override permits an existing installation in isolated CI hosts.
const miniflareModule = process.env.QAGENT_MINIFLARE_MODULE
  ? require.resolve(process.env.QAGENT_MINIFLARE_MODULE)
  : createRequire(require.resolve('wrangler/package.json')).resolve('miniflare');
const { Miniflare, convertV4MiniflareOptions, Log, LogLevel } = await import(pathToFileURL(miniflareModule).href);

const token = 'workerd-fixture-machine-token-private-123456789';
const controlToken = 'workerd-fixture-control-token-private-123456789';
const scope = { organizationId: 'org_fixture', projectId: 'prj_fixture', environmentId: 'env_fixture' };
const batchId = 'uieb_workerd_fixture';

async function workerSources() {
  const [config, protocol, controller] = await Promise.all([
    readFile(new URL('../wrangler.jsonc', import.meta.url), 'utf8'),
    readFile(new URL('../cloudflare/protocol.js', import.meta.url), 'utf8'),
    readFile(new URL('../cloudflare/controller.js', import.meta.url), 'utf8'),
  ]);
  const compatibilityDate = config.match(/"compatibility_date"\s*:\s*"(\d{4}-\d{2}-\d{2})"/)?.[1];
  assert.ok(compatibilityDate, 'the test must use the runner Wrangler compatibility_date');
  const flags = config.match(/"compatibility_flags"\s*:\s*(\[[^\]]*\])/)?.[1];
  const compatibilityFlags = flags ? JSON.parse(flags) : [];
  const source = protocol.replace(/^export /gm, '') + '\n'
    + controller.replace(/^import\s+\{[^}]+\}\s+from\s+'\.\/protocol\.js';\r?\n/, '').replace(/^export /gm, '');
  const common = `
const fixtureScope = ${JSON.stringify(scope)};
const fixtureBatchId = ${JSON.stringify(batchId)};
const fixtureToken = ${JSON.stringify(token)};
const fixtureControlToken = ${JSON.stringify(controlToken)};
`;
  const runner = source + common + `
export default {
  async fetch(request, env) {
    const scenario = new URL(request.url).searchParams.get('scenario');
    if (!['200', '401', '302'].includes(scenario)) return new Response('Unknown fixture', { status: 400 });
    const values = new Map(), logs = [], controls = [];
    let starts = 0, publicFetchCalls = 0, scheduled = false;
    const storage = {
      async get(key) { return structuredClone(values.get(key)); },
      async put(key, value) { values.set(key, structuredClone(value)); },
      async setAlarm() { scheduled = true; },
      async deleteAlarm() { scheduled = false; },
    };
    const container = {
      running: false, phase: 'IDLE',
      start() { starts++; this.running = true; },
      async setInactivityTimeout() {},
      monitor() { return new Promise(() => {}); },
      signal() { this.running = false; },
      async destroy() { this.running = false; },
      getTcpPort(port) {
        if (port !== 8080) throw new Error('unexpected fixture port');
        return { fetch: async controlRequest => {
          if (controlRequest.headers.get('Authorization') !== 'Bearer ' + fixtureControlToken) throw new Error('fixture control authorization mismatch');
          const path = new URL(controlRequest.url).pathname;
          controls.push(path);
          if (path === '/run') this.phase = 'RUNNING';
          return Response.json({ batchId: fixtureBatchId, phase: this.phase });
        } };
      },
    };
    const ctx = { storage, container, blockConcurrencyWhile: fn => fn(), waitUntil() {} };
    const runtimeEnv = {
      GATEWAY_SERVICE: env.GATEWAY_SERVICE,
      UI_RUNNER_SCOPES_JSON: JSON.stringify([{ ...fixtureScope, apiUrl: 'https://case' + scenario + '.fixture.test', token: fixtureToken }]),
    };
    const hosted = new HostedController(ctx, runtimeEnv, {
      now: () => 1000000, randomToken: () => fixtureControlToken, log: entry => logs.push(entry),
      fetchImpl: async () => { publicFetchCalls++; throw new Error('public fetch must not be used'); },
    });
    const accepted = await hosted.fetch(new Request('http://container-control/dispatch', {
      method: 'POST', body: JSON.stringify({ contractVersion: 'qagent.ui-runner-dispatch.v1', scope: fixtureScope, batchId: fixtureBatchId }),
    }));
    await accepted.body?.cancel();
    await hosted.alarm();
    const statsResponse = await env.GATEWAY_SERVICE.fetch('https://gateway-fixture.test/__stats');
    const bindingStats = await statsResponse.json();
    return Response.json({ acceptedStatus: accepted.status, view: hosted.view(), starts, publicFetchCalls, controls, scheduled, logs, bindingStats });
  },
};
`;
  const gateway = common + `
const calls = [];
export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/__stats') return Response.json(calls);
    const authorized = request.headers.get('Authorization') === 'Bearer ' + fixtureToken;
    const correctHost = request.headers.get('Host') === url.host;
    calls.push({ hostname: url.hostname, path: url.pathname, method: request.method, authorized, correctHost });
    if (!authorized || !correctHost) return Response.json({ status: 'error', code: 'UI_EXECUTION_AUTH_INVALID' }, { status: 401 });
    if (url.hostname === 'case401.fixture.test') return Response.json({ status: 'error', code: 'UI_EXECUTION_AUTH_INVALID', privateMessage: fixtureToken }, { status: 401 });
    if (url.hostname === 'case302.fixture.test' && url.pathname !== '/__redirected') return new Response('private redirect body ' + fixtureToken, { status: 302, headers: { Location: 'https://case302.fixture.test/__redirected' } });
    return Response.json({ status: 'ok', data: { batchId: fixtureBatchId, scope: fixtureScope, status: 'QUEUED' } });
  },
};
`;
  return { compatibilityDate, compatibilityFlags, runner, gateway };
}

test('HostedController runs in workerd with the configured compatibility date and a real Gateway service binding', { timeout: 60000 }, async t => {
  const sources = await workerSources();
  assert.equal(typeof convertV4MiniflareOptions, 'function', 'Wrangler must provide the Miniflare v5 compatibility converter');
  const mf = new Miniflare(convertV4MiniflareOptions({
    log: new Log(LogLevel.ERROR),
    workers: [
      { name: 'runnerfixture', modules: true, compatibilityDate: sources.compatibilityDate, compatibilityFlags: sources.compatibilityFlags, script: sources.runner, serviceBindings: { GATEWAY_SERVICE: 'gatewayfixture' } },
      { name: 'gatewayfixture', modules: true, compatibilityDate: sources.compatibilityDate, script: sources.gateway },
    ],
  }));
  try {
    for (const scenario of [200, 401, 302]) {
      await t.test('Gateway HTTP ' + scenario, async () => {
        const response = await mf.dispatchFetch('https://runnerfixture.test/run?scenario=' + scenario);
        assert.equal(response.status, 200);
        const result = await response.json();
        assert.equal(result.acceptedStatus, 202);
        assert.equal(result.publicFetchCalls, 0);
        assert.equal(result.view.gatewayTransport, 'SERVICE_BINDING');
        const calls = result.bindingStats.filter(call => call.hostname === 'case' + scenario + '.fixture.test');
        assert.equal(calls.length, 1, 'the request must reach the real bound Worker exactly once');
        assert.equal(calls[0].method, 'GET'); assert.equal(calls[0].authorized, true); assert.equal(calls[0].correctHost, true);
        assert.equal(calls[0].path, '/v1/automation/projects/prj_fixture/environments/env_fixture/ui-executions/batches/' + batchId);
        assert.ok(result.scheduled);
        if (scenario === 200) {
          assert.equal(result.starts, 1); assert.equal(result.view.attempts, 1); assert.equal(result.view.phase, 'RUNNING');
          assert.equal(result.view.lastError, null); assert.deepEqual(result.controls, ['/status', '/run']);
        } else {
          assert.equal(result.starts, 0); assert.equal(result.view.attempts, 0); assert.equal(result.view.phase, 'ACCEPTED');
          assert.equal(result.view.lastError, 'UI_RUNNER_GATEWAY_RECONCILIATION_FAILED');
          assert.equal(result.view.lastErrorDetails.httpStatus, scenario);
          assert.equal(result.view.lastErrorDetails.stage, 'GATEWAY_RECONCILIATION');
          if (scenario === 401) assert.equal(result.view.lastErrorDetails.upstreamCode, 'UI_EXECUTION_AUTH_INVALID');
          assert.deepEqual(result.controls, []);
        }
        const diagnostics = JSON.stringify(result);
        for (const secret of [token, controlToken, 'private redirect body', 'privateMessage']) assert.ok(!diagnostics.includes(secret));
        assert.ok(!result.bindingStats.some(call => call.path === '/__redirected'), 'HTTP redirects must never be followed');
      });
    }
  } finally { await mf.dispose(); }
});
