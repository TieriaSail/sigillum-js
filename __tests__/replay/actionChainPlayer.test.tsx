import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ActionChainPlayer } from '../../src/replay/ActionChainPlayer';
import type { MiniAppRawRecordingData } from '../../src/core/types';

const sample: MiniAppRawRecordingData = {
  sessionId: 'a', startTime: 0, endTime: 2000, duration: 2000,
  events: [0, 1000, 2000].map(timestamp => ({ type: 'tap', timestamp, data: {} })),
};

describe('ActionChainPlayer', () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('renders partial legacy metadata without crashing the host', () => {
    const { events } = sample;
    const view = render(<ActionChainPlayer data={{ events } as MiniAppRawRecordingData} />);
    expect(view.container.textContent).not.toContain('NaN');
    expect(view.container.querySelectorAll('[data-action-idx]')).toHaveLength(3);
  });

  it('can switch from an unreadable recording to a valid one and back', () => {
    const invalid = { ...sample, events: [null] } as unknown as MiniAppRawRecordingData;
    const view = render(<ActionChainPlayer data={invalid} />);
    expect(screen.getByText('Unable to read action recording')).toBeTruthy();
    view.rerender(<ActionChainPlayer data={sample} />);
    expect(screen.getByRole('button', { name: '播放' })).toBeTruthy();
    view.rerender(<ActionChainPlayer data={{ ...sample, events: null } as unknown as MiniAppRawRecordingData} />);
    expect(screen.getByText('Unable to read action recording')).toBeTruthy();
  });

  it('keeps the same action position when only the envelope is recreated', () => {
    vi.useFakeTimers();
    const highlight = vi.fn();
    const envelope = { sigillum: true, source: 'miniapp', schemaVersion: 1, sdkVersion: '2',
      exportedAt: 1, recording: sample } as const;
    const view = render(<ActionChainPlayer data={envelope} autoPlay onActionHighlight={highlight} />);
    act(() => { vi.advanceTimersByTime(500); });
    view.rerender(<ActionChainPlayer data={{ ...envelope }} autoPlay onActionHighlight={highlight} />);
    act(() => { vi.advanceTimersByTime(500); });
    expect(highlight.mock.calls.map(call => call[1])).toEqual([0, 1]);
  });

  it('can play without scrollIntoView and does not submit a host form', () => {
    const submit = vi.fn(event => event.preventDefault());
    const highlight = vi.fn();
    render(<form onSubmit={submit}><ActionChainPlayer data={sample} onActionHighlight={highlight} /></form>);
    fireEvent.click(screen.getByRole('button', { name: '播放' }));
    expect(submit).not.toHaveBeenCalled();
    expect(highlight).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: '暂停' })).toBeTruthy();
  });

  it('retimes the remaining interval on speed change and resumes without skipping ahead', () => {
    vi.useFakeTimers();
    const highlight = vi.fn();
    const view = render(<ActionChainPlayer data={sample} onActionHighlight={highlight} />);
    for (const el of view.container.querySelectorAll('[data-action-idx]')) el.scrollIntoView = vi.fn();
    fireEvent.click(screen.getByRole('button', { name: '播放' }));
    act(() => { vi.advanceTimersByTime(400); });
    fireEvent.change(screen.getByLabelText('播放速度'), { target: { value: '2' } });
    act(() => { vi.advanceTimersByTime(300); });
    expect(highlight.mock.calls.map(call => call[1])).toEqual([0, 1]);
    act(() => { vi.advanceTimersByTime(100); });
    fireEvent.click(screen.getByRole('button', { name: '暂停' }));
    act(() => { vi.advanceTimersByTime(2000); });
    fireEvent.click(screen.getByRole('button', { name: '播放' }));
    act(() => { vi.advanceTimersByTime(399); });
    expect(highlight).toHaveBeenCalledTimes(2);
    act(() => { vi.advanceTimersByTime(1); });
    expect(highlight.mock.calls.map(call => call[1])).toEqual([0, 1, 2]);
  });

  it('drops the prior pending action when replacing data with a new speed', () => {
    vi.useFakeTimers();
    const highlight = vi.fn();
    const view = render(<ActionChainPlayer data={sample} autoPlay onActionHighlight={highlight} />);
    act(() => { vi.advanceTimersByTime(100); });
    view.rerender(<ActionChainPlayer data={{ ...sample, sessionId: 'b' }} speed={2} autoPlay onActionHighlight={highlight} />);
    act(() => { vi.advanceTimersByTime(500); });
    expect(highlight.mock.calls.map(call => call[1])).toEqual([0, 0, 1]);
    view.unmount();
    act(() => { vi.advanceTimersByTime(4000); });
    expect(highlight).toHaveBeenCalledTimes(3);
  });
});
