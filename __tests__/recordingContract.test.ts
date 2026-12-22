import { describe, expect, it, vi } from 'vitest';
import { SessionRecorder } from '../src/SessionRecorder';
import type { RecordingChunk, RecordingStatus } from '../src/types';

const driver = vi.hoisted(() => ({
  active: new Set<(e: unknown) => void>(),
  emit() { for (const send of driver.active) send({ type: 2, data: {}, timestamp: 1 }); },
}));

vi.mock('rrweb', () => ({
  record: Object.assign(({ emit }: { emit: (e: unknown) => void }) => {
    driver.active.add(emit);
    return () => driver.active.delete(emit);
  }, { addCustomEvent: () => {} }),
}));

const operations = ['start', 'pause', 'resume', 'stop', 'clearRecording', 'destroy'] as const;
type Operation = typeof operations[number];
type State = RecordingStatus | 'destroyed';

// Independent public contract. Destroyed and idle look alike but only idle may restart.
const transitions: Record<State, Partial<Record<Operation, State>>> = {
  idle: { start: 'recording', destroy: 'destroyed' },
  recording: { pause: 'paused', stop: 'stopped', destroy: 'destroyed' },
  paused: { resume: 'recording', start: 'recording', stop: 'stopped', clearRecording: 'idle', destroy: 'destroyed' },
  stopped: { start: 'recording', clearRecording: 'idle', destroy: 'destroyed' },
  destroyed: {},
};

describe('Web recording contract', () => {
  it('matches the public state and capture handle after every pair of operations from every state', async () => {
    const prefixes: Record<State, Operation[]> = {
      idle: [], recording: ['start'], paused: ['start', 'pause'],
      stopped: ['start', 'stop'], destroyed: ['start', 'destroy'],
    };
    for (const prefix of Object.values(prefixes)) for (const a of operations) for (const b of operations) {
      const recorder = new SessionRecorder({ cache: { enabled: false } });
      let state: State = 'idle';
      let count = 0;
      const steps = [...prefix, a, b];
      try {
        for (const op of steps) {
          const previous: State = state;
          state = transitions[state][op] ?? state;
          if (state === 'idle' || state === 'destroyed' || (state === 'recording' && previous === 'stopped')) count = 0;
          await recorder[op]();
          const trace = steps.join(' → ') + ' at ' + op;
          expect(recorder.getStatus(), trace).toBe(state === 'destroyed' ? 'idle' : state);
          expect(driver.active.size, trace).toBe(state === 'recording' ? 1 : 0);
          driver.emit();
          if (state === 'recording') count++;
          expect(recorder.getEventCount(), trace).toBe(count);
        }
      } finally { recorder.destroy(); }
    }
  });

  it.each(['queued', 'preparing', 'retrying'] as const)(
    'cannot dispatch a cleared paused session while %s', async phase => {
      vi.useFakeTimers();
      const calls: RecordingChunk[] = [];
      const discard = () => {
        recorder.pause();
        recorder.clearRecording();
        recorder.start();
        driver.emit();
      };
      const recorder = new SessionRecorder({
        cache: { enabled: false }, chunkedUpload: { enabled: true, interval: 10000 }, maxRetries: 1,
        beforeUpload(chunk) {
          if (phase === 'preparing' && !chunk.isFinal) discard();
          return chunk;
        },
        async onUpload(chunk) {
          calls.push(chunk);
          if (phase === 'retrying' && calls.length === 1) return { success: false, shouldRetry: true };
          return { success: true };
        },
      });
      try {
        recorder.identify('owner');
        recorder.start();
        const abandoned = recorder.getSessionId();
        driver.emit();
        vi.advanceTimersByTime(10000);
        if (phase === 'queued') discard();
        await vi.advanceTimersByTimeAsync(0);
        if (phase === 'retrying') discard();
        expect(recorder.getSessionId()).not.toBe(abandoned);
        const current = recorder.getSessionId();
        await vi.advanceTimersByTimeAsync(1500);
        await recorder.stop();
        const old = calls.filter(c => c.sessionId === abandoned);
        expect(old).toHaveLength(phase === 'retrying' ? 1 : 0);
        expect(calls.at(-1)).toMatchObject({ sessionId: current, chunkIndex: 0, isFinal: true });
        expect(calls.at(-1)?.metadata?.user).toBeUndefined();
      } finally { recorder.destroy(); vi.useRealTimers(); }
    },
  );

  it.each(['pause', 'stop', 'switch', 'destroy'] as const)(
    'keeps retries and finalization scoped to the original owner on %s', async action => {
      vi.useFakeTimers();
      const sent: RecordingChunk[] = [];
      const recorder = new SessionRecorder({
        cache: { enabled: false }, chunkedUpload: { enabled: true, interval: 10000 }, maxRetries: 1,
        async onUpload(chunk) {
          sent.push(chunk);
          if (sent.length === 1) throw new Error('simulated outage');
          return { success: true };
        },
      });
      try {
        recorder.identify('first');
        recorder.start();
        const id = recorder.getSessionId();
        driver.emit();
        await vi.advanceTimersByTimeAsync(10000);
        expect(sent).toHaveLength(1);
        let closing: Promise<void> | undefined;
        if (action === 'switch') recorder.identify('second');
        else if (action === 'stop') { closing = recorder.stop(); recorder.clearRecording(); recorder.start(); }
        else recorder[action]();
        await vi.advanceTimersByTimeAsync(1500);
        await closing;
        const own = sent.filter(c => c.sessionId === id);
        expect(own.map(c => c.chunkIndex)).toEqual(
          action === 'stop' ? [0, 0, 1] : action === 'pause' ? [0, 0] : [0],
        );
        if (own.length > 1) expect(own[1]).toEqual(own[0]);
        if (action === 'switch') expect(recorder.getMetadata()?.user?.userId).toBe('second');
        if (action === 'stop') expect(own.at(-1)?.isFinal).toBe(true);
      } finally { recorder.destroy(); vi.useRealTimers(); }
    },
  );

  it('installs and releases the capture handle on startup failure and retry', () => {
    const errors: Error[] = [];
    const recorder = new SessionRecorder({ cache: { enabled: false }, onError: e => errors.push(e) });
    const spy = vi.spyOn(driver.active, 'add').mockImplementationOnce(() => { throw Error('driver refused'); });
    try {
      recorder.start();
      expect(recorder.getStatus()).toBe('idle');
      expect(errors[0]?.message).toBe('driver refused');
      recorder.start();
      expect(spy).toHaveBeenCalledTimes(2);
      expect(driver.active.size).toBe(1);
    } finally { spy.mockRestore(); recorder.destroy(); }
    expect(driver.active.size).toBe(0);
  });

  for (const outcome of ['confirmed', 'failed', 'rejected'] as const) {
    it.each(['pause', 'stop', 'clear', 'switch', 'destroy'] as const)(
      'isolates a late ' + outcome + ' response after %s', async action => {
        vi.useFakeTimers();
        let release!: () => void;
        const pending = new Promise<void>(resolve => { release = resolve; });
        const sent: RecordingChunk[] = [];
        const recorder = new SessionRecorder({
          cache: { enabled: false }, chunkedUpload: { enabled: true, interval: 10000 }, maxRetries: 0,
          async onUpload(chunk) {
            sent.push(chunk);
            if (sent.length !== 1) return { success: true };
            await pending;
            if (outcome === 'rejected') throw Error('offline');
            return { success: outcome === 'confirmed' };
          },
        });
        try {
          recorder.identify('first');
          recorder.start();
          const id = recorder.getSessionId();
          driver.emit();
          await vi.advanceTimersByTimeAsync(10000);
          expect(sent).toHaveLength(1);
          driver.emit();
          let closing: Promise<void> | undefined;
          if (action === 'switch') recorder.identify('second');
          else if (action === 'clear') { recorder.pause(); recorder.clearRecording(); recorder.start(); }
          else if (action === 'stop') { closing = recorder.stop(); recorder.start(); }
          else recorder[action]();
          release();
          await vi.advanceTimersByTimeAsync(0);
          await closing;
          if (action !== 'destroy') {
            if (action === 'pause') recorder.resume();
            else driver.emit();
            await recorder.stop();
          }
          const old = sent.filter(c => c.sessionId === id);
          const next = sent.filter(c => c.sessionId !== id);
          const delivered = action === 'stop' || action === 'pause';
          expect(old.map(c => c.chunkIndex)).toEqual(
            delivered ? (outcome === 'confirmed' ? [0, 1] : [0, 0, 1]) : [0],
          );
          if (delivered) {
            if (outcome !== 'confirmed') expect(old[1]).toEqual(old[0]);
            expect(old.at(-1)?.events).toHaveLength(1);
            expect(old.at(-1)?.isFinal).toBe(true);
          }
          expect(next).toHaveLength(action === 'destroy' || action === 'pause' ? 0 : 1);
          if (next.length) {
            expect(next[0]).toMatchObject({ chunkIndex: 0, isFinal: true });
            expect(next[0].events).toHaveLength(1);
            expect(next[0].metadata?.user?.userId).toBe(action === 'switch' ? 'second' : undefined);
          }
        } finally { release(); recorder.destroy(); vi.useRealTimers(); }
      },
    );
  }

});
