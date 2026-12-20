import type { CameraMode } from '../engine/DemoEngine';

export interface InputGuardOptions {
  canvas: HTMLCanvasElement;
  getMode: () => CameraMode;
  onWindowedCtrlTip?: () => void;
}

export interface InputGuardState {
  fullscreen: boolean;
  keyboardLocked: boolean;
}

export interface InputGuardHandle {
  isFullscreen(): boolean;
  isKeyboardLocked(): boolean;
  enterFullscreen(): Promise<void>;
  exitFullscreen(): Promise<void>;
  toggleFullscreen(): Promise<void>;
  onStateChange(cb: (state: InputGuardState) => void): () => void;
}

const ALWAYS_PREVENT_CODES = new Set([
  'Space', 'Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'PageUp', 'PageDown', 'Home', 'End', 'Slash', 'Quote',
  'F9',
  'AltLeft', 'AltRight',
]);

const MODIFIER_BLOCKED_CODES = new Set([
  'KeyA', 'KeyB', 'KeyC', 'KeyD', 'KeyE', 'KeyF', 'KeyG', 'KeyH', 'KeyI', 'KeyJ',
  'KeyK', 'KeyL', 'KeyM', 'KeyN', 'KeyO', 'KeyP', 'KeyQ', 'KeyR', 'KeyS', 'KeyT',
  'KeyU', 'KeyV', 'KeyW', 'KeyX', 'KeyY', 'KeyZ',
  'Digit0', 'Digit1', 'Digit2', 'Digit3', 'Digit4',
  'Digit5', 'Digit6', 'Digit7', 'Digit8', 'Digit9',
  'Minus', 'Equal', 'BracketLeft', 'BracketRight', 'Backspace', 'Space', 'Tab',
]);

// Omit 'Escape' so single-press Escape exits fullscreen intuitively without requiring press-and-hold.
const FULLSCREEN_LOCK_CODES = [
  'KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyQ', 'KeyE', 'KeyC', 'KeyF', 'KeyR', 'KeyT',
  'KeyP', 'KeyZ', 'KeyX', 'KeyV', 'KeyB', 'KeyH', 'KeyM', 'KeyN',
  'ControlLeft', 'ControlRight', 'ShiftLeft', 'ShiftRight', 'AltLeft', 'AltRight',
  'Space', 'Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'Digit1', 'Digit2', 'Digit3', 'Digit4',
  'F9',
];

function isTextInput(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el) return false;
  if (el.isContentEditable) return true;
  if (el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') return true;
  if (el.tagName === 'INPUT') {
    return (el as HTMLInputElement).type !== 'range';
  }
  return false;
}

/**
 * Prevents browser hotkeys (Ctrl+S/D/A/F/R/W/Shift+*, Shift+Space/Arrows/Tab, Ctrl+Wheel zoom,
 * middle/back/forward mouse buttons) from hijacking gameplay while keyboard or pointer is captured,
 * and manages JS-initiated Fullscreen + Chrome Keyboard Lock (which captures Ctrl+W / Ctrl+Shift+W).
 */
export function installInputGuard(opts: InputGuardOptions): InputGuardHandle {
  const { canvas, getMode, onWindowedCtrlTip } = opts;
  const isLocked = () => document.pointerLockElement === canvas;
  const isGameActive = () => {
    const mode = getMode();
    return mode === 'fps' || mode === 'fly';
  };

  let ctrlHeld = false;
  let lastCtrlTs = 0;
  let lastLockedTs = 0;
  let keyboardLocked = false;
  let shownWindowedCtrlTip = false;
  const listeners = new Set<(state: InputGuardState) => void>();

  const emitState = () => {
    const st: InputGuardState = {
      fullscreen: Boolean(document.fullscreenElement),
      keyboardLocked,
    };
    for (const fn of listeners) fn(st);
  };

  const navKeyboard = (navigator as unknown as {
    keyboard?: { lock?: (codes?: string[]) => Promise<void>; unlock?: () => void };
  }).keyboard;

  const lockKeyboard = async (): Promise<void> => {
    if (!document.fullscreenElement || !navKeyboard?.lock) {
      if (keyboardLocked) {
        keyboardLocked = false;
        emitState();
      }
      return;
    }
    try {
      await navKeyboard.lock(FULLSCREEN_LOCK_CODES);
      keyboardLocked = Boolean(document.fullscreenElement);
    } catch {
      keyboardLocked = false;
    }
    emitState();
  };

  const unlockKeyboard = (): void => {
    try {
      navKeyboard?.unlock?.();
    } catch {
      // Ignore unlock failures.
    }
    if (keyboardLocked) {
      keyboardLocked = false;
      emitState();
    }
  };

  const enterFullscreen = async (): Promise<void> => {
    const root = document.documentElement as HTMLElement & {
      requestFullscreen?: (options?: { navigationUI?: 'auto' | 'hide' | 'show' }) => Promise<void>;
    };
    if (!document.fullscreenElement && root.requestFullscreen) {
      try {
        await root.requestFullscreen({ navigationUI: 'hide' });
      } catch {
        try {
          await root.requestFullscreen();
        } catch {
          // Fullscreen request was denied or blocked.
        }
      }
    }
    await lockKeyboard();
  };

  const exitFullscreen = async (): Promise<void> => {
    unlockKeyboard();
    if (document.fullscreenElement && document.exitFullscreen) {
      try {
        await document.exitFullscreen();
      } catch {
        // Ignore exit failures.
      }
    }
  };

  const toggleFullscreen = async (): Promise<void> => {
    if (document.fullscreenElement) await exitFullscreen();
    else await enterFullscreen();
  };

  const handleKey = (e: KeyboardEvent, isDown: boolean): void => {
    const now = performance.now();

    if (e.code === 'ControlLeft' || e.code === 'ControlRight' || (isDown && e.ctrlKey)) {
      ctrlHeld = isDown || e.ctrlKey;
      lastCtrlTs = now;
    }

    if (isDown && e.altKey && e.code === 'Enter' && !e.repeat && !isTextInput(e.target)) {
      e.preventDefault();
      void toggleFullscreen();
      return;
    }

    if (isLocked()) {
      lastLockedTs = now;
      if (
        isDown &&
        e.isTrusted &&
        (e.code === 'ControlLeft' || e.code === 'ControlRight') &&
        !document.fullscreenElement &&
        !shownWindowedCtrlTip
      ) {
        shownWindowedCtrlTip = true;
        onWindowedCtrlTip?.();
      }

      const active = document.activeElement as HTMLElement | null;
      if (active && active !== document.body && typeof active.blur === 'function') {
        active.blur();
      }
      if (e.code !== 'Escape' && e.code !== 'F11') {
        e.preventDefault();
      }
      return;
    }

    if (!isGameActive() || isTextInput(e.target)) return;

    const hasMod = e.ctrlKey || e.metaKey || e.altKey;
    if (
      ALWAYS_PREVENT_CODES.has(e.code) ||
      (hasMod && MODIFIER_BLOCKED_CODES.has(e.code)) ||
      (e.shiftKey && (ALWAYS_PREVENT_CODES.has(e.code) || e.code === 'Backspace' || hasMod))
    ) {
      e.preventDefault();
    }
  };

  window.addEventListener('keydown', (e) => handleKey(e, true), { capture: true });
  window.addEventListener('keyup', (e) => handleKey(e, false), { capture: true });

  window.addEventListener('blur', () => {
    if (ctrlHeld) lastCtrlTs = performance.now();
    ctrlHeld = false;
  });

  document.addEventListener('pointerlockchange', () => {
    lastLockedTs = performance.now();
    if (isLocked() && document.fullscreenElement && !keyboardLocked) {
      void lockKeyboard();
    }
  });

  window.addEventListener(
    'wheel',
    (e) => {
      if ((e.ctrlKey || e.shiftKey) && (isLocked() || isGameActive())) {
        e.preventDefault();
      }
    },
    { passive: false, capture: true },
  );

  const blockExtraMouseButtons = (e: MouseEvent): void => {
    if ((e.button === 1 || e.button === 3 || e.button === 4) && (isLocked() || e.target === canvas)) {
      e.preventDefault();
    }
  };
  window.addEventListener('mousedown', blockExtraMouseButtons, { capture: true });
  window.addEventListener('auxclick', blockExtraMouseButtons, { capture: true });

  // Chromium reserves Ctrl+W / Ctrl+Shift+W at the browser-chrome level outside JS fullscreen;
  // track recent lock/Ctrl timestamps to survive pointerlock-unlock + blur before beforeunload fires.
  window.addEventListener('beforeunload', (e) => {
    const now = performance.now();
    if (
      isGameActive() &&
      (isLocked() || ctrlHeld || now - lastCtrlTs < 2500 || now - lastLockedTs < 1500)
    ) {
      e.preventDefault();
      e.returnValue = '';
    }
  });

  document.addEventListener('fullscreenchange', () => {
    if (document.fullscreenElement) {
      void lockKeyboard();
    } else {
      unlockKeyboard();
      emitState();
    }
  });

  return {
    isFullscreen: () => Boolean(document.fullscreenElement),
    isKeyboardLocked: () => keyboardLocked,
    enterFullscreen,
    exitFullscreen,
    toggleFullscreen,
    onStateChange(cb) {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
  };
}
