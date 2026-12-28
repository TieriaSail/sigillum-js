import type { EventWithTime, RecordingSummary, RouteChange } from '../types';

// ==================== rrweb 事件类型常量 ====================
// https://github.com/rrweb-io/rrweb/blob/master/packages/types/src/index.ts
export const RRWEB_EVENT_TYPE = {
  DomContentLoaded: 0,
  Load: 1,
  FullSnapshot: 2,
  IncrementalSnapshot: 3,
  Meta: 4,
  Custom: 5,
  Plugin: 6,
} as const;

// IncrementalSource 子类型
export const INCREMENTAL_SOURCE = {
  Mutation: 0,
  MouseMove: 1,
  MouseInteraction: 2,
  Scroll: 3,
  ViewportResize: 4,
  Input: 5,
  TouchMove: 6,
  MediaInteraction: 7,
  StyleSheetRule: 8,
  CanvasMutation: 9,
  Font: 10,
  Log: 11,
  Drag: 12,
  StyleDeclaration: 13,
  Selection: 14,
  AdoptedStyleSheet: 15,
} as const;

// MouseInteraction 子类型
const MOUSE_INTERACTION = {
  MouseUp: 0,
  MouseDown: 1,
  Click: 2,
  ContextMenu: 3,
  DblClick: 4,
  Focus: 5,
  Blur: 6,
  TouchStart: 7,
  TouchMove_Departed: 8,
  TouchEnd: 9,
  TouchCancel: 10,
} as const;

// PointerType（rrweb 以数字枚举发出，非字符串）
const POINTER_TYPE = {
  Mouse: 0,
  Pen: 1,
  Touch: 2,
} as const;

// Per-session counters outlive event trimming. A resumed page is a new
// baseline, never a fabricated navigation across the paused interval.
export class RecordingActivity {
  private readonly visits = new Set<string>();
  // ========== 路由追踪 ==========
  private readonly routeChanges: RouteChange[] = [];
  private currentUrl: string = '';

  // ========== 行为统计 ==========
  private clickCount: number = 0;
  private touchClickCount: number = 0;
  private inputCount: number = 0;
  private scrollCount: number = 0;
  private selectionCount: number = 0;

  enter(url: string): void {
    this.currentUrl = url;
    if (url) this.visits.add(url);
  }

  change(url: string): RouteChange | undefined {
    if (url === this.currentUrl) return;
    const change = { from: this.currentUrl, to: url, timestamp: Date.now() };
    this.routeChanges.push(change);
    this.enter(url);
    return change;
  }

  routes(): RouteChange[] {
    return this.routeChanges.map(change => ({ ...change }));
  }

  observe(event: EventWithTime): void {
    if (event.type !== RRWEB_EVENT_TYPE.IncrementalSnapshot) return;

    const source = event.data?.source;

    switch (source) {
      case INCREMENTAL_SOURCE.MouseInteraction:
        if (
          event.data?.type === MOUSE_INTERACTION.Click ||
          event.data?.type === MOUSE_INTERACTION.DblClick
        ) {
          this.clickCount++;
          // rrweb 2.0+ 在交互事件上附带 pointerType（数字枚举：Mouse=0/Pen=1/Touch=2）
          if (event.data?.pointerType === POINTER_TYPE.Touch) {
            this.touchClickCount++;
          }
        }
        break;
      case INCREMENTAL_SOURCE.Input:
        this.inputCount++;
        break;
      case INCREMENTAL_SOURCE.Scroll:
        this.scrollCount++;
        break;
      case INCREMENTAL_SOURCE.Selection:
        this.selectionCount++;
        break;
    }
  }

  summary(totalEvents: number, tagCount: number, duration: number): RecordingSummary {
    const visitedUrls = new Set<string>();
    if (this.currentUrl) visitedUrls.add(this.currentUrl);
    for (const url of this.visits) visitedUrls.add(url);
    return {
      // 累积总数（含已裁剪出内存的已上传事件），与 clickCount 等累积计数语义一致
      totalEvents,
      clickCount: this.clickCount,
      touchClickCount: this.touchClickCount,
      selectionCount: this.selectionCount,
      inputCount: this.inputCount,
      scrollCount: this.scrollCount,
      routeChangeCount: this.routeChanges.length,
      routeChanges: this.routes(),
      tagCount,
      duration,
      visitedUrls: Array.from(visitedUrls),
    };
  }
}
