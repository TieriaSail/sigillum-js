// Browser. The host must authorize this exact recording and verify its integrity.
import { createJourney } from 'sigillum-js/wechat/player';

export function play(container, visits, signal) {
  const player = createJourney(container, visits, signal);
  player?.play();
  return player;
}
