import type { EventWithTime, SessionMetadata, UserIdentity } from '../types';

type OwnerChange = 'defer' | 'rotate' | 'bind' | 'update';

export class RecordingIdentity {
  private data: SessionMetadata | null = null;
  private next: UserIdentity | null = null;
  private version = 0;

  get revision(): number { return this.version; }
  get metadata(): SessionMetadata | null { return this.data; }
  get pending(): UserIdentity | null { return this.next; }

  // identify() may precede start(). Reset the outgoing data only.
  clearSession(): void { this.data = null; }

  get current(): string | undefined {
    return this.next?.userId ?? this.data?.user?.userId;
  }

  begin(metadata: SessionMetadata | null): void {
    this.data = metadata;
    if (this.next && metadata) {
      metadata.user = this.next;
      this.next = null;
    }
  }

  rollback(): void {
    this.next ??= this.data?.user ?? null;
    this.data = null;
  }

  change(identity: UserIdentity, context: {
    detaching: boolean; live: boolean; hasDelivery: boolean;
  }): OwnerChange {
    const previous = this.current;
    const changed = previous !== identity.userId;
    if (changed) this.version++;
    // A sealed anonymous payload must not run again under new credentials.
    const rotate = changed && (previous !== undefined || context.hasDelivery);
    if (context.detaching || !context.live || rotate || !this.data) {
      this.next = identity;
      if (context.detaching) return 'defer';
      return context.live && rotate ? 'rotate' : 'update';
    }
    this.data = { ...this.data, user: identity };
    return previous === undefined ? 'bind' : 'update';
  }
}

// A cached identity can first appear after the initial snapshot. Check all
// available rows, including identity events, before exposing any data to hooks.
export function belongsTo(
  rows: { metadata?: SessionMetadata; events: EventWithTime[] }[],
  userId: string | undefined,
): boolean {
  let identified = false;
  for (const row of rows) {
    if (row.metadata?.user) {
      if (!userId || row.metadata.user.userId !== userId) return false;
      identified = true;
    }
    for (const event of row.events) {
      if (event.type !== 5) continue;
      const data = event.data as { tag?: string; payload?: { userId?: string } };
      if (data?.tag !== 'sigillum-identify') continue;
      if (!userId || data.payload?.userId !== userId) return false;
      identified = true;
    }
  }
  return identified || userId === undefined;
}
