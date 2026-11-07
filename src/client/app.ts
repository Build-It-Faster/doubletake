import { Effect, Queue, Schema, Stream } from 'effect';
import { Command, Mount, Runtime, type Update } from 'foldkit';
import { Message } from './studio-message';
import { Snapshot, Action, initialSnapshot } from './studio-model';
import { createStudioEngine } from './studio-engine';
import { view } from './studio-view';

// Private, mount-owned capability boundary. Command args and Messages contain
// no keys, invite fragments, blobs, MediaStreams or credential file contents.
let engine: ReturnType<typeof createStudioEngine> | undefined;
const StudioLifecycle = Mount.defineStream('StudioLifecycle', {
  messages: [Message.ReceivedSnapshot],
  execute: () => Stream.callback<typeof Message.ReceivedSnapshot.Type>(queue => Effect.gen(function* () {
    yield* Effect.acquireRelease(Effect.sync(() => {
      const instance = createStudioEngine(snapshot => Queue.offerUnsafe(queue, Message.ReceivedSnapshot({ snapshot })));
      engine = instance; instance.start(); return instance;
    }), instance => Effect.promise(async () => { engine = undefined; await instance.dispose(); }));
    return yield* Effect.never;
  })),
});
const PerformStudioAction = Command.define('PerformStudioAction', {
  args: { action: Action, id: Schema.String }, messages: [Message.CompletedAction],
  execute: ({ action, id }) => Effect.promise(async () => {
    await engine?.perform(action, id); return Message.CompletedAction();
  }),
});
const SelectStudioTab = Command.define('SelectStudioTab', {
  args: { action: Schema.Literals(['studio', 'takes']) }, messages: [Message.CompletedAction],
  execute: ({ action }) => Effect.promise(async () => {
    await engine?.perform(action); document.getElementById(`view-${action}`)?.focus(); return Message.CompletedAction();
  }),
});
export function update(model: Snapshot, message: Message): Update.Return<Snapshot, Message> {
  return Message.match<Update.Return<Snapshot, Message>>(message, {
    ReceivedSnapshot: ({ snapshot }) => ({ model: snapshot }),
    RequestedAction: ({ action, id }) => ({ model, commands: [PerformStudioAction({ action, id })] }),
    PressedTabKey: ({ key }) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key)) return { model };
      const action = key === 'Home' ? 'studio' : key === 'End' ? 'takes' : model.view === 'studio' ? 'takes' : 'studio';
      return { model, commands: [SelectStudioTab({ action })] };
    },
    CompletedAction: () => ({ model }),
  });
}
Runtime.run(Runtime.makeApplication({
  Model: Snapshot, container: document.getElementById('app'), init: () => ({ model: initialSnapshot }), update,
  view: (model, h) => ({ title: model.screen === 'studio' ? `${model.roomName} · Doubletake` : 'Doubletake', body: h.div([h.OnMount(StudioLifecycle())], view(model, h)) }),
  devTools: false,
}));
