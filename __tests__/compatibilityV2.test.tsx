import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ReplayRouter } from '../src/ui/ReplayRouter';

const { web, actions } = vi.hoisted(() => ({
  web: vi.fn((_props: unknown) => 'web player'),
  actions: vi.fn(() => 'action player'),
}));
vi.mock('../src/ui/ReplayPlayer', () => ({ ReplayPlayer: web }));
vi.mock('../src/replay/ActionChainPlayer', () => ({ ActionChainPlayer: actions }));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const legacy = { sigillum: true, schemaVersion: 1, sdkVersion: '2.1.0-beta.5', exportedAt: 10 };
const action = { sessionId: 'old', events: [{ type: 'tap', timestamp: 1, data: {} }] };

it('passes v1 Web data and its application unpacker through to the original player', async () => {
  const data = { ...legacy, source: 'web', recording: { events: ['packed-a', 'packed-b'] } };
  const unpackFn = vi.fn();
  render(<ReplayRouter data={data} replayConfig={{ unpackFn }} />);
  await screen.findByText('web player');
  expect(web.mock.calls[0][0]).toMatchObject({
    data: data.recording, config: { unpackFn },
  });
  expect(unpackFn).not.toHaveBeenCalled();
});

it('leaves action streams untouched when a host also configures Web aliases', async () => {
  const decode = vi.fn();
  for (const data of [action, { ...legacy, source: 'miniapp', recording: action }]) {
    const ui = render(
      <ReplayRouter data={data} fieldMapping={[['events', 'events', value => value, decode]]} />,
    );
    await screen.findByText('action player');
    expect(decode).not.toHaveBeenCalled();
    ui.unmount();
  }
});

it('does not downgrade unknown versions or incomplete v2 envelopes to old formats', () => {
  for (const schemaVersion of [2, 99]) {
    const data = { ...legacy, schemaVersion, source: 'miniapp', recording: action, ...action };
    const ui = render(<ReplayRouter data={data} />);
    expect(ui.getByText(/Unable to detect/)).toBeDefined();
    ui.unmount();
  }
  expect(actions).not.toHaveBeenCalled();
  expect(web).not.toHaveBeenCalled();
});

it('does not route a hidden explicit version as a legacy action array', () => {
  const data = new Proxy({ ...legacy, schemaVersion: 99, ...action }, { has: () => false });
  const unknown = vi.fn();
  const ui = render(<ReplayRouter data={data} onUnknownFormat={unknown} />);
  expect(ui.getByText(/Unable to detect/)).toBeDefined();
  expect(unknown).toHaveBeenCalledTimes(1);
  expect(actions).not.toHaveBeenCalled();
});

it('pins the first explicit version across format detection and playback', () => {
  let reads = 0;
  const data = new Proxy({ ...legacy, schemaVersion: 99, source: 'miniapp', recording: action }, {
    getOwnPropertyDescriptor(target, key) {
      if (key === 'schemaVersion' && reads++ > 0) return { configurable: true, value: 1 };
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
  });
  const ui = render(<ReplayRouter data={data} />);
  expect(ui.getByText(/Unable to detect/)).toBeDefined();
  expect(reads).toBe(1);
  expect(actions).not.toHaveBeenCalled();
});
