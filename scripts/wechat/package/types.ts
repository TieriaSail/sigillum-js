// Typecheck the installed public surface under both ESM and CommonJS.
import { compile } from 'sigillum-js/wechat/compiler';
import { createRecorder, createSegments, type ReplayEvent } from 'sigillum-js/wechat/recorder';
import { createJourney, createPlayer } from 'sigillum-js/wechat/player';

const templateMap = compile('project', { page: 'index', flags: ['busy'] });
const stop = createRecorder({ templateMap, permitted: () => true, emit: (e: ReplayEvent) => e.type });
stop.ready(() => ({ busy: true }));
stop();
declare const queue: ReturnType<typeof createSegments>;
const raw = queue.peek()?.bytes;
if (raw) {
  const signal = new AbortController().signal;
  createPlayer(document.body, raw, 'visit', signal)?.destroy();
  createJourney(document.body, [{ recordingId: 'visit', segments: [raw] }], signal)?.seek(0);
}
// @ts-expect-error permission is required
createRecorder({ templateMap, emit() {} });
// @ts-expect-error raw events are not approved recording segments
createJourney(document.body, [{ recordingId: 'visit', segments: [{}] }], new AbortController().signal);

import { compileStyles } from 'sigillum-js/wechat/compiler';
const styles = compileStyles('', { page: 'index', flags: [] });
stop.measureLayout(styles, 375, 0)?.(() => [{ left: 1, top: 5, width: 10, height: 10 }]);
// @ts-expect-error arbitrary CSS cannot enter the recorder
stop.measureLayout([{ tone: 'url', unit: 'px', radius: 8 }], 375);
