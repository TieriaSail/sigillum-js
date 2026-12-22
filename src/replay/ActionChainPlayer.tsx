/**
 * 语义化行为链回放组件
 *
 * 以时间轴形式展示用户的完整操作链，按页面分组。
 * 支持自动播放（逐条高亮）和手动浏览。
 */

import React, { useEffect, useRef, useState, useMemo, useCallback } from 'react';
import type { MiniAppRawRecordingData, SigillumRecording } from '../core/types';
import { unwrapRecording } from '../core/types';
import {
  buildActionChain,
  getActionChainCSS,
} from './ActionChain';
import type { ActionNode } from './ActionChain';

export interface ActionChainPlayerProps {
  /** 接受统一信封格式或裸 MiniAppRawRecordingData（向后兼容） */
  data: SigillumRecording<MiniAppRawRecordingData> | MiniAppRawRecordingData;
  style?: React.CSSProperties;
  speed?: number;
  autoPlay?: boolean;
  onActionHighlight?: (action: ActionNode, index: number) => void;
}

function formatTime(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${minutes}:${secs.toString().padStart(2, '0')}`;
}

const INTERACTION_TYPES = new Set([
  'tap', 'longpress', 'input_focus', 'input_change', 'input_blur', 'swipe',
]);
const NAV_TYPES = new Set(['page_enter', 'page_redirect', 'page_leave']);

function getRowBackground(type: string, isActive: boolean): string {
  if (isActive) return '#e6f7ff';
  if (type === 'error') return '#fff5f5';
  if (INTERACTION_TYPES.has(type)) return '#fffbe6';
  if (NAV_TYPES.has(type)) return '#f0f5ff';
  if (type.startsWith('touch_') || type.startsWith('drag_')) return '#f3e5f5';
  return 'transparent';
}

export const ActionChainPlayer: React.FC<ActionChainPlayerProps> = ({ data, ...controls }) => {
  const raw = useMemo(() => {
    try { return unwrapRecording(data).recording as MiniAppRawRecordingData; }
    catch { return null; }
  }, [data]);
  const chain = useMemo(() => {
    try {
      if (!Array.isArray(raw?.events) || raw.events.some(event => !event || typeof event.type !== 'string')) return null;
      const result = buildActionChain(raw);
      if (result.pageGroups.some(group => typeof group.page !== 'string')) return null;
      return result;
    } catch {
      // Only decode stored data here. Host callbacks run outside this boundary.
      return null;
    }
  }, [raw]);
  if (!chain) return <div style={controls.style}>Unable to read action recording</div>;
  return <ActionChainView {...controls} chain={chain} />;
};

const ActionChainView: React.FC<Omit<ActionChainPlayerProps, 'data'> & {
  chain: ReturnType<typeof buildActionChain>;
}> = ({
  chain, style, speed: initialSpeed = 1, autoPlay = false, onActionHighlight,
}) => {
  const [activeIndex, setActiveIndex] = useState(-1);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(initialSpeed);
  const [currentTime, setCurrentTime] = useState(0);
  const scrollRef = useRef<HTMLDivElement>(null);
  const flatActions = chain.actions;
  const pending = useRef<{ actions: ActionNode[]; index: number; remaining: number } | null>(null);

  const flatIndexMap = useMemo(() => {
    const map = new Map<ActionNode, number>();
    flatActions.forEach((action, i) => map.set(action, i));
    return map;
  }, [flatActions]);

  const onActionHighlightRef = useRef(onActionHighlight);
  useEffect(() => {
    onActionHighlightRef.current = onActionHighlight;
  });

  // 同步外部 speed prop 到内部 state
  useEffect(() => {
    setSpeed(initialSpeed);
  }, [initialSpeed]);

  const highlight = useCallback((index: number) => {
    const action = flatActions[index];
    if (!action) return;
    pending.current = null;
    setActiveIndex(index);
    setCurrentTime(action.relativeTime);
    if (index === flatActions.length - 1) setPlaying(false);
    onActionHighlightRef.current?.(action, index);
    const el = scrollRef.current?.querySelector(`[data-action-idx="${index}"]`);
    el?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
  }, [flatActions]);

  // Data changes cancel the old schedule. Do not highlight twice on an effect replay.
  const previous = useRef<{ actions: ActionNode[]; autoPlay: boolean } | null>(null);
  useEffect(() => {
    const prior = previous.current;
    if (prior?.actions === flatActions && prior.autoPlay === autoPlay) return;
    previous.current = { actions: flatActions, autoPlay };
    if (prior?.actions !== flatActions) {
      pending.current = null;
      setActiveIndex(-1);
      setCurrentTime(0);
    }
    setPlaying(autoPlay && flatActions.length > 1);
    if (autoPlay && flatActions.length) highlight(0);
  }, [autoPlay, flatActions, highlight]);

  // Keep the remaining gap in recording milliseconds across pause and rate changes.
  useEffect(() => {
    const current = flatActions[activeIndex];
    const next = flatActions[activeIndex + 1];
    if (!playing || !current || !next) return;
    const rate = Number.isFinite(speed) ? Math.max(0.1, speed) : 1;
    const saved = pending.current;
    const wait = saved?.actions === flatActions && saved.index === activeIndex
      ? saved
      : { actions: flatActions, index: activeIndex, remaining: Math.max(next.relativeTime - current.relativeTime, 80 * rate) };
    pending.current = wait;
    const started = Date.now();
    const timer = setTimeout(() => {
      if (pending.current === wait) highlight(activeIndex + 1);
    }, wait.remaining / rate);
    return () => {
      clearTimeout(timer);
      wait.remaining = Math.max(0, wait.remaining - Math.max(0, Date.now() - started) * rate);
    };
  }, [playing, activeIndex, flatActions, speed, highlight]);

  const handlePlayPause = useCallback(() => {
    if (!flatActions.length) return;
    setPlaying(!playing);
    if (!playing && !pending.current) {
      highlight(activeIndex >= flatActions.length - 1 ? 0 : activeIndex + 1);
    }
  }, [playing, activeIndex, flatActions.length, highlight]);

  const handleActionClick = useCallback((idx: number) => {
    setPlaying(false);
    highlight(idx);
  }, [highlight]);

  const rangeMax = flatActions.length > 0 ? flatActions.length - 1 : 0;

  return (
    <div style={{ fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif', fontSize: 13, ...style }}>
      <style>{getActionChainCSS()}</style>

      {/* Header */}
      <div style={{
        padding: '12px 16px',
        background: 'linear-gradient(135deg, #667eea 0%, #764ba2 100%)',
        color: '#fff',
        borderRadius: '8px 8px 0 0',
      }}>
        <div style={{ fontSize: 15, fontWeight: 600 }}>用户行为链</div>
        <div style={{ fontSize: 11, opacity: 0.85, marginTop: 2 }}>
          {chain.platform} · {chain.sessionId.slice(0, 16)}… · {formatTime(chain.duration)}
        </div>
      </div>

      {/* Stats bar */}
      <div style={{
        display: 'flex', gap: 12, flexWrap: 'wrap',
        padding: '8px 16px', background: '#fafafa',
        borderBottom: '1px solid #e8e8e8', fontSize: 12, color: '#666',
      }}>
        <span>⏱ {formatTime(chain.duration)}</span>
        <span>👆 {chain.stats.tapCount} 点击</span>
        {chain.stats.inputCount > 0 && <span>⌨️ {chain.stats.inputCount} 输入</span>}
        {chain.stats.scrollCount > 0 && <span>📜 {chain.stats.scrollCount} 滚动</span>}
        {chain.stats.swipeCount > 0 && <span>👈 {chain.stats.swipeCount} 滑动</span>}
        {chain.stats.touchCount > 0 && <span>🔵 {chain.stats.touchCount} 触摸</span>}
        {chain.stats.dragCount > 0 && <span>✊ {chain.stats.dragCount} 拖拽</span>}
        <span>📄 {chain.stats.pageCount} 页面</span>
        {chain.stats.networkCount > 0 && <span>📡 {chain.stats.networkCount} 请求</span>}
        {chain.stats.errorCount > 0 && <span style={{ color: '#d32f2f' }}>❌ {chain.stats.errorCount} 错误</span>}
        {chain.stats.maxScrollDepth > 0 && <span>📊 最深 {chain.stats.maxScrollDepth}%</span>}
      </div>

      {/* Controls */}
      <div style={{
        display: 'flex', alignItems: 'center', gap: 8,
        padding: '8px 16px', borderBottom: '1px solid #e8e8e8',
      }}>
        <button
          type="button"
          disabled={flatActions.length === 0}
          onClick={handlePlayPause}
          aria-label={playing ? '暂停' : '播放'}
          style={{
            width: 32, height: 32, border: '1px solid #ddd', borderRadius: 4,
            background: '#fff', cursor: 'pointer', display: 'flex',
            alignItems: 'center', justifyContent: 'center', fontSize: 14,
          }}
        >
          {playing ? '⏸' : '▶'}
        </button>
        <span style={{ minWidth: 45, textAlign: 'center', color: '#666', fontSize: 12 }}>
          {formatTime(currentTime)}
        </span>
        <input
          type="range"
          min={0}
          max={rangeMax}
          value={activeIndex >= 0 ? activeIndex : 0}
          onChange={(e) => handleActionClick(Number(e.target.value))}
          aria-label="行为链进度"
          style={{ flex: 1 }}
          disabled={flatActions.length === 0}
        />
        <span style={{ minWidth: 45, textAlign: 'center', color: '#666', fontSize: 12 }}>
          {formatTime(chain.duration)}
        </span>
        <select
          value={speed}
          onChange={(e) => setSpeed(Number(e.target.value))}
          aria-label="播放速度"
          style={{ border: '1px solid #ddd', borderRadius: 4, padding: '2px 4px', background: '#fff', fontSize: 12 }}
        >
          <option value={0.5}>0.5x</option>
          <option value={1}>1x</option>
          <option value={2}>2x</option>
          <option value={4}>4x</option>
          <option value={8}>8x</option>
        </select>
      </div>

      {/* Action list */}
      <div
        ref={scrollRef}
        className="sigillum-action-chain"
        style={{ maxHeight: 600, overflowY: 'auto', background: '#fff' }}
      >
        {chain.pageGroups.map((group, gi) => (
          <div key={gi} style={{ marginBottom: 2 }}>
            <div style={{
              padding: '8px 12px', background: '#f0f5ff',
              borderLeft: '3px solid #2196f3',
              fontSize: 12, fontWeight: 600, color: '#1565c0',
              position: 'sticky', top: 0, zIndex: 5,
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span>📄 {group.page}</span>
                <span style={{ fontWeight: 400, color: '#90a4ae' }}>
                  {group.leaveTime ? formatTime(group.leaveTime - group.enterTime) : '…'} · {group.actions.length} 操作
                  {group.scrollDepth != null ? ` · 深度 ${group.scrollDepth}%` : ''}
                </span>
              </div>
              {group.scrollDepth != null && (
                <div style={{ height: 3, background: '#e0e0e0', borderRadius: 2, marginTop: 4, overflow: 'hidden' }}>
                  <div style={{ height: '100%', width: `${group.scrollDepth}%`, background: '#00897b', borderRadius: 2 }} />
                </div>
              )}
            </div>
            {group.actions.map((action) => {
              const flatIdx = flatIndexMap.get(action) ?? -1;
              const isActive = flatIdx === activeIndex;

              return (
                <div
                  key={`${gi}-${flatIdx}`}
                  data-action-idx={flatIdx}
                  onClick={() => handleActionClick(flatIdx)}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') handleActionClick(flatIdx); }}
                  style={{
                    display: 'flex', alignItems: 'flex-start', gap: 8,
                    padding: '6px 12px',
                    borderLeft: `3px solid ${action.color}`,
                    background: getRowBackground(action.type, isActive),
                    fontSize: 13, lineHeight: 1.6, cursor: 'pointer',
                    borderBottom: '1px solid #f5f5f5',
                    outline: isActive ? '2px solid #1890ff' : 'none',
                    outlineOffset: -2,
                    transition: 'background 0.15s',
                  }}
                >
                  <span style={{
                    flexShrink: 0, minWidth: 36, color: '#999',
                    fontSize: 11, fontVariantNumeric: 'tabular-nums', paddingTop: 2,
                  }}>
                    {formatTime(action.relativeTime)}
                  </span>
                  <span style={{ flexShrink: 0, fontSize: 14 }}>{action.icon}</span>
                  <span style={{ color: '#333', wordBreak: 'break-all' }}>{action.description}</span>
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
};
