const { Worker } = require('worker_threads');
const crypto = require('crypto');
const { Cache } = require('memory-cache');
const path = require('path');

const { ENV } = require('../utils/constants.cjs');
const { resolveDbPath } = require('../utils/dbPath.cjs');
const { normalizeImportTaskId } = require('../utils/normalize.cjs');

class PersistenceService {
  constructor(ctx, dbPath) {
    this.ctx = ctx;
    this.logger = ctx?.logger;

    const rawPath = dbPath || ENV.PERSISTENCE_DB_PATH || './data/workflows.db';
    const finalPath = resolveDbPath(rawPath);

    this.cache = new Cache();
    this._initSettled = false;
    this.initPromise = new Promise((resolve, reject) => {
      this.resolveInit = (...args) => {
        if (this._initSettled) return;
        this._initSettled = true;
        resolve(...args);
      };
      this.rejectInit = (...args) => {
        if (this._initSettled) return;
        this._initSettled = true;
        reject(...args);
      };
    });
    this.pendingRequests = new Map();
    // sessionId -> Promise (the current read-merge-write chain for that session's context).
    // Serializes updateSessionContext / updateSession's context-merge branch so concurrent
    // callers can't both read the same pre-update context and clobber each other's writes.
    this.contextLocks = new Map();

    try {
      const workerPath = path.resolve(__dirname, 'persistenceWorker.cjs');
      this.worker = new Worker(workerPath, {
        workerData: { dbPath: finalPath },
      });

      this.worker.on('message', (msg) => {
        if (msg.id === 'init') {
          if (msg.success) {
            this._initSuccess = true;
            this.resolveInit();
          } else {
            this.rejectInit(new Error(msg.error));
          }
          return;
        }
        const { id, result, error } = msg;
        const pending = this.pendingRequests.get(id);
        if (pending) {
          this.pendingRequests.delete(id);
          if (error) pending.reject(new Error(error));
          else pending.resolve(result);
        }
      });

      this.worker.on('error', (err) => {
        this.logger?.error?.(
          `[PersistenceService] Worker thread error: ${err.message}`
        );

        // If the worker crashes before init has resolved, initPromise would
        // otherwise hang forever since nothing else ever settles it.
        // rejectInit() is idempotent (guarded by _initSettled), so it's safe
        // to call unconditionally here even on a later, post-init error.
        this.rejectInit(err);

        // STEADY-STATE HARDENING: any request already in flight when the
        // worker dies would otherwise be orphaned forever (its resolve/
        // reject pair never called, leaving the caller's await hanging).
        // Reject everything still pending so callers fail fast instead.
        // (Covers the init-crash case too: _postMessage always awaits
        // initPromise before adding to pendingRequests, so a pre-init crash
        // leaves this map empty and rejectInit() above is what unblocks
        // those callers.)
        this._rejectAllPending(
          `Persistence worker thread error: ${err.message}`
        );
      });

      this.worker.on('exit', (code) => {
        // worker.terminate() (used by our own close()) always reports a
        // non-zero exit code, so only log at error level for exits we
        // didn't initiate ourselves - otherwise every normal shutdown would
        // be logged as if the worker had crashed.
        if (code !== 0 && !this._closing) {
          this.logger?.error?.(
            `[PersistenceService] Worker thread exited unexpectedly with code ${code}`
          );
        }
        // STEADY-STATE HARDENING: drain any requests left in flight so their
        // callers are notified instead of hanging indefinitely. A no-op if
        // close() already drained them.
        this._rejectAllPending(
          `Persistence worker thread exited with code ${code}`
        );
      });

      this.logger?.info(
        `[PersistenceService] SUCCESS: Spawning background SQLite worker thread for: ${finalPath}`
      );
    } catch (err) {
      if (this.logger) {
        this.logger.error(
          `[PersistenceService] FATAL ERROR during worker spawn: ${err.message}`
        );
      } else {
        console.error(
          `[PersistenceService] FATAL ERROR during worker spawn: ${err.message}`
        );
      }
      throw err;
    }
  }

  /**
   * STEADY-STATE HARDENING: rejects every request currently awaiting a
   * response from the worker thread and clears the map. Used when the
   * worker dies (or is deliberately shut down) after init has already
   * completed, so in-flight callers are notified instead of hanging
   * forever on a promise that will never resolve or reject otherwise.
   *
   * NOTE: this intentionally does not touch `initPromise`/`rejectInit` -
   * the init-time crash path is handled separately (see #70).
   */
  _rejectAllPending(reason) {
    if (this.pendingRequests.size === 0) return;

    const error = reason instanceof Error ? reason : new Error(reason);
    for (const { reject } of this.pendingRequests.values()) {
      reject(error);
    }
    this.pendingRequests.clear();
  }

  async _postMessage(action, sql, params) {
    await this.initPromise;
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      this.pendingRequests.set(id, { resolve, reject });
      this.worker.postMessage({ id, action, sql, params });
    });
  }

  async _run(sql, ...params) {
    return this._postMessage('run', sql, params);
  }

  async _get(sql, ...params) {
    return this._postMessage('get', sql, params);
  }

  async _all(sql, ...params) {
    return this._postMessage('all', sql, params);
  }

  async _exec(sql) {
    return this._postMessage('exec', sql);
  }

  /**
   * Runs several statements as one transaction in the worker.
   *
   * `queries` is an array of `{ sql, params, action }`, applied in order.
   * Prefer this over firing separate `_run` calls in parallel: the worker
   * executes statements one at a time, so parallel calls interleave with
   * whatever else is writing, and each carries its own rejection.
   */
  async _transaction(queries) {
    await this.initPromise;
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      this.pendingRequests.set(id, { resolve, reject });
      this.worker.postMessage({ id, action: 'transaction', queries });
    });
  }

  _initSchema() {
    // Schema initialized inside the worker thread on startup
  }

  // --- Queue Job Management ---

  async saveQueueJob(job) {
    await this._run(
      `
      INSERT OR REPLACE INTO queue_jobs (
        job_id, queue_name, job_type, data_json, status, priority, 
        attempts, max_attempts, run_at, created_at, updated_at, 
        result_json, error_message
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      job.id,
      job.queue,
      job.type,
      JSON.stringify(job.data),
      job.status,
      job.priority,
      job.attempts,
      job.maxAttempts,
      job.runAt ? job.runAt.toISOString() : null,
      job.createdAt.toISOString(),
      job.updatedAt.toISOString(),
      job.result ? JSON.stringify(job.result) : null,
      job.error
    );
  }

  async getPendingQueueJobs() {
    const rows = await this._all(
      "SELECT * FROM queue_jobs WHERE status = 'waiting' AND (run_at IS NULL OR run_at <= CURRENT_TIMESTAMP) ORDER BY priority DESC, created_at ASC"
    );

    return rows.map((row) => ({
      id: row.job_id,
      queue: row.queue_name,
      type: row.job_type,
      data: JSON.parse(row.data_json),
      status: row.status,
      priority: row.priority,
      attempts: row.attempts,
      maxAttempts: row.max_attempts,
      runAt: row.run_at ? new Date(row.run_at) : null,
      createdAt: new Date(row.created_at),
      updatedAt: new Date(row.updated_at),
      result: row.result_json ? JSON.parse(row.result_json) : null,
      error: row.error_message,
    }));
  }

  async deleteQueueJob(jobId) {
    await this._run('DELETE FROM queue_jobs WHERE job_id = ?', jobId);
  }

  async getSystemSetting(key) {
    const row = await this._get(
      'SELECT setting_value FROM system_settings WHERE setting_key = ?',
      key
    );
    return row ? row.setting_value : null;
  }

  async saveSystemSetting(key, value) {
    await this._run(
      'INSERT OR REPLACE INTO system_settings (setting_key, setting_value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)',
      key,
      value
    );
  }

  async createSession({
    sessionId,
    flowType,
    status,
    context,
    currentSteps,
    correlationId,
    sessionName,
  }) {
    const now = new Date().toISOString();
    await this._run(
      `
      INSERT OR REPLACE INTO workflow_sessions (
        session_id, flow_type, status, context_json, current_steps_json, correlation_id, session_name, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      sessionId,
      flowType,
      status,
      JSON.stringify(context || {}),
      JSON.stringify(currentSteps || []),
      correlationId || null,
      sessionName || null,
      now,
      now
    );

    this.cache.del(sessionId);
    return this.getSession(sessionId);
  }

  async getCompletedSessions() {
    const rows = await this._all(
      "SELECT * FROM workflow_sessions WHERE status = 'COMPLETED' AND flow_type != 'delete' ORDER BY created_at DESC"
    );
    return rows.map((row) => this._parseSession(row));
  }

  async getIncompleteSessions() {
    const rows = await this._all(
      "SELECT * FROM workflow_sessions WHERE status NOT IN ('COMPLETED', 'FAILED', 'CANCELLED') ORDER BY created_at DESC"
    );
    return rows.map((row) => this._parseSession(row));
  }

  async getSession(sessionId) {
    const cachedSession = this.cache.get(sessionId);
    if (cachedSession) return cachedSession;

    const row = await this._get(
      'SELECT * FROM workflow_sessions WHERE session_id = ?',
      sessionId
    );

    return row ? this._parseSession(row) : null;
  }

  async getLatestSession() {
    const row = await this._get(
      'SELECT * FROM workflow_sessions ORDER BY created_at DESC LIMIT 1'
    );

    return row ? this._parseSession(row) : null;
  }

  async getLatestCompletedSession() {
    const row = await this._get(
      "SELECT * FROM workflow_sessions WHERE status = 'COMPLETED' ORDER BY created_at DESC LIMIT 1"
    );

    return row ? this._parseSession(row) : null;
  }

  _parseSession(row) {
    const session = {
      session_id: row.session_id,
      flow_type: row.flow_type,
      status: row.status,
      session_name: row.session_name,
      error_message: row.error_message,
      error_stack: row.error_stack,
      errorReferenceCode: row.error_reference_code,
      context: JSON.parse(row.context_json),
      currentSteps: JSON.parse(row.current_steps_json),
      correlationId: row.correlation_id,
      version: row.version,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
    this.cache.put(session.session_id, session, 60000); // 1 minute cache
    return session;
  }

  async getAllSessions() {
    const rows = await this._all(
      'SELECT * FROM workflow_sessions ORDER BY created_at DESC'
    );
    return rows.map((row) => ({
      session_id: row.session_id,
      flow_type: row.flow_type,
      status: row.status,
      session_name: row.session_name,
      error_message: row.error_message,
      error_stack: row.error_stack,
      errorReferenceCode: row.error_reference_code,
      context: JSON.parse(row.context_json),
      currentSteps: JSON.parse(row.current_steps_json),
      correlationId: row.correlation_id,
      version: row.version,
      created_at: row.created_at,
      updated_at: row.updated_at,
    }));
  }

  async updateSessionStatus(sessionId, status) {
    const now = new Date().toISOString();
    await this._run(
      'UPDATE workflow_sessions SET status = ?, updated_at = ? WHERE session_id = ?',
      status,
      now,
      sessionId
    );
    this.cache.del(sessionId);
    return this.getSession(sessionId);
  }

  async updateSessionCurrentSteps(sessionId, currentSteps) {
    const now = new Date().toISOString();
    await this._run(
      'UPDATE workflow_sessions SET current_steps_json = ?, updated_at = ? WHERE session_id = ?',
      JSON.stringify(currentSteps),
      now,
      sessionId
    );
    this.cache.del(sessionId);
    return this.getSession(sessionId);
  }

  /**
   * Runs `fn` serialized per `sessionId`, chaining it onto whatever
   * read-merge-write work is already queued for that session.
   *
   * Mirrors the sessionLocks chaining pattern in batchCallbackService.js:
   * a Map from sessionId -> Promise represents the tail of the current
   * processing chain. Each call attaches itself to that tail, then (once it
   * is the last link) removes itself from the map so it doesn't leak.
   *
   * Unlike batchCallbackService's fire-and-forget usage, callers here need
   * the result/error of `fn` itself, so the outer promise resolves/rejects
   * based on `fn`, while the tracked chain promise always settles (so a
   * failure never wedges subsequent callers for the same session).
   */
  _runWithContextLock(sessionId, fn) {
    const existingLock = this.contextLocks.get(sessionId) || Promise.resolve();

    let settle;
    const resultPromise = new Promise((resolve) => {
      settle = resolve;
    });

    const newLock = existingLock
      .then(fn)
      .then(
        (value) => settle({ ok: true, value }),
        (error) => settle({ ok: false, error })
      )
      .finally(() => {
        // Cleanup: if this was the last link in the chain, remove the entry.
        if (this.contextLocks.get(sessionId) === newLock) {
          this.contextLocks.delete(sessionId);
        }
      });

    this.contextLocks.set(sessionId, newLock);

    return resultPromise.then(({ ok, value, error }) => {
      if (!ok) throw error;
      return value;
    });
  }

  async updateSessionContext(sessionId, newContext) {
    return this._runWithContextLock(sessionId, async () => {
      const now = new Date().toISOString();
      const session = await this.getSession(sessionId);
      if (!session) return null;

      const mergedContext = { ...session.context, ...newContext };

      await this._run(
        'UPDATE workflow_sessions SET context_json = ?, updated_at = ? WHERE session_id = ?',
        JSON.stringify(mergedContext),
        now,
        sessionId
      );
      this.cache.del(sessionId);
      return this.getSession(sessionId);
    });
  }

  async updateSession(
    sessionId,
    { status, context, currentSteps, correlationId }
  ) {
    return this._runWithContextLock(sessionId, async () => {
      const now = new Date().toISOString();
      const sets = ['updated_at = ?'];
      const params = [now];

      const currentSession = await this.getSession(sessionId);
      if (!currentSession) return null;

      if (status) {
        sets.push('status = ?');
        params.push(status);
      }
      if (context) {
        const mergedContext = { ...currentSession.context, ...context };
        sets.push('context_json = ?');
        params.push(JSON.stringify(mergedContext));
      }
      if (currentSteps) {
        sets.push('current_steps_json = ?');
        params.push(JSON.stringify(currentSteps));
      }
      if (correlationId) {
        sets.push('correlation_id = ?');
        params.push(correlationId);
      }

      params.push(sessionId);
      await this._run(
        `UPDATE workflow_sessions SET ${sets.join(', ')} WHERE session_id = ?`,
        ...params
      );
      this.cache.del(sessionId);
      return this.getSession(sessionId);
    });
  }

  /**
   * The status stopping a dependency from ever being satisfied, or null if it
   * may still get there.
   *
   * `verifyDependencyReady` answers "is it ready", which cannot tell "not yet"
   * from "never". A dependent step that reads only the former pauses on every
   * advancement tick and never records anything, so a dependency that ends
   * FAILED or BLOCKED would stall its dependents indefinitely (#172).
   */
  async getDependencyBlocker(sessionId, dependencyStepKey) {
    const batches = await this.getBatchesForSession(sessionId);
    const dependencyBatches = (batches || []).filter(
      (b) => b.step_key === dependencyStepKey
    );

    if (dependencyBatches.length === 0) {
      return null;
    }

    const terminal = [
      'COMPLETED',
      'BYPASSED',
      'SYNCHRONOUS',
      'FAILED',
      'BLOCKED',
    ];

    if (!dependencyBatches.every((b) => terminal.includes(b.status))) {
      return null;
    }

    const blocked = dependencyBatches.find((b) =>
      ['FAILED', 'BLOCKED'].includes(b.status)
    );

    return blocked
      ? { status: blocked.status, reason: blocked.status_reason || null }
      : null;
  }

  async verifyDependencyReady(sessionId, dependencyStepKey) {
    const batches = await this.getBatchesForSession(sessionId);
    if (!batches || batches.length === 0) return false;

    const dependencyBatches = batches.filter(
      (b) => b.step_key === dependencyStepKey
    );
    if (dependencyBatches.length === 0) return false;

    // BLOCKED is deliberately absent: the step was asked for and could not be
    // attempted, so nothing downstream should treat it as satisfied (#172).
    return dependencyBatches.every((b) =>
      ['COMPLETED', 'BYPASSED', 'SYNCHRONOUS'].includes(b.status)
    );
  }

  async tryFinalizeSession(sessionId) {
    const now = new Date().toISOString();
    const result = await this._run(
      `
      UPDATE workflow_sessions 
      SET status = 'COMPLETED', current_steps_json = '[]', updated_at = ?
      WHERE session_id = ? AND status NOT IN ('COMPLETED', 'FAILED')
      `,
      now,
      sessionId
    );

    if (result && result.changes > 0) {
      this.cache.del(sessionId);
      return true;
    }
    return false;
  }

  async tryFailSession(
    sessionId,
    errorMessage = null,
    errorReferenceCode = null,
    errorStack = null
  ) {
    const now = new Date().toISOString();
    const result = await this._run(
      `
      UPDATE workflow_sessions 
      SET status = 'FAILED', error_message = ?, error_reference_code = ?, error_stack = ?, current_steps_json = '[]', updated_at = ?
      WHERE session_id = ? AND status NOT IN ('COMPLETED', 'FAILED')
      `,
      errorMessage,
      errorReferenceCode,
      errorStack,
      now,
      sessionId
    );

    if (result && result.changes > 0) {
      this.cache.del(sessionId);
      return true;
    }
    return false;
  }

  async tryCancelSession(sessionId) {
    const now = new Date().toISOString();
    const result = await this._run(
      `
      UPDATE workflow_sessions 
      SET status = 'CANCELLED', current_steps_json = '[]', updated_at = ?
      WHERE session_id = ? AND status NOT IN ('COMPLETED', 'FAILED', 'CANCELLED')
      `,
      now,
      sessionId
    );

    if (result && result.changes > 0) {
      this.cache.del(sessionId);
      return true;
    }
    return false;
  }

  /**
   * Moves a FAILED session back to STARTED so the engine will advance it again.
   *
   * The edge the state machine was missing. `tryFinalizeSession`,
   * `tryFailSession` and `tryCancelSession` all guard on
   * `status NOT IN ('COMPLETED', 'FAILED')`, so every transition out of STARTED
   * is one-way and a failed session can never be re-entered - which makes
   * resuming one impossible for any consumer, not just the one that asked.
   *
   * Guarded on FAILED alone, and deliberately narrower than its counterparts'
   * NOT IN: a COMPLETED session has nothing to resume and a running one is
   * already being advanced, so reviving either would race the orchestrator. The
   * error fields go with the status, or a revived session keeps reporting the
   * failure it has just been asked to retry.
   *
   * Clearing the FAILED batch rows of whichever step is to be re-entered is the
   * caller's other half - see `clearFailedBatchesForStep`. A session revived
   * without it is advanced straight back into the same failed step, because
   * `executeNextStep` reads that step's state from rows this does not touch.
   */
  async tryReviveSession(sessionId) {
    const now = new Date().toISOString();
    const result = await this._run(
      `
      UPDATE workflow_sessions
      SET status = 'STARTED', error_message = NULL, error_reference_code = NULL, error_stack = NULL, current_steps_json = '[]', updated_at = ?
      WHERE session_id = ? AND status = 'FAILED'
      `,
      now,
      sessionId
    );

    if (result && result.changes > 0) {
      this.cache.del(sessionId);
      return true;
    }
    return false;
  }

  /**
   * `statusReason` says *why* a step ended as it did. `error_message` is for a
   * thrown error, and neither a step that had nothing to do nor one that could
   * not be attempted has thrown - both still owe the operator a reason (#172).
   *
   * `processedCount` used to be dropped here: the column was written as a
   * literal 0 while `completeSyncStep` passed a count in, so a synchronous
   * step always reported having processed nothing.
   */
  async createBatch({
    erc,
    sessionId,
    stepKey,
    status,
    processedCount = 0,
    totalCount,
    statusReason = null,
  }) {
    const now = new Date().toISOString();
    await this._run(
      `
      INSERT INTO workflow_batches (
        erc, session_id, step_key, status, processed_count, total_count, error_count, status_reason, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      erc,
      sessionId,
      stepKey,
      status,
      processedCount || 0,
      totalCount || 0,
      0,
      statusReason,
      now,
      now
    );

    this.cache.del(`batches-${sessionId}`);
    return this.getBatch(erc);
  }

  async getBatch(erc) {
    const cacheKey = `batch-${erc}`;
    const cached = this.cache.get(cacheKey);
    if (cached) return cached;

    const row = await this._get(
      'SELECT * FROM workflow_batches WHERE erc = ?',
      erc
    );
    if (row) {
      this.cache.put(cacheKey, row, 60000);
      return row;
    }
    return null;
  }

  async getBatchesForSession(sessionId) {
    const cacheKey = `batches-${sessionId}`;
    const cached = this.cache.get(cacheKey);
    if (cached) return cached;

    const rows = await this._all(
      'SELECT * FROM workflow_batches WHERE session_id = ?',
      sessionId
    );
    this.cache.put(cacheKey, rows, 30000);
    return rows;
  }

  /**
   * Removes the FAILED batch rows of one step, returning that step to PENDING.
   *
   * The inverse of `executeNextStep`'s derivation: a step holding a FAILED row
   * reads FAILED for as long as that row exists, and a step with no rows at all
   * reads PENDING. Until now `clearAll` was the only thing that removed a batch
   * row, and it removes every session there is.
   *
   * Scoped to a single step on purpose. Every other step's rows are what a
   * progress summary is totalled from, so clearing wider would erase the record
   * of work that actually completed. Two branches of a parallel can also both
   * end FAILED while only one of them may be re-entered.
   *
   * One transaction rather than a SELECT followed by a DELETE: the ERCs that
   * come back are the ones the DELETE removed, so the cache eviction below
   * cannot miss a row that turned FAILED between the two statements and leave
   * `getBatch` serving a row that is no longer there.
   *
   * Returns how many rows were removed.
   */
  async clearFailedBatchesForStep(sessionId, stepKey) {
    const [doomed] = await this._transaction([
      {
        action: 'all',
        params: [sessionId, stepKey],
        sql: "SELECT erc FROM workflow_batches WHERE session_id = ? AND step_key = ? AND status = 'FAILED'",
      },
      {
        action: 'run',
        params: [sessionId, stepKey],
        sql: "DELETE FROM workflow_batches WHERE session_id = ? AND step_key = ? AND status = 'FAILED'",
      },
    ]);

    if (doomed.length === 0) return 0;

    // Both caches, because `getBatch` keys on the ERC and
    // `getBatchesForSession` on the session, and a stale read of either puts
    // the step straight back into FAILED.
    this.cache.del(`batches-${sessionId}`);
    doomed.forEach((row) => this.cache.del(`batch-${row.erc}`));

    return doomed.length;
  }

  /**
   * A field this method does not recognise is discarded in silence, and that
   * has now cost two bugs: snake_case keys in `completeSyncStep` (#172) and
   * `completedCount` in `submitBatch` (#763), both of which left a finished
   * batch reporting a processed count of zero. The warning makes the next one
   * visible in the log rather than only in the report.
   */
  async updateBatch(
    erc,
    {
      status,
      downstreamBatchId,
      processedCount,
      totalCount,
      errorCount,
      errorMessage,
      ...unsupported
    }
  ) {
    const unsupportedKeys = Object.keys(unsupported);
    if (unsupportedKeys.length > 0) {
      this.logger?.warn?.(
        `updateBatch ignoring unsupported field(s) for batch ${erc}: ${unsupportedKeys.join(', ')}`
      );
    }

    const now = new Date().toISOString();
    const sets = ['updated_at = ?'];
    const params = [now];

    if (status) {
      sets.push('status = ?');
      params.push(status);
    }
    if (downstreamBatchId !== undefined) {
      sets.push('downstream_batch_id = ?');
      params.push(normalizeImportTaskId(downstreamBatchId));
    }
    if (processedCount !== undefined) {
      sets.push('processed_count = ?');
      params.push(processedCount);
    }
    if (totalCount !== undefined) {
      sets.push('total_count = ?');
      params.push(totalCount);
    }
    if (errorCount !== undefined) {
      sets.push('error_count = ?');
      params.push(errorCount);
    }
    if (errorMessage !== undefined) {
      sets.push('error_message = ?');
      params.push(errorMessage);
    }

    params.push(erc);
    await this._run(
      `UPDATE workflow_batches SET ${sets.join(', ')} WHERE erc = ?`,
      ...params
    );

    const batch = await this.getBatch(erc);
    if (batch) {
      this.cache.del(`batches-${batch.session_id}`);
      this.cache.del(`batch-${erc}`);
    }
    return this.getBatch(erc);
  }

  /**
   * Rows written before #321 hold an integral id as `"102.0"`, so the lookup
   * matches that spelling too.
   */
  async getBatchByDownstreamId(downstreamBatchId) {
    const id = normalizeImportTaskId(downstreamBatchId);
    return this._get(
      'SELECT * FROM workflow_batches WHERE downstream_batch_id IN (?, ?)',
      id,
      `${id}.0`
    );
  }

  async getEventsForSession(sessionId) {
    const rows = await this._all(
      'SELECT * FROM workflow_events WHERE session_id = ? ORDER BY timestamp ASC',
      sessionId
    );
    return rows.map((row) => ({
      ...row,
      details: row.details_json ? JSON.parse(row.details_json) : null,
    }));
  }

  async logWorkflowEvent({ sessionId, batchId, status, message, details }) {
    const now = new Date().toISOString();
    await this._run(
      `
      INSERT INTO workflow_events (timestamp, session_id, batch_id, status, message, details_json)
      VALUES (?, ?, ?, ?, ?, ?)
      `,
      now,
      sessionId,
      batchId || null,
      status,
      message,
      JSON.stringify(details || {})
    );
  }

  async getWorkflowKPIs() {
    const [totalRes, completedRes, failedRes, cancelledRes] = await Promise.all(
      [
        this._get('SELECT COUNT(*) as count FROM workflow_sessions'),
        this._get(
          "SELECT COUNT(*) as count FROM workflow_sessions WHERE status = 'COMPLETED'"
        ),
        this._get(
          "SELECT COUNT(*) as count FROM workflow_sessions WHERE status = 'FAILED'"
        ),
        this._get(
          "SELECT COUNT(*) as count FROM workflow_sessions WHERE status = 'CANCELLED'"
        ),
      ]
    );

    const totalSessions = totalRes?.count || 0;
    const completedSessions = completedRes?.count || 0;
    const failedSessions = failedRes?.count || 0;
    const cancelledSessions = cancelledRes?.count || 0;

    return {
      totalSessions,
      completedSessions,
      failedSessions,
      cancelledSessions,
      successRate:
        totalSessions > 0 ? (completedSessions / totalSessions) * 100 : 0,
    };
  }

  /**
   * Wipes the workflow history.
   *
   * The four deletes used to run through `Promise.all`, which took the whole
   * process down. workflow_events and workflow_batches reference
   * workflow_sessions, so a run still recording events while the sessions were
   * being deleted inserted a row whose parent had just gone, and SQLite raised
   * `FOREIGN KEY constraint failed`. `Promise.all` reports the first rejection
   * and abandons the rest, so the second failure had no handler and the
   * unhandled-rejection guard shut the service down mid-request.
   *
   * One transaction, children before parents, cannot interleave with another
   * writer and cannot leave a rejection behind.
   */
  async clearAll() {
    await this._transaction([
      { sql: 'DELETE FROM workflow_events' },
      { sql: 'DELETE FROM workflow_batches' },
      { sql: 'DELETE FROM workflow_sessions' },
      { sql: 'DELETE FROM queue_jobs' },
    ]);
    this.cache.clear();
  }

  /**
   * Removes history older than the cutoff. Same shape as clearAll, and it
   * matters more here: this runs on a schedule, so the parallel version could
   * take the service down at any moment rather than only on request.
   */
  async cleanup(cutoffTimestamp) {
    await this._transaction([
      {
        sql: 'DELETE FROM workflow_events WHERE timestamp < ?',
        params: [cutoffTimestamp],
      },
      {
        sql: 'DELETE FROM workflow_batches WHERE created_at < ?',
        params: [cutoffTimestamp],
      },
      {
        sql: 'DELETE FROM workflow_sessions WHERE created_at < ?',
        params: [cutoffTimestamp],
      },
      {
        sql: 'DELETE FROM queue_jobs WHERE created_at < ?',
        params: [cutoffTimestamp],
      },
    ]);
    this.cache.clear();
  }

  async ping() {
    try {
      await this._get('SELECT 1');
      return true;
    } catch (err) {
      this.logger?.error(
        `[PersistenceService] Database ping failed: ${err.message}`
      );
      return false;
    }
  }

  async close() {
    if (this.worker) {
      // Mark this as an intentional shutdown so the 'exit' listener doesn't
      // log it as an unexpected crash (worker.terminate() always reports a
      // non-zero exit code).
      this._closing = true;
      // Reject any requests still in flight before/while terminating so
      // callers don't hang forever waiting on a worker that's going away.
      this._rejectAllPending('Persistence worker is closing');
      if (!this._initSettled) {
        try {
          await Promise.race([
            this.initPromise,
            new Promise((resolve) => setTimeout(resolve, 500)),
          ]);
        } catch (_err) {
          // Worker failed during init
        }
      }
      if (this._initSuccess) {
        try {
          await Promise.race([
            this._postMessage('close'),
            new Promise((resolve) => setTimeout(resolve, 500)),
          ]);
        } catch (_err) {
          // If posting or closing fails, proceed to terminate
        }
      }
      await this.worker.terminate();
    }
  }
}

module.exports = PersistenceService;
