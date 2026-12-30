import type { AgentChoice, DeviceView } from '@relay/protocol/v2';
import { useEffect, useState } from 'react';
import { Button } from '../../components/ui/Button';
import { relativeTime } from '../../lib/time';
import { chatAgents, chatSubtitle, defaultChatAgent, lastChatAgent } from '../chats';
import { chatList } from '../state';
import { useStore } from '../store';
import styles from '../v2.module.css';

/** Your chats, newest first, and a way to start one. */
export function ChatList({ onOpen }: { onOpen: (id: string) => void }) {
  const { state, client } = useStore();
  const [devices, setDevices] = useState<DeviceView[]>([]);
  const [creating, setCreating] = useState(false);
  const chats = chatList(state);

  useEffect(() => {
    client.devices().then(setDevices, () => undefined);
  }, [client]);

  return (
    <>
      <div className={styles.toolbar}>
        <h1 className={styles.title}>Chats</h1>
        <Button variant="primary" onClick={() => setCreating(true)}>
          New chat
        </Button>
      </div>
      {chats.length === 0 && (
        <div className={styles.empty}>
          <p>No chats yet.</p>
          <p className={styles.muted}>
            Talk to an agent on your machine with no project and no tools: for quick questions, or to check an agent works.
          </p>
        </div>
      )}
      {chats.length > 0 && (
        <ul className={styles.list}>
          {chats.map((chat) => (
            <li key={chat.id}>
              <button className={styles.row} onClick={() => onOpen(chat.id)}>
                <span className={styles.rowTop}>
                  {chat.busy && (
                    <span className={styles.badge} data-tone="active">
                      Replying
                    </span>
                  )}
                  <span className={styles.muted}>
                    {chatSubtitle(chat, devices)} · {relativeTime(new Date(chat.updatedAt).toISOString())}
                  </span>
                </span>
                <span className={styles.rowPrompt}>{chat.title}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {creating && (
        <NewChatSheet
          devices={devices.filter((d) => !d.revokedAt)}
          onClose={() => setCreating(false)}
          onCreated={(id) => {
            setCreating(false);
            onOpen(id);
          }}
        />
      )}
    </>
  );
}

function NewChatSheet({ devices, onClose, onCreated }: { devices: DeviceView[]; onClose: () => void; onCreated: (id: string) => void }) {
  const { client, dispatch } = useStore();
  const [deviceId, setDeviceId] = useState(devices.length === 1 ? devices[0]!.id : (devices.find((d) => d.online)?.id ?? ''));
  const device = devices.find((d) => d.id === deviceId);
  const agents = chatAgents(device);
  const [choice, setChoice] = useState<AgentChoice | undefined>(() => defaultChatAgent(device, device && lastChatAgent.load(device.id)));
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const agent = agents.find((a) => a.id === choice?.agent);

  useEffect(() => {
    setChoice(defaultChatAgent(device, device && lastChatAgent.load(device.id)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deviceId]);

  const submit = async () => {
    if (!choice || !device) return;
    setBusy(true);
    setError(undefined);
    try {
      const chat = await client.createChat(device.id, choice, text.trim());
      lastChatAgent.save(device.id, choice);
      dispatch({ type: 'chat', chat });
      onCreated(chat.id);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  return (
    <div className={styles.backdrop} onClick={onClose}>
      <div className={styles.sheet} role="dialog" aria-label="New chat" onClick={(event) => event.stopPropagation()}>
        <h2 className={styles.sheetTitle}>New chat</h2>
        {devices.length === 0 && <p className={styles.muted}>Connect a machine first, from the Macs tab.</p>}
        {devices.length > 1 && (
          <label className={styles.label}>
            Machine
            <select className={styles.input} value={deviceId} onChange={(event) => setDeviceId(event.target.value)}>
              <option value="" disabled>
                Pick a machine
              </option>
              {devices.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                  {d.online ? '' : ' (offline)'}
                </option>
              ))}
            </select>
          </label>
        )}
        {device && !device.agents && <p className={styles.muted}>{device.name} hasn't said which agents it has yet. Start its daemon and try again.</p>}
        {device && device.agents && agents.length === 0 && <p className={styles.muted}>No agent is available on {device.name} right now.</p>}
        {agents.length > 0 && (
          <div className={styles.roleRow}>
            <span className={styles.roleName}>Agent</span>
            <select
              className={styles.input}
              aria-label="Agent"
              value={choice?.agent ?? ''}
              onChange={(event) => setChoice({ agent: event.target.value })}
            >
              {agents.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.label}
                </option>
              ))}
            </select>
            <select
              className={styles.input}
              aria-label="Model"
              value={choice?.model ?? ''}
              onChange={(event) => choice && setChoice(event.target.value ? { agent: choice.agent, model: event.target.value } : { agent: choice.agent })}
            >
              <option value="">Default</option>
              {(agent?.models ?? [])
                .filter((m) => m !== agent?.defaultModel)
                .map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
            </select>
          </div>
        )}
        <label className={styles.label}>
          Message
          <textarea
            className={styles.textarea}
            rows={4}
            placeholder="Ask anything. The agent can't see or change your files."
            value={text}
            onChange={(event) => setText(event.target.value)}
          />
        </label>
        {error && <p className={styles.error}>{error}</p>}
        <div className={styles.actions}>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={busy || !text.trim() || !choice || !device} onClick={submit}>
            {busy ? 'Starting…' : 'Send'}
          </Button>
        </div>
      </div>
    </div>
  );
}
