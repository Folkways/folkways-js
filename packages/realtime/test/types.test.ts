import { describe, expectTypeOf, it } from 'vitest';
import { WebSocket as NodeWebSocket } from 'ws';

import { Folkways, defineTopic, memoryStore } from '../src';
import type { Message, MessageOf, PublishReceipt, Realtime, RealtimeOptions, Topic, UnresolvedPublish, WebSocketConstructor } from '../src';

type Chat = { message: { text: string }; typing: { on: boolean }; read: { upTo: string } };

// Checked by `pnpm lint` (tsc); never run.
function narrowsByEventName(room: Topic<Chat>, client: Realtime): void {
  expectTypeOf(room.publish('message', { text: 'hi' })).toEqualTypeOf<Promise<PublishReceipt>>();
  expectTypeOf(room.publish('typing', { on: true }, { delivery: 'signal' })).toEqualTypeOf<Promise<void>>();
  // @ts-expect-error: wrong payload for the event
  void room.publish('message', { on: true });
  // @ts-expect-error: unknown event name
  void room.publish('nope', {});
  room.subscribe((m) => {
    expectTypeOf(m).toEqualTypeOf<MessageOf<Chat>>();
    if (m.name === 'read') expectTypeOf(m.data).toEqualTypeOf<{ upTo: string }>();
  });
  expectTypeOf(client.topic<Chat>('chat/1')).toEqualTypeOf<Topic<Chat>>();
  expectTypeOf<MessageOf<{ a: number }>>().toEqualTypeOf<Message<number, 'a'>>();
}

function definedTopicsType(client: Realtime): void {
  const chatRoom = defineTopic<Chat>()('chat/{room}', {
    events: { message: 'stream', typing: { delivery: 'signal', ttlMs: 3_000 }, read: { delivery: 'kv', keyIsPublisher: true } },
  });
  const room = chatRoom.open(client, { room: '45' });
  expectTypeOf(room.publish('typing', { on: true })).toEqualTypeOf<Promise<void>>();
  expectTypeOf(room.publish('typing', { on: true }, { ttlMs: 1_000 })).toEqualTypeOf<Promise<void>>();
  expectTypeOf(room.publish('message', { text: 'hi' })).toEqualTypeOf<Promise<PublishReceipt>>();
  // @ts-expect-error: the pattern needs { room }
  chatRoom.topic({ id: '1' });
  // @ts-expect-error: every event of the map needs a definition
  defineTopic<Chat>()('chat/{room}', { events: { message: 'stream' } });
}

// The README's Node 20 setup: `webSocket: (await import('ws')).WebSocket`.
async function webSocketImplementations(): Promise<void> {
  new Folkways.Realtime({ url: 'https://realtime.example.com', authUrl: '/api/realtime-token', webSocket: NodeWebSocket });
  const options: RealtimeOptions = { url: 'https://realtime.example.com', webSocket: (await import('ws')).WebSocket };
  expectTypeOf(options.webSocket).toEqualTypeOf<WebSocketConstructor | undefined>();
  expectTypeOf(NodeWebSocket).toExtend<WebSocketConstructor>();
  expectTypeOf(globalThis.WebSocket).toExtend<WebSocketConstructor>();
}

async function recoverablePublishes(client: Realtime): Promise<void> {
  const options: RealtimeOptions = { url: 'https://realtime.example.com', store: memoryStore(), outbox: { recoverable: true } };
  expectTypeOf(options.outbox).toEqualTypeOf<{ maxAgeMs?: number; recoverable?: boolean } | undefined>();
  const [p] = client.unresolvedPublishes.getSnapshot();
  expectTypeOf(p!).toEqualTypeOf<UnresolvedPublish>();
  expectTypeOf(p!.resend()).toEqualTypeOf<Promise<PublishReceipt>>();
  client.topic('chat/1').subscribe((m) => void expectTypeOf(m.logicalId).toEqualTypeOf<string | undefined>(), { skipDuplicates: true });
  client.topic('chat/1').subscribe({ skipDuplicates: { name: 'ledger', maxEntries: 500 } });
  // @ts-expect-error: a name is a string
  client.topic('chat/1').subscribe({ skipDuplicates: { name: 1 } });
}

describe('public types', () => {
  it('cover recoverable publishes (checked at compile time)', () => {
    expectTypeOf(recoverablePublishes).toBeFunction();
  });

  it('narrow data by event name (checked at compile time)', () => {
    expectTypeOf(narrowsByEventName).toBeFunction();
    expectTypeOf(definedTopicsType).toBeFunction();
  });

  it('take the ws package and the global WebSocket as options.webSocket (checked at compile time)', () => {
    expectTypeOf(webSocketImplementations).toBeFunction();
  });
});
