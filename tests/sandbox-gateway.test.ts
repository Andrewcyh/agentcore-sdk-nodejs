import { afterEach, expect, it, vi } from 'vitest';
import { SandboxError, SandboxGateway } from '../src/runtime/sandbox-gateway';

const gateway = new SandboxGateway('https://tools.example/base', 'session-1', 'tools-a');
afterEach(() => vi.unstubAllGlobals());

function frame(message: object, flags = 0) {
  const json = Buffer.from(JSON.stringify(message));
  const header = Buffer.alloc(5);
  header[0] = flags;
  header.writeUInt32BE(json.length, 1);
  return Buffer.concat([header, json]);
}

it('sends the native envd command and waits for both exit and stream status', async () => {
  const output = Buffer.from('测试');
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    expect(url).toBe('https://tools.example/base/process.Process/Start');
    expect(init.redirect).toBe('manual');
    expect(init.headers).toMatchObject({
      'X-Session-Id': 'session-1', 'X-Environment-Id': 'tools-a', 'X-Channel-Type': 'api',
      'Content-Type': 'application/connect+json', 'Connect-Timeout-Ms': '300000',
    });
    const body = init.body as Buffer;
    expect(body.readUInt32BE(1)).toBe(body.length - 5);
    expect(JSON.parse(body.subarray(5).toString())).toEqual({ process: { cmd: '/bin/bash', args: ['-l', '-c', 'exit 7'], cwd: '/work' }, stdin: false });
    return new Response(Buffer.concat([
      frame({ event: { start: { pid: 1 } } }),
      frame({ event: { data: { stdout: output.subarray(0, 1).toString('base64') } } }),
      frame({ event: { data: { stdout: output.subarray(1).toString('base64') } } }),
      frame({ event: { data: { stderr: 'ZXJy' } } }),
      frame({ event: { end: { exitCode: 7 } } }), frame({}, 2),
    ]));
  });
  vi.stubGlobal('fetch', fetch);
  await expect(gateway.run('exit 7', { cwd: '/work' })).resolves.toEqual({ stdout: '测试', stderr: 'err', exitCode: 7 });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([
  [0, '300000'],
  [5000, '5000'],
] as const)('sends the command timeout for timeoutMs=%i', async (timeoutMs, expected) => {
  const fetch = vi.fn().mockResolvedValue(new Response(Buffer.concat([
    frame({ event: { start: {} } }), frame({ event: { end: {} } }), frame({}, 2),
  ])));
  vi.stubGlobal('fetch', fetch);
  await gateway.run('true', { timeoutMs });
  expect(fetch.mock.calls[0]?.[1].headers['Connect-Timeout-Ms']).toBe(expected);
});

it.each([
  ['ENOENT', 'chdir /work: no such file or directory', 'no such file or directory'],
  ['EACCES', 'chdir /work: permission denied', 'permission denied'],
  ['invalid_argument', "cwd '/work' does not exist", 'does not exist'],
  ['internal', "error creating stdout pipe for command 'pwd': pipe2: too many open files", 'too many open files'],
  [undefined, 'spawn failed: no such file or directory', 'no such file or directory'],
])('retains the reported start error %s without inferring an errno', async (code, message, reason) => {
  const request = vi.fn().mockResolvedValue(new Response(frame({ error: { code, message } }, 2)));
  vi.stubGlobal('fetch', request);
  await expect(gateway.run('pwd', { cwd: '/work' })).rejects.toMatchObject({
    code: 'OperationFailed', upstreamCode: code, status: 200, message: expect.stringContaining(reason),
  });
  expect(request).toHaveBeenCalledTimes(1);
});

it('keeps the cause of a process start failure without echoing the command', async () => {
  const command = 'echo ENOENT PRIVATE_VALUE';
  const error = { code: 'invalid_argument', message: `error starting process '/bin/bash -l -c ${command}': fork/exec /bin/bash: permission denied` };
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(frame({ error }, 2))));
  const failure = await gateway.run(command).catch(err => err);
  expect(failure).toBeInstanceOf(SandboxError);
  expect(failure).toMatchObject({ code: 'OperationFailed', upstreamCode: 'invalid_argument', message: expect.stringContaining('permission denied') });
  expect(String(failure)).not.toMatch(/PRIVATE_VALUE|bash|ENOENT/);
});

it('keeps an error after start uncertain and never replays the command', async () => {
  const request = vi.fn().mockResolvedValue(new Response(Buffer.concat([
    frame({ event: { start: {} } }), frame({ error: { code: 'unavailable', message: 'connection reset by peer' } }, 2),
  ])));
  vi.stubGlobal('fetch', request);
  await expect(gateway.run('pwd')).rejects.toMatchObject({ code: 'OutcomeUnknown', upstreamCode: 'unavailable' });
  expect(request).toHaveBeenCalledTimes(1);
});

it('reports an interrupted command or upload once without replay', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(new Response(Buffer.concat([frame({ event: { start: {} } }), frame({}, 2)])))
    .mockRejectedValueOnce(new Error('lost response'));
  vi.stubGlobal('fetch', fetch);
  await expect(gateway.run('anything')).rejects.toMatchObject({ code: 'OutcomeUnknown' });
  await expect(gateway.write('/data', new Uint8Array())).rejects.toMatchObject({ code: 'OutcomeUnknown' });
  await expect(gateway.read('relative')).rejects.toMatchObject({ code: 'InvalidArgument' });
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('keeps only the safe part of a structured HTTP error', async () => {
  const error = {
    code: 'AccessDenied',
    message: 'Access denied; Authorization: Bearer PRIVATE_KEY https://example.org/?signature=PRIVATE_SIGN\n    at PRIVATE_STACK',
    headers: { Cookie: 'PRIVATE_COOKIE' }, command: 'echo PRIVATE_CMD',
  };
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ error }, { status: 403 })));
  const failure = await gateway.read('/file').catch(err => err);
  expect(failure).toMatchObject({ code: 'OperationFailed', upstreamCode: 'AccessDenied', status: 403, message: expect.stringContaining('Access denied') });
  expect(String(failure) + JSON.stringify(failure)).not.toMatch(/PRIVATE|Authorization|example.org/);
});

it('keeps the file service code separate from the HTTP status', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({
    code: 404, message: "path '/work/data' does not exist",
  }, { status: 404 })));
  await expect(gateway.read('/work/data')).rejects.toMatchObject({
    code: 'OperationFailed', status: 404, upstreamCode: '404', message: expect.stringContaining('Path does not exist'),
  });
});

it.each([
  '<html>PRIVATE_PAGE</html>',
  JSON.stringify({ code: 'TooLarge', message: 'PRIVATE'.repeat(2000) }),
  JSON.stringify({ code: 'Bearer PRIVATE_KEY', message: 'echo PRIVATE_VALUE' }),
])('falls back safely for unrecognized or oversized HTTP errors', async body => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body, { status: 403 })));
  await expect(gateway.run('echo PRIVATE_VALUE')).rejects.toMatchObject({
    code: 'OperationFailed', status: 403, upstreamCode: undefined, message: 'Tool request returned HTTP 403',
  });
});

it('preserves network codes without leaking transport exceptions or replaying requests', async () => {
  const cause = Object.assign(new Error('PRIVATE_URL'), { code: 'ECONNRESET' });
  const request = vi.fn()
    .mockRejectedValueOnce(new TypeError('fetch failed', { cause }))
    .mockRejectedValueOnce(Object.assign(new Error('PRIVATE_HOST'), { code: 'ENOTFOUND' }));
  vi.stubGlobal('fetch', request);
  await expect(gateway.run('pwd')).rejects.toMatchObject({
    code: 'OutcomeUnknown', upstreamCode: 'ECONNRESET', message: expect.not.stringContaining('PRIVATE'),
  });
  await expect(gateway.read('/file')).rejects.toMatchObject({
    code: 'OperationFailed', upstreamCode: 'ENOTFOUND', message: expect.not.stringContaining('PRIVATE'),
  });
  expect(request).toHaveBeenCalledTimes(2);
});

it('routes metadata RPCs and transfers bytes on /files as the same user', async () => {
  const path = '/work/a & b';
  const entry = { name: 'a & b', path, type: 'FILE_TYPE_FILE', size: '3' };
  const file = { name: 'a & b', path, type: 'file', size: 3 };
  const data = Uint8Array.of(0, 255, 128);
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    const target = new URL(url);
    if (target.pathname === '/base/files') {
      expect(Object.fromEntries(target.searchParams)).toEqual({ path, username: 'root' });
      if (init.method === 'POST') {
        const payload = (init.body as FormData).get('file') as Blob;
        expect(new Uint8Array(await payload.arrayBuffer())).toEqual(data);
        return new Response(null, { status: 201 });
      }
      return new Response(data);
    }
    const operation = target.pathname.replace('/base/filesystem.Filesystem/', '');
    const args = JSON.parse(init.body as string);
    switch (operation) {
      case 'ListDir':
        expect(args).toEqual({ path: '/work', depth: 1 });
        return Response.json({ entries: [entry, { type: 'FILE_TYPE_UNSPECIFIED' }] });
      case 'Move':
        expect(args).toEqual({ source: '/old', destination: path });
        return Response.json({ entry });
      case 'Stat':
        expect(args).toEqual({ path });
        return Response.json({ entry });
      case 'MakeDir':
        return Response.json({ code: 'already_exists' }, { status: 409 });
      case 'Remove':
        expect(args).toEqual({ path });
        return Response.json({});
      default:
        throw new Error('unexpected route');
    }
  });
  vi.stubGlobal('fetch', fetch);
  await expect(gateway.list('/work')).resolves.toEqual([file]);
  await expect(gateway.stat(path)).resolves.toEqual(file);
  await expect(gateway.rename('/old', path)).resolves.toEqual(file);
  await gateway.mkdir('/work');
  await gateway.write(path, data);
  expect(await gateway.read(path)).toEqual(Buffer.from(data));
  await gateway.remove(path);
  expect(fetch).toHaveBeenCalledTimes(7);
});

it('reports a symlink from stat and list when envd supplies its target', async () => {
  const entry = { name: 'link', path: '/work/link', type: 'FILE_TYPE_FILE', symlinkTarget: '/work/target' };
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(Response.json({ entry }))
    .mockResolvedValueOnce(Response.json({ entries: [entry] })));

  await expect(gateway.stat(entry.path)).resolves.toMatchObject({ type: 'symlink' });
  await expect(gateway.list('/work')).resolves.toMatchObject([{ type: 'symlink' }]);
});

it('rejects a tool request redirect without issuing a second request', async () => {
  const fetch = vi.fn(async () => new Response(null, { status: 307, headers: { location: 'http://other.example' } }));
  vi.stubGlobal('fetch', fetch);
  await expect(gateway.write('/file', new Uint8Array())).rejects.toMatchObject({ code: 'OperationFailed' });
  expect(fetch).toHaveBeenCalledWith(expect.stringContaining('tools.example/base'), expect.objectContaining({ redirect: 'manual' }));
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('rejects a partial file read and an unconfirmed upload, and accepts a completed upload', async () => {
  const request = vi.fn()
    .mockResolvedValueOnce(Response.json({ code: 'PRIVATE_FILE_DATA' }, { status: 206 }))
    .mockResolvedValueOnce(Response.json({ code: 'Pending', message: 'Upload pending' }, { status: 202 }))
    .mockResolvedValueOnce(new Response(null, { status: 200 }));
  vi.stubGlobal('fetch', request);

  await expect(gateway.read('/file')).rejects.toMatchObject({ code: 'OperationFailed', status: 206, upstreamCode: undefined });
  await expect(gateway.write('/file', new Uint8Array())).rejects.toMatchObject({
    code: 'OutcomeUnknown', status: 202, upstreamCode: 'Pending', message: expect.stringContaining('Upload pending'),
  });
  await expect(gateway.write('/file', new Uint8Array())).resolves.toBeUndefined();
  expect(request).toHaveBeenCalledTimes(3);
});
