type Observer = () => void;
type Method = History['pushState'];
const hooks = new WeakMap<Method, { listeners: Set<Observer>; restore: Observer }>();

// A later wrapper may retain ours after the last recorder leaves. Forwarding
// must never depend on a live recorder or change the receiver of the host call.
export function observeHistory(key: 'pushState' | 'replaceState', observer: Observer): Observer {
  try {
    const host = window.history;
    const original = host[key];
    let hook = hooks.get(original);
    if (!hook) {
      const own = Object.prototype.hasOwnProperty.call(host, key);
      const listeners = new Set<Observer>();
      const installed: Method = function (this: unknown, ...args: Parameters<Method>) {
        const result = Reflect.apply(original, this, args);
        for (const notify of Array.from(listeners)) {
          if (listeners.has(notify)) notify();
        }
        return result;
      };
      if (!Reflect.set(host, key, installed) || host[key] !== installed) return () => {};
      hook = {
        listeners,
        restore() {
          if (host[key] !== installed) return;
          if (own) Reflect.set(host, key, original);
          else Reflect.deleteProperty(host, key);
        },
      };
      hooks.set(installed, hook);
    }
    const { listeners, restore } = hook;
    listeners.add(observer);
    return () => {
      if (!listeners.delete(observer) || listeners.size) return;
      try { restore(); } catch { /* host locked after installation */ }
    };
  } catch { return () => {}; }
}
