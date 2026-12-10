import { AgentCoreError } from '../errors';
import { currentContext } from './context';

export interface RunOptions {
  cwd?: string;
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
  constructor(override readonly code: string, message: string, readonly status?: number, readonly retryAfter?: string) {
    super(message);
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
function commandResult(bytes: Buffer): CommandResult {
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
      if (frame.error && !started) throw new SandboxError('OperationFailed', 'Sandbox rejected the command');
      if (!frame.error && started && exitCode !== undefined && offset === bytes.length) {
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
  throw new SandboxError('OutcomeUnknown', 'Command stream ended without a confirmed result');
}

export class SandboxGateway {
  constructor(private readonly endpoint: string, private readonly sessionId: string, private readonly environmentId: string) {}

  private async request<T>(route: string, init: RequestInit, mutation: boolean, read: (res: Response) => Promise<T>): Promise<T> {
    const context = currentContext(false);
    const signal = context?.signal && init.signal
      ? AbortSignal.any([context.signal, init.signal])
      : context?.signal ?? init.signal;
    signal?.throwIfAborted();
    try {
      const res = await fetch(this.endpoint + route, {
        ...init, signal, redirect: 'manual',
        headers: {
          ...init.headers,
          'X-Session-Id': encodeURIComponent(this.sessionId),
          'X-Environment-Id': this.environmentId,
          'X-Channel-Type': context?.headers['x-channel-type'] || 'api',
        },
      });
      if (res.ok) return await read(res);
      if (res.headers.get('X-Tool-Dispatch') === 'not-forwarded') {
        await res.body?.cancel().catch(() => undefined);
        throw new SandboxError('NotForwarded', 'Tool request was not executed (HTTP ' + res.status + ')',
          res.status, res.headers.get('Retry-After') ?? undefined);
      }
      if (route === fsService + 'MakeDir' && res.status === 409) {
        const error = await res.json().catch(() => undefined);
        if (error?.code === 'already_exists') return read(Response.json({}));
      } else {
        await res.body?.cancel().catch(() => undefined);
      }
      const uncertain = mutation && (res.status === 408 || res.status === 429 || res.status >= 500);
      throw new SandboxError(uncertain ? 'OutcomeUnknown' : 'OperationFailed', 'Tool request returned HTTP ' + res.status, res.status);
    } catch (error) {
      if (error instanceof SandboxError) throw error;
      if (!mutation) signal?.throwIfAborted();
      // A lost response cannot confirm whether a command or file mutation executed.
      throw new SandboxError(mutation ? 'OutcomeUnknown' : 'OperationFailed', 'Could not complete the tool request');
    }
  }

  async run(command: string, { cwd, timeoutMs = 0 }: RunOptions = {}): Promise<CommandResult> {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 2_147_483_647) {
      throw new SandboxError('InvalidArgument', 'timeoutMs must be a nonnegative Node.js timer duration');
    }
    const timeout = timeoutMs || 30_000;
    const deadline = AbortSignal.timeout(timeout);
    return this.request('/process.Process/Start', {
      method: 'POST', body: startFrame(command, cwd),
      signal: deadline,
      headers: { 'Content-Type': 'application/connect+json', 'Connect-Protocol-Version': '1', 'Connect-Timeout-Ms': String(timeout) },
    }, true, async res => commandResult(Buffer.from(await res.arrayBuffer())));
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
      await res.body?.cancel();
      throw new SandboxError('OperationFailed', `File read returned HTTP ${res.status}`);
    });
  }

  async write(path: string, data: Uint8Array): Promise<void> {
    const route = fileRoute(path);
    const form = new FormData();
    form.append('file', new Blob([Uint8Array.from(data)]), path);
    await this.request(route, { method: 'POST', body: form }, true, async res => {
      await res.body?.cancel().catch(() => undefined);
      if (res.status !== 200 && res.status !== 201) {
        throw new SandboxError('OutcomeUnknown', `File write returned HTTP ${res.status}`);
      }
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
