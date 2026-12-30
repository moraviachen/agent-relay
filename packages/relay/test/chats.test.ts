import { generateKeyPairSync } from 'node:crypto';
import type { Capabilities, ChatDetail, RelayEventV2 } from '@relay/protocol/v2';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRelay } from '../src/app.js';
import { openDatabase } from '../src/db/database.js';
import { migrate } from '../src/db/migrate.js';

const auth = { authorization: 'Bearer dev' };

const caps: Capabilities = {
  os: 'macOS',
  arch: 'arm64',
  agents: [
    { id: 'claude-code', label: 'Claude', local: false, available: true, models: ['opus', 'sonnet', 'haiku'], disabled: false },
    { id: 'local', label: 'Local', local: true, available: false, reason: 'Ollama is not running', models: [], disabled: false },
  ],
};

let app: FastifyInstance;
let relay: ReturnType<typeof createRelay>;
let events: RelayEventV2[];

function machine(name = 'Mac'): string {
  const publicKey = generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const { requestId } = relay.devices.startConnect({ name, publicKey });
  const id = relay.devices.approveConnect(requestId, 'me').deviceId!;
  relay.devices.setCapabilities(id, caps);
  return id;
}

async function startChat(payload: Record<string, unknown>) {
  return app.inject({ method: 'POST', url: '/api/chats', headers: auth, payload });
}

beforeEach(() => {
  const db = openDatabase(':memory:');
  migrate(db);
  relay = createRelay({ db, devToken: 'dev' });
  app = relay.app;
  events = [];
  relay.store.subscribe((event) => events.push(event));
});
afterEach(() => app.close());

describe('chats', () => {
  it('starts a chat on your only machine and queues the first reply', async () => {
    const mac = machine();
    const response = await startChat({ agent: { agent: 'claude-code', model: 'sonnet' }, text: '  What is a monad?\n\nShort please ' });
    expect(response.statusCode).toBe(201);
    const chat = response.json() as ChatDetail;
    expect(chat).toMatchObject({ deviceId: mac, agent: 'claude-code', model: 'sonnet', title: 'What is a monad? Short please', busy: true });
    expect(chat.messages.map((m) => [m.role, m.state, m.text])).toEqual([
      ['user', 'done', 'What is a monad?\n\nShort please'],
      ['assistant', 'queued', ''],
    ]);
    expect((await app.inject({ method: 'GET', url: '/api/chats', headers: auth })).json()).toHaveLength(1);
    expect(events.map((e) => e.type)).toEqual(['chat.message.upsert', 'chat.message.upsert', 'chat.upsert']);
  });

  it("asks which machine when you have more than one, and refuses an agent the machine doesn't have", async () => {
    machine('Mac');
    const pc = machine('PC');
    expect((await startChat({ agent: { agent: 'claude-code' }, text: 'hi' })).json()).toMatchObject({ error: 'invalid' });
    const local = await startChat({ deviceId: pc, agent: { agent: 'local' }, text: 'hi' });
    expect(local.statusCode).toBe(400);
    expect(local.json().message).toMatch(/Ollama is not running/);
    expect((await startChat({ deviceId: pc, agent: { agent: 'claude-code' }, text: 'hi' })).statusCode).toBe(201);
    expect((await startChat({ deviceId: pc, agent: { agent: 'claude-code' }, text: '   ' })).statusCode).toBe(400);
  });

  it('hands one reply at a time to the chat machine, streams it, and resumes the conversation next time', async () => {
    const mac = machine();
    const other = machine('Other');
    const chat = (await startChat({ deviceId: mac, agent: { agent: 'claude-code' }, text: 'first' })).json() as ChatDetail;
    expect(relay.store.claimChatTurn(other)).toBeUndefined();
    const turn = relay.store.claimChatTurn(mac)!;
    expect(turn).toEqual({ turnId: chat.messages[1]!.id, chatId: chat.id, agent: { agent: 'claude-code' }, prompt: 'first' });
    expect(relay.store.claimChatTurn(mac)).toBeUndefined();

    events = [];
    relay.store.chatProgress(other, turn.turnId, 'not yours');
    relay.store.chatProgress(mac, turn.turnId, 'Hel');
    relay.store.chatProgress(mac, turn.turnId, 'Hello th');
    expect(events.map((e) => e.type)).toEqual(['chat.message.progress', 'chat.message.progress']);
    expect(events[1]).toMatchObject({ chatId: chat.id, messageId: turn.turnId, text: 'Hello th' });
    // Live only: nothing was written to the event log, but a snapshot shows the text so far.
    expect(relay.store.eventsAfter(0).some((e) => e.type === 'chat.message.progress')).toBe(false);
    expect(relay.store.getChat(chat.id)!.messages[1]).toMatchObject({ state: 'running', text: 'Hello th' });

    const busy = await app.inject({ method: 'POST', url: `/api/chats/${chat.id}/messages`, headers: auth, payload: { text: 'more' } });
    expect(busy.statusCode).toBe(409);

    relay.store.finishChatTurn(mac, {
      turnId: turn.turnId,
      outcome: 'succeeded',
      text: 'Hello there',
      resumeId: 'session-1',
      usage: { agent: 'claude-code', model: 'sonnet', inputTokens: 10, outputTokens: 5, costUsd: 0.01 },
    });
    expect(() => relay.store.finishChatTurn(mac, { turnId: turn.turnId, outcome: 'failed', error: 'late' })).toThrow(/no longer expected/);
    const done = relay.store.getChat(chat.id)!;
    expect(done.busy).toBe(false);
    expect(done.messages[1]).toMatchObject({ state: 'done', text: 'Hello there', usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.01 } });

    const next = await app.inject({ method: 'POST', url: `/api/chats/${chat.id}/messages`, headers: auth, payload: { text: 'second' } });
    expect(next.statusCode).toBe(201);
    expect(relay.store.claimChatTurn(mac)).toMatchObject({ prompt: 'second', resumeId: 'session-1' });
  });

  it('fails a reply when the machine goes away, keeping what it wrote, and lets you send it again', async () => {
    const mac = machine();
    const chat = (await startChat({ agent: { agent: 'claude-code' }, text: 'tell me a story' })).json() as ChatDetail;
    const turn = relay.store.claimChatTurn(mac)!;
    relay.store.chatProgress(mac, turn.turnId, 'Once upon');
    expect(relay.store.failChatTurns({ deviceId: mac }, 'The machine disconnected')).toBe(1);
    expect(relay.store.getChat(chat.id)!.messages[1]).toMatchObject({ state: 'failed', text: 'Once upon', error: 'The machine disconnected' });

    const retry = await app.inject({ method: 'POST', url: `/api/chats/${chat.id}/messages/${turn.turnId}/retry`, headers: auth });
    expect(retry.statusCode).toBe(200);
    expect(retry.json().messages[1]).toMatchObject({ state: 'queued', text: '', error: null });
    expect(relay.store.claimChatTurn(mac)).toMatchObject({ turnId: turn.turnId, prompt: 'tell me a story' });
    expect((await app.inject({ method: 'POST', url: `/api/chats/${chat.id}/messages/${turn.turnId}/retry`, headers: auth })).statusCode).toBe(409);
  });

  it('times out replies that take too long', async () => {
    const mac = machine();
    await startChat({ agent: { agent: 'claude-code' }, text: 'slow' });
    relay.store.claimChatTurn(mac);
    expect(relay.store.failChatTurns({ startedBefore: Date.now() - 60_000 }, 'too slow')).toBe(0);
    expect(relay.store.failChatTurns({ startedBefore: Date.now() + 1 }, 'too slow')).toBe(1);
  });

  it('deletes a chat, cancelling its reply, and forgets it', async () => {
    const mac = machine();
    const chat = (await startChat({ agent: { agent: 'claude-code' }, text: 'bye' })).json() as ChatDetail;
    const turn = relay.store.claimChatTurn(mac)!;
    expect(relay.store.deleteChat(chat.id, 'user')).toEqual([{ turnId: turn.turnId, deviceId: mac }]);
    expect((await app.inject({ method: 'GET', url: `/api/chats/${chat.id}`, headers: auth })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/api/chats', headers: auth })).json()).toEqual([]);
    expect(() => relay.store.finishChatTurn(mac, { turnId: turn.turnId, outcome: 'succeeded', text: 'late' })).toThrow(/no longer expected/);
    expect((await app.inject({ method: 'DELETE', url: `/api/chats/${chat.id}`, headers: auth })).statusCode).toBe(404);
  });

  it('keeps chats when their machine is deleted, but they can no longer reply', async () => {
    const mac = machine();
    const chat = (await startChat({ agent: { agent: 'claude-code' }, text: 'hi' })).json() as ChatDetail;
    relay.devices.revoke(mac, () => false);
    relay.devices.delete(mac);
    expect(relay.store.getChat(chat.id)).toMatchObject({ deviceId: null });
  });
});
