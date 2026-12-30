/**
 * The app's copy of relay state. Everything arrives as idempotent upserts
 * (snapshots and SSE events alike), so applying the same thing twice, or a
 * snapshot after its events, ends in the same place.
 */
import type {
  ApprovalView,
  ChatDetail,
  ChatMessageView,
  ChatView,
  JobDetail,
  JobState,
  JobView,
  ProjectView,
  RelayEventV2,
  StepView,
} from '@relay/protocol/v2';
import type { ConnectionState } from './events';

export interface JobExtras {
  steps: Record<string, StepView>;
  approvals: Record<string, ApprovalView>;
  projectPath?: string;
  mergeCommand?: string | null;
}

export interface V2State {
  jobs: Record<string, JobView>;
  extras: Record<string, JobExtras>;
  projects: ProjectView[];
  chats: Record<string, ChatView>;
  /** Each chat's messages by id, once opened (or as events arrive). */
  messages: Record<string, Record<string, ChatMessageView>>;
  connection: ConnectionState;
}

export type V2Action =
  | { type: 'jobs'; jobs: JobView[] }
  | { type: 'detail'; detail: JobDetail }
  | { type: 'projects'; projects: ProjectView[] }
  | { type: 'chats'; chats: ChatView[] }
  | { type: 'chat'; chat: ChatDetail }
  /** Shown at once while the request is on its way; replaced by the relay's copy. */
  | { type: 'chatDeleted'; id: string }
  | { type: 'event'; event: RelayEventV2 }
  | { type: 'connection'; state: ConnectionState };

export const initialState: V2State = { jobs: {}, extras: {}, projects: [], chats: {}, messages: {}, connection: 'connecting' };

export function reduce(state: V2State, action: V2Action): V2State {
  switch (action.type) {
    case 'connection':
      return { ...state, connection: action.state };
    case 'projects':
      return { ...state, projects: action.projects };
    case 'chats':
      return { ...state, chats: action.chats.reduce((chats, chat) => upsertChat(chats, chat), state.chats) };
    case 'chat': {
      const { messages, ...chat } = action.chat;
      const known = state.messages[chat.id] ?? {};
      return {
        ...state,
        chats: upsertChat(state.chats, chat),
        messages: { ...state.messages, [chat.id]: messages.reduce((all, message) => upsertMessage(all, message), known) },
      };
    }
    case 'chatDeleted': {
      const { [action.id]: _gone, ...chats } = state.chats;
      return { ...state, chats };
    }
    case 'jobs':
      return { ...state, jobs: action.jobs.reduce((jobs, job) => upsertJob(jobs, job), state.jobs) };
    case 'detail': {
      const { steps, approvals, projectPath, mergeCommand, ...job } = action.detail;
      return {
        ...state,
        jobs: upsertJob(state.jobs, job),
        extras: {
          ...state.extras,
          [job.id]: {
            steps: Object.fromEntries(steps.map((step) => [step.id, step])),
            approvals: Object.fromEntries(approvals.map((approval) => [approval.id, approval])),
            projectPath,
            mergeCommand,
          },
        },
      };
    }
    case 'event': {
      const event = action.event;
      if (event.type === 'job.upsert') return { ...state, jobs: upsertJob(state.jobs, event.job) };
      if (event.type === 'chat.upsert') {
        if (event.chat.deleted) return reduce(state, { type: 'chatDeleted', id: event.chat.id });
        return { ...state, chats: upsertChat(state.chats, event.chat) };
      }
      if (event.type === 'chat.message.upsert') {
        const { chatId } = event.message;
        return { ...state, messages: { ...state.messages, [chatId]: upsertMessage(state.messages[chatId] ?? {}, event.message) } };
      }
      if (event.type === 'chat.message.progress') {
        const current = state.messages[event.chatId]?.[event.messageId];
        // A late update for a reply that's already finished (or one this phone hasn't loaded) changes nothing.
        if (!current || (current.state !== 'running' && current.state !== 'queued') || current.text === event.text) return state;
        return {
          ...state,
          messages: { ...state.messages, [event.chatId]: { ...state.messages[event.chatId], [current.id]: { ...current, state: 'running', text: event.text } } },
        };
      }
      if (event.type === 'step.upsert') {
        const extras = state.extras[event.step.jobId] ?? empty();
        return { ...state, extras: { ...state.extras, [event.step.jobId]: { ...extras, steps: { ...extras.steps, [event.step.id]: event.step } } } };
      }
      const extras = state.extras[event.approval.jobId] ?? empty();
      return {
        ...state,
        extras: { ...state.extras, [event.approval.jobId]: { ...extras, approvals: { ...extras.approvals, [event.approval.id]: event.approval } } },
      };
    }
  }
}

function upsertJob(jobs: Record<string, JobView>, job: JobView): Record<string, JobView> {
  const current = jobs[job.id];
  return current && current.version > job.version ? jobs : { ...jobs, [job.id]: job };
}

function upsertChat(chats: Record<string, ChatView>, chat: ChatView): Record<string, ChatView> {
  const current = chats[chat.id];
  return current && current.updatedAt > chat.updatedAt ? chats : { ...chats, [chat.id]: chat };
}

function upsertMessage(messages: Record<string, ChatMessageView>, message: ChatMessageView): Record<string, ChatMessageView> {
  const current = messages[message.id];
  if (current && current.updatedAt > message.updatedAt) return messages;
  // Same moment: keep streamed text that's further along than the copy arriving.
  if (current && current.updatedAt === message.updatedAt && message.state === 'running' && current.text.length > message.text.length) return messages;
  return { ...messages, [message.id]: message };
}

function empty(): JobExtras {
  return { steps: {}, approvals: {} };
}

// --- Selectors -----------------------------------------------------------------

export const NEEDS_YOU: readonly JobState[] = ['plan_review', 'needs_approval'];
export const FINISHED: readonly JobState[] = ['done', 'failed', 'cancelled'];

export function jobList(state: V2State): JobView[] {
  return Object.values(state.jobs).sort((a, b) => b.createdAt - a.createdAt);
}

export function stepsOf(state: V2State, jobId: string): StepView[] {
  return Object.values(state.extras[jobId]?.steps ?? {}).sort((a, b) => a.seq - b.seq);
}

export function chatList(state: V2State): ChatView[] {
  return Object.values(state.chats).sort((a, b) => b.updatedAt - a.updatedAt);
}

export function messagesOf(state: V2State, chatId: string): ChatMessageView[] {
  return Object.values(state.messages[chatId] ?? {}).sort((a, b) => a.seq - b.seq);
}

export function approvalsOf(state: V2State, jobId: string): ApprovalView[] {
  return Object.values(state.extras[jobId]?.approvals ?? {}).sort((a, b) => a.createdAt - b.createdAt);
}

export const STATE_LABEL: Record<JobState, string> = {
  queued: 'Queued',
  planning: 'Planning',
  plan_review: 'Plan ready',
  implementing: 'Implementing',
  reviewing: 'Reviewing',
  needs_approval: 'Needs you',
  done: 'Done',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

/** Colour family for a state badge. */
export function tone(state: JobState): 'attention' | 'ok' | 'danger' | 'muted' | 'active' {
  if (NEEDS_YOU.includes(state)) return 'attention';
  if (state === 'done') return 'ok';
  if (state === 'failed') return 'danger';
  if (state === 'cancelled') return 'muted';
  return 'active';
}
