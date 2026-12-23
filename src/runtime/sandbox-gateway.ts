import { getSystemErrorMap } from 'node:util';
import { AgentCoreError } from '../errors';
import { readBytes } from '../http';
import { safeErrorMessage } from '../logging';
import { currentContext } from './context';

export interface RunOptions {
  cwd?: string;
  /** Total request timeout in milliseconds. Omit or set to 0 for 5 minutes. */
  timeoutMs?: number;
}

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface Entry {
  name: string;
  path: string;
  size: number;
  type: 'file' | 'directory' | 'symlink';
}

export class SandboxError extends AgentCoreError {
  constructor(override readonly code: string, message: string, readonly status?: number, readonly retryAfter?: string,
    readonly upstreamCode?: string) {
    super(message);
  }
}

interface UpstreamError {
  code?: unknown;
  message?: unknown;
}

function errorCode(value: unknown): string | undefined {
  // envd's /files API uses integer codes, while Connect and Node use strings.
  if (Number.isSafeInteger(value)) return String(value);
  if (typeof value === 'string' && /^[\w.-]{1,64}$/.test(value) && safeErrorMessage(value) === value) return value;
}

const systemReasons = new Set([...getSystemErrorMap().values()].flat());

// envd can quote the entire shell command before the actual system error.
// Only keep recognized reasons. Never infer an upstream code from this text.
function safeReason(message: unknown): string | undefined {
  if (typeof message !== 'string') return;
  if (/^cwd '.*' does not exist$/s.test(message)) return 'Working directory does not exist';
  if (/^path '.*' does not exist$/s.test(message)) return 'Path does not exist';
  const detail = message.replace(/^error (?:starting process|creating std\w+ pipe for command) '.*': /s, '');
  const cause = detail.slice(detail.lastIndexOf(':') + 1).trim();
  if (systemReasons.has(cause)) return cause;
  return detail.match(/\b(?:permission denied|access denied|forbidden|unauthorized|invalid signature|too many requests|deadline exceeded|timed out|upload pending)\b/i)?.[0]
    ?? detail.match(/\b(?:no such file or directory|not enough disk space|is a directory|already exists|not found|does not exist|ENOENT|EACCES)\b/i)?.[0];
}

function failure(code: string, summary: string, error?: UpstreamError, status?: number, retryAfter?: string) {
  const upstreamCode = errorCode(error?.code);
  const reason = safeReason(error?.message) ?? upstreamCode;
  return new SandboxError(code, reason ? `${summary}: ${reason}` : summary, status, retryAfter, upstreamCode);
}

async function readError(res: Response): Promise<UpstreamError | undefined> {
  // A partial download contains file data, even when its content type is JSON.
  if (res.status === 206) {
    await res.body?.cancel().catch(() => undefined);
    return;
  }
  try {
    const bytes = await readBytes(res, 8192, 'Sandbox error');
    const body = JSON.parse(new TextDecoder().decode(bytes));
    const error = body?.error && typeof body.error === 'object' ? body.error : body;
    return { code: error?.code ?? error?.Code, message: error?.message ?? error?.Message };
  } catch {
    // Keep the HTTP status and dispatch decision even if the error body is unreadable.
    return;
  }
}

const fsService = '/filesystem.Filesystem/';
const entryTypes: Record<string, Entry['type'] | undefined> = {
  FILE_TYPE_FILE: 'file', FILE_TYPE_DIRECTORY: 'directory', FILE_TYPE_SYMLINK: 'symlink',
};

interface WireEntry {
  name: string;
  path: string;
  size?: string;
  type: string;
  symlinkTarget?: string;
}

function toEntry(entry?: WireEntry): Entry | undefined {
  if (!entry) return undefined;
  const type = entry.symlinkTarget ? 'symlink' : entryTypes[entry.type];
  if (!type) return undefined;
  return { name: entry.name, path: entry.path, type, size: Number(entry.size ?? 0) };
}

function absolutePath(path: string) {
  if (!path.startsWith('/')) throw new SandboxError('InvalidArgument', 'Sandbox paths must be absolute');
  return path;
}

function fileRoute(path: string) {
  return '/files?' + new URLSearchParams({ path: absolutePath(path), username: 'root' });
}

function startFrame(command: string, cwd?: string) {
  const json = Buffer.from(JSON.stringify({ process: { cmd: '/bin/bash', args: ['-l', '-c', command], cwd }, stdin: false }));
  const header = Buffer.alloc(5);
  header.writeUInt32BE(json.length, 1);
  return Buffer.concat([header, json]);
}

// Connect streams wrap each JSON message in a flag byte and a four-byte length.
// Process exit and the final Connect status are independent acknowledgements.
function commandResult(bytes: Buffer, status: number): CommandResult {
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let started = false;
  let exitCode: number | undefined;
  for (let offset = 0; offset + 5 <= bytes.length;) {
    const flags = bytes[offset];
    const length = bytes.readUInt32BE(offset + 1);
    offset += 5;
    if (offset + length > bytes.length) break;
    const frame = JSON.parse(bytes.toString('utf8', offset, offset + length));
    offset += length;
    if (flags === 2) {
      if (frame.error) {
        if (!started) throw failure('OperationFailed', 'Sandbox rejected the command', frame.error, status);
        throw failure('OutcomeUnknown', 'Command stream ended without a confirmed result', frame.error, status);
      }
      if (started && exitCode !== undefined && offset === bytes.length) {
        return { stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString(), exitCode };
      }
      break;
    }
    if (flags !== 0) break;
    const event = frame.event;
    if (!started && !event?.start) break;
    if (event?.start) started = true;
    if (event?.data?.stdout) stdout.push(Buffer.from(event.data.stdout, 'base64'));
    if (event?.data?.stderr) stderr.push(Buffer.from(event.data.stderr, 'base64'));
    if (event?.end) exitCode = event.end.exitCode ?? 0;
  }
  throw new SandboxError('OutcomeUnknown', 'Command stream ended without a confirmed result', status);
}

export class SandboxGateway {
  constructor(private readonly endpoint: string, private readonly sessionId: string, private readonly environmentId: string) {}

  private async request<T>(route: string, init: RequestInit, mutation: boolean, read: (res: Response) => Promise<T>): Promise<T> {
    const context = currentContext(false);
    const signal = context?.signal && init.signal
      ? AbortSignal.any([context.signal, init.signal])
      : context?.signal ?? init.signal;
    signal?.throwIfAborted();
    let res: Response | undefined;
    try {
      res = await fetch(this.endpoint + route, {
        ...init, signal, redirect: 'manual',
        headers: {
          ...init.headers,
          'X-Session-Id': encodeURIComponent(this.sessionId),
          'X-Environment-Id': this.environmentId,
          'X-Channel-Type': context?.headers['x-channel-type'] || 'api',
        },
      });
      if (res.ok) return await read(res);
      const error = await readError(res);
      if (res.headers.get('X-Tool-Dispatch') === 'not-forwarded') {
        throw failure('NotForwarded', 'Tool request was not executed (HTTP ' + res.status + ')', error,
          res.status, res.headers.get('Retry-After') ?? undefined);
      }
      if (route === fsService + 'MakeDir' && res.status === 409 && error?.code === 'already_exists') {
        return read(Response.json({}));
      }
      const uncertain = mutation && (res.status === 408 || res.status === 429 || res.status >= 500);
      throw failure(uncertain ? 'OutcomeUnknown' : 'OperationFailed', 'Tool request returned HTTP ' + res.status, error, res.status);
    } catch (error) {
      if (error instanceof SandboxError) throw error;
      if (!mutation) signal?.throwIfAborted();
      // A lost response cannot confirm whether a command or file mutation executed.
      const network = error as (NodeJS.ErrnoException & { cause?: NodeJS.ErrnoException }) | undefined;
      const code = network?.cause?.code ?? network?.code;
      throw failure(mutation ? 'OutcomeUnknown' : 'OperationFailed', 'Could not complete the tool request',
        { code: typeof code === 'string' ? code : undefined }, res?.status);
    }
  }

  async run(command: string, { cwd, timeoutMs = 0 }: RunOptions = {}): Promise<CommandResult> {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 2_147_483_647) {
      throw new SandboxError('InvalidArgument', 'timeoutMs must be a nonnegative Node.js timer duration');
    }
    const timeout = timeoutMs || 300_000;
    const deadline = AbortSignal.timeout(timeout);
    return this.request('/process.Process/Start', {
      method: 'POST', body: startFrame(command, cwd),
      signal: deadline,
      headers: { 'Content-Type': 'application/connect+json', 'Connect-Protocol-Version': '1', 'Connect-Timeout-Ms': String(timeout) },
    }, true, async res => commandResult(Buffer.from(await res.arrayBuffer()), res.status));
  }

  private rpc(method: string, args: object, mutation: boolean): Promise<{ entries?: WireEntry[]; entry?: WireEntry }> {
    return this.request(fsService + method, {
      method: 'POST', body: JSON.stringify(args),
      headers: { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1' },
    }, mutation, res => res.json());
  }

  async list(path: string): Promise<Entry[]> {
    const { entries } = await this.rpc('ListDir', { path: absolutePath(path), depth: 1 }, false);
    return (entries ?? []).map(toEntry).filter((entry): entry is Entry => entry !== undefined);
  }

  async stat(path: string): Promise<Entry> {
    const reply = await this.rpc('Stat', { path: absolutePath(path) }, false);
    const entry = toEntry(reply.entry);
    if (!entry) throw new SandboxError('OperationFailed', 'Stat returned no file entry');
    return entry;
  }

  async read(path: string): Promise<Buffer> {
    return this.request(fileRoute(path), {}, false, async res => {
      if (res.status === 200) return Buffer.from(await res.arrayBuffer());
      throw failure('OperationFailed', `File read returned HTTP ${res.status}`, await readError(res), res.status);
    });
  }

  async write(path: string, data: Uint8Array): Promise<void> {
    const route = fileRoute(path);
    const form = new FormData();
    form.append('file', new Blob([Uint8Array.from(data)]), path);
    await this.request(route, { method: 'POST', body: form }, true, async res => {
      if (res.status !== 200 && res.status !== 201) {
        throw failure('OutcomeUnknown', `File write returned HTTP ${res.status}`, await readError(res), res.status);
      }
      await res.body?.cancel().catch(() => undefined);
    });
  }

  async mkdir(path: string): Promise<void> {
    await this.rpc('MakeDir', { path: absolutePath(path) }, true);
  }

  async remove(path: string): Promise<void> {
    await this.rpc('Remove', { path: absolutePath(path) }, true);
  }

  async rename(oldPath: string, newPath: string): Promise<Entry> {
    const reply = await this.rpc('Move', { source: absolutePath(oldPath), destination: absolutePath(newPath) }, true);
    const entry = toEntry(reply.entry);
    if (!entry) throw new SandboxError('OutcomeUnknown', 'Move returned no file entry');
    return entry;
  }
}
