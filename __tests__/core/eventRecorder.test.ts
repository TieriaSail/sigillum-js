import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { EventRecorder } from '../../src/core/EventRecorder';
import type { MiniAppRecorderOptions, TrackEvent } from '../../src/core/types';

describe('EventRecorder', () => {
  let recorder: EventRecorder;
  let options: MiniAppRecorderOptions;

  beforeEach(() => {
    vi.useFakeTimers();
    options = {
      maxDuration: 60000,
      maxEvents: 100,
      maxRetries: 1,
      debug: false,
    };
    recorder = new EventRecorder(options);
  });

  it('isolates masked input, caller-owned traits, metadata and page summaries', async () => {
    recorder = new EventRecorder({ ...options, maskInputs: true,
      onEventEmit(event) { if (event.type === 'input') event.data.value = 'secret'; },
    });
    recorder.start('wechat');
    const traits = { account: { group: 'first' } };
    recorder.captureEvent({ type: 'identify', timestamp: 2, data: { traits } });
    traits.account.group = 'second';
    recorder.captureEvent({ type: 'input', timestamp: 3, data: { value: 'secret' } });
    recorder.captureEvent({ type: 'page_enter', timestamp: 4, data: { from: 'a', page: 'b' } });
    recorder.getSummary()!.pageChanges[0].to = 'mutated';
    recorder.getMetadata()!.platform = 'other';
    await recorder.stop();
    const result = recorder.exportRecording()!.recording;
    expect(result.events[1].data.traits).toEqual({ account: { group: 'first' } });
    expect(result.events[2].data.value).toBe('******');
    expect(result.metadata?.platform).toBe('wechat');
    expect(result.summary?.pageChanges[0].to).toBe('b');
  });

  it('isolates an export while the final chunk and complete upload are pending', async () => {
    const full = vi.fn().mockResolvedValue({ success: true });
    recorder = new EventRecorder({ ...options, onUpload: full, chunkedUpload: { enabled: true },
      onChunkUpload: async () => ({ success: true }),
    });
    recorder.start('wechat');
    const stopped = recorder.stop();
    const exported = recorder.exportRecording()!.recording;
    exported.events[0].data.platform = exported.metadata!.platform = 'mutated';
    await stopped;
    for (const record of [recorder.exportRecording()!.recording, full.mock.calls[0][0].recording]) {
      expect(record.events[0].data.platform).toBe('wechat');
      expect(record.metadata.platform).toBe('wechat');
    }
  });

  it('isolates an unserializable event without losing the rest of an upload', async () => {
    const full = vi.fn().mockResolvedValue({ success: true });
    const onError = vi.fn(() => { throw Error('diagnostic'); });
    recorder = new EventRecorder({ ...options, onError, onUpload: full });
    recorder.start('wechat');
    const data: Record<string, unknown> = {};
    data.loop = data;
    recorder.captureEvent({ type: 'identify', timestamp: 2, data });
    recorder.captureEvent({ type: 'tap', timestamp: 3, data: {} });
    await recorder.stop();
    expect(onError).toHaveBeenCalledOnce();
    expect(full.mock.calls[0][0].recording.events.map((e: TrackEvent) => e.type))
      .toEqual(['session_start', 'tap', 'session_end']);
  });

  it('leaves no timer from a synchronous pause-resume during setup', async () => {
    const send = vi.fn().mockResolvedValue({ success: true });
    recorder = new EventRecorder({ ...options,
      chunkedUpload: { enabled: true, interval: 500 }, onChunkUpload: send,
      onEventEmit(event) {
        if (event.type === 'session_start') { recorder.pause(); recorder.resume(); }
      },
    });
    const initial = vi.getTimerCount();
    recorder.start('wechat');
    await recorder.stop();
    expect(vi.getTimerCount()).toBe(initial);
    expect(send).toHaveBeenCalledOnce();
  });

  it('emits one terminal event even when its callback calls stop', async () => {
    const full = vi.fn().mockResolvedValue({ success: true });
    recorder = new EventRecorder({ ...options, maxDuration: 25, onUpload: full,
      onEventEmit(event) { if (event.type === 'session_end') void recorder.stop(); },
    });
    recorder.start('wechat');
    await vi.advanceTimersByTimeAsync(25);
    expect(full).toHaveBeenCalledOnce();
    expect(full.mock.calls[0][0].recording.events.map((e: TrackEvent) => e.type))
      .toEqual(['session_start', 'session_end']);
    expect(full.mock.calls[0][0].recording.events[1].data.reason).toBe('max_duration');
  });

  it.each(['in flight', 'backoff', 'restart'])('guards late uploads after %s', async phase => {
    let finish!: () => void;
    const chunk = vi.fn().mockResolvedValue({ success: true }).mockImplementationOnce(
      () => new Promise(resolve => { finish = () => resolve({ success: false, shouldRetry: true }); }),
    );
    const full = vi.fn().mockResolvedValue({ success: true });
    recorder = new EventRecorder({
      ...options, onUpload: full, onChunkUpload: chunk,
      chunkedUpload: { enabled: true, interval: 60000 },
    });
    recorder.start('wechat');
    const closing = recorder.stop();
    await vi.advanceTimersByTimeAsync(0);
    expect(chunk).toHaveBeenCalledOnce();
    const id = chunk.mock.calls[0][0].sessionId;
    if (phase === 'backoff') {
      finish();
      await vi.advanceTimersByTimeAsync(10);
    }
    if (phase === 'restart') recorder.start('wechat');
    else recorder.destroy();
    if (phase !== 'backoff') finish();
    await vi.advanceTimersByTimeAsync(1200);
    await closing;
    expect(full.mock.calls.map(([data]) => data.recording.sessionId))
      .toEqual(phase === 'restart' ? [id] : []);
    expect(chunk).toHaveBeenCalledTimes(phase === 'restart' ? 2 : 1);
  });

  it('does not restart inside a destroy callback or leave a new timer behind', () => {
    recorder = new EventRecorder({
      ...options, onStatusChange(next) { if (next === 'stopped') recorder.start('wechat'); },
    });
    const timers = vi.getTimerCount();
    recorder.start('wechat');
    recorder.destroy();
    expect(recorder.getStatus()).toBe('stopped');
    expect(vi.getTimerCount()).toBe(timers);
  });

  it('closes only the remaining range on buffer overflow after a successful upload', async () => {
    const send = vi.fn().mockResolvedValue({ success: true });
    recorder = new EventRecorder({
      ...options, maxEvents: 2, onChunkUpload: send,
      chunkedUpload: { enabled: true, interval: 1000 },
    });
    recorder.start('wechat');
    await vi.advanceTimersByTimeAsync(1000);
    recorder.captureEvent({ type: 'tap', timestamp: Date.now(), data: {} });
    recorder.captureEvent({ type: 'tap', timestamp: Date.now(), data: {} });
    await vi.advanceTimersByTimeAsync(1000);
    expect(recorder.getStatus()).toBe('stopped');
    expect(send.mock.calls.map(([chunk]) => [
      chunk.chunkIndex, chunk.isFinal, chunk.events.map((e: TrackEvent) => e.type),
    ])).toEqual([[0, false, ['session_start']], [1, true, ['tap', 'session_end']]]);
    expect(send.mock.calls[1][0].events[1].data.reason).toBe('buffer_full');
  });

  it('does not start timers after a status callback has already stopped the session', async () => {
    recorder = new EventRecorder({
      ...options, chunkedUpload: { enabled: true, interval: 1000 },
      onChunkUpload: async () => ({ success: true }),
      onStatusChange(next) { if (next === 'recording') void recorder.stop(); },
    });
    const before = vi.getTimerCount();
    recorder.start('wechat');
    await vi.advanceTimersByTimeAsync(0);
    expect(recorder.getStatus()).toBe('stopped');
    expect(vi.getTimerCount()).toBe(before);
  });

  it('keeps the original recording and payload intact when a full upload is retried', async () => {
    const sent: string[] = [];
    recorder = new EventRecorder({
      ...options,
      onUpload: async data => {
        sent.push(JSON.stringify(data));
        data.recording.events.length = 0;
        if (sent.length === 1) throw new Error('lost reply');
        return { success: true };
      },
    });
    recorder.start('wechat');
    const stop = recorder.stop();
    await vi.advanceTimersByTimeAsync(1000);
    await stop;
    expect(sent).toHaveLength(2);
    expect(sent[1]).toBe(sent[0]);
    expect(recorder.getEventCount()).toBe(2);
  });

  afterEach(() => {
    recorder.destroy();
    vi.useRealTimers();
  });

  describe('生命周期', () => {
    it('初始状态应为 idle', () => {
      expect(recorder.getStatus()).toBe('idle');
      expect(recorder.getSessionId()).toBe('');
      expect(recorder.getEventCount()).toBe(0);
    });

    it('start 应切换到 recording 状态', () => {
      recorder.start('wechat');
      expect(recorder.getStatus()).toBe('recording');
      expect(recorder.getSessionId()).toBeTruthy();
    });

    it('start 应生成 session_start 事件', () => {
      recorder.start('wechat', '1.0.0');
      expect(recorder.getEventCount()).toBe(1);
    });

    it('重复 start 应忽略', () => {
      recorder.start('wechat');
      const id = recorder.getSessionId();
      recorder.start('wechat');
      expect(recorder.getSessionId()).toBe(id);
    });

    it('stop 应切换到 stopped 状态', async () => {
      recorder.start('wechat');
      await recorder.stop();
      expect(recorder.getStatus()).toBe('stopped');
    });

    it('stop 应生成 session_end 事件', async () => {
      recorder.start('wechat');
      const countBefore = recorder.getEventCount();
      await recorder.stop();
      expect(recorder.getEventCount()).toBe(countBefore + 1);
    });

    it('idle 状态 stop 应忽略', async () => {
      await recorder.stop();
      expect(recorder.getStatus()).toBe('idle');
    });

    it('pause 应切换到 paused 状态', () => {
      recorder.start('wechat');
      recorder.pause();
      expect(recorder.getStatus()).toBe('paused');
    });

    it('非 recording 状态 pause 应忽略', () => {
      recorder.pause();
      expect(recorder.getStatus()).toBe('idle');
    });

    it('resume 应从 paused 恢复到 recording', () => {
      recorder.start('wechat');
      recorder.pause();
      recorder.resume();
      expect(recorder.getStatus()).toBe('recording');
    });

    it('非 paused 状态 resume 应忽略', () => {
      recorder.resume();
      expect(recorder.getStatus()).toBe('idle');
    });

    it('destroy 应切换到 stopped 并清空', () => {
      recorder.start('wechat');
      recorder.captureEvent({ type: 'tap', timestamp: Date.now(), data: {} });
      recorder.destroy();
      expect(recorder.getStatus()).toBe('stopped');
      expect(recorder.getEventCount()).toBe(0);
    });
  });

  describe('事件采集', () => {
    it('recording 状态下应接受事件', () => {
      recorder.start('wechat');
      recorder.captureEvent({ type: 'tap', timestamp: Date.now(), data: { x: 100, y: 200, target: {}, page: 'pages/index' } });
      expect(recorder.getEventCount()).toBe(2); // session_start + tap
    });

    it('非 recording 状态下应忽略事件', () => {
      recorder.captureEvent({ type: 'tap', timestamp: Date.now(), data: {} });
      expect(recorder.getEventCount()).toBe(0);
    });

    it('达到 maxEvents 应自动停止', () => {
      const smallRecorder = new EventRecorder({ ...options, maxEvents: 5 });
      smallRecorder.start('wechat');
      // session_start 已占 1 个
      for (let i = 0; i < 10; i++) {
        smallRecorder.captureEvent({ type: 'tap', timestamp: Date.now() + i, data: {} });
      }
      expect(smallRecorder.getStatus()).toBe('stopped');
      smallRecorder.destroy();
    });

    it('onEventEmit 回调应在每次采集时触发', () => {
      const onEventEmit = vi.fn();
      const r = new EventRecorder({ ...options, onEventEmit });
      r.start('wechat');
      r.captureEvent({ type: 'tap', timestamp: Date.now(), data: {} });
      // session_start + tap
      expect(onEventEmit).toHaveBeenCalledTimes(2);
      r.destroy();
    });

    it('maskInputs 应脱敏 input 事件的 value', () => {
      const r = new EventRecorder({ ...options, maskInputs: true });
      r.start('wechat');
      r.captureEvent({ type: 'input', timestamp: Date.now(), data: { value: 'secret', target: {}, page: 'p' } });
      const exported = (r as any).buffer.getEvents();
      const inputEvent = exported.find((e: any) => e.type === 'input');
      expect(inputEvent.data.value).toBe('******');
      r.destroy();
    });

    it('maskInputs 脱敏不应修改原始事件对象', () => {
      const r = new EventRecorder({ ...options, maskInputs: true });
      r.start('wechat');
      const originalData = { value: 'hello', target: {}, page: 'p' };
      const event: TrackEvent = { type: 'input', timestamp: Date.now(), data: originalData };
      r.captureEvent(event);
      expect(originalData.value).toBe('hello');
      r.destroy();
    });

    it('maskInputs=false 不应脱敏', () => {
      const r = new EventRecorder({ ...options, maskInputs: false });
      r.start('wechat');
      r.captureEvent({ type: 'input', timestamp: Date.now(), data: { value: 'plain', target: {}, page: 'p' } });
      const exported = (r as any).buffer.getEvents();
      const inputEvent = exported.find((e: any) => e.type === 'input');
      expect(inputEvent.data.value).toBe('plain');
      r.destroy();
    });

    it('maskInputs 未指定时默认不脱敏', () => {
      const r = new EventRecorder(options);
      r.start('wechat');
      r.captureEvent({ type: 'input', timestamp: Date.now(), data: { value: 'visible', target: {}, page: 'p' } });
      const exported = (r as any).buffer.getEvents();
      const inputEvent = exported.find((e: any) => e.type === 'input');
      expect(inputEvent.data.value).toBe('visible');
      r.destroy();
    });
  });

  describe('行为统计', () => {
    it('应正确统计 tap 次数', () => {
      recorder.start('wechat');
      recorder.captureEvent({ type: 'tap', timestamp: Date.now(), data: {} });
      recorder.captureEvent({ type: 'tap', timestamp: Date.now(), data: {} });
      recorder.captureEvent({ type: 'longpress', timestamp: Date.now(), data: {} });
      const summary = recorder.getSummary();
      expect(summary?.tapCount).toBe(3);
    });

    it('应正确统计 input 次数', () => {
      recorder.start('wechat');
      recorder.captureEvent({ type: 'input', timestamp: Date.now(), data: {} });
      recorder.captureEvent({ type: 'input', timestamp: Date.now(), data: {} });
      expect(recorder.getSummary()?.inputCount).toBe(2);
    });

    it('应正确统计 scroll 次数', () => {
      recorder.start('wechat');
      recorder.captureEvent({ type: 'scroll', timestamp: Date.now(), data: {} });
      expect(recorder.getSummary()?.scrollCount).toBe(1);
    });

    it('应正确追踪页面变化', () => {
      recorder.start('wechat');
      recorder.captureEvent({
        type: 'page_enter',
        timestamp: Date.now(),
        data: { page: 'pages/detail', from: 'pages/index' },
      });
      const summary = recorder.getSummary();
      expect(summary?.pageChangeCount).toBe(1);
      expect(summary?.visitedPages).toContain('pages/detail');
    });

    it('idle 状态 getSummary 应返回 null', () => {
      expect(recorder.getSummary()).toBeNull();
    });
  });

  describe('maxDuration', () => {
    it('超过最大时长应自动停止', () => {
      recorder.start('wechat');
      expect(recorder.getStatus()).toBe('recording');
      vi.advanceTimersByTime(61000);
      expect(recorder.getStatus()).toBe('stopped');
    });

    it('pause/resume 后 maxDuration 应按剩余时间计算', () => {
      const r = new EventRecorder({ ...options, maxDuration: 10000 });
      r.start('wechat');
      vi.advanceTimersByTime(4000);
      r.pause();
      vi.advanceTimersByTime(100000); // 暂停期间不计时
      r.resume();
      expect(r.getStatus()).toBe('recording');
      // 剩余 6000ms，前进 5000ms 不应停止
      vi.advanceTimersByTime(5000);
      expect(r.getStatus()).toBe('recording');
      // 再前进 2000ms 应停止（总计已超过 10000ms 录制时间）
      vi.advanceTimersByTime(2000);
      expect(r.getStatus()).toBe('stopped');
      r.destroy();
    });
  });

  describe('状态回调', () => {
    it('onStatusChange 应在状态变化时触发', () => {
      const onStatusChange = vi.fn();
      const r = new EventRecorder({ ...options, onStatusChange });
      r.start('wechat');
      expect(onStatusChange).toHaveBeenCalledWith('recording', 'idle');
      r.pause();
      expect(onStatusChange).toHaveBeenCalledWith('paused', 'recording');
      r.destroy();
    });

    it('onError 应在上传最终失败时触发', async () => {
      const onError = vi.fn();
      const onUpload = vi.fn().mockRejectedValue(new Error('fail'));
      const r = new EventRecorder({ ...options, onUpload, onError, maxRetries: 0 });
      r.start('wechat');
      r.captureEvent({ type: 'tap', timestamp: Date.now(), data: {} });
      await r.stop();
      expect(onError).toHaveBeenCalled();
      r.destroy();
    });
  });

  describe('exportRecording', () => {
    it('stopped 状态应返回 SigillumRecording 信封', async () => {
      recorder.start('wechat');
      recorder.captureEvent({ type: 'tap', timestamp: Date.now(), data: {} });
      await recorder.stop();

      const exported = recorder.exportRecording();
      expect(exported).not.toBeNull();
      expect(exported!.sigillum).toBe(true);
      expect(exported!.schemaVersion).toBe(1);
      expect(exported!.source).toBe('miniapp');
      expect(exported!.sdkVersion).toBeTruthy();
      expect(exported!.exportedAt).toBeGreaterThan(0);
      expect(exported!.recording.sessionId).toBeTruthy();
      expect(exported!.recording.events.length).toBeGreaterThan(0);
    });

    it('非 stopped 状态应返回 null', () => {
      recorder.start('wechat');
      expect(recorder.exportRecording()).toBeNull();
    });

    it('无事件时应返回 null', async () => {
      const emptyRecorder = new EventRecorder(options);
      emptyRecorder.start('wechat');
      emptyRecorder.destroy();
      expect(emptyRecorder.exportRecording()).toBeNull();
    });
  });

  describe('getCurrentPage / setCurrentPage', () => {
    it('应正确设置和获取当前页面', () => {
      recorder.start('wechat');
      recorder.setCurrentPage('pages/detail/detail');
      expect(recorder.getCurrentPage()).toBe('pages/detail/detail');
    });

    it('初始状态应返回空字符串', () => {
      expect(recorder.getCurrentPage()).toBe('');
    });
  });

  describe('分段上传', () => {
    it('应按间隔触发分段上传', () => {
      const onChunkUpload = vi.fn().mockResolvedValue({ success: true });
      const r = new EventRecorder({
        ...options,
        chunkedUpload: { enabled: true, interval: 5000 },
        onChunkUpload,
      });
      r.start('wechat');
      r.captureEvent({ type: 'tap', timestamp: Date.now(), data: {} });

      vi.advanceTimersByTime(5000);
      expect(onChunkUpload).toHaveBeenCalledTimes(1);
      r.destroy();
    });
  });
});
