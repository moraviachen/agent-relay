import type { ComponentType } from 'react';
import type { TranscriptItem, TranscriptItemKind } from '@relay/protocol';
import { ApprovalRecord } from './ApprovalRecord';
import { AssistantMessage } from './AssistantMessage';
import { DelegationCard } from './DelegationCard';
import { Notice } from './Notice';
import { ToolCallRow } from './ToolCallRow';
import { UserMessage } from './UserMessage';

type ItemOf<K extends TranscriptItemKind> = Extract<TranscriptItem, { kind: K }>;

/**
 * One renderer per transcript item kind. When the protocol gains a new kind,
 * TypeScript flags this map until a renderer is added.
 */
export const renderers: { [K in TranscriptItemKind]: ComponentType<{ item: ItemOf<K> }> } = {
  user: UserMessage,
  assistant: AssistantMessage,
  tool: ToolCallRow,
  approval: ApprovalRecord,
  delegation: DelegationCard,
  notice: Notice,
};
