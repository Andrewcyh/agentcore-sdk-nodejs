import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RequestContext, Sandbox, useContext } from '../src/runtime';

const target = { sessionId: 'session-1', environmentId: 'tools-a' };
beforeEach(() => vi.stubEnv('AGENTCORE_RUNTIME_MANAGER_GATEWAY_ADDRESS', 'https://tools.example'));
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

it('sends one tool request with the current channel and the two target IDs', async () => {
  const request = vi.fn().mockResolvedValueOnce(new Response(new Uint8Array([0, 255])))
    .mockResolvedValueOnce(new Response(null, { status: 201 }));
  vi.stubGlobal('fetch', request);
  const sessionId = '会话 %2B';
  const sandbox = new Sandbox({ ...target, sessionId });
  await useContext(new RequestContext({
    'X-Channel-Type': 'chat', 'X-Access-Token': 'untrusted', 'X-Session-Id': 'other', Authorization: 'private',
  }), async () => {
    expect(await sandbox.filesystem.read('/tmp/input')).toEqual(Buffer.from([0, 255]));
  });
  await sandbox.filesystem.write('/tmp/output', Buffer.from('x'));
  const [url, options] = request.mock.calls[0]!;
  expect(new URL(url).origin + new URL(url).pathname).toBe('https://tools.example/tools/files');
  expect(options.headers).toEqual({
    'X-Session-Id': encodeURIComponent(sessionId), 'X-Environment-Id': target.environmentId, 'X-Channel-Type': 'chat',
  });
  expect(options.redirect).toBe('manual');
  expect(request.mock.calls[1]?.[1].headers['X-Channel-Type']).toBe('api');
  expect(request).toHaveBeenCalledTimes(2);
});

it('reports the cloud runtime requirement when the tool endpoint is missing', () => {
  vi.stubEnv('AGENTCORE_RUNTIME_MANAGER_GATEWAY_ADDRESS', '');
  expect(() => new Sandbox(target)).toThrow('available only in the AgentCore cloud runtime');
});

it.each([403, 429, 503, 504])('reports an explicit pre-dispatch HTTP %i without replaying a command', async status => {
  const request = vi.fn().mockResolvedValueOnce(new Response('private backend detail', {
    status, headers: { 'X-Tool-Dispatch': 'not-forwarded', 'Retry-After': '3' },
  }));
  vi.stubGlobal('fetch', request);
  await expect(new Sandbox(target).commands.run('pwd')).rejects.toMatchObject({
    code: 'NotForwarded', status, retryAfter: '3', message: expect.not.stringContaining('private'),
  });
  expect(request.mock.calls[0]?.[0]).toBe('https://tools.example/tools/process.Process/Start');
  expect(request).toHaveBeenCalledTimes(1);
});

it('keeps a mutation outcome unknown when a 503 may have followed execution', async () => {
  const request = vi.fn().mockResolvedValueOnce(Response.json({ code: 'backend_error' }, { status: 503 }));
  vi.stubGlobal('fetch', request);
  await expect(new Sandbox(target).filesystem.remove('/tmp/output')).rejects.toMatchObject({
    code: 'OutcomeUnknown', status: 503, upstreamCode: 'backend_error',
  });
  expect(request.mock.calls[0]?.[0]).toBe('https://tools.example/tools/filesystem.Filesystem/Remove');
  expect(request).toHaveBeenCalledTimes(1);
});

it('keeps the dispatch decision and retry delay alongside a gateway error', async () => {
  const request = vi.fn().mockResolvedValue(Response.json({ code: 'RateLimited', message: 'Too many requests' }, {
    status: 429, headers: { 'X-Tool-Dispatch': 'not-forwarded', 'Retry-After': '5' },
  }));
  vi.stubGlobal('fetch', request);
  await expect(new Sandbox(target).commands.run('pwd')).rejects.toMatchObject({
    code: 'NotForwarded', status: 429, retryAfter: '5', upstreamCode: 'RateLimited', message: expect.stringContaining('Too many requests'),
  });
  expect(request).toHaveBeenCalledTimes(1);
});

it('stops before sending a cancelled mutation', async () => {
  const request = vi.fn();
  vi.stubGlobal('fetch', request);
  const reason = new Error('request cancelled');
  const write = useContext(new RequestContext({}, AbortSignal.abort(reason)), () =>
    new Sandbox(target).filesystem.write('/tmp/output', Buffer.from('x')));
  await expect(write).rejects.toBe(reason);
  expect(request).not.toHaveBeenCalled();
});

it.each(['read', 'write', 'command'])('cancels an in-flight tool %s without replay', async operation => {
  const controller = new AbortController();
  const reason = new Error('request cancelled');
  const request = vi.fn(async (_url, init: RequestInit) => {
    controller.abort(reason);
    init.signal?.throwIfAborted();
    return new Response(null);
  });
  vi.stubGlobal('fetch', request);
  const sandbox = new Sandbox(target);
  const result = useContext(new RequestContext({}, controller.signal), () => {
    if (operation === 'read') return sandbox.filesystem.read('/tmp/input');
    if (operation === 'write') return sandbox.filesystem.write('/tmp/output', Buffer.from('x'));
    return sandbox.commands.run('pwd');
  });

  if (operation === 'read') await expect(result).rejects.toBe(reason);
  else await expect(result).rejects.toMatchObject({ code: 'OutcomeUnknown' });
  expect(request.mock.calls[0]?.[1].signal?.reason).toBe(reason);
  expect(request).toHaveBeenCalledTimes(1);
});
