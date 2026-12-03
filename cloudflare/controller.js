import { configuredScope, validateDispatch, scopeKey, reply, rejected, readBytes, ensure, safeCode, HostingError } from './protocol.js';

const POLL_MS = 30000, INACTIVITY_MS = 10 * 60 * 1000, STARTUP_MS = 120000, STOP_MS = 30000, INFRASTRUCTURE_LOSS_MS = 5 * 60 * 1000;
const terminal = state => ['COMPLETED', 'CANCELLED'].includes(state?.phase);
const validCode = value => typeof value === 'string' && /^[A-Z0-9_]{1,128}$/.test(value);
function errorDetails(error, stage) {
  const details = { stage };
  if (Number.isInteger(error?.details?.httpStatus) && error.details.httpStatus >= 100 && error.details.httpStatus <= 599) details.httpStatus = error.details.httpStatus;
  if (validCode(error?.details?.upstreamCode)) details.upstreamCode = error.details.upstreamCode;
  return details;
}
async function httpFailure(response, code) {
  const details = { httpStatus: response.status };
  // Only an allowlisted error code leaves the response. Never persist or log a
  // response body, URL, token, exception message or stack from another service.
  try {
    const value = JSON.parse(new TextDecoder().decode(await readBytes(response, 16384)));
    if (validCode(value?.code)) details.upstreamCode = value.code;
  } catch { /* HTTP status is still useful for HTML/oversized error pages. */ }
  return Object.assign(new HostingError(code), { details });
}

// D1 remains the execution authority. This controller stores only the durable intent
// to supply compute; a restarted process must acquire every item from the Gateway.
export class HostedController {
  constructor(ctx, env, { now = Date.now, fetchImpl = fetch, randomToken = () => crypto.randomUUID() + '_' + crypto.randomUUID(), log = entry => console.log(JSON.stringify(entry)) } = {}) {
    Object.assign(this, { ctx, env, now, fetchImpl, randomToken, log });
    this.ready = ctx.blockConcurrencyWhile(async () => {
      this.state = await ctx.storage.get('job') ?? null;
      if (ctx.container?.running) await ctx.container.setInactivityTimeout(INACTIVITY_MS);
    });
  }
  async save() { await this.ctx.storage.put('job', this.state); }
  async schedule(delay = POLL_MS) { await this.ctx.storage.setAlarm(this.now() + delay); }
  view() { const s = this.state; return s ? { accepted: true, batchId: s.request.batchId, phase: s.phase, attempts: s.attempts, lastError: s.lastError ?? null, updatedAt: s.updatedAt, runtimeRunning: !!this.ctx.container?.running,
    stage: s.stage ?? null, gatewayTransport: s.gatewayTransport ?? null, runtimePhase: s.runtimePhase ?? null, lastErrorDetails: s.lastErrorDetails ?? null, lastContainerExit: s.lastContainerExit ?? null,
    ...(s.exitCode === undefined ? {} : { exitCode: s.exitCode }) } : { accepted: false, phase: 'NOT_DISPATCHED' }; }
  emit(event, extra = {}) {
    try { this.log({ event, batchId: this.state?.request.batchId, phase: this.state?.phase, stage: this.state?.stage ?? null, gatewayTransport: this.state?.gatewayTransport ?? null, attempts: this.state?.attempts ?? 0, runtimeRunning: !!this.ctx.container?.running, ...extra }); }
    catch { /* Diagnostics must not change execution or retry behavior. */ }
  }
  async recordError(error) {
    this.state.lastError = safeCode(error); this.state.lastErrorDetails = errorDetails(error, this.state.stage ?? 'CONTROLLER'); this.state.updatedAt = this.now();
    await this.save(); this.emit('ui.hosted.controller.error', { code: this.state.lastError, details: this.state.lastErrorDetails });
  }
  async fetch(request) {
    try {
      await this.ready;
      const action = new URL(request.url).pathname;
      if (request.method !== 'POST' || !['/dispatch', '/status'].includes(action)) return new Response('Not found', { status: 404 });
      const body = validateDispatch(await request.json()); configuredScope(this.env, body.scope);
      if (this.state) ensure(this.state.request.batchId === body.batchId && scopeKey(this.state.request.scope) === scopeKey(body.scope), 'UI_RUNNER_DISPATCH_CONFLICT', 409);
      if (action === '/status') return reply(this.view());
      if (!this.state) { this.state = { request: body, phase: 'ACCEPTED', attempts: 0, updatedAt: this.now(), runtimeToken: this.randomToken() }; await this.save(); }
      if (!terminal(this.state)) await this.schedule(1);
      // Storage and alarm are durable before the 202; neither browser launch nor
      // the batch duration is bound to the inbound Gateway request.
      return reply(this.view(), 202);
    } catch (error) { return rejected(error); }
  }
  async gatewayBatch(row, stage = 'GATEWAY_RECONCILIATION') {
    this.state.stage = stage;
    const { projectId, environmentId } = this.state.request.scope;
    const binding = this.env.GATEWAY_SERVICE, bound = binding !== undefined;
    this.state.gatewayTransport = bound ? 'SERVICE_BINDING' : 'PUBLIC_FETCH';
    if (bound) ensure(typeof binding?.fetch === 'function', 'UI_RUNNER_GATEWAY_BINDING_INVALID');
    const url = `${row.apiUrl}/v1/automation/projects/${projectId}/environments/${environmentId}/ui-executions/batches/${this.state.request.batchId}`;
    // This compatibility date supports manual redirect handling. Reject 3xx
    // through the HTTP check below without following Location or forwarding the
    // machine token; redirect:"error" would throw before making this request.
    const init = { method: 'GET', headers: { Authorization: 'Bearer ' + row.token, ...(bound ? { Host: new URL(row.apiUrl).host } : {}) }, redirect: 'manual', signal: AbortSignal.timeout(15000) };
    // A binding reaches the Gateway Worker independently of its public Route.
    // Keep its configured URL/Host and machine authorization. A failed bound
    // request must not switch transport or bypass the Gateway's rejection.
    const response = bound ? await binding.fetch(new Request(url, init)) : await this.fetchImpl(url, init);
    if (!response.ok) throw await httpFailure(response, 'UI_RUNNER_GATEWAY_RECONCILIATION_FAILED');
    const bytes = await readBytes(response, 8 * 1024 * 1024);
    let value; try { value = JSON.parse(new TextDecoder().decode(bytes)); } catch { throw new HostingError('UI_RUNNER_GATEWAY_RECONCILIATION_INVALID'); }
    ensure(value.status === 'ok' && value.data?.batchId === this.state.request.batchId && ['QUEUED', 'RUNNING', 'COMPLETED', 'CANCELLED'].includes(value.data.status), 'UI_RUNNER_GATEWAY_RECONCILIATION_INVALID');
    if (value.data.scope) ensure(scopeKey(value.data.scope) === scopeKey(this.state.request.scope), 'UI_RUNNER_SCOPE_MISMATCH');
    return value.data;
  }
  async control(path, method = 'GET') {
    this.state.stage = path === '/run' ? 'RUNTIME_RUN' : 'RUNTIME_STATUS';
    const response = await this.ctx.container.getTcpPort(8080).fetch(new Request('http://container' + path, { method, headers: { Authorization: 'Bearer ' + this.state.runtimeToken }, signal: AbortSignal.timeout(5000) }));
    if (!response.ok) throw await httpFailure(response, 'UI_RUNNER_RUNTIME_CONTROL_UNAVAILABLE');
    const body = JSON.parse(new TextDecoder().decode(await readBytes(response, 16384)));
    ensure(body?.batchId === this.state.request.batchId && ['IDLE', 'RUNNING', 'CANCELLING', 'COMPLETED', 'FAILED'].includes(body.phase), 'UI_RUNNER_RUNTIME_STATUS_INVALID');
    if (this.state.runtimePhase !== body.phase) this.emit('ui.hosted.controller.runtime', { runtimePhase: body.phase });
    this.state.runtimePhase = body.phase; return body;
  }
  observeExit() {
    if (this.monitoring || !this.ctx.container.running) return;
    const runtimeToken = this.state.runtimeToken;
    const recordExit = async error => {
      // An old observer must not replace diagnostics from a newer runtime.
      if (this.state?.runtimeToken !== runtimeToken) return;
      const exit = { at: this.now(), failed: error !== undefined };
      if (error !== undefined) exit.code = safeCode(error, 'UI_RUNNER_CONTAINER_FAILED');
      if (Number.isSafeInteger(error?.exitCode)) exit.exitCode = error.exitCode;
      this.state.lastContainerExit = exit;
      if (exit.failed) {
        this.state.lastError = exit.code; this.state.lastErrorDetails = { stage: 'CONTAINER_MONITOR' }; this.state.updatedAt = this.now();
      }
      await this.save(); this.emit('ui.hosted.controller.exit', { stage: 'CONTAINER_MONITOR', containerExit: exit });
      // Re-inspect instead of inferring success from process exit (exit 0 may
      // mean only that a runtime stopped). Persisted Gateway results decide.
      await this.schedule(1);
    };
    const monitoring = this.ctx.container.monitor().then(() => recordExit(), error => recordExit(error ?? new HostingError('UI_RUNNER_CONTAINER_FAILED')))
      .finally(() => { if (this.monitoring === monitoring) this.monitoring = null; });
    this.monitoring = monitoring; this.ctx.waitUntil(monitoring);
  }
  async stop(nextPhase) {
    this.state.stage = 'CONTAINER_STOP';
    if (!this.ctx.container.running) { delete this.state.stopStartedAt; this.state.phase = nextPhase; await this.save(); if (terminal(this.state)) await this.ctx.storage.deleteAlarm(); else await this.schedule(); return; }
    if (!this.state.stopStartedAt) {
      this.state.stopStartedAt = this.now(); this.state.afterStop = nextPhase; await this.save();
      this.ctx.container.signal(15);
    } else if (this.now() - this.state.stopStartedAt >= STOP_MS) await this.ctx.container.destroy();
    await this.schedule(1000);
  }
  async alarm() { await this.ready; return this.tick(); }
  async tick() {
    if (this.ticking) return this.ticking;
    this.ticking = this.performTick().catch(async error => {
      if (!this.state) throw error;
      await this.recordError(error); await this.schedule();
    }).finally(() => { this.ticking = null; });
    return this.ticking;
  }
  async performTick() {
    if (!this.state) return;
    ensure(this.ctx.container, 'UI_RUNNER_CONTAINER_BINDING_NOT_CONFIGURED');
    if (this.state.stopStartedAt) return this.stop(this.state.afterStop ?? 'RECOVERING');
    if (terminal(this.state)) return this.stop(this.state.phase);
    const row = configuredScope(this.env, this.state.request.scope);
    if (!this.ctx.container.running) {
      const batch = await this.gatewayBatch(row);
      if (['COMPLETED', 'CANCELLED'].includes(batch.status)) { this.state.phase = batch.status; this.state.updatedAt = this.now(); await this.save(); await this.ctx.storage.deleteAlarm(); return; }
      this.state.phase = 'STARTING'; this.state.stage = 'CONTAINER_START'; this.state.runtimePhase = null; this.state.startedAt = this.now(); this.state.attempts++; this.state.updatedAt = this.now(); this.state.runtimeToken = this.randomToken(); await this.save();
      this.ctx.container.start({ enableInternet: true, env: {
        NODE_ENV: 'production', PORT: '8080', QAGENT_API_URL: row.apiUrl,
        QAGENT_PROJECT_ID: row.projectId, QAGENT_ENVIRONMENT_ID: row.environmentId, QAGENT_TOKEN: row.token,
        QAGENT_ORGANIZATION_ID: row.organizationId, QAGENT_HOSTED_BATCH_ID: this.state.request.batchId,
        QAGENT_HOSTED_CONTROL_TOKEN: this.state.runtimeToken,
        ...(row.configPath ? { QAGENT_RUNNER_CONFIG: row.configPath } : {})
      } });
      this.emit('ui.hosted.controller.start');
    }
    await this.ctx.container.setInactivityTimeout(INACTIVITY_MS); this.observeExit();
    let status;
    try { status = await this.control('/status'); delete this.state.unreachableSince; }
    catch (error) {
      // A healthy long-running batch is never killed for a single failed probe.
      // Only initial readiness has a deadline; Gateway leases govern active work.
      if (this.state.phase === 'STARTING' && this.now() - this.state.startedAt >= STARTUP_MS) { await this.recordError(new HostingError('UI_RUNNER_RUNTIME_START_TIMEOUT')); return this.stop('RECOVERING'); }
      if (this.state.phase === 'RUNNING') {
        let batch;
        try { batch = await this.gatewayBatch(row, 'RUNTIME_RECONCILIATION'); delete this.state.unreachableSince; }
        catch (gatewayError) {
          this.state.unreachableSince ??= this.now();
          // Both paths have been unavailable continuously for much longer than
          // the 90s claim lease. End this runtime technically; no item is reset.
          if (this.now() - this.state.unreachableSince >= INFRASTRUCTURE_LOSS_MS) { await this.recordError(new HostingError('UI_RUNNER_INFRASTRUCTURE_UNREACHABLE')); return this.stop('RECOVERING'); }
          throw gatewayError;
        }
        // A dead HTTP control port must not leave an idle/unresponsive process
        // billed forever after its claims have ended or the user cancelled.
        if (['COMPLETED', 'CANCELLED'].includes(batch.status)) { this.state.stage = 'RUNTIME_STATUS'; await this.recordError(new HostingError('UI_RUNNER_RUNTIME_CONTROL_UNAVAILABLE')); this.state.phase = batch.status; await this.save(); return this.stop(batch.status); }
      }
      this.state.stage = 'RUNTIME_STATUS';
      throw error;
    }
    if (status.phase === 'IDLE') { status = await this.control('/run', 'POST'); }
    this.state.updatedAt = this.now(); this.state.lastError = status.errorCode == null ? null : safeCode({ code: status.errorCode }, 'UI_RUNNER_RUNTIME_FAILED');
    this.state.lastErrorDetails = this.state.lastError ? { stage: this.state.stage } : null;
    if (status.phase === 'COMPLETED') {
      let batch;
      try { batch = await this.gatewayBatch(row, 'RUNTIME_RECONCILIATION'); }
      catch (error) { await this.recordError(error); return this.stop('RECOVERING'); }
      ensure(['COMPLETED', 'CANCELLED'].includes(batch.status), 'UI_RUNNER_RUNTIME_COMPLETION_UNCONFIRMED');
      this.state.exitCode = status.exitCode; this.state.phase = batch.status; await this.save(); return this.stop(batch.status);
    }
    if (status.phase === 'FAILED') {
      // Do not rerun a failed claim. A replacement process asks the Gateway for
      // QUEUED work; expired/finished items retain their terminal state in D1.
      let batch;
      try { batch = await this.gatewayBatch(row, 'RUNTIME_RECONCILIATION'); }
      catch (error) { await this.recordError(error); return this.stop('RECOVERING'); }
      const phase = ['COMPLETED', 'CANCELLED'].includes(batch.status) ? batch.status : 'RECOVERING';
      await this.save(); return this.stop(phase);
    }
    this.state.phase = 'RUNNING'; await this.save(); await this.schedule();
  }
}
