import { chmodSync, existsSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentProfile } from '@relay/agents';
import { ulid, type ChatDetail, type ChatTurn, type RelayEventV2 } from '@relay/protocol/v2';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Identity as DaemonConfig } from '../src/config.js';
import { Daemon } from '../src/Daemon.js';
import { AgentChatRunner } from '../src/runners/chat.js';
import { FakeChatRunner, FakeRunner } from '../src/runners/fake.js';
import type { ChatRunner } from '../src/runners/types.js';
import { pair, startRelay, waitFor, type TestRelay } from './helpers.js';

const FAKE = join(import.meta.dirname, 'fixtures', 'fake-claude.mjs');
chmodSync(FAKE, 0o755);
const fake: AgentProfile = { id: 'claude-code', label: 'Fake Claude', command: FAKE, permissionMode: 'acceptEdits', disallowedTools: ['Bash'] };

let relay: TestRelay;
let config: DaemonConfig;
let root: string;
let logFile: string;
const daemons: Daemon[] = [];

function startDaemon(chat: ChatRunner | undefined, extra: Partial<ConstructorParameters<typeof Daemon>[0]> = {}): Daemon {
  const daemon = new Daemon({ ...config, runner: new FakeRunner(5), chat, chatProgressMs: 20, minBackoffMs: 30, maxBackoffMs: 200, log: () => {}, ...extra });
  daemons.push(daemon);
  daemon.start();
  return daemon;
}

function newChat(text: string): ChatDetail {
  return relay.store.createChat({ agent: { agent: 'claude-code' }, text }, 'user');
}

const chat = (id: string) => relay.store.getChat(id)!;
const reply = (id: string, n = 1) => chat(id).messages.filter((m) => m.role === 'assistant')[n - 1]!;
const log = () => (existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);

beforeEach(async () => {
  relay = await startRelay();
  config = await pair(relay);
  root = mkdtempSync(join(tmpdir(), 'relay-chat-'));
  logFile = join(root, 'claude.log');
  process.env.FAKE_CLAUDE_LOG = logFile;
});

afterEach(async () => {
  delete process.env.FAKE_CLAUDE_LOG;
  for (const daemon of daemons.splice(0)) daemon.stop();
  await relay.close();
});

describe('chats', () => {
  it('streams a reply from a tool-less agent in its own folder, then continues the same conversation', async () => {
    const runner = new AgentChatRunner({ profiles: [fake], chatRoot: join(root, 'chats') });
    const progress: string[] = [];
    relay.store.subscribe((event: RelayEventV2) => event.type === 'chat.message.progress' && progress.push(event.text));
    startDaemon(runner);
    const { id } = newChat('chat: what is two plus two?');
    const first = await waitFor(() => reply(id).state === 'done' && reply(id), 'the first reply');
    expect(first.text).toBe('Hi: what is two plus two? (Bash deny)');
    expect(first.usage).toEqual({ inputTokens: 30, outputTokens: 8, costUsd: 0.002 });
    expect(progress.length).toBeGreaterThan(1);
    expect(first.text.startsWith(progress[0]!)).toBe(true);

    const [call] = log().filter((entry) => entry.chat);
    // An empty folder of its own, private to you; no tools, no MCP servers, whatever the profile allowed.
    expect(call).toMatchObject({ cwd: join(root, 'chats', id), resumed: null, tools: '', disallowed: '*', strictMcp: true });
    expect(statSync(join(root, 'chats', id)).mode & 0o777).toBe(0o700);

    relay.store.sendChatMessage(id, 'chat: and times three?', 'user');
    const second = await waitFor(() => reply(id, 2).state === 'done' && reply(id, 2), 'the second reply');
    expect(second.text).toBe('Again: and times three? (Bash deny)');
    expect(log().filter((entry) => entry.chat)[1]).toMatchObject({ resumed: 'fake-session' });
  });

  it('starts a new conversation when the saved one is gone', async () => {
    const turn: ChatTurn = { turnId: ulid(), chatId: ulid(), agent: { agent: 'claude-code' }, prompt: 'chat: hello', resumeId: 'gone' };
    const runner = new AgentChatRunner({ profiles: [fake], chatRoot: join(root, 'chats') });
    const result = await runner.reply(turn, new AbortController().signal, () => {});
    expect(result).toMatchObject({ text: 'Hi: hello (Bash deny)', resumeId: 'fake-session' });
  });

  it("fails clearly for an agent this machine doesn't have or has switched off", async () => {
    const turn: ChatTurn = { turnId: ulid(), chatId: ulid(), agent: { agent: 'codex' }, prompt: 'chat: hi' };
    const runner = new AgentChatRunner({ profiles: [fake], disabled: new Set(['claude-code']), chatRoot: join(root, 'chats') });
    await expect(runner.reply(turn, new AbortController().signal, () => {})).rejects.toThrow(/no agent "codex"/);
    await expect(runner.reply({ ...turn, agent: { agent: 'claude-code' } }, new AbortController().signal, () => {})).rejects.toThrow(/switched off/);
  });

  it('fails the reply when the connection drops, and stops writing it', async () => {
    let signal: AbortSignal | undefined;
    const stuck: ChatRunner = {
      reply: (_turn, s, onText) => {
        signal = s;
        onText('Thinking about');
        return new Promise((_, reject) => s.addEventListener('abort', () => reject(new Error('aborted'))));
      },
    };
    const daemon = startDaemon(stuck);
    const { id } = newChat('hello');
    await waitFor(() => reply(id).text === 'Thinking about', 'progress to arrive');
    daemon.dropConnection();
    const failed = await waitFor(() => reply(id).state === 'failed' && reply(id), 'the reply to fail');
    expect(failed).toMatchObject({ text: 'Thinking about', error: expect.stringMatching(/disconnected/) });
    expect(signal?.aborted).toBe(true);
  });

  it('stops writing when the chat is deleted', async () => {
    let signal: AbortSignal | undefined;
    const stuck: ChatRunner = { reply: (_turn, s) => ((signal = s), new Promise(() => {})) };
    startDaemon(stuck);
    const { id } = newChat('hello');
    await waitFor(() => reply(id).state === 'running', 'the reply to start');
    const turns = relay.store.deleteChat(id, 'user');
    relay.hub.cancelChatTurns(turns, 'deleted');
    await waitFor(() => signal?.aborted, 'the daemon to stop');
  });

  it("tells you when the machine's daemon can't chat", async () => {
    startDaemon(undefined);
    const { id } = newChat('hello');
    const failed = await waitFor(() => reply(id).state === 'failed' && reply(id), 'the reply to fail');
    expect(failed.error).toMatch(/can't chat/);
  });

  it('answers one chat at a time per machine, in order', async () => {
    startDaemon(new FakeChatRunner(2));
    const a = newChat('one');
    const b = newChat('two');
    await waitFor(() => reply(a.id).state === 'done' && reply(b.id).state === 'done', 'both replies');
    expect(reply(a.id).text).toBe('You said: one');
    expect(reply(b.id).updatedAt).toBeGreaterThanOrEqual(reply(a.id).updatedAt);
  });

  it("doesn't send chats to an older daemon", async () => {
    const { rawDaemon } = await import('./helpers.js');
    const raw = await rawDaemon(relay, config, { protocol: 2 });
    const { id } = newChat('hello');
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(reply(id).state).toBe('queued');
    expect(raw.received.some((m: { type: string }) => m.type === 'chat_turn')).toBe(false);
    raw.close();
  });
});
