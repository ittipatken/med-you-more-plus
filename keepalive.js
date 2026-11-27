(() => {
  const def = (obj, prop, get) => {
    try {
      Object.defineProperty(obj, prop, { get, configurable: true });
    } catch {}
  };

  def(Document.prototype, 'hidden', () => false);
  def(Document.prototype, 'webkitHidden', () => false);
  def(Document.prototype, 'visibilityState', () => 'visible');
  def(Document.prototype, 'webkitVisibilityState', () => 'visible');
  Document.prototype.hasFocus = () => true;

  try {
    Object.defineProperty(Document.prototype, 'onvisibilitychange', { get: () => null, set: () => {}, configurable: true });
    Object.defineProperty(window, 'onblur', { get: () => null, set: () => {}, configurable: true });
  } catch {}

  const stop = (e) => e.stopImmediatePropagation();
  const stopWinBlur = (e) => {
    if (e.target === window || e.target === document) e.stopImmediatePropagation();
  };

  for (const ev of ['visibilitychange', 'webkitvisibilitychange']) {
    window.addEventListener(ev, stop, true);
    document.addEventListener(ev, stop, true);
  }
  for (const ev of ['blur', 'focusout']) {
    window.addEventListener(ev, stopWinBlur, true);
    document.addEventListener(ev, stopWinBlur, true);
  }
})();
