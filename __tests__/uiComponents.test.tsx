import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, waitFor, act, fireEvent } from '@testing-library/react';

let lastReplayerEvents: unknown = null;
let lastReplayerOptions: Record<string, unknown> | null = null;

const seekPaused = vi.fn();
const constructed = vi.fn();
const destroyed = vi.fn();
const metadata = vi.fn();
const finishes: Array<() => void> = [];

class MockReplayer {
  wrapper: HTMLDivElement;
  constructor(events: unknown, options: Record<string, unknown>) {
    constructed(events);
    lastReplayerEvents = events;
    lastReplayerOptions = options;
    this.wrapper = document.createElement('div');
  }
  getMetaData() { metadata(); return { startTime: 0, endTime: 60000, totalTime: 60000 }; }
  getCurrentTime() { return 0; }
  on(name: string, listener: () => void) {
    if (name === 'finish') finishes.push(listener);
    return this;
  }
  play() { /* noop */ }
  pause(offset?: number) { seekPaused(offset); }
  setConfig() { /* noop */ }
  destroy() { destroyed(); }
  getMirror() { return {}; }
}

// rrweb-player 2.0.x 发布产物已损坏，组件改为直接驱动 rrweb 核心 Replayer。
vi.mock('rrweb', () => {
  return {
    Replayer: MockReplayer,
  };
});

import type { FieldMapping } from '../src/types';
import { ReplayPlayer, SessionInfo, ReplayPage } from '../src/ui/index';

const sampleServerData = {
  sessionId: 'sess-123',
  events: [{ type: 2, data: {}, timestamp: 1700000000000 }],
  startTime: 1700000000000,
  endTime: 1700000060000,
  duration: 60000,
  tags: [{ name: 'click', timestamp: 1700000030000 }],
  url: 'https://example.com/page',
  userAgent: 'Mozilla/5.0',
  screenResolution: '1920x1080',
  viewport: { width: 1280, height: 720 },
};

const customMappedData = {
  id: 'sess-456',
  content: JSON.stringify([{ type: 2, data: {}, timestamp: 1700000000000 }]),
  start_at: 1700000000000,
  end_at: 1700000060000,
  duration_ms: 60000,
  page_url: 'https://example.com/mapped',
};

const customFieldMapping: FieldMapping[] = [
  ['sessionId', 'id'],
  ['events', 'content', JSON.stringify, JSON.parse],
  ['startTime', 'start_at'],
  ['endTime', 'end_at'],
  ['duration', 'duration_ms'],
  ['url', 'page_url'],
];

describe('UI Components', () => {
  // Resolve the mock before any ReplayPage can unmount with its import pending.
  beforeAll(async () => {
    expect((await import('rrweb')).Replayer).toBe(MockReplayer);
  });

  beforeEach(() => {
    finishes.length = 0;
    constructed.mockClear();
    seekPaused.mockClear();
    destroyed.mockClear();
    metadata.mockReset();
    lastReplayerEvents = null;
    lastReplayerOptions = null;
  });

  afterEach(() => {
    cleanup();
  });

  describe('SessionInfo', () => {
    it('应显示会话信息', () => {
      render(<SessionInfo data={sampleServerData} />);

      expect(screen.getByText('Session Info')).toBeTruthy();
      expect(screen.getByText('sess-123')).toBeTruthy();
      expect(screen.getByText('https://example.com/page')).toBeTruthy();
      expect(screen.getByText('1920x1080')).toBeTruthy();
    });

    it('应显示录制时长', () => {
      render(<SessionInfo data={sampleServerData} />);
      // 60000ms = 1m 0s
      expect(screen.getByText('1m 0s')).toBeTruthy();
    });

    it('应显示视口大小', () => {
      render(<SessionInfo data={sampleServerData} />);
      expect(screen.getByText('1280x720')).toBeTruthy();
    });

    it('应显示事件数量和标记数量', () => {
      render(<SessionInfo data={sampleServerData} />);
      expect(screen.getByText('Event Count:')).toBeTruthy();
      expect(screen.getByText('Tag Count:')).toBeTruthy();
      const ones = screen.getAllByText('1');
      expect(ones.length).toBe(2); // 事件 1 + 标记 1
    });

    it('data 为 null 时不应渲染', () => {
      const { container } = render(<SessionInfo data={null as any} />);
      expect(container.innerHTML).toBe('');
    });

    it('应支持字段映射', () => {
      render(
        <SessionInfo
          data={customMappedData}
          fieldMapping={customFieldMapping}
        />
      );

      expect(screen.getByText('sess-456')).toBeTruthy();
      expect(screen.getByText('https://example.com/mapped')).toBeTruthy();
    });

    it('应支持自定义 className 和 style', () => {
      const { container } = render(
        <SessionInfo
          data={sampleServerData}
          className="custom-class"
          style={{ border: '1px solid red' }}
        />
      );

      const element = container.firstChild as HTMLElement;
      expect(element.className).toContain('custom-class');
      expect(element.style.border).toBe('1px solid red');
    });
  });

  describe('ReplayPlayer', () => {
    it('无数据时应显示"无录制数据"', () => {
      render(<ReplayPlayer data={null as any} />);
      expect(screen.getByText('No recording data')).toBeTruthy();
    });

    it('shows the empty state without controls for a recording with no events', () => {
      render(<ReplayPlayer data={{ ...sampleServerData, events: [] }} />);
      expect(screen.queryAllByRole('button')).toHaveLength(0);
      expect(screen.getByText('No recording data')).toBeTruthy();
      expect(constructed).not.toHaveBeenCalled();
    });

    it('keeps one player when the default config is omitted', async () => {
      const view = render(<ReplayPlayer data={sampleServerData} />);
      await waitFor(() => expect(constructed).toHaveBeenCalled());
      view.rerender(<ReplayPlayer className="updated" data={sampleServerData} />);
      await act(async () => { await vi.dynamicImportSettled(); });
      expect(constructed).toHaveBeenCalledTimes(1);
      expect(destroyed).not.toHaveBeenCalled();
      expect((lastReplayerOptions!.root as HTMLElement).style.visibility).toBe('visible');
      view.unmount();
      expect(destroyed).toHaveBeenCalledTimes(1);
    });

    it('cleans up a failed player and can load a different recording', async () => {
      metadata.mockImplementationOnce(() => { throw new Error('invalid recording'); });
      const config = {};
      const view = render(<ReplayPlayer config={config} data={sampleServerData} />);
      await screen.findByText('Failed to load player');
      const releasesAfterFailure = destroyed.mock.calls.length;
      view.rerender(<ReplayPlayer config={config} data={{ ...sampleServerData, sessionId: 'retry' }} />);
      await act(async () => { await vi.dynamicImportSettled(); });
      expect(constructed).toHaveBeenCalledTimes(2);
      expect(releasesAfterFailure).toBe(1);
      expect(destroyed).toHaveBeenCalledTimes(1);
      expect(screen.queryByText('Failed to load player')).toBeNull();
      view.unmount();
      expect(destroyed).toHaveBeenCalledTimes(2);
    });

    it('ignores finish events from a replaced recording', async () => {
      const onFinish = vi.fn();
      const config = {};
      const view = render(<ReplayPlayer config={config} data={sampleServerData} onFinish={onFinish} />);
      await waitFor(() => expect(finishes).toHaveLength(1));
      view.rerender(<ReplayPlayer config={config} data={{ ...sampleServerData, sessionId: 'next' }} onFinish={onFinish} />);
      await waitFor(() => expect(finishes).toHaveLength(2));
      act(() => finishes[0]());
      expect(onFinish).not.toHaveBeenCalled();
      act(() => finishes[1]());
      expect(onFinish).toHaveBeenCalledTimes(1);
    });

    it('keeps the instance and delivers events to the latest host callback', async () => {
      const first = vi.fn();
      const next = vi.fn();
      const view = render(<ReplayPlayer data={sampleServerData} onFinish={first} />);
      await screen.findByRole('button', { name: 'Play' });
      view.rerender(<ReplayPlayer data={sampleServerData} onFinish={next} />);
      await act(async () => { await vi.dynamicImportSettled(); });
      act(() => finishes[0]());
      expect(first).not.toHaveBeenCalled();
      expect(next).toHaveBeenCalledTimes(1);
      expect(destroyed).not.toHaveBeenCalled();
    });

    it('compares individual replay settings when the host recreates config', async () => {
      const view = render(<ReplayPlayer data={sampleServerData} config={{ speed: 2 }} />);
      await screen.findByRole('button', { name: 'Play' });
      view.rerender(<ReplayPlayer data={sampleServerData} config={{ speed: 2 }} />);
      await act(async () => { await vi.dynamicImportSettled(); });
      expect(destroyed).not.toHaveBeenCalled();
      view.rerender(<ReplayPlayer data={sampleServerData} config={{ speed: 4 }} />);
      await waitFor(() => expect(lastReplayerOptions?.speed).toBe(4));
      expect(destroyed).toHaveBeenCalledTimes(1);
    });

    const pointer = (target: HTMLElement | Window, name: string, id: number, x: number) => {
      const event = new MouseEvent(name, { clientX: x, bubbles: true });
      Object.defineProperty(event, 'pointerId', { value: id });
      fireEvent(target, event);
    };

    it.each(['pointercancel', 'blur', 'replacement', 'foreign pointer', 'hidden controls'])(
      'scopes progress drags to their pointer and player on %s', async mode => {
        const view = render(<ReplayPlayer data={sampleServerData} />);
        const play = await screen.findByRole('button', { name: 'Play' });
        const bar = play.parentElement!.previousElementSibling as HTMLElement;
        bar.getBoundingClientRect = () => new DOMRect(0, 0, 100, 10);
        try {
          pointer(bar, 'pointerdown', 7, 25);
          expect(seekPaused).toHaveBeenLastCalledWith(15000);
          pointer(window, 'pointermove', 7, 50);
          expect(seekPaused).toHaveBeenLastCalledWith(30000);
          if (mode === 'replacement') {
            view.rerender(<ReplayPlayer data={{ ...sampleServerData, sessionId: 'next' }} />);
            await waitFor(() => expect(constructed).toHaveBeenCalledTimes(2));
          } else if (mode === 'hidden controls') {
            view.rerender(<ReplayPlayer data={sampleServerData} config={{ showController: false }} />);
            await act(async () => { await vi.dynamicImportSettled(); });
          } else if (mode !== 'foreign pointer') {
            pointer(window, mode, 7, 80);
          }
          pointer(window, 'pointermove', mode === 'foreign pointer' ? 8 : 7, 75);
          expect(seekPaused).toHaveBeenCalledTimes(2);
          if (mode === 'foreign pointer') {
            pointer(window, 'pointerup', 8, 75);
            pointer(window, 'pointermove', 7, 100);
            expect(seekPaused).toHaveBeenLastCalledWith(60000);
          }
        } finally {
          pointer(window, 'pointerup', 7, 75);
        }
      },
    );

    it('does not seek when a hidden progress bar has no width', async () => {
      render(<ReplayPlayer data={sampleServerData} />);
      const play = await screen.findByRole('button', { name: 'Play' });
      const bar = play.parentElement!.previousElementSibling as HTMLElement;
      pointer(bar, 'pointerdown', 8, 0);
      pointer(window, 'pointerup', 8, 0);
      expect(seekPaused).not.toHaveBeenCalled();
    });

    it('有数据时应渲染容器', async () => {
      await act(async () => {
        render(<ReplayPlayer data={sampleServerData} />);
      });
      await waitFor(() => expect(lastReplayerOptions).not.toBeNull());

      expect(document.querySelector('div')).toBeTruthy();
    });

    it('应支持自定义 className 和 style', async () => {
      let container!: HTMLElement;
      await act(async () => {
        ({ container } = render(
          <ReplayPlayer
            data={sampleServerData}
            className="player-class"
            style={{ height: '500px' }}
          />
        ));
      });
      await waitFor(() => expect(lastReplayerOptions).not.toBeNull());

      const element = container.firstChild as HTMLElement;
      expect(element.className).toContain('player-class');
      expect(element.style.height).toBe('500px');
    });

    it('应支持字段映射', async () => {
      let container!: HTMLElement;
      await act(async () => {
        ({ container } = render(
          <ReplayPlayer
            data={customMappedData}
            fieldMapping={customFieldMapping}
          />
        ));
      });
      await waitFor(() => expect(lastReplayerOptions).not.toBeNull());

      expect(container.querySelector('div')).toBeTruthy();
    });

    it('events 应作为 Replayer 的第一个构造参数传入', async () => {
      await act(async () => {
        render(<ReplayPlayer data={sampleServerData} />);
      });

      await waitFor(() => expect(lastReplayerEvents).not.toBeNull());
      expect(lastReplayerEvents).toEqual(sampleServerData.events);
    });

    it('应透传 rrweb Replayer 显式字段（UNSAFE_replayCanvas, mouseTail, triggerFocus, insertStyleRules）', async () => {
      await act(async () => {
        render(
          <ReplayPlayer
            data={sampleServerData}
            config={{
              UNSAFE_replayCanvas: true,
              mouseTail: false,
              triggerFocus: true,
              insertStyleRules: ['body { color: red; }'],
            }}
          />
        );
      });

      await waitFor(() => expect(lastReplayerOptions).not.toBeNull());
      expect(lastReplayerOptions!.UNSAFE_replayCanvas).toBe(true);
      expect(lastReplayerOptions!.mouseTail).toBe(false);
      expect(lastReplayerOptions!.triggerFocus).toBe(true);
      expect(lastReplayerOptions!.insertStyleRules).toEqual(['body { color: red; }']);
    });

    it('应始终把挂载点设为 root，且 events 由第一个参数提供（不被 replayerConfig 覆盖）', async () => {
      await act(async () => {
        render(
          <ReplayPlayer
            data={sampleServerData}
            config={{
              replayerConfig: {
                showWarning: false,
                root: document.createElement('span'),
              },
            }}
          />
        );
      });

      await waitFor(() => expect(lastReplayerOptions).not.toBeNull());
      expect(lastReplayerOptions!.showWarning).toBe(false);
      // events 走第一个构造参数，始终是录制数据本身
      expect(lastReplayerEvents).toEqual(sampleServerData.events);
      // root 始终被组件强制设为内部 frame（不被 replayerConfig 覆盖）
      expect(lastReplayerOptions!.root).toBeInstanceOf(HTMLElement);
      expect((lastReplayerOptions!.root as HTMLElement).tagName).toBe('DIV');
    });

    it('显式字段优先级高于 replayerConfig', async () => {
      await act(async () => {
        render(
          <ReplayPlayer
            data={sampleServerData}
            config={{
              UNSAFE_replayCanvas: true,
              replayerConfig: {
                UNSAFE_replayCanvas: false,
              },
            }}
          />
        );
      });

      await waitFor(() => expect(lastReplayerOptions).not.toBeNull());
      expect(lastReplayerOptions!.UNSAFE_replayCanvas).toBe(true);
    });

    it('默认 config 值应正确传递', async () => {
      await act(async () => {
        render(
          <ReplayPlayer data={sampleServerData} config={{}} />
        );
      });

      await waitFor(() => expect(lastReplayerOptions).not.toBeNull());
      expect(lastReplayerOptions!.speed).toBe(1);
      expect(lastReplayerOptions!.skipInactive).toBe(true);
      expect(lastReplayerOptions!.UNSAFE_replayCanvas).toBeUndefined();
      // autoPlay / showController 属于控制条层，不应出现在 Replayer 选项里
      expect(lastReplayerOptions!.autoPlay).toBeUndefined();
      expect(lastReplayerOptions!.showController).toBeUndefined();
    });
  });

  describe('ReplayPage', () => {
    it('应同时渲染 SessionInfo 和 ReplayPlayer', async () => {
      render(<ReplayPage data={sampleServerData} />);

      await waitFor(() => expect(constructed).toHaveBeenCalled());
      // SessionInfo 应该可见
      expect(screen.getByText('Session Info')).toBeTruthy();
      expect(screen.getByText('sess-123')).toBeTruthy();
    });

    it('showInfo=false 应隐藏 SessionInfo', () => {
      render(<ReplayPage data={sampleServerData} showInfo={false} />);

      expect(screen.queryByText('Session Info')).toBeNull();
    });

    it('showInfo 默认为 true', () => {
      render(<ReplayPage data={sampleServerData} />);
      expect(screen.getByText('Session Info')).toBeTruthy();
    });
  });
});

