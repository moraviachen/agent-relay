#!/usr/bin/env node
// Stands in for the Claude Code CLI in tests. Speaks just enough stream-json:
// reads one user message, asks for a few tool permissions (logging the answers
// to $FAKE_CLAUDE_LOG), does a little work in its cwd, and replies.
import { appendFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const out = (line) => process.stdout.write(JSON.stringify(line) + '\n');
const log = (entry) => process.env.FAKE_CLAUDE_LOG && appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify(entry) + '\n');
const waiting = new Map();
let n = 0;

function ask(tool, input) {
  const id = `req-${++n}`;
  out({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: tool, input } });
  return new Promise((resolve) => waiting.set(id, (behavior) => { log({ tool, input, behavior }); resolve(behavior); }));
}

function reply(text) {
  out({ type: 'assistant', message: { id: `msg-${++n}`, content: [{ type: 'text', text }] } });
  out({ type: 'result', subtype: 'success', is_error: false, result: text, total_cost_usd: 0.01,
        modelUsage: { fake: { inputTokens: 100, outputTokens: 20, costUSD: 0.01 } } });
}

async function handle(prompt) {
  if (prompt.includes('connection check')) return reply('PONG');
  if (process.env.FAKE_RATE_LIMIT) {
    out({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: Math.floor(Date.now() / 1000) + 3600 } });
    out({ type: 'result', subtype: 'error', is_error: true, result: 'Claude usage limit reached' });
    return;
  }
  if (prompt.includes('You are planning')) {
    await ask('Bash', { command: 'git log --oneline' });
    await ask('Bash', { command: 'rm -rf build' });
    const plan = { tasks: [
      { title: 'Write hello', detail: 'Create hello.txt', files: ['hello.txt'] },
      { title: 'Write bye', detail: 'Create bye.txt', files: ['bye.txt'] },
    ] };
    return reply(`Here is the plan.\n\n\`\`\`json\n${JSON.stringify(plan)}\n\`\`\``);
  }
  if (prompt.includes('You are making one change')) {
    const title = /Task \d+ of \d+: (.*)/.exec(prompt)?.[1] ?? 'something';
    await ask('Edit', { file_path: '/etc/passwd', old_string: 'a', new_string: 'b' });
    if (title.includes('nothing')) return reply('Once upon a time, in a village far away...');
    const file = title.includes('hello') ? 'hello.txt' : title.includes('bye') ? 'bye.txt' : 'fix.txt';
    writeFileSync(file, `${title}\n`);
    return reply(`Created ${file}.`);
  }
  if (prompt.includes('You are reviewing')) {
    await ask('Bash', { command: 'npm test' });
    await ask('Bash', { command: 'npm test && rm -rf /' });
    const verdict = prompt.includes('+Write hello') ? { verdict: 'approve', summary: 'Both files are there' } : { verdict: 'rework', notes: 'hello.txt is missing' };
    return reply(`Done.\n\`\`\`json\n${JSON.stringify(verdict)}\n\`\`\``);
  }
  return reply('I did not understand.');
}

out({ type: 'system', subtype: 'init', session_id: 'fake-session' });
createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  if (message.type === 'control_response') {
    const { request_id, response } = message.response;
    waiting.get(request_id)?.(response.behavior);
    waiting.delete(request_id);
  } else if (message.type === 'user') {
    const content = message.message.content;
    void handle(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join(''));
  }
});
