import type { CaptureEngine, Clock, Controls, Values } from '../engine';
import type { Event } from './wire';

type Recorder = {
  record(options: object): () => void;
  page(definition: object): Record<string, Function>;
  addCustomEvent(tag: string): void;
};

type Replayer = new (
  events: Event[],
  options: {
    onEvent(e: Event | { type: '__RESET__' }): void;
    onTimeUpdate(ms: number, duration: number): void;
  },
) => Controls;

export function armsClock(Backend: Replayer): Clock {
  return (events, sink) => {
    let baseline = false;
    return new Backend(events, {
      onEvent(e) {
        if (e.type === '__RESET__') {
          baseline = false;
          sink.reset();
          return;
        }
        // On rewind ARMS sends the preceding page scroll before the chosen
        // checkpoint. Our v2 snapshots already carry their own complete offset.
        if (!baseline && e.type === 3 && [1, 6, 8].includes(e.data.source)) return;
        if (e.type === 2) baseline = true;
        sink.event(e);
      },
      onTimeUpdate: sink.progress,
    });
  };
}

export function armsCapture(factory: () => Recorder): CaptureEngine {
  return (map, receive) => {
    const engine = factory();
    let release: (() => void) | undefined;
    let def: Record<string, Function>;
    let closed = false;
    const page = {
      route: 'index',
      data: Object.create(null) as Values,
      setData(p: Values, done?: () => void) {
        Object.assign(this.data, p);
        done?.();
      },
    };
    return {
      start(data) {
        page.data = data;
        // The coordinator owns checkpoints at whole-update boundaries.
        const max = Number.MAX_SAFE_INTEGER;
        const stop = engine.record({
          templateMap: map,
          emit(e: any) {
            // Raw setData mutations contain field names. Keep only the DOM channel.
            if (closed || (e?.type === 3 && e?.data?.source === 0)) return;
            receive(e);
          },
          maskInput: true,
          scrollThrottleMs: 0,
          styleEnabled: false,
          checkpointMaxMutations: max,
          checkpointMaxIntervalMs: max,
          checkpointMaxBytes: max,
        });
        if (closed) return stop();
        release = stop;
        def = engine.page({ interact() {}, scroll() {} });
        if (!closed) def.onLoad.call(page);
        if (!closed) def.onShow.call(page);
        if (!closed) def.onReady.call(page);
      },
      update: (delta) => page.setData(delta),
      action(kind, timestamp) {
        if (kind === 'mark') engine.addCustomEvent('mark');
        else def.interact.call(page, { type: kind, timeStamp: timestamp, target: {}, currentTarget: {} });
      },
      scrollView(slot, top, timestamp) {
        def.scroll.call(page, {
          type: 'scroll',
          timeStamp: timestamp,
          currentTarget: { id: 's' + slot },
          target: {},
          detail: { scrollTop: top },
        });
      },
      hide: () => def.onHide.call(page),
      close() {
        closed = true;
        const stop = release;
        release = undefined;
        stop?.();
      },
    };
  };
}
