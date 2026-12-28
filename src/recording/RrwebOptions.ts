import { record } from 'rrweb';
import type { EventWithTime, RrwebConfig } from '../types';
import { INCREMENTAL_SOURCE, RRWEB_EVENT_TYPE } from './Activity';

// rrweb can serialize a default value instead of the empty live value.
// Redact that fallback on serialized nodes before user processors and packFn.
// Leave the host controls and nonempty values from maskInputFn untouched.
function guardFormDefaults(
  all: boolean,
  masks: Record<string, boolean | undefined>,
  passwords: WeakSet<object>,
) {
  // rrweb's built-in "all" list omits these input types. In particular
  // the checkbox/radio observer copies values even when only checked changes.
  const extraTypes = new Set(['hidden', 'checkbox', 'radio', 'file', 'button', 'submit', 'reset', 'image']);

  function lookup(id: number): HTMLInputElement | null {
    try { return record.mirror?.getNode(id) as HTMLInputElement | null; }
    catch { return null; }
  }

  function needsFallback(field: HTMLInputElement | null, type: string): boolean {
    if (all && extraTypes.has(type)) return true;
    if (!field || !masks.password || !passwords.has(field)) return false;
    // A synchronous change event can beat rrweb's MutationObserver when a
    // password is revealed. Keep the original protection across that gap.
    return type !== 'password' && !field.hasAttribute('data-rr-is-password') &&
      (!all && !masks[type]);
  }

  function redact(recorded: Record<string, unknown>, key: string): void {
    const value = recorded[key];
    if (typeof value === 'string') recorded[key] = '*'.repeat(value.length);
  }

  function protectChange(id: number, data: Record<string, any>, key: string): void {
    if (typeof data[key] !== 'string') return;
    try {
      const field = lookup(id);
      if (!field) {
        if (all || masks.password) redact(data, key);
        return;
      }
      const type = field.type;
      if (type === 'password') passwords.add(field);
      if (needsFallback(field, type)) redact(data, key);
    } catch { redact(data, key); }
  }

  function process(root: any): void {
    const pending = [root];
    while (pending.length) {
      const node = pending.pop();
      if (!node) continue;
      const attrs = node.attributes;
      const tag = node.tagName;
      if (attrs && (tag === 'input' || tag === 'textarea')) {
        const type = 'data-rr-is-password' in attrs ? 'password' : String(attrs.type || 'text').toLowerCase();
        const field = lookup(node.id);
        if (field && type === 'password') passwords.add(field);
        try {
          if (tag === 'input' && needsFallback(field, type)) redact(attrs, 'value');
        } catch { redact(attrs, 'value'); }
        if (all || masks[tag] || (tag === 'input' && masks[type])) {
          if (attrs.value) {
            try { if (!field?.value) attrs.value = ''; }
            catch { attrs.value = ''; }
          }
          if (tag === 'textarea') {
            for (const child of node.childNodes ?? []) {
              if (typeof child.textContent === 'string') child.textContent = '';
            }
          }
        }
      }
      for (const child of node.childNodes ?? []) pending.push(child);
    }
  }

  return {
    name: 'sigillum/form-defaults',
    options: {},
    eventProcessor(event: EventWithTime) {
      if (event.type === RRWEB_EVENT_TYPE.FullSnapshot) process(event.data?.node);
      if (event.type !== RRWEB_EVENT_TYPE.IncrementalSnapshot) return event;
      if (event.data?.source === INCREMENTAL_SOURCE.Input) {
        protectChange(event.data.id, event.data, 'text');
      } else if (event.data?.source === INCREMENTAL_SOURCE.Mutation) {
        for (const addition of event.data.adds ?? []) process(addition.node);
        for (const change of event.data.attributes ?? []) {
          if (change.attributes) protectChange(change.id, change.attributes, 'value');
        }
      }
      return event;
    },
  };
}

export function buildRrwebOptions(
  rrwebConfig: RrwebConfig = {},
  passwords: WeakSet<object>,
  emit: (event: EventWithTime) => void,
  report: (error: unknown) => void,
): Record<string, any> {
  const privacy = rrwebConfig.privacy || {};
  const maskInputOptions = { ...privacy.maskInputOptions };
  maskInputOptions.password ??= true;

  const options: Record<string, any> = {
    emit,

    // 快照配置
    checkoutEveryNms: rrwebConfig.checkoutEveryNms ?? 5 * 60 * 1000,
    checkoutEveryNth: rrwebConfig.checkoutEveryNth,

    // Canvas
    recordCanvas: rrwebConfig.recordCanvas || false,

    // 采样策略
    sampling: {
      mousemove: rrwebConfig.recordMouseMove !== false
        ? rrwebConfig.mouseMoveInterval ?? 50
        : false,
      scroll: rrwebConfig.recordScroll !== false
        ? rrwebConfig.scrollInterval ?? 150
        : 150,
      input: rrwebConfig.recordInput !== false ? 'last' : undefined,
      media: rrwebConfig.recordMedia !== false ? 800 : undefined,
      canvas: rrwebConfig.canvasFPS || 0,
    },

    // ========== 隐私保护（完整透传）==========
    blockClass: privacy.blockClass,
    blockSelector: privacy.blockSelector,
    maskTextClass: privacy.maskTextClass,
    maskTextSelector: privacy.maskTextSelector,
    maskTextFn: privacy.maskTextFn,
    maskAllInputs: privacy.maskAllInputs,
    maskInputOptions,
    maskInputFn: privacy.maskInputFn,
    ignoreClass: privacy.ignoreClass || 'rr-ignore',
    ignoreSelector: privacy.ignoreSelector,

    // ========== DOM 精简 ==========
    slimDOMOptions: rrwebConfig.slimDOMOptions,

    // ========== 资源内联 ==========
    inlineStylesheet: rrwebConfig.inlineStylesheet !== false,
    inlineImages: rrwebConfig.inlineImages || false,
    collectFonts: rrwebConfig.collectFonts || false,

    // ========== iframe ==========
    recordCrossOriginIframes: rrwebConfig.recordCrossOriginIframes || false,
    keepIframeSrcFn: rrwebConfig.keepIframeSrcFn,

    // ========== 数据压缩 ==========
    packFn: rrwebConfig.packFn,

    // ========== 插件 ==========
    plugins: [
      guardFormDefaults(privacy.maskAllInputs === true, maskInputOptions, passwords),
      ...(rrwebConfig.plugins ?? []),
    ],

    // ========== canvas 快照导出 ==========
    dataURLOptions: rrwebConfig.dataURLOptions,

    // ========== 录制时机 ==========
    recordAfter: rrwebConfig.recordAfter,

    // ========== 错误处理（默认转发到 onError，避免静默崩溃）==========
    errorHandler: rrwebConfig.errorHandler ?? ((error: unknown) => {
      report(error);
      return true;
    }),

    // ========== 其他 ==========
    userTriggeredOnInput: rrwebConfig.userTriggeredOnInput || false,
    ignoreCSSAttributes: rrwebConfig.ignoreCSSAttributes,
  };

  // 清理 undefined 值，避免覆盖 rrweb 的默认值
  Object.keys(options).forEach(key => {
    if (options[key] === undefined) {
      delete options[key];
    }
  });

  return options;
}
