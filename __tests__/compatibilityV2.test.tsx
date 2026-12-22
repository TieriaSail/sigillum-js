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
