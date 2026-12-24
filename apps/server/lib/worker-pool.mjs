import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';

const PYTHON_WORKER_LOOP = `
import contextlib, io, json, os, sys, traceback

_res_fd = os.fdopen(3, 'w', encoding='utf-8', buffering=1, closefd=False)
_base_env = dict(os.environ)

for _line in sys.stdin:
    _line = _line.strip()
    if not _line:
        continue
    try:
        _req = json.loads(_line)
    except Exception:
        continue
    _id = _req.get('id')
    _code = _req.get('code') or ''
    _cwd = _req.get('cwd') or os.getcwd()
    _env = _req.get('env')
    _max_out = int(_req.get('maxOutputBytes') or 65536)
    _out_buf = io.StringIO()
    _err_buf = io.StringIO()
    _exit_code = 0

    try:
        os.chdir(_cwd)
        if isinstance(_env, dict):
            os.environ.clear()
            os.environ.update({str(k): str(v) for k, v in _env.items() if v is not None})
        _ns = {'__name__': '__main__'}
        with contextlib.redirect_stdout(_out_buf), contextlib.redirect_stderr(_err_buf):
            exec(compile(_code, '<emma-python>', 'exec'), _ns)
    except SystemExit as _se:
        if _se.code is None:
            _exit_code = 0
        elif isinstance(_se.code, int):
            _exit_code = _se.code
        else:
            _exit_code = 1
            _err_buf.write(str(_se.code) + '\\n')
    except BaseException:
        _exit_code = 1
        traceback.print_exc(file=_err_buf)
    finally:
        os.environ.clear()
        os.environ.update(_base_env)

    _stdout = _out_buf.getvalue()
    _stderr = _err_buf.getvalue()
    if len(_stdout) > _max_out:
        _stdout = _stdout[:_max_out] + '\\n[truncated]'
    if len(_stderr) > _max_out:
        _stderr = _stderr[:_max_out] + '\\n[truncated]'
    _res_fd.write(json.dumps({
        'id': _id,
        'exitCode': int(_exit_code),
        'stdout': _stdout,
        'stderr': _stderr
    }) + '\\n')
    _res_fd.flush()
`;

const JS_WORKER_BOOTSTRAP = `
const { parentPort } = require('node:worker_threads');
const crypto = require('node:crypto');

const OPS = {
  hashBatch: ({ items = [], algorithm = 'sha256' }) =>
    items.map(item => crypto.createHash(algorithm).update(String(item ?? '')).digest('hex')),
  jsonParseMany: ({ texts = [] }) =>
    texts.map(text => JSON.parse(String(text))),
  jsonStringifyMany: ({ items = [] }) =>
    items.map(item => JSON.stringify(item)),
  regexMatchMany: ({ items = [], texts = null, pattern = '', flags = 'i' }) => {
    const re = new RegExp(String(pattern || ''), String(flags || 'i'));
    const list = Array.isArray(texts) ? texts : items;
    return list.map(item => {
      re.lastIndex = 0;
      return re.test(String(item ?? ''));
    });
  },
  textScoreMany: ({ items = [], terms = [] }) => {
    const cleanTerms = Array.isArray(terms)
      ? terms.map(t => String(t || '').trim().toLowerCase()).filter(Boolean)
      : [];
    return items.map(item => {
      const hay = String(item ?? '').toLowerCase();
      if (!cleanTerms.length) return 0;
      let score = 0;
      for (const term of cleanTerms) {
        if (hay.includes(term)) score += 1;
      }
      return score;
    });
  },
  evalTransform: ({ fnSource, input }) => {
    const fn = new Function('input', '"use strict"; return (' + fnSource + ')(input);');
    return fn(input);
  }
};

parentPort.on('message', async (msg) => {
  const { id, op, payload } = msg || {};
  try {
    const handler = OPS[op];
    if (!handler) throw new Error('Unknown JS worker op: ' + op);
    const result = await handler(payload || {});
    parentPort.postMessage({ id, ok: true, result });
  } catch (error) {
    parentPort.postMessage({ id, ok: false, error: error && error.message ? error.message : String(error) });
  }
});
`;

export class WarmPythonPool {
  constructor({ hardware = null, idleTimeoutMs = 45_000, pythonBinary = 'python3' } = {}) {
    this.hardware = hardware;
    this.idleTimeoutMs = Math.max(2_000, Number(idleTimeoutMs) || 45_000);
    this.pythonBinary = pythonBinary;
    this.workers = new Set();
    this.idleQueue = [];
    this.waiters = [];
    this.closed = false;
    this.totalExecuted = 0;
    this.totalWarmHits = 0;
  }

  maxWorkers() {
    const cpuCap = this.hardware?.snapshotSync?.()?.profile?.lanes?.cpu;
    return Math.max(1, Number(cpuCap) || 4);
  }

  #createWorker() {
    const child = spawn(this.pythonBinary, ['-u', '-c', PYTHON_WORKER_LOOP], {
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      windowsHide: true
    });
    child.unref?.();
    const resPipe = child.stdio[3];
    const worker = {
      id: randomUUID(),
      child,
      resPipe,
      busy: false,
      dead: false,
      currentTask: null,
      idleTimer: null,
      buffer: '',
      uses: 0
    };

    const failCurrent = (err) => {
      if (!worker.currentTask) return;
      const task = worker.currentTask;
      worker.currentTask = null;
      clearTimeout(task.timer);
      task.reject(err);
    };

    const cleanup = (err = null) => {
      if (worker.dead) return;
      worker.dead = true;
      if (worker.idleTimer) clearTimeout(worker.idleTimer);
      worker.idleTimer = null;
      this.workers.delete(worker);
      const idx = this.idleQueue.indexOf(worker);
      if (idx >= 0) this.idleQueue.splice(idx, 1);
      try { child.kill('SIGKILL'); } catch {}
      if (err) failCurrent(err);
      if (!this.closed && this.waiters.length > 0 && this.workers.size < this.maxWorkers()) {
        const next = this.waiters.shift();
        try {
          const fresh = this.#createWorker();
          fresh.busy = true;
          this.#setRef(fresh, true);
          next.resolve(fresh);
        } catch (spawnErr) {
          next.reject(spawnErr);
        }
      }
    };

    resPipe.on('data', chunk => {
      worker.buffer += chunk.toString('utf8');
      let nl = worker.buffer.indexOf('\n');
      while (nl >= 0) {
        const line = worker.buffer.slice(0, nl).trim();
        worker.buffer = worker.buffer.slice(nl + 1);
        nl = worker.buffer.indexOf('\n');
        if (!line) continue;
        let parsed;
        try { parsed = JSON.parse(line); } catch { continue; }
        if (worker.currentTask && parsed.id === worker.currentTask.id) {
          const task = worker.currentTask;
          worker.currentTask = null;
          clearTimeout(task.timer);
          task.resolve(parsed);
        }
      }
    });

    child.on('error', err => cleanup(err));
    child.on('exit', (code) => {
      cleanup(new Error(`Python warm worker exited (${code ?? 'signal'}).`));
    });
    resPipe.on('error', err => cleanup(err));
    child.stdin.on('error', err => cleanup(err));

    this.workers.add(worker);
    return worker;
  }

  #setRef(worker, active) {
    const fn = active ? 'ref' : 'unref';
    worker?.child?.[fn]?.();
    worker?.resPipe?.[fn]?.();
    worker?.child?.stdin?.[fn]?.();
    worker?.child?.stdout?.[fn]?.();
    worker?.child?.stderr?.[fn]?.();
  }

  #scheduleIdleReap(worker) {
    if (worker.idleTimer) clearTimeout(worker.idleTimer);
    worker.idleTimer = setTimeout(() => {
      if (worker.busy || worker.dead) return;
      worker.dead = true;
      this.workers.delete(worker);
      const idx = this.idleQueue.indexOf(worker);
      if (idx >= 0) this.idleQueue.splice(idx, 1);
      try { worker.child.kill('SIGKILL'); } catch {}
    }, this.idleTimeoutMs);
    worker.idleTimer.unref?.();
  }

  async #acquireWorker() {
    if (this.closed) throw new Error('WarmPythonPool is closed.');
    while (this.idleQueue.length > 0) {
      const w = this.idleQueue.pop();
      if (w && !w.dead) {
        if (w.idleTimer) clearTimeout(w.idleTimer);
        w.idleTimer = null;
        w.busy = true;
        this.#setRef(w, true);
        return w;
      }
    }
    if (this.workers.size < this.maxWorkers()) {
      const w = this.#createWorker();
      w.busy = true;
      this.#setRef(w, true);
      return w;
    }
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }

  #releaseWorker(worker) {
    if (!worker || worker.dead) {
      if (this.waiters.length > 0 && !this.closed && this.workers.size < this.maxWorkers()) {
        const next = this.waiters.shift();
        const fresh = this.#createWorker();
        fresh.busy = true;
        this.#setRef(fresh, true);
        next.resolve(fresh);
      }
      return;
    }
    if (this.closed) {
      worker.dead = true;
      this.workers.delete(worker);
      try { worker.child.kill('SIGKILL'); } catch {}
      return;
    }
    if (this.waiters.length > 0) {
      const next = this.waiters.shift();
      worker.busy = true;
      this.#setRef(worker, true);
      next.resolve(worker);
      return;
    }
    worker.busy = false;
    this.#setRef(worker, false);
    this.idleQueue.push(worker);
    this.#scheduleIdleReap(worker);
  }

  async execute({ code, workspace, env = process.env, timeoutMs = 15_000, maxOutputBytes = 65_536 } = {}) {
    if (this.closed) throw new Error('WarmPythonPool is closed.');
    const startedAt = Date.now();
    const worker = await this.#acquireWorker();
    const wasWarm = worker.uses > 0;
    worker.uses += 1;
    this.totalExecuted += 1;
    if (wasWarm) this.totalWarmHits += 1;

    const reqId = randomUUID();
    const safeTimeout = Math.max(50, Number(timeoutMs) || 120_000);
    const cleanEnv = Object.fromEntries(
      Object.entries(env || process.env).filter(([, v]) => v !== undefined && v !== null)
    );

    try {
      const payload = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          worker.currentTask = null;
          worker.dead = true;
          this.workers.delete(worker);
          try { worker.child.kill('SIGKILL'); } catch {}
          resolve({
            id: reqId,
            exitCode: null,
            stdout: '',
            stderr: `Python execution exceeded ${safeTimeout}ms timeout.`,
            timedOut: true
          });
        }, safeTimeout);
        timer.unref?.();

        worker.currentTask = { id: reqId, resolve, reject, timer };
        const serialized = JSON.stringify({
          id: reqId,
          code: String(code || ''),
          cwd: workspace || process.cwd(),
          env: cleanEnv,
          maxOutputBytes
        }) + '\n';
        worker.child.stdin.write(serialized);
      });

      const durationMs = Date.now() - startedAt;
      return {
        exitCode: payload.timedOut ? null : (payload.exitCode ?? 0),
        stdout: String(payload.stdout || ''),
        stderr: String(payload.stderr || ''),
        timedOut: Boolean(payload.timedOut),
        durationMs,
        warmHit: wasWarm
      };
    } finally {
      this.#releaseWorker(worker);
    }
  }

  warmUp(count = 1) {
    if (this.closed) return 0;
    const target = Math.min(this.maxWorkers(), Math.max(0, Math.floor(Number(count) || 0)));
    let spawned = 0;
    while (this.workers.size < target) {
      const worker = this.#createWorker();
      worker.busy = false;
      this.#setRef(worker, false);
      this.idleQueue.push(worker);
      this.#scheduleIdleReap(worker);
      spawned += 1;
    }
    return spawned;
  }

  stats() {
    return {
      activeWorkers: this.workers.size,
      idleWorkers: this.idleQueue.length,
      maxWorkers: this.maxWorkers(),
      totalExecuted: this.totalExecuted,
      totalWarmHits: this.totalWarmHits
    };
  }

  close() {
    this.closed = true;
    while (this.waiters.length > 0) {
      this.waiters.shift().reject(new Error('WarmPythonPool closed.'));
    }
    for (const worker of [...this.workers]) {
      worker.dead = true;
      if (worker.idleTimer) clearTimeout(worker.idleTimer);
      if (worker.currentTask) {
        clearTimeout(worker.currentTask.timer);
        worker.currentTask.reject(new Error('WarmPythonPool closed.'));
        worker.currentTask = null;
      }
      try { worker.child.kill('SIGKILL'); } catch {}
    }
    this.workers.clear();
    this.idleQueue.length = 0;
  }
}

export class JsWorkerPool {
  constructor({ hardware = null, idleTimeoutMs = 45_000 } = {}) {
    this.hardware = hardware;
    this.idleTimeoutMs = Math.max(2_000, Number(idleTimeoutMs) || 45_000);
    this.workers = new Set();
    this.idleQueue = [];
    this.waiters = [];
    this.closed = false;
    this.totalExecuted = 0;
  }

  maxWorkers() {
    const cpuCap = this.hardware?.snapshotSync?.()?.profile?.lanes?.cpu;
    return Math.max(1, Number(cpuCap) || 4);
  }

  #spawnWorker() {
    const thread = new Worker(JS_WORKER_BOOTSTRAP, { eval: true });
    thread.unref?.();
    const wrapper = {
      thread,
      busy: false,
      dead: false,
      current: null,
      idleTimer: null
    };

    const killWrapper = (err = null) => {
      if (wrapper.dead) return;
      wrapper.dead = true;
      if (wrapper.idleTimer) clearTimeout(wrapper.idleTimer);
      this.workers.delete(wrapper);
      const idx = this.idleQueue.indexOf(wrapper);
      if (idx >= 0) this.idleQueue.splice(idx, 1);
      try { thread.terminate(); } catch {}
      if (wrapper.current) {
        const cur = wrapper.current;
        wrapper.current = null;
        clearTimeout(cur.timer);
        cur.reject(err || new Error('JS worker terminated.'));
      }
    };

    thread.on('message', msg => {
      if (!wrapper.current || msg?.id !== wrapper.current.id) return;
      const cur = wrapper.current;
      wrapper.current = null;
      clearTimeout(cur.timer);
      if (msg.ok) cur.resolve(msg.result);
      else cur.reject(new Error(msg.error || 'JS worker task failed.'));
    });
    thread.on('error', err => killWrapper(err));
    thread.on('exit', code => {
      if (!wrapper.dead) killWrapper(new Error(`JS worker exited (${code}).`));
    });

    this.workers.add(wrapper);
    return wrapper;
  }

  #scheduleIdleReap(wrapper) {
    if (wrapper.idleTimer) clearTimeout(wrapper.idleTimer);
    wrapper.idleTimer = setTimeout(() => {
      if (wrapper.busy || wrapper.dead) return;
      wrapper.dead = true;
      this.workers.delete(wrapper);
      const idx = this.idleQueue.indexOf(wrapper);
      if (idx >= 0) this.idleQueue.splice(idx, 1);
      try { wrapper.thread.terminate(); } catch {}
    }, this.idleTimeoutMs);
    wrapper.idleTimer.unref?.();
  }

  async #acquire() {
    if (this.closed) throw new Error('JsWorkerPool is closed.');
    while (this.idleQueue.length > 0) {
      const w = this.idleQueue.pop();
      if (w && !w.dead) {
        if (w.idleTimer) clearTimeout(w.idleTimer);
        w.idleTimer = null;
        w.busy = true;
        w.thread.ref?.();
        return w;
      }
    }
    if (this.workers.size < this.maxWorkers()) {
      const w = this.#spawnWorker();
      w.busy = true;
      w.thread.ref?.();
      return w;
    }
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }

  #release(wrapper) {
    if (!wrapper || wrapper.dead || this.closed) {
      if (wrapper && !wrapper.dead && this.closed) {
        wrapper.dead = true;
        this.workers.delete(wrapper);
        try { wrapper.thread.terminate(); } catch {}
      }
      if (this.waiters.length > 0 && !this.closed && this.workers.size < this.maxWorkers()) {
        const next = this.waiters.shift();
        const fresh = this.#spawnWorker();
        fresh.busy = true;
        fresh.thread.ref?.();
        next.resolve(fresh);
      }
      return;
    }
    if (this.waiters.length > 0) {
      const next = this.waiters.shift();
      wrapper.busy = true;
      wrapper.thread.ref?.();
      next.resolve(wrapper);
      return;
    }
    wrapper.busy = false;
    wrapper.thread.unref?.();
    this.idleQueue.push(wrapper);
    this.#scheduleIdleReap(wrapper);
  }

  async run(op, payload = {}, { timeoutMs = 15_000 } = {}) {
    if (this.closed) throw new Error('JsWorkerPool is closed.');
    const wrapper = await this.#acquire();
    this.totalExecuted += 1;
    const id = randomUUID();
    const safeTimeout = Math.max(200, Number(timeoutMs) || 15_000);
    try {
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          wrapper.current = null;
          wrapper.dead = true;
          this.workers.delete(wrapper);
          try { wrapper.thread.terminate(); } catch {}
          reject(new Error(`JS worker op "${op}" timed out after ${safeTimeout}ms.`));
        }, safeTimeout);
        timer.unref?.();
        wrapper.current = { id, resolve, reject, timer };
        wrapper.thread.postMessage({ id, op, payload });
      });
    } finally {
      this.#release(wrapper);
    }
  }

  warmUp(count = 1) {
    if (this.closed) return 0;
    const target = Math.min(this.maxWorkers(), Math.max(0, Math.floor(Number(count) || 0)));
    let spawned = 0;
    while (this.workers.size < target) {
      const wrapper = this.#spawnWorker();
      wrapper.busy = false;
      wrapper.thread.unref?.();
      this.idleQueue.push(wrapper);
      this.#scheduleIdleReap(wrapper);
      spawned += 1;
    }
    return spawned;
  }

  async runBatch(op, items = [], { batchSize = null, timeoutMs = 15_000, extraPayload = {} } = {}) {
    const list = Array.isArray(items) ? items : [];
    if (list.length === 0) return [];
    const workersCap = this.maxWorkers();
    if (workersCap <= 1 || list.length <= 1) {
      const key = op === 'jsonParseMany' ? 'texts' : 'items';
      const single = await this.run(op, { ...extraPayload, [key]: list }, { timeoutMs });
      return Array.isArray(single) ? single : [single];
    }
    const effectiveBatchSize = batchSize && Number(batchSize) > 0
      ? Math.max(1, Math.floor(Number(batchSize)))
      : Math.max(1, Math.ceil(list.length / workersCap));
    const chunks = [];
    for (let i = 0; i < list.length; i += effectiveBatchSize) {
      chunks.push(list.slice(i, i + effectiveBatchSize));
    }
    const key = op === 'jsonParseMany' ? 'texts' : 'items';
    const chunkResults = await Promise.all(
      chunks.map(chunk => this.run(op, { ...extraPayload, [key]: chunk }, { timeoutMs }))
    );
    const merged = [];
    for (const part of chunkResults) {
      if (Array.isArray(part)) merged.push(...part);
      else merged.push(part);
    }
    return merged;
  }

  stats() {
    return {
      activeWorkers: this.workers.size,
      idleWorkers: this.idleQueue.length,
      maxWorkers: this.maxWorkers(),
      totalExecuted: this.totalExecuted
    };
  }

  close() {
    this.closed = true;
    while (this.waiters.length > 0) {
      this.waiters.shift().reject(new Error('JsWorkerPool closed.'));
    }
    for (const w of [...this.workers]) {
      w.dead = true;
      if (w.idleTimer) clearTimeout(w.idleTimer);
      if (w.current) {
        clearTimeout(w.current.timer);
        w.current.reject(new Error('JsWorkerPool closed.'));
        w.current = null;
      }
      try { w.thread.terminate(); } catch {}
    }
    this.workers.clear();
    this.idleQueue.length = 0;
  }
}
