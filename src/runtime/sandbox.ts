import { httpUrl } from './config';
import { SandboxError, SandboxGateway } from './sandbox-gateway';

export { SandboxError } from './sandbox-gateway';
export type { CommandResult, Entry, RunOptions } from './sandbox-gateway';

export interface SandboxTarget {
  sessionId: string;
  environmentId: string;
}

/** Runs commands and accesses files in a session's tool Sandbox. Available only in the AgentCore cloud runtime. */
export class Sandbox {
  readonly commands;
  readonly filesystem;

  constructor({ sessionId, environmentId }: SandboxTarget) {
    if (!sessionId || !environmentId) throw new SandboxError('InvalidArgument', 'sessionId and environmentId are required');
    const address = httpUrl(process.env.AGENTCORE_RUNTIME_MANAGER_GATEWAY_ADDRESS, 'Tool Sandbox endpoint (available only in the AgentCore cloud runtime)');
    const gateway = new SandboxGateway(`${address}/tools`, sessionId, environmentId);
    this.commands = { run: gateway.run.bind(gateway) };
    this.filesystem = {
      list: gateway.list.bind(gateway),
      stat: gateway.stat.bind(gateway),
      read: gateway.read.bind(gateway),
      write: gateway.write.bind(gateway),
      mkdir: gateway.mkdir.bind(gateway),
      remove: gateway.remove.bind(gateway),
      rename: gateway.rename.bind(gateway),
    };
  }
}
