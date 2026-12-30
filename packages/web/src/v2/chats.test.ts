import type { ChatDetail, ChatMessageView, ChatView, DeviceView, RelayEventV2 } from '@relay/protocol/v2';
import { describe, expect, it } from 'vitest';
import { chatAgents, defaultChatAgent, pendingLabel } from './chats';
import { chatList, initialState, messagesOf, reduce } from './state';

const chat = (over: Partial<ChatView> = {}): ChatView => ({
  id: 'C1',
  deviceId: 'D1',
  agent: 'claude-code',
  model: null,
  title: 'What is a monad?',
  busy: true,
  deleted: false,
  createdAt: 1000,
  updatedAt: 1000,
  ...over,
});

const message = (over: Partial<ChatMessageView> = {}): ChatMessageView => ({
  id: 'M2',
  chatId: 'C1',
  seq: 2,
  role: 'assistant',
  text: '',
  state: 'queued',
  error: null,
  usage: null,
  createdAt: 1000,
  updatedAt: 1000,
  ...over,
});

const detail = (messages: ChatMessageView[], over: Partial<ChatView> = {}): ChatDetail => ({ ...chat(over), messages });
const ev = (e: Record<string, unknown>) => ({ type: 'event', event: { seq: 1, at: 0, actor: 'test', ...e } as RelayEventV2 }) as const;

const device = (over: Partial<DeviceView> = {}): DeviceView =>
  ({
    id: 'D1',
    name: 'MacBook Air',
    online: true,
    pausedAt: null,
    revokedAt: null,
    agents: [
      { id: 'claude-code', label: 'Claude Code', local: false, available: true, models: ['opus', 'sonnet'], disabled: false },
      { id: 'local', label: 'Local model', local: true, available: true, models: ['gpt-oss'], disabled: false },
      { id: 'codex', label: 'Codex', local: false, available: false, models: [], disabled: false },
    ],
    settings: { roles: { planner: { agent: 'claude-code' }, implementer: { agent: 'local' }, reviewer: { agent: 'claude-code' } }, localEnabled: true, saved: false },
    ...over,
  }) as DeviceView;

describe('chat state', () => {
  it('streams a reply in and keeps the finished one over late progress', () => {
    let state = reduce(initialState, { type: 'chat', chat: detail([message({ id: 'M1', seq: 1, role: 'user', text: 'hi', state: 'done' }), message()]) });
    state = reduce(state, ev({ type: 'chat.message.progress', chatId: 'C1', messageId: 'M2', text: 'Hel' }));
    expect(messagesOf(state, 'C1')[1]).toMatchObject({ state: 'running', text: 'Hel' });
    state = reduce(state, ev({ type: 'chat.message.upsert', message: message({ state: 'done', text: 'Hello', updatedAt: 2000 }) }));
    state = reduce(state, ev({ type: 'chat.message.progress', chatId: 'C1', messageId: 'M2', text: 'Hell' }));
    expect(messagesOf(state, 'C1').map((m) => m.text)).toEqual(['hi', 'Hello']);
    // An older snapshot doesn't undo it either.
    state = reduce(state, { type: 'chat', chat: detail([message({ state: 'running', text: 'He', updatedAt: 1500 })]) });
    expect(messagesOf(state, 'C1')[1]).toMatchObject({ state: 'done', text: 'Hello' });
  });

  it('ignores progress for a chat this phone has not opened', () => {
    const state = reduce(initialState, ev({ type: 'chat.message.progress', chatId: 'C9', messageId: 'M9', text: 'x' }));
    expect(state).toBe(initialState);
  });

  it('lists chats newest first and drops deleted ones', () => {
    let state = reduce(initialState, { type: 'chats', chats: [chat({ id: 'A', updatedAt: 1 }), chat({ id: 'B', updatedAt: 5 })] });
    expect(chatList(state).map((c) => c.id)).toEqual(['B', 'A']);
    state = reduce(state, ev({ type: 'chat.upsert', chat: chat({ id: 'B', deleted: true, updatedAt: 6 }) }));
    expect(chatList(state).map((c) => c.id)).toEqual(['A']);
  });
});

describe('chat helpers', () => {
  it('offers available agents, minus the local model when it is turned off', () => {
    expect(chatAgents(device()).map((a) => a.id)).toEqual(['claude-code', 'local']);
    const off = device({ settings: { ...device().settings, localEnabled: false } });
    expect(chatAgents(off).map((a) => a.id)).toEqual(['claude-code']);
    expect(chatAgents(device({ agents: null }))).toEqual([]);
  });

  it('starts with the agent you used last, else the planner', () => {
    expect(defaultChatAgent(device())).toEqual({ agent: 'claude-code' });
    expect(defaultChatAgent(device(), { agent: 'local' })).toEqual({ agent: 'local' });
    expect(defaultChatAgent(device(), { agent: 'codex' })).toEqual({ agent: 'claude-code' });
  });

  it('says why a reply has not started', () => {
    expect(pendingLabel(message(), device({ online: false }))).toMatch(/come online/);
    expect(pendingLabel(message(), device({ pausedAt: 5 }))).toMatch(/disconnected from the app/);
    expect(pendingLabel(message(), undefined)).toMatch(/removed/);
    expect(pendingLabel(message({ state: 'running' }), device())).toBe('Thinking…');
    expect(pendingLabel(message({ state: 'running', text: 'Hi' }), device())).toBeUndefined();
  });
});
