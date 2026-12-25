import { advance, type Surface } from './surface';
import { check, decode, json, reduce, snapshot, type Event, type Node } from './wire';

export type PageFiles = { recordingId: string; segments: string[] };

// The host supplies the authorized order and recording IDs independently.
// Segments must cover a prefix from zero. Only the last page may be incomplete.
export function joinPages(pages: PageFiles[]) {
  check(Array.isArray(pages) && pages.length > 0 && pages.length <= 32);
  const ids = new Set<string>(),
    events: Event[] = [];
  let remaining = 2097152,
    pieces = 0,
    last = 0,
    ended = true;
  const starts: number[] = [];
  for (const page of pages) {
    const { recordingId, segments } = page;
    check(
      ended &&
        !ids.has(recordingId) &&
        Array.isArray(segments) &&
        segments.length > 0 &&
        segments.length <= 32,
    );
    ids.add(recordingId);
    let tree: Node[] | undefined,
      surfaces: Surface[] | undefined,
      top: number | undefined,
      version: number | undefined;
    for (let i = 0; i < segments.length; i++) {
      const bytes = segments[i];
      check(typeof bytes === 'string' && (remaining -= bytes.length) >= 0 && ++pieces <= 128);
      const file = decode(bytes, recordingId);
      check(
        file.index === i && file.events[0].timestamp >= last && events.length + file.events.length <= 8192,
      );
      if (i === 0) {
        starts.push(file.events[0].timestamp);
        version = file.version;
      } else {
        check(!ended && tree && file.version === version);
        const base = file.events[1];
        check(base.type === 2);
        const expected = snapshot(tree, base.timestamp, top, surfaces);
        if (base.data.checkpoint) expected.data.checkpoint = base.data.checkpoint;
        check(json(expected) === json(base));
      }
      for (const e of file.events) {
        tree = reduce(tree, e);
        surfaces = advance(surfaces, e, tree);
        if (e.type === 2) top = e.data.scrollTop;
        if (e.type === 3 && e.data.source === 1) top = e.data.scrollTop;
        ended = e.type === 4 && !!e.data.viewEnd;
        events.push(e);
        last = e.timestamp;
      }
    }
  }
  return { events, starts, complete: ended };
}
