  /**
   * ==========================================================================
   * GAS App Framework — Client-Side UI & RPC Helpers (Alpine & Vanilla compatible)
   * Version: 2.0.1 (see framework/VERSION & framework/CHANGELOG.md)
   * ==========================================================================
   */

  const FW_VERSION = '2.0.1';
  if (typeof globalThis !== 'undefined') globalThis.FW_VERSION = FW_VERSION;
  if (typeof window !== 'undefined') window.FW_VERSION = FW_VERSION;

  /**
   * Parses JSON-string RPC payloads (L6 transport optimization) transparently.
   */
  function parseGasJsonPayload(res) {
    if (typeof res === 'string') {
      const t = res.trim();
      if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
        try { return JSON.parse(t); } catch (e) {}
      }
    }
    return res;
  }

  const _gasRpcMaxConcurrent = 3;
  let _gasRpcActiveCount = 0;
  const _gasRpcActiveByName = {};
  const _gasRpcWaitQueue = [];

  function _emitGasRpcActivity() {
    if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function' || typeof CustomEvent !== 'function') return;
    try {
      const names = Object.keys(_gasRpcActiveByName).filter(k => _gasRpcActiveByName[k] > 0);
      window.dispatchEvent(new CustomEvent('fw:rpc-activity', {
        detail: {
          activeCount: _gasRpcActiveCount,
          queuedCount: _gasRpcWaitQueue.length,
          activeByName: Object.assign({}, _gasRpcActiveByName),
          activeFns: names
        }
      }));
    } catch (e) {}
  }

  function _drainGasRpcQueue() {
    while (_gasRpcActiveCount < _gasRpcMaxConcurrent && _gasRpcWaitQueue.length > 0) {
      const next = _gasRpcWaitQueue.shift();
      next();
    }
  }

  function _isTransientGasConcurrencyError(err) {
    const msg = String((err && err.message) || err || '');
    return /too many|concurrent|maximum|server error occurred|busy|rate|timeout/i.test(msg);
  }

  /**
   * Promise wrapper around `google.script.run` with clean error normalization,
   * concurrency throttling (max 3 simultaneous executions), and automatic jittered
   * retry for transient Apps Script concurrency/quota spikes.
   *
   * Example:
   *   const data = await gasRpc('getPortalBootstrap', { partition: 'default' });
   */
  function gasRpc(fnName) {
    const args = Array.prototype.slice.call(arguments, 1);
    const maxRetries = 3;

    const invokeOnce = () => new Promise((resolve, reject) => {
      const runCall = () => {
        if (typeof google === 'undefined' || !google.script || !google.script.run) {
          reject(new Error(`google.script.run is unavailable (called ${fnName})`));
          return;
        }
        _gasRpcActiveCount++;
        _gasRpcActiveByName[fnName] = (_gasRpcActiveByName[fnName] || 0) + 1;
        _emitGasRpcActivity();
        const release = () => {
          _gasRpcActiveCount = Math.max(0, _gasRpcActiveCount - 1);
          if (_gasRpcActiveByName[fnName] > 1) _gasRpcActiveByName[fnName]--;
          else delete _gasRpcActiveByName[fnName];
          _emitGasRpcActivity();
          _drainGasRpcQueue();
        };
        const runner = google.script.run
          .withSuccessHandler(res => {
            release();
            resolve(parseGasJsonPayload(res));
          })
          .withFailureHandler(err => {
            release();
            const msg = (err && err.message) ? err.message : String(err || `RPC ${fnName} failed`);
            reject(new Error(msg));
          });
        if (typeof runner[fnName] !== 'function') {
          release();
          reject(new Error(`Server function "${fnName}" is not defined or not public.`));
          return;
        }
        try {
          runner[fnName].apply(runner, args);
        } catch (err) {
          release();
          reject(err);
        }
      };

      if (_gasRpcActiveCount < _gasRpcMaxConcurrent) {
        runCall();
      } else {
        _gasRpcWaitQueue.push(runCall);
      }
    });

    const runWithRetry = (attempt) => invokeOnce().catch((err) => {
      if (attempt < maxRetries && _isTransientGasConcurrencyError(err)) {
        const delayMs = 650 * Math.pow(1.6, attempt) + Math.floor(Math.random() * 850);
        return new Promise((res) => setTimeout(res, delayMs)).then(() => runWithRetry(attempt + 1));
      }
      throw err;
    });

    return runWithRetry(0);
  }

  /**
   * Executes a `gasRpc` call with configurable retry & backoff for transient GAS/network errors.
   *
   * @param {string} fnName Server function name.
   * @param {Array} [argsArray] Argument list passed to `fnName`.
   * @param {Object} [options] `{ maxAttempts = 3, baseDelayMs = 1000, shouldRetry }`
   */
  async function gasRpcWithRetry(fnName, argsArray, options) {
    const opts = options || {};
    const args = Array.isArray(argsArray) ? argsArray : (argsArray !== undefined ? [argsArray] : []);
    const maxAttempts = Math.max(Number(opts.maxAttempts) || 3, 1);
    const baseDelayMs = Math.max(Number(opts.baseDelayMs) || 1000, 0);
    const shouldRetry = typeof opts.shouldRetry === 'function' ? opts.shouldRetry : null;

    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return await gasRpc.apply(null, [fnName].concat(args));
      } catch (err) {
        lastErr = err;
        if (attempt >= maxAttempts || (shouldRetry && !shouldRetry(err, attempt))) {
          throw err;
        }
        if (baseDelayMs > 0) {
          await new Promise(resolve => setTimeout(resolve, baseDelayMs * attempt));
        }
      }
    }
    throw lastErr;
  }

  /**
   * Creates a reusable RPC client wrapper with default retry policy and optional auth token provider.
   */
  function createRpcClient(options) {
    const opts = options || {};
    const defaultRetries = Math.max(Number(opts.defaultRetries) || 1, 1);
    const baseDelayMs = Math.max(Number(opts.baseDelayMs) || 1000, 0);
    const shouldRetry = typeof opts.shouldRetry === 'function' ? opts.shouldRetry : null;

    function getAuthToken() {
      return typeof opts.getAuthToken === 'function' ? String(opts.getAuthToken() || '') : '';
    }

    function call(fnName) {
      const args = Array.prototype.slice.call(arguments, 1);
      if (defaultRetries > 1) {
        return gasRpcWithRetry(fnName, args, {
          maxAttempts: defaultRetries,
          baseDelayMs: baseDelayMs,
          shouldRetry: shouldRetry
        });
      }
      return gasRpc.apply(null, [fnName].concat(args));
    }

    function callWithRetry(fnName, argsArray, retryOpts) {
      const merged = Object.assign({
        maxAttempts: defaultRetries > 1 ? defaultRetries : 3,
        baseDelayMs: baseDelayMs,
        shouldRetry: shouldRetry
      }, retryOpts || {});
      return gasRpcWithRetry(fnName, argsArray, merged);
    }

    return { getAuthToken, call, callWithRetry };
  }

  /**
   * Auto-hide overlay scrollbar component for Alpine.js (`x-data="overlayScrollbar(8)"`).
   * Keeps table rows and sidebar items extending edge-to-edge while floating a
   * fade-in/fade-out pill thumb in the pane's reserved right-padding lane (no blank
   * native gutter strip). Automatically falls back to the native scrollbar if no
   * `.overlay-scroll-track` / `.overlay-scrollbar-track` element is present, and
   * clears hover/visibility cleanly on pointerleave, window blur, tab hide, or idle.
   */
  function overlayScrollbar(trackOffset) {
    const hasExplicitOffset = trackOffset !== undefined && trackOffset !== null;
    const explicitOffset = hasExplicitOffset ? Number(trackOffset) : null;
    return {
      visible: false,
      hovering: false,
      thumbTop: 0,
      thumbHeight: 0,
      dragging: false,
      _hideTimer: null,
      _ro: null,
      _rootEl: null,
      _scrollEl: null,
      _trackEl: null,
      _dragStartY: 0,
      _dragStartScrollTop: 0,
      _topInset: 4,
      _bottomInset: 4,
      _cleanups: null,
      _thumbRaf: null,
      init() {
        this._cleanups = [];
        this.$nextTick(() => {
          const rootEl = this.$el;
          const refEl = this.$refs && this.$refs.scroller;
          if (!rootEl || !refEl) return;
          this._rootEl = rootEl;

          const trackEl = rootEl.querySelector(':scope > .overlay-scroll-track, :scope > .overlay-scrollbar-track');
          this._trackEl = trackEl || null;

          // Support both .table-scroll-wrap > .table-scroll and scrolling .table-wrap wrappers
          const rootOv = typeof getComputedStyle === 'function' ? getComputedStyle(rootEl).overflowY : '';
          const refOv = typeof getComputedStyle === 'function' ? getComputedStyle(refEl).overflowY : '';
          const scrollEl = (rootEl !== refEl && (rootOv === 'auto' || rootOv === 'scroll') && refOv !== 'auto' && refOv !== 'scroll')
            ? rootEl
            : refEl;
          this._scrollEl = scrollEl;

          if (trackEl) {
            scrollEl.classList.add('auto-hide-scroll', 'has-overlay-scroll');
          } else {
            scrollEl.classList.remove('has-overlay-scroll');
          }

          if (scrollEl === rootEl) {
            const onRootScroll = () => this.onScroll();
            rootEl.addEventListener('scroll', onRootScroll, { passive: true });
            this._cleanups.push(() => rootEl.removeEventListener('scroll', onRootScroll));
          }

          const onEnter = () => this.onHover(true);
          const onLeave = () => this.onHover(false);
          rootEl.addEventListener('pointerenter', onEnter, { passive: true });
          rootEl.addEventListener('pointerleave', onLeave, { passive: true });
          this._cleanups.push(() => {
            rootEl.removeEventListener('pointerenter', onEnter);
            rootEl.removeEventListener('pointerleave', onLeave);
          });

          const forceHide = () => {
            this.hovering = false;
            if (!this.dragging) {
              clearTimeout(this._hideTimer);
              this.visible = false;
            }
          };
          const onVisChange = () => {
            if (typeof document !== 'undefined' && document.hidden) forceHide();
          };
          if (typeof document !== 'undefined' && document.documentElement) {
            document.documentElement.addEventListener('mouseleave', forceHide, { passive: true });
            document.addEventListener('visibilitychange', onVisChange);
            this._cleanups.push(() => {
              document.documentElement.removeEventListener('mouseleave', forceHide);
              document.removeEventListener('visibilitychange', onVisChange);
            });
          }
          if (typeof window !== 'undefined') {
            const onWinResize = () => this.scheduleThumbUpdate();
            window.addEventListener('blur', forceHide);
            window.addEventListener('resize', onWinResize, { passive: true });
            this._cleanups.push(() => {
              window.removeEventListener('blur', forceHide);
              window.removeEventListener('resize', onWinResize);
            });
          }

          this.updateThumb();

          if (typeof ResizeObserver !== 'undefined') {
            const ro = new ResizeObserver(() => this.scheduleThumbUpdate());
            ro.observe(scrollEl);
            if (scrollEl.firstElementChild) ro.observe(scrollEl.firstElementChild);
            if (refEl !== scrollEl) {
              ro.observe(refEl);
              if (refEl.firstElementChild) ro.observe(refEl.firstElementChild);
            }
            if (rootEl !== scrollEl) ro.observe(rootEl);
            this._ro = ro;
          }
          if (typeof MutationObserver !== 'undefined' && scrollEl.firstElementChild) {
            const mo = new MutationObserver(() => this.scheduleThumbUpdate());
            mo.observe(scrollEl.firstElementChild, { childList: true, subtree: true });
            this._cleanups.push(() => mo.disconnect());
          }
        });
      },
      destroy() {
        clearTimeout(this._hideTimer);
        if (this._thumbRaf !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(this._thumbRaf);
          this._thumbRaf = null;
        }
        if (this._ro) {
          this._ro.disconnect();
          this._ro = null;
        }
        if (Array.isArray(this._cleanups)) {
          this._cleanups.forEach((fn) => fn());
          this._cleanups = null;
        }
      },
      scheduleThumbUpdate() {
        if (this._thumbRaf !== null || typeof window === 'undefined') return;
        const run = () => {
          this._thumbRaf = null;
          this.updateThumb();
        };
        this._thumbRaf = (typeof window.requestAnimationFrame === 'function')
          ? window.requestAnimationFrame(run)
          : window.setTimeout(run, 16);
      },
      _getScrollEl() {
        return this._scrollEl || (this.$refs && this.$refs.scroller) || null;
      },
      _isPointerInside() {
        const rootEl = this._rootEl || this.$el;
        return Boolean(this.hovering && rootEl && rootEl.matches && rootEl.matches(':hover'));
      },
      _computeInsets(scrollEl) {
        if (hasExplicitOffset) {
          if (explicitOffset >= 16) {
            return { top: explicitOffset - 4, bottom: 4 };
          }
          const half = Math.max(2, Math.round(explicitOffset / 2));
          return { top: half, bottom: half };
        }
        const thead = scrollEl.querySelector('thead');
        const headH = thead ? thead.getBoundingClientRect().height : 0;
        if (headH > 0) {
          return { top: Math.round(headH) + 4, bottom: 4 };
        }
        return { top: 4, bottom: 4 };
      },
      _scheduleHide(delayMs) {
        clearTimeout(this._hideTimer);
        this._hideTimer = setTimeout(() => {
          if (this.dragging) return;
          if (!this._isPointerInside()) {
            this.hovering = false;
            this.visible = false;
          }
        }, delayMs);
      },
      updateThumb() {
        const scrollEl = this._getScrollEl();
        const refEl = this.$refs && this.$refs.scroller;
        const rootEl = this._rootEl || this.$el;
        if (!scrollEl) return;

        const isScrolled = scrollEl.scrollTop > 0 || (refEl && refEl.scrollTop > 0);
        scrollEl.classList.toggle('is-scrolled', isScrolled);
        if (refEl && refEl !== scrollEl) refEl.classList.toggle('is-scrolled', isScrolled);

        const clientH = scrollEl.clientHeight;
        const scrollH = scrollEl.scrollHeight;
        const hasYScroll = clientH > 0 && scrollH > clientH + 1;
        scrollEl.classList.toggle('has-y-scroll', hasYScroll);
        if (refEl && refEl !== scrollEl) refEl.classList.toggle('has-y-scroll', hasYScroll);
        if (rootEl && rootEl !== scrollEl) rootEl.classList.toggle('has-y-scroll', hasYScroll);

        const trackEl = this._trackEl || (rootEl && rootEl.querySelector(':scope > .overlay-scroll-track, :scope > .overlay-scrollbar-track'));
        if (!trackEl || !hasYScroll) {
          this.thumbHeight = 0;
          this.hovering = this._isPointerInside();
          if (!this.dragging) {
            clearTimeout(this._hideTimer);
            this.visible = false;
          }
          return;
        }

        const insets = this._computeInsets(scrollEl);
        const containerH = Math.floor(
          (scrollEl !== rootEl && rootEl.clientHeight > 0)
            ? rootEl.clientHeight
            : clientH
        );
        const hBarH = (scrollEl !== rootEl)
          ? Math.max(0, Math.ceil(scrollEl.offsetHeight - scrollEl.clientHeight))
          : 0;
        const bottomInset = Math.max(6, insets.bottom) + hBarH;
        const safeTop = Math.min(
          Math.max(4, Math.ceil(insets.top)),
          Math.max(4, containerH - bottomInset - 24)
        );
        const calcTrackH = Math.max(24, Math.floor(containerH - safeTop - bottomInset));
        const maxScroll = Math.max(1, scrollH - clientH);
        const clampedScrollTop = Math.min(maxScroll, Math.max(0, scrollEl.scrollTop));

        if (scrollEl === rootEl) {
          trackEl.style.top = (Math.floor(clampedScrollTop) + safeTop) + 'px';
          trackEl.style.bottom = 'auto';
          trackEl.style.height = calcTrackH + 'px';
          trackEl.style.right = (2 - scrollEl.scrollLeft) + 'px';
        } else {
          trackEl.style.top = safeTop + 'px';
          trackEl.style.bottom = bottomInset + 'px';
          trackEl.style.height = '';
          trackEl.style.right = '';
        }

        const liveTrackH = (scrollEl !== rootEl && trackEl.clientHeight > 0)
          ? Math.min(calcTrackH, Math.floor(trackEl.clientHeight))
          : calcTrackH;
        const trackH = Math.max(24, liveTrackH);

        this._topInset = safeTop;
        this._bottomInset = bottomInset;
        this._trackH = trackH;

        const minThumb = Math.min(24, trackH);
        const h = Math.max(minThumb, Math.min(trackH, Math.floor(trackH * (clientH / scrollH))));
        const maxTop = Math.max(0, trackH - h);
        const nextThumbH = Math.min(h, trackH);
        const nextThumbTop = Math.min(maxTop, Math.max(0, Math.floor((clampedScrollTop / maxScroll) * maxTop)));

        // Use percentage CSS vars inside the overflow-clipped track so Alpine :style re-renders
        // (e.g. hover/visibility class toggles) and subpixel/DPI zoom can never shift or clip the thumb.
        const hRatio = Math.min(1, Math.max(Math.min(1, minThumb / Math.max(24, trackH)), clientH / scrollH));
        const topRatio = Math.min(Math.max(0, 1 - hRatio), Math.max(0, (clampedScrollTop / maxScroll) * Math.max(0, 1 - hRatio)));
        trackEl.classList.add('is-pct-positioned');
        trackEl.style.setProperty('--fw-thumb-top', (topRatio * 100).toFixed(3) + '%');
        trackEl.style.setProperty('--fw-thumb-h', (hRatio * 100).toFixed(3) + '%');

        const wasHidden = this.thumbHeight === 0 || trackEl.clientHeight === 0;
        this.thumbHeight = nextThumbH;
        this.thumbTop = nextThumbTop;

        if (wasHidden && nextThumbH > 0) {
          this.scheduleThumbUpdate();
        }
      },
      onScroll() {
        this.updateThumb();
        if (this.thumbHeight > 0 && this._trackEl) {
          this.visible = true;
          this._scheduleHide(900);
        }
      },
      onHover(enter) {
        this.hovering = Boolean(enter);
        this.updateThumb();
        if (this.hovering) {
          if (this.thumbHeight > 0 && this._trackEl) {
            clearTimeout(this._hideTimer);
            this.visible = true;
          }
        } else if (!this.dragging) {
          this._scheduleHide(250);
        }
      },
      startDrag(e) {
        const scrollEl = this._getScrollEl();
        if (!scrollEl || this.thumbHeight <= 0) return;
        this.dragging = true;
        this.visible = true;
        clearTimeout(this._hideTimer);
        this._dragStartY = e.clientY;
        this._dragStartScrollTop = scrollEl.scrollTop;
        const onMove = (ev) => {
          const clientH = scrollEl.clientHeight;
          const scrollH = scrollEl.scrollHeight;
          const trackH = this._trackH || Math.max(24, clientH - this._topInset - this._bottomInset);
          const maxTop = Math.max(1, trackH - this.thumbHeight);
          const maxScroll = Math.max(1, scrollH - clientH);
          scrollEl.scrollTop = this._dragStartScrollTop + ((ev.clientY - this._dragStartY) / maxTop) * maxScroll;
        };
        const onUp = () => {
          this.dragging = false;
          window.removeEventListener('mousemove', onMove);
          window.removeEventListener('mouseup', onUp);
          this.updateThumb();
          this._scheduleHide(this._isPointerInside() ? 900 : 250);
        };
        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
      }
    };
  }

  /**
   * Cross-session version poller for `DriveJsonEngine.getVersions()`.
   * Pauses when `document.hidden` is true, optionally pauses after `idleTimeoutMs`
   * of no user interaction, and can check immediately when tab becomes visible.
   */
  function createVersionPoller(options) {
    const opts = options || {};
    const intervalMs = Math.max(Number(opts.intervalMs) || 30000, 5000);
    const idleTimeoutMs = Number(opts.idleTimeoutMs) > 0 ? Number(opts.idleTimeoutMs) : 0;
    const checkOnVisible = opts.checkOnVisible !== false;
    const fetchVersions = opts.fetchVersions;
    const onStale = opts.onStale || function () {};
    const shouldPoll = typeof opts.shouldPoll === 'function' ? opts.shouldPoll : null;
    const isStaleFn = typeof opts.isStale === 'function' ? opts.isStale : null;

    let timer = null;
    let known = null;
    let inFlight = false;
    let lastCheckedAt = 0;
    let lastActivityAt = Date.now();
    let listenersBound = false;

    const activityEvents = ['mousemove', 'keydown', 'scroll', 'click', 'touchstart'];
    function onActivity() {
      lastActivityAt = Date.now();
    }
    function onVisibilityChange() {
      if (!checkOnVisible || typeof document === 'undefined' || document.hidden) return;
      if (Date.now() - lastCheckedAt >= intervalMs) {
        checkNow();
      }
    }

    function bindListeners() {
      if (listenersBound) return;
      listenersBound = true;
      if (idleTimeoutMs > 0 && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        activityEvents.forEach(evt => window.addEventListener(evt, onActivity, { passive: true }));
      }
      if (checkOnVisible && typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', onVisibilityChange);
      }
    }

    function unbindListeners() {
      if (!listenersBound) return;
      listenersBound = false;
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        activityEvents.forEach(evt => window.removeEventListener(evt, onActivity));
      }
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    }

    function setKnown(v) {
      if (!v || typeof v !== 'object') return;
      known = Object.assign({}, v, {
        driveJsonSeq: Number(v.driveJsonSeq) || 0,
        customizationsSeq: Number(v.customizationsSeq) || 0
      });
    }

    async function checkNow(force) {
      if (!force) {
        if (typeof document !== 'undefined' && document.hidden) return null;
        if (idleTimeoutMs > 0 && (Date.now() - lastActivityAt) > idleTimeoutMs) return null;
        if (shouldPoll && !shouldPoll()) return null;
      }
      if (inFlight || typeof fetchVersions !== 'function') return null;

      inFlight = true;
      lastCheckedAt = Date.now();
      try {
        const latest = await fetchVersions();
        if (!latest || typeof latest !== 'object') return null;
        if (!known) {
          setKnown(latest);
          return latest;
        }
        const changed = isStaleFn
          ? Boolean(isStaleFn(latest, known))
          : ((Number(latest.driveJsonSeq) || 0) !== known.driveJsonSeq ||
             (Number(latest.customizationsSeq) || 0) !== known.customizationsSeq);
        if (changed) onStale(latest, known);
        return latest;
      } catch (e) {
        return null;
      } finally {
        inFlight = false;
      }
    }

    function start() {
      stop();
      bindListeners();
      lastActivityAt = Date.now();
      timer = setInterval(checkNow, intervalMs);
    }

    function stop() {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    }

    function destroy() {
      stop();
      unbindListeners();
    }

    return { setKnown, checkNow, start, stop, destroy };
  }

  /**
   * Lightweight toast manager with FIFO overflow queue, visibility-aware
   * pause/resume support, and subscriptions.
   * Supports both `push(message, type, optDurationMs)` and
   * `push({ title, message, type, icon, color, durationMs })`.
   */
  function createToastManager(defaultDurationMs, options) {
    const opts0 = options || {};
    const defaultDuration = Number(defaultDurationMs) || 4000;
    let limit = opts0.limit != null ? Math.max(1, Number(opts0.limit)) : Infinity;
    const timers = new Map(); // id -> { timer, startedAt, remaining }
    const remainingMap = new Map();
    const listeners = new Set();
    let seq = 0;

    function emit() {
      listeners.forEach(fn => {
        try { fn(manager.items, manager.queue); } catch (e) {}
      });
    }

    function scheduleDismiss(manager, id, ms) {
      const prev = timers.get(id);
      if (prev) clearTimeout(prev.timer);
      const waitMs = Math.max(0, Number(ms) || defaultDuration);
      remainingMap.set(id, waitMs);
      const entry = {
        startedAt: Date.now(),
        remaining: waitMs,
        timer: setTimeout(() => manager.dismiss(id), waitMs)
      };
      timers.set(id, entry);
    }

    function promoteQueue() {
      let promoted = false;
      while (manager.items.length < limit && manager.queue.length > 0) {
        const next = manager.queue.shift();
        manager.items.push(next);
        scheduleDismiss(manager, next.id, next.duration);
        promoted = true;
      }
      return promoted;
    }

    const manager = {
      items: [],
      queue: [],
      get queuedCount() {
        return this.queue.length;
      },
      setLimit(nextLimit) {
        limit = nextLimit != null ? Math.max(1, Number(nextLimit)) : Infinity;
        if (promoteQueue()) emit();
      },
      subscribe(fn) {
        if (typeof fn !== 'function') return () => {};
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      push(messageOrOpts, type, optDurationMs) {
        const id = ++seq;
        const isObj = Boolean(messageOrOpts && typeof messageOrOpts === 'object');
        const opts = isObj ? messageOrOpts : { message: messageOrOpts, type: type, durationMs: optDurationMs };
        const duration = Number(opts.durationMs || optDurationMs) > 0 ? Number(opts.durationMs || optDurationMs) : defaultDuration;
        const item = {
          id: id,
          title: opts.title ? String(opts.title) : '',
          message: String(opts.message || ''),
          type: opts.type || 'info',
          icon: opts.icon !== undefined ? opts.icon : '',
          color: opts.color ? String(opts.color) : '',
          duration: duration
        };
        if (this.items.length < limit) {
          this.items.push(item);
          scheduleDismiss(this, id, duration);
        } else {
          // Hold overflow notifications in queue with NO timer ticking until visible
          this.queue.push(item);
        }
        emit();
        return id;
      },
      show(opts) {
        return this.push(opts);
      },
      clear() {
        timers.forEach((t) => clearTimeout(t.timer));
        timers.clear();
        remainingMap.clear();
        this.items = [];
        this.queue = [];
        emit();
      },
      pause(id) {
        const t = timers.get(id);
        if (t) {
          clearTimeout(t.timer);
          const elapsed = Math.max(0, Date.now() - t.startedAt);
          remainingMap.set(id, Math.max(800, t.remaining - elapsed));
          timers.delete(id);
        }
      },
      pauseAll() {
        this.items.forEach(item => this.pause(item.id));
      },
      resume(id, optDurationMs) {
        const exists = this.items.some(t => t.id === id);
        if (exists && !timers.has(id)) {
          const fallback = remainingMap.has(id) ? remainingMap.get(id) : Math.min(defaultDuration, 3000);
          scheduleDismiss(this, id, Number(optDurationMs) > 0 ? Number(optDurationMs) : fallback);
        }
      },
      resumeAll() {
        this.items.forEach(item => this.resume(item.id));
      },
      dismiss(id) {
        const t = timers.get(id);
        if (t) {
          clearTimeout(t.timer);
          timers.delete(id);
        }
        remainingMap.delete(id);
        const beforeActive = this.items.length;
        const beforeQueued = this.queue.length;
        this.items = this.items.filter(tItem => tItem.id !== id);
        this.queue = this.queue.filter(tItem => tItem.id !== id);
        const promoted = promoteQueue();
        if (this.items.length !== beforeActive || this.queue.length !== beforeQueued || promoted) {
          emit();
        }
      }
    };
    return manager;
  }

  /**
   * Keyed, GPU-composited stacked toast renderer (Mantine 9 / Sonner–style).
   * Never drops or blocks notifications: every new push immediately slides into
   * the front of the deck, while older cards beyond `collapsedVisible` (default 3)
   * stay safely paused behind the deck (never ticking down unseen) and glide
   * forward automatically as front cards close or expire. Shows a subtle
   * `+N more` pill whenever additional notifications are waiting behind the deck.
   * Pass `limit` (default `Infinity`) only if you explicitly want a hard FIFO queue cap.
   */
  function mountToastStack(stackEl, manager, options) {
    if (!stackEl || !manager || typeof document === 'undefined') return null;
    const opts = options || {};
    const hardLimit = opts.limit != null ? Math.max(1, Number(opts.limit)) : Infinity;
    const maxVisible = opts.maxVisible != null ? Math.max(1, Number(opts.maxVisible)) : Infinity;
    const collapsedVisible = Math.max(1, Number(opts.collapsedVisible) || 3);
    const stackOffset = opts.stackOffset != null ? Number(opts.stackOffset) : 12;
    const scaleStep = opts.scaleStep != null ? Number(opts.scaleStep) : 0.045;
    const gap = opts.gap != null ? Number(opts.gap) : 10;
    const exitMs = Math.max(0, opts.exitMs != null ? Number(opts.exitMs) : 250);
    const stacked = opts.stacked !== false;
    const iconMap = Object.assign({ info: 'i', success: '✓', warning: '!', danger: '×', error: '×' }, opts.icons || {});

    if (typeof manager.setLimit === 'function') manager.setLimit(hardLimit);
    stackEl.classList.add('is-managed');
    const nodes = new Map(); // id -> { el, exiting, exitTimer }
    const overflowBadge = document.createElement('button');
    overflowBadge.type = 'button';
    overflowBadge.className = 'toast-overflow-badge';
    overflowBadge.setAttribute('aria-label', 'Show more notifications');
    overflowBadge.hidden = true;
    stackEl.appendChild(overflowBadge);

    let expanded = false;
    let hoverInside = false;

    function createNode(t) {
      const el = document.createElement('div');
      el.className = 'toast-item' + (t.icon !== false ? ' has-icon' : '');
      el.setAttribute('data-type', t.type || 'info');
      el.setAttribute('data-toast-id', String(t.id));
      el.setAttribute('data-state', 'entering');
      if (t.color) el.style.setProperty('--notif-accent', t.color);
      el.style.setProperty('--toast-duration', `${Number(t.duration) || 4000}ms`);
      const iconHtml = t.icon !== false
        ? `<div class="toast-icon" aria-hidden="true">${uiUtils.escapeHtml(t.icon || iconMap[t.type] || 'i')}</div>`
        : '';
      el.innerHTML = `${iconHtml}
        <div class="toast-body">
          ${t.title ? `<div class="toast-title">${uiUtils.escapeHtml(t.title)}</div>` : ''}
          <div class="toast-desc">${uiUtils.escapeHtml(t.message)}</div>
        </div>
        <button type="button" class="toast-close" aria-label="Dismiss notification">
          <svg class="toast-ring" viewBox="0 0 36 36" aria-hidden="true"><circle class="toast-ring-fg" cx="18" cy="18" r="16"/></svg>
          <span aria-hidden="true">&times;</span>
        </button>`;
      el.querySelector('.toast-close').addEventListener('click', () => {
        manager.dismiss(t.id);
      });
      return el;
    }

    function syncVisibilityTimers(liveIds, expandedShownCount) {
      const isExpanded = expanded || !stacked;
      if (hoverInside || expanded) {
        manager.pauseAll();
        liveIds.forEach(id => {
          const rec = nodes.get(id);
          if (rec && rec.el) rec.el.setAttribute('data-paused', 'true');
        });
        return;
      }
      const activeLimit = isExpanded ? expandedShownCount : collapsedVisible;
      liveIds.forEach((id, depth) => {
        const rec = nodes.get(id);
        if (depth < activeLimit) {
          manager.resume(id);
          if (rec && rec.el) rec.el.removeAttribute('data-paused');
        } else {
          manager.pause(id);
          if (rec && rec.el) rec.el.setAttribute('data-paused', 'true');
        }
      });
    }

    function layout() {
      const liveIds = manager.items.slice().reverse().map(it => it.id); // newest first (front)
      const isExpanded = expanded || !stacked;
      const vh = (typeof window !== 'undefined' && window.innerHeight) ? window.innerHeight : 900;
      const maxExpandedPx = Math.max(180, vh - 72);
      stackEl.classList.toggle('is-expanded', isExpanded);

      let frontH = 0;
      let accY = 0;
      let collapsedPeek = 0;
      let visibleCount = 0;

      liveIds.forEach((id, depth) => {
        const rec = nodes.get(id);
        if (!rec || rec.exiting) return;
        const el = rec.el;
        const h = el.offsetHeight || 58;
        if (depth === 0) frontH = h;
        el.style.zIndex = String(100 - Math.min(depth, 90));
        el.setAttribute('data-depth', String(depth));

        if (isExpanded) {
          const fits = visibleCount < maxVisible && (depth === 0 || (accY + h) <= maxExpandedPx);
          el.style.setProperty('--toast-y', `-${Math.round(accY)}px`);
          el.style.setProperty('--toast-scale', '1');
          el.style.setProperty('--toast-opacity', fits ? '1' : '0');
          el.style.pointerEvents = fits ? 'auto' : 'none';
          if (fits) {
            accY += h + gap;
            visibleCount++;
          }
        } else {
          const clampedDepth = Math.min(depth, collapsedVisible - 1);
          const yShift = (frontH - h) + clampedDepth * stackOffset;
          const isShown = depth < collapsedVisible;
          const scale = (1 - clampedDepth * scaleStep).toFixed(3);
          const opacity = isShown ? (depth === collapsedVisible - 1 && collapsedVisible > 2 ? '0.92' : '1') : '0';
          el.style.setProperty('--toast-y', `-${Math.round(yShift)}px`);
          el.style.setProperty('--toast-scale', scale);
          el.style.setProperty('--toast-opacity', opacity);
          el.style.pointerEvents = depth === 0 ? 'auto' : 'none';
          if (isShown) {
            collapsedPeek = Math.max(collapsedPeek, clampedDepth * stackOffset);
            visibleCount++;
          }
        }
      });

      const hiddenCount = Math.max(0, liveIds.length - visibleCount) + (manager.queuedCount || 0);
      if (hiddenCount > 0) {
        overflowBadge.textContent = `+${hiddenCount} more`;
        overflowBadge.hidden = false;
        overflowBadge.classList.add('is-visible');
      } else {
        overflowBadge.classList.remove('is-visible');
        overflowBadge.hidden = true;
      }

      syncVisibilityTimers(liveIds, visibleCount);

      if (liveIds.length === 0) {
        stackEl.style.height = '0px';
      } else if (isExpanded) {
        stackEl.style.height = `${Math.max(0, Math.round(accY - (visibleCount > 0 ? gap : 0)))}px`;
      } else {
        stackEl.style.height = `${Math.round(frontH + collapsedPeek)}px`;
      }
    }

    function reconcile() {
      const currentIds = new Set(manager.items.map(t => t.id));
      const newEls = [];

      // Exit removed items smoothly
      nodes.forEach((rec, id) => {
        if (!currentIds.has(id) && !rec.exiting) {
          rec.exiting = true;
          rec.el.setAttribute('data-state', 'exiting');
          rec.exitTimer = setTimeout(() => {
            rec.el.remove();
            nodes.delete(id);
            layout();
          }, exitMs);
        }
      });

      // Add newly pushed/promoted items
      manager.items.forEach(t => {
        let rec = nodes.get(t.id);
        if (!rec) {
          const el = createNode(t);
          stackEl.appendChild(el);
          rec = { el: el, exiting: false, exitTimer: null };
          nodes.set(t.id, rec);
          newEls.push(el);
        } else if (rec.exiting) {
          clearTimeout(rec.exitTimer);
          rec.exiting = false;
          rec.el.setAttribute('data-state', 'open');
        }
      });

      layout();

      if (newEls.length > 0) {
        requestAnimationFrame(() => {
          newEls.forEach(el => {
            if (el.getAttribute('data-state') === 'entering') {
              el.setAttribute('data-state', 'open');
            }
          });
          layout();
        });
      }
    }

    function onEnter() {
      hoverInside = true;
      expanded = true;
      layout();
    }
    function onLeave() {
      hoverInside = false;
      if (!stackEl.matches || !stackEl.matches(':focus-within')) {
        expanded = false;
        layout();
      }
    }
    function onFocusIn() {
      expanded = true;
      layout();
    }
    function onFocusOut() {
      setTimeout(() => {
        if (!hoverInside && (!stackEl.matches || !stackEl.matches(':focus-within'))) {
          expanded = false;
          layout();
        }
      }, 0);
    }
    overflowBadge.addEventListener('click', () => {
      expanded = true;
      layout();
    });

    stackEl.addEventListener('pointerenter', onEnter);
    stackEl.addEventListener('pointerleave', onLeave);
    stackEl.addEventListener('focusin', onFocusIn);
    stackEl.addEventListener('focusout', onFocusOut);

    const unsubscribe = manager.subscribe(reconcile);
    reconcile();

    return {
      update: reconcile,
      layout: layout,
      destroy: () => {
        unsubscribe();
        stackEl.removeEventListener('pointerenter', onEnter);
        stackEl.removeEventListener('pointerleave', onLeave);
        stackEl.removeEventListener('focusin', onFocusIn);
        stackEl.removeEventListener('focusout', onFocusOut);
        overflowBadge.remove();
        nodes.forEach(rec => {
          if (rec.exitTimer) clearTimeout(rec.exitTimer);
          rec.el.remove();
        });
        nodes.clear();
        stackEl.classList.remove('is-managed', 'is-expanded');
        stackEl.style.height = '';
      }
    };
  }

  /**
   * Async action & double-click guard helper for Alpine.js and vanilla JS apps.
   * Tracks per-action `busy[key]` booleans and routes errors to `onError`.
   */
  function createAsyncState(onError) {
    return {
      busy: {},
      isBusy(key) {
        return Boolean(this.busy[key]);
      },
      async run(key, asyncFn) {
        if (this.busy[key]) return null;
        this.busy[key] = true;
        try {
          return await asyncFn();
        } catch (err) {
          if (typeof onError === 'function') onError(err, key);
          else console.error(`[${key}]`, err);
          return null;
        } finally {
          this.busy[key] = false;
        }
      }
    };
  }

  /**
   * Alpine-state modal controller (legacy/non-native fallback).
   */
  function createModalManager() {
    let resolver = null;
    return {
      open: false,
      title: '',
      message: '',
      confirmLabel: 'Confirm',
      cancelLabel: 'Cancel',
      danger: false,
      confirm(options) {
        const opts = options || {};
        this.title = opts.title || 'Confirm Action';
        this.message = opts.message || '';
        this.confirmLabel = opts.confirmLabel || 'Confirm';
        this.cancelLabel = opts.cancelLabel || 'Cancel';
        this.danger = Boolean(opts.danger);
        this.open = true;
        return new Promise(resolve => {
          resolver = resolve;
        });
      },
      resolve(accepted) {
        this.open = false;
        if (resolver) {
          const fn = resolver;
          resolver = null;
          fn(Boolean(accepted));
        }
      }
    };
  }

  /**
   * Probes whether the browser genuinely transitions `display: block -> none`
   * with `transition-behavior: allow-discrete` (Firefox 129+ parses it without
   * actually holding `display` during exit).
   */
  let _fwSupportsDisplayTransition;
  function canTransitionDisplay() {
    if (_fwSupportsDisplayTransition !== undefined) return _fwSupportsDisplayTransition;
    if (typeof window === 'undefined' || typeof document === 'undefined' || !document.body) return false;
    if (!window.CSS || typeof window.CSS.supports !== 'function' || !window.CSS.supports('transition-behavior', 'allow-discrete')) {
      _fwSupportsDisplayTransition = false;
      return false;
    }
    const probe = document.createElement('div');
    probe.style.cssText = 'transition: display 1s allow-discrete !important; display: block;';
    document.body.appendChild(probe);
    window.getComputedStyle(probe).display;
    probe.style.display = 'none';
    _fwSupportsDisplayTransition = window.getComputedStyle(probe).display === 'block';
    probe.remove();
    return _fwSupportsDisplayTransition;
  }

  function supportsTopLayerExit() {
    return Boolean(typeof window !== 'undefined' && window.CSS && typeof window.CSS.supports === 'function' && window.CSS.supports('overlay', 'auto') && canTransitionDisplay());
  }

  /**
   * Smoothly closes a `<dialog>` or `[popover]` element in the top layer,
   * using a `data-closing` animation fallback in browsers lacking `overlay`
   * or discrete `display` transition support.
   */
  async function closeTopLayer(element, returnValue) {
    if (!element) return;
    if (!supportsTopLayerExit() && typeof element.getAnimations === 'function') {
      element.setAttribute('data-closing', '');
      const animations = element.getAnimations({ subtree: true });
      if (animations.length > 0) {
        await Promise.race([
          Promise.allSettled(animations.map(a => a.finished)),
          new Promise(r => setTimeout(r, 1000))
        ]);
      }
      if (!element.hasAttribute('data-closing')) return;
      element.removeAttribute('data-closing');
    }
    if (typeof element.close === 'function' && element.tagName === 'DIALOG') {
      if (element.open) element.close(returnValue !== undefined ? returnValue : undefined);
    } else if (typeof element.hidePopover === 'function') {
      try { element.hidePopover(); } catch (e) {}
    }
  }

  /**
   * Pointer-position light-dismiss fallback for `<dialog closedby="any">` in
   * browsers without native `closedBy` support. Requires both pointerdown and
   * pointerup outside `dialog.getBoundingClientRect()` so drag-selections don't dismiss.
   */
  function initDialogLightDismiss(root) {
    if (typeof document === 'undefined' || typeof HTMLDialogElement === 'undefined') return;
    const scope = (root && typeof root.querySelectorAll === 'function') ? root : document;

    scope.querySelectorAll('dialog[closedby="any"]').forEach(dialog => {
      if (dialog.dataset && dialog.dataset.fwCancelAnimBound !== '1') {
        dialog.dataset.fwCancelAnimBound = '1';
        dialog.addEventListener('cancel', (e) => {
          if (!supportsTopLayerExit()) {
            e.preventDefault();
            closeTopLayer(dialog, 'cancel');
          }
        });
      }
      if ('closedBy' in HTMLDialogElement.prototype) return;
      if (dialog.dataset && dialog.dataset.fwLightDismissBound === '1') return;
      if (dialog.dataset) dialog.dataset.fwLightDismissBound = '1';

      const isOutside = (e) => {
        const r = dialog.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      let pressedOutside = false;
      dialog.addEventListener('pointerdown', (e) => {
        pressedOutside = e.target === dialog && isOutside(e);
      });
      dialog.addEventListener('pointerup', (e) => {
        if (pressedOutside && e.target === dialog && isOutside(e)) {
          closeTopLayer(dialog, 'cancel');
        }
        pressedOutside = false;
      });
    });
  }

  /**
   * Viewport-aware positioning fallback for native `[popover]` elements in browsers
   * that do not yet support CSS Anchor Positioning (`position-area: block-end`).
   */
  function positionAnchoredPopover(triggerEl, popoverEl, options) {
    if (!triggerEl || !popoverEl || typeof window === 'undefined') return;
    if (window.CSS && typeof window.CSS.supports === 'function' && window.CSS.supports('position-area', 'block-end')) {
      return; // Native CSS anchor positioning handles placement & flipping.
    }
    const opts = options || {};
    const placement = opts.placement || (popoverEl.classList && popoverEl.classList.contains('fw-popover-submenu') ? 'inline-end' : 'block-end');
    const align = opts.align || 'start';
    const gap = opts.gap !== undefined ? Number(opts.gap) : (placement === 'inline-end' ? 7 : 6);
    const offsetY = opts.offsetY !== undefined ? Number(opts.offsetY) : -5;
    const tr = triggerEl.getBoundingClientRect();
    popoverEl.style.position = 'fixed';
    popoverEl.style.margin = '0';
    popoverEl.style.inset = 'auto';
    popoverEl.style.maxWidth = '';
    popoverEl.style.top = '0px';
    popoverEl.style.left = '0px';
    const pr = popoverEl.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let top;
    let left;
    if (placement === 'inline-end') {
      const rightSpace = vw - tr.right - gap - 8;
      const leftSpace = tr.left - gap - 8;
      if (rightSpace >= pr.width) {
        left = tr.right + gap;
        top = tr.top + offsetY;
      } else if (leftSpace >= pr.width) {
        left = tr.left - gap - pr.width;
        top = tr.top + offsetY;
      } else {
        // Narrow viewport fallback (--below): indented below trigger without covering it
        const indent = 16;
        left = Math.max(8, Math.min(tr.left + indent, vw - 120));
        popoverEl.style.maxWidth = `${Math.max(112, vw - left - 8)}px`;
        top = tr.bottom + 4;
      }
      if (top + pr.height > vh - 8) {
        top = Math.max(8, vh - pr.height - 8);
      }
      top = Math.max(8, top);
    } else {
      top = tr.bottom + gap;
      if (top + pr.height > vh - 8 && tr.top - gap - pr.height >= 8) {
        top = tr.top - gap - pr.height;
      }
      left = align === 'end' ? (tr.right - pr.width) : tr.left;
      left = Math.max(8, Math.min(left, vw - pr.width - 8));
    }
    popoverEl.style.top = `${Math.round(top)}px`;
    popoverEl.style.left = `${Math.round(left)}px`;
  }

  /**
   * Binds automatic fallback positioning for every `[popovertarget]` trigger in `root`.
   */
  function initPopoverPositionFallbacks(root) {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    if (window.CSS && typeof window.CSS.supports === 'function' && window.CSS.supports('position-area', 'block-end')) {
      return;
    }
    const scope = (root && typeof root.querySelectorAll === 'function') ? root : document;
    scope.querySelectorAll('[popovertarget]').forEach(btn => {
      const targetId = btn.getAttribute('popovertarget');
      const pop = targetId ? document.getElementById(targetId) : null;
      if (!pop || (pop.dataset && pop.dataset.fwPosFallbackBound === '1')) return;
      if (pop.dataset) pop.dataset.fwPosFallbackBound = '1';
      const align = pop.classList.contains('fw-popover-end') ? 'end' : 'start';
      pop.addEventListener('toggle', (ev) => {
        if (ev.newState === 'open') {
          positionAnchoredPopover(btn, pop, { align: align });
        }
      });
    });
  }

  /**
   * Promise-based confirmation modal backed by a native `<dialog>` + `<form method="dialog">`.
   * Expects optional `[data-role="title"]`, `[data-role="message"]`,
   * `[data-role="confirm"]` (`value="confirm"`), and `[data-role="cancel"]` (`value="cancel"`).
   */
  function createNativeDialogModal(dialogElOrId) {
    let resolver = null;
    let bound = false;

    function resolveDialogEl() {
      if (typeof document === 'undefined') return null;
      if (typeof dialogElOrId === 'string') return document.getElementById(dialogElOrId);
      return dialogElOrId || null;
    }

    function ensureBound(dialog) {
      if (bound || !dialog) return;
      bound = true;
      initDialogLightDismiss(dialog.parentElement || document);
      dialog.addEventListener('close', () => {
        const accepted = dialog.returnValue === 'confirm';
        dialog.returnValue = '';
        if (resolver) {
          const fn = resolver;
          resolver = null;
          fn(accepted);
        }
      });
    }

    function confirm(options) {
      const opts = options || {};
      const dialog = resolveDialogEl();
      if (!dialog || typeof dialog.showModal !== 'function') {
        const fallbackMsg = opts.message || opts.title || 'Are you sure?';
        return Promise.resolve(
          typeof window !== 'undefined' && typeof window.confirm === 'function'
            ? Boolean(window.confirm(fallbackMsg))
            : false
        );
      }

      ensureBound(dialog);

      const titleEl = dialog.querySelector('[data-role="title"]');
      const msgEl = dialog.querySelector('[data-role="message"]');
      const confirmBtn = dialog.querySelector('[data-role="confirm"]') || dialog.querySelector('button[value="confirm"]');
      const cancelBtn = dialog.querySelector('[data-role="cancel"]') || dialog.querySelector('button[value="cancel"]');

      if (titleEl) titleEl.textContent = opts.title || 'Confirm Action';
      if (msgEl) msgEl.textContent = opts.message || '';

      const isDanger = Boolean(opts.danger);
      if (confirmBtn) {
        confirmBtn.textContent = opts.confirmLabel || 'Confirm';
        confirmBtn.classList.toggle('btn-danger', isDanger);
        confirmBtn.classList.toggle('btn-primary', !isDanger);
        confirmBtn.autofocus = !isDanger;
      }
      if (cancelBtn) {
        cancelBtn.textContent = opts.cancelLabel || 'Cancel';
        cancelBtn.autofocus = isDanger;
      }

      if (resolver) {
        const prev = resolver;
        resolver = null;
        prev(false);
      }

      dialog.returnValue = '';
      if (dialog.open) dialog.close();
      dialog.showModal();

      const focusTarget = isDanger ? cancelBtn : confirmBtn;
      if (focusTarget && typeof focusTarget.focus === 'function') {
        focusTarget.focus();
      }

      return new Promise(resolve => {
        resolver = resolve;
      });
    }

    return { confirm };
  }

  /**
   * Reusable search + multi-column stable sort + pagination controller for data tables.
   * Supports custom `comparators: { [field]: (a, b, dir) => number }` and `filterFn`.
   * Preserves previous sort columns as tie-breakers when a new column is clicked.
   */
  const _fwTableCollator = (typeof Intl !== 'undefined' && typeof Intl.Collator === 'function')
    ? new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
    : null;

  function createTableView(itemsGetter, options) {
    const opts = options || {};
    const initialStack = opts.defaultSort
      ? [{ field: String(opts.defaultSort), desc: Boolean(opts.defaultDesc) }]
      : [];
    let _memoRaw = null;
    let _memoRawLen = -1;
    let _memoFirst = undefined;
    let _memoLast = undefined;
    let _memoQuery = null;
    let _memoSortKey = null;
    let _memoResult = [];

    return {
      query: '',
      sortStack: initialStack,
      get sortBy() {
        return this.sortStack.length ? this.sortStack[0].field : '';
      },
      set sortBy(val) {
        if (!val) { this.sortStack = []; return; }
        this.sortStack = [{ field: String(val), desc: this.sortDesc }];
      },
      get sortDesc() {
        return this.sortStack.length ? Boolean(this.sortStack[0].desc) : false;
      },
      set sortDesc(val) {
        if (this.sortStack.length) {
          this.sortStack = [{ field: this.sortStack[0].field, desc: Boolean(val) }, ...this.sortStack.slice(1)];
        }
      },
      page: 1,
      pageSize: Math.max(Number(opts.pageSize) || 25, 1),
      searchFields: Array.isArray(opts.searchFields) ? opts.searchFields : null,
      comparators: (opts.comparators && typeof opts.comparators === 'object') ? opts.comparators : {},
      filterFn: typeof opts.filterFn === 'function' ? opts.filterFn : null,
      setSort(field) {
        const key = String(field || '');
        if (!key) return;
        const cur = this.sortStack;
        if (cur[0] && cur[0].field === key) {
          this.sortStack = [{ field: key, desc: !cur[0].desc }, ...cur.slice(1)];
        } else {
          this.sortStack = [{ field: key, desc: false }, ...cur.filter(s => s.field !== key).slice(0, 4)];
        }
        this.page = 1;
      },
      get filtered() {
        const raw = (typeof itemsGetter === 'function' ? itemsGetter() : itemsGetter) || [];
        const q = String(this.query || '').trim().toLowerCase();
        const stack = this.sortStack || [];
        const sortKey = stack.length > 0
          ? stack.map(s => `${s.field}:${s.desc ? 'd' : 'a'}`).join('|')
          : '';
        const rawLen = raw.length;
        const first = rawLen > 0 ? raw[0] : undefined;
        const last = rawLen > 0 ? raw[rawLen - 1] : undefined;

        if (
          raw === _memoRaw &&
          rawLen === _memoRawLen &&
          first === _memoFirst &&
          last === _memoLast &&
          q === _memoQuery &&
          sortKey === _memoSortKey
        ) {
          return _memoResult;
        }

        let list = raw.slice();

        if (q) {
          if (this.filterFn) {
            list = list.filter(row => this.filterFn(row, q));
          } else {
            const explicitFields = this.searchFields;
            list = list.filter(row => {
              if (!row || typeof row !== 'object') return false;
              const fields = explicitFields || Object.keys(row);
              return fields.some(f => String(row[f] === undefined || row[f] === null ? '' : row[f]).toLowerCase().includes(q));
            });
          }
        }

        if (stack.length > 0) {
          const comparators = this.comparators;
          list.sort((a, b) => {
            for (let i = 0; i < stack.length; i++) {
              const f = stack[i].field;
              const dir = stack[i].desc ? -1 : 1;
              const customCmp = comparators && typeof comparators[f] === 'function' ? comparators[f] : null;
              let cmp = 0;
              if (customCmp) {
                cmp = customCmp(a, b, dir);
              } else {
                const av = a ? a[f] : undefined;
                const bv = b ? b[f] : undefined;
                if (av === bv) cmp = 0;
                else if (av === undefined || av === null || av === '') cmp = 1;
                else if (bv === undefined || bv === null || bv === '') cmp = -1;
                else if (typeof av === 'number' && typeof bv === 'number') cmp = (av - bv) * dir;
                else if (_fwTableCollator) cmp = _fwTableCollator.compare(String(av), String(bv)) * dir;
                else cmp = String(av).localeCompare(String(bv), undefined, { numeric: true, sensitivity: 'base' }) * dir;
              }
              if (cmp !== 0) return cmp;
            }
            return 0;
          });
        }

        _memoRaw = raw;
        _memoRawLen = rawLen;
        _memoFirst = first;
        _memoLast = last;
        _memoQuery = q;
        _memoSortKey = sortKey;
        _memoResult = list;
        return list;
      },
      get totalPages() {
        return Math.max(1, Math.ceil(this.filtered.length / this.pageSize));
      },
      get rows() {
        const list = this.filtered;
        const total = Math.max(1, Math.ceil(list.length / this.pageSize));
        const safePage = Math.min(Math.max(1, this.page), total);
        const start = (safePage - 1) * this.pageSize;
        return list.slice(start, start + this.pageSize);
      }
    };
  }

  /**
   * Instant, zero-RPC cross-tab invalidation via BroadcastChannel + localStorage fallback.
   * Hidden tabs defer reloading until they become visible so GAS concurrency is never spiked.
   * Pass a unique `channelName` per app to avoid cross-app collisions on shared origins.
   */
  function createCrossTabSync(options) {
    const opts = options || {};
    const channelName = String(opts.channelName || 'gas_portal_sync');
    const storageKey = String(opts.storageKey || (channelName + '_ping'));
    const onInvalidate = typeof opts.onInvalidate === 'function' ? opts.onInvalidate : function () {};
    const tabId = Math.random().toString(36).slice(2) + '_' + Date.now();
    let needsRefreshOnVisible = false;
    let channel = null;

    function handleIncoming(msg) {
      if (!msg || msg.tabId === tabId) return;
      if (typeof document !== 'undefined' && document.hidden) {
        needsRefreshOnVisible = true;
        onInvalidate(msg, false);
      } else {
        needsRefreshOnVisible = false;
        onInvalidate(msg, true);
      }
    }

    try {
      if (typeof BroadcastChannel !== 'undefined') {
        channel = new BroadcastChannel(channelName);
        channel.onmessage = (ev) => handleIncoming(ev && ev.data);
      }
    } catch (e) {}
    try {
      if (typeof window !== 'undefined') {
        window.addEventListener('storage', (ev) => {
          if (ev && ev.key === storageKey && ev.newValue) {
            try { handleIncoming(JSON.parse(ev.newValue)); } catch (e) {}
          }
        });
      }
    } catch (e) {}
    try {
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', () => {
          if (!document.hidden && needsRefreshOnVisible) {
            needsRefreshOnVisible = false;
            onInvalidate({ type: 'visibility_resume' }, true);
          }
        });
      }
    } catch (e) {}

    function notify(payload) {
      const msg = Object.assign({ tabId: tabId, ts: Date.now() }, payload || {});
      try { if (channel) channel.postMessage(msg); } catch (e) {}
      try { if (typeof localStorage !== 'undefined') localStorage.setItem(storageKey, JSON.stringify(msg)); } catch (e) {}
    }

    function consumePendingRefresh() {
      const had = needsRefreshOnVisible;
      needsRefreshOnVisible = false;
      return had;
    }

    return { notify, consumePendingRefresh, tabId };
  }

  /**
   * Lightweight URL hash router (`#tab=users`) for preserving active tab on reload.
   */
  function createHashRouter(defaultTab, onRoute) {
    function readTab() {
      const hash = (typeof window !== 'undefined' && window.location && window.location.hash) ? window.location.hash : '';
      const m = hash.match(/tab=([^&]+)/);
      return m ? decodeURIComponent(m[1]) : (defaultTab || '');
    }
    function writeTab(tab) {
      if (typeof window === 'undefined' || !window.location) return;
      const encoded = `tab=${encodeURIComponent(String(tab || ''))}`;
      if (window.history && typeof window.history.replaceState === 'function') {
        window.history.replaceState(null, '', `#${encoded}`);
      } else {
        window.location.hash = encoded;
      }
    }
    if (typeof window !== 'undefined' && typeof onRoute === 'function') {
      window.addEventListener('hashchange', () => onRoute(readTab()));
    }
    return { readTab, writeTab };
  }

  const uiUtils = {
    formatBytes(bytes) {
      const n = Number(bytes) || 0;
      if (n < 1024) return `${n} B`;
      if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
      return `${(n / (1024 * 1024)).toFixed(2)} MB`;
    },
    escapeHtml(str) {
      return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    },
    debounce(fn, waitMs) {
      let t = null;
      return function () {
        const ctx = this;
        const args = arguments;
        clearTimeout(t);
        t = setTimeout(() => fn.apply(ctx, args), Number(waitMs) || 200);
      };
    },
    isTypingTarget(el) {
      if (!el) return false;
      const tag = String(el.tagName || '').toUpperCase();
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(el.isContentEditable);
    },
    downloadCsv(filename, headers, rows) {
      const esc = (val) => {
        const s = (val === null || val === undefined) ? '' : String(val);
        return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      };
      const lines = [];
      if (Array.isArray(headers) && headers.length > 0) {
        lines.push(headers.map(esc).join(','));
      }
      (Array.isArray(rows) ? rows : []).forEach(r => {
        lines.push((Array.isArray(r) ? r : []).map(esc).join(','));
      });
      const csvText = lines.join('\r\n');
      if (typeof Blob === 'undefined' || typeof document === 'undefined' || typeof URL === 'undefined') {
        return csvText;
      }
      const blob = new Blob([csvText], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = String(filename || 'export.csv');
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => { try { URL.revokeObjectURL(url); } catch (e) {} }, 1000);
      return csvText;
    },
    printPages(pagesHtml, options) {
      const opts = options || {};
      const title = this.escapeHtml(opts.title || 'Print');
      const extraCss = String(opts.styles || '');
      const pages = Array.isArray(pagesHtml) ? pagesHtml : [String(pagesHtml || '')];
      const bodyHtml = pages.map((p) => `<div class="fw-print-page">${p}</div>`).join('');
      const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${title}</title><style>
        body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #111; margin: 0; padding: 0; font-size: 12px; }
        .fw-print-page { padding: 24px 28px; page-break-after: always; break-after: page; }
        .fw-print-page:last-child { page-break-after: auto; break-after: auto; }
        table { width: 100%; border-collapse: collapse; }
        th, td { border: 1px solid #d1d5db; padding: 5px 7px; text-align: left; font-size: 11.5px; }
        th { background: #f9fafb; font-weight: 700; }
        @media print { body { -webkit-print-color-adjust: exact; print-color-adjust: exact; } }
        ${extraCss}
      </style></head><body>${bodyHtml}<script>window.onload=function(){window.print();};<\/script></body></html>`;
      if (typeof window === 'undefined' || typeof window.open !== 'function') {
        return { ok: false, html: html };
      }
      const win = window.open('', '_blank');
      if (!win) return { ok: false, blocked: true, html: html };
      win.document.write(html);
      win.document.close();
      return { ok: true, html: html };
    }
  };

  /**
   * Persistent client cache backed by IndexedDB (with memory fallback).
   * Scopes entries by namespace + userKey and enforces TTL.
   * Pass unique `dbName` and `namespace` options per app to isolate IndexedDB stores.
   */
  function createPersistentCache(options) {
    const opts = options || {};
    const namespace = String(opts.namespace || 'gas_pcache');
    const dbName = String(opts.dbName || 'GasPortalCache');
    const storeName = String(opts.storeName || 'entries');
    const ttlMs = Number(opts.ttlMs) > 0 ? Number(opts.ttlMs) : (12 * 3600 * 1000);
    let userKey = String(opts.userKey || '').trim().toLowerCase();
    const memFallback = new Map();
    let dbPromise = null;

    function openDb() {
      if (dbPromise) return dbPromise;
      dbPromise = new Promise((resolve) => {
        let settled = false;
        const done = (val) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(val);
        };
        const timer = setTimeout(() => done(null), 1500);
        try {
          if (typeof indexedDB === 'undefined') return done(null);
          const req = indexedDB.open(dbName, 1);
          req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(storeName)) {
              const store = db.createObjectStore(storeName, { keyPath: 'fullKey' });
              store.createIndex('ns', 'ns', { unique: false });
            }
          };
          req.onsuccess = () => done(req.result);
          req.onerror = () => done(null);
          req.onblocked = () => done(null);
        } catch (e) {
          done(null);
        }
      });
      return dbPromise;
    }

    function makeFullKey(key) {
      return `${namespace}:${userKey || '_'}:${String(key)}`;
    }

    async function get(key) {
      const fullKey = makeFullKey(key);
      const db = await openDb();
      let rec = null;
      if (db) {
        rec = await new Promise((resolve) => {
          try {
            const tx = db.transaction(storeName, 'readonly');
            const req = tx.objectStore(storeName).get(fullKey);
            req.onsuccess = () => resolve(req.result || null);
            req.onerror = () => resolve(null);
          } catch (e) { resolve(null); }
        });
      } else {
        rec = memFallback.get(fullKey) || null;
      }
      if (!rec) return null;
      if ((Date.now() - Number(rec.savedAt || 0)) > ttlMs) {
        await del(key);
        return null;
      }
      if (userKey && rec.userKey && rec.userKey !== userKey) {
        await del(key);
        return null;
      }
      return rec.data;
    }

    async function set(key, value) {
      const fullKey = makeFullKey(key);
      const rec = {
        fullKey: fullKey,
        ns: namespace,
        userKey: userKey,
        savedAt: Date.now(),
        data: value
      };
      memFallback.set(fullKey, rec);
      const db = await openDb();
      if (!db) return;
      await new Promise((resolve) => {
        try {
          const tx = db.transaction(storeName, 'readwrite');
          tx.objectStore(storeName).put(rec);
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
        } catch (e) { resolve(); }
      });
    }

    async function del(key) {
      const fullKey = makeFullKey(key);
      memFallback.delete(fullKey);
      const db = await openDb();
      if (!db) return;
      await new Promise((resolve) => {
        try {
          const tx = db.transaction(storeName, 'readwrite');
          tx.objectStore(storeName).delete(fullKey);
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
        } catch (e) { resolve(); }
      });
    }

    async function clearNamespace() {
      Array.from(memFallback.keys()).forEach((k) => {
        if (k.indexOf(namespace + ':') === 0) memFallback.delete(k);
      });
      const db = await openDb();
      if (!db) return;
      await new Promise((resolve) => {
        try {
          const tx = db.transaction(storeName, 'readwrite');
          const store = tx.objectStore(storeName);
          const idx = store.index('ns');
          const req = idx.openCursor(IDBKeyRange.only(namespace));
          req.onsuccess = (ev) => {
            const cursor = ev.target.result;
            if (cursor) {
              cursor.delete();
              cursor.continue();
            }
          };
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
        } catch (e) { resolve(); }
      });
    }

    async function clearMatching(predicate) {
      if (typeof predicate !== 'function') return;
      Array.from(memFallback.keys()).forEach((k) => {
        const prefix = namespace + ':';
        if (k.indexOf(prefix) !== 0) return;
        const idx = k.indexOf(':', prefix.length);
        const rawKey = idx !== -1 ? k.slice(idx + 1) : k;
        if (predicate(rawKey, k)) memFallback.delete(k);
      });
      const db = await openDb();
      if (!db) return;
      await new Promise((resolve) => {
        try {
          const tx = db.transaction(storeName, 'readwrite');
          const store = tx.objectStore(storeName);
          const idx = store.index('ns');
          const req = idx.openCursor(IDBKeyRange.only(namespace));
          req.onsuccess = (ev) => {
            const cursor = ev.target.result;
            if (cursor) {
              const fullKey = String((cursor.value && cursor.value.fullKey) || '');
              const prefix = namespace + ':';
              const sepIdx = fullKey.indexOf(':', prefix.length);
              const rawKey = sepIdx !== -1 ? fullKey.slice(sepIdx + 1) : fullKey;
              if (predicate(rawKey, fullKey)) {
                cursor.delete();
              }
              cursor.continue();
            }
          };
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
        } catch (e) { resolve(); }
      });
    }

    function setUserKey(nextUserKey) {
      userKey = String(nextUserKey || '').trim().toLowerCase();
    }

    function getUserKey() {
      return userKey;
    }

    return { get, set, delete: del, clearNamespace, clearMatching, setUserKey, getUserKey };
  }

  /**
   * Coalescing, per-domain serialized save queue with localStorage crash recovery.
   */
  function createSaveQueue(options) {
    const opts = options || {};
    const storageKey = String(opts.storageKey || 'gas_save_queue');
    const sendFn = opts.send;
    const onStatus = typeof opts.onStatus === 'function' ? opts.onStatus : function () {};
    const onSuccess = typeof opts.onSuccess === 'function' ? opts.onSuccess : function () {};
    const onError = typeof opts.onError === 'function' ? opts.onError : function () {};
    const debounceMs = Number(opts.debounceMs) >= 0 ? Number(opts.debounceMs) : 1200;
    const maxWaitMs = Number(opts.maxWaitMs) > 0 ? Number(opts.maxWaitMs) : 8000;

    let pending = {}; // { [domain]: { [itemKey]: { payload, rollback, enqueuedAt } } }
    const timers = {};
    const firstAt = {};
    const domainChains = {};

    function persist() {
      try {
        if (typeof localStorage === 'undefined') return;
        const hasAny = Object.keys(pending).some(d => Object.keys(pending[d] || {}).length > 0);
        if (!hasAny) {
          localStorage.removeItem(storageKey);
        } else {
          localStorage.setItem(storageKey, JSON.stringify(pending));
        }
      } catch (e) {}
    }

    function hasPending(optDomain) {
      if (optDomain) return Object.keys(pending[optDomain] || {}).length > 0;
      return Object.keys(pending).some(d => Object.keys(pending[d] || {}).length > 0);
    }

    function enqueue(domain, itemKey, payload, rollback) {
      if (!pending[domain]) pending[domain] = {};
      const existing = pending[domain][itemKey];
      pending[domain][itemKey] = {
        payload: Object.assign({}, existing ? existing.payload : {}, payload),
        rollback: existing ? existing.rollback : rollback,
        enqueuedAt: existing ? existing.enqueuedAt : Date.now()
      };
      persist();
      clearTimeout(timers[domain]);
      if (!firstAt[domain]) firstAt[domain] = Date.now();
      const waited = Date.now() - firstAt[domain];
      const delay = Math.max(0, Math.min(debounceMs, maxWaitMs - waited));
      timers[domain] = setTimeout(() => { flush(domain); }, delay);
    }

    function flush(optDomain) {
      const domains = optDomain ? [optDomain] : Object.keys(pending);
      return Promise.all(domains.map((domain) => {
        clearTimeout(timers[domain]);
        timers[domain] = null;
        firstAt[domain] = 0;
        const batch = pending[domain];
        if (!batch || Object.keys(batch).length === 0) return Promise.resolve();

        // Snapshot & remove from live pending map so new edits during RPC aren't lost
        const snapshot = batch;
        delete pending[domain];
        persist();
        onStatus('saving', domain);

        const run = async () => {
          let attempt = 0;
          const maxAttempts = 3;
          while (true) {
            try {
              const res = await sendFn(domain, snapshot);
              onSuccess(domain, res, snapshot);
              if (!hasPending()) onStatus('saved', domain);
              return res;
            } catch (err) {
              const msg = String((err && err.message) || err || '');
              const isPermanent = /conflict|unauthorized|forbidden|invalid|not found/i.test(msg);
              attempt++;
              if (isPermanent || attempt >= maxAttempts) {
                onError(domain, err, snapshot);
                onStatus('error', domain);
                return null;
              }
              await new Promise(r => setTimeout(r, 600 * attempt));
            }
          }
        };

        domainChains[domain] = (domainChains[domain] || Promise.resolve()).then(run, run);
        return domainChains[domain];
      }));
    }

    function replayPersisted() {
      try {
        if (typeof localStorage === 'undefined') return;
        const raw = localStorage.getItem(storageKey);
        if (!raw) return;
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          pending = parsed;
          if (hasPending()) flush();
        }
      } catch (e) {}
    }

    return { enqueue, flush, hasPending, replayPersisted };
  }

  /* ==========================================================================
     Dynamic Accent Token Engine (Open Color presets & custom hexes)
     ========================================================================== */
  const OPEN_COLORS = {
    gray:   ['#f8f9fa', '#f1f3f5', '#e9ecef', '#dee2e6', '#ced4da', '#adb5bd', '#868e96', '#495057', '#343a40', '#212529'],
    red:    ['#fff5f5', '#ffe3e3', '#ffc9c9', '#ffa8a8', '#ff8787', '#ff6b6b', '#fa5252', '#f03e3e', '#e03131', '#c92a2a'],
    pink:   ['#fff0f6', '#ffdeeb', '#fcc2d7', '#faa2c1', '#f783ac', '#f06595', '#e64980', '#d6336c', '#c2255c', '#a61e4d'],
    grape:  ['#f8f0fc', '#f3d9fa', '#eebefa', '#e599f7', '#da77f2', '#cc5de8', '#be4bdb', '#ae3ec9', '#9c36b5', '#862e9c'],
    violet: ['#f3f0ff', '#e5dbff', '#d0bfff', '#b197fc', '#9775fa', '#845ef7', '#7950f2', '#7048e8', '#6741d9', '#5f3dc4'],
    indigo: ['#edf2ff', '#dbe4ff', '#bac8ff', '#91a7ff', '#748ffc', '#5c7cfa', '#4c6ef5', '#4263eb', '#3b5bdb', '#364fc7'],
    blue:   ['#e7f5ff', '#d0ebff', '#a5d8ff', '#74c0fc', '#4dabf7', '#339af0', '#228be6', '#1c7ed6', '#1971c2', '#1864ab'],
    cyan:   ['#e3fafc', '#c5f6fa', '#99e9f2', '#66d9e8', '#3bc9db', '#22b8cf', '#15aabf', '#1098ad', '#0c8599', '#0b7285'],
    teal:   ['#e6fcf5', '#c3fae8', '#96f2d7', '#63e6be', '#38d9a9', '#20c997', '#12b886', '#0ca678', '#099268', '#087f5b'],
    green:  ['#ebfbee', '#d3f9d8', '#b2f2bb', '#8ce99a', '#69db7c', '#51cf66', '#40c057', '#37b24d', '#2f9e44', '#2b8a3e'],
    lime:   ['#f4fce3', '#e9fac8', '#d8f5a2', '#c0eb75', '#a9e34b', '#94d82d', '#82c91e', '#74b816', '#66a80f', '#5c940d'],
    yellow: ['#fff9db', '#fff3bf', '#ffec99', '#ffe066', '#ffd43b', '#fcc419', '#fab005', '#f59f00', '#f08c00', '#e67700'],
    orange: ['#fff4e6', '#ffe8cc', '#ffd8a8', '#ffc078', '#ffa94d', '#ff922b', '#fd7e14', '#f76707', '#e8590c', '#d9480f'],
    amber:  ['#fff4e6', '#ffe8cc', '#ffd8a8', '#ffc078', '#ffa94d', '#ff922b', '#e67700', '#d9480f', '#c96200', '#a64d00']
  };

  function _fwNormalizeHex(raw) {
    if (!raw || typeof raw !== 'string') return '#228be6';
    const lower = raw.trim().toLowerCase();
    if (OPEN_COLORS[lower]) return OPEN_COLORS[lower][6];
    let hex = lower.startsWith('#') ? lower.slice(1) : lower;
    if (hex.length === 3) hex = hex.split('').map(c => c + c).join('');
    return /^[0-9a-f]{6}$/.test(hex) ? `#${hex}` : '#228be6';
  }

  function _fwHexToRgb(hex) {
    const clean = _fwNormalizeHex(hex).slice(1);
    return {
      r: parseInt(clean.substring(0, 2), 16),
      g: parseInt(clean.substring(2, 4), 16),
      b: parseInt(clean.substring(4, 6), 16)
    };
  }

  function _fwRgbToHex(r, g, b) {
    const c = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
    return `#${c(r)}${c(g)}${c(b)}`;
  }

  function _fwMixHex(hex, baseRgb, ratio) {
    const { r, g, b } = _fwHexToRgb(hex);
    return `rgb(${Math.round(r * ratio + baseRgb[0] * (1 - ratio))}, ${Math.round(g * ratio + baseRgb[1] * (1 - ratio))}, ${Math.round(b * ratio + baseRgb[2] * (1 - ratio))})`;
  }

  function getContrastColor(hexColor) {
    const lum = _fwRelativeLuminance(hexColor);
    const whiteCr = 1.05 / (lum + 0.05);
    const darkLum = _fwRelativeLuminance('#0b0c0e');
    const darkCr = (lum + 0.05) / (darkLum + 0.05);
    return darkCr > whiteCr ? '#0b0c0e' : '#ffffff';
  }

  function _fwRelativeLuminance(hex) {
    const { r, g, b } = _fwHexToRgb(hex);
    const lin = (v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  }

  function _fwMutedAccent(hex, isDark) {
    const rgb = _fwHexToRgb(hex);
    const r = rgb.r / 255, g = rgb.g / 255, b = rgb.b / 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    let h = 0;
    const l = (max + min) / 2;
    if (max !== min) {
      const d = max - min;
      switch (max) {
        case r: h = (g - b) / d + (g < b ? 6 : 0); break;
        case g: h = (b - r) / d + 2; break;
        case b: h = (r - g) / d + 4; break;
      }
      h /= 6;
    }
    const targetS = 0.24;
    const targetL = isDark ? 0.70 : 0.42;
    const hue2rgb = (p, q, t) => {
      if (t < 0) t += 1;
      if (t > 1) t -= 1;
      if (t < 1 / 6) return p + (q - p) * 6 * t;
      if (t < 1 / 2) return q;
      if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
      return p;
    };
    const q = targetL < 0.5 ? targetL * (1 + targetS) : targetL + targetS - targetL * targetS;
    const p = 2 * targetL - q;
    return _fwRgbToHex(hue2rgb(p, q, h + 1 / 3) * 255, hue2rgb(p, q, h) * 255, hue2rgb(p, q, h - 1 / 3) * 255);
  }

  /**
   * Computes soft tinted-chrome tokens from an Open Color key or hex string.
   * Pass `opts.highContrast = true` to mirror `[data-contrast="high"]` inline.
   */
  function getThemeTokens(rawColor, isDark, opts) {
    const highContrast = Boolean(opts && opts.highContrast);
    if (rawColor === 'neutral') {
      if (highContrast) {
        return isDark ? {
          key: 'neutral', baseHex: '#f1f5f9', accentHex: '#f8fafc',
          titleColor: '#f8fafc', chromeBg: '#22252b', chromeBorder: '#6c757d',
          mutedAccent: '#cbd5e1', pillBg: 'rgba(255,255,255,0.16)', pillHoverBg: 'rgba(255,255,255,0.24)',
          pillText: '#ffffff', contrastColor: '#0f172a'
        } : {
          key: 'neutral', baseHex: '#1e293b', accentHex: '#0f172a',
          titleColor: '#0f172a', chromeBg: '#f1f5f9', chromeBorder: '#94a3b8',
          mutedAccent: '#475569', pillBg: 'rgba(15,23,42,0.10)', pillHoverBg: 'rgba(15,23,42,0.16)',
          pillText: '#0f172a', contrastColor: '#ffffff'
        };
      }
      return isDark ? {
        key: 'neutral', baseHex: '#dee2e6', accentHex: '#e9ecef',
        titleColor: '#f1f3f5', chromeBg: '#25262b', chromeBorder: '#373a40',
        mutedAccent: '#909296', pillBg: 'rgba(255,255,255,0.11)', pillHoverBg: 'rgba(255,255,255,0.18)',
        pillText: '#f8f9fa', contrastColor: '#1a1b1e'
      } : {
        key: 'neutral', baseHex: '#343a40', accentHex: '#212529',
        titleColor: '#212529', chromeBg: '#f8f9fa', chromeBorder: '#dee2e6',
        mutedAccent: '#5c636a', pillBg: 'rgba(33,37,41,0.08)', pillHoverBg: 'rgba(33,37,41,0.14)',
        pillText: '#212529', contrastColor: '#ffffff'
      };
    }
    const lower = String(rawColor || 'blue').trim().toLowerCase();
    let baseHex = _fwNormalizeHex(rawColor);
    if (isDark && _fwRelativeLuminance(baseHex) < 0.08) {
      const darkRgb = _fwHexToRgb(baseHex);
      baseHex = _fwRgbToHex(
        darkRgb.r + (255 - darkRgb.r) * 0.36,
        darkRgb.g + (255 - darkRgb.g) * 0.36,
        darkRgb.b + (255 - darkRgb.b) * 0.36
      );
    }
    const { r, g, b } = _fwHexToRgb(baseHex);
    const isBrightHue = lower === 'yellow' || lower === 'lime';
    let accentHex, titleColor, pillText, chromeBg, chromeBorder, pillBg, pillHoverBg, mutedAccent;

    if (highContrast) {
      const filledFactor = isDark ? 0.82 : 0.66;
      accentHex = (isBrightHue && !isDark)
        ? baseHex
        : _fwRgbToHex(r * filledFactor, g * filledFactor, b * filledFactor);
      titleColor = isDark
        ? _fwRgbToHex(r * 0.50 + 255 * 0.50, g * 0.50 + 255 * 0.50, b * 0.50 + 255 * 0.50)
        : _fwRgbToHex(r * (isBrightHue ? 0.48 : 0.56), g * (isBrightHue ? 0.48 : 0.56), b * (isBrightHue ? 0.48 : 0.56));
      pillText = isDark
        ? _fwRgbToHex(r * 0.48 + 255 * 0.52, g * 0.48 + 255 * 0.52, b * 0.48 + 255 * 0.52)
        : _fwRgbToHex(r * (isBrightHue ? 0.45 : 0.52), g * (isBrightHue ? 0.45 : 0.52), b * (isBrightHue ? 0.45 : 0.52));
      chromeBg = isDark ? _fwMixHex(baseHex, [20, 21, 23], 0.18) : _fwMixHex(baseHex, [255, 255, 255], 0.10);
      chromeBorder = isDark ? _fwMixHex(baseHex, [148, 163, 184], 0.52) : _fwMixHex(baseHex, [148, 163, 184], 0.45);
      pillBg = `rgba(${r}, ${g}, ${b}, ${isDark ? 0.24 : 0.14})`;
      pillHoverBg = `rgba(${r}, ${g}, ${b}, ${isDark ? 0.34 : 0.24})`;
      mutedAccent = isDark
        ? _fwMixHex(baseHex, [206, 212, 218], 0.26)
        : _fwMixHex(baseHex, [51, 65, 85], 0.28);
    } else {
      const filledFactor = isDark ? 0.82 : 0.68;
      accentHex = (isBrightHue && !isDark)
        ? baseHex
        : _fwRgbToHex(r * filledFactor, g * filledFactor, b * filledFactor);
      titleColor = isDark
        ? _fwRgbToHex(r * 0.64 + 255 * 0.36, g * 0.64 + 255 * 0.36, b * 0.64 + 255 * 0.36)
        : _fwRgbToHex(r * (isBrightHue ? 0.52 : 0.62), g * (isBrightHue ? 0.52 : 0.62), b * (isBrightHue ? 0.52 : 0.62));
      pillText = isDark
        ? _fwRgbToHex(r * 0.62 + 255 * 0.38, g * 0.62 + 255 * 0.38, b * 0.62 + 255 * 0.38)
        : _fwRgbToHex(r * (isBrightHue ? 0.50 : 0.60), g * (isBrightHue ? 0.50 : 0.60), b * (isBrightHue ? 0.50 : 0.60));
      chromeBg = isDark ? _fwMixHex(baseHex, [26, 27, 30], 0.14) : _fwMixHex(baseHex, [255, 255, 255], 0.08);
      chromeBorder = isDark ? _fwMixHex(baseHex, [26, 27, 30], 0.30) : _fwMixHex(baseHex, [255, 255, 255], 0.30);
      pillBg = `rgba(${r}, ${g}, ${b}, ${isDark ? 0.18 : 0.12})`;
      pillHoverBg = `rgba(${r}, ${g}, ${b}, ${isDark ? 0.28 : 0.20})`;
      mutedAccent = isDark
        ? _fwMixHex(baseHex, [193, 194, 197], 0.24)
        : _fwMixHex(baseHex, [73, 80, 87], 0.24);
    }

    return {
      key: OPEN_COLORS[lower] ? lower : baseHex,
      baseHex: baseHex,
      accentHex: accentHex,
      titleColor: titleColor,
      chromeBg: chromeBg,
      chromeBorder: chromeBorder,
      mutedAccent: mutedAccent,
      pillBg: pillBg,
      pillHoverBg: pillHoverBg,
      pillText: pillText,
      contrastColor: getContrastColor(accentHex)
    };
  }

  /**
   * Applies an accent key (`'blue'`, `'teal'`, `'navy'`, `'neutral'`, or `'#hex'`)
   * onto `:root` or any scoped modal/card element.
   */
  function applyAccentTheme(el, colorOrNeutral, isDark, opts) {
    if (!el || !el.style) return null;
    const highContrast = Boolean(opts && opts.highContrast);
    if (colorOrNeutral === 'neutral') {
      el.setAttribute('data-theme-mode', 'neutral');
      el.removeAttribute('data-accent');
      ['--accent', '--accent-base', '--accent-filled', '--primary', '--primary-soft', '--primary-border', '--primary-text', '--accent-contrast', '--accent-contrast-dark', '--title-color', '--chrome-bg', '--chrome-border', '--muted-accent', '--pill-bg', '--pill-hover-bg', '--pill-text', '--btn-contrast'].forEach(p => el.style.removeProperty(p));
      return getThemeTokens('neutral', Boolean(isDark), { highContrast });
    }
    el.removeAttribute('data-theme-mode');
    const tokens = getThemeTokens(colorOrNeutral, Boolean(isDark), { highContrast });
    if (OPEN_COLORS[tokens.key]) el.setAttribute('data-accent', tokens.key);
    else el.removeAttribute('data-accent');
    el.style.setProperty('--accent', tokens.baseHex);
    el.style.setProperty('--accent-base', tokens.baseHex);
    el.style.setProperty('--accent-filled', tokens.accentHex);
    el.style.setProperty('--primary', tokens.accentHex);
    el.style.setProperty('--primary-soft', tokens.pillBg);
    el.style.setProperty('--primary-border', tokens.chromeBorder);
    el.style.setProperty('--primary-text', tokens.pillText);
    el.style.setProperty('--title-color', tokens.titleColor);
    el.style.setProperty('--chrome-bg', tokens.chromeBg);
    el.style.setProperty('--chrome-border', tokens.chromeBorder);
    el.style.setProperty('--pill-bg', tokens.pillBg);
    el.style.setProperty('--pill-hover-bg', tokens.pillHoverBg);
    el.style.setProperty('--pill-text', tokens.pillText);
    el.style.setProperty('--accent-contrast', getContrastColor(getThemeTokens(colorOrNeutral, false, { highContrast }).accentHex));
    el.style.setProperty('--accent-contrast-dark', getContrastColor(getThemeTokens(colorOrNeutral, true, { highContrast }).accentHex));
    el.style.setProperty('--muted-accent', tokens.mutedAccent);
    el.style.setProperty('--btn-contrast', tokens.contrastColor);
    return tokens;
  }

  /**
   * Manages Light / Dark / Auto mode + active accent color + density + contrast + button shape
   * with localStorage persistence and live OS `prefers-color-scheme` / `prefers-contrast` handling.
   */
  function createThemeController(options) {
    const opts = options || {};
    const storageKey = String(opts.storageKey || 'fw_theme_prefs');
    const onChange = typeof opts.onChange === 'function' ? opts.onChange : function () {};
    let state = {
      scheme: opts.defaultScheme || 'auto', // 'light' | 'dark' | 'auto'
      accent: opts.defaultAccent || 'blue',
      density: opts.defaultDensity || 'comfortable', // 'comfortable' | 'compact'
      contrast: opts.defaultContrast || 'standard', // 'standard' | 'high' | 'auto'
      shape: opts.defaultShape || 'pill' // 'pill' | 'crisp'
    };

    try {
      if (typeof localStorage !== 'undefined') {
        const saved = JSON.parse(localStorage.getItem(storageKey) || 'null');
        if (saved && typeof saved === 'object') {
          if (['light', 'dark', 'auto'].includes(saved.scheme)) state.scheme = saved.scheme;
          if (saved.accent) state.accent = String(saved.accent);
          if (['comfortable', 'compact'].includes(saved.density)) state.density = saved.density;
          if (['standard', 'high', 'auto'].includes(saved.contrast)) state.contrast = saved.contrast;
          if (['pill', 'crisp'].includes(saved.shape)) state.shape = saved.shape;
        }
      }
    } catch (e) {}

    const mediaQuery = (typeof window !== 'undefined' && typeof window.matchMedia === 'function')
      ? window.matchMedia('(prefers-color-scheme: dark)')
      : null;
    const contrastQuery = (typeof window !== 'undefined' && typeof window.matchMedia === 'function')
      ? window.matchMedia('(prefers-contrast: more)')
      : null;

    function isDarkResolved() {
      if (state.scheme === 'dark') return true;
      if (state.scheme === 'light') return false;
      return Boolean(mediaQuery && mediaQuery.matches);
    }

    function isHighContrastResolved() {
      if (state.contrast === 'high') return true;
      if (state.contrast === 'standard') return false;
      return Boolean(contrastQuery && contrastQuery.matches);
    }

    function apply() {
      if (typeof document === 'undefined') return state;
      const root = document.documentElement;
      if (state.scheme === 'auto') root.removeAttribute('data-theme');
      else root.setAttribute('data-theme', state.scheme);
      if (state.density === 'compact') root.setAttribute('data-density', 'compact');
      else root.removeAttribute('data-density');
      if (state.contrast === 'auto') root.removeAttribute('data-contrast');
      else root.setAttribute('data-contrast', state.contrast);
      if (state.shape === 'crisp') root.setAttribute('data-shape', 'crisp');
      else root.removeAttribute('data-shape');
      const highContrast = isHighContrastResolved();
      const tokens = applyAccentTheme(root, state.accent, isDarkResolved(), { highContrast });
      onChange(Object.assign({}, state, { isDark: isDarkResolved(), isHighContrast: highContrast, tokens: tokens }));
      return state;
    }

    function persist() {
      try {
        if (typeof localStorage !== 'undefined') localStorage.setItem(storageKey, JSON.stringify(state));
      } catch (e) {}
    }

    if (mediaQuery && typeof mediaQuery.addEventListener === 'function') {
      mediaQuery.addEventListener('change', () => {
        if (state.scheme === 'auto') apply();
      });
    }
    if (contrastQuery && typeof contrastQuery.addEventListener === 'function') {
      contrastQuery.addEventListener('change', () => {
        if (state.contrast === 'auto') apply();
      });
    }

    return {
      getState: () => Object.assign({}, state, { isDark: isDarkResolved(), isHighContrast: isHighContrastResolved() }),
      setScheme(scheme) {
        if (!['light', 'dark', 'auto'].includes(scheme)) return;
        state.scheme = scheme;
        persist();
        apply();
      },
      setAccent(accent) {
        state.accent = String(accent || 'blue');
        persist();
        apply();
      },
      setDensity(density) {
        state.density = density === 'compact' ? 'compact' : 'comfortable';
        persist();
        apply();
      },
      setContrast(contrast) {
        if (!['standard', 'high', 'auto'].includes(contrast)) return;
        state.contrast = contrast;
        persist();
        apply();
      },
      setShape(shape) {
        state.shape = shape === 'crisp' ? 'crisp' : 'pill';
        persist();
        apply();
      },
      apply
    };
  }

  /**
   * Pure vanilla JS vertical drag-and-drop & keyboard reorderable list
   * with zero dependencies.
   * Expects `.fw-sortable-item` children with `.fw-drag-handle` triggers.
   */
  function initPointerSortable(listEl, options) {
    if (!listEl || typeof document === 'undefined') return () => {};
    const opts = options || {};
    const itemSel = opts.itemSelector || '.fw-sortable-item';
    const handleSel = opts.handleSelector || '.fw-drag-handle';
    const onReorder = typeof opts.onReorder === 'function' ? opts.onReorder : function () {};

    function getItems() {
      return Array.from(listEl.querySelectorAll(`:scope > ${itemSel}`));
    }

    function onPointerDown(e) {
      const handle = e.target.closest(handleSel);
      if (!handle || !listEl.contains(handle)) return;
      if (e.button !== undefined && e.button !== 0 && e.pointerType === 'mouse') return;
      const items = getItems();
      const dragged = handle.closest(itemSel);
      const startIndex = items.indexOf(dragged);
      if (startIndex === -1 || items.length < 2) return;

      e.preventDefault();
      if (handle.setPointerCapture && e.pointerId !== undefined) {
        try { handle.setPointerCapture(e.pointerId); } catch (err) {}
      }

      const startY = e.clientY;
      const rects = items.map(el => el.getBoundingClientRect());
      const draggedHeight = rects[startIndex].height;
      const gap = rects.length > 1 ? Math.max(0, rects[1].top - rects[0].bottom) : 8;
      const shiftPx = draggedHeight + gap;
      let targetIndex = startIndex;

      dragged.classList.add('is-dragging');

      function updateTransforms(deltaY) {
        dragged.style.transform = `translate3d(0, ${deltaY}px, 0)`;
        const centerY = rects[startIndex].top + draggedHeight / 2 + deltaY;
        let nextIndex = startIndex;
        for (let i = 0; i < rects.length; i++) {
          if (i === startIndex) continue;
          const mid = rects[i].top + rects[i].height / 2;
          if (startIndex < i && centerY > mid) nextIndex = Math.max(nextIndex, i);
          if (startIndex > i && centerY < mid) nextIndex = Math.min(nextIndex, i);
        }
        targetIndex = nextIndex;
        items.forEach((el, idx) => {
          if (idx === startIndex) return;
          if (startIndex < targetIndex && idx > startIndex && idx <= targetIndex) {
            el.style.transform = `translate3d(0, ${-shiftPx}px, 0)`;
          } else if (startIndex > targetIndex && idx >= targetIndex && idx < startIndex) {
            el.style.transform = `translate3d(0, ${shiftPx}px, 0)`;
          } else {
            el.style.transform = '';
          }
        });
      }

      function onMove(ev) {
        updateTransforms(ev.clientY - startY);
      }

      function onFinish() {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onFinish);
        window.removeEventListener('pointercancel', onFinish);
        items.forEach(el => {
          el.style.transition = 'none';
          el.classList.remove('is-dragging');
          el.style.transform = '';
        });
        if (targetIndex !== startIndex) {
          if (targetIndex > startIndex) {
            listEl.insertBefore(dragged, items[targetIndex].nextSibling);
          } else {
            listEl.insertBefore(dragged, items[targetIndex]);
          }
        }
        // Commit cleared transforms + new DOM order immediately without post-drop slide
        void listEl.offsetHeight;
        items.forEach(el => {
          el.style.transition = '';
        });
        if (targetIndex !== startIndex) {
          onReorder(startIndex, targetIndex, getItems());
        }
      }

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onFinish);
      window.addEventListener('pointercancel', onFinish);
    }

    function onKeyDown(e) {
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
      const handle = e.target.closest(handleSel);
      if (!handle || !listEl.contains(handle)) return;
      const items = getItems();
      const item = handle.closest(itemSel);
      const idx = items.indexOf(item);
      if (idx === -1) return;
      const target = e.key === 'ArrowUp' ? idx - 1 : idx + 1;
      if (target < 0 || target >= items.length) return;
      e.preventDefault();
      if (target > idx) listEl.insertBefore(item, items[target].nextSibling);
      else listEl.insertBefore(item, items[target]);
      handle.focus();
      onReorder(idx, target, getItems());
    }

    listEl.addEventListener('pointerdown', onPointerDown);
    listEl.addEventListener('keydown', onKeyDown);
    return () => {
      listEl.removeEventListener('pointerdown', onPointerDown);
      listEl.removeEventListener('keydown', onKeyDown);
    };
  }

  /* ==========================================================================
     Standard Component Controllers (Zero-Dependency Vanilla JS)
     ========================================================================== */

  /**
   * 1. Collapsible Sidebar Groups & Nested Sub-Navs
   *    (`.nav-group-toggle`, `.nav-group-collapse`, `.sidebar-subnav-collapse`).
   * Features:
   *   - LRU max-open group cap (`maxOpen`, default `2`; pass `Infinity` to disable)
   *   - Optional `localStorage` persistence (`storageKey`)
   *   - Hover-to-expand group headers (`hoverOpenDelayMs`, default `500`; `0` to disable)
   *   - Collapsible nested sub-navs with hover-peek (`subNavHoverDelayMs`, `subNavCloseDelayMs`)
   *   - Auto-expands the group containing `.sidebar-item.active`
   *   - Optional `inheritSectionAccent` (+ optional `themeController` / `onActiveSectionChange`)
   *     to tint the workspace accent from the active section's `data-nav-accent` / `--nav-accent`
   *   - Skips non-collapsible groups (plain `.nav-group-label` without `.nav-group-toggle`)
   */
  function initSidebarGroups(root, options) {
    if (typeof document === 'undefined') return null;
    const opts = options || {};
    const scope = (root && typeof root.querySelectorAll === 'function') ? root : document;
    const maxOpen = opts.maxOpen != null ? Math.max(1, Number(opts.maxOpen)) : 2;
    const storageKey = opts.storageKey ? String(opts.storageKey) : '';
    const hoverOpenDelayMs = Math.max(0, opts.hoverOpenDelayMs != null ? Number(opts.hoverOpenDelayMs) : 500);
    const subNavHoverDelayMs = Math.max(0, opts.subNavHoverDelayMs != null ? Number(opts.subNavHoverDelayMs) : 500);
    const subNavCloseDelayMs = Math.max(0, opts.subNavCloseDelayMs != null ? Number(opts.subNavCloseDelayMs) : 180);
    const inheritSectionAccent = Boolean(opts.inheritSectionAccent);
    const themeController = opts.themeController || null;
    const onActiveSectionChange = typeof opts.onActiveSectionChange === 'function' ? opts.onActiveSectionChange : null;

    const groups = [];
    const groupByKey = new Map();
    const openOrder = [];
    let hoverTimer = null;

    function getSidebarEl(el) {
      return el && typeof el.closest === 'function' ? el.closest('.app-sidebar') : null;
    }
    function isRailCollapsed(el) {
      const sb = getSidebarEl(el);
      return Boolean(sb && sb.classList.contains('collapsed'));
    }

    function readStorage() {
      if (!storageKey || typeof localStorage === 'undefined') return null;
      try {
        const raw = localStorage.getItem(storageKey);
        return raw ? JSON.parse(raw) : null;
      } catch (e) {
        return null;
      }
    }
    function persist() {
      if (!storageKey || typeof localStorage === 'undefined') return;
      try {
        const map = {};
        groups.forEach(g => { map[g.key] = !g.open; });
        localStorage.setItem(storageKey, JSON.stringify(map));
      } catch (e) {}
    }

    function applyGroupState(g, isOpen) {
      g.open = Boolean(isOpen);
      g.btn.setAttribute('aria-expanded', String(g.open));
      if (g.collapse) {
        g.collapse.classList.toggle('is-open', g.open);
        g.collapse.inert = !g.open;
      }
    }

    function openGroup(key, shouldPersist) {
      const target = groupByKey.get(key);
      if (!target) return;
      const idx = openOrder.indexOf(key);
      if (idx !== -1) openOrder.splice(idx, 1);
      openOrder.push(key);
      applyGroupState(target, true);

      if (Number.isFinite(maxOpen)) {
        while (openOrder.length > maxOpen) {
          const oldestKey = openOrder.shift();
          const oldest = groupByKey.get(oldestKey);
          if (oldest && oldest !== target) applyGroupState(oldest, false);
        }
      }
      if (shouldPersist !== false) persist();
    }

    function closeGroup(key, shouldPersist) {
      const target = groupByKey.get(key);
      if (!target) return;
      const idx = openOrder.indexOf(key);
      if (idx !== -1) openOrder.splice(idx, 1);
      applyGroupState(target, false);
      if (shouldPersist !== false) persist();
    }

    function toggleGroup(key) {
      clearTimeout(hoverTimer);
      const target = groupByKey.get(key);
      if (!target) return;
      if (target.open) closeGroup(key, true);
      else openGroup(key, true);
    }

    const stored = readStorage();
    scope.querySelectorAll('.nav-group-toggle').forEach((btn, idx) => {
      if (btn.dataset && btn.dataset.fwNavGroupBound === '1') return;
      if (btn.dataset) btn.dataset.fwNavGroupBound = '1';
      const section = btn.closest('.nav-group-section');
      const collapse = section ? section.querySelector('.nav-group-collapse') : btn.nextElementSibling;
      const key = (section && section.dataset && section.dataset.navGroup)
        || (btn.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase()
        || `group-${idx}`;
      const defaultOpen = btn.getAttribute('aria-expanded') !== 'false';
      const initialOpen = stored && Object.prototype.hasOwnProperty.call(stored, key)
        ? !stored[key]
        : defaultOpen;
      const rec = { key, btn, section, collapse, open: initialOpen };
      groups.push(rec);
      groupByKey.set(key, rec);
      applyGroupState(rec, initialOpen);
      if (initialOpen) openOrder.push(key);

      btn.addEventListener('click', () => toggleGroup(key));
      if (hoverOpenDelayMs > 0) {
        btn.addEventListener('pointerenter', (e) => {
          if (e.pointerType === 'touch') return;
          clearTimeout(hoverTimer);
          if (isRailCollapsed(btn) || rec.open) return;
          hoverTimer = setTimeout(() => {
            if (!isRailCollapsed(btn) && !rec.open) openGroup(key, true);
          }, hoverOpenDelayMs);
        });
        btn.addEventListener('pointerleave', () => clearTimeout(hoverTimer));
      }
    });

    // Enforce maxOpen cap on initial/restored state
    if (Number.isFinite(maxOpen)) {
      while (openOrder.length > maxOpen) {
        const dropKey = openOrder.pop();
        const drop = groupByKey.get(dropKey);
        if (drop) applyGroupState(drop, false);
      }
    }

    // Collapsible nested sub-navs (`.sidebar-subnav-collapse`) + hover-peek
    const subEntries = [];
    let hoverSubKey = null;
    let subOpenTimer = null;
    let subCloseTimer = null;

    function syncSubNavs() {
      subEntries.forEach(entry => {
        const active = entry.itemBtn.classList.contains('active');
        const show = active || hoverSubKey === entry.key;
        entry.subWrap.classList.toggle('is-open', show);
        entry.subWrap.inert = !show;
      });
    }

    scope.querySelectorAll('.sidebar-subnav-collapse').forEach((subWrap, idx) => {
      if (subWrap.dataset && subWrap.dataset.fwSubNavBound === '1') return;
      if (subWrap.dataset) subWrap.dataset.fwSubNavBound = '1';
      const itemBtn = subWrap.previousElementSibling;
      if (!itemBtn || !itemBtn.classList || !itemBtn.classList.contains('sidebar-item')) return;
      const key = (itemBtn.dataset && itemBtn.dataset.view) || `sub-${idx}`;
      const entry = { key, itemBtn, subWrap };
      subEntries.push(entry);

      if (subNavHoverDelayMs > 0) {
        itemBtn.addEventListener('pointerenter', (e) => {
          if (e.pointerType === 'touch') return;
          clearTimeout(subOpenTimer);
          if (isRailCollapsed(itemBtn) || itemBtn.classList.contains('active')) return;
          if (hoverSubKey === key) {
            clearTimeout(subCloseTimer);
            return;
          }
          subOpenTimer = setTimeout(() => {
            if (!isRailCollapsed(itemBtn) && !itemBtn.classList.contains('active')) {
              hoverSubKey = key;
              syncSubNavs();
            }
          }, subNavHoverDelayMs);
        });
        const onKeep = () => {
          if (hoverSubKey === key) clearTimeout(subCloseTimer);
        };
        const onLeave = () => {
          clearTimeout(subOpenTimer);
          if (hoverSubKey === key) {
            clearTimeout(subCloseTimer);
            subCloseTimer = setTimeout(() => {
              if (hoverSubKey === key) {
                hoverSubKey = null;
                syncSubNavs();
              }
            }, subNavCloseDelayMs);
          }
        };
        itemBtn.addEventListener('pointerleave', onLeave);
        subWrap.addEventListener('pointerenter', onKeep);
        subWrap.addEventListener('pointerleave', onLeave);
      }
      subWrap.addEventListener('click', () => {
        clearTimeout(subOpenTimer);
        clearTimeout(subCloseTimer);
        hoverSubKey = null;
        syncSubNavs();
      });
    });
    syncSubNavs();

    let lastActiveSectionKey = '';

    function applySectionAccent(sec, secKey) {
      if (!sec) return;
      const accent = sec.getAttribute('data-nav-accent')
        || (sec.style && sec.style.getPropertyValue ? sec.style.getPropertyValue('--nav-accent').trim() : '');
      if (!accent) return;
      if (inheritSectionAccent) {
        if (themeController && typeof themeController.setAccent === 'function') {
          themeController.setAccent(accent);
        } else if (document.documentElement) {
          if (/^#/.test(accent)) {
            document.documentElement.removeAttribute('data-accent');
            document.documentElement.style.setProperty('--accent', accent);
          } else {
            document.documentElement.setAttribute('data-accent', accent);
          }
        }
      }
      if (onActiveSectionChange) onActiveSectionChange(accent, secKey, sec);
    }

    function ensureActiveExpanded() {
      const activeBtn = scope.querySelector('.sidebar-item.active');
      if (activeBtn) {
        const sec = activeBtn.closest('.nav-group-section');
        const g = groups.find(item => item.section === sec);
        if (g && !g.open) openGroup(g.key, false);
        const secKey = (g && g.key) || (sec && sec.dataset && sec.dataset.navGroup) || '';
        if (sec && secKey !== lastActiveSectionKey) {
          lastActiveSectionKey = secKey;
          applySectionAccent(sec, secKey);
        }
      }
      syncSubNavs();
    }

    ensureActiveExpanded();

    const mo = typeof MutationObserver !== 'undefined' && scope.nodeType === 1
      ? new MutationObserver(ensureActiveExpanded)
      : null;
    if (mo) mo.observe(scope, { subtree: true, attributes: true, attributeFilter: ['class'] });

    return {
      openGroup,
      closeGroup,
      toggleGroup,
      ensureActiveExpanded,
      destroy: () => {
        clearTimeout(hoverTimer);
        clearTimeout(subOpenTimer);
        clearTimeout(subCloseTimer);
        if (mo) mo.disconnect();
      }
    };
  }

  /**
   * 2. Native `<details>` Accordions (`[data-toggle-all]` Expand/Collapse All + exclusive fallback).
   */
  function initAccordions(root) {
    if (typeof document === 'undefined') return;
    const scope = (root && typeof root.querySelectorAll === 'function') ? root : document;

    function syncToggleButton(accordion) {
      const btn = accordion.querySelector(':scope > [data-toggle-all], :scope > * > [data-toggle-all]');
      if (!btn) return;
      const items = accordion.querySelectorAll('details.fw-accordion-item');
      const allOpen = items.length > 0 && Array.prototype.every.call(items, d => d.open);
      btn.setAttribute('aria-expanded', String(allOpen));
    }

    scope.querySelectorAll('.fw-accordion').forEach(acc => {
      if (acc.dataset && acc.dataset.fwAccBound === '1') return;
      if (acc.dataset) acc.dataset.fwAccBound = '1';
      syncToggleButton(acc);

      const toggleAll = acc.querySelector('[data-toggle-all]');
      if (toggleAll) {
        toggleAll.addEventListener('click', () => {
          const expand = toggleAll.getAttribute('aria-expanded') !== 'true';
          acc.querySelectorAll('details.fw-accordion-item').forEach(d => { d.open = expand; });
          toggleAll.setAttribute('aria-expanded', String(expand));
        });
      }

      acc.addEventListener('toggle', (ev) => {
        const details = ev.target;
        if (!(details instanceof HTMLElement) || details.tagName !== 'DETAILS') return;
        if (details.open && details.hasAttribute('name') && typeof HTMLDetailsElement !== 'undefined' && !Object.hasOwn(HTMLDetailsElement.prototype, 'name')) {
          const name = details.getAttribute('name');
          acc.querySelectorAll(`details[name="${name}"]`).forEach(other => {
            if (other !== details) other.open = false;
          });
        }
        syncToggleButton(acc);
      }, { capture: true });
    });
  }

  /**
   * 3. Accessible Tooltips & Toggletips (`popover="hint"` + `interestfor` fallback).
   * Wires `role="tooltip"`, `aria-describedby` / `aria-labelledby` / `aria-expanded`,
   * switches toggletips to `popover="auto"` when `hint` is unsupported, and provides
   * zero-CDN hover/focus/Escape behavior when `interestForElement` is absent.
   */
  function initTooltips(root) {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    const scope = (root && typeof root.querySelectorAll === 'function') ? root : document;
    const probe = document.createElement('div');
    probe.popover = 'hint';
    const supportsHint = probe.popover === 'hint';
    const supportsInterest = (typeof HTMLButtonElement !== 'undefined') && ('interestForElement' in HTMLButtonElement.prototype);
    const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();

    if (!supportsHint && !document.documentElement.dataset.fwHintFallback) {
      document.documentElement.dataset.fwHintFallback = '1';
      document.addEventListener('beforetoggle', (ev) => {
        const t = ev.target;
        if (!t || !t.id || ev.newState !== 'open') return;
        if (t.getAttribute('popover') === 'hint' && document.querySelector(`[popovertarget="${t.id}"]`)) {
          t.popover = 'auto';
        }
      }, true);
    }

    const ownedTriggersByTip = new Map();
    scope.querySelectorAll('[interestfor]').forEach(trigger => {
      if (trigger.dataset && trigger.dataset.fwTipBound === '1') return;
      if (trigger.dataset) trigger.dataset.fwTipBound = '1';
      const tipId = trigger.getAttribute('interestfor');
      const tip = tipId ? document.getElementById(tipId) : null;
      if (!tip || tip.getAttribute('popover') !== 'hint') return;

      const tipText = norm(tip.textContent);
      const labelledBy = trigger.getAttribute('aria-labelledby');
      const triggerName = norm(
        (labelledBy && document.getElementById(labelledBy) ? document.getElementById(labelledBy).textContent : '') ||
        trigger.getAttribute('aria-label') ||
        trigger.textContent ||
        trigger.getAttribute('title')
      );

      if (tipText && tipText !== triggerName) {
        if (!tip.hasAttribute('role')) tip.setAttribute('role', 'tooltip');
        const isInvoker = trigger.getAttribute('popovertarget') === tipId || trigger.getAttribute('commandfor') === tipId;
        if (!triggerName) {
          if (!trigger.hasAttribute('aria-labelledby')) trigger.setAttribute('aria-labelledby', tipId);
        } else if (isInvoker) {
          if (!trigger.hasAttribute('aria-expanded')) {
            trigger.setAttribute('aria-expanded', tip.matches(':popover-open') ? 'true' : 'false');
            const list = ownedTriggersByTip.get(tipId) || [];
            list.push(trigger);
            ownedTriggersByTip.set(tipId, list);
          }
        } else if (!trigger.hasAttribute('aria-describedby')) {
          trigger.setAttribute('aria-describedby', tipId);
        }
      }

      if (!tip.dataset.fwTipToggleBound) {
        tip.dataset.fwTipToggleBound = '1';
        tip.addEventListener('toggle', (ev) => {
          const isOpen = ev.newState === 'open';
          (ownedTriggersByTip.get(tipId) || []).forEach(el => el.setAttribute('aria-expanded', String(isOpen)));
          if (isOpen && (!window.CSS || !window.CSS.supports('position-area', 'block-start'))) {
            requestAnimationFrame(() => positionAnchoredPopover(trigger, tip, { align: 'start', gap: 8 }));
          }
        });
      }

      if (!supportsInterest && typeof tip.showPopover === 'function') {
        let hideTimer = null;
        const show = () => {
          clearTimeout(hideTimer);
          if (!tip.matches(':popover-open')) {
            try { tip.showPopover({ source: trigger }); } catch (e) { try { tip.showPopover(); } catch (err) {} }
          }
        };
        const scheduleHide = () => {
          clearTimeout(hideTimer);
          hideTimer = setTimeout(() => {
            if (tip.matches(':popover-open') && !tip.matches(':hover') && document.activeElement !== trigger) {
              try { tip.hidePopover(); } catch (e) {}
            }
          }, 120);
        };
        trigger.addEventListener('pointerenter', show);
        trigger.addEventListener('pointerleave', scheduleHide);
        trigger.addEventListener('focus', show);
        trigger.addEventListener('blur', scheduleHide);
        tip.addEventListener('pointerenter', () => clearTimeout(hideTimer));
        tip.addEventListener('pointerleave', scheduleHide);
        trigger.addEventListener('keydown', (e) => {
          if (e.key === 'Escape' && tip.matches(':popover-open')) {
            try { tip.hidePopover(); } catch (err) {}
          }
        });
      }
    });
  }

  /**
   * 4. Scrollable Accessible Tabs (`.fw-tabs`) with `hidden="until-found"`,
   * `beforematch` sync, roving arrow keys, and scroll fade fallback.
   */
  function initTabs(root, options) {
    if (typeof document === 'undefined') return;
    const opts = options || {};
    const onChange = typeof opts.onChange === 'function' ? opts.onChange : null;
    const scope = (root && typeof root.querySelectorAll === 'function') ? root : document;

    scope.querySelectorAll('.fw-tabs').forEach(group => {
      if (group.dataset && group.dataset.fwTabsBound === '1') return;
      if (group.dataset) group.dataset.fwTabsBound = '1';
      const tablist = group.querySelector('.fw-tablist');
      if (!tablist) return;
      if (!tablist.hasAttribute('role')) tablist.setAttribute('role', 'tablist');
      const tabs = Array.from(tablist.querySelectorAll('.fw-tab'));
      const panels = Array.from(group.querySelectorAll(':scope > [role="tabpanel"]'));

      function selectTab(targetTab, focusTab) {
        tabs.forEach((tab, idx) => {
          const isSelected = tab === targetTab;
          tab.setAttribute('aria-selected', String(isSelected));
          tab.setAttribute('tabindex', isSelected ? '0' : '-1');
          tab.toggleAttribute('focusgroupstart', isSelected);
          const panel = panels[idx] || (tab.id ? group.querySelector(`[role="tabpanel"][aria-labelledby="${tab.id}"]`) : null);
          if (panel) {
            if (isSelected) {
              panel.hidden = false;
              panel.setAttribute('tabindex', '0');
            } else {
              panel.hidden = 'until-found';
              panel.removeAttribute('tabindex');
            }
          }
        });
        if (focusTab && typeof targetTab.focus === 'function') targetTab.focus();
        if (typeof targetTab.scrollIntoView === 'function') {
          try { targetTab.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (e) {}
        }
        if (onChange) onChange(targetTab, tabs.indexOf(targetTab), group);
      }

      tabs.forEach((tab, idx) => {
        tab.setAttribute('role', 'tab');
        if (!tab.hasAttribute('aria-selected')) tab.setAttribute('aria-selected', idx === 0 ? 'true' : 'false');
        tab.setAttribute('tabindex', tab.getAttribute('aria-selected') === 'true' ? '0' : '-1');
        tab.addEventListener('click', () => selectTab(tab, false));
        tab.addEventListener('keydown', (e) => {
          let nextIdx = -1;
          if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabs.length;
          else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabs.length) % tabs.length;
          else if (e.key === 'Home') nextIdx = 0;
          else if (e.key === 'End') nextIdx = tabs.length - 1;
          if (nextIdx !== -1) {
            e.preventDefault();
            selectTab(tabs[nextIdx], true);
          }
        });
      });

      panels.forEach((panel, idx) => {
        panel.addEventListener('beforematch', () => {
          const matching = tabs.find(t => t.id && panel.getAttribute('aria-labelledby') === t.id) || tabs[idx];
          if (matching) selectTab(matching, false);
        });
      });

      if (typeof IntersectionObserver !== 'undefined' && (!window.CSS || !window.CSS.supports('animation-timeline', 'scroll()'))) {
        if (tabs.length >= 2) {
          const first = tabs[0];
          const last = tabs[tabs.length - 1];
          const obs = new IntersectionObserver(entries => {
            entries.forEach(({ target, intersectionRatio }) => {
              tablist.classList.toggle(target === first ? 'more-start' : 'more-end', intersectionRatio < 1);
            });
          }, { root: tablist, threshold: 1, rootMargin: '1px' });
          obs.observe(first);
          obs.observe(last);
        }
      }
    });
  }

  /**
   * 5. Pagination Bar Renderer (pairs directly with `createTableView()`).
   */
  function renderPagination(containerEl, state, options) {
    if (!containerEl || !state) return;
    const opts = options || {};
    const total = Math.max(0, Number(state.total) || 0);
    const pageSize = Math.max(1, Number(state.pageSize) || 10);
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(Math.max(1, Number(state.page) || 1), totalPages);
    const start = total === 0 ? 0 : (page - 1) * pageSize + 1;
    const end = Math.min(total, page * pageSize);
    const pageSizes = Array.isArray(opts.pageSizes) ? opts.pageSizes : [5, 10, 25, 50];
    const onPageChange = typeof opts.onPageChange === 'function' ? opts.onPageChange : function () {};
    const onPageSizeChange = typeof opts.onPageSizeChange === 'function' ? opts.onPageSizeChange : function () {};

    const pages = [];
    for (let p = 1; p <= totalPages; p++) {
      if (p === 1 || p === totalPages || Math.abs(p - page) <= 1) pages.push(p);
      else if (pages[pages.length - 1] !== '…') pages.push('…');
    }

    containerEl.classList.add('fw-pagination');
    containerEl.innerHTML = `
      <div class="fw-page-info">
        <span>${start}–${end} of ${total}</span>
        ${opts.showPageSize !== false ? `
          <label style="display:inline-flex;align-items:center;gap:6px;">
            <span>Rows</span>
            <select class="input fw-page-size" data-fw-page-size aria-label="Rows per page">
              ${pageSizes.map(s => `<option value="${s}" ${s === pageSize ? 'selected' : ''}>${s}</option>`).join('')}
            </select>
          </label>` : ''}
      </div>
      <nav class="fw-page-controls" aria-label="Pagination">
        <button type="button" class="fw-page-btn" data-fw-page="${page - 1}" ${page <= 1 ? 'disabled' : ''} aria-label="Previous page"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 18 9 12 15 6"/></svg></button>
        ${pages.map(p => p === '…'
          ? `<span style="padding:0 4px;color:var(--text-muted);" aria-hidden="true">…</span>`
          : `<button type="button" class="fw-page-btn" data-fw-page="${p}" ${p === page ? 'aria-current="page"' : ''}>${p}</button>`
        ).join('')}
        <button type="button" class="fw-page-btn" data-fw-page="${page + 1}" ${page >= totalPages ? 'disabled' : ''} aria-label="Next page"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"/></svg></button>
      </nav>
    `;

    containerEl.querySelectorAll('[data-fw-page]').forEach(btn => {
      btn.addEventListener('click', () => {
        const next = Number(btn.getAttribute('data-fw-page'));
        if (next >= 1 && next <= totalPages && next !== page) onPageChange(next);
      });
    });
    const sizeSel = containerEl.querySelector('[data-fw-page-size]');
    if (sizeSel) {
      sizeSel.addEventListener('change', () => onPageSizeChange(Number(sizeSel.value)));
    }
  }

  /**
   * 6. Searchable Multi-Select Combobox with Removable Pill Chips.
   */
  function initCombobox(containerEl, options) {
    if (!containerEl || typeof document === 'undefined') return null;
    const opts = options || {};
    const items = (Array.isArray(opts.items) ? opts.items : []).map(it =>
      typeof it === 'string' ? { value: it, label: it } : { value: String(it.value), label: String(it.label || it.value) }
    );
    const placeholder = opts.placeholder || 'Search & add...';
    const compactPlaceholder = opts.compactPlaceholder || 'Add...';
    const onChange = typeof opts.onChange === 'function' ? opts.onChange : function () {};
    let selected = Array.isArray(opts.initialValues) ? opts.initialValues.map(String) : [];
    let activeIndex = -1;
    let open = false;
    let hoverOpen = false;
    let hoverPinned = false;
    let hoverCloseTimer = null;

    const listId = 'fw-cb-list-' + Math.random().toString(36).slice(2, 9);
    containerEl.classList.add('fw-combobox');
    containerEl.innerHTML = `
      <div class="fw-chip-input is-empty" data-cb-box>
        <div class="fw-chip-inline" data-cb-inline aria-label="Most recently selected"></div>
        <input type="text" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="${listId}" placeholder="${uiUtils.escapeHtml(placeholder)}" autocomplete="off" spellcheck="false">
        <button type="button" class="fw-combobox-count" data-cb-count aria-label="Show all selected items" aria-expanded="false" hidden></button>
      </div>
      <div class="fw-combobox-hover-pop" data-cb-hover role="region" aria-label="All selected items" hidden>
        <div class="fw-combobox-hover-head">
          <span data-cb-hover-title></span>
          <button type="button" class="fw-combobox-hover-clear" data-cb-clear>Clear all</button>
        </div>
        <div class="fw-combobox-hover-chips" data-cb-hover-chips></div>
      </div>
      <div class="fw-combobox-dropdown" data-cb-dropdown hidden>
        <ul id="${listId}" class="fw-combobox-list" role="listbox" aria-multiselectable="true"></ul>
      </div>
    `;

    const box = containerEl.querySelector('[data-cb-box]');
    const inlineEl = containerEl.querySelector('[data-cb-inline]');
    const input = containerEl.querySelector('input');
    const countBtn = containerEl.querySelector('[data-cb-count]');
    const hoverPop = containerEl.querySelector('[data-cb-hover]');
    const hoverTitle = containerEl.querySelector('[data-cb-hover-title]');
    const clearBtn = containerEl.querySelector('[data-cb-clear]');
    const hoverChips = containerEl.querySelector('[data-cb-hover-chips]');
    const dropdown = containerEl.querySelector('[data-cb-dropdown]');
    const list = containerEl.querySelector('ul');

    function getMatches() {
      const q = input.value.trim().toLowerCase();
      return items.filter(it => !q || it.label.toLowerCase().includes(q) || it.value.toLowerCase().includes(q));
    }

    function createChip(val) {
      const found = items.find(it => it.value === val) || { value: val, label: val };
      const chip = document.createElement('span');
      chip.className = 'fw-chip';
      chip.innerHTML = `<span>${uiUtils.escapeHtml(found.label)}</span><button type="button" class="fw-chip-remove" aria-label="Remove ${uiUtils.escapeHtml(found.label)}">&times;</button>`;
      const btn = chip.querySelector('button');
      btn.addEventListener('mousedown', (e) => { e.preventDefault(); });
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        selected = selected.filter(v => v !== val);
        renderChips();
        renderList();
        onChange(selected.slice());
      });
      return chip;
    }

    function setHoverOpen(next) {
      clearTimeout(hoverCloseTimer);
      hoverCloseTimer = null;
      const shouldOpen = Boolean(next && !open && selected.length > 0);
      hoverOpen = shouldOpen;
      if (!shouldOpen) hoverPinned = false;
      hoverPop.hidden = !shouldOpen;
      countBtn.setAttribute('aria-expanded', shouldOpen ? 'true' : 'false');
    }

    function scheduleHoverClose() {
      if (hoverPinned) return;
      clearTimeout(hoverCloseTimer);
      hoverCloseTimer = setTimeout(() => setHoverOpen(false), 180);
    }

    function fitInlineChips() {
      const chips = Array.from(inlineEl.children);
      if (chips.length === 0) {
        countBtn.hidden = true;
        return;
      }
      chips.forEach(c => { c.hidden = false; });
      const boxW = box.clientWidth;
      if (boxW <= 0) {
        countBtn.hidden = true;
        return;
      }
      // Measure natural chip widths while reserving room for input + padding
      const reserveInput = 78;
      const reserveCount = 44;
      const padAndGaps = 20;
      const gap = 5;
      const widths = chips.map(c => c.getBoundingClientRect().width);
      let used = 0;
      let visibleCount = 0;
      for (let i = 0; i < widths.length; i++) {
        const extra = (i > 0 ? gap : 0) + widths[i];
        const remainingAfter = widths.length - (i + 1);
        const needCount = remainingAfter > 0 ? reserveCount : 0;
        if (i === 0 || used + extra + reserveInput + needCount + padAndGaps <= boxW) {
          used += extra;
          visibleCount = i + 1;
        } else {
          break;
        }
      }
      chips.forEach((c, idx) => { c.hidden = idx >= visibleCount; });
      const hiddenCount = chips.length - visibleCount;
      if (hiddenCount > 0) {
        countBtn.hidden = false;
        countBtn.textContent = `+${hiddenCount}`;
        countBtn.setAttribute('aria-label', `${hiddenCount} more selected (${selected.length} total). Hover or click to view all.`);
      } else {
        countBtn.hidden = true;
      }
    }

    function renderChips() {
      const ordered = selected.slice().reverse();
      inlineEl.innerHTML = '';
      hoverChips.innerHTML = '';
      box.classList.toggle('is-empty', ordered.length === 0);
      input.placeholder = ordered.length === 0 ? placeholder : compactPlaceholder;
      ordered.forEach(val => {
        inlineEl.appendChild(createChip(val));
        hoverChips.appendChild(createChip(val));
      });
      hoverTitle.textContent = `${ordered.length} selected`;
      fitInlineChips();
      if (ordered.length === 0) setHoverOpen(false);
    }

    function renderList() {
      const matches = getMatches();
      if (!open) {
        dropdown.hidden = true;
        input.setAttribute('aria-expanded', 'false');
        input.removeAttribute('aria-activedescendant');
        return;
      }
      setHoverOpen(false);
      dropdown.hidden = false;
      input.setAttribute('aria-expanded', 'true');
      if (matches.length === 0) {
        list.innerHTML = `<li style="padding:10px 12px;color:var(--text-muted);font-size:var(--fs-sm);">No matches</li>`;
        return;
      }
      if (activeIndex >= matches.length) activeIndex = 0;
      list.innerHTML = matches.map((it, i) => {
        const picked = selected.includes(it.value);
        const hi = i === activeIndex;
        return `<li id="${listId}-opt-${i}" role="option" class="fw-combobox-option${hi ? ' is-highlighted' : ''}" data-val="${uiUtils.escapeHtml(it.value)}" aria-selected="${picked ? 'true' : 'false'}">
          <span>${uiUtils.escapeHtml(it.label)}</span>
          ${picked ? '<span aria-hidden="true">✓</span>' : ''}
        </li>`;
      }).join('');
      if (activeIndex >= 0) input.setAttribute('aria-activedescendant', `${listId}-opt-${activeIndex}`);
      else input.removeAttribute('aria-activedescendant');
      list.querySelectorAll('[role="option"]').forEach(optEl => {
        optEl.addEventListener('mousedown', (e) => {
          e.preventDefault();
          toggleValue(optEl.dataset.val);
        });
      });
    }

    function toggleValue(val) {
      if (selected.includes(val)) selected = selected.filter(v => v !== val);
      else selected.push(val);
      input.value = '';
      activeIndex = -1;
      renderChips();
      renderList();
      onChange(selected.slice());
      input.focus();
    }

    box.addEventListener('click', () => {
      open = true;
      renderList();
      input.focus();
    });
    countBtn.addEventListener('mouseenter', () => {
      if (!open && selected.length > 0) setHoverOpen(true);
    });
    countBtn.addEventListener('mouseleave', scheduleHoverClose);
    hoverPop.addEventListener('mouseenter', () => {
      clearTimeout(hoverCloseTimer);
      hoverCloseTimer = null;
    });
    hoverPop.addEventListener('mouseleave', scheduleHoverClose);
    countBtn.addEventListener('mousedown', (e) => { e.preventDefault(); });
    countBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (open) {
        open = false;
        renderList();
        hoverPinned = true;
        setHoverOpen(true);
      } else if (hoverPinned) {
        hoverPinned = false;
        setHoverOpen(false);
      } else {
        hoverPinned = true;
        setHoverOpen(true);
      }
    });
    clearBtn.addEventListener('mousedown', (e) => { e.preventDefault(); });
    clearBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      selected = [];
      renderChips();
      renderList();
      setHoverOpen(false);
      onChange([]);
    });
    input.addEventListener('focus', () => {
      open = true;
      renderList();
    });
    input.addEventListener('input', () => {
      open = true;
      activeIndex = 0;
      renderList();
    });
    input.addEventListener('keydown', (e) => {
      if (e.isComposing) return;
      const matches = getMatches();
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        open = true;
        activeIndex = matches.length ? (activeIndex + 1) % matches.length : -1;
        renderList();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        open = true;
        activeIndex = matches.length ? (activeIndex - 1 + matches.length) % matches.length : -1;
        renderList();
      } else if (e.key === 'Enter' && open && activeIndex >= 0 && matches[activeIndex]) {
        e.preventDefault();
        toggleValue(matches[activeIndex].value);
      } else if (e.key === 'Escape') {
        open = false;
        activeIndex = -1;
        setHoverOpen(false);
        renderList();
      } else if (e.key === 'Backspace' && !input.value && selected.length > 0) {
        selected.pop();
        renderChips();
        renderList();
        onChange(selected.slice());
      }
    });
    document.addEventListener('click', (e) => {
      if (!containerEl.contains(e.target)) {
        open = false;
        setHoverOpen(false);
        renderList();
      }
    });

    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => fitInlineChips());
      ro.observe(box);
    }

    renderChips();
    renderList();
    return {
      getValues: () => selected.slice(),
      setValues: (vals) => {
        selected = Array.isArray(vals) ? vals.map(String) : [];
        renderChips();
        renderList();
      }
    };
  }

  /**
   * 7. Date Quick-Pick Chips wired to a native `<input type="date">`.
   */
  function initDateQuickPicker(containerEl, options) {
    if (!containerEl) return;
    const opts = options || {};
    const input = containerEl.querySelector('input[type="date"]');
    if (!input) return;
    const toIso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const addDays = (days) => { const d = new Date(); d.setDate(d.getDate() + days); return toIso(d); };
    const nextFriday = () => {
      const d = new Date();
      const diff = (5 - d.getDay() + 7) % 7 || 7;
      d.setDate(d.getDate() + diff);
      return toIso(d);
    };
    const presets = opts.presets || [
      { label: 'Today', value: () => addDays(0) },
      { label: 'Tomorrow', value: () => addDays(1) },
      { label: 'Next Fri', value: nextFriday },
      { label: '+1 Wk', value: () => addDays(7) },
      { label: '+2 Wks', value: () => addDays(14) }
    ];
    let quick = containerEl.querySelector('.fw-date-quick');
    if (!quick) {
      quick = document.createElement('div');
      quick.className = 'fw-date-quick';
      containerEl.appendChild(quick);
    }
    function syncActive() {
      quick.querySelectorAll('button').forEach(btn => {
        btn.setAttribute('data-active', btn.dataset.iso === input.value ? 'true' : 'false');
      });
    }
    quick.innerHTML = '';
    presets.forEach(p => {
      const iso = typeof p.value === 'function' ? p.value() : p.value;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'fw-quick-chip';
      btn.dataset.iso = iso;
      btn.textContent = p.label;
      btn.addEventListener('click', () => {
        input.value = iso;
        input.dispatchEvent(new Event('change', { bubbles: true }));
        syncActive();
      });
      quick.appendChild(btn);
    });
    input.addEventListener('change', syncActive);
    syncActive();
  }

  /**
   * Local-timezone-safe business-day helper (`YYYY-MM-DD`).
   * Skips weekends (always) plus any dates matching `options.disabledDates` or `options.isDateDisabled`.
   */
  function addBusinessDays(baseDate, count, options) {
    const opts = options || {};
    const toIso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    let d;
    if (typeof baseDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(baseDate)) {
      const parts = baseDate.split('-').map(Number);
      d = new Date(parts[0], parts[1] - 1, parts[2]);
    } else if (baseDate instanceof Date) {
      d = new Date(baseDate.getFullYear(), baseDate.getMonth(), baseDate.getDate());
    } else {
      const now = new Date();
      d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    }
    const disabledMap = opts.disabledDates instanceof Set
      ? opts.disabledDates
      : Array.isArray(opts.disabledDates)
        ? new Set(opts.disabledDates)
        : (opts.disabledDates && typeof opts.disabledDates === 'object' ? opts.disabledDates : null);
    const isBlocked = (dateObj) => {
      const day = dateObj.getDay();
      if (day === 0 || day === 6) return true;
      const iso = toIso(dateObj);
      if (disabledMap instanceof Set && disabledMap.has(iso)) return true;
      if (disabledMap && !(disabledMap instanceof Set) && Object.prototype.hasOwnProperty.call(disabledMap, iso)) return true;
      if (typeof opts.isDateDisabled === 'function' && opts.isDateDisabled(iso, dateObj)) return true;
      return false;
    };
    const steps = Math.max(0, Number(count) || 0);
    let added = 0;
    let safety = 0;
    while (added < steps && safety < 400) {
      d.setDate(d.getDate() + 1);
      safety++;
      if (!isBlocked(d)) added++;
    }
    while (steps === 0 && isBlocked(d) && safety < 400) {
      d.setDate(d.getDate() + 1);
      safety++;
    }
    return toIso(d);
  }

  /**
   * 7b. Accessible Calendar Date Picker Popover (or inline month grid).
   * Enhances a native `<input type="date">` (or container wrapping one) with:
   * - Weekends / blackout dates / school holidays disabled with visible reason notes
   * - `minDate`, `maxDate`, and `minBusinessDays` turnaround enforcement
   * - Optional quick-pick presets inside the calendar footer
   * - Full keyboard grid navigation (Arrows, Home/End, PageUp/PageDown, Enter/Space, Escape)
   */
  function initDatePicker(targetEl, options) {
    if (!targetEl || typeof document === 'undefined') return null;
    const opts = options || {};
    const toIso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const parseIso = (iso) => {
      if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(String(iso))) return null;
      const [y, m, d] = String(iso).split('-').map(Number);
      const dt = new Date(y, m - 1, d);
      return (dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d) ? dt : null;
    };
    const formatDisplay = (iso) => {
      const dt = parseIso(iso);
      if (!dt) return opts.placeholder || 'Select date…';
      if (typeof opts.formatDate === 'function') return opts.formatDate(iso, dt);
      try {
        return dt.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
      } catch (e) {
        return iso;
      }
    };
    const formatMonthYear = (y, m) => {
      const dt = new Date(y, m, 1);
      try {
        return dt.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
      } catch (e) {
        return `${y}-${String(m + 1).padStart(2, '0')}`;
      }
    };
    const formatLong = (dt) => {
      try {
        return dt.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
      } catch (e) {
        return toIso(dt);
      }
    };

    const isInput = targetEl.tagName === 'INPUT' && targetEl.type === 'date';
    let wrapper;
    let input;
    if (isInput) {
      input = targetEl;
      if (input.parentElement && input.parentElement.classList.contains('fw-datepicker')) {
        wrapper = input.parentElement;
      } else {
        wrapper = document.createElement('div');
        wrapper.className = 'fw-datepicker';
        input.parentNode.insertBefore(wrapper, input);
        wrapper.appendChild(input);
      }
    } else {
      wrapper = targetEl;
      wrapper.classList.add('fw-datepicker');
      input = wrapper.querySelector('input[type="date"]');
      if (!input) {
        input = document.createElement('input');
        input.type = 'date';
        wrapper.appendChild(input);
      }
    }
    if (wrapper.dataset && wrapper.dataset.fwDatepickerBound === '1' && wrapper._fwDatepickerApi) {
      return wrapper._fwDatepickerApi;
    }
    if (wrapper.dataset) wrapper.dataset.fwDatepickerBound = '1';

    input.classList.add('visually-hidden');
    input.tabIndex = -1;
    input.setAttribute('aria-hidden', 'true');

    const disabledLookup = new Map();
    if (opts.disabledDates instanceof Set) {
      opts.disabledDates.forEach(d => disabledLookup.set(String(d), 'Unavailable'));
    } else if (Array.isArray(opts.disabledDates)) {
      opts.disabledDates.forEach(d => disabledLookup.set(String(d), 'Unavailable'));
    } else if (opts.disabledDates && typeof opts.disabledDates === 'object') {
      Object.keys(opts.disabledDates).forEach(k => disabledLookup.set(k, String(opts.disabledDates[k] || 'Unavailable')));
    }

    const disableWeekends = Boolean(opts.disableWeekends);
    const minBusinessDays = (opts.minBusinessDays != null && Number(opts.minBusinessDays) >= 0) ? Number(opts.minBusinessDays) : null;
    const inline = Boolean(opts.inline);
    const onChange = typeof opts.onChange === 'function' ? opts.onChange : function () {};

    const todayDate = new Date();
    const todayIso = toIso(new Date(todayDate.getFullYear(), todayDate.getMonth(), todayDate.getDate()));

    function computeMinIso() {
      let minIso = opts.minDate || input.min || '';
      if (minBusinessDays !== null) {
        const bMin = addBusinessDays(todayIso, minBusinessDays, {
          disabledDates: disabledLookup.size ? Object.fromEntries(disabledLookup) : null,
          isDateDisabled: opts.isDateDisabled
        });
        if (!minIso || bMin > minIso) minIso = bMin;
      }
      return minIso;
    }

    function getDisabledReason(iso) {
      const dt = parseIso(iso);
      if (!dt) return 'Invalid date';
      const minIso = computeMinIso();
      const maxIso = opts.maxDate || input.max || '';
      if (disabledLookup.has(iso)) return disabledLookup.get(iso);
      if (disableWeekends && (dt.getDay() === 0 || dt.getDay() === 6)) return 'Weekend';
      if (minIso && iso < minIso) {
        return minBusinessDays !== null ? `Minimum ${minBusinessDays} business days turnaround` : `Earliest: ${formatDisplay(minIso)}`;
      }
      if (maxIso && iso > maxIso) return `Latest: ${formatDisplay(maxIso)}`;
      if (typeof opts.isDateDisabled === 'function') {
        const res = opts.isDateDisabled(iso, dt);
        if (res) return typeof res === 'string' ? res : 'Unavailable';
      }
      return '';
    }

    function getEarliestValid() {
      const minIso = computeMinIso();
      let cursor = parseIso(minIso) || parseIso(todayIso);
      for (let i = 0; i < 400; i++) {
        const iso = toIso(cursor);
        if (!getDisabledReason(iso)) return iso;
        cursor.setDate(cursor.getDate() + 1);
      }
      return minIso || todayIso;
    }

    const uid = `fw-cal-${Math.random().toString(36).slice(2, 9)}`;
    const popId = `${uid}-pop`;

    let trigger = null;
    if (!inline) {
      trigger = document.createElement('button');
      trigger.type = 'button';
      trigger.className = 'fw-date-trigger';
      trigger.setAttribute('popovertarget', popId);
      trigger.setAttribute('aria-haspopup', 'dialog');
      trigger.setAttribute('aria-expanded', 'false');
      if (opts.ariaLabel) trigger.setAttribute('aria-label', opts.ariaLabel);
      else if (input.id) {
        const lbl = document.querySelector(`label[for="${input.id}"]`);
        if (lbl) trigger.setAttribute('aria-label', lbl.textContent.replace(/\*/g, '').trim());
      }
      trigger.innerHTML = `<span class="fw-date-trigger-text"></span><span class="fw-date-trigger-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/></svg></span>`;
      wrapper.appendChild(trigger);
    }

    const cal = document.createElement('div');
    cal.id = popId;
    cal.className = inline ? 'fw-calendar is-inline' : 'fw-calendar fw-popover fw-popover-flush';
    if (!inline) {
      cal.setAttribute('popover', 'auto');
      cal.setAttribute('role', 'dialog');
      cal.setAttribute('aria-label', opts.ariaLabel || 'Choose date');
    }

    const header = document.createElement('div');
    header.className = 'fw-cal-header';
    const prevBtn = document.createElement('button');
    prevBtn.type = 'button';
    prevBtn.className = 'btn-icon';
    prevBtn.setAttribute('aria-label', 'Previous month');
    prevBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m15 18-6-6 6-6"/></svg>';
    const titleEl = document.createElement('div');
    titleEl.className = 'fw-cal-title';
    titleEl.setAttribute('aria-live', 'polite');
    const nextBtn = document.createElement('button');
    nextBtn.type = 'button';
    nextBtn.className = 'btn-icon';
    nextBtn.setAttribute('aria-label', 'Next month');
    nextBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>';
    header.append(prevBtn, titleEl, nextBtn);

    const body = document.createElement('div');
    body.className = 'fw-cal-body';
    const weekdays = document.createElement('div');
    weekdays.className = 'fw-cal-weekdays';
    weekdays.setAttribute('aria-hidden', 'true');
    ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'].forEach(wd => {
      const el = document.createElement('div');
      el.className = 'fw-cal-weekday';
      el.textContent = wd;
      weekdays.appendChild(el);
    });
    const grid = document.createElement('div');
    grid.className = 'fw-cal-grid';
    grid.setAttribute('role', 'grid');
    body.append(weekdays, grid);

    const footer = document.createElement('div');
    footer.className = 'fw-cal-footer';
    const presetsWrap = document.createElement('div');
    presetsWrap.className = 'fw-cal-presets';
    const noteEl = document.createElement('div');
    noteEl.className = 'fw-cal-note';
    noteEl.setAttribute('aria-live', 'polite');
    footer.append(presetsWrap, noteEl);

    cal.append(header, body, footer);
    wrapper.appendChild(cal);

    let selectedIso = opts.value || input.value || '';
    const initialDate = parseIso(selectedIso) || parseIso(getEarliestValid()) || parseIso(todayIso);
    let viewYear = initialDate.getFullYear();
    let viewMonth = initialDate.getMonth();
    let focusedIso = selectedIso || toIso(initialDate);
    const defaultNote = minBusinessDays !== null
      ? `Earliest available: ${formatDisplay(getEarliestValid())}`
      : (disableWeekends ? 'Weekends unavailable' : '');

    function setNote(text, isWarning) {
      noteEl.textContent = text || defaultNote;
      noteEl.classList.toggle('is-warning', Boolean(isWarning && text));
    }

    function syncTrigger() {
      if (!trigger) return;
      const textEl = trigger.querySelector('.fw-date-trigger-text');
      const hasVal = Boolean(selectedIso && parseIso(selectedIso));
      textEl.textContent = hasVal ? formatDisplay(selectedIso) : (opts.placeholder || 'Select date…');
      trigger.classList.toggle('is-placeholder', !hasVal);
      trigger.classList.toggle('is-invalid', input.classList.contains('is-invalid'));
    }

    function setValue(iso, emit) {
      const next = iso && parseIso(iso) ? String(iso) : '';
      selectedIso = next;
      input.value = next;
      if (next) {
        const dt = parseIso(next);
        viewYear = dt.getFullYear();
        viewMonth = dt.getMonth();
        focusedIso = next;
      }
      syncTrigger();
      render();
      if (emit !== false) {
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
        onChange(next, parseIso(next));
      }
    }

    function renderPresets() {
      const presets = Array.isArray(opts.presets) ? opts.presets : [
        ...(minBusinessDays !== null ? [{ label: `Earliest (${minBusinessDays}d)`, value: () => getEarliestValid() }] : [{ label: 'Today', value: () => todayIso }]),
        { label: '+1 Wk', value: () => { const d = parseIso(getEarliestValid()); d.setDate(d.getDate() + 5); return disableWeekends ? addBusinessDays(getEarliestValid(), 5, { disabledDates: disabledLookup.size ? Object.fromEntries(disabledLookup) : null, isDateDisabled: opts.isDateDisabled }) : toIso(d); } }
      ];
      presetsWrap.innerHTML = '';
      if (!presets.length) {
        presetsWrap.hidden = true;
        return;
      }
      presetsWrap.hidden = false;
      presets.forEach(p => {
        const iso = typeof p.value === 'function' ? p.value() : String(p.value || '');
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'fw-cal-preset-btn';
        btn.textContent = p.label;
        const reason = iso ? getDisabledReason(iso) : 'Unavailable';
        btn.disabled = Boolean(reason);
        if (reason) btn.title = reason;
        btn.setAttribute('data-active', iso && iso === selectedIso ? 'true' : 'false');
        btn.addEventListener('click', () => {
          if (reason) return;
          setValue(iso, true);
          close(true);
        });
        presetsWrap.appendChild(btn);
      });
    }

    function render(focusTargetIso) {
      titleEl.textContent = formatMonthYear(viewYear, viewMonth);
      grid.innerHTML = '';
      const firstOfMonth = new Date(viewYear, viewMonth, 1);
      const startOffset = firstOfMonth.getDay();
      const cursor = new Date(viewYear, viewMonth, 1 - startOffset);

      // Always render 6 weeks (42 cells) so popover height never jumps between months
      for (let i = 0; i < 42; i++) {
        const dt = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate() + i);
        const iso = toIso(dt);
        const outside = dt.getMonth() !== viewMonth;
        const reason = getDisabledReason(iso);
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'fw-cal-day' + (outside ? ' is-outside' : '');
        btn.dataset.iso = iso;
        btn.textContent = String(dt.getDate());
        btn.setAttribute('role', 'gridcell');
        btn.setAttribute('aria-label', reason ? `${formatLong(dt)} (${reason})` : formatLong(dt));
        if (iso === todayIso) btn.setAttribute('aria-current', 'date');
        btn.setAttribute('aria-pressed', iso === selectedIso ? 'true' : 'false');
        if (reason) {
          btn.setAttribute('aria-disabled', 'true');
          btn.title = reason;
        }
        btn.tabIndex = (iso === focusedIso || (i === 0 && !grid.querySelector('[tabindex="0"]'))) ? 0 : -1;

        btn.addEventListener('pointerenter', () => setNote(reason, Boolean(reason)));
        btn.addEventListener('focus', () => {
          focusedIso = iso;
          setNote(reason, Boolean(reason));
        });
        btn.addEventListener('click', () => {
          if (reason) {
            setNote(`Unavailable: ${reason}`, true);
            return;
          }
          setValue(iso, true);
          close(true);
        });
        grid.appendChild(btn);
      }

      if (!grid.querySelector('[tabindex="0"]')) {
        const fallback = grid.querySelector(`[data-iso="${selectedIso}"]`) || grid.querySelector('.fw-cal-day:not(.is-outside)') || grid.querySelector('.fw-cal-day');
        if (fallback) fallback.tabIndex = 0;
      }

      renderPresets();
      setNote('', false);

      if (focusTargetIso) {
        const el = grid.querySelector(`[data-iso="${focusTargetIso}"]`);
        if (el) {
          grid.querySelectorAll('.fw-cal-day').forEach(b => { b.tabIndex = b === el ? 0 : -1; });
          el.focus();
        }
      }
    }

    function shiftMonth(delta) {
      viewMonth += delta;
      if (viewMonth < 0) { viewMonth = 11; viewYear--; }
      else if (viewMonth > 11) { viewMonth = 0; viewYear++; }
      render();
    }

    function moveFocusBy(daysDelta) {
      const cur = parseIso(focusedIso) || new Date(viewYear, viewMonth, 1);
      cur.setDate(cur.getDate() + daysDelta);
      focusedIso = toIso(cur);
      viewYear = cur.getFullYear();
      viewMonth = cur.getMonth();
      render(focusedIso);
    }

    function open() {
      if (inline) return;
      const base = parseIso(selectedIso) || parseIso(getEarliestValid()) || parseIso(todayIso);
      viewYear = base.getFullYear();
      viewMonth = base.getMonth();
      focusedIso = selectedIso || toIso(base);
      render();
      if (typeof cal.showPopover === 'function' && (!cal.matches || !cal.matches(':popover-open'))) {
        cal.showPopover();
      }
      if (trigger && typeof positionAnchoredPopover === 'function') {
        positionAnchoredPopover(trigger, cal, { align: 'start' });
      }
    }

    function close(restoreFocus) {
      if (inline) return;
      if (typeof cal.hidePopover === 'function' && cal.matches && cal.matches(':popover-open')) {
        cal.hidePopover();
      }
      if (restoreFocus && trigger && typeof trigger.focus === 'function') trigger.focus();
    }

    prevBtn.addEventListener('click', () => shiftMonth(-1));
    nextBtn.addEventListener('click', () => shiftMonth(1));
    grid.addEventListener('mouseleave', () => setNote('', false));
    grid.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight') { e.preventDefault(); moveFocusBy(1); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); moveFocusBy(-1); }
      else if (e.key === 'ArrowDown') { e.preventDefault(); moveFocusBy(7); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); moveFocusBy(-7); }
      else if (e.key === 'Home') {
        e.preventDefault();
        const dt = parseIso(focusedIso) || new Date(viewYear, viewMonth, 1);
        moveFocusBy(-dt.getDay());
      } else if (e.key === 'End') {
        e.preventDefault();
        const dt = parseIso(focusedIso) || new Date(viewYear, viewMonth, 1);
        moveFocusBy(6 - dt.getDay());
      } else if (e.key === 'PageUp') {
        e.preventDefault();
        const dt = parseIso(focusedIso) || new Date(viewYear, viewMonth, 1);
        dt.setMonth(dt.getMonth() - 1);
        focusedIso = toIso(dt);
        viewYear = dt.getFullYear();
        viewMonth = dt.getMonth();
        render(focusedIso);
      } else if (e.key === 'PageDown') {
        e.preventDefault();
        const dt = parseIso(focusedIso) || new Date(viewYear, viewMonth, 1);
        dt.setMonth(dt.getMonth() + 1);
        focusedIso = toIso(dt);
        viewYear = dt.getFullYear();
        viewMonth = dt.getMonth();
        render(focusedIso);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        close(true);
      }
    });

    if (!inline) {
      cal.addEventListener('toggle', (ev) => {
        const isOpen = ev.newState === 'open';
        if (trigger) trigger.setAttribute('aria-expanded', String(isOpen));
        if (isOpen) {
          const base = parseIso(selectedIso) || parseIso(getEarliestValid()) || parseIso(todayIso);
          viewYear = base.getFullYear();
          viewMonth = base.getMonth();
          focusedIso = selectedIso || toIso(base);
          render();
          if (trigger && typeof positionAnchoredPopover === 'function') {
            positionAnchoredPopover(trigger, cal, { align: 'start' });
          }
          requestAnimationFrame(() => {
            const target = grid.querySelector(`[data-iso="${focusedIso}"]`) || grid.querySelector('[tabindex="0"]');
            if (target && typeof target.focus === 'function') target.focus();
          });
        }
      });
    }

    if (selectedIso) input.value = selectedIso;
    syncTrigger();
    render();

    const api = {
      getValue: () => selectedIso,
      setValue,
      getEarliestValid,
      open,
      close,
      refresh: () => { syncTrigger(); render(); },
      destroy: () => {
        if (trigger && trigger.parentNode) trigger.parentNode.removeChild(trigger);
        if (cal && cal.parentNode) cal.parentNode.removeChild(cal);
        input.classList.remove('visually-hidden');
        input.removeAttribute('aria-hidden');
        input.tabIndex = 0;
        if (wrapper.dataset) delete wrapper.dataset.fwDatepickerBound;
        delete wrapper._fwDatepickerApi;
      }
    };
    wrapper._fwDatepickerApi = api;
    return api;
  }

  /**
   * 8. File / CSV Dropzone with drag-over state, size/extension check & file chips.
   */
  function initDropzone(zoneEl, options) {
    if (!zoneEl || typeof document === 'undefined') return null;
    const opts = options || {};
    const input = zoneEl.querySelector('input[type="file"]');
    const listEl = opts.listEl || (zoneEl.parentElement ? zoneEl.parentElement.querySelector('.fw-file-list') : null);
    const maxBytes = Number(opts.maxBytes) || 10 * 1024 * 1024;
    const onFiles = typeof opts.onFiles === 'function' ? opts.onFiles : function () {};
    const onError = typeof opts.onError === 'function' ? opts.onError : function () {};
    let files = [];

    function render() {
      if (!listEl) return;
      listEl.innerHTML = '';
      files.forEach((f, idx) => {
        const chip = document.createElement('div');
        chip.className = 'fw-file-chip';
        chip.innerHTML = `<div style="min-width:0;"><div class="truncate" style="font-weight:600;">${uiUtils.escapeHtml(f.name)}</div><div class="mono" style="font-size:12px;color:var(--text-muted);">${uiUtils.formatBytes(f.size)}</div></div>
          <button type="button" class="btn-icon is-danger" aria-label="Remove ${uiUtils.escapeHtml(f.name)}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></button>`;
        chip.querySelector('button').addEventListener('click', () => {
          files.splice(idx, 1);
          render();
          onFiles(files.slice());
        });
        listEl.appendChild(chip);
      });
    }

    function acceptFiles(incoming) {
      const acceptAttr = (input && input.getAttribute('accept')) || '';
      const exts = acceptAttr ? acceptAttr.split(',').map(s => s.trim().toLowerCase()).filter(Boolean) : [];
      Array.from(incoming || []).forEach(file => {
        if (exts.length > 0 && !exts.some(ext => file.name.toLowerCase().endsWith(ext) || file.type === ext)) {
          onError(`Unsupported file type: ${file.name}`);
          return;
        }
        if (file.size > maxBytes) {
          onError(`${file.name} exceeds ${uiUtils.formatBytes(maxBytes)} limit.`);
          return;
        }
        if (input && !input.multiple) files = [file];
        else files.push(file);
      });
      render();
      onFiles(files.slice());
    }

    ['dragenter', 'dragover'].forEach(ev => zoneEl.addEventListener(ev, (e) => {
      e.preventDefault();
      zoneEl.classList.add('is-dragover');
    }));
    ['dragleave', 'drop'].forEach(ev => zoneEl.addEventListener(ev, (e) => {
      e.preventDefault();
      zoneEl.classList.remove('is-dragover');
    }));
    zoneEl.addEventListener('drop', (e) => {
      if (e.dataTransfer && e.dataTransfer.files) acceptFiles(e.dataTransfer.files);
    });
    if (input) {
      input.addEventListener('change', () => {
        acceptFiles(input.files);
        input.value = '';
      });
    }
    return {
      getFiles: () => files.slice(),
      clear: () => { files = []; render(); onFiles([]); }
    };
  }

  /**
   * 9. Copy-to-Clipboard with transient visual button feedback.
   */
  async function copyToClipboard(text, buttonEl) {
    const str = String(text || '');
    let ok = false;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(str);
        ok = true;
      }
    } catch (e) {}
    if (!ok && typeof document !== 'undefined') {
      const ta = document.createElement('textarea');
      ta.value = str;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try { ok = document.execCommand('copy'); } catch (e) {}
      ta.remove();
    }
    if (ok && buttonEl) {
      const prev = buttonEl.textContent;
      buttonEl.classList.add('is-copied');
      buttonEl.textContent = 'Copied';
      clearTimeout(buttonEl._fwCopyTimer);
      buttonEl._fwCopyTimer = setTimeout(() => {
        buttonEl.classList.remove('is-copied');
        buttonEl.textContent = prev || 'Copy';
      }, 1800);
    }
    return ok;
  }

  /**
   * 10. Resizable Split-Pane Divider (pointer drag + ArrowLeft/ArrowRight + dblclick reset).
   */
  function initSplitResizer(splitPaneEl, options) {
    if (!splitPaneEl || typeof window === 'undefined') return () => {};
    const handle = splitPaneEl.querySelector('.fw-split-resizer');
    if (!handle) return () => {};
    const opts = options || {};
    const minPx = Number(opts.minWidth) || 220;
    const maxPx = Number(opts.maxWidth) || 520;
    const defaultPx = Number(opts.defaultWidth) || 310;

    function setWidth(px) {
      const clamped = Math.round(Math.max(minPx, Math.min(maxPx, px)));
      splitPaneEl.style.setProperty('--split-master-width', `${clamped}px`);
      handle.setAttribute('aria-valuenow', String(clamped));
    }

    function onPointerDown(e) {
      e.preventDefault();
      if (handle.setPointerCapture && e.pointerId !== undefined) {
        try { handle.setPointerCapture(e.pointerId); } catch (err) {}
      }
      const rect = splitPaneEl.getBoundingClientRect();
      const onMove = (ev) => setWidth(ev.clientX - rect.left);
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    }
    function onKeyDown(e) {
      const cur = parseInt(getComputedStyle(splitPaneEl).getPropertyValue('--split-master-width'), 10) || defaultPx;
      if (e.key === 'ArrowLeft') { e.preventDefault(); setWidth(cur - 20); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); setWidth(cur + 20); }
      else if (e.key === 'Home') { e.preventDefault(); setWidth(minPx); }
      else if (e.key === 'End') { e.preventDefault(); setWidth(maxPx); }
    }
    function onDblClick() { setWidth(defaultPx); }

    handle.setAttribute('role', 'separator');
    handle.setAttribute('aria-orientation', 'vertical');
    handle.setAttribute('aria-valuemin', String(minPx));
    handle.setAttribute('aria-valuemax', String(maxPx));
    handle.setAttribute('aria-valuenow', String(defaultPx));
    handle.setAttribute('tabindex', '0');

    handle.addEventListener('pointerdown', onPointerDown);
    handle.addEventListener('keydown', onKeyDown);
    handle.addEventListener('dblclick', onDblClick);
    return () => {
      handle.removeEventListener('pointerdown', onPointerDown);
      handle.removeEventListener('keydown', onKeyDown);
      handle.removeEventListener('dblclick', onDblClick);
    };
  }

  const _fwMenuInputState = {
    keyboardMode: false,
    ptrX: null,
    ptrY: null,
    lockedX: null,
    lockedY: null,
    bound: false
  };

  function _fwEnsureMenuInputTracker() {
    if (_fwMenuInputState.bound || typeof document === 'undefined') return;
    _fwMenuInputState.bound = true;
    document.addEventListener('pointermove', (ev) => {
      if (ev.pointerType === 'touch') return;
      _fwMenuInputState.ptrX = ev.clientX;
      _fwMenuInputState.ptrY = ev.clientY;
      if (_fwMenuInputState.keyboardMode) {
        const dx = _fwMenuInputState.lockedX === null ? Infinity : Math.abs(ev.clientX - _fwMenuInputState.lockedX);
        const dy = _fwMenuInputState.lockedY === null ? Infinity : Math.abs(ev.clientY - _fwMenuInputState.lockedY);
        if (dx > 2 || dy > 2) {
          _fwMenuInputState.keyboardMode = false;
        }
      }
    }, true);
    document.addEventListener('pointerdown', (ev) => {
      if (ev.pointerType === 'touch') return;
      _fwMenuInputState.ptrX = ev.clientX;
      _fwMenuInputState.ptrY = ev.clientY;
      _fwMenuInputState.keyboardMode = false;
    }, true);
  }

  function _fwEnterKeyboardMenuMode() {
    _fwEnsureMenuInputTracker();
    _fwMenuInputState.keyboardMode = true;
    _fwMenuInputState.lockedX = _fwMenuInputState.ptrX;
    _fwMenuInputState.lockedY = _fwMenuInputState.ptrY;
  }

  function _fwIsPointerSuppressed(ev) {
    _fwEnsureMenuInputTracker();
    if (!_fwMenuInputState.keyboardMode) return false;
    if (!ev || typeof ev.clientX !== 'number') return true;
    const dx = _fwMenuInputState.lockedX === null ? 0 : Math.abs(ev.clientX - _fwMenuInputState.lockedX);
    const dy = _fwMenuInputState.lockedY === null ? 0 : Math.abs(ev.clientY - _fwMenuInputState.lockedY);
    if (dx > 2 || dy > 2) {
      _fwMenuInputState.keyboardMode = false;
      return false;
    }
    return true;
  }

  /**
   * 11a. Cascading Horizontal Submenus (`initCascadingMenu`).
   * Uses event delegation on a root menu popover so dynamically rebuilt menus
   * (such as `syncBreadcrumbsFromSidebar()`) keep full 3+ level flyout behavior,
   * diagonal safe-triangle hover bridge, `focusgroup="menu"` fallback, and
   * level-by-level keyboard navigation (`ArrowRight`, `ArrowLeft`, `Escape`,
   * `ArrowUp`, `ArrowDown`, `Home`, `End`, `Tab`).
   */
  function initCascadingMenu(rootPop, options) {
    if (!rootPop || typeof document === 'undefined' || typeof window === 'undefined') return;
    if (rootPop.dataset && rootPop.dataset.fwCascadingBound === '1') return;
    if (rootPop.dataset) rootPop.dataset.fwCascadingBound = '1';

    const opts = options || {};
    const hoverDelayMs = Math.max(0, opts.hoverDelayMs !== undefined ? Number(opts.hoverDelayMs) : 70);
    const canHover = typeof window.matchMedia === 'function' ? window.matchMedia('(hover: hover)') : { matches: true };
    const nativeFocusGroup = typeof HTMLElement !== 'undefined' && 'focusGroup' in HTMLElement.prototype;
    let previewTimer = null;
    let windowBlurred = false;
    let pointerActivated = null;

    function clearPreviewTimer() {
      if (previewTimer) {
        clearTimeout(previewTimer);
        previewTimer = null;
      }
    }

    function submenuFor(trigger) {
      const id = trigger && trigger.getAttribute ? trigger.getAttribute('popovertarget') : '';
      return id ? document.getElementById(id) : null;
    }

    function triggerFor(submenu) {
      if (!submenu || !submenu.id) return null;
      return rootPop.querySelector(`[popovertarget="${submenu.id}"]`);
    }

    function isOpen(el) {
      return Boolean(el && el.matches && el.matches(':popover-open'));
    }

    function getOwnMenuItems(container) {
      if (!container) return [];
      const group = container.closest ? container.closest('.fw-menu-body, [focusgroup~="menu"]') : container;
      if (!group) return [];
      return Array.from(group.querySelectorAll('button.fw-menu-item')).filter(btn =>
        btn.closest('.fw-menu-body, [focusgroup~="menu"]') === group
        && !btn.disabled
        && btn.getAttribute('aria-disabled') !== 'true'
      );
    }

    function applyFocusgroupFallback(scope) {
      if (nativeFocusGroup || !scope || !scope.querySelectorAll) return;
      scope.querySelectorAll('[focusgroup~="menu"]').forEach(group => {
        if (!group.hasAttribute('role')) group.setAttribute('role', 'menu');
        group.querySelectorAll('button:not([role])').forEach(item => {
          if (item.closest('[focusgroup~="menu"]') === group) {
            item.setAttribute('role', 'menuitem');
          }
        });
      });
    }

    function hideSubmenuTree(pop) {
      if (!pop) return;
      pop.querySelectorAll('[popover].fw-popover-submenu').forEach(child => {
        if (isOpen(child)) {
          try { child.hidePopover(); } catch (e) {}
        }
      });
      if (isOpen(pop)) {
        try { pop.hidePopover(); } catch (e) {}
      }
    }

    function closeSiblingSubmenus(itemEl) {
      const group = itemEl && itemEl.closest ? itemEl.closest('.fw-menu-body, [focusgroup~="menu"]') : null;
      if (!group) return;
      const ownSub = submenuFor(itemEl);
      group.querySelectorAll(':scope > [popover].fw-popover-submenu').forEach(sib => {
        if (sib !== ownSub && isOpen(sib)) {
          hideSubmenuTree(sib);
        }
      });
    }

    function openSubmenu(trigger, focusFirst) {
      const sub = submenuFor(trigger);
      if (!sub || typeof sub.showPopover !== 'function') return;
      applyFocusgroupFallback(sub);
      closeSiblingSubmenus(trigger);
      if (!isOpen(sub)) {
        try { sub.showPopover({ source: trigger }); } catch (e) { try { sub.showPopover(); } catch (err) {} }
      }
      if (!window.CSS || !window.CSS.supports || !window.CSS.supports('position-area', 'block-end')) {
        positionAnchoredPopover(trigger, sub, { placement: 'inline-end', gap: 7, offsetY: -5 });
      }
      if (focusFirst) {
        requestAnimationFrame(() => {
          const items = getOwnMenuItems(sub.querySelector('.fw-menu-body, [focusgroup~="menu"]') || sub);
          if (items[0]) items[0].focus({ preventScroll: true });
        });
      }
    }

    function startBridge(submenu, event) {
      if (!canHover.matches || !isOpen(submenu)) return;
      const rect = submenu.getBoundingClientRect();
      const left = event.clientX < rect.left;
      if (!left && event.clientX <= rect.right) return; // --below: no side edge
      submenu.style.setProperty('--pointer-x', `${event.clientX - rect.left}px`);
      submenu.style.setProperty('--pointer-y', `${event.clientY - rect.top}px`);
      submenu.dataset.bridge = '';
      let timer;
      let lastX = event.clientX;
      const stop = () => {
        clearTimeout(timer);
        submenu.removeEventListener('pointermove', extend);
        submenu.removeAttribute('data-bridge');
      };
      const extend = (ev) => {
        if (ev.target !== submenu || (left ? ev.clientX < lastX : ev.clientX > lastX)) {
          stop();
          return;
        }
        lastX = ev.clientX;
        clearTimeout(timer);
        timer = setTimeout(stop, 300);
      };
      timer = setTimeout(stop, 300);
      submenu.addEventListener('pointermove', extend);
      submenu.addEventListener('toggle', stop, { once: true });
    }

    window.addEventListener('blur', () => { windowBlurred = true; });
    window.addEventListener('focus', () => { setTimeout(() => { windowBlurred = false; }, 0); });

    // Sync aria-expanded, fallback role/positioning, and clean up bridge/children on toggle (capture)
    rootPop.addEventListener('toggle', (ev) => {
      const target = ev.target;
      if (!(target instanceof Element)) return;
      if (target === rootPop) {
        if (ev.newState === 'open') {
          applyFocusgroupFallback(rootPop);
        } else {
          clearPreviewTimer();
          rootPop.querySelectorAll('[data-bridge]').forEach(el => el.removeAttribute('data-bridge'));
          rootPop.querySelectorAll('[popovertarget]').forEach(btn => btn.setAttribute('aria-expanded', 'false'));
        }
        return;
      }
      if (!target.classList.contains('fw-popover-submenu')) return;
      const trig = triggerFor(target);
      if (trig) trig.setAttribute('aria-expanded', ev.newState === 'open' ? 'true' : 'false');
      if (ev.newState === 'open') {
        applyFocusgroupFallback(target);
        if (trig && (!window.CSS || !window.CSS.supports || !window.CSS.supports('position-area', 'block-end'))) {
          positionAnchoredPopover(trig, target, { placement: 'inline-end', gap: 7, offsetY: -5 });
        }
      } else {
        target.removeAttribute('data-bridge');
        target.querySelectorAll('[popover].fw-popover-submenu').forEach(child => {
          if (isOpen(child)) {
            try { child.hidePopover(); } catch (e) {}
          }
        });
      }
    }, true);

    rootPop.addEventListener('pointerdown', (ev) => {
      pointerActivated = ev.target && ev.target.closest ? ev.target.closest('button.fw-menu-item') : null;
      setTimeout(() => { pointerActivated = null; }, 250);
    }, true);

    // Hover follows focus + hover intent submenu preview (ignored while navigating by keyboard)
    rootPop.addEventListener('pointermove', (ev) => {
      if (ev.pointerType === 'touch' || !canHover.matches || _fwIsPointerSuppressed(ev)) return;
      const item = ev.target && ev.target.closest ? ev.target.closest('button.fw-menu-item') : null;
      if (!item || !rootPop.contains(item)) return;
      const hit = document.elementFromPoint(ev.clientX, ev.clientY);
      if (!hit || !item.contains(hit)) return; // Guard against bridge-covered siblings
      if (document.activeElement !== item) {
        item.focus({ preventScroll: true });
      }
    }, true);

    rootPop.addEventListener('pointerenter', (ev) => {
      if (ev.pointerType === 'touch' || !canHover.matches || _fwIsPointerSuppressed(ev)) return;
      const item = ev.target && ev.target.closest ? ev.target.closest('button.fw-menu-item') : null;
      if (!item || !rootPop.contains(item) || ev.target !== item) return;
      const hit = document.elementFromPoint(ev.clientX, ev.clientY);
      if (hit && !item.contains(hit)) return; // Guard against bridge-covered siblings
      clearPreviewTimer();
      if (item.classList.contains('fw-submenu-trigger')) {
        const sub = submenuFor(item);
        if (sub && !isOpen(sub)) {
          previewTimer = setTimeout(() => {
            if (!_fwMenuInputState.keyboardMode && item.matches && item.matches(':hover')) {
              openSubmenu(item, false);
            }
          }, hoverDelayMs);
        }
      } else {
        closeSiblingSubmenus(item);
      }
    }, true);

    rootPop.addEventListener('pointerleave', (ev) => {
      if (ev.pointerType === 'touch' || !canHover.matches || _fwIsPointerSuppressed(ev)) return;
      const item = ev.target && ev.target.closest ? ev.target.closest('button.fw-menu-item') : null;
      if (!item || !rootPop.contains(item) || ev.target !== item) return;
      clearPreviewTimer();
      if (item.classList.contains('fw-submenu-trigger')) {
        const sub = submenuFor(item);
        if (sub && isOpen(sub)) startBridge(sub, ev);
      }
    }, true);

    // Keyboard focus preview for submenu triggers (skip returning focus, suppressed moves, or app-switch)
    rootPop.addEventListener('focusin', (ev) => {
      if (windowBlurred) return;
      const item = ev.target && ev.target.closest ? ev.target.closest('button.fw-menu-item') : null;
      if (!item || !rootPop.contains(item) || item === pointerActivated) return;
      if (rootPop.dataset && rootPop.dataset.fwSuppressPreview === '1') {
        delete rootPop.dataset.fwSuppressPreview;
        return;
      }
      if (item.classList.contains('fw-submenu-trigger')) {
        const sub = submenuFor(item);
        if (sub && ev.relatedTarget && sub.contains(ev.relatedTarget)) return;
        if (sub && !isOpen(sub)) {
          // Only auto-preview on keyboard focus (pointer hover handles its own intent timer)
          if (item.matches && item.matches(':focus-visible')) {
            openSubmenu(item, false);
          }
        }
      } else {
        closeSiblingSubmenus(item);
      }
    }, true);

    // Keyboard navigation: ArrowRight opens/enters submenu, ArrowLeft/Backspace/Escape closes one level,
    // ArrowUp/ArrowDown/Home/End fallback when focusgroup is unsupported, Tab closes stack.
    rootPop.addEventListener('keydown', (ev) => {
      const item = ev.target && ev.target.closest ? ev.target.closest('button.fw-menu-item') : null;
      const inSubmenu = item ? item.closest('[popover].fw-popover-submenu') : null;

      if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'Backspace', 'Escape'].includes(ev.key)) {
        _fwEnterKeyboardMenuMode();
        clearPreviewTimer();
      }

      if (ev.key === 'Tab') {
        if (isOpen(rootPop)) {
          try { rootPop.hidePopover(); } catch (e) {}
        }
        return;
      }

      if (item && ev.key === 'ArrowRight' && item.classList.contains('fw-submenu-trigger')) {
        ev.preventDefault();
        ev.stopPropagation();
        openSubmenu(item, true);
        return;
      }

      if (inSubmenu && (ev.key === 'ArrowLeft' || ev.key === 'Backspace' || ev.key === 'Escape')) {
        ev.preventDefault();
        ev.stopPropagation();
        const trig = triggerFor(inSubmenu);
        if (trig) {
          if (rootPop.dataset) rootPop.dataset.fwSuppressPreview = '1';
          trig.focus({ preventScroll: true });
        }
        try { inSubmenu.hidePopover(); } catch (e) {}
        return;
      }

      if (item && !nativeFocusGroup && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(ev.key)) {
        const items = getOwnMenuItems(item);
        const current = items.indexOf(item);
        if (current < 0 || items.length === 0) return;
        ev.preventDefault();
        ev.stopPropagation();
        let nextIdx = current;
        if (ev.key === 'Home') nextIdx = 0;
        else if (ev.key === 'End') nextIdx = items.length - 1;
        else if (ev.key === 'ArrowDown') nextIdx = (current + 1) % items.length;
        else if (ev.key === 'ArrowUp') nextIdx = (current - 1 + items.length) % items.length;
        items[nextIdx].focus({ preventScroll: true });
      }
    }, true);
  }

  /**
   * 11. Hover-Switching Breadcrumb Menus (`.fw-breadcrumbs`).
   * Opens each breadcrumb's `[popovertarget]` dropdown on pointer hover (desktop)
   * and smoothly switches between sibling breadcrumbs as the mouse glides across them.
   * Automatically enables 3+ level cascading horizontal submenus on each menu popover.
   * Touch taps continue using native click activation via `popovertarget`.
   */
  function initBreadcrumbs(root, options) {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    const opts = options || {};
    const closeDelayMs = Math.max(80, Number(opts.closeDelayMs) || 220);
    const scope = (root && typeof root.querySelectorAll === 'function') ? root : document;

    scope.querySelectorAll('.fw-breadcrumbs').forEach(nav => {
      if (nav.dataset && nav.dataset.fwCrumbsBound === '1') return;
      if (nav.dataset) nav.dataset.fwCrumbsBound = '1';

      const pairs = [];
      let closeTimer = null;

      function cancelClose() {
        if (closeTimer) {
          clearTimeout(closeTimer);
          closeTimer = null;
        }
      }

      function hideOthers(exceptPop) {
        pairs.forEach(({ pop }) => {
          if (pop !== exceptPop && pop.matches && pop.matches(':popover-open')) {
            try { pop.hidePopover(); } catch (e) {}
          }
        });
      }

      function isPairHovered(btn, pop) {
        if (btn.matches && btn.matches(':hover')) return true;
        if (pop.matches && pop.matches(':hover')) return true;
        if (pop.querySelector && pop.querySelector(':popover-open:hover, [data-bridge]')) return true;
        return false;
      }

      function scheduleClose() {
        cancelClose();
        if (_fwMenuInputState.keyboardMode) return;
        closeTimer = setTimeout(() => {
          if (_fwMenuInputState.keyboardMode) return;
          const hovered = pairs.some(({ btn, pop }) => isPairHovered(btn, pop));
          if (!hovered) hideOthers(null);
        }, closeDelayMs);
      }

      function getVisiblePairs() {
        return pairs.filter(({ btn }) => btn.offsetParent !== null);
      }

      function focusMenuItem(pop, preferActive, suppressPreview) {
        requestAnimationFrame(() => {
          const targetItem = (preferActive && pop.querySelector('button.fw-menu-item.active:not(:disabled)'))
            || pop.querySelector('button.fw-menu-item:not(:disabled)');
          if (!targetItem) return;
          if (suppressPreview && pop.dataset) pop.dataset.fwSuppressPreview = '1';
          targetItem.focus({ preventScroll: true });
        });
      }

      function openPair(btn, pop, focusMode, suppressPreview) {
        cancelClose();
        hideOthers(pop);
        if (!pop.matches || !pop.matches(':popover-open')) {
          try { pop.showPopover({ source: btn }); } catch (e) { try { pop.showPopover(); } catch (err) {} }
        }
        if (!window.CSS || !window.CSS.supports || !window.CSS.supports('position-area', 'block-end')) {
          positionAnchoredPopover(btn, pop, { align: 'start' });
        }
        if (focusMode) {
          focusMenuItem(pop, focusMode === 'active', Boolean(suppressPreview));
        }
      }

      nav.querySelectorAll('.fw-crumb-btn[popovertarget]').forEach(btn => {
        const targetId = btn.getAttribute('popovertarget');
        const pop = targetId ? document.getElementById(targetId) : null;
        if (!pop || typeof pop.showPopover !== 'function') return;
        pairs.push({ btn, pop });

        initCascadingMenu(pop, opts);

        btn.setAttribute('aria-expanded', pop.matches(':popover-open') ? 'true' : 'false');
        pop.addEventListener('toggle', (ev) => {
          if (ev.target !== pop) return;
          btn.setAttribute('aria-expanded', ev.newState === 'open' ? 'true' : 'false');
        });

        btn.addEventListener('keydown', (e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            _fwEnterKeyboardMenuMode();
            cancelClose();
            openPair(btn, pop, 'active', true);
          } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
            const visible = getVisiblePairs();
            const idx = visible.findIndex(p => p.btn === btn);
            const next = visible[idx + (e.key === 'ArrowLeft' ? -1 : 1)];
            if (!next) return;
            e.preventDefault();
            _fwEnterKeyboardMenuMode();
            cancelClose();
            const wasOpen = Boolean(pop.matches && pop.matches(':popover-open'));
            if (wasOpen) {
              openPair(next.btn, next.pop, 'active', true);
            } else {
              next.btn.focus({ preventScroll: true });
            }
          }
        });

        // Stepping back (ArrowLeft / Backspace) at a root breadcrumb menu moves to the previous breadcrumb menu.
        // Stepping forward (ArrowRight) on a non-submenu item moves to the next breadcrumb menu if available.
        pop.addEventListener('keydown', (e) => {
          const item = e.target && e.target.closest ? e.target.closest('button.fw-menu-item') : null;
          if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'Backspace', 'Escape'].includes(e.key)) {
            _fwEnterKeyboardMenuMode();
            cancelClose();
          }
          if (!item || item.closest('[popover].fw-popover-submenu')) return;
          if (e.key === 'ArrowLeft' || e.key === 'Backspace') {
            const visible = getVisiblePairs();
            const idx = visible.findIndex(p => p.pop === pop);
            const prev = idx > 0 ? visible[idx - 1] : null;
            if (!prev) return;
            e.preventDefault();
            e.stopPropagation();
            openPair(prev.btn, prev.pop, 'active', true);
          } else if (e.key === 'ArrowRight' && !item.classList.contains('fw-submenu-trigger')) {
            const visible = getVisiblePairs();
            const idx = visible.findIndex(p => p.pop === pop);
            const next = idx >= 0 && idx < visible.length - 1 ? visible[idx + 1] : null;
            if (!next) return;
            e.preventDefault();
            e.stopPropagation();
            openPair(next.btn, next.pop, 'active', true);
          }
        });

        btn.addEventListener('pointerenter', (e) => {
          if (e.pointerType === 'touch' || _fwIsPointerSuppressed(e)) return;
          openPair(btn, pop, false);
        });
        btn.addEventListener('pointerleave', (e) => {
          if (e.pointerType === 'touch' || _fwIsPointerSuppressed(e)) return;
          scheduleClose();
        });
        pop.addEventListener('pointerenter', (e) => {
          if (e.pointerType === 'touch' || _fwIsPointerSuppressed(e)) return;
          cancelClose();
        });
        pop.addEventListener('pointerleave', (e) => {
          if (e.pointerType === 'touch' || _fwIsPointerSuppressed(e)) return;
          scheduleClose();
        });
      });
    });
  }

  /**
   * 13. Coordinated Expanding-Button Group (`.fw-expanding-group`).
   * Anchor-aware directional collapse: keeps already-expanded siblings on the
   * anchor side frozen so the hovered/focused item never shifts out from under
   * the pointer, while collapsing idle siblings on the expanding (free) side
   * after a short grace delay (`sideCollapseDelayMs`, default `min(collapseDelayMs, 300)`ms)
   * so brief pointer crossings never cause flicker.
   * Auto-detects anchor (`'left' | 'right' | 'center'`) from parent layout, or
   * honors `data-expand-anchor="left|right|center"` / `options.anchor`.
   */
  function initExpandingGroups(root, options) {
    if (typeof document === 'undefined') return;
    const opts = options || {};
    const collapseDelayMs = Math.max(0, opts.collapseDelayMs != null ? Number(opts.collapseDelayMs) : 450);
    const sideCollapseDelayMs = Math.max(
      0,
      opts.sideCollapseDelayMs != null ? Number(opts.sideCollapseDelayMs) : Math.min(collapseDelayMs, 300)
    );
    const scope = (root && typeof root.querySelectorAll === 'function') ? root : document;
    const itemSel = '.fw-expanding-btn, .fw-search-expand';

    function shouldKeepOpen(el) {
      return (el.matches && (el.matches(':hover') || el.matches(':focus-within') || el.matches(':focus-visible')))
        || el.getAttribute('aria-expanded') === 'true'
        || el.classList.contains('is-open');
    }

    function resolveAnchor(group) {
      const explicit = (group.dataset && group.dataset.expandAnchor) || opts.anchor || '';
      if (explicit === 'left' || explicit === 'right' || explicit === 'center') return explicit;
      const parent = group.parentElement;
      if (!parent || typeof window === 'undefined' || !window.getComputedStyle) return 'left';

      const ps = window.getComputedStyle(parent);
      const isRtl = ps.direction === 'rtl';
      const gr = group.getBoundingClientRect();
      const pr = parent.getBoundingClientRect();
      const pl = parseFloat(ps.paddingLeft) || 0;
      const padR = parseFloat(ps.paddingRight) || 0;
      const distLeft = gr.left - (pr.left + pl);
      const distRight = (pr.right - padR) - gr.right;

      if (ps.display.includes('flex') || ps.display.includes('grid')) {
        const jc = ps.justifyContent;
        if (jc === 'center') return 'center';
        if (jc === 'right') return 'right';
        if (jc === 'left') return 'left';
        if (jc === 'flex-end' || jc === 'end') return isRtl ? 'left' : 'right';

        const visibleKids = Array.from(parent.children).filter(c => {
          if (c.hidden) return false;
          const cs = window.getComputedStyle(c);
          if (cs.display === 'none' || cs.visibility === 'hidden' || cs.position === 'absolute' || cs.position === 'fixed') return false;
          if (gr.height > 0) {
            const cr = c.getBoundingClientRect();
            if (cr.bottom <= gr.top + 1 || cr.top >= gr.bottom - 1) return false;
          }
          return true;
        });
        const idx = visibleKids.indexOf(group);

        if (jc === 'space-between') {
          if (visibleKids.length >= 2 && idx !== -1) {
            if (idx === visibleKids.length - 1) return isRtl ? 'left' : 'right';
            if (idx === 0) return isRtl ? 'right' : 'left';
            return 'center';
          }
          return isRtl ? 'right' : 'left';
        }
        if (jc === 'space-around' || jc === 'space-evenly') return 'center';

        // flex-start / start / normal: detect margin-left: auto or flex-grow spacer pinning group right
        if (visibleKids.length >= 2 && idx === visibleKids.length - 1 && ps.flexWrap === 'nowrap' && pr.width > 0) {
          if (distRight <= 2 && distLeft > 24) return 'right';
        }
        return isRtl ? 'right' : 'left';
      }

      if (pr.width > 0 && gr.width > 0 && distRight + 4 < distLeft) return 'right';
      return isRtl ? 'right' : 'left';
    }

    scope.querySelectorAll('.fw-expanding-group').forEach(group => {
      if (group.dataset && group.dataset.fwExpandGroupBound === '1') return;
      if (group.dataset) group.dataset.fwExpandGroupBound = '1';

      let collapseTimer = null;
      const itemTimers = new Map();

      function getBaseItemWidth(el) {
        return el.offsetHeight || 38;
      }

      function getGroupBaseWidth() {
        const gs = window.getComputedStyle(group);
        const gap = parseFloat(gs.columnGap) || parseFloat(gs.gap) || 0;
        const kids = Array.from(group.children).filter(c => {
          if (c.hidden) return false;
          const cs = window.getComputedStyle(c);
          return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.position !== 'absolute' && cs.position !== 'fixed';
        });
        const overlaySearch = group.querySelector('.fw-search-expand.is-search-overlay');
        let sum = gap * Math.max(0, kids.length - 1);
        if (overlaySearch) sum += getBaseItemWidth(overlaySearch) + gap;
        kids.forEach(k => {
          sum += (k.matches && k.matches(itemSel)) ? getBaseItemWidth(k) : k.getBoundingClientRect().width;
        });
        return sum;
      }

      function isPinnedOpen(el) {
        return (el.matches && el.matches(':focus-within'))
          || el.getAttribute('aria-expanded') === 'true'
          || el.classList.contains('is-open');
      }

      function getAllToolbarSiblings() {
        const parent = group.parentElement;
        if (!parent || typeof window === 'undefined' || !window.getComputedStyle) return [];
        return Array.from(parent.children).filter(c => {
          if (c === group || c.hidden) return false;
          const cs = window.getComputedStyle(c);
          return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.position !== 'absolute' && cs.position !== 'fixed';
        });
      }

      function getSiblingNaturalWidth(sib) {
        const sr = sib.getBoundingClientRect();
        const cs = window.getComputedStyle(sib);
        const flexGrow = parseFloat(cs.flexGrow) || 0;
        if (flexGrow > 0 && cs.display.includes('flex') && sib.children.length > 0) {
          const gap = parseFloat(cs.columnGap) || parseFloat(cs.gap) || 0;
          const pad = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
          const kids = Array.from(sib.children).filter(k => {
            if (k.hidden) return false;
            const ks = window.getComputedStyle(k);
            return ks.display !== 'none' && ks.visibility !== 'hidden' && ks.position !== 'absolute' && ks.position !== 'fixed';
          });
          if (kids.length > 0) {
            const contentW = pad + gap * Math.max(0, kids.length - 1)
              + kids.reduce((acc, k) => acc + k.getBoundingClientRect().width, 0);
            return Math.min(sr.width, contentW);
          }
        }
        return sib.scrollWidth > sr.width + 1 ? sib.scrollWidth : sr.width;
      }

      function getAvailableRowSpace() {
        const parent = group.parentElement;
        if (!parent || typeof window === 'undefined' || !window.getComputedStyle) return Infinity;
        const ps = window.getComputedStyle(parent);
        const pl = parseFloat(ps.paddingLeft) || 0;
        const padR = parseFloat(ps.paddingRight) || 0;
        const colGap = parseFloat(ps.columnGap) || parseFloat(ps.gap) || 0;
        const parentInnerW = parent.clientWidth - pl - padR;
        if (parentInnerW <= 0) return Infinity;

        const baseW = getGroupBaseWidth();
        const allSiblings = getAllToolbarSiblings();

        // Check if the full collapsed toolbar fits on a single row first so wrapping
        // onto row 2 during expansion never fools the check into seeing an empty row.
        let allSibsW = 0;
        allSiblings.forEach(sib => {
          allSibsW += getSiblingNaturalWidth(sib) + colGap;
        });
        const singleRowFree = parentInnerW - (baseW + allSibsW);
        if (singleRowFree >= 0 || allSiblings.length === 0) {
          return singleRowFree;
        }

        // Toolbar already wraps even when collapsed — measure only siblings on this row.
        const gr = group.getBoundingClientRect();
        let rowSibsW = 0;
        allSiblings.forEach(sib => {
          const sr = sib.getBoundingClientRect();
          if (gr.height > 0 && (sr.bottom <= gr.top + 1 || sr.top >= gr.bottom - 1)) return;
          rowSibsW += getSiblingNaturalWidth(sib) + colGap;
        });
        return parentInnerW - (baseW + rowSibsW);
      }

      function getExpandExtraWidth(el) {
        const baseW = getBaseItemWidth(el);
        if (el.classList && el.classList.contains('fw-search-expand')) {
          return Math.max(0, 220 - baseW);
        }
        const span = el.querySelector('.fw-expanding-btn-label > span');
        if (!span || typeof document.createRange !== 'function') return 80;
        const range = document.createRange();
        range.selectNodeContents(span);
        const textW = Math.ceil(range.getBoundingClientRect().width);
        const iconEl = el.querySelector('.fw-expanding-btn-icon');
        const iconW = iconEl ? Math.ceil(iconEl.getBoundingClientRect().width) : Math.max(16, baseW - 12);
        // Expanded padding (6 + 14 = 20) + label gap (6) + borders (2)
        return Math.max(0, (iconW + textW + 28) - baseW);
      }

      const overlayTimers = new Map();

      function cancelOverlayTimer(searchEl) {
        const t = overlayTimers.get(searchEl);
        if (t) {
          clearTimeout(t);
          overlayTimers.delete(searchEl);
        }
      }

      function clearSearchOverlay(searchEl, immediate) {
        if (!searchEl) return;
        cancelOverlayTimer(searchEl);
        const finalize = () => {
          searchEl.classList.remove('is-search-overlay', 'is-search-closing');
          searchEl.style.removeProperty('--fw-search-overlay-w');
          searchEl.style.removeProperty('--fw-search-overlay-left');
          searchEl.style.removeProperty('--fw-search-overlay-right');
          if (!group.querySelector('.fw-search-expand.is-search-overlay')) {
            group.classList.remove('has-search-overlay');
            group.style.removeProperty('--fw-search-slot-w');
          }
        };
        if (immediate || !searchEl.classList.contains('is-search-overlay')) {
          finalize();
          return;
        }
        // Keep absolute positioning while animating back to icon width so siblings never shift.
        searchEl.classList.add('is-search-closing');
        overlayTimers.set(searchEl, setTimeout(() => {
          overlayTimers.delete(searchEl);
          if (searchEl.classList.contains('is-search-closing')) finalize();
        }, 235));
      }

      function activateSearchOverlay(searchEl) {
        const parent = group.parentElement;
        if (!parent || !searchEl) return;
        cancelOverlayTimer(searchEl);
        if (searchEl.classList.contains('is-search-overlay')) {
          searchEl.classList.remove('is-search-closing');
          return;
        }
        const gr = group.getBoundingClientRect();
        const sr = searchEl.getBoundingClientRect();
        const pr = parent.getBoundingClientRect();
        const gs = window.getComputedStyle(group);
        const gap = parseFloat(gs.columnGap) || parseFloat(gs.gap) || 0;
        const leftRoom = Math.max(0, Math.round(sr.right - pr.left - 12));
        const rightRoom = Math.max(0, Math.round(pr.right - sr.left - 12));
        group.style.setProperty('--fw-search-slot-w', `${Math.round(sr.width + gap)}px`);
        if (leftRoom >= 140 || leftRoom >= rightRoom) {
          searchEl.style.setProperty('--fw-search-overlay-left', 'auto');
          searchEl.style.setProperty('--fw-search-overlay-right', `${Math.max(0, Math.round(gr.right - sr.right))}px`);
          searchEl.style.setProperty('--fw-search-overlay-w', `${Math.min(220, leftRoom)}px`);
        } else {
          searchEl.style.setProperty('--fw-search-overlay-right', 'auto');
          searchEl.style.setProperty('--fw-search-overlay-left', `${Math.max(0, Math.round(sr.left - gr.left))}px`);
          searchEl.style.setProperty('--fw-search-overlay-w', `${Math.min(220, rightRoom)}px`);
        }
        group.classList.add('has-search-overlay');
        searchEl.classList.add('is-search-overlay');
      }

      function updateRoom(activeEl) {
        const freeRoom = getAvailableRowSpace();
        const items = Array.from(group.querySelectorAll(itemSel));
        const pinnedExtraByItem = new Map();
        let totalPinnedExtra = 0;

        items.forEach(el => {
          const isOverlay = el.classList.contains('is-search-overlay');
          const ext = (!isOverlay && !el.classList.contains('is-no-expand') && isPinnedOpen(el))
            ? getExpandExtraWidth(el)
            : 0;
          pinnedExtraByItem.set(el, ext);
          totalPinnedExtra += ext;
        });

        // If hovering/focusing an item would wrap alongside lingering non-pinned siblings,
        // collapse those siblings immediately so expansion stays on the same row.
        if (activeEl && items.includes(activeEl)) {
          const activeExtra = getExpandExtraWidth(activeEl);
          const otherPinned = totalPinnedExtra - (pinnedExtraByItem.get(activeEl) || 0);
          if (freeRoom >= otherPinned + activeExtra + 6) {
            let totalWithHover = otherPinned + activeExtra;
            items.forEach(el => {
              if (el !== activeEl && !isPinnedOpen(el) && el.classList.contains('is-expanded')) {
                totalWithHover += getExpandExtraWidth(el);
              }
            });
            if (totalWithHover + 6 > freeRoom) {
              items.forEach(el => {
                if (el !== activeEl && !isPinnedOpen(el) && el.classList.contains('is-expanded')) {
                  cancelItemCollapse(el);
                  el.classList.remove('is-expanded');
                }
              });
            }
          }
        }

        items.forEach(el => {
          const otherPinned = totalPinnedExtra - (pinnedExtraByItem.get(el) || 0);
          const remaining = freeRoom - otherPinned;
          const needed = getExpandExtraWidth(el) + 6;
          const fits = remaining >= needed;
          el.classList.toggle('is-no-expand', !fits);
          if (!fits) {
            el.classList.remove('is-expanded');
          } else if (el.classList.contains('fw-search-expand') && el.classList.contains('is-search-overlay')) {
            clearSearchOverlay(el, true);
          }
        });
      }

      group._fwUpdateRoom = updateRoom;

      function cancelCollapse() {
        if (collapseTimer) {
          clearTimeout(collapseTimer);
          collapseTimer = null;
        }
      }

      function cancelItemCollapse(el) {
        const t = itemTimers.get(el);
        if (t) {
          clearTimeout(t);
          itemTimers.delete(el);
        }
      }

      function cancelAllItemCollapses() {
        itemTimers.forEach(t => clearTimeout(t));
        itemTimers.clear();
      }

      function collapseIdle() {
        cancelAllItemCollapses();
        group.querySelectorAll(itemSel).forEach(el => {
          if (!shouldKeepOpen(el)) el.classList.remove('is-expanded');
        });
      }

      function scheduleFreeSideCollapse(activeEl) {
        cancelItemCollapse(activeEl);
        const anchor = resolveAnchor(group);
        if (anchor === 'center') {
          cancelAllItemCollapses();
          return;
        }
        const activeRect = activeEl.getBoundingClientRect();
        group.querySelectorAll(itemSel).forEach(el => {
          if (el === activeEl) return;
          const elRect = el.getBoundingClientRect();
          const isFreeSide = anchor === 'right'
            ? elRect.left < activeRect.left
            : elRect.left > activeRect.left;
          if (!isFreeSide) {
            // Now on the anchor side — cancel any pending collapse so activeEl never shifts.
            cancelItemCollapse(el);
            return;
          }
          if (shouldKeepOpen(el) || !el.classList.contains('is-expanded')) {
            cancelItemCollapse(el);
            return;
          }
          if (sideCollapseDelayMs === 0) {
            cancelItemCollapse(el);
            el.classList.remove('is-expanded');
            return;
          }
          if (!itemTimers.has(el)) {
            itemTimers.set(el, setTimeout(() => {
              itemTimers.delete(el);
              if (!shouldKeepOpen(el)) el.classList.remove('is-expanded');
            }, sideCollapseDelayMs));
          }
        });
      }

      group.addEventListener('pointerenter', (e) => {
        if (e.pointerType === 'touch') return;
        cancelCollapse();
        updateRoom();
      });
      group.addEventListener('pointerleave', (e) => {
        if (e.pointerType === 'touch') return;
        cancelCollapse();
        cancelAllItemCollapses();
        collapseTimer = setTimeout(collapseIdle, collapseDelayMs);
      });
      group.querySelectorAll(itemSel).forEach(el => {
        el.addEventListener('pointerenter', (e) => {
          if (e.pointerType === 'touch') return;
          cancelCollapse();
          updateRoom(el);
          if (el.classList.contains('is-no-expand')) return;
          el.classList.add('is-expanded');
          scheduleFreeSideCollapse(el);
        });
        el.addEventListener('focusin', () => {
          cancelCollapse();
          updateRoom(el);
          if (el.classList.contains('fw-search-expand') && el.classList.contains('is-no-expand')) {
            activateSearchOverlay(el);
            return;
          }
          if (el.classList.contains('is-no-expand')) return;
          scheduleFreeSideCollapse(el);
        });
        if (el.classList.contains('fw-search-expand')) {
          el.addEventListener('focusout', (ev) => {
            if (el.contains(ev.relatedTarget)) return;
            const input = el.querySelector('input');
            if (!input || !input.value.trim()) {
              clearSearchOverlay(el);
            }
          });
        }
      });

      if (typeof ResizeObserver !== 'undefined' && group.parentElement) {
        const ro = new ResizeObserver(() => updateRoom());
        ro.observe(group.parentElement);
      }
      updateRoom();
    });

    // Auto-sync aria-expanded & clean up .is-expanded for any popover-triggering expanding button
    scope.querySelectorAll('.fw-expanding-btn[popovertarget]').forEach(btn => {
      if (btn.dataset && btn.dataset.fwExpandPopBound === '1') return;
      const targetId = btn.getAttribute('popovertarget');
      const pop = targetId ? document.getElementById(targetId) : null;
      if (!pop) return;
      if (btn.dataset) btn.dataset.fwExpandPopBound = '1';
      btn.setAttribute('aria-expanded', pop.matches && pop.matches(':popover-open') ? 'true' : 'false');
      pop.addEventListener('toggle', (ev) => {
        btn.setAttribute('aria-expanded', ev.newState === 'open' ? 'true' : 'false');
        const grp = btn.closest('.fw-expanding-group');
        if (ev.newState === 'closed') {
          if (!grp || !grp.matches(':hover')) btn.classList.remove('is-expanded');
        }
        if (grp && typeof grp._fwUpdateRoom === 'function') grp._fwUpdateRoom();
      });
    });
  }

  /**
   * 15. Clickable Data-Table Rows (`tr[data-row-clickable="true"]`).
   * Delegates click (and Enter/Space on directly focused rows) to `onRowClick(rowId, tr, event)`,
   * automatically ignoring clicks inside interactive controls, split pills, or text selections.
   */
  function initClickableRows(container, options) {
    if (!container || typeof container.addEventListener !== 'function') return () => {};
    const opts = options || {};
    const rowSel = opts.rowSelector || 'tr[data-row-clickable="true"]';
    const ignoreSel = opts.ignoreSelector || (
      'a, button, input, select, textarea, label, summary, [role="button"], [role="checkbox"], [role="link"], '
      + '[contenteditable], .fw-split-pill-part, .fw-row-expand-btn, .fw-check, .fw-inline-trigger, [data-no-row-click]'
    );
    const getRowId = typeof opts.getRowId === 'function'
      ? opts.getRowId
      : (tr) => (tr.dataset ? tr.dataset.rowId : tr.getAttribute('data-row-id'));
    const onRowClick = typeof opts.onRowClick === 'function' ? opts.onRowClick : null;
    if (!onRowClick) return () => {};

    function shouldIgnore(target, row) {
      const hit = target && typeof target.closest === 'function' ? target.closest(ignoreSel) : null;
      return Boolean(hit && row.contains(hit));
    }

    function hasTextSelection(row) {
      if (typeof window === 'undefined' || typeof window.getSelection !== 'function') return false;
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !String(sel).trim()) return false;
      return Boolean(sel.anchorNode && row.contains(sel.anchorNode));
    }

    function onClick(e) {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const row = e.target && typeof e.target.closest === 'function' ? e.target.closest(rowSel) : null;
      if (!row || !container.contains(row)) return;
      if (shouldIgnore(e.target, row) || hasTextSelection(row)) return;
      onRowClick(getRowId(row), row, e);
    }

    function onKeyDown(e) {
      if (e.defaultPrevented || (e.key !== 'Enter' && e.key !== ' ')) return;
      const row = e.target;
      if (!row || !row.matches || !row.matches(rowSel) || !container.contains(row)) return;
      e.preventDefault();
      onRowClick(getRowId(row), row, e);
    }

    container.addEventListener('click', onClick);
    container.addEventListener('keydown', onKeyDown);
    return () => {
      container.removeEventListener('click', onClick);
      container.removeEventListener('keydown', onKeyDown);
    };
  }

  /**
   * 16. Priority-Based Responsive Table Columns (`data-col-priority="1..N"`).
   * Observes the table's scroll wrapper (`.table-wrap`) with ResizeObserver and
   * hides columns with the highest `data-col-priority` first whenever content
   * would overflow horizontally (priority `1` or omitted stays visible).
   * Automatically re-applies hidden states after `tbody` re-renders via
   * MutationObserver, keeps `.fw-expand-row` / empty-state `colspan`s synced,
   * and fires `onChange(hiddenColumns)` so expanded rows can surface hidden data.
   */
  function initResponsiveColumns(tableEl, options) {
    if (!tableEl || typeof window === 'undefined') return null;
    const opts = options || {};
    const wrap = opts.container || tableEl.closest('.table-wrap') || tableEl.parentElement;
    const theadRow = tableEl.querySelector('thead tr');
    const tbody = tableEl.querySelector('tbody');
    if (!wrap || !theadRow || !tbody) return null;

    const headerCells = Array.from(theadRow.children);
    const colMeta = headerCells.map((th, idx) => {
      const explicitPrio = opts.priorities && (
        opts.priorities[th.dataset && th.dataset.colKey] != null
          ? opts.priorities[th.dataset.colKey]
          : opts.priorities[idx]
      );
      const rawPrio = explicitPrio != null ? explicitPrio : th.getAttribute('data-col-priority');
      const priority = Number(rawPrio) || 1;
      const label = (th.textContent || '').replace(/[↑↓]/g, '').trim() || `Column ${idx + 1}`;
      return {
        index: idx,
        key: (th.dataset && th.dataset.colKey) || label.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
        label: label,
        priority: priority,
        th: th
      };
    });

    const hideOrder = colMeta
      .filter(c => c.priority > 1)
      .sort((a, b) => (b.priority - a.priority) || (b.index - a.index));

    let hiddenSet = new Set();
    let rafId = null;
    let isMutating = false;
    let lastSig = '';
    const stackBreakpoint = Number(opts.stackBreakpoint) || 640;

    function applyHiddenToDom(nextSet) {
      isMutating = true;
      try {
        colMeta.forEach(col => {
          if (nextSet.has(col.index)) col.th.setAttribute('data-col-hidden', 'true');
          else col.th.removeAttribute('data-col-hidden');
        });
        const visibleCount = Math.max(1, colMeta.length - nextSet.size);
        Array.from(tbody.rows).forEach(tr => {
          const cells = Array.from(tr.cells);
          if (cells.length === 1 && cells[0].hasAttribute('colspan')) {
            cells[0].setAttribute('colspan', String(visibleCount));
            return;
          }
          cells.forEach((cell, idx) => {
            if (nextSet.has(idx)) cell.setAttribute('data-col-hidden', 'true');
            else cell.removeAttribute('data-col-hidden');
          });
        });
      } finally {
        isMutating = false;
      }
    }

    function getHiddenColumns() {
      return colMeta.filter(c => hiddenSet.has(c.index)).map(c => ({
        index: c.index, key: c.key, label: c.label, priority: c.priority
      }));
    }

    function applyColumnVisibility(colIdx, hide) {
      isMutating = true;
      try {
        const th = colMeta[colIdx] && colMeta[colIdx].th;
        if (th) {
          if (hide) th.setAttribute('data-col-hidden', 'true');
          else th.removeAttribute('data-col-hidden');
        }
        const rows = tbody.rows;
        for (let r = 0; r < rows.length; r++) {
          const cells = rows[r].cells;
          if (cells.length === 1 && cells[0].hasAttribute('colspan')) continue;
          const cell = cells[colIdx];
          if (!cell) continue;
          if (hide) cell.setAttribute('data-col-hidden', 'true');
          else cell.removeAttribute('data-col-hidden');
        }
      } finally {
        isMutating = false;
      }
    }

    function syncColspans(hiddenCount) {
      isMutating = true;
      try {
        const visibleCount = Math.max(1, colMeta.length - hiddenCount);
        const rows = tbody.rows;
        for (let r = 0; r < rows.length; r++) {
          const cells = rows[r].cells;
          if (cells.length === 1 && cells[0].hasAttribute('colspan')) {
            cells[0].setAttribute('colspan', String(visibleCount));
          }
        }
      } finally {
        isMutating = false;
      }
    }

    function measureAndUpdate(forceNotify) {
      if (hideOrder.length === 0) return;
      const clientW = wrap.clientWidth;
      const isStacked = tableEl.classList.contains('responsive-stack') && clientW < stackBreakpoint;
      const nextSet = new Set();

      if (!isStacked && clientW > 0) {
        // Fast path: if table currently fits with zero hidden columns, skip toggling DOM completely.
        if (hiddenSet.size > 0) {
          applyHiddenToDom(nextSet);
        }
        if (wrap.scrollWidth > clientW + 1) {
          // Toggle one column at a time instead of rewriting every cell in every column each iteration.
          for (let i = 0; i < hideOrder.length; i++) {
            const colIdx = hideOrder[i].index;
            nextSet.add(colIdx);
            applyColumnVisibility(colIdx, true);
            if (wrap.scrollWidth <= clientW + 1) break;
          }
          syncColspans(nextSet.size);
        }
      } else if (hiddenSet.size > 0) {
        applyHiddenToDom(nextSet);
      }

      hiddenSet = nextSet;
      const sig = Array.from(nextSet).sort((a, b) => a - b).join(',');
      if (forceNotify || sig !== lastSig) {
        lastSig = sig;
        if (typeof opts.onChange === 'function') opts.onChange(getHiddenColumns());
      }
    }

    function scheduleMeasure() {
      if (rafId != null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        measureAndUpdate(false);
      });
    }

    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scheduleMeasure) : null;
    if (ro) ro.observe(wrap);
    const mo = typeof MutationObserver !== 'undefined'
      ? new MutationObserver(() => {
          if (isMutating) return;
          applyHiddenToDom(hiddenSet);
          scheduleMeasure();
        })
      : null;
    if (mo) mo.observe(tbody, { childList: true });

    measureAndUpdate(true);

    return {
      update: () => measureAndUpdate(true),
      getHiddenColumns: getHiddenColumns,
      isColumnHidden: (indexOrKey) => colMeta.some(c =>
        hiddenSet.has(c.index) && (c.index === indexOrKey || c.key === indexOrKey)
      ),
      destroy: () => {
        if (rafId != null) cancelAnimationFrame(rafId);
        if (ro) ro.disconnect();
        if (mo) mo.disconnect();
        applyHiddenToDom(new Set());
      }
    };
  }

  /**
   * 17. Automatic Sidebar-to-Breadcrumb Menu Sync.
   * Mirrors sidebar groups (`.nav-group-section`), items (`.sidebar-item`),
   * icons (`.sidebar-icon`), live counts (`.sidebar-count`), and optional
   * nested sub-navs (`.sidebar-subnav .sidebar-subitem`) directly into the
   * topbar breadcrumb triggers & popover menus. Clicking any menu item simply
   * delegates to the matching sidebar button — zero duplicated navigation config.
   */
  function syncBreadcrumbsFromSidebar(sidebarEl, options) {
    if (!sidebarEl || typeof document === 'undefined') return null;
    const opts = options || {};
    const showIcons = opts.showIcons !== false;
    const expandSubmenus = opts.expandSubmenus !== false;
    const sectionPop = typeof opts.sectionPop === 'string' ? document.getElementById(opts.sectionPop) : opts.sectionPop;
    const itemPop = typeof opts.itemPop === 'string' ? document.getElementById(opts.itemPop) : opts.itemPop;
    const subPop = typeof opts.subPop === 'string' ? document.getElementById(opts.subPop) : opts.subPop;
    const sectionList = opts.sectionList || (sectionPop && sectionPop.querySelector('.fw-menu-body'));
    const itemList = opts.itemList || (itemPop && itemPop.querySelector('.fw-menu-body'));
    const subList = opts.subList || (subPop && subPop.querySelector('.fw-menu-body'));
    const sectionLabelEl = typeof opts.sectionLabel === 'string' ? document.getElementById(opts.sectionLabel) : opts.sectionLabel;
    const sectionIconEl = typeof opts.sectionIcon === 'string' ? document.getElementById(opts.sectionIcon) : opts.sectionIcon;
    const itemLabelEl = typeof opts.itemLabel === 'string' ? document.getElementById(opts.itemLabel) : opts.itemLabel;
    const itemIconEl = typeof opts.itemIcon === 'string' ? document.getElementById(opts.itemIcon) : opts.itemIcon;
    const subLabelEl = typeof opts.subLabel === 'string' ? document.getElementById(opts.subLabel) : opts.subLabel;
    const subSepEl = typeof opts.subSep === 'string' ? document.getElementById(opts.subSep) : opts.subSep;
    const subWrapEl = typeof opts.subWrap === 'string' ? document.getElementById(opts.subWrap) : opts.subWrap;
    const CHEVRON_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 6 15 12 9 18"/></svg>';

    [sectionPop, itemPop, subPop].forEach(pop => {
      if (pop && expandSubmenus) initCascadingMenu(pop, opts);
    });

    function stripIds(node) {
      if (!node) return node;
      if (node.removeAttribute) node.removeAttribute('id');
      if (node.querySelectorAll) {
        node.querySelectorAll('[id]').forEach(el => el.removeAttribute('id'));
      }
      return node;
    }

    function readText(el) {
      return el ? String(el.textContent || '').replace(/\s+/g, ' ').trim() : '';
    }

    function findSubnavForItem(itemBtn) {
      const next = itemBtn ? itemBtn.nextElementSibling : null;
      if (!next || !next.classList) return null;
      if (next.classList.contains('sidebar-subnav')) return next;
      if (next.classList.contains('sidebar-subnav-collapse')) return next.querySelector('.sidebar-subnav');
      return null;
    }

    function getSubItemsForItem(itemBtn) {
      const subnav = findSubnavForItem(itemBtn);
      return subnav ? Array.from(subnav.querySelectorAll('.sidebar-subitem')) : [];
    }

    function readSidebarModel() {
      const sections = Array.from(sidebarEl.querySelectorAll('.nav-group-section'));
      if (sections.length === 0) {
        const items = Array.from(sidebarEl.querySelectorAll('.sidebar-item'));
        return [{ label: '', iconEl: null, accent: '', isActionGroup: false, items: items, hasActive: items.some(b => b.classList.contains('active')) }];
      }
      return sections.map(sec => {
        const labelEl = sec.querySelector('.nav-group-title > span:not(.nav-group-icon)')
          || sec.querySelector('.nav-group-label > span')
          || sec.querySelector('.nav-group-label');
        const items = Array.from(sec.querySelectorAll('.sidebar-item'));
        const accent = sec.getAttribute('data-nav-accent')
          || (sec.style && sec.style.getPropertyValue ? sec.style.getPropertyValue('--nav-accent').trim() : '');
        const isActionGroup = (sec.dataset && sec.dataset.navMode === 'actions')
          || (items.length > 0 && !items.some(b => b.hasAttribute('data-view') || b.classList.contains('active')));
        return {
          label: readText(labelEl),
          iconEl: sec.querySelector('.nav-group-icon'),
          accent: accent,
          isActionGroup: isActionGroup,
          items: items,
          hasActive: items.some(b => b.classList.contains('active'))
        };
      }).filter(g => g.items.length > 0);
    }

    function applyNavAccent(el, accent) {
      if (!el || !accent) return;
      if (/^#/.test(accent)) {
        el.setAttribute('data-nav-accent', 'custom');
        el.style.setProperty('--nav-accent', accent);
      } else {
        el.setAttribute('data-nav-accent', accent);
      }
    }

    function buildMenuItem({ id, label, iconEl, countText, accent, active, submenuId, onClick }) {
      const btn = document.createElement('button');
      btn.type = 'button';
      if (id) btn.id = id;
      btn.className = 'fw-menu-item' + (active ? ' active' : '') + (submenuId ? ' fw-submenu-trigger' : '');
      applyNavAccent(btn, accent);

      const left = document.createElement('span');
      left.className = 'fw-menu-item-left';
      if (showIcons && iconEl) {
        const iconWrap = document.createElement('span');
        iconWrap.className = 'fw-menu-item-icon';
        iconWrap.setAttribute('aria-hidden', 'true');
        const cloned = stripIds(iconEl.cloneNode(true));
        if (cloned.classList && (cloned.classList.contains('sidebar-icon') || cloned.classList.contains('nav-group-icon'))) {
          while (cloned.firstChild) iconWrap.appendChild(cloned.firstChild);
        } else {
          iconWrap.appendChild(cloned);
        }
        left.appendChild(iconWrap);
      }
      const textSpan = document.createElement('span');
      textSpan.className = 'fw-menu-item-label';
      textSpan.textContent = label;
      left.appendChild(textSpan);
      btn.appendChild(left);

      if (countText || submenuId) {
        const end = document.createElement('span');
        end.className = 'fw-menu-item-end';
        if (countText) {
          const count = document.createElement('span');
          count.className = 'fw-menu-item-count';
          count.textContent = countText;
          end.appendChild(count);
        }
        if (submenuId) {
          const chev = document.createElement('span');
          chev.className = 'fw-menu-item-chevron';
          chev.setAttribute('aria-hidden', 'true');
          chev.innerHTML = CHEVRON_SVG;
          end.appendChild(chev);
        }
        btn.appendChild(end);
      }

      if (submenuId) {
        btn.setAttribute('aria-haspopup', 'menu');
        btn.setAttribute('aria-expanded', 'false');
        btn.setAttribute('popovertarget', submenuId);
      } else if (typeof onClick === 'function') {
        btn.addEventListener('click', onClick);
      }
      return btn;
    }

    function createSubmenuPopover(id, labelledById) {
      const pop = document.createElement('div');
      pop.id = id;
      pop.setAttribute('popover', 'auto');
      pop.className = 'fw-popover fw-popover-submenu';
      const body = document.createElement('div');
      body.className = 'fw-menu-body';
      body.setAttribute('focusgroup', 'menu nomemory');
      if (labelledById) body.setAttribute('aria-labelledby', labelledById);
      pop.appendChild(body);
      return { pop: pop, body: body };
    }

    function ensureFocusgroup(listEl, popEl) {
      if (!listEl) return;
      if (!listEl.hasAttribute('focusgroup')) listEl.setAttribute('focusgroup', 'menu nomemory');
      if (popEl && popEl.id && !listEl.hasAttribute('aria-labelledby')) {
        const trig = document.querySelector(`.fw-crumb-btn[popovertarget="${popEl.id}"]`);
        if (trig && trig.id) listEl.setAttribute('aria-labelledby', trig.id);
      }
    }

    function hidePop(pop) {
      if (pop && pop.matches && pop.matches(':popover-open')) {
        try { pop.hidePopover(); } catch (e) {}
      }
    }

    function isPopOpen(pop) {
      return Boolean(pop && pop.matches && pop.matches(':popover-open'));
    }

    function hasOpenSubmenu(pop) {
      return Boolean(pop && pop.querySelector && pop.querySelector(':popover-open'));
    }

    function appendSubItems(container, subItems, accent, activeSubItem, rootPop) {
      subItems.forEach(subBtn => {
        const labelEl = subBtn.querySelector('.sidebar-item-label') || subBtn.querySelector('span:not(.tabular-nums):not(.sidebar-count):not(.sidebar-icon)') || subBtn;
        const countEl = subBtn.querySelector('.sidebar-count, .tabular-nums');
        container.appendChild(buildMenuItem({
          label: readText(labelEl),
          iconEl: subBtn.querySelector('.sidebar-icon'),
          countText: readText(countEl),
          accent: accent,
          active: subBtn === activeSubItem,
          onClick: () => {
            hidePop(rootPop);
            subBtn.click();
          }
        }));
      });
    }

    function appendGroupItems(container, group, activeItem, activeSubItem, rootPop, idPrefix) {
      group.items.forEach((itemBtn, idx) => {
        const label = readText(itemBtn.querySelector('.sidebar-item-label') || itemBtn);
        const count = readText(itemBtn.querySelector('.sidebar-count'));
        const subItems = expandSubmenus ? getSubItemsForItem(itemBtn) : [];
        if (subItems.length > 0) {
          const trigId = `${idPrefix}-i${idx}`;
          const subId = `${trigId}-sub`;
          container.appendChild(buildMenuItem({
            id: trigId,
            label: label,
            iconEl: itemBtn.querySelector('.sidebar-icon'),
            countText: count,
            accent: group.accent,
            active: itemBtn === activeItem,
            submenuId: subId
          }));
          const sub = createSubmenuPopover(subId, trigId);
          appendSubItems(sub.body, subItems, group.accent, itemBtn === activeItem ? activeSubItem : null, rootPop);
          container.appendChild(sub.pop);
        } else {
          container.appendChild(buildMenuItem({
            label: label,
            iconEl: itemBtn.querySelector('.sidebar-icon'),
            countText: count,
            accent: group.accent,
            active: itemBtn === activeItem,
            onClick: () => {
              hidePop(rootPop);
              itemBtn.click();
            }
          }));
        }
      });
    }

    function sync(forceMenus) {
      const groups = readSidebarModel();
      if (groups.length === 0) return;
      const activeGroup = groups.find(g => g.hasActive) || groups[0];
      const activeItem = activeGroup.items.find(b => b.classList.contains('active')) || activeGroup.items[0];
      if (!activeItem) return;
      const activeItemLabel = readText(activeItem.querySelector('.sidebar-item-label') || activeItem);
      const activeItemIcon = activeItem.querySelector('.sidebar-icon');
      const subItems = getSubItemsForItem(activeItem);
      const activeSubItem = subItems.find(b => b.classList.contains('active')) || subItems[0] || null;

      if (sectionLabelEl && activeGroup.label) sectionLabelEl.textContent = activeGroup.label;
      if (sectionIconEl) {
        sectionIconEl.innerHTML = '';
        const secIconSrc = activeGroup.iconEl || (!activeGroup.label ? activeItemIcon : null);
        if (showIcons && secIconSrc) {
          const cloned = stripIds(secIconSrc.cloneNode(true));
          if (cloned.classList && cloned.classList.contains('nav-group-icon') && String(cloned.tagName).toLowerCase() !== 'svg') {
            while (cloned.firstChild) sectionIconEl.appendChild(cloned.firstChild);
          } else {
            sectionIconEl.appendChild(cloned);
          }
          sectionIconEl.hidden = false;
        } else {
          sectionIconEl.hidden = true;
        }
      }
      if (itemLabelEl) itemLabelEl.textContent = activeItemLabel;
      if (itemIconEl) {
        itemIconEl.innerHTML = '';
        if (showIcons && activeItemIcon) {
          const cloned = stripIds(activeItemIcon.cloneNode(true));
          while (cloned.firstChild) itemIconEl.appendChild(cloned.firstChild);
          itemIconEl.hidden = false;
        } else {
          itemIconEl.hidden = true;
        }
      }

      // Only rebuild popover option lists when explicitly requested or open without active child submenus.
      const canRebuildSection = sectionList && (forceMenus === 'section' || forceMenus === true || (isPopOpen(sectionPop) && !hasOpenSubmenu(sectionPop)));
      if (canRebuildSection) {
        ensureFocusgroup(sectionList, sectionPop);
        sectionList.innerHTML = '';
        const viewGroups = groups.filter(g => !g.isActionGroup);
        const actionGroups = groups.filter(g => g.isActionGroup);
        const prefix = (sectionPop && sectionPop.id) ? sectionPop.id : 'fw-sec';
        viewGroups.forEach((group, gIdx) => {
          const firstItem = group.items[0];
          const label = group.label || readText(firstItem.querySelector('.sidebar-item-label') || firstItem);
          const iconEl = group.iconEl || (group.label ? null : firstItem.querySelector('.sidebar-icon'));
          if (expandSubmenus && group.items.length > 0) {
            const trigId = `${prefix}-g${gIdx}`;
            const subId = `${trigId}-sub`;
            sectionList.appendChild(buildMenuItem({
              id: trigId,
              label: label,
              iconEl: iconEl,
              accent: group.accent,
              active: group === activeGroup,
              submenuId: subId
            }));
            const sub = createSubmenuPopover(subId, trigId);
            appendGroupItems(sub.body, group, activeItem, activeSubItem, sectionPop, trigId);
            sectionList.appendChild(sub.pop);
          } else {
            sectionList.appendChild(buildMenuItem({
              label: label,
              iconEl: iconEl,
              accent: group.accent,
              active: group === activeGroup,
              onClick: () => {
                hidePop(sectionPop);
                if (firstItem) firstItem.click();
              }
            }));
          }
        });
        actionGroups.forEach(group => {
          if (viewGroups.length > 0 || sectionList.children.length > 0) {
            const divider = document.createElement('hr');
            divider.className = 'fw-menu-divider';
            divider.setAttribute('aria-hidden', 'true');
            sectionList.appendChild(divider);
          }
          if (group.label) {
            const hdr = document.createElement('div');
            hdr.className = 'fw-menu-section-label';
            applyNavAccent(hdr, group.accent);
            hdr.textContent = group.label;
            sectionList.appendChild(hdr);
          }
          group.items.forEach(itemBtn => {
            sectionList.appendChild(buildMenuItem({
              label: readText(itemBtn.querySelector('.sidebar-item-label') || itemBtn),
              iconEl: itemBtn.querySelector('.sidebar-icon'),
              countText: readText(itemBtn.querySelector('.sidebar-count')),
              accent: group.accent,
              active: itemBtn === activeItem,
              onClick: () => {
                hidePop(sectionPop);
                itemBtn.click();
              }
            }));
          });
        });
      }

      const canRebuildItem = itemList && (forceMenus === 'item' || forceMenus === true || (isPopOpen(itemPop) && !hasOpenSubmenu(itemPop)));
      if (canRebuildItem) {
        ensureFocusgroup(itemList, itemPop);
        itemList.innerHTML = '';
        const prefix = (itemPop && itemPop.id) ? itemPop.id : 'fw-itm';
        appendGroupItems(itemList, activeGroup, activeItem, activeSubItem, itemPop, prefix);
      }

      const hasSub = subItems.length > 0;
      if (subSepEl) subSepEl.hidden = !hasSub;
      if (subWrapEl) subWrapEl.hidden = !hasSub;
      if (hasSub && subLabelEl && activeSubItem) {
        subLabelEl.textContent = readText(activeSubItem.querySelector('span:first-child') || activeSubItem);
      }
      if (subList && (forceMenus === 'sub' || forceMenus === true || isPopOpen(subPop))) {
        ensureFocusgroup(subList, subPop);
        subList.innerHTML = '';
        appendSubItems(subList, subItems, activeGroup.accent, activeSubItem, subPop);
      }
    }

    let rafId = null;
    function scheduleSync() {
      if (rafId != null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        sync(false);
      });
    }

    const mo = typeof MutationObserver !== 'undefined'
      ? new MutationObserver(scheduleSync)
      : null;
    if (mo) mo.observe(sidebarEl, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class'] });

    const pops = [
      { el: sectionPop, key: 'section' },
      { el: itemPop, key: 'item' },
      { el: subPop, key: 'sub' }
    ].filter(p => p.el);
    const popListeners = pops.map(p => {
      const fn = (ev) => {
        if (ev.target === p.el && ev.newState === 'open') sync(p.key);
      };
      p.el.addEventListener('beforetoggle', fn);
      return { el: p.el, fn: fn };
    });

    sync(true);

    return {
      sync: () => sync(true),
      destroy: () => {
        if (rafId != null) cancelAnimationFrame(rafId);
        if (mo) mo.disconnect();
        popListeners.forEach(p => p.el.removeEventListener('beforetoggle', p.fn));
      }
    };
  }

  /**
   * 17. Top Bar Button Navigation (`.fw-topbar-nav`, `.topnav-tabs`).
   * Adds roving ArrowLeft/ArrowRight/Home/End keyboard navigation for tablists
   * and optional click/selection syncing without requiring a sidebar.
   */
  function initTopnav(root, options) {
    if (typeof document === 'undefined') return;
    const opts = options || {};
    const onSelect = typeof opts.onSelect === 'function' ? opts.onSelect : null;
    const scope = (root && typeof root.querySelectorAll === 'function') ? root : document;

    scope.querySelectorAll('.fw-topbar-nav, .topnav-tabs').forEach(nav => {
      if (nav.dataset && nav.dataset.fwTopnavBound === '1') return;
      if (nav.dataset) nav.dataset.fwTopnavBound = '1';
      const isTablist = nav.getAttribute('role') === 'tablist';

      function getButtons() {
        return Array.from(nav.querySelectorAll('.fw-topbar-btn, .topnav-tab'))
          .filter(el => !el.disabled && !el.hidden && el.offsetParent !== null);
      }

      if (isTablist) {
        const btns = getButtons();
        btns.forEach((btn, idx) => {
          if (!btn.hasAttribute('tabindex')) {
            const active = btn.getAttribute('aria-selected') === 'true' || btn.classList.contains('active');
            btn.setAttribute('tabindex', active || (!btns.some(b => b.getAttribute('aria-selected') === 'true' || b.classList.contains('active')) && idx === 0) ? '0' : '-1');
          }
        });
      }

      nav.addEventListener('keydown', (e) => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
        const btns = getButtons();
        const idx = btns.indexOf(e.target.closest('.fw-topbar-btn, .topnav-tab'));
        if (idx === -1 || btns.length < 2) return;
        let nextIdx = idx;
        if (e.key === 'ArrowRight') nextIdx = (idx + 1) % btns.length;
        else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + btns.length) % btns.length;
        else if (e.key === 'Home') nextIdx = 0;
        else if (e.key === 'End') nextIdx = btns.length - 1;
        e.preventDefault();
        const nextBtn = btns[nextIdx];
        if (isTablist) {
          btns.forEach(b => b.setAttribute('tabindex', b === nextBtn ? '0' : '-1'));
        }
        nextBtn.focus();
        if (typeof nextBtn.scrollIntoView === 'function') {
          try { nextBtn.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (err) {}
        }
        if (isTablist && opts.activateOnArrow !== false) nextBtn.click();
      });

      if (onSelect) {
        nav.addEventListener('click', (e) => {
          const btn = e.target.closest('.fw-topbar-btn, .topnav-tab');
          if (!btn || !nav.contains(btn) || btn.disabled) return;
          onSelect(btn, btn.getAttribute('data-nav-target') || btn.id || '', nav);
        });
      }
    });
  }

  /**
   * 18. Numeric Quantity Steppers (`.fw-qty-stepper` + `[data-qty-target]` quick chips).
   * Respects `min`, `max`, and `step` attributes and dispatches `input`/`change`.
   */
  function initQtySteppers(root) {
    if (typeof document === 'undefined') return;
    const scope = (root && typeof root.querySelectorAll === 'function') ? root : document;

    function applyValue(input, nextVal) {
      const min = input.min !== '' ? Number(input.min) : -Infinity;
      const max = input.max !== '' ? Number(input.max) : Infinity;
      const step = input.step && input.step !== 'any' ? Math.max(0.0001, Number(input.step)) : 1;
      let val = Number.isFinite(nextVal) ? nextVal : (Number.isFinite(min) ? min : 0);
      val = Math.max(min, Math.min(max, val));
      if (Number.isFinite(min) && step > 1) {
        val = min + Math.round((val - min) / step) * step;
        val = Math.max(min, Math.min(max, val));
      }
      input.value = String(val);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }

    scope.querySelectorAll('.fw-qty-stepper').forEach(stepper => {
      if (stepper.dataset && stepper.dataset.fwQtyBound === '1') return;
      if (stepper.dataset) stepper.dataset.fwQtyBound = '1';
      const input = stepper.querySelector('.fw-qty-input, input[type="number"]');
      if (!input) return;
      stepper.querySelectorAll('[data-qty-delta]').forEach(btn => {
        btn.addEventListener('click', () => {
          const delta = Number(btn.getAttribute('data-qty-delta')) || 0;
          const step = input.step && input.step !== 'any' ? Number(input.step) : 1;
          const cur = input.value === '' ? (Number(input.min) || 0) : Number(input.value);
          applyValue(input, cur + delta * (Math.abs(delta) === 1 ? step : 1));
        });
      });
    });

    scope.querySelectorAll('[data-qty-target][data-qty-value]').forEach(chip => {
      if (chip.dataset && chip.dataset.fwQtyChipBound === '1') return;
      if (chip.dataset) chip.dataset.fwQtyChipBound = '1';
      chip.addEventListener('click', () => {
        const targetId = chip.getAttribute('data-qty-target');
        const input = targetId ? document.getElementById(targetId) : null;
        if (!input) return;
        applyValue(input, Number(chip.getAttribute('data-qty-value')));
      });
    });
  }

  /**
   * Declarative, config-driven Data Table builder for GAS HtmlService & vanilla/Alpine apps.
   * Composes `createTableView()`, `renderPagination()`, `initResponsiveColumns()`, and
   * `initExpandingGroups()` inside a single `.fw-table-card` shell with integrated toolbar,
   * optional segmented filter tabs (with live counts), expandable search, in-place bulk bar,
   * sortable columns, expandable detail rows (auto-surfacing hidden responsive columns),
   * XSS-safe default escaping, and a clean `{ setRows, setFilter, setQuery, setSort, ... }` API.
   *
   * @param {string|Element} target CSS selector or mount element.
   * @param {Object} config Table configuration.
   */
  function createDataTable(target, config) {
    if (typeof document === 'undefined') return null;
    const mount = typeof target === 'string' ? document.querySelector(target) : target;
    if (!mount) return null;

    const cfg = config || {};
    const esc = (s) => (typeof uiUtils !== 'undefined' && uiUtils.escapeHtml)
      ? uiUtils.escapeHtml(s)
      : String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

    const ICONS = {
      search: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>',
      plus: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>',
      download: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
      refresh: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>',
      settings: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>',
      chevron: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>'
    };

    const rowKey = cfg.rowKey || 'id';
    const getRowKey = (row, idx) => (typeof rowKey === 'function')
      ? String(rowKey(row, idx))
      : String(row && row[rowKey] != null ? row[rowKey] : idx);

    const columns = Array.isArray(cfg.columns) ? cfg.columns.map(col => (
      typeof col === 'string' ? { key: col, label: col } : Object.assign({}, col)
    )) : [];

    let allRows = Array.isArray(cfg.rows) ? cfg.rows.slice() : [];
    const filterCfg = cfg.filters && cfg.filters.key ? cfg.filters : null;
    const filterTabs = filterCfg
      ? (Array.isArray(filterCfg.tabs) ? filterCfg.tabs : []).map(t => (
          typeof t === 'string'
            ? { value: t, label: t.charAt(0).toUpperCase() + t.slice(1) }
            : { value: String(t.value), label: String(t.label != null ? t.label : t.value) }
        ))
      : [];
    const allTabValue = filterCfg && filterCfg.allValue != null ? String(filterCfg.allValue) : 'all';
    let activeFilter = filterCfg
      ? (filterCfg.defaultValue != null ? String(filterCfg.defaultValue) : (filterTabs[0] ? filterTabs[0].value : allTabValue))
      : allTabValue;

    const searchCfg = cfg.search === true ? {} : (cfg.search && typeof cfg.search === 'object' ? cfg.search : null);
    const selectable = Boolean(cfg.selectable);
    const bulkActions = Array.isArray(cfg.bulkActions) ? cfg.bulkActions : [];
    const toolbarActions = Array.isArray(cfg.actions) ? cfg.actions : [];
    const expandable = Boolean(cfg.expandable || typeof cfg.renderExpand === 'function');
    const renderExpand = typeof cfg.renderExpand === 'function' ? cfg.renderExpand : null;
    const paginationCfg = cfg.pagination === false ? null : (cfg.pagination && typeof cfg.pagination === 'object' ? cfg.pagination : {});
    const useResponsive = cfg.responsive !== false;
    const emptyText = cfg.emptyText || 'No matching records.';
    const rowStatusFn = typeof cfg.rowStatus === 'function'
      ? cfg.rowStatus
      : (row) => (row && row.rowStatus ? String(row.rowStatus) : '');
    const onRowClick = typeof cfg.onRowClick === 'function' ? cfg.onRowClick : null;
    const hasActionsCol = typeof cfg.renderActionsHtml === 'function';
    const showToolbar = Boolean(filterCfg || searchCfg || toolbarActions.length || (selectable && bulkActions.length));

    const selectedKeys = new Set();
    const expandedKeys = new Set();
    let hiddenCols = [];
    let respCtrl = null;
    let expandGroupCtrl = null;

    const uid = 'fw-dt-' + Math.random().toString(36).slice(2, 8);
    const captionText = cfg.caption || 'Data table';
    const searchFields = searchCfg && Array.isArray(searchCfg.fields)
      ? searchCfg.fields
      : columns.map(c => c.key).filter(Boolean);

    const view = createTableView(
      () => {
        if (!filterCfg || activeFilter === allTabValue) return allRows;
        return allRows.filter(row => {
          const val = row ? row[filterCfg.key] : '';
          return String(val == null ? '' : val).toLowerCase() === activeFilter.toLowerCase();
        });
      },
      {
        defaultSort: cfg.defaultSort || '',
        defaultDesc: Boolean(cfg.defaultDesc),
        pageSize: paginationCfg && paginationCfg.pageSize ? paginationCfg.pageSize : (paginationCfg ? 25 : 100000),
        searchFields: searchFields,
        comparators: cfg.comparators || {},
        filterFn: typeof cfg.filterFn === 'function' ? cfg.filterFn : null
      }
    );

    const card = document.createElement('div');
    card.className = 'fw-table-card' + (cfg.className ? ' ' + cfg.className : '');

    // Build integrated toolbar
    let toolbarEl = null;
    let leftEl = null;
    let rightEl = null;
    let bulkBarEl = null;
    let bulkCountEl = null;
    let searchInput = null;
    const tabBtns = [];

    if (showToolbar) {
      toolbarEl = document.createElement('div');
      toolbarEl.className = 'fw-toolbar-integrated';

      leftEl = document.createElement('div');
      leftEl.className = 'fw-dt-toolbar-left';
      if (filterCfg && filterTabs.length) {
        const seg = document.createElement('div');
        seg.className = 'segmented-control';
        seg.setAttribute('role', 'tablist');
        seg.setAttribute('aria-label', filterCfg.label || 'Filter records');
        filterTabs.forEach(t => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'segmented-item' + (t.value === activeFilter ? ' active' : '');
          btn.setAttribute('role', 'tab');
          btn.setAttribute('aria-selected', t.value === activeFilter ? 'true' : 'false');
          btn.dataset.fwFilter = t.value;
          btn.innerHTML = `${esc(t.label)} <span class="segmented-count" data-fw-filter-count="${esc(t.value)}">0</span>`;
          btn.addEventListener('click', () => setFilter(t.value));
          seg.appendChild(btn);
          tabBtns.push(btn);
        });
        leftEl.appendChild(seg);
      }
      toolbarEl.appendChild(leftEl);

      if (searchCfg || toolbarActions.length) {
        rightEl = document.createElement('div');
        rightEl.className = 'fw-expanding-group';
        if (searchCfg) {
          const sWrap = document.createElement('label');
          sWrap.className = 'fw-search-expand';
          sWrap.setAttribute('aria-label', searchCfg.label || 'Search table');
          sWrap.innerHTML = `<span class="fw-search-expand-icon" aria-hidden="true">${ICONS.search}</span>`;
          searchInput = document.createElement('input');
          searchInput.type = 'text';
          searchInput.placeholder = searchCfg.placeholder || 'Search...';
          searchInput.autocomplete = 'off';
          searchInput.addEventListener('input', () => {
            view.query = searchInput.value;
            view.page = 1;
            renderBodyAndFooter();
          });
          sWrap.appendChild(searchInput);
          rightEl.appendChild(sWrap);
        }
        toolbarActions.forEach(act => {
          const btn = document.createElement('button');
          btn.type = 'button';
          const vClass = act.variant === 'primary' ? 'is-primary'
            : (act.variant === 'danger-light' ? 'is-danger-light' : 'is-light');
          btn.className = `fw-expanding-btn ${vClass}`;
          btn.setAttribute('aria-label', act.ariaLabel || act.label || 'Action');
          if (act.popovertarget) btn.setAttribute('popovertarget', act.popovertarget);
          const iconSvg = act.iconSvg || ICONS[act.icon] || ICONS.plus;
          btn.innerHTML = `<span class="fw-expanding-btn-icon" aria-hidden="true">${iconSvg}</span><span class="fw-expanding-btn-label"><span>${esc(act.label || '')}</span></span>`;
          if (typeof act.onClick === 'function') {
            btn.addEventListener('click', (ev) => act.onClick(ev, api));
          }
          rightEl.appendChild(btn);
        });
        toolbarEl.appendChild(rightEl);
      }

      if (selectable) {
        bulkBarEl = document.createElement('div');
        bulkBarEl.className = 'fw-dt-bulk-bar';
        bulkBarEl.hidden = true;
        bulkBarEl.setAttribute('role', 'region');
        bulkBarEl.setAttribute('aria-label', 'Selected row actions');

        bulkCountEl = document.createElement('span');
        bulkCountEl.className = 'fw-bulk-count';
        bulkCountEl.textContent = '0 selected';
        bulkBarEl.appendChild(bulkCountEl);

        const actsWrap = document.createElement('div');
        actsWrap.className = 'fw-dt-bulk-actions';
        bulkActions.forEach(act => {
          const btn = document.createElement('button');
          btn.type = 'button';
          const cls = act.variant === 'primary' ? 'btn btn-primary'
            : (act.variant === 'danger-light' ? 'btn btn-danger-light'
              : (act.variant === 'danger' ? 'btn btn-danger'
                : (act.variant === 'subtle' ? 'btn btn-subtle' : 'btn btn-light')));
          btn.className = cls;
          btn.textContent = act.label || 'Action';
          btn.addEventListener('click', () => {
            if (typeof act.onClick === 'function') act.onClick(getSelectedKeys(), getSelectedRows(), api);
          });
          actsWrap.appendChild(btn);
        });
        const clearBtn = document.createElement('button');
        clearBtn.type = 'button';
        clearBtn.className = 'btn btn-subtle';
        clearBtn.textContent = 'Clear';
        clearBtn.addEventListener('click', () => clearSelection());
        actsWrap.appendChild(clearBtn);
        bulkBarEl.appendChild(actsWrap);
        toolbarEl.appendChild(bulkBarEl);
      }

      card.appendChild(toolbarEl);
    }

    // Build table shell
    const wrap = document.createElement('div');
    wrap.className = 'table-wrap';
    wrap.tabIndex = 0;
    wrap.setAttribute('role', 'region');
    wrap.setAttribute('aria-labelledby', `${uid}-cap`);

    const table = document.createElement('table');
    table.className = 'data-table responsive-stack' + (cfg.tableClassName ? ' ' + cfg.tableClassName : '');
    const caption = document.createElement('caption');
    caption.id = `${uid}-cap`;
    caption.className = 'visually-hidden';
    caption.textContent = captionText;
    table.appendChild(caption);

    const thead = document.createElement('thead');
    const headRow = document.createElement('tr');
    let selectAllBox = null;
    if (selectable) {
      const th = document.createElement('th');
      th.style.width = '38px';
      selectAllBox = document.createElement('input');
      selectAllBox.type = 'checkbox';
      selectAllBox.className = 'fw-check';
      selectAllBox.setAttribute('aria-label', 'Select visible rows');
      selectAllBox.addEventListener('change', () => {
        const visible = getVisibleRows();
        if (selectAllBox.checked) visible.forEach((r, i) => selectedKeys.add(getRowKey(r, i)));
        else visible.forEach((r, i) => selectedKeys.delete(getRowKey(r, i)));
        syncBulkBar();
        renderBody();
      });
      th.appendChild(selectAllBox);
      headRow.appendChild(th);
    }
    if (expandable) {
      const th = document.createElement('th');
      th.style.width = '32px';
      th.innerHTML = '<span class="visually-hidden">Details</span>';
      headRow.appendChild(th);
    }

    const sortInds = new Map();
    columns.forEach(col => {
      const th = document.createElement('th');
      if (col.key) th.dataset.colKey = col.key;
      if (col.priority != null) th.setAttribute('data-col-priority', String(col.priority));
      if (col.minWidth) th.style.minWidth = col.minWidth;
      if (col.width) th.style.width = col.width;
      if (col.align === 'right' || col.align === 'center') th.style.textAlign = col.align;
      if (col.sortable && col.key) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'th-sort-btn';
        btn.innerHTML = `${esc(col.label || col.key)} <span aria-hidden="true"></span>`;
        const ind = btn.querySelector('span');
        sortInds.set(col.key, { th, ind });
        btn.addEventListener('click', () => {
          view.setSort(col.key);
          syncSortIndicators();
          renderBodyAndFooter();
        });
        th.appendChild(btn);
      } else {
        th.textContent = col.label != null ? col.label : (col.key || '');
      }
      headRow.appendChild(th);
    });
    if (hasActionsCol) {
      const th = document.createElement('th');
      th.style.width = '44px';
      th.style.textAlign = 'right';
      th.innerHTML = '<span class="visually-hidden">Actions</span>';
      headRow.appendChild(th);
    }
    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    table.appendChild(tbody);
    wrap.appendChild(table);
    card.appendChild(wrap);

    let paginationEl = null;
    if (paginationCfg) {
      paginationEl = document.createElement('div');
      card.appendChild(paginationEl);
    }

    mount.innerHTML = '';
    mount.appendChild(card);

    function getVisibleRows() {
      return paginationCfg ? view.rows : view.filtered;
    }

    function totalColCount() {
      return columns.length + (selectable ? 1 : 0) + (expandable ? 1 : 0) + (hasActionsCol ? 1 : 0);
    }

    function syncFilterCounts() {
      if (!filterCfg || !tabBtns.length) return;
      tabBtns.forEach(btn => {
        const val = btn.dataset.fwFilter;
        const active = val === activeFilter;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', active ? 'true' : 'false');
        const cntEl = btn.querySelector('[data-fw-filter-count]');
        if (cntEl) {
          const n = val === allTabValue
            ? allRows.length
            : allRows.filter(r => String(r && r[filterCfg.key] != null ? r[filterCfg.key] : '').toLowerCase() === val.toLowerCase()).length;
          cntEl.textContent = String(n);
        }
      });
    }

    function syncSortIndicators() {
      const curField = view.sortBy;
      const curDesc = view.sortDesc;
      sortInds.forEach(({ th, ind }, key) => {
        if (key === curField) {
          ind.textContent = curDesc ? '↓' : '↑';
          th.setAttribute('aria-sort', curDesc ? 'descending' : 'ascending');
        } else {
          ind.textContent = '';
          th.removeAttribute('aria-sort');
        }
      });
    }

    function syncBulkBar() {
      if (!selectable || !toolbarEl || !bulkBarEl) return;
      const count = selectedKeys.size;
      const showBulk = count > 0;
      toolbarEl.classList.toggle('is-bulk', showBulk);
      bulkBarEl.hidden = !showBulk;
      if (leftEl) leftEl.hidden = showBulk;
      if (rightEl) rightEl.hidden = showBulk;
      if (bulkCountEl) bulkCountEl.textContent = `${count} selected`;

      if (selectAllBox) {
        const visible = getVisibleRows();
        const visSelected = visible.filter((r, i) => selectedKeys.has(getRowKey(r, i))).length;
        selectAllBox.checked = visible.length > 0 && visSelected === visible.length;
        selectAllBox.indeterminate = visSelected > 0 && visSelected < visible.length;
      }
    }

    function formatCellValue(col, row) {
      const raw = col.key ? (row ? row[col.key] : undefined) : undefined;
      if (typeof col.renderHtml === 'function') {
        return col.renderHtml(row, raw, { escapeHtml: esc, api });
      }
      const formatted = typeof col.format === 'function' ? col.format(raw, row) : raw;
      return esc(formatted == null ? '' : formatted);
    }

    function renderBody() {
      const rows = getVisibleRows();
      const hiddenKeySet = new Set(hiddenCols.map(c => c.key));
      const visCols = Math.max(1, totalColCount() - hiddenCols.length);
      tbody.innerHTML = '';

      if (rows.length === 0) {
        const tr = document.createElement('tr');
        const td = document.createElement('td');
        td.colSpan = visCols;
        td.className = 'fw-dt-empty';
        td.textContent = emptyText;
        tr.appendChild(td);
        tbody.appendChild(tr);
        return;
      }

      rows.forEach((row, idx) => {
        const key = getRowKey(row, idx);
        const tr = document.createElement('tr');
        const status = rowStatusFn(row);
        if (status) tr.setAttribute('data-status', status);
        if (typeof cfg.rowClass === 'function') {
          const rc = cfg.rowClass(row);
          if (rc) tr.className = rc;
        }
        if (onRowClick) {
          tr.setAttribute('data-row-clickable', 'true');
          tr.tabIndex = 0;
          tr.addEventListener('click', (ev) => {
            if (ev.target && ev.target.closest('button, input, select, a, label')) return;
            onRowClick(row, ev, api);
          });
          tr.addEventListener('keydown', (ev) => {
            if (ev.key === 'Enter' || ev.key === ' ') {
              if (ev.target === tr) {
                ev.preventDefault();
                onRowClick(row, ev, api);
              }
            }
          });
        }

        if (selectable) {
          const td = document.createElement('td');
          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.className = 'fw-check';
          cb.checked = selectedKeys.has(key);
          cb.setAttribute('aria-label', `Select row ${key}`);
          cb.addEventListener('change', () => {
            if (cb.checked) selectedKeys.add(key);
            else selectedKeys.delete(key);
            syncBulkBar();
          });
          td.appendChild(cb);
          tr.appendChild(td);
        }

        if (expandable) {
          const td = document.createElement('td');
          const expBtn = document.createElement('button');
          expBtn.type = 'button';
          expBtn.className = 'fw-row-expand-btn';
          const isOpen = expandedKeys.has(key);
          expBtn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
          expBtn.setAttribute('aria-label', isOpen ? 'Collapse details' : 'Expand details');
          expBtn.innerHTML = ICONS.chevron;
          expBtn.addEventListener('click', () => {
            if (expandedKeys.has(key)) expandedKeys.delete(key);
            else expandedKeys.add(key);
            renderBody();
          });
          td.appendChild(expBtn);
          tr.appendChild(td);
        }

        columns.forEach(col => {
          const td = document.createElement('td');
          if (col.label) td.setAttribute('data-label', col.label);
          if (col.align === 'right' || col.align === 'center') td.style.textAlign = col.align;
          if (col.cellClass) td.className = col.cellClass;
          if (hiddenKeySet.has(col.key)) td.setAttribute('data-col-hidden', 'true');
          td.innerHTML = formatCellValue(col, row);
          tr.appendChild(td);
        });

        if (hasActionsCol) {
          const td = document.createElement('td');
          td.style.textAlign = 'right';
          td.innerHTML = cfg.renderActionsHtml(row, { escapeHtml: esc, api });
          tr.appendChild(td);
        }

        tbody.appendChild(tr);

        if (expandable && expandedKeys.has(key)) {
          const expTr = document.createElement('tr');
          expTr.className = 'fw-expand-row';
          const expTd = document.createElement('td');
          expTd.colSpan = visCols;
          const parts = [];
          if (hiddenCols.length) {
            const hiddenItems = hiddenCols.map(hc => {
              const col = columns.find(c => c.key === hc.key);
              if (!col) return '';
              return `<div><div class="fw-dt-expand-label">${esc(col.label || col.key)}</div><div>${formatCellValue(col, row)}</div></div>`;
            }).join('');
            if (hiddenItems) parts.push(`<div class="fw-dt-expand-grid">${hiddenItems}</div>`);
          }
          if (renderExpand) {
            parts.push(renderExpand(row, hiddenCols, { escapeHtml: esc, api }) || '');
          }
          expTd.innerHTML = parts.join('') || '<span style="color:var(--text-muted);font-size:var(--fs-xs);">No additional details.</span>';
          expTr.appendChild(expTd);
          tbody.appendChild(expTr);
        }
      });
    }

    function renderFooter() {
      if (!paginationEl || !paginationCfg) return;
      renderPagination(paginationEl, {
        total: view.filtered.length,
        page: view.page,
        pageSize: view.pageSize
      }, {
        pageSizes: paginationCfg.pageSizes || [5, 10, 25, 50],
        showPageSize: paginationCfg.showPageSize !== false,
        onPageChange: (next) => {
          view.page = next;
          renderBodyAndFooter();
        },
        onPageSizeChange: (nextSize) => {
          view.pageSize = nextSize;
          view.page = 1;
          renderBodyAndFooter();
        }
      });
    }

    function renderBodyAndFooter() {
      renderBody();
      renderFooter();
      syncBulkBar();
    }

    function refresh() {
      syncFilterCounts();
      syncSortIndicators();
      renderBodyAndFooter();
    }

    function setRows(nextRows) {
      allRows = Array.isArray(nextRows) ? nextRows.slice() : [];
      const validKeys = new Set(allRows.map((r, i) => getRowKey(r, i)));
      Array.from(selectedKeys).forEach(k => { if (!validKeys.has(k)) selectedKeys.delete(k); });
      Array.from(expandedKeys).forEach(k => { if (!validKeys.has(k)) expandedKeys.delete(k); });
      refresh();
    }

    function setFilter(value) {
      activeFilter = String(value);
      view.page = 1;
      syncFilterCounts();
      renderBodyAndFooter();
      if (filterCfg && typeof filterCfg.onChange === 'function') filterCfg.onChange(activeFilter, api);
    }

    function setQuery(q) {
      view.query = String(q || '');
      if (searchInput && searchInput.value !== view.query) searchInput.value = view.query;
      view.page = 1;
      renderBodyAndFooter();
    }

    function setSort(field, desc) {
      if (!field) view.sortStack = [];
      else view.sortStack = [{ field: String(field), desc: Boolean(desc) }];
      view.page = 1;
      syncSortIndicators();
      renderBodyAndFooter();
    }

    function clearSelection() {
      selectedKeys.clear();
      syncBulkBar();
      renderBody();
    }

    function getSelectedKeys() {
      return Array.from(selectedKeys);
    }

    function getSelectedRows() {
      return allRows.filter((r, i) => selectedKeys.has(getRowKey(r, i)));
    }

    function destroy() {
      if (respCtrl && typeof respCtrl.destroy === 'function') respCtrl.destroy();
      if (expandGroupCtrl && typeof expandGroupCtrl.destroy === 'function') expandGroupCtrl.destroy();
      mount.innerHTML = '';
    }

    const api = {
      el: card,
      table,
      view,
      setRows,
      setFilter,
      setQuery,
      setSort,
      clearSelection,
      getSelectedKeys,
      getSelectedRows,
      getFilteredRows: () => view.filtered.slice(),
      refresh,
      destroy
    };

    refresh();
    if (useResponsive && typeof initResponsiveColumns === 'function') {
      respCtrl = initResponsiveColumns(table, {
        container: wrap,
        onChange: (hidden) => {
          hiddenCols = Array.isArray(hidden) ? hidden : [];
          if (expandedKeys.size > 0) renderBody();
        }
      });
    }
    if (rightEl && typeof initExpandingGroups === 'function') {
      expandGroupCtrl = initExpandingGroups(rightEl);
    }

    return api;
  }

  /**
   * Declarative KPI Summary Strip builder (`.fw-kpi-strip`).
   * Item shape: `{ label, value, meta?, onClick?, active?, tooltip? }`.
   */
  function createKpiStrip(target, items, options) {
    if (typeof document === 'undefined') return null;
    const mount = typeof target === 'string' ? document.querySelector(target) : target;
    if (!mount) return null;
    const opts = options || {};
    const esc = (s) => (typeof uiUtils !== 'undefined' && uiUtils.escapeHtml)
      ? uiUtils.escapeHtml(s)
      : String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

    const strip = document.createElement('div');
    strip.className = 'fw-kpi-strip' + (opts.className ? ' ' + opts.className : '');
    strip.setAttribute('role', 'region');
    strip.setAttribute('aria-label', opts.ariaLabel || 'Summary metrics');
    const uid = 'fw-kpi-' + Math.random().toString(36).slice(2, 8);

    function render(list) {
      strip.innerHTML = '';
      (Array.isArray(list) ? list : []).forEach((it, idx) => {
        const clickable = typeof it.onClick === 'function';
        const cell = document.createElement(clickable ? 'button' : 'div');
        cell.className = 'fw-kpi-cell' + (it.active ? ' active' : '');
        if (clickable) {
          cell.type = 'button';
          cell.addEventListener('click', (ev) => it.onClick(it, ev));
        }
        const tipId = it.tooltip ? `${uid}-tip-${idx}` : '';
        const rightSlot = it.tooltip
          ? `<button type="button" class="fw-toggletip-btn" interestfor="${tipId}" popovertarget="${tipId}" popovertargetaction="show" aria-label="About ${esc(it.label || 'metric')}">?</button>`
          : (clickable ? '<span aria-hidden="true">›</span>' : '');
        cell.innerHTML = `
          <span class="fw-kpi-label"><span>${esc(it.label || '')}</span>${rightSlot}</span>
          ${it.tooltip ? `<div id="${tipId}" popover="hint" class="fw-tooltip">${esc(it.tooltip)}</div>` : ''}
          <span class="fw-kpi-value">${esc(it.value == null ? '' : it.value)}</span>
          ${it.meta ? `<span class="fw-kpi-meta">${esc(it.meta)}</span>` : ''}
        `;
        strip.appendChild(cell);
      });
      if (typeof initTooltips === 'function') initTooltips(strip);
    }

    mount.innerHTML = '';
    mount.appendChild(strip);
    render(items);
    return {
      el: strip,
      setItems: render,
      destroy: () => { mount.innerHTML = ''; }
    };
  }

  /**
   * Declarative Progress Bar List builder (`.fw-progress-list` + `.fw-progress`).
   * Item shape: `{ label, valueText?, percent?, variant?, indeterminate?, ariaLabel? }`.
   */
  function createProgressList(target, items, options) {
    if (typeof document === 'undefined') return null;
    const mount = typeof target === 'string' ? document.querySelector(target) : target;
    if (!mount) return null;
    const opts = options || {};
    const esc = (s) => (typeof uiUtils !== 'undefined' && uiUtils.escapeHtml)
      ? uiUtils.escapeHtml(s)
      : String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

    const root = document.createElement('div');
    root.className = 'fw-progress-list' + (opts.className ? ' ' + opts.className : '');

    function render(list) {
      root.innerHTML = '';
      (Array.isArray(list) ? list : []).forEach(it => {
        const ind = Boolean(it.indeterminate);
        const pct = Math.max(0, Math.min(100, Number(it.percent) || 0));
        const variantCls = ind
          ? 'is-indeterminate'
          : (it.variant === 'success' || it.variant === 'warning' || it.variant === 'danger' ? `is-${it.variant}` : '');
        const valueLabel = it.valueText != null ? String(it.valueText) : (ind ? 'In progress' : `${pct}%`);
        const row = document.createElement('div');
        row.className = 'fw-progress-item';
        row.innerHTML = `
          <div class="kv-row"><span class="kv-label">${esc(it.label || '')}</span><span class="kv-value${ind ? '' : ' tabular-nums'}">${esc(valueLabel)}</span></div>
          <div class="fw-progress ${variantCls}" role="progressbar" ${ind ? `aria-label="${esc(it.ariaLabel || it.label || 'Loading')}"` : `aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100" style="--progress: ${pct}%;"`}>
            <div class="fw-progress-bar"></div>
          </div>
        `;
        root.appendChild(row);
      });
    }

    mount.innerHTML = '';
    mount.appendChild(root);
    render(items);
    return {
      el: root,
      setItems: render,
      destroy: () => { mount.innerHTML = ''; }
    };
  }

  /**
   * Declarative Accordion builder (`.fw-accordion` + native `<details>`),
   * automatically wired with `initAccordions()`.
   * Config: `{ title?, toggleAll?, items: [{ title, meta?, body?, bodyHtml?, open? }] }`.
   */
  function createAccordion(target, config) {
    if (typeof document === 'undefined') return null;
    const mount = typeof target === 'string' ? document.querySelector(target) : target;
    if (!mount) return null;
    const cfg = config || {};
    const esc = (s) => (typeof uiUtils !== 'undefined' && uiUtils.escapeHtml)
      ? uiUtils.escapeHtml(s)
      : String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

    const uid = 'fw-acc-' + Math.random().toString(36).slice(2, 8);
    const sec = document.createElement('section');
    sec.className = 'fw-accordion' + (cfg.className ? ' ' + cfg.className : '');
    if (cfg.title) sec.setAttribute('aria-labelledby', `${uid}-h`);

    function render(items) {
      sec.innerHTML = '';
      if (cfg.title || cfg.toggleAll) {
        const head = document.createElement('div');
        head.className = 'fw-accordion-head';
        head.innerHTML = `
          ${cfg.title ? `<h2 id="${uid}-h" class="card-title">${esc(cfg.title)}</h2>` : '<span></span>'}
          ${cfg.toggleAll !== false ? `<button type="button" class="btn btn-light" data-toggle-all aria-expanded="false"><span class="label-expand">Expand all</span><span class="label-collapse">Collapse all</span></button>` : ''}
        `;
        sec.appendChild(head);
      }
      (Array.isArray(items) ? items : []).forEach(it => {
        const det = document.createElement('details');
        det.className = 'fw-accordion-item';
        if (it.open) det.open = true;
        const bodyContent = typeof it.bodyHtml === 'string'
          ? it.bodyHtml
          : esc(it.body == null ? '' : it.body);
        det.innerHTML = `
          <summary>${esc(it.title || '')}${it.meta ? ` <span class="fw-accordion-meta">${esc(it.meta)}</span>` : ''}</summary>
          <div class="fw-accordion-body">${bodyContent}</div>
        `;
        sec.appendChild(det);
      });
      if (typeof initAccordions === 'function') initAccordions(sec);
    }

    mount.innerHTML = '';
    mount.appendChild(sec);
    render(cfg.items);
    return {
      el: sec,
      setItems: render,
      expandAll: () => sec.querySelectorAll('details.fw-accordion-item').forEach(d => { d.open = true; }),
      collapseAll: () => sec.querySelectorAll('details.fw-accordion-item').forEach(d => { d.open = false; }),
      destroy: () => { mount.innerHTML = ''; }
    };
  }

  /**
   * Declarative Step Progress Tracker builder (`.fw-stepper`).
   * Config: `{ title?, steps: [{ label, content?, contentHtml?, locked? }], current?, showNav?, onChange? }`.
   */
  function createStepper(target, config) {
    if (typeof document === 'undefined') return null;
    const mount = typeof target === 'string' ? document.querySelector(target) : target;
    if (!mount) return null;
    const cfg = config || {};
    const esc = (s) => (typeof uiUtils !== 'undefined' && uiUtils.escapeHtml)
      ? uiUtils.escapeHtml(s)
      : String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

    let steps = Array.isArray(cfg.steps) ? cfg.steps.slice() : [];
    let current = Math.max(0, Math.min(Math.max(0, steps.length - 1), Number(cfg.current) || 0));
    const onChange = typeof cfg.onChange === 'function' ? cfg.onChange : function () {};

    const wrap = document.createElement('div');
    wrap.className = 'fw-stepper-wrap' + (cfg.className ? ' ' + cfg.className : '');

    let prevBtn = null;
    let nextBtn = null;
    if (cfg.title || cfg.showNav !== false) {
      const head = document.createElement('div');
      head.className = 'fw-stepper-head';
      const titleEl = cfg.title ? document.createElement('h2') : document.createElement('span');
      if (cfg.title) {
        titleEl.className = 'card-title';
        titleEl.textContent = cfg.title;
      }
      head.appendChild(titleEl);
      if (cfg.showNav !== false) {
        const nav = document.createElement('div');
        nav.className = 'fw-stepper-nav';
        prevBtn = document.createElement('button');
        prevBtn.type = 'button';
        prevBtn.className = 'btn btn-light';
        prevBtn.textContent = cfg.prevLabel || 'Previous';
        prevBtn.addEventListener('click', () => setCurrent(current - 1));
        nextBtn = document.createElement('button');
        nextBtn.type = 'button';
        nextBtn.className = 'btn btn-primary';
        nextBtn.textContent = cfg.nextLabel || 'Next Step';
        nextBtn.addEventListener('click', () => setCurrent(current + 1));
        nav.appendChild(prevBtn);
        nav.appendChild(nextBtn);
        head.appendChild(nav);
      }
      wrap.appendChild(head);
    }

    const ol = document.createElement('ol');
    ol.className = 'fw-stepper';
    wrap.appendChild(ol);

    const hasContent = cfg.showContent !== false;
    const contentEl = hasContent ? document.createElement('div') : null;
    if (contentEl) {
      contentEl.className = 'card-tinted';
      wrap.appendChild(contentEl);
    }

    function render() {
      ol.innerHTML = '';
      steps.forEach((s, idx) => {
        const locked = Boolean(s.locked);
        const state = locked ? 'locked' : (idx < current ? 'done' : (idx === current ? 'active' : 'todo'));
        const li = document.createElement('li');
        li.className = 'fw-step';
        li.setAttribute('data-state', state);
        li.setAttribute('data-step', String(idx));
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'fw-step-btn';
        if (idx === current) btn.setAttribute('aria-current', 'step');
        if (locked) btn.disabled = true;
        btn.innerHTML = `<span class="fw-step-num">${state === 'done' ? '✓' : idx + 1}</span><span>${esc(s.label || `Step ${idx + 1}`)}</span>`;
        if (!locked) {
          btn.addEventListener('click', () => setCurrent(idx));
        }
        li.appendChild(btn);
        ol.appendChild(li);
      });
      if (contentEl) {
        const active = steps[current];
        if (!active) contentEl.innerHTML = '';
        else if (typeof active.contentHtml === 'string') contentEl.innerHTML = active.contentHtml;
        else contentEl.textContent = active.content || '';
      }
      if (prevBtn) prevBtn.disabled = current <= 0;
      if (nextBtn) {
        let nextUnlocked = false;
        for (let i = current + 1; i < steps.length; i++) {
          if (!steps[i].locked) { nextUnlocked = true; break; }
        }
        nextBtn.disabled = !nextUnlocked;
      }
    }

    function setCurrent(nextIdx) {
      const clamped = Math.max(0, Math.min(Math.max(0, steps.length - 1), Number(nextIdx) || 0));
      if (!steps[clamped] || steps[clamped].locked) return;
      if (clamped === current) return;
      current = clamped;
      render();
      onChange(current, steps[current], api);
    }

    function setSteps(nextSteps, nextCurrent) {
      steps = Array.isArray(nextSteps) ? nextSteps.slice() : [];
      if (nextCurrent != null) current = Math.max(0, Math.min(Math.max(0, steps.length - 1), Number(nextCurrent) || 0));
      else current = Math.max(0, Math.min(Math.max(0, steps.length - 1), current));
      render();
    }

    const api = {
      el: wrap,
      setCurrent,
      getCurrent: () => current,
      setSteps,
      destroy: () => { mount.innerHTML = ''; }
    };

    mount.innerHTML = '';
    mount.appendChild(wrap);
    render();
    return api;
  }

  /**
   * Declarative Master-Detail Split Pane builder (`.fw-split-pane`),
   * automatically wired with `initSplitResizer()` and keyboard Up/Down navigation.
   * Config: `{ items, key?, selectedKey?, label?, renderItem?, renderItemHtml?, renderDetailHtml?, minWidth?, maxWidth?, defaultWidth?, onSelect? }`.
   */
  function createSplitPane(target, config) {
    if (typeof document === 'undefined') return null;
    const mount = typeof target === 'string' ? document.querySelector(target) : target;
    if (!mount) return null;
    const cfg = config || {};
    const esc = (s) => (typeof uiUtils !== 'undefined' && uiUtils.escapeHtml)
      ? uiUtils.escapeHtml(s)
      : String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

    const keyField = cfg.key || 'id';
    const getKey = (it, i) => (typeof keyField === 'function')
      ? String(keyField(it, i))
      : String(it && it[keyField] != null ? it[keyField] : i);
    const onSelect = typeof cfg.onSelect === 'function' ? cfg.onSelect : function () {};

    let items = Array.isArray(cfg.items) ? cfg.items.slice() : [];
    let selectedKey = cfg.selectedKey != null
      ? String(cfg.selectedKey)
      : (items[0] ? getKey(items[0], 0) : '');

    const pane = document.createElement('div');
    pane.className = 'fw-split-pane' + (cfg.className ? ' ' + cfg.className : '');
    const master = document.createElement('div');
    master.className = 'fw-split-master';
    master.setAttribute('role', 'listbox');
    master.setAttribute('aria-label', cfg.label || 'Items');

    const resizer = document.createElement('div');
    resizer.className = 'fw-split-resizer';
    resizer.setAttribute('aria-label', 'Resize master list panel');

    const detail = document.createElement('div');
    detail.className = 'fw-split-detail';

    pane.appendChild(master);
    pane.appendChild(resizer);
    pane.appendChild(detail);

    function renderMaster() {
      master.innerHTML = '';
      items.forEach((it, idx) => {
        const k = getKey(it, idx);
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'fw-split-item' + (k === selectedKey ? ' active' : '');
        btn.setAttribute('role', 'option');
        btn.setAttribute('aria-selected', k === selectedKey ? 'true' : 'false');
        btn.dataset.fwSplitKey = k;
        if (typeof cfg.renderItemHtml === 'function') {
          btn.innerHTML = cfg.renderItemHtml(it, k === selectedKey, { escapeHtml: esc });
        } else {
          btn.textContent = typeof cfg.renderItem === 'function'
            ? cfg.renderItem(it)
            : String(it && (it.name || it.label || it.title) || k);
        }
        btn.addEventListener('click', () => select(k));
        btn.addEventListener('keydown', (ev) => {
          if (ev.key !== 'ArrowDown' && ev.key !== 'ArrowUp') return;
          ev.preventDefault();
          const nextIdx = ev.key === 'ArrowDown'
            ? Math.min(items.length - 1, idx + 1)
            : Math.max(0, idx - 1);
          const nextKey = getKey(items[nextIdx], nextIdx);
          select(nextKey);
          const nextBtn = master.querySelector(`[data-fw-split-key="${CSS.escape ? CSS.escape(nextKey) : nextKey}"]`);
          if (nextBtn) nextBtn.focus();
        });
        master.appendChild(btn);
      });
    }

    function renderDetail() {
      const idx = items.findIndex((it, i) => getKey(it, i) === selectedKey);
      const item = idx >= 0 ? items[idx] : null;
      if (!item) {
        detail.innerHTML = `<div class="fw-dt-empty">${esc(cfg.emptyText || 'Select an item to view details.')}</div>`;
        return;
      }
      if (typeof cfg.renderDetailHtml === 'function') {
        detail.innerHTML = cfg.renderDetailHtml(item, { escapeHtml: esc, api });
      } else {
        detail.textContent = String(item.note || item.description || item.title || item.name || '');
      }
    }

    function select(key) {
      const k = String(key);
      selectedKey = k;
      renderMaster();
      renderDetail();
      const item = items.find((it, i) => getKey(it, i) === k) || null;
      onSelect(item, k, api);
    }

    function setItems(nextItems, nextSelectedKey) {
      items = Array.isArray(nextItems) ? nextItems.slice() : [];
      if (nextSelectedKey != null) selectedKey = String(nextSelectedKey);
      else if (!items.some((it, i) => getKey(it, i) === selectedKey)) {
        selectedKey = items[0] ? getKey(items[0], 0) : '';
      }
      renderMaster();
      renderDetail();
    }

    mount.innerHTML = '';
    mount.appendChild(pane);
    const cleanupResizer = typeof initSplitResizer === 'function'
      ? initSplitResizer(pane, {
          minWidth: cfg.minWidth || 220,
          maxWidth: cfg.maxWidth || 480,
          defaultWidth: cfg.defaultWidth || 290
        })
      : () => {};

    const api = {
      el: pane,
      master,
      detail,
      select,
      setItems,
      getSelected: () => items.find((it, i) => getKey(it, i) === selectedKey) || null,
      destroy: () => {
        cleanupResizer();
        mount.innerHTML = '';
      }
    };

    renderMaster();
    renderDetail();
    return api;
  }

  /**
   * Shared single-popover Inline Quick-Edit chip picker (`.fw-popover.fw-popover-flush`).
   * Avoids duplicating popover markup per table row.
   * Config: `{ title?, choices: [{ value, label? } | string | number], value?, onSelect }`.
   */
  function openQuickEditPopover(triggerEl, config) {
    if (!triggerEl || typeof document === 'undefined') return null;
    const cfg = config || {};
    let pop = document.getElementById('fw-quick-edit-popover');
    if (!pop) {
      pop = document.createElement('div');
      pop.id = 'fw-quick-edit-popover';
      pop.setAttribute('popover', 'auto');
      pop.className = 'fw-popover fw-popover-flush';
      pop.style.width = '248px';
      pop.innerHTML = '<div class="fw-menu-header" style="padding:9px 14px;"><span class="micro-label" data-qe-title></span></div><div class="fw-quick-edit-grid" data-qe-grid></div>';
      document.body.appendChild(pop);
    }
    if (typeof pop.showPopover !== 'function') return null;

    const titleEl = pop.querySelector('[data-qe-title]');
    const gridEl = pop.querySelector('[data-qe-grid]');
    if (titleEl) titleEl.textContent = cfg.title || 'Quick Edit';
    if (gridEl) {
      gridEl.innerHTML = '';
      const curVal = cfg.value != null ? String(cfg.value) : null;
      (Array.isArray(cfg.choices) ? cfg.choices : []).forEach(c => {
        const val = (c && typeof c === 'object') ? c.value : c;
        const lbl = (c && typeof c === 'object') ? (c.label != null ? c.label : c.value) : c;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'fw-quick-chip';
        if (curVal !== null && String(val) === curVal) btn.setAttribute('data-active', 'true');
        btn.textContent = String(lbl);
        btn.addEventListener('click', () => {
          try { pop.hidePopover(); } catch (e) {}
          if (typeof cfg.onSelect === 'function') cfg.onSelect(val, c);
        });
        gridEl.appendChild(btn);
      });
    }

    try { pop.showPopover({ source: triggerEl }); } catch (e) { try { pop.showPopover(); } catch (err) {} }
    if (typeof positionAnchoredPopover === 'function') {
      requestAnimationFrame(() => positionAnchoredPopover(triggerEl, pop, { align: 'start', gap: 6 }));
    }
    return pop;
  }

  /**
   * Shared single-popover Row/Trigger Action Menu (`.fw-popover.fw-popover-end`).
   * Item shape: `{ label, variant?: 'danger', disabled?, onClick }` or `{ divider: true }` or `'-'`.
   */
  function openActionMenu(triggerEl, items, options) {
    if (!triggerEl || typeof document === 'undefined') return null;
    const opts = options || {};
    let pop = document.getElementById('fw-shared-action-menu');
    if (!pop) {
      pop = document.createElement('div');
      pop.id = 'fw-shared-action-menu';
      pop.setAttribute('popover', 'auto');
      pop.className = 'fw-popover fw-popover-end';
      pop.innerHTML = '<div class="fw-menu-body" data-am-body></div>';
      document.body.appendChild(pop);
    }
    if (typeof pop.showPopover !== 'function') return null;

    const body = pop.querySelector('[data-am-body]');
    if (body) {
      body.innerHTML = '';
      (Array.isArray(items) ? items : []).forEach(it => {
        if (!it || it === '-' || it.divider) {
          const sep = document.createElement('div');
          sep.className = 'fw-menu-divider';
          body.appendChild(sep);
          return;
        }
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'fw-menu-item' + (it.variant === 'danger' ? ' is-danger' : '');
        if (it.disabled) btn.disabled = true;
        btn.textContent = it.label || '';
        btn.addEventListener('click', () => {
          try { pop.hidePopover(); } catch (e) {}
          if (typeof it.onClick === 'function') it.onClick(it);
        });
        body.appendChild(btn);
      });
    }

    try { pop.showPopover({ source: triggerEl }); } catch (e) { try { pop.showPopover(); } catch (err) {} }
    if (typeof positionAnchoredPopover === 'function') {
      requestAnimationFrame(() => positionAnchoredPopover(triggerEl, pop, { align: opts.align || 'end', gap: 6 }));
    }
    return pop;
  }

  /**
   * Declarative Frameless Tinted-Band Form Dialog builder (`<dialog class="fw-dialog">`).
   * Field types: `'text' | 'number' | 'email' | 'url' | 'textarea' | 'select' | 'switch' | 'checkbox' | 'divider'`.
   * Returns `{ el, open(initialValues), close, getValues, setValues, destroy }`.
   */
  function createFormDialog(idOrEl, config) {
    if (typeof document === 'undefined') return null;
    const cfg = config || {};
    const esc = (s) => (typeof uiUtils !== 'undefined' && uiUtils.escapeHtml)
      ? uiUtils.escapeHtml(s)
      : String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

    const dlgId = typeof idOrEl === 'string' ? idOrEl : ('fw-dlg-' + Math.random().toString(36).slice(2, 8));
    let dlg = typeof idOrEl === 'string' ? document.getElementById(idOrEl) : idOrEl;
    let created = false;
    if (!dlg) {
      dlg = document.createElement('dialog');
      dlg.id = dlgId;
      document.body.appendChild(dlg);
      created = true;
    }
    dlg.className = 'fw-dialog' + (cfg.size === 'sm' ? ' fw-dialog-sm' : (cfg.size === 'lg' ? ' fw-dialog-lg' : ''));
    dlg.setAttribute('closedby', cfg.closedBy || 'any');
    dlg.setAttribute('aria-labelledby', `${dlgId}-title`);
    if (cfg.accent) dlg.setAttribute('data-accent', cfg.accent);

    const fields = Array.isArray(cfg.fields) ? cfg.fields : [];
    const fieldEls = new Map();

    const header = document.createElement('h2');
    header.id = `${dlgId}-title`;
    header.className = 'fw-dialog-header';
    header.textContent = cfg.title || 'Edit';

    const form = document.createElement('form');
    form.method = 'dialog';
    form.className = 'fw-dialog-body fw-form-grid';

    fields.forEach(f => {
      if (!f) return;
      if (f.type === 'divider') {
        const div = document.createElement('div');
        div.className = 'fw-divider-label';
        div.textContent = f.label || '';
        form.appendChild(div);
        return;
      }
      const key = f.name || f.key || '';
      const fid = `${dlgId}-f-${key}`;
      if (f.type === 'switch' || f.type === 'checkbox') {
        const row = document.createElement('label');
        row.className = 'fw-setting-row';
        row.setAttribute('for', fid);
        const textWrap = document.createElement('span');
        textWrap.innerHTML = `<div style="font-weight:600;color:var(--text);">${esc(f.label || key)}</div>${f.hint ? `<div class="field-hint">${esc(f.hint)}</div>` : ''}`;
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.id = fid;
        input.name = key;
        if (f.defaultValue) input.checked = true;
        if (f.type === 'switch') {
          const sw = document.createElement('span');
          sw.className = 'fw-switch';
          sw.appendChild(input);
          row.appendChild(textWrap);
          row.appendChild(sw);
        } else {
          input.className = 'fw-check';
          row.appendChild(textWrap);
          row.appendChild(input);
        }
        form.appendChild(row);
        if (key) fieldEls.set(key, { type: f.type, el: input });
        return;
      }

      const group = document.createElement('div');
      group.className = 'field-group';
      const lbl = document.createElement('label');
      lbl.className = 'field-label';
      lbl.setAttribute('for', fid);
      lbl.textContent = f.label || key;
      group.appendChild(lbl);

      let input;
      if (f.type === 'textarea') {
        input = document.createElement('textarea');
        input.className = 'input';
        input.rows = Number(f.rows) || 3;
      } else if (f.type === 'select') {
        input = document.createElement('select');
        input.className = 'input';
        (Array.isArray(f.options) ? f.options : []).forEach(opt => {
          const o = document.createElement('option');
          o.value = typeof opt === 'object' ? String(opt.value) : String(opt);
          o.textContent = typeof opt === 'object' ? String(opt.label != null ? opt.label : opt.value) : String(opt);
          input.appendChild(o);
        });
      } else {
        input = document.createElement('input');
        input.type = f.type || 'text';
        input.className = 'input';
        if (f.min != null) input.min = String(f.min);
        if (f.max != null) input.max = String(f.max);
        if (f.step != null) input.step = String(f.step);
      }
      input.id = fid;
      input.name = key;
      if (f.placeholder) input.placeholder = f.placeholder;
      if (f.required) input.required = true;
      if (f.defaultValue != null) input.value = String(f.defaultValue);
      group.appendChild(input);

      if (f.hint) {
        const hint = document.createElement('div');
        hint.className = 'field-hint';
        hint.textContent = f.hint;
        group.appendChild(hint);
      }
      form.appendChild(group);
      if (key) fieldEls.set(key, { type: f.type || 'text', el: input });
    });

    const footer = document.createElement('div');
    footer.className = 'fw-dialog-footer';
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'btn btn-light';
    cancelBtn.textContent = cfg.cancelLabel || 'Cancel';
    cancelBtn.addEventListener('click', () => {
      if (typeof closeTopLayer === 'function') closeTopLayer(dlg, 'cancel');
      else dlg.close('cancel');
    });
    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'btn ' + (cfg.danger ? 'btn-danger' : 'btn-primary');
    saveBtn.textContent = cfg.saveLabel || 'Save';
    saveBtn.addEventListener('click', () => {
      if (typeof form.reportValidity === 'function' && !form.reportValidity()) return;
      const values = getValues();
      if (typeof cfg.onSave === 'function') {
        const res = cfg.onSave(values, api);
        if (res === false) return;
      }
      if (typeof closeTopLayer === 'function') closeTopLayer(dlg, 'save');
      else dlg.close('save');
    });
    footer.appendChild(cancelBtn);
    footer.appendChild(saveBtn);

    dlg.innerHTML = '';
    dlg.appendChild(header);
    dlg.appendChild(form);
    dlg.appendChild(footer);
    if (typeof initDialogLightDismiss === 'function') initDialogLightDismiss(dlg);

    function getValues() {
      const out = {};
      fieldEls.forEach((rec, k) => {
        if (rec.type === 'switch' || rec.type === 'checkbox') out[k] = Boolean(rec.el.checked);
        else if (rec.type === 'number') out[k] = rec.el.value === '' ? null : Number(rec.el.value);
        else out[k] = rec.el.value;
      });
      return out;
    }

    function setValues(vals) {
      if (!vals || typeof vals !== 'object') return;
      fieldEls.forEach((rec, k) => {
        if (!Object.prototype.hasOwnProperty.call(vals, k)) return;
        const v = vals[k];
        if (rec.type === 'switch' || rec.type === 'checkbox') rec.el.checked = Boolean(v);
        else rec.el.value = v == null ? '' : String(v);
      });
    }

    function open(initialValues) {
      if (initialValues) setValues(initialValues);
      if (typeof dlg.showModal === 'function' && !dlg.open) dlg.showModal();
    }

    function close(returnVal) {
      if (typeof closeTopLayer === 'function') closeTopLayer(dlg, returnVal || 'cancel');
      else if (dlg.open) dlg.close(returnVal || 'cancel');
    }

    const api = {
      el: dlg,
      open,
      close,
      getValues,
      setValues,
      setTitle: (t) => { header.textContent = String(t || ''); },
      destroy: () => { if (created) dlg.remove(); else dlg.innerHTML = ''; }
    };
    return api;
  }

  /**
   * 1-call shorthand combining `createToastManager()` + `mountToastStack()`.
   */
  function createToaster(stackEl, options) {
    const opts = options || {};
    const el = typeof stackEl === 'string' ? document.querySelector(stackEl) : stackEl;
    const manager = createToastManager(opts.defaultDurationMs || 4000, opts);
    const view = el ? mountToastStack(el, manager, opts) : null;
    const pushTyped = (type, msgOrOpts, optTitle) => {
      if (msgOrOpts && typeof msgOrOpts === 'object') {
        return manager.push(Object.assign({ type }, msgOrOpts));
      }
      return manager.push({ type, title: optTitle || '', message: msgOrOpts });
    };
    return {
      manager,
      view,
      push: (msgOrOpts, type, dur) => manager.push(msgOrOpts, type, dur),
      info: (msg, title) => pushTyped('info', msg, title),
      success: (msg, title) => pushTyped('success', msg, title),
      warning: (msg, title) => pushTyped('warning', msg, title),
      error: (msg, title) => pushTyped('danger', msg, title),
      dismiss: (id) => manager.dismiss(id),
      clear: () => manager.clear(),
      destroy: () => { if (view && typeof view.destroy === 'function') view.destroy(); }
    };
  }

  /**
   * Shared floating tooltip for collapsed sidebar rail icons (`.nav-group-toggle`
   * and `.sidebar-item` inside `.app-sidebar.collapsed`). Uses event delegation
   * so dynamic Alpine `x-for` items work automatically and suppresses native
   * `title` popups while the styled popover tooltip is active.
   */
  function initCollapsedSidebarTooltips() {
    if (typeof window === 'undefined' || typeof document === 'undefined' || !document.body) return null;
    if (window.__fwSidebarRailTipsBound) return window.__fwSidebarRailTipsBound;

    const tip = document.getElementById('fw-sidebar-rail-tip') || document.createElement('div');
    if (typeof tip.showPopover !== 'function') return null;
    if (!tip.id) tip.id = 'fw-sidebar-rail-tip';
    tip.setAttribute('popover', 'hint');
    tip.setAttribute('role', 'tooltip');
    tip.className = 'fw-tooltip fw-sidebar-rail-tip';
    if (!tip.parentElement) document.body.appendChild(tip);

    let activeEl = null;
    let showTimer = null;
    const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();

    function getRailTarget(node) {
      if (!node || typeof node.closest !== 'function') return null;
      return node.closest('.app-sidebar.collapsed .nav-group-toggle, .app-sidebar.collapsed .sidebar-item');
    }

    function readLabel(el) {
      if (!el) return '';
      if (el.classList.contains('nav-group-toggle')) {
        const labelEl = el.querySelector('.nav-group-title > span:not(.nav-group-icon)');
        const txt = labelEl ? norm(labelEl.textContent) : '';
        if (txt) return txt;
      } else {
        const labelEl = el.querySelector('.sidebar-item-label, .truncate');
        const txt = labelEl ? norm(labelEl.textContent) : '';
        if (txt) return txt;
      }
      return norm(
        (el.dataset && el.dataset.fwSavedTitle) ||
        el.getAttribute('title') ||
        el.getAttribute('aria-label') ||
        el.textContent
      );
    }

    function readCount(el) {
      if (!el || !el.classList.contains('sidebar-item')) return '';
      const cntEl = el.querySelector('.sidebar-count');
      if (!cntEl || cntEl.hidden || cntEl.style.display === 'none') return '';
      const txt = norm(cntEl.textContent);
      return txt && txt !== '0' ? txt : '';
    }

    function restoreTitle(el) {
      if (el && el.dataset && Object.prototype.hasOwnProperty.call(el.dataset, 'fwSavedTitle')) {
        el.setAttribute('title', el.dataset.fwSavedTitle);
        delete el.dataset.fwSavedTitle;
      }
    }

    function positionTip(el) {
      if (!el || !el.isConnected) return;
      const r = el.getBoundingClientRect();
      const left = Math.round(r.right + 10);
      const centerY = Math.round(r.top + r.height / 2);
      tip.style.left = `${left}px`;
      tip.style.top = `${Math.max(18, Math.min(window.innerHeight - 18, centerY))}px`;
      const tr = tip.getBoundingClientRect();
      if (tr.right > window.innerWidth - 8) {
        tip.style.left = `${Math.max(8, Math.round(window.innerWidth - tr.width - 8))}px`;
      }
    }

    function hide() {
      clearTimeout(showTimer);
      showTimer = null;
      if (activeEl) {
        restoreTitle(activeEl);
        activeEl = null;
      }
      if (tip.matches(':popover-open')) {
        try { tip.hidePopover(); } catch (e) {}
      }
    }

    function showFor(el, immediate) {
      const target = getRailTarget(el);
      if (!target) { hide(); return; }
      const label = readLabel(target);
      if (!label) { hide(); return; }

      clearTimeout(showTimer);
      const run = () => {
        if (!target.isConnected || !target.closest('.app-sidebar.collapsed')) { hide(); return; }
        if (activeEl && activeEl !== target) restoreTitle(activeEl);
        if (target.hasAttribute('title')) {
          target.dataset.fwSavedTitle = target.getAttribute('title');
          target.removeAttribute('title');
        }
        activeEl = target;
        tip.textContent = '';
        const textSpan = document.createElement('span');
        textSpan.textContent = label;
        tip.appendChild(textSpan);
        const count = readCount(target);
        if (count) {
          const cntSpan = document.createElement('span');
          cntSpan.className = 'fw-sidebar-rail-tip-count';
          cntSpan.textContent = count;
          tip.appendChild(cntSpan);
        }
        if (!tip.matches(':popover-open')) {
          try { tip.showPopover(); } catch (e) { return; }
        }
        positionTip(target);
      };
      if (immediate) run();
      else showTimer = setTimeout(run, 90);
    }

    const onPointerOver = (ev) => {
      if (ev.pointerType === 'touch') return;
      const target = getRailTarget(ev.target);
      if (!target || target === activeEl) return;
      showFor(target, false);
    };
    const onPointerOut = (ev) => {
      const target = getRailTarget(ev.target);
      if (!target) return;
      if (ev.relatedTarget && target.contains(ev.relatedTarget)) return;
      if (target === activeEl || showTimer != null) hide();
    };
    const onFocusIn = (ev) => {
      const target = getRailTarget(ev.target);
      if (!target) return;
      showFor(target, true);
    };
    const onFocusOut = (ev) => {
      const target = getRailTarget(ev.target);
      if (!target) return;
      if (ev.relatedTarget && target.contains(ev.relatedTarget)) return;
      if (target === activeEl) hide();
    };
    const onKeyDown = (ev) => {
      if (ev.key === 'Escape') hide();
    };
    const onClick = () => {
      if (!activeEl) return;
      requestAnimationFrame(() => {
        if (!activeEl || !activeEl.isConnected || !activeEl.closest('.app-sidebar.collapsed')) {
          hide();
        } else {
          positionTip(activeEl);
        }
      });
    };

    document.addEventListener('pointerover', onPointerOver, { passive: true });
    document.addEventListener('pointerout', onPointerOut, { passive: true });
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('focusout', onFocusOut);
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('scroll', hide, { passive: true, capture: true });
    document.addEventListener('click', onClick, { passive: true });

    const api = {
      hide,
      destroy: () => {
        hide();
        document.removeEventListener('pointerover', onPointerOver);
        document.removeEventListener('pointerout', onPointerOut);
        document.removeEventListener('focusin', onFocusIn);
        document.removeEventListener('focusout', onFocusOut);
        document.removeEventListener('keydown', onKeyDown);
        document.removeEventListener('scroll', hide, { capture: true });
        document.removeEventListener('click', onClick);
        tip.remove();
        window.__fwSidebarRailTipsBound = null;
      }
    };
    window.__fwSidebarRailTipsBound = api;
    return api;
  }

  /**
   * Auto-bootstrap core framework interactive behaviors so host apps don't
   * need per-app boilerplate wiring. Idempotent and safe to run once per page.
   */
  (function _fwAutoBootstrap() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    if (window.__fwAutoBootstrapped) return;
    window.__fwAutoBootstrapped = true;

    function boot() {
      if (typeof initDialogLightDismiss === 'function') initDialogLightDismiss(document);
      if (typeof initPopoverPositionFallbacks === 'function') initPopoverPositionFallbacks(document);
      if (typeof initExpandingGroups === 'function') initExpandingGroups(document);
      if (typeof initAccordions === 'function') initAccordions(document);
      if (typeof initTooltips === 'function') initTooltips(document);
      if (typeof initCollapsedSidebarTooltips === 'function') initCollapsedSidebarTooltips();
      if (typeof initTopnav === 'function') initTopnav(document);
      if (typeof initQtySteppers === 'function') initQtySteppers(document);

      if (typeof MutationObserver !== 'undefined' && document.body) {
        let timer = null;
        const mo = new MutationObserver(() => {
          if (timer) return;
          timer = setTimeout(() => {
            timer = null;
            if (typeof initExpandingGroups === 'function') initExpandingGroups(document);
            if (typeof initAccordions === 'function') initAccordions(document);
            if (typeof initTooltips === 'function') initTooltips(document);
            if (typeof initTopnav === 'function') initTopnav(document);
            if (typeof initQtySteppers === 'function') initQtySteppers(document);
          }, 120);
        });
        mo.observe(document.body, { childList: true, subtree: true });
      }
    }

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', boot, { once: true });
    } else {
      boot();
    }
  })();
