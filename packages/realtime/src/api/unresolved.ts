import type { Engine, SavedPublish } from '../engine';
import { Code } from '../shared/codes';
import { RealtimeError, localError } from '../shared/errors';
import { format128, random128 } from '../shared/random';
import { Live } from './live';
import { decodePayload } from './message';
import { toReceipt } from './topic';
import type { LiveView, PublishReceipt, UnresolvedPublish } from './types';

const NONE: readonly UnresolvedPublish[] = Object.freeze([]);

/** `client.unresolvedPublishes`: what the SDK can't settle alone, as a live view. */
export class UnresolvedPublishes implements LiveView<readonly UnresolvedPublish[]> {
  private readonly live: Live<readonly UnresolvedPublish[]>;
  private items = new Map<string, UnresolvedPublish>();

  constructor(private readonly engine: Engine) {
    this.live = new Live<readonly UnresolvedPublish[]>(NONE, (err) => engine.log.error('unresolved publishes listener threw', { err }));
    engine.on('unresolvedChanged', () => this.refresh());
  }

  readonly getSnapshot = (): readonly UnresolvedPublish[] => this.live.getSnapshot();
  readonly subscribe = (listener: () => void): (() => void) => this.live.subscribe(listener);

  private refresh(): void {
    const next = new Map<string, UnresolvedPublish>();
    for (const p of this.engine.saved?.unresolved ?? []) next.set(p.key, this.items.get(p.key) ?? this.toPublic(p));
    this.items = next;
    this.live.set(next.size > 0 ? Object.freeze([...next.values()]) : NONE);
  }

  private toPublic(p: SavedPublish): UnresolvedPublish {
    const { body, topic, unresolved } = p;
    const u = unresolved!;
    const headers: Record<string, string> = {};
    for (const [k, v] of body.headers ?? []) headers[k] = v;
    let taken = false;
    const take = () => {
      if (taken || !this.items.has(p.key)) throw localError(Code.Aborted, 'this publish was already decided on').withTopic(topic);
    };
    return Object.freeze({
      id: format128(body.idempotencyKey!),
      topic,
      name: body.name ?? '',
      data: decodePayload(body.contentType ?? 0, body.payload),
      headers,
      createdAt: p.createdAt,
      reason: u.reason,
      maybeDelivered: u.maybeDelivered,
      error: new RealtimeError(u.code, { message: u.message, topic, local: u.code >= 1_000 || u.code === Code.Timeout }),
      resend: async (): Promise<PublishReceipt> => {
        take();
        taken = true;
        // A new publish: under its old key the node could not tell the two apart.
        const again = { ...body, idempotencyKey: random128(), producerId: undefined, producerSeq: undefined };
        let replaced = false;
        const onSaved = () => {
          replaced = true;
          this.engine.saved?.remove(p);
        };
        try {
          const ack = await this.engine.publish(topic, again, true, { fresh: true, onSaved });
          return toReceipt(topic, 'stream', ack!);
        } finally {
          taken = replaced;
        }
      },
      discard: () => {
        take();
        taken = true;
        this.engine.saved?.remove(p);
      },
    });
  }
}
