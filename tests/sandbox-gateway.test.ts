import { afterEach, expect, it, vi } from 'vitest';
import { SandboxGateway } from '../src/runtime/sandbox-gateway';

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
      'Content-Type': 'application/connect+json', 'Connect-Timeout-Ms': '30000',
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
    .mockResolvedValueOnce(new Response('partial', { status: 206 }))
    .mockResolvedValueOnce(new Response(null, { status: 202 }))
    .mockResolvedValueOnce(new Response(null, { status: 200 }));
  vi.stubGlobal('fetch', request);

  await expect(gateway.read('/file')).rejects.toMatchObject({ code: 'OperationFailed' });
  await expect(gateway.write('/file', new Uint8Array())).rejects.toMatchObject({ code: 'OutcomeUnknown' });
  await expect(gateway.write('/file', new Uint8Array())).resolves.toBeUndefined();
  expect(request).toHaveBeenCalledTimes(3);
});
