/**
 * What each step asks the agent, and how its answer is read back.
 * Plan and review answers end in a ```json block; the relay validates the
 * JSON, so a malformed answer just counts as a failed attempt.
 */
import type { ImplementInput, PlanInput, ReviewInput } from '@relay/protocol/v2';

export function planPrompt(input: PlanInput): string {
  const lines = [
    'You are planning a change to the code in this folder (a git worktree of the project).',
    "Don't edit anything. Read what you need, then reply with a plan.",
    '',
    `Goal: ${input.prompt}`,
  ];
  if (input.feedback) {
    lines.push('', `Feedback on your previous plan: ${input.feedback}`);
    if (input.previousTasks?.length) {
      lines.push('Previous plan:', ...input.previousTasks.map((task, i) => `${i + 1}. ${task.title}${task.detail ? ` — ${task.detail}` : ''}`));
    }
  }
  lines.push(
    '',
    'Split the work into 1 to 8 small tasks, in order, each one a less capable coding model can do on its own.',
    'For each task give a short title, what to do in enough detail to do it without seeing the other tasks, and the files it touches.',
    '',
    'End your reply with the plan as JSON in a ```json block, exactly this shape:',
    '{"tasks":[{"title":"...","detail":"...","files":["path/to/file"]}]}',
  );
  return lines.join('\n');
}

export function implementPrompt(input: ImplementInput): string {
  const lines = [
    'You are making one change in this folder (a git worktree of the project).',
    '',
    `Overall goal: ${input.prompt}`,
    `Task ${input.taskNumber} of ${input.taskCount}: ${input.task.title}`,
  ];
  if (input.task.detail) lines.push(input.task.detail);
  if (input.task.files.length) lines.push(`Files likely involved: ${input.task.files.join(', ')}`);
  if (input.reworkNotes) lines.push('', 'A reviewer asked for these fixes; make them:', input.reworkNotes);
  lines.push(
    '',
    "Edit the files directly. You can't run commands. Change only what this task needs.",
    'When you are done, reply with a short summary of what you changed.',
  );
  return lines.join('\n');
}

export function reviewPrompt(input: ReviewInput, context: { branch: string; diff: string; truncated: boolean; commands: string[] }): string {
  return [
    `You are reviewing a change on branch ${context.branch}, checked out in this folder. Don't edit anything.`,
    '',
    `Goal: ${input.prompt}`,
    'Plan that was followed:',
    ...input.tasks.map((task, i) => `${i + 1}. ${task.title}`),
    '',
    `The full diff from where the branch started${context.truncated ? ' (cut short; read the files for the rest)' : ''}:`,
    '```diff',
    context.diff || '(no changes)',
    '```',
    '',
    'Check that the change does what the goal asks and breaks nothing.',
    `If the project has tests or a typecheck, run them. Commands you can run: ${context.commands.join(', ')}.`,
    '',
    'End your reply with your verdict as JSON in a ```json block, one of:',
    '{"verdict":"approve","summary":"what was done and checked"}',
    '{"verdict":"rework","notes":"exactly what to fix"}',
    '{"verdict":"reject","reason":"why this approach cannot work"}',
  ].join('\n');
}

/** The last ```json block in `text` (or the last {...} if there is none), parsed. */
export function parseJsonAnswer(text: string): unknown {
  const blocks = [...text.matchAll(/```json\s*\n([\s\S]*?)```/g)];
  const candidates = blocks.length ? [blocks.at(-1)![1]!] : lastObject(text);
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch {
      // try the next
    }
  }
  throw new Error('The agent did not end with a JSON answer');
}

function lastObject(text: string): string[] {
  const end = text.lastIndexOf('}');
  const found: string[] = [];
  for (let start = text.lastIndexOf('{', end); start >= 0; start = text.lastIndexOf('{', start - 1)) {
    found.push(text.slice(start, end + 1));
  }
  return found;
}
