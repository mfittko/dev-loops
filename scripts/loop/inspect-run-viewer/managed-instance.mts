import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { SpawnOptions } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_HOST,
  DEFAULT_PORT,
  formatInspectRunViewerUrl,
  isMissingLsofError,
  listListeningPidsForPort,
  normalizeCliRepoOption,
} from './listener.mts';

export const INSPECT_RUN_VIEWER_SURFACE_ID = 'inspect-run-viewer';
export const INSPECT_RUN_VIEWER_MANAGED_RECORD_PATH = '.pi/ui-servers/inspect-run-viewer.json';
const VIEWER_SCRIPT_PATH = fileURLToPath(new URL('../inspect-run-viewer.mts', import.meta.url));

interface LaunchArgs {
  repo: string | null;
  host: string;
  port: number;
}

interface ManagedRecord {
  schemaVersion: number;
  surfaceId: string;
  argsFingerprint: string;
  launchArgs: LaunchArgs;
  host: string;
  port: number;
  url: string;
  pid: number;
  startedAt: string;
  cwd: string;
}

interface InvalidRecord {
  invalidRecord: true;
  parseError: string;
}

interface RecordSnapshot {
  recordPath: string;
  record: ManagedRecord | null;
  state: string;
  url: string | null;
  detail: string;
  listeners: number[];
}

interface LifecycleResult {
  state: string;
  url: string | null;
  detail: string;
  warning?: string | null;
  recordPath?: string;
  record?: ManagedRecord | null;
  startedFresh?: boolean;
  reusedExisting?: boolean;
  resumedExisting?: boolean;
}

interface LifecycleRequest {
  repoRoot?: string;
  repo?: string | null;
}

type ListListeningPids = (port: number) => Promise<number[]>;
type IsProcessAlive = (pid: number) => Promise<boolean>;
type StopManagedProcess = (pid: number) => unknown;
type Wait = (ms: number) => Promise<unknown>;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeListenerDiscoveryError(error: unknown) {
  if (!isMissingLsofError(error)) {
    return error;
  }
  return new Error('inspect-run viewer lifecycle requires lsof/POSIX support to inspect local listeners; install lsof or use the script fallback.');
}

function normalizeRequestedRepo(repo: unknown) {
  if (repo === undefined || repo === null || `${repo}`.trim() === '') {
    return null;
  }
  return normalizeCliRepoOption(`${repo}`);
}

function requireRepoRoot(repoRoot: unknown) {
  if (typeof repoRoot !== 'string' || repoRoot.trim() === '') {
    throw new Error('inspect-run viewer lifecycle requires a repoRoot.');
  }
  return repoRoot;
}

function buildLaunchArgs(repo: string | null): LaunchArgs {
  return {
    repo,
    host: DEFAULT_HOST,
    port: DEFAULT_PORT,
  };
}

function buildArgsFingerprint(launchArgs: LaunchArgs) {
  return JSON.stringify({ repo: launchArgs.repo, host: launchArgs.host, port: launchArgs.port });
}

function buildRecordPayload({ repoRoot, launchArgs, pid, startedAt }: { repoRoot: string; launchArgs: LaunchArgs; pid: number; startedAt: string }): ManagedRecord {
  return {
    schemaVersion: 1,
    surfaceId: INSPECT_RUN_VIEWER_SURFACE_ID,
    argsFingerprint: buildArgsFingerprint(launchArgs),
    launchArgs,
    host: launchArgs.host,
    port: launchArgs.port,
    url: formatInspectRunViewerUrl(launchArgs.host, launchArgs.port),
    pid,
    startedAt,
    cwd: repoRoot,
  };
}

// The record is parsed JSON.
function isManagedRecordShape(record: any) {
  return Boolean(record)
    && record.surfaceId === INSPECT_RUN_VIEWER_SURFACE_ID
    && record.schemaVersion === 1
    && Number.isInteger(record.pid)
    && record.pid > 0
    && record.host === DEFAULT_HOST
    && record.port === DEFAULT_PORT
    && record.launchArgs
    && record.launchArgs.host === DEFAULT_HOST
    && record.launchArgs.port === DEFAULT_PORT;
}

function baseUrlForRecord(record: ManagedRecord | null | undefined) {
  const host = record?.host ?? DEFAULT_HOST;
  const port = record?.port ?? DEFAULT_PORT;
  return formatInspectRunViewerUrl(host, port);
}

function buildOperatorUrl(record: ManagedRecord | null, requestedRepo: string | null) {
  const baseUrl = baseUrlForRecord(record);
  const managedRepo = record?.launchArgs?.repo ?? null;
  if (requestedRepo === null || managedRepo !== null) {
    return baseUrl;
  }
  const url = new URL(baseUrl);
  url.searchParams.set('scope', requestedRepo);
  return url.toString().replace(/\/$/, '');
}

function canServeRequestedRepo(record: ManagedRecord | null, requestedRepo: string | null) {
  if (!record) {
    return false;
  }
  if (requestedRepo === null) {
    return true;
  }
  const managedRepo = record.launchArgs?.repo ?? null;
  return managedRepo === null || managedRepo === requestedRepo;
}

async function defaultIsProcessAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    if (error?.code === 'ESRCH') {
      return false;
    }
    throw error;
  }
}

// `/healthz` answers from memory. Probing `/` instead used to render the whole
// dashboard (inbox search + snapshot fan-out) just to prove the port was live,
// which is what made starting the viewer slow.
async function defaultHealthcheck(baseUrl: string) {
  try {
    const response = await fetch(new URL('/healthz', baseUrl), { method: 'GET' });
    return response.status === 200;
  } catch {
    return false;
  }
}

export function buildManagedServerInvocation({ repo, host, port }: LaunchArgs) {
  const args = [VIEWER_SCRIPT_PATH, '--host', host, '--port', String(port)];
  if (repo !== null) {
    args.push('--repo', repo);
  }
  const command = process.versions.bun ? (globalThis as { Bun?: { which(name: string): string | null } }).Bun?.which('node') : process.execPath;
  if (!command) throw new Error('inspect-run viewer lifecycle requires Node on PATH.');
  return { command, args };
}

async function defaultLaunchManagedServer({ repoRoot, repo, host, port }: LaunchArgs & { repoRoot: string; url?: string }) {
  const { command, args } = buildManagedServerInvocation({ repo, host, port });
  return await new Promise<{ pid?: number }>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: repoRoot,
      detached: true,
      stdio: 'ignore',
      env: process.env,
    });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve({ pid: child.pid });
    });
  });
}

async function defaultStopManagedProcess(pid: number) {
  process.kill(pid, 'SIGTERM');
}

export function buildOpenBrowserInvocation(url: string, platform: NodeJS.Platform = process.platform) {
  let command: string;
  let args: string[];
  let options: SpawnOptions = { detached: true, stdio: 'ignore' };
  switch (platform) {
    case 'darwin':
      command = 'open';
      args = [url];
      break;
    case 'win32':
      command = 'cmd';
      args = ['/c', 'start', '""', `"${`${url}`.replaceAll('"', '""')}"`];
      options = { detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true };
      break;
    default:
      command = 'xdg-open';
      args = [url];
      break;
  }

  return { command, args, options };
}

async function defaultOpenBrowser(url: string) {
  const { command, args, options } = buildOpenBrowserInvocation(url);
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, options);
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

async function readManagedRecord(recordPath: string): Promise<(ManagedRecord & { invalidRecord?: undefined }) | InvalidRecord | null> {
  try {
    return JSON.parse(await readFile(recordPath, 'utf8'));
  } catch (error: any) {
    if (error?.code === 'ENOENT') {
      return null;
    }
    if (error instanceof SyntaxError || error?.code === 'EISDIR') {
      return {
        invalidRecord: true,
        parseError: error.message,
      };
    }
    throw error;
  }
}

async function writeManagedRecord(recordPath: string, payload: ManagedRecord) {
  await mkdir(path.dirname(recordPath), { recursive: true });
  await writeFile(recordPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

async function removeManagedRecord(recordPath: string) {
  await rm(recordPath, { force: true, recursive: true });
}

async function stopManagedProcessSafely(pid: number, { stopManagedProcessImpl }: { stopManagedProcessImpl: StopManagedProcess }) {
  try {
    await stopManagedProcessImpl(pid);
  } catch (error: any) {
    if (error?.code !== 'ESRCH') {
      throw error;
    }
  }
}

async function waitForManagedExit(record: ManagedRecord, { isProcessAliveImpl, listListeningPidsImpl: listListeningPids, waitImpl, nowMsImpl, timeoutMs = 3000, pollIntervalMs = 100 }: {
  isProcessAliveImpl: IsProcessAlive;
  listListeningPidsImpl: ListListeningPids;
  waitImpl: Wait;
  nowMsImpl: () => number;
  timeoutMs?: number;
  pollIntervalMs?: number;
}) {
  if (!record?.pid) {
    return true;
  }
  const deadline = nowMsImpl() + timeoutMs;
  while (nowMsImpl() < deadline) {
    const [alive, listeners] = await Promise.all([
      isProcessAliveImpl(record.pid),
      listListeningPids(record.port ?? DEFAULT_PORT),
    ]);
    if (!alive && !listeners.includes(record.pid)) {
      return true;
    }
    await waitImpl(pollIntervalMs);
  }

  const [alive, listeners] = await Promise.all([
    isProcessAliveImpl(record.pid),
    listListeningPids(record.port ?? DEFAULT_PORT),
  ]);
  return !alive && !listeners.includes(record.pid);
}

function buildFailedStopResult({ record, recordPath, detail }: { record: ManagedRecord; recordPath: string; detail: string }): LifecycleResult {
  return {
    state: 'stale_record',
    url: baseUrlForRecord(record),
    detail,
    warning: null,
    recordPath,
    record,
  };
}

function summarizeRunning(record: ManagedRecord | null, requestedRepo: string | null) {
  return {
    state: 'running',
    url: buildOperatorUrl(record, requestedRepo),
    detail: 'Managed inspect-run viewer is running.',
  };
}

export function createInspectRunViewerLifecycleManager({
  listListeningPidsImpl = listListeningPidsForPort,
  isProcessAliveImpl = defaultIsProcessAlive,
  healthcheckUrlImpl = defaultHealthcheck,
  launchManagedServerImpl = defaultLaunchManagedServer,
  stopManagedProcessImpl = defaultStopManagedProcess,
  openBrowserImpl = defaultOpenBrowser,
  nowImpl = () => new Date().toISOString(),
  nowMsImpl = () => Date.now(),
  waitImpl = sleep,
}: {
  listListeningPidsImpl?: ListListeningPids;
  isProcessAliveImpl?: IsProcessAlive;
  healthcheckUrlImpl?: (baseUrl: string) => Promise<boolean>;
  launchManagedServerImpl?: (launch: LaunchArgs & { repoRoot: string; url: string }) => Promise<{ pid?: number }>;
  stopManagedProcessImpl?: StopManagedProcess;
  openBrowserImpl?: (url: string) => unknown;
  nowImpl?: () => string;
  nowMsImpl?: () => number;
  waitImpl?: Wait;
} = {}) {
  async function listListeningPids(port: number) {
    try {
      return await listListeningPidsImpl(port);
    } catch (error) {
      throw normalizeListenerDiscoveryError(error);
    }
  }

  async function inspectRecord({ repoRoot }: LifecycleRequest): Promise<RecordSnapshot> {
    const recordPath = path.join(requireRepoRoot(repoRoot), INSPECT_RUN_VIEWER_MANAGED_RECORD_PATH);
    const record = await readManagedRecord(recordPath);
    if (record?.invalidRecord === true || (record !== null && !isManagedRecordShape(record))) {
      return {
        recordPath,
        record: null,
        state: 'stale_record',
        url: formatInspectRunViewerUrl(DEFAULT_HOST, DEFAULT_PORT),
        detail: 'The managed inspect-run viewer record is invalid or unreadable; delete `.pi/ui-servers/inspect-run-viewer.json` and reopen the viewer.',
        listeners: await listListeningPids(DEFAULT_PORT),
      };
    }
    if (!record) {
      const listeners = await listListeningPids(DEFAULT_PORT);
      if (listeners.length > 0) {
        return {
          recordPath,
          record: null,
          state: 'conflict_unmanaged_listener',
          url: formatInspectRunViewerUrl(DEFAULT_HOST, DEFAULT_PORT),
          detail: `Port ${DEFAULT_PORT} is occupied by an unmanaged listener.`,
          listeners,
        };
      }
      return {
        recordPath,
        record: null,
        state: 'stopped',
        url: null,
        detail: 'No managed inspect-run viewer is recorded.',
        listeners: [],
      };
    }

    const listeners = await listListeningPids(record.port ?? DEFAULT_PORT);
    const alive = typeof record.pid === 'number' && record.pid > 0
      ? await isProcessAliveImpl(record.pid)
      : false;
    const listening = alive && listeners.includes(record.pid);
    const healthy = listening ? await healthcheckUrlImpl(baseUrlForRecord(record)) : false;

    if (alive && listening && healthy) {
      return {
        recordPath,
        record,
        state: 'running',
        url: baseUrlForRecord(record),
        detail: 'Managed inspect-run viewer is running.',
        listeners,
      };
    }

    return {
      recordPath,
      record,
      state: 'stale_record',
      url: baseUrlForRecord(record),
      detail: 'The managed inspect-run viewer record is stale.',
      listeners,
    };
  }

  async function stopAndWait(record: ManagedRecord) {
    await stopManagedProcessSafely(record.pid, { stopManagedProcessImpl });
    return waitForManagedExit(record, {
      isProcessAliveImpl,
      listListeningPidsImpl: listListeningPids,
      waitImpl,
      nowMsImpl,
    });
  }

  // Returns the failed-stop result, or null after it removed the record. Signals only a live recorded pid that owns the port.
  async function clearStaleRecord(snapshot: RecordSnapshot) {
    if (snapshot.record?.pid
      && snapshot.listeners.includes(snapshot.record.pid)
      && await isProcessAliveImpl(snapshot.record.pid)) {
      const exited = await stopAndWait(snapshot.record);
      if (!exited) {
        return buildFailedStopResult({
          record: snapshot.record,
          recordPath: snapshot.recordPath,
          detail: 'Managed inspect-run viewer stayed bound to the port after SIGTERM; keeping the stale record for manual cleanup.',
        });
      }
    }
    await removeManagedRecord(snapshot.recordPath);
    return null;
  }

  async function startFresh({ repoRoot, requestedRepo }: { repoRoot: string; requestedRepo: string | null }): Promise<LifecycleResult> {
    const launchArgs = buildLaunchArgs(requestedRepo);
    const recordPath = path.join(repoRoot, INSPECT_RUN_VIEWER_MANAGED_RECORD_PATH);
    const baseUrl = formatInspectRunViewerUrl(launchArgs.host, launchArgs.port);
    // Never signal a listener here: only the managed record PID proves ownership.
    const foreignListeners = (await listListeningPids(launchArgs.port)).filter((pid) => pid !== process.pid);
    if (foreignListeners.length > 0) {
      return {
        state: 'conflict_unmanaged_listener',
        url: baseUrl,
        detail: `Port ${launchArgs.port} is occupied by an unmanaged listener.`,
        warning: null,
        recordPath,
      };
    }

    const { pid } = await launchManagedServerImpl({
      repoRoot,
      repo: requestedRepo,
      host: launchArgs.host,
      port: launchArgs.port,
      url: baseUrl,
    });
    if (pid === undefined || !Number.isInteger(pid) || pid <= 0) {
      throw new Error('inspect-run viewer launch must return a positive integer pid');
    }
    const record = buildRecordPayload({ repoRoot, launchArgs, pid, startedAt: nowImpl() });

    try {
      const deadline = nowMsImpl() + 8000;
      while (nowMsImpl() < deadline) {
        const [alive, healthy] = await Promise.all([
          isProcessAliveImpl(pid),
          healthcheckUrlImpl(baseUrl),
        ]);
        if (!alive) {
          throw new Error('inspect-run viewer exited before becoming healthy');
        }
        if (healthy) {
          await writeManagedRecord(recordPath, record);
          return {
            state: 'running',
            url: buildOperatorUrl(record, requestedRepo),
            detail: 'Started a managed inspect-run viewer.',
            warning: null,
            recordPath,
            record,
            startedFresh: true,
            reusedExisting: false,
            resumedExisting: false,
          };
        }
        await waitImpl(100);
      }
      throw new Error('inspect-run viewer did not become healthy before the startup timeout');
    } catch (error) {
      if (await isProcessAliveImpl(pid)) {
        await stopManagedProcessSafely(pid, { stopManagedProcessImpl });
      }
      await waitForManagedExit(record, {
        isProcessAliveImpl,
        listListeningPidsImpl: listListeningPids,
        waitImpl,
        nowMsImpl,
      });
      throw error;
    }
  }

  async function maybeOpenBrowser(result: LifecycleResult): Promise<LifecycleResult> {
    if (result.state !== 'running' || typeof result.url !== 'string' || result.url.length === 0) {
      return result;
    }
    try {
      await openBrowserImpl(result.url);
      return result;
    } catch (error) {
      return {
        ...result,
        warning: error instanceof Error ? error.message : String(error),
      };
    }
  }

  return {
    async open({ repoRoot, repo }: LifecycleRequest = {}): Promise<LifecycleResult> {
      const requestedRepo = normalizeRequestedRepo(repo);
      const snapshot = await inspectRecord({ repoRoot });
      if (snapshot.state === 'running' && canServeRequestedRepo(snapshot.record, requestedRepo)) {
        return maybeOpenBrowser({
          ...summarizeRunning(snapshot.record, requestedRepo),
          warning: null,
          recordPath: snapshot.recordPath,
          record: snapshot.record,
          startedFresh: false,
          reusedExisting: true,
          resumedExisting: false,
        });
      }

      if (snapshot.state === 'running' && snapshot.record) {
        const exited = await stopAndWait(snapshot.record);
        if (!exited) {
          return {
            ...buildFailedStopResult({
              record: snapshot.record,
              recordPath: snapshot.recordPath,
              detail: 'Managed inspect-run viewer did not stop after SIGTERM; keeping the managed record instead of replacing it.',
            }),
            startedFresh: false,
            reusedExisting: false,
            resumedExisting: false,
          };
        }
        await removeManagedRecord(snapshot.recordPath);
      } else if (snapshot.state === 'stale_record') {
        const failed = await clearStaleRecord(snapshot);
        if (failed) {
          return { ...failed, startedFresh: false, reusedExisting: false, resumedExisting: false };
        }
      }

      // inspectRecord above refused a missing repoRoot.
      return maybeOpenBrowser(await startFresh({ repoRoot: repoRoot!, requestedRepo }));
    },

    async resume({ repoRoot, repo }: LifecycleRequest = {}): Promise<LifecycleResult> {
      const requestedRepo = normalizeRequestedRepo(repo);
      const snapshot = await inspectRecord({ repoRoot });
      if (snapshot.state === 'running' && canServeRequestedRepo(snapshot.record, requestedRepo)) {
        return {
          ...summarizeRunning(snapshot.record, requestedRepo),
          warning: null,
          recordPath: snapshot.recordPath,
          record: snapshot.record,
          startedFresh: false,
          reusedExisting: false,
          resumedExisting: true,
        };
      }
      return {
        state: snapshot.state === 'conflict_unmanaged_listener' ? 'conflict_unmanaged_listener' : 'stopped',
        url: snapshot.state === 'conflict_unmanaged_listener' ? snapshot.url : null,
        detail: 'No managed inspect-run viewer is running; use `/dev-loops inspect open`.',
        warning: null,
        recordPath: snapshot.recordPath,
        record: snapshot.record,
        startedFresh: false,
        reusedExisting: false,
        resumedExisting: false,
      };
    },

    async status({ repoRoot, repo }: LifecycleRequest = {}): Promise<LifecycleResult> {
      const requestedRepo = normalizeRequestedRepo(repo);
      const snapshot = await inspectRecord({ repoRoot });
      if (snapshot.state === 'running') {
        if (!canServeRequestedRepo(snapshot.record, requestedRepo)) {
          return {
            state: 'stopped',
            url: null,
            detail: 'A different managed inspect-run viewer is running; use `open` to replace it for this repo.',
            warning: null,
            recordPath: snapshot.recordPath,
            record: snapshot.record,
          };
        }
        return {
          ...summarizeRunning(snapshot.record, requestedRepo),
          warning: null,
          recordPath: snapshot.recordPath,
          record: snapshot.record,
        };
      }
      return {
        state: snapshot.state,
        url: snapshot.url,
        detail: snapshot.detail,
        warning: null,
        recordPath: snapshot.recordPath,
        record: snapshot.record,
      };
    },

    async stop({ repoRoot, repo }: LifecycleRequest = {}): Promise<LifecycleResult> {
      const requestedRepo = normalizeRequestedRepo(repo);
      const snapshot = await inspectRecord({ repoRoot });
      if (snapshot.state === 'running' && snapshot.record && canServeRequestedRepo(snapshot.record, requestedRepo)) {
        const exited = await stopAndWait(snapshot.record);
        if (!exited) {
          return buildFailedStopResult({
            record: snapshot.record,
            recordPath: snapshot.recordPath,
            detail: 'Managed inspect-run viewer did not stop after SIGTERM; keeping the managed record.',
          });
        }
        await removeManagedRecord(snapshot.recordPath);
        const listeners = await listListeningPids(snapshot.record.port ?? DEFAULT_PORT);
        if (listeners.length > 0) {
          return {
            state: 'conflict_unmanaged_listener',
            url: baseUrlForRecord(snapshot.record),
            detail: 'Stopped the managed inspect-run viewer, but another listener is still using the port.',
            warning: null,
            recordPath: snapshot.recordPath,
            record: null,
          };
        }
        return {
          state: 'stopped',
          url: null,
          detail: 'Stopped the managed inspect-run viewer.',
          warning: null,
          recordPath: snapshot.recordPath,
          record: null,
        };
      }

      if (snapshot.state === 'running' && snapshot.record && !canServeRequestedRepo(snapshot.record, requestedRepo)) {
        return {
          state: 'stopped',
          url: null,
          detail: 'A different managed inspect-run viewer is running; stop without `--repo` or use `open` to replace it for this repo.',
          warning: null,
          recordPath: snapshot.recordPath,
          record: snapshot.record,
        };
      }

      if (snapshot.state === 'stale_record') {
        const failed = await clearStaleRecord(snapshot);
        if (failed) {
          return failed;
        }
        const listeners = await listListeningPids(snapshot.record?.port ?? DEFAULT_PORT);
        return {
          state: listeners.length > 0 ? 'conflict_unmanaged_listener' : 'stopped',
          url: listeners.length > 0 ? baseUrlForRecord(snapshot.record) : null,
          detail: listeners.length > 0
            ? 'Cleared the stale managed record, but the port is still occupied by an unmanaged listener.'
            : 'Cleared the stale managed inspect-run viewer record.',
          warning: null,
          recordPath: snapshot.recordPath,
          record: null,
        };
      }

      return {
        state: snapshot.state,
        url: snapshot.state === 'conflict_unmanaged_listener' ? snapshot.url : null,
        detail: snapshot.detail,
        warning: null,
        recordPath: snapshot.recordPath,
        record: null,
      };
    },

    async restart({ repoRoot, repo }: LifecycleRequest = {}): Promise<LifecycleResult> {
      const requestedRepo = normalizeRequestedRepo(repo);
      const snapshot = await inspectRecord({ repoRoot });
      const restartRepo = snapshot.record?.launchArgs?.repo ?? requestedRepo;

      if (snapshot.state === 'running' && snapshot.record) {
        if (requestedRepo !== null && !canServeRequestedRepo(snapshot.record, requestedRepo)) {
          return {
            state: 'stopped',
            url: null,
            detail: 'Restart uses the managed instance arguments; stop/open to switch repos.',
            warning: null,
            recordPath: snapshot.recordPath,
            record: snapshot.record,
          };
        }
        const exited = await stopAndWait(snapshot.record);
        if (!exited) {
          return buildFailedStopResult({
            record: snapshot.record,
            recordPath: snapshot.recordPath,
            detail: 'Managed inspect-run viewer did not stop after SIGTERM; keeping the managed record instead of restarting it.',
          });
        }
        await removeManagedRecord(snapshot.recordPath);
      } else if (snapshot.state === 'stale_record') {
        const failed = await clearStaleRecord(snapshot);
        if (failed) {
          return failed;
        }
      }

      const restarted = await startFresh({ repoRoot: repoRoot!, requestedRepo: restartRepo });
      return restarted.state === 'running'
        ? {
            ...restarted,
            detail: 'Restarted the managed inspect-run viewer.',
          }
        : restarted;
    },
  };
}
