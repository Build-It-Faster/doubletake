import { Schema } from 'effect';
import { defineMessageUnion } from 'foldkit/message';
import { Snapshot, Action } from './studio-model';
export const Message = defineMessageUnion({
  ReceivedSnapshot: { snapshot: Snapshot }, RequestedAction: { action: Action, id: Schema.String },
  PressedTabKey: { key: Schema.String }, CompletedAction: {},
});
export type Message = typeof Message.Type;
