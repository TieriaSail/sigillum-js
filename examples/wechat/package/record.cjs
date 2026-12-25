// Mini program. The host supplies the trusted build output and synchronous grants.
const { createRecorder } = require('sigillum-js/wechat/recorder');

exports.start = function start(page, templateMap, allowed, emit) {
  const stop = createRecorder({
    templateMap,
    version: 3,
    permitted: () => allowed('visual'),
    scrollPermitted: () => allowed('scroll'),
    layoutPermitted: () => allowed('layout'),
    componentsPermitted: () => allowed('components'),
    emit,
  });
  if (stop.ready(() => page.data)) return stop;
  stop();
};
