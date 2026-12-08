import { buildContainerPreviewClientScript } from '@inbrowser/driver';

/**
 * Guest preview bootstrap helpers injected via `PreviewOptions.clientScript`
 * (`/__inbrowser__/preview-client.js`) alongside `@inbrowser/driver`'s preload:
 *
 * 1. ESbuild object-spread / rest helpers (`__spreadValues`, `__spreadProps`, `__objRest`)
 *    for pre-bundled ESM dependencies inside in-browser Vite.
 * 2. Cross-origin HTTP status probe responder (`mdmedia.prototype-preview-probe`) so
 *    Studio can verify 200 vs 5xx status on preview routes.
 * 3. Fallback runtime error & Vite overlay forwarder (`mdmedia.prototype-preview-error`)
 *    for streaming verification and the floating preview issue banner.
 * 4. Practice-mode registry (`window.__driver = { probes, controllers, schemas }`),
 *    declarative parameter-table `requestAnimationFrame` policy runner (`window.__studioPractice`),
 *    and `postMessage` RPC responder (`mdmedia.prototype-practice-rpc` -> `mdmedia.prototype-practice-rpc-result`).
 * 5. Studio AI bridge (`window.studio.ai.generate`) relaying stateless text inference requests
 *    to the parent Studio window over `postMessage` (`mdmedia.prototype-studio-ai-request` ->
 *    `mdmedia.prototype-studio-ai-response`).
 * 6. Studio RPC bridge (`window.studio.rpc.register` / `unregister` + built-in `rpc.list`)
 *    answering parent-originated method calls (`mdmedia.prototype-studio-rpc-request` ->
 *    `mdmedia.prototype-studio-rpc-response`, change signal `mdmedia.prototype-studio-rpc-changed`).
 * 7. Studio persistent state bridge (`window.studio.state.get` / `set` / `delete` / `subscribe`)
 *    synced with Firestore via the host Studio tab (`mdmedia.prototype-studio-state-request` ->
 *    `mdmedia.prototype-studio-state-response`, push stream `mdmedia.prototype-studio-state-sync`).
 */
export const STUDIO_PREVIEW_EXTRA_CLIENT_SCRIPT = `;(function () {
  if (typeof window === 'undefined') return;
  var __defProp = Object.defineProperty;
  var __defProps = Object.defineProperties;
  var __getOwnPropDescs = Object.getOwnPropertyDescriptors;
  var __getOwnPropSymbols = Object.getOwnPropertySymbols;
  var __hasOwnProp = Object.prototype.hasOwnProperty;
  var __propIsEnum = Object.prototype.propertyIsEnumerable;
  var __defNormalProp = function (obj, key, value) {
    return key in obj
      ? __defProp(obj, key, { enumerable: true, configurable: true, writable: true, value: value })
      : (obj[key] = value);
  };
  if (typeof window.__spreadValues !== 'function') {
    window.__spreadValues = function (a, b) {
      for (var prop in (b || (b = {}))) {
        if (__hasOwnProp.call(b, prop)) __defNormalProp(a, prop, b[prop]);
      }
      if (__getOwnPropSymbols) {
        var syms = __getOwnPropSymbols(b);
        for (var i = 0; i < syms.length; i++) {
          if (__propIsEnum.call(b, syms[i])) __defNormalProp(a, syms[i], b[syms[i]]);
        }
      }
      return a;
    };
  }
  if (typeof window.__spreadProps !== 'function') {
    window.__spreadProps = function (a, b) {
      return __defProps(a, __getOwnPropDescs(b));
    };
  }
  if (typeof window.__objRest !== 'function') {
    window.__objRest = function (source, exclude) {
      var target = {};
      for (var prop in source) {
        if (__hasOwnProp.call(source, prop) && exclude.indexOf(prop) < 0) target[prop] = source[prop];
      }
      if (source != null && __getOwnPropSymbols) {
        var syms = __getOwnPropSymbols(source);
        for (var i = 0; i < syms.length; i++) {
          if (exclude.indexOf(syms[i]) < 0 && __propIsEnum.call(source, syms[i])) {
            target[syms[i]] = source[syms[i]];
          }
        }
      }
      return target;
    };
  }
  if (!window.__mdmediaPreviewErrorBridgeInstalled) {
    window.__mdmediaPreviewErrorBridgeInstalled = true;
    function send(kind, message) {
      try {
        if (window.parent && window.parent !== window) {
          window.parent.postMessage(
            {
              channel: 'mdmedia.prototype-preview-error',
              kind: kind,
              message: String(message || '').slice(0, 1200),
            },
            '*'
          );
        }
      } catch (_) {}
    }
    window.addEventListener('error', function (ev) {
      var detail = ev && ev.error && ev.error.stack ? ev.error.stack : (ev && ev.message) || 'Runtime error';
      send('error', detail);
    });
    window.addEventListener('unhandledrejection', function (ev) {
      var reason = ev && ev.reason;
      var detail = reason && reason.stack ? reason.stack : String(reason || 'Unhandled promise rejection');
      send('unhandledrejection', detail);
    });
    if (typeof MutationObserver === 'function') {
      var observer = new MutationObserver(function () {
        var overlay = document.querySelector('vite-error-overlay');
        if (!overlay) return;
        var text = overlay.shadowRoot ? overlay.shadowRoot.textContent : overlay.textContent;
        if (text && text.trim()) send('vite-overlay', '[vite-overlay] ' + text.trim());
      });
      if (document.documentElement) {
        observer.observe(document.documentElement, { childList: true, subtree: true });
      }
    }
  }
  if (!window.__mdmediaPreviewProbeInstalled) {
    window.__mdmediaPreviewProbeInstalled = true;
    window.addEventListener('message', function (ev) {
      var data = ev && ev.data;
      if (!data || data.channel !== 'mdmedia.prototype-preview-probe' || !data.requestId) return;
      var probePath = String(data.path || './');
      fetch(probePath, { cache: 'no-store' })
        .then(function (res) {
          if (res.status >= 500) {
            return res.text().then(function (txt) {
              return { status: res.status, body: String(txt || '').slice(0, 1200) };
            });
          }
          return { status: res.status, body: '' };
        })
        .catch(function () {
          return { status: 0, body: '' };
        })
        .then(function (out) {
          if (window.parent && window.parent !== window) {
            window.parent.postMessage(
              {
                channel: 'mdmedia.prototype-preview-probe-result',
                requestId: data.requestId,
                status: out.status,
                body: out.body,
              },
              '*'
            );
          }
        });
    });
  }
  if (!window.__mdmediaPracticeBridgeInstalled) {
    window.__mdmediaPracticeBridgeInstalled = true;
    var drv = window.__driver && typeof window.__driver === 'object' ? window.__driver : {};
    if (!drv.probes || typeof drv.probes !== 'object') drv.probes = {};
    if (!drv.controllers || typeof drv.controllers !== 'object') drv.controllers = {};
    if (!drv.schemas || typeof drv.schemas !== 'object') drv.schemas = {};
    window.__driver = drv;

    var FORBIDDEN_KEYS = {
      code: true,
      fn: true,
      script: true,
      eval: true,
      body: true,
      expression: true,
      function: true,
    };

    var DEFAULT_RUNNER_SCHEMA = {
      gapJumpLeadPx: { type: 'number', min: 0, max: 100, baseline: 8 },
      leadSpeedScaleMs: { type: 'number', min: 0, max: 120, baseline: 0 },
      crumbleExtraLeadPx: { type: 'number', min: 0, max: 60, baseline: 0 },
      jumpHoldBaseMs: { type: 'number', min: 40, max: 380, baseline: 70 },
      jumpHoldPerGapMs: { type: 'number', min: 0, max: 8, baseline: 0 },
      jumpHoldPerClimbMs: { type: 'number', min: 0, max: 10, baseline: 0 },
      springMode: { type: 'enum', values: ['ignore', 'ride', 'dive_pad'], baseline: 'ignore' },
      walkerJumpDistPx: { type: 'number', min: 0, max: 130, baseline: 0 },
      walkerHoldMs: { type: 'number', min: 50, max: 340, baseline: 120 },
      overshootDiveMarginPx: { type: 'number', min: 0, max: 40, baseline: 0 },
    };

    function makePracticeError(code, message) {
      var err = new Error(message);
      err.code = code;
      return err;
    }

    function clampNum(v, min, max) {
      return Math.min(max, Math.max(min, v));
    }

    function round2(v) {
      return Math.round(v * 100) / 100;
    }

    function round3(v) {
      return Math.round(v * 1000) / 1000;
    }

    function listProbeNames() {
      var keys = Object.keys(drv.probes || {});
      var out = [];
      for (var i = 0; i < keys.length; i++) {
        if (typeof drv.probes[keys[i]] === 'function') out.push(keys[i]);
      }
      return out;
    }

    function resolveProbeName(requested) {
      var names = listProbeNames();
      if (typeof requested === 'string' && requested.trim()) {
        var target = requested.trim();
        if (typeof drv.probes[target] !== 'function') {
          throw makePracticeError(
            'NO_PRACTICE_PROBE',
            'Practice probe "' + target + '" is not registered. Available probes: ' + (names.join(', ') || 'none')
          );
        }
        return target;
      }
      if (names.length === 0) {
        throw makePracticeError(
          'NO_PRACTICE_PROBE',
          'No practice probes are registered on window.__driver.probes.'
        );
      }
      if (names.length > 1) {
        throw makePracticeError(
          'AMBIGUOUS_PRACTICE_PROBE',
          'Multiple practice probes are registered (' + names.join(', ') + '); specify probe explicitly.'
        );
      }
      return names[0];
    }

    function parseDeclarativePolicy(rawPolicy, schemaObj) {
      if (rawPolicy === undefined || rawPolicy === null) {
        rawPolicy = {};
      }
      if (typeof rawPolicy !== 'object' || Array.isArray(rawPolicy)) {
        throw makePracticeError(
          'INVALID_PRACTICE_POLICY',
          'Policy must be a declarative JSON parameter object; functions and code strings are forbidden.'
        );
      }
      var keys = Object.keys(rawPolicy);
      for (var i = 0; i < keys.length; i++) {
        var k = keys[i];
        var v = rawPolicy[k];
        if (FORBIDDEN_KEYS[k]) {
          throw makePracticeError(
            'INVALID_PRACTICE_POLICY',
            'Executable policy field "' + k + '" is forbidden; supply numeric, boolean, or tactic enum parameters only.'
          );
        }
        if (typeof v === 'function') {
          throw makePracticeError(
            'INVALID_PRACTICE_POLICY',
            'Function value at "' + k + '" is forbidden; supply JSON primitives only.'
          );
        }
        if (typeof v === 'object' && v !== null) {
          throw makePracticeError(
            'INVALID_PRACTICE_POLICY',
            'Nested object/array value at "' + k + '" is forbidden; supply flat scalar parameter-table entries only.'
          );
        }
      }

      var paramDefs = {};
      var defKeys = Object.keys(DEFAULT_RUNNER_SCHEMA);
      for (var d = 0; d < defKeys.length; d++) {
        paramDefs[defKeys[d]] = DEFAULT_RUNNER_SCHEMA[defKeys[d]];
      }
      if (schemaObj && schemaObj.parameters && typeof schemaObj.parameters === 'object') {
        var customKeys = Object.keys(schemaObj.parameters);
        for (var c = 0; c < customKeys.length; c++) {
          var ck = customKeys[c];
          if (schemaObj.parameters[ck] && typeof schemaObj.parameters[ck] === 'object') {
            paramDefs[ck] = schemaObj.parameters[ck];
          }
        }
      }

      var resolved = {};
      var allParamNames = Object.keys(paramDefs);
      for (var p = 0; p < allParamNames.length; p++) {
        var name = allParamNames[p];
        var spec = paramDefs[name];
        var provided = rawPolicy[name];
        if (provided === undefined) {
          resolved[name] = spec.baseline;
          continue;
        }
        if (spec.type === 'number') {
          if (typeof provided !== 'number' || !Number.isFinite(provided)) {
            throw makePracticeError(
              'INVALID_PRACTICE_POLICY',
              'Policy parameter "' + name + '" must be a finite number.'
            );
          }
          var minV = typeof spec.min === 'number' ? spec.min : -Infinity;
          var maxV = typeof spec.max === 'number' ? spec.max : Infinity;
          resolved[name] = clampNum(provided, minV, maxV);
        } else if (spec.type === 'enum') {
          var allowed = Array.isArray(spec.values) ? spec.values : [];
          if (typeof provided !== 'string' || allowed.indexOf(provided) < 0) {
            throw makePracticeError(
              'INVALID_PRACTICE_POLICY',
              'Policy parameter "' + name + '" must be one of: ' + allowed.join(', ') + '.'
            );
          }
          resolved[name] = provided;
        } else if (spec.type === 'boolean') {
          if (typeof provided !== 'boolean') {
            throw makePracticeError(
              'INVALID_PRACTICE_POLICY',
              'Policy parameter "' + name + '" must be a boolean.'
            );
          }
          resolved[name] = provided;
        } else {
          resolved[name] = provided;
        }
      }

      for (var j = 0; j < keys.length; j++) {
        var extraKey = keys[j];
        if (!__hasOwnProp.call(resolved, extraKey)) {
          var extraVal = rawPolicy[extraKey];
          if (
            typeof extraVal !== 'number' &&
            typeof extraVal !== 'boolean' &&
            typeof extraVal !== 'string'
          ) {
            throw makePracticeError(
              'INVALID_PRACTICE_POLICY',
              'Unsupported value type for policy parameter "' + extraKey + '".'
            );
          }
          if (typeof extraVal === 'string' && extraVal.length > 64) {
            throw makePracticeError(
              'INVALID_PRACTICE_POLICY',
              'String policy parameter "' + extraKey + '" exceeds maximum enum token length (64).'
            );
          }
          resolved[extraKey] = extraVal;
        }
      }

      return resolved;
    }

    function buildDeathContext(state, cause, lastJump) {
      var runner = state && state.runner ? state.runner : null;
      var cur = state && state.currentSpan ? state.currentSpan : null;
      var upcoming = state && Array.isArray(state.upcomingSpans) ? state.upcomingSpans : [];
      var next = upcoming.length > 0 ? upcoming[0] : null;
      var foes = state && Array.isArray(state.nearestFoes) ? state.nearestFoes : [];
      var foe = foes.length > 0 ? foes[0] : null;

      var lavaEntry = null;
      var summary = '';
      var wx = runner && typeof runner.worldX === 'number' ? runner.worldX : 0;

      if (cause === 'lava') {
        var distShort = next && typeof next.x === 'number' ? round2(next.x - wx) : null;
        var ranOffWithoutJump =
          !lastJump ||
          lastJump.reason === 'wake' ||
          (cur !== null &&
            typeof cur.index === 'number' &&
            lastJump.spanIndex !== null &&
            lastJump.spanIndex < cur.index);
        lavaEntry = {
          fromSpanIndex: cur ? cur.index : null,
          toSpanIndex: next ? next.index : null,
          gapPx: next ? next.gapFromPrevPx : null,
          dyPx: next ? next.dyFromPrevPx : null,
          distShortOfNextPierLeftEdgePx: distShort,
          ranOffPierWithoutJumping: Boolean(ranOffWithoutJump),
        };
        if (ranOffWithoutJump && cur) {
          summary =
            'Fell into lava after running off Span ' +
            cur.index +
            ' (' +
            cur.kind +
            ', width=' +
            cur.width +
            'px) without initiating a gap jump before rightEdgeX=' +
            cur.rightEdgeX +
            ' (next gap=' +
            (next ? next.gapFromPrevPx : '?') +
            'px, dy=' +
            (next ? next.dyFromPrevPx : 0) +
            'px).';
        } else {
          summary =
            'Fell into lava at worldX=' +
            wx +
            ' crossing Span ' +
            (cur ? cur.index : '?') +
            ' (' +
            (cur ? cur.kind : '?') +
            ') -> Span ' +
            (next ? next.index : '?') +
            ' (gap=' +
            (next ? next.gapFromPrevPx : '?') +
            'px, dy=' +
            (next ? next.dyFromPrevPx : 0) +
            'px): ' +
            (distShort !== null && distShort >= 0
              ? distShort + 'px short of'
              : Math.abs(distShort || 0) + 'px past') +
            ' Span ' +
            (next ? next.index : '?') +
            ' left edge (last jump reason=' +
            (lastJump ? lastJump.reason : 'none') +
            ', lead=' +
            (lastJump && lastJump.distFromTakeoffRightEdgePx !== null
              ? lastJump.distFromTakeoffRightEdgePx
              : '?') +
            'px, holdMs=' +
            (lastJump && lastJump.holdMs !== null ? lastJump.holdMs : '?') +
            ').';
        }
      } else if (foe) {
        summary =
          'Collided with ' +
          foe.kind +
          ' foe on Span ' +
          (foe.spanIndex !== null && foe.spanIndex !== undefined ? foe.spanIndex : 'gap') +
          ' at relX=' +
          foe.relX +
          'px, relY=' +
          foe.relY +
          'px (runner grounded=' +
          (runner ? runner.grounded : false) +
          ', y=' +
          (runner ? runner.y : 0) +
          ', vy=' +
          (runner ? runner.vy : 0) +
          ', foe vx=' +
          foe.vx +
          ').';
      } else {
        summary =
          'Defeated (' +
          String(cause || 'unknown') +
          ') at worldX=' +
          wx +
          ', y=' +
          (runner ? runner.y : 0) +
          '.';
      }

      return {
        diagnosticSummary: summary,
        runner: runner
          ? {
              worldX: runner.worldX,
              y: runner.y,
              vx: runner.vx,
              vy: runner.vy,
              speed: runner.speed,
              grounded: runner.grounded,
              diving: runner.diving,
              shielded: runner.shielded,
              paceTier: typeof state.paceTier === 'number' ? state.paceTier : 0,
            }
          : null,
        currentSpan: cur
          ? {
              index: cur.index,
              kind: cur.kind,
              widthPx: cur.width,
              y: cur.y,
              rightEdgeX: cur.rightEdgeX,
              crumbleProgress: cur.crumbleProgress,
              springRelX: cur.springRelX !== undefined ? cur.springRelX : null,
            }
          : null,
        nextSpan: next
          ? {
              index: next.index,
              kind: next.kind,
              widthPx: next.width,
              y: next.y,
              leftEdgeX: next.x,
              gapPx: next.gapFromPrevPx,
              dyPx: next.dyFromPrevPx,
            }
          : null,
        lastJump: lastJump,
        lavaEntry: lavaEntry,
        nearestFoe: foe
          ? {
              kind: foe.kind,
              phase: foe.phase,
              spanIndex: foe.spanIndex !== undefined ? foe.spanIndex : null,
              relX: foe.relX,
              relY: foe.relY,
              vx: foe.vx,
              vy: foe.vy,
            }
          : null,
      };
    }

    var activeAbortFn = null;
    var nowClock = function () {
      return typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now();
    };
    var nativeRaf =
      typeof window.requestAnimationFrame === 'function'
        ? window.requestAnimationFrame.bind(window)
        : null;
    var nativeCaf =
      typeof window.cancelAnimationFrame === 'function'
        ? window.cancelAnimationFrame.bind(window)
        : null;
    var nextRafHandle = 1;
    var pendingRaf = new Map();
    var bgWorker = null;
    var bgWorkerFailed = false;
    var bgRunning = false;
    var bgFallbackTimer = 0;

    function isHiddenPracticeActive() {
      return (
        activeAbortFn !== null &&
        typeof document !== 'undefined' &&
        document !== null &&
        document.hidden === true
      );
    }

    function pumpHiddenRaf() {
      if (!isHiddenPracticeActive()) {
        syncHiddenRafPump();
        return;
      }
      if (pendingRaf.size === 0) return;
      var entries = Array.from(pendingRaf.entries());
      pendingRaf.clear();
      var ts = nowClock();
      for (var i = 0; i < entries.length; i++) {
        var item = entries[i][1];
        if (item.hasNative && nativeCaf) {
          try {
            nativeCaf(item.nativeId);
          } catch (_) {}
        }
        try {
          item.cb(ts);
        } catch (err) {
          setTimeout(
            function (e) {
              throw e;
            },
            0,
            err
          );
        }
      }
    }

    function syncHiddenRafPump() {
      if (!nativeRaf) return;
      if (isHiddenPracticeActive()) {
        if (!bgRunning) {
          bgRunning = true;
          if (
            !bgWorker &&
            !bgWorkerFailed &&
            typeof Worker === 'function' &&
            typeof Blob === 'function' &&
            typeof URL !== 'undefined' &&
            typeof URL.createObjectURL === 'function'
          ) {
            try {
              var blob = new Blob(
                [
                  "var t=0;self.onmessage=function(e){if(e.data==='start'){if(!t)t=setInterval(function(){self.postMessage(1);},16);}else if(e.data==='stop'){if(t){clearInterval(t);t=0;}}};",
                ],
                { type: 'text/javascript' }
              );
              var blobUrl = URL.createObjectURL(blob);
              bgWorker = new Worker(blobUrl);
              URL.revokeObjectURL(blobUrl);
              bgWorker.onmessage = function () {
                pumpHiddenRaf();
              };
              bgWorker.onerror = function () {
                bgWorkerFailed = true;
                try {
                  bgWorker.terminate();
                } catch (_) {}
                bgWorker = null;
                if (bgRunning && !bgFallbackTimer) {
                  bgFallbackTimer = setInterval(pumpHiddenRaf, 16);
                }
              };
            } catch (_) {
              bgWorkerFailed = true;
              bgWorker = null;
            }
          }
          if (bgWorker) {
            bgWorker.postMessage('start');
          } else if (!bgFallbackTimer) {
            bgFallbackTimer = setInterval(pumpHiddenRaf, 16);
          }
        }
      } else {
        if (bgRunning) {
          bgRunning = false;
          if (bgWorker) {
            try {
              bgWorker.postMessage('stop');
            } catch (_) {}
          }
          if (bgFallbackTimer) {
            clearInterval(bgFallbackTimer);
            bgFallbackTimer = 0;
          }
        }
        if (pendingRaf.size > 0) {
          pendingRaf.forEach(function (entry, handle) {
            if (!entry.hasNative) {
              entry.hasNative = true;
              entry.nativeId = nativeRaf(function (ts) {
                if (!pendingRaf.has(handle)) return;
                pendingRaf.delete(handle);
                entry.cb(ts);
              });
            }
          });
        }
      }
    }

    if (nativeRaf) {
      window.requestAnimationFrame = function (cb) {
        if (typeof cb !== 'function') return 0;
        var handle = nextRafHandle++;
        if (isHiddenPracticeActive()) {
          pendingRaf.set(handle, { cb: cb, nativeId: 0, hasNative: false });
          syncHiddenRafPump();
          return handle;
        }
        var entry = { cb: cb, nativeId: 0, hasNative: true };
        pendingRaf.set(handle, entry);
        entry.nativeId = nativeRaf(function (ts) {
          if (!pendingRaf.has(handle)) return;
          pendingRaf.delete(handle);
          cb(ts);
        });
        return handle;
      };
      window.cancelAnimationFrame = function (handle) {
        var entry = pendingRaf.get(handle);
        if (entry) {
          pendingRaf.delete(handle);
          if (entry.hasNative && nativeCaf) {
            try {
              nativeCaf(entry.nativeId);
            } catch (_) {}
          }
          return;
        }
        if (nativeCaf) {
          try {
            nativeCaf(handle);
          } catch (_) {}
        }
      };
      if (
        typeof document !== 'undefined' &&
        document !== null &&
        typeof document.addEventListener === 'function'
      ) {
        document.addEventListener('visibilitychange', syncHiddenRafPump);
      }
    }

    var rafRequest =
      typeof window.requestAnimationFrame === 'function'
        ? function (cb) {
            return window.requestAnimationFrame(cb);
          }
        : function (cb) {
            return setTimeout(function () {
              cb(nowClock());
            }, 16);
          };
    var rafCancel =
      typeof window.cancelAnimationFrame === 'function'
        ? function (id) {
            window.cancelAnimationFrame(id);
          }
        : function (id) {
            clearTimeout(id);
          };

    function runSingleEpisode(probeFn, ctrl, episodeIndex, episodeSeed, keepBest, policy, until) {
      return new Promise(function (resolve, reject) {
        var rafId = 0;
        var finished = false;

        function cleanup() {
          finished = true;
          if (rafId) rafCancel(rafId);
          if (activeAbortFn === onAbort) activeAbortFn = null;
          syncHiddenRafPump();
        }

        function onAbort() {
          cleanup();
          if (typeof ctrl.releaseJump === 'function') ctrl.releaseJump();
          reject(makePracticeError('PRACTICE_ABORTED', 'Policy execution aborted.'));
        }
        activeAbortFn = onAbort;
        syncHiddenRafPump();

        if (typeof ctrl.reset === 'function') {
          ctrl.reset({ seed: episodeSeed, keepBest: keepBest });
        }
        var initSnap;
        try {
          initSnap = probeFn();
        } catch (err) {
          cleanup();
          reject(err);
          return;
        }
        var startDefeats =
          initSnap && typeof initSnap.defeats === 'number' ? initSnap.defeats : 0;
        var wallStartMs = nowClock();
        var lastFrameMs = null;
        var frames = 0;
        var cooldownSec = 0;
        var woke = false;
        var wasSpringLaunching = false;
        var lastJump = null;
        var lastActiveState = null;
        var recentDecisions = [];

        function pushDecision(entry) {
          recentDecisions.push(entry);
          if (recentDecisions.length > 6) recentDecisions.shift();
        }

        function stepFrame(nowMs) {
          if (finished) return;
          var dtSec =
            lastFrameMs === null
              ? 1 / 60
              : clampNum((nowMs - lastFrameMs) / 1000, 0.001, 0.05);
          lastFrameMs = nowMs;
          frames += 1;
          cooldownSec = Math.max(0, cooldownSec - dtSec);

          var state;
          try {
            state = probeFn();
          } catch (err) {
            cleanup();
            reject(err);
            return;
          }

          var curDefeats = state && typeof state.defeats === 'number' ? state.defeats : 0;
          if (state.phase === 'defeat' || curDefeats > startDefeats) {
            var defeatSnap =
              state.phase === 'defeat'
                ? state
                : (state &&
                    state.lastDefeatState &&
                    typeof state.lastDefeatState === 'object' &&
                    state.lastDefeatState.runner
                    ? state.lastDefeatState
                    : lastActiveState || state);
            var cause =
              (defeatSnap && defeatSnap.lastDefeat) ||
              (state && state.lastDefeat) ||
              'lava';
            var survivedAtDeath =
              typeof defeatSnap.survivedSec === 'number'
                ? round3(defeatSnap.survivedSec)
                : typeof state.lastRunSurvivedSec === 'number'
                  ? round3(state.lastRunSurvivedSec)
                  : round3(state.survivedSec || 0);
            var spansAtDeath =
              typeof defeatSnap.spansCleared === 'number'
                ? defeatSnap.spansCleared
                : state.spansCleared || 0;
            var bestAtDeath = Math.max(
              typeof defeatSnap.bestSpans === 'number' ? defeatSnap.bestSpans : 0,
              typeof state.bestSpans === 'number' ? state.bestSpans : 0,
              spansAtDeath
            );
            var deathContext = buildDeathContext(defeatSnap, cause, lastJump);
            cleanup();
            resolve({
              episodeIndex: episodeIndex,
              seed: episodeSeed,
              survivedSec: survivedAtDeath,
              wallDurationMs: Math.round(nowMs - wallStartMs),
              frames: frames,
              spansCleared: spansAtDeath,
              bestSpans: bestAtDeath,
              outcome: 'defeat',
              defeatCause: String(cause),
              deathContext: deathContext,
              recentDecisions: recentDecisions.slice(),
            });
            return;
          }

          if (state.phase === 'active') {
            lastActiveState = state;
          }

          var curSurvived = typeof state.survivedSec === 'number' ? state.survivedSec : 0;
          var curSpans = typeof state.spansCleared === 'number' ? state.spansCleared : 0;
          var curBest = Math.max(typeof state.bestSpans === 'number' ? state.bestSpans : 0, curSpans);
          var metSurvival = until.survivedSec === undefined || curSurvived >= until.survivedSec;
          var metSpans = until.spansCleared === undefined || curSpans >= until.spansCleared;
          if (
            state.phase === 'active' &&
            (until.survivedSec !== undefined || until.spansCleared !== undefined) &&
            metSurvival &&
            metSpans
          ) {
            cleanup();
            if (typeof ctrl.releaseJump === 'function') ctrl.releaseJump();
            if (typeof ctrl.reset === 'function') {
              ctrl.reset({ seed: episodeSeed, keepBest: true });
            }
            resolve({
              episodeIndex: episodeIndex,
              seed: episodeSeed,
              survivedSec: round3(curSurvived),
              wallDurationMs: Math.round(nowMs - wallStartMs),
              frames: frames,
              spansCleared: curSpans,
              bestSpans: curBest,
              outcome: 'target_reached',
              defeatCause: null,
              deathContext: null,
              recentDecisions: recentDecisions.slice(),
            });
            return;
          }

          if (nowMs - wallStartMs >= until.maxWallMs) {
            cleanup();
            if (typeof ctrl.releaseJump === 'function') ctrl.releaseJump();
            if (typeof ctrl.reset === 'function') {
              ctrl.reset({ seed: episodeSeed, keepBest: true });
            }
            resolve({
              episodeIndex: episodeIndex,
              seed: episodeSeed,
              survivedSec: round3(curSurvived),
              wallDurationMs: Math.round(nowMs - wallStartMs),
              frames: frames,
              spansCleared: curSpans,
              bestSpans: curBest,
              outcome: 'limit_reached',
              defeatCause: null,
              deathContext: null,
              recentDecisions: recentDecisions.slice(),
            });
            return;
          }

          var runner = state.runner || {};
          var cur = state.currentSpan || null;
          var upcoming = Array.isArray(state.upcomingSpans) ? state.upcomingSpans : [];
          var next = upcoming.length > 0 ? upcoming[0] : null;
          var foes = Array.isArray(state.nearestFoes) ? state.nearestFoes : [];

          if (state.phase === 'idle') {
            if (!woke && cooldownSec <= 0 && typeof ctrl.jump === 'function') {
              woke = true;
              cooldownSec = 0.18;
              lastJump = {
                atSec: 0,
                reason: 'wake',
                spanIndex: cur ? cur.index : 0,
                spanKind: cur ? cur.kind : 'start',
                distFromTakeoffRightEdgePx: cur ? cur.distToRightEdgePx : null,
                holdMs: 90,
                speedPxPerSec: 0,
              };
              pushDecision({
                atSec: 0,
                action: 'wake_jump',
                spanIndex: cur ? cur.index : 0,
                spanKind: cur ? cur.kind : 'start',
                runnerWorldX: runner.worldX || 0,
                runnerY: runner.y || 0,
                distToRightEdgePx: cur ? cur.distToRightEdgePx : null,
                nextGapPx: next ? next.gapFromPrevPx : null,
                nextDyPx: next ? next.dyFromPrevPx : null,
                holdMs: 90,
                note: 'Woke runner from idle state',
              });
              ctrl.jump({ holdMs: 90 });
            }
          } else if (state.phase === 'active') {
            if (runner.grounded) {
              wasSpringLaunching = false;
            } else if (!wasSpringLaunching && typeof runner.vy === 'number' && runner.vy > 580) {
              wasSpringLaunching = true;
              lastJump = {
                atSec: round3(curSurvived),
                reason: 'spring_pad',
                spanIndex: cur ? cur.index : null,
                spanKind: cur ? cur.kind : 'spring',
                distFromTakeoffRightEdgePx: cur ? cur.distToRightEdgePx : null,
                holdMs: null,
                speedPxPerSec: runner.speed || 0,
              };
              pushDecision({
                atSec: round3(curSurvived),
                action: 'spring_launch',
                spanIndex: cur ? cur.index : null,
                spanKind: cur ? cur.kind : 'spring',
                runnerWorldX: runner.worldX || 0,
                runnerY: runner.y || 0,
                distToRightEdgePx: cur ? cur.distToRightEdgePx : null,
                nextGapPx: next ? next.gapFromPrevPx : null,
                nextDyPx: next ? next.dyFromPrevPx : null,
                note: 'Launched from spring pad (vy=' + runner.vy + ')',
              });
            }

            if (runner.grounded && cooldownSec <= 0 && cur && typeof ctrl.jump === 'function') {
              var distToEdge = cur.distToRightEdgePx;
              var holdForSpring =
                policy.springMode !== 'ignore' &&
                cur.kind === 'spring' &&
                cur.springRelX !== null &&
                cur.springRelX !== undefined &&
                cur.springRelX > -12;

              if (!holdForSpring) {
                var gap = next ? next.gapFromPrevPx : 64;
                var dy = next ? next.dyFromPrevPx : 0;
                var leadPx =
                  policy.gapJumpLeadPx +
                  ((runner.speed || 0) * policy.leadSpeedScaleMs) / 1000 +
                  (cur.kind === 'crumble' ? policy.crumbleExtraLeadPx : 0) +
                  (dy > 12 ? 6 : 0);

                if (distToEdge <= leadPx) {
                  var holdMs = Math.round(
                    clampNum(
                      policy.jumpHoldBaseMs +
                        Math.max(0, gap - 55) * policy.jumpHoldPerGapMs +
                        Math.max(0, dy) * policy.jumpHoldPerClimbMs,
                      40,
                      380
                    )
                  );
                  cooldownSec = 0.18;
                  lastJump = {
                    atSec: round3(curSurvived),
                    reason: 'gap',
                    spanIndex: cur.index,
                    spanKind: cur.kind,
                    distFromTakeoffRightEdgePx: distToEdge,
                    holdMs: holdMs,
                    speedPxPerSec: runner.speed || 0,
                  };
                  pushDecision({
                    atSec: round3(curSurvived),
                    action: 'gap_jump',
                    spanIndex: cur.index,
                    spanKind: cur.kind,
                    runnerWorldX: runner.worldX || 0,
                    runnerY: runner.y || 0,
                    distToRightEdgePx: distToEdge,
                    nextGapPx: gap,
                    nextDyPx: dy,
                    holdMs: holdMs,
                    note:
                      'Jumped at lead=' +
                      distToEdge +
                      'px (threshold=' +
                      round2(leadPx) +
                      'px) for gap=' +
                      gap +
                      'px, dy=' +
                      dy +
                      'px',
                  });
                  ctrl.jump({ holdMs: holdMs });
                } else if (policy.walkerJumpDistPx > 0) {
                  var overheadCeiling =
                    cur.overhead !== null &&
                    cur.overhead !== undefined &&
                    cur.overhead.relX >= -18 &&
                    cur.overhead.relX <= 38;
                  var walker = null;
                  for (var fi = 0; fi < foes.length; fi++) {
                    var cand = foes[fi];
                    if (
                      cand &&
                      cand.phase === 'active' &&
                      cand.kind === 'walker' &&
                      cand.spanIndex === cur.index &&
                      cand.relX > 12 &&
                      cand.relX <= policy.walkerJumpDistPx
                    ) {
                      walker = cand;
                      break;
                    }
                  }
                  if (walker && (!overheadCeiling || walker.relX <= 34)) {
                    var wHoldMs = Math.round(clampNum(policy.walkerHoldMs, 50, 340));
                    cooldownSec = 0.18;
                    lastJump = {
                      atSec: round3(curSurvived),
                      reason: 'walker',
                      spanIndex: cur.index,
                      spanKind: cur.kind,
                      distFromTakeoffRightEdgePx: distToEdge,
                      holdMs: wHoldMs,
                      speedPxPerSec: runner.speed || 0,
                    };
                    pushDecision({
                      atSec: round3(curSurvived),
                      action: 'walker_jump',
                      spanIndex: cur.index,
                      spanKind: cur.kind,
                      runnerWorldX: runner.worldX || 0,
                      runnerY: runner.y || 0,
                      distToRightEdgePx: distToEdge,
                      nextGapPx: gap,
                      nextDyPx: dy,
                      holdMs: wHoldMs,
                      note: 'Jumped for walker at relX=' + walker.relX + 'px',
                    });
                    ctrl.jump({ holdMs: wHoldMs });
                  }
                }
              }
            }

            if (
              !runner.grounded &&
              !runner.diving &&
              typeof runner.vy === 'number' &&
              runner.vy < 140 &&
              typeof ctrl.dive === 'function'
            ) {
              var candidates = cur ? [cur].concat(upcoming) : upcoming;
              var springTarget = null;
              if (policy.springMode === 'dive_pad' && runner.vy < 65) {
                for (var si = 0; si < candidates.length; si++) {
                  var sp = candidates[si];
                  if (
                    sp &&
                    sp.kind === 'spring' &&
                    sp.crumbleState !== 'broken' &&
                    sp.springRelX !== null &&
                    sp.springRelX !== undefined &&
                    Math.abs(sp.springRelX) <= 22 &&
                    runner.y > sp.y + 12 &&
                    runner.y < sp.y + 108
                  ) {
                    springTarget = sp;
                    break;
                  }
                }
              }

              if (springTarget) {
                pushDecision({
                  atSec: round3(curSurvived),
                  action: 'spring_dive',
                  spanIndex: springTarget.index,
                  spanKind: springTarget.kind,
                  runnerWorldX: runner.worldX || 0,
                  runnerY: runner.y || 0,
                  distToRightEdgePx: springTarget.distToRightEdgePx,
                  nextGapPx: next ? next.gapFromPrevPx : null,
                  nextDyPx: next ? next.dyFromPrevPx : null,
                  note:
                    'Dived onto Span ' +
                    springTarget.index +
                    ' spring pad (springRelX=' +
                    springTarget.springRelX +
                    'px)',
                });
                ctrl.dive();
              } else if (policy.overshootDiveMarginPx > 0 && cur && next) {
                var maxUnderX =
                  cur.kind === 'spring' && cur.springX !== null && cur.springX !== undefined
                    ? cur.springX + 10
                    : cur.rightEdgeX - 20;
                if (
                  cur.crumbleState !== 'broken' &&
                  runner.worldX >= cur.x + 10 &&
                  runner.worldX <= maxUnderX &&
                  runner.y > cur.y + 10
                ) {
                  var gDown = 2000;
                  var dh = Math.max(1, runner.y - cur.y);
                  var tLand =
                    (runner.vy + Math.sqrt(runner.vy * runner.vy + 2 * gDown * dh)) / gDown;
                  var predLandX = runner.worldX + (runner.vx || 0) * tLand;
                  var safeRightX =
                    cur.kind === 'spring' && cur.springX !== null && cur.springX !== undefined
                      ? cur.springX + 8
                      : cur.rightEdgeX - policy.overshootDiveMarginPx;
                  if (predLandX > safeRightX && predLandX < next.x + 16) {
                    pushDecision({
                      atSec: round3(curSurvived),
                      action: 'overshoot_dive',
                      spanIndex: cur.index,
                      spanKind: cur.kind,
                      runnerWorldX: runner.worldX || 0,
                      runnerY: runner.y || 0,
                      distToRightEdgePx: cur.distToRightEdgePx,
                      nextGapPx: next.gapFromPrevPx,
                      nextDyPx: next.dyFromPrevPx,
                      note:
                        'Dived to stick Span ' +
                        cur.index +
                        ' (predicted landX=' +
                        round2(predLandX) +
                        ' > safeRightX=' +
                        round2(safeRightX) +
                        ')',
                    });
                    ctrl.dive();
                  }
                }
              }
            }
          }

          rafId = rafRequest(stepFrame);
        }

        rafId = rafRequest(stepFrame);
      });
    }

    var studioPractice = {
      probes: drv.probes,
      controllers: drv.controllers,
      schemas: drv.schemas,
      sense: function (requestedProbe) {
        var name = resolveProbeName(requestedProbe);
        return drv.probes[name]();
      },
      runPolicy: function (req) {
        var opts = req && typeof req === 'object' ? req : {};
        return Promise.resolve().then(function () {
          if (activeAbortFn) {
            activeAbortFn();
            activeAbortFn = null;
          }
          var probeName = resolveProbeName(opts.probe);
          var ctrl = drv.controllers[probeName];
          if (!ctrl || typeof ctrl !== 'object') {
            throw makePracticeError(
              'NO_PRACTICE_CONTROLLER',
              'Practice controller "' + probeName + '" is not registered on window.__driver.controllers.'
            );
          }
          var schemaObj = drv.schemas[probeName] || null;
          var appliedPolicy = parseDeclarativePolicy(opts.policy, schemaObj);
          var episodeCount = Math.round(clampNum(typeof opts.episodes === 'number' ? opts.episodes : 1, 1, 5));
          var initialState = drv.probes[probeName]();
          var defaultSeed =
            initialState && typeof initialState.seed === 'number' && Number.isFinite(initialState.seed)
              ? Math.trunc(initialState.seed)
              : 0;
          var episodeSeed =
            typeof opts.seed === 'number' && Number.isFinite(opts.seed)
              ? Math.trunc(opts.seed)
              : defaultSeed;
          var untilRaw = opts.until && typeof opts.until === 'object' ? opts.until : {};
          var hasSpansTarget =
            typeof untilRaw.spansCleared === 'number' && Number.isFinite(untilRaw.spansCleared);
          var hasSurvivalTarget =
            typeof untilRaw.survivedSec === 'number' && Number.isFinite(untilRaw.survivedSec);
          var targetSurvivedSec = hasSurvivalTarget
            ? clampNum(untilRaw.survivedSec, 0.5, 600)
            : hasSpansTarget
              ? undefined
              : 30;
          var targetSpans = hasSpansTarget
            ? Math.max(1, Math.round(untilRaw.spansCleared))
            : undefined;
          var defaultMaxWall = Math.max(
            15000,
            Math.round(((targetSurvivedSec !== undefined ? targetSurvivedSec : 35) + 20) * 1000)
          );
          var maxWallMs = clampNum(
            typeof untilRaw.maxWallMs === 'number' && Number.isFinite(untilRaw.maxWallMs)
              ? untilRaw.maxWallMs
              : defaultMaxWall,
            1000,
            620000
          );
          var keepBestInitial = opts.keepBest !== false;
          var reports = [];

          function nextEp(idx) {
            if (idx >= episodeCount) {
              var bestSurvivedSec = 0;
              var bestSpansCleared = 0;
              var targetMet = false;
              for (var r = 0; r < reports.length; r++) {
                if (reports[r].survivedSec > bestSurvivedSec) bestSurvivedSec = reports[r].survivedSec;
                if (reports[r].spansCleared > bestSpansCleared) bestSpansCleared = reports[r].spansCleared;
                if (reports[r].outcome === 'target_reached') targetMet = true;
              }
              return {
                ok: true,
                probe: probeName,
                seed: episodeSeed,
                appliedPolicy: appliedPolicy,
                targetMet: targetMet,
                bestSurvivedSec: bestSurvivedSec,
                bestSpansCleared: bestSpansCleared,
                episodes: reports,
              };
            }
            return runSingleEpisode(
              drv.probes[probeName],
              ctrl,
              idx,
              episodeSeed,
              idx === 0 ? keepBestInitial : true,
              appliedPolicy,
              {
                survivedSec: targetSurvivedSec,
                spansCleared: targetSpans,
                maxWallMs: maxWallMs,
              }
            ).then(function (report) {
              reports.push(report);
              if (report.outcome === 'target_reached') {
                return nextEp(episodeCount);
              }
              return nextEp(idx + 1);
            });
          }

          return nextEp(0);
        });
      },
      abort: function () {
        if (activeAbortFn) {
          activeAbortFn();
          activeAbortFn = null;
        }
      },
    };

    window.__studioPractice = studioPractice;

    window.addEventListener('message', function (ev) {
      var data = ev && ev.data;
      if (!data || data.channel !== 'mdmedia.prototype-practice-rpc' || !data.requestId) return;
      var requestId = String(data.requestId);
      var method = String(data.method || '');
      var params = data.params && typeof data.params === 'object' ? data.params : {};
      var targetWin =
        ev && ev.source && typeof ev.source.postMessage === 'function'
          ? ev.source
          : window.parent && window.parent !== window
            ? window.parent
            : window;

      function replyOk(payload) {
        try {
          targetWin.postMessage(
            {
              channel: 'mdmedia.prototype-practice-rpc-result',
              requestId: requestId,
              ok: true,
              data: payload,
            },
            '*'
          );
        } catch (_) {}
      }

      function replyErr(err) {
        var code = err && typeof err.code === 'string' ? err.code : 'PRACTICE_RPC_ERROR';
        var message = err && err.message ? String(err.message) : String(err || 'Practice RPC failed');
        try {
          targetWin.postMessage(
            {
              channel: 'mdmedia.prototype-practice-rpc-result',
              requestId: requestId,
              ok: false,
              error: { code: code, message: message },
            },
            '*'
          );
        } catch (_) {}
      }

      if (method === 'sense') {
        try {
          var resolvedName = resolveProbeName(params.probe);
          var rawState = drv.probes[resolvedName]();
          var cleanState = rawState;
          if (rawState && typeof rawState === 'object' && 'lastDefeatState' in rawState) {
            cleanState = {};
            var skeys = Object.keys(rawState);
            for (var si = 0; si < skeys.length; si++) {
              if (skeys[si] !== 'lastDefeatState') cleanState[skeys[si]] = rawState[skeys[si]];
            }
          }
          replyOk({
            probe: resolvedName,
            availableProbes: listProbeNames(),
            state: cleanState,
            schema: drv.schemas[resolvedName] || null,
          });
        } catch (err) {
          replyErr(err);
        }
        return;
      }

      if (method === 'run_policy') {
        studioPractice.runPolicy(params).then(replyOk, replyErr);
        return;
      }

      if (method === 'abort') {
        try {
          studioPractice.abort();
          replyOk({ aborted: true });
        } catch (err) {
          replyErr(err);
        }
        return;
      }

      replyErr(makePracticeError('UNKNOWN_PRACTICE_METHOD', 'Unsupported practice RPC method: ' + method));
    });
  }
  if (!window.__mdmediaStudioAiBridgeInstalled) {
    window.__mdmediaStudioAiBridgeInstalled = true;
    var studioNs = window.studio && typeof window.studio === 'object' ? window.studio : {};
    var aiPending = new Map();
    var aiSeq = 0;
    var AI_REQUEST_CHANNEL = 'mdmedia.prototype-studio-ai-request';
    var AI_RESPONSE_CHANNEL = 'mdmedia.prototype-studio-ai-response';
    var AI_TIMEOUT_MS = 35000;

    function makeStudioAiError(code, message, status) {
      var err = new Error(message || 'Studio inference failed.');
      err.name = 'StudioInferenceError';
      err.code = code || 'inference_failed';
      if (typeof status === 'number') err.status = status;
      return err;
    }

    window.addEventListener('message', function (ev) {
      if (!window.parent || window.parent === window) return;
      if (!ev || ev.source !== window.parent) return;
      var data = ev.data;
      if (!data || typeof data !== 'object' || data.channel !== AI_RESPONSE_CHANNEL) return;
      var requestId = typeof data.requestId === 'string' ? data.requestId : '';
      if (!requestId) return;
      var entry = aiPending.get(requestId);
      if (!entry) return;
      aiPending.delete(requestId);
      clearTimeout(entry.timer);
      if (
        data.ok === true &&
        data.data &&
        typeof data.data.text === 'string' &&
        typeof data.data.model === 'string'
      ) {
        entry.resolve({ text: data.data.text, model: data.data.model });
        return;
      }
      var errObj = data.error && typeof data.error === 'object' ? data.error : null;
      entry.reject(
        makeStudioAiError(
          errObj && typeof errObj.code === 'string' ? errObj.code : 'inference_failed',
          errObj && typeof errObj.message === 'string' ? errObj.message : 'Studio inference failed.',
          errObj && typeof errObj.status === 'number' ? errObj.status : undefined
        )
      );
    });

    studioNs.ai = {
      generate: function (opts) {
        if (!window.parent || window.parent === window || typeof window.parent.postMessage !== 'function') {
          return Promise.reject(
            makeStudioAiError('preview_only', 'Inference works only in the Studio preview.')
          );
        }
        if (!opts || typeof opts !== 'object' || Array.isArray(opts)) {
          return Promise.reject(
            makeStudioAiError(
              'invalid_inference_request',
              'Pass an options object with a non-empty prompt string to window.studio.ai.generate().'
            )
          );
        }
        var payload = {};
        var keys = Object.keys(opts);
        for (var i = 0; i < keys.length; i++) {
          var key = keys[i];
          if (opts[key] !== undefined) {
            if (typeof opts[key] === 'function' || typeof opts[key] === 'symbol') {
              return Promise.reject(
                makeStudioAiError(
                  'invalid_inference_request',
                  'Unsupported non-serializable field "' + key + '" in inference request.'
                )
              );
            }
            payload[key] = opts[key];
          }
        }
        var requestId =
          'sai_' + Date.now() + '_' + (++aiSeq) + '_' + Math.random().toString(36).slice(2, 8);
        return new Promise(function (resolve, reject) {
          var timer = setTimeout(function () {
            if (!aiPending.has(requestId)) return;
            aiPending.delete(requestId);
            reject(
              makeStudioAiError(
                'inference_timeout',
                'Inference request timed out waiting for Studio preview.',
                504
              )
            );
          }, AI_TIMEOUT_MS);
          aiPending.set(requestId, { resolve: resolve, reject: reject, timer: timer });
          try {
            window.parent.postMessage(
              {
                channel: AI_REQUEST_CHANNEL,
                requestId: requestId,
                payload: payload,
              },
              '*'
            );
          } catch (postErr) {
            aiPending.delete(requestId);
            clearTimeout(timer);
            if (postErr && postErr.name === 'DataCloneError') {
              reject(
                makeStudioAiError(
                  'invalid_inference_request',
                  'Inference request options must be JSON-serializable.'
                )
              );
            } else {
              reject(
                makeStudioAiError('preview_only', 'Inference works only in the Studio preview.')
              );
            }
          }
        });
      },
    };
    window.studio = studioNs;
  }
  if (!window.__mdmediaStudioRpcBridgeInstalled) {
    window.__mdmediaStudioRpcBridgeInstalled = true;
    var rpcStudioNs = window.studio && typeof window.studio === 'object' ? window.studio : {};
    var RPC_REQUEST_CHANNEL = 'mdmedia.prototype-studio-rpc-request';
    var RPC_RESPONSE_CHANNEL = 'mdmedia.prototype-studio-rpc-response';
    var RPC_CHANGED_CHANNEL = 'mdmedia.prototype-studio-rpc-changed';
    var RPC_NAME_RE = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/;
    var RPC_MAX_METHODS = 64;
    var RPC_MAX_DESC_LEN = 500;
    var RPC_MAX_PARAMS_BYTES = 64 * 1024;
    var RPC_MAX_RESULT_BYTES = 256 * 1024;
    var RPC_MAX_PROPS = 32;
    function isForbiddenRpcKey(key) {
      return key === '__proto__' || key === 'constructor' || key === 'prototype';
    }
    var RPC_ALLOWED_TYPES = {
      string: true,
      number: true,
      integer: true,
      boolean: true,
      null: true,
      array: true,
      object: true,
    };
    var rpcRegistry = new Map();
    var rpcEncoder = typeof TextEncoder === 'function' ? new TextEncoder() : null;

    function rpcUtf8ByteLength(str) {
      if (rpcEncoder) return rpcEncoder.encode(str).byteLength;
      var bytes = 0;
      for (var i = 0; i < str.length; i++) {
        var code = str.charCodeAt(i);
        if (code <= 0x7f) bytes += 1;
        else if (code <= 0x7ff) bytes += 2;
        else if (code >= 0xd800 && code <= 0xdbff) { bytes += 4; i++; }
        else bytes += 3;
      }
      return bytes;
    }

    function rpcIsPlainObj(v) {
      if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
      var proto = Object.getPrototypeOf(v);
      return proto === Object.prototype || proto === null;
    }

    function makeRpcErr(code, message) {
      var err = new Error(message || 'RPC error');
      err.code = code;
      return err;
    }

    function rpcCloneJson(value, maxBytes, tooLargeCode, invalidCode, label) {
      var seen = [];
      function walk(node, depth) {
        if (depth > 32) {
          throw makeRpcErr(invalidCode, label + ' exceeds maximum nesting depth.');
        }
        if (node === null || typeof node === 'string' || typeof node === 'boolean') return node;
        if (typeof node === 'number') {
          if (!Number.isFinite(node)) {
            throw makeRpcErr(invalidCode, label + ' must not contain NaN or Infinity.');
          }
          return node;
        }
        if (typeof node === 'undefined') return null;
        if (typeof node === 'bigint' || typeof node === 'function' || typeof node === 'symbol') {
          throw makeRpcErr(invalidCode, label + ' must be JSON-serializable.');
        }
        if (typeof node === 'object') {
          if (seen.indexOf(node) >= 0) {
            throw makeRpcErr(invalidCode, label + ' contains a circular reference.');
          }
          seen.push(node);
          try {
            if (Array.isArray(node)) {
              var arr = [];
              for (var i = 0; i < node.length; i++) {
                arr.push(node[i] === undefined ? null : walk(node[i], depth + 1));
              }
              return arr;
            }
            var proto = Object.getPrototypeOf(node);
            if (proto !== Object.prototype && proto !== null) {
              throw makeRpcErr(invalidCode, label + ' must contain plain JSON objects only.');
            }
            var obj = {};
            var keys = Object.keys(node);
            for (var k = 0; k < keys.length; k++) {
              var key = keys[k];
              if (isForbiddenRpcKey(key)) {
                throw makeRpcErr(invalidCode, label + ' contains forbidden property name "' + key + '".');
              }
              var child = node[key];
              if (child === undefined) continue;
              obj[key] = walk(child, depth + 1);
            }
            return obj;
          } finally {
            seen.pop();
          }
        }
        throw makeRpcErr(invalidCode, label + ' must be JSON-serializable.');
      }
      var clean = walk(value, 0);
      var serialized = JSON.stringify(clean);
      var byteLen = rpcUtf8ByteLength(serialized || 'null');
      if (byteLen > maxBytes) {
        throw makeRpcErr(
          tooLargeCode,
          label + ' exceeds the ' + Math.round(maxBytes / 1024) + ' KB limit (' + byteLen + ' bytes).'
        );
      }
      return clean;
    }

    function normalizeParamsSchema(raw) {
      if (raw === undefined || raw === null) {
        return { type: 'object', properties: {}, required: [] };
      }
      if (!rpcIsPlainObj(raw)) {
        throw makeRpcErr('invalid_rpc_schema', 'Method params schema must be an object.');
      }
      if (raw.type !== undefined && raw.type !== 'object') {
        throw makeRpcErr('invalid_rpc_schema', 'Method params schema must have type "object".');
      }
      var props = {};
      if (raw.properties !== undefined) {
        if (!rpcIsPlainObj(raw.properties)) {
          throw makeRpcErr('invalid_rpc_schema', 'Method params.properties must be an object.');
        }
        var pKeys = Object.keys(raw.properties);
        if (pKeys.length > RPC_MAX_PROPS) {
          throw makeRpcErr('invalid_rpc_schema', 'Method params schema allows at most ' + RPC_MAX_PROPS + ' properties.');
        }
        for (var i = 0; i < pKeys.length; i++) {
          var pn = pKeys[i];
          if (!pn || pn.length > 64 || isForbiddenRpcKey(pn)) {
            throw makeRpcErr('invalid_rpc_schema', 'Invalid parameter property name "' + pn + '".');
          }
          var spec = raw.properties[pn];
          if (!rpcIsPlainObj(spec)) {
            throw makeRpcErr('invalid_rpc_schema', 'Property "' + pn + '" schema must be an object.');
          }
          var outSpec = {};
          if (spec.type !== undefined) {
            if (typeof spec.type !== 'string' || !__hasOwnProp.call(RPC_ALLOWED_TYPES, spec.type)) {
              throw makeRpcErr('invalid_rpc_schema', 'Unsupported schema type "' + String(spec.type) + '" for "' + pn + '".');
            }
            outSpec.type = spec.type;
          }
          if (typeof spec.description === 'string' && spec.description.trim()) {
            outSpec.description = spec.description.trim().slice(0, 200);
          }
          if (spec.enum !== undefined) {
            if (!Array.isArray(spec.enum) || spec.enum.length === 0 || spec.enum.length > 32) {
              throw makeRpcErr('invalid_rpc_schema', 'Property "' + pn + '".enum must be a non-empty array of up to 32 primitives.');
            }
            var copiedEnum = [];
            for (var ei = 0; ei < spec.enum.length; ei++) {
              var ev = spec.enum[ei];
              if (
                ev !== null &&
                typeof ev !== 'string' &&
                typeof ev !== 'boolean' &&
                !(typeof ev === 'number' && Number.isFinite(ev))
              ) {
                throw makeRpcErr('invalid_rpc_schema', 'Property "' + pn + '".enum entries must be JSON primitives.');
              }
              copiedEnum.push(ev);
            }
            outSpec.enum = copiedEnum;
          }
          props[pn] = outSpec;
        }
      }
      var req = [];
      if (raw.required !== undefined) {
        if (!Array.isArray(raw.required)) {
          throw makeRpcErr('invalid_rpc_schema', 'Method params.required must be an array of strings.');
        }
        for (var r = 0; r < raw.required.length; r++) {
          var rk = raw.required[r];
          if (typeof rk !== 'string' || !rk || rk.length > 64 || isForbiddenRpcKey(rk)) {
            throw makeRpcErr('invalid_rpc_schema', 'Method params.required entries must be valid property names.');
          }
          if (req.indexOf(rk) < 0) req.push(rk);
        }
      }
      var result = { type: 'object', properties: props, required: req };
      if (typeof raw.additionalProperties === 'boolean') {
        result.additionalProperties = raw.additionalProperties;
      }
      return result;
    }

    function matchesType(val, type) {
      if (type === 'string') return typeof val === 'string';
      if (type === 'number') return typeof val === 'number' && Number.isFinite(val);
      if (type === 'integer') return typeof val === 'number' && Number.isInteger(val);
      if (type === 'boolean') return typeof val === 'boolean';
      if (type === 'null') return val === null;
      if (type === 'array') return Array.isArray(val);
      if (type === 'object') return rpcIsPlainObj(val);
      return false;
    }

    function validateGuestParams(schema, rawParams) {
      var input = rawParams === undefined || rawParams === null ? {} : rawParams;
      if (!rpcIsPlainObj(input)) {
        throw makeRpcErr('invalid_rpc_params', 'RPC params must be a JSON object.');
      }
      var clean = rpcCloneJson(
        input,
        RPC_MAX_PARAMS_BYTES,
        'rpc_params_too_large',
        'invalid_rpc_params',
        'RPC params'
      );
      if (!schema) return clean;
      var required = Array.isArray(schema.required) ? schema.required : [];
      for (var i = 0; i < required.length; i++) {
        var reqKey = required[i];
        if (!__hasOwnProp.call(clean, reqKey) || clean[reqKey] === undefined) {
          throw makeRpcErr('invalid_rpc_params', 'Missing required parameter "' + reqKey + '".');
        }
      }
      var props = schema.properties || {};
      var keys = Object.keys(clean);
      for (var j = 0; j < keys.length; j++) {
        var key = keys[j];
        if (!__hasOwnProp.call(props, key)) {
          if (schema.additionalProperties === false) {
            throw makeRpcErr('invalid_rpc_params', 'Unexpected parameter "' + key + '".');
          }
          continue;
        }
        var spec = props[key];
        var val = clean[key];
        if (spec.type && !matchesType(val, spec.type)) {
          throw makeRpcErr('invalid_rpc_params', 'Parameter "' + key + '" must be of type ' + spec.type + '.');
        }
        if (spec.enum) {
          var enumMatch = false;
          for (var ei = 0; ei < spec.enum.length; ei++) {
            if (Object.is(spec.enum[ei], val)) {
              enumMatch = true;
              break;
            }
          }
          if (!enumMatch) {
            throw makeRpcErr('invalid_rpc_params', 'Parameter "' + key + '" has an unsupported enum value.');
          }
        }
      }
      return clean;
    }

    function listRpcDescriptors() {
      var list = [];
      rpcRegistry.forEach(function (entry) {
        list.push({
          name: entry.name,
          description: entry.description,
          params: JSON.parse(JSON.stringify(entry.params)),
        });
      });
      return list;
    }

    function notifyRpcChanged() {
      try {
        if (window.parent && window.parent !== window && typeof window.parent.postMessage === 'function') {
          window.parent.postMessage(
            {
              channel: RPC_CHANGED_CHANNEL,
              methods: listRpcDescriptors(),
            },
            '*'
          );
        }
      } catch (_) {}
    }

    window.addEventListener('message', function (ev) {
      if (!window.parent || window.parent === window) return;
      if (!ev || ev.source !== window.parent) return;
      var data = ev.data;
      if (!data || typeof data !== 'object' || data.channel !== RPC_REQUEST_CHANNEL) return;
      var requestId = typeof data.requestId === 'string' ? data.requestId : '';
      if (!requestId || requestId.length > 128) return;
      var method = typeof data.method === 'string' ? data.method.trim() : '';

      function replyOk(result) {
        try {
          window.parent.postMessage(
            {
              channel: RPC_RESPONSE_CHANNEL,
              requestId: requestId,
              ok: true,
              result: result,
            },
            '*'
          );
        } catch (_) {}
      }

      function replyErr(code, message) {
        try {
          window.parent.postMessage(
            {
              channel: RPC_RESPONSE_CHANNEL,
              requestId: requestId,
              ok: false,
              error: {
                code: String(code || 'rpc_handler_error').slice(0, 64),
                message: String(message || 'RPC call failed.').slice(0, 1000),
              },
            },
            '*'
          );
        } catch (_) {}
      }

      if (method === 'rpc.list') {
        replyOk({ methods: listRpcDescriptors() });
        return;
      }

      var entry = rpcRegistry.get(method);
      if (!entry) {
        replyErr('rpc_method_not_found', 'Unknown RPC method "' + method + '".');
        return;
      }

      var validatedParams;
      try {
        validatedParams = validateGuestParams(entry.params, data.params);
      } catch (validationErr) {
        replyErr(
          (validationErr && validationErr.code) || 'invalid_rpc_params',
          validationErr && validationErr.message ? validationErr.message : 'Invalid RPC params.'
        );
        return;
      }

      Promise.resolve()
        .then(function () {
          return entry.handler(validatedParams);
        })
        .then(
          function (rawResult) {
            try {
              var safeResult = rpcCloneJson(
                rawResult === undefined ? null : rawResult,
                RPC_MAX_RESULT_BYTES,
                'rpc_result_too_large',
                'rpc_invalid_result',
                'RPC result'
              );
              replyOk(safeResult);
            } catch (resErr) {
              replyErr(
                (resErr && resErr.code) || 'rpc_invalid_result',
                resErr && resErr.message ? resErr.message : 'RPC handler returned an invalid JSON result.'
              );
            }
          },
          function (handlerErr) {
            var msg =
              handlerErr && typeof handlerErr === 'object' && typeof handlerErr.message === 'string' && handlerErr.message
                ? handlerErr.message
                : String(handlerErr || 'RPC handler threw an error.');
            replyErr('rpc_handler_error', msg);
          }
        );
    });

    rpcStudioNs.rpc = {
      register: function (name, meta, handler) {
        var cleanName = typeof name === 'string' ? name.trim() : '';
        if (!cleanName || !RPC_NAME_RE.test(cleanName)) {
          throw makeRpcErr(
            'invalid_rpc_method',
            'RPC method name must start with a letter and use at most 64 alphanumeric, ".", "_", or "-" characters.'
          );
        }
        if (cleanName === 'rpc.list' || cleanName.indexOf('rpc.') === 0) {
          throw makeRpcErr(
            'invalid_rpc_method',
            'RPC method name "' + cleanName + '" uses the reserved "rpc." prefix.'
          );
        }
        if (typeof handler !== 'function') {
          throw makeRpcErr(
            'invalid_rpc_method',
            'RPC method "' + cleanName + '" requires a handler function.'
          );
        }
        var desc =
          meta && typeof meta === 'object' && typeof meta.description === 'string'
            ? meta.description.trim()
            : '';
        if (!desc || desc.length > RPC_MAX_DESC_LEN) {
          throw makeRpcErr(
            'invalid_rpc_method',
            'RPC method "' + cleanName + '" requires a description (1-' + RPC_MAX_DESC_LEN + ' chars).'
          );
        }
        if (!rpcRegistry.has(cleanName) && rpcRegistry.size >= RPC_MAX_METHODS) {
          throw makeRpcErr(
            'too_many_rpc_methods',
            'At most ' + RPC_MAX_METHODS + ' RPC methods may be registered per prototype.'
          );
        }
        var schema = normalizeParamsSchema(meta ? meta.params : undefined);
        var record = { name: cleanName, description: desc, params: schema, handler: handler };
        rpcRegistry.set(cleanName, record);
        notifyRpcChanged();
        return function () {
          if (rpcRegistry.get(cleanName) === record) {
            rpcRegistry.delete(cleanName);
            notifyRpcChanged();
          }
        };
      },
      unregister: function (name) {
        var cleanName = typeof name === 'string' ? name.trim() : '';
        if (!cleanName || cleanName === 'rpc.list') return false;
        var deleted = rpcRegistry.delete(cleanName);
        if (deleted) notifyRpcChanged();
        return deleted;
      },
    };
    window.studio = rpcStudioNs;
  }

  if (!window.__mdmediaStudioStateBridgeInstalled) {
    window.__mdmediaStudioStateBridgeInstalled = true;
    var stateStudioNs = window.studio && typeof window.studio === 'object' ? window.studio : {};
    var STATE_REQUEST_CHANNEL = 'mdmedia.prototype-studio-state-request';
    var STATE_RESPONSE_CHANNEL = 'mdmedia.prototype-studio-state-response';
    var STATE_SYNC_CHANNEL = 'mdmedia.prototype-studio-state-sync';
    var STATE_KEY_RE = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/;
    var STATE_MAX_VALUE_BYTES = 64 * 1024;
    var STATE_TIMEOUT_MS = 18000;
    var STATE_PREVIEW_ONLY_MSG = 'State works only in the Studio preview.';

    var stateEncoder = typeof TextEncoder === 'function' ? new TextEncoder() : null;
    var statePending = new Map();
    var stateConfirmed = new Map();
    var stateSubscribers = new Map();
    var stateOptimisticToken = new Map();
    var stateLastDispatchedSig = new Map();
    var stateReqSeq = 0;
    var stateWriteSeq = 0;

    function isForbiddenStateKey(key) {
      return key === '__proto__' || key === 'constructor' || key === 'prototype';
    }

    function makeStateErr(code, message, status, currentVersion) {
      var err = new Error(message || 'Studio state operation failed.');
      err.name = 'StudioStateError';
      err.code = code || 'state_failed';
      if (typeof status === 'number') err.status = status;
      if (typeof currentVersion === 'number') err.currentVersion = currentVersion;
      return err;
    }

    function stateUtf8Length(str) {
      if (stateEncoder) return stateEncoder.encode(str).byteLength;
      return unescape(encodeURIComponent(str)).length;
    }

    function assertValidGuestStateKey(key) {
      if (typeof key !== 'string' || !STATE_KEY_RE.test(key) || isForbiddenStateKey(key)) {
        throw makeStateErr(
          'invalid_state_key',
          'State key must start with a letter and contain 1-64 letters, digits, ".", "_", or "-".',
          400
        );
      }
      return key;
    }

    function cloneStateJsonValue(value) {
      if (value === undefined) {
        throw makeStateErr('invalid_state_value', 'State value must not be undefined.', 400);
      }
      var seen = new Set();
      function walk(node, depth) {
        if (depth > 32) {
          throw makeStateErr('invalid_state_value', 'State value exceeds maximum nesting depth.', 400);
        }
        if (node === null || typeof node === 'string' || typeof node === 'boolean') return node;
        if (typeof node === 'number') {
          if (!Number.isFinite(node)) {
            throw makeStateErr('invalid_state_value', 'State value must not contain NaN or Infinity.', 400);
          }
          return node;
        }
        if (typeof node === 'bigint' || typeof node === 'function' || typeof node === 'symbol') {
          throw makeStateErr('invalid_state_value', 'State value must be JSON-serializable.', 400);
        }
        if (typeof node === 'object') {
          if (seen.has(node)) {
            throw makeStateErr('invalid_state_value', 'State value contains a circular reference.', 400);
          }
          seen.add(node);
          try {
            if (Array.isArray(node)) {
              return node.map(function (item) {
                return item === undefined ? null : walk(item, depth + 1);
              });
            }
            var proto = Object.getPrototypeOf(node);
            if (proto !== Object.prototype && proto !== null) {
              throw makeStateErr('invalid_state_value', 'State value must contain plain JSON objects only.', 400);
            }
            var out = {};
            var keys = Object.keys(node);
            for (var i = 0; i < keys.length; i++) {
              var k = keys[i];
              if (isForbiddenStateKey(k)) {
                throw makeStateErr('invalid_state_value', 'State value contains forbidden property name "' + k + '".', 400);
              }
              if (node[k] === undefined) continue;
              out[k] = walk(node[k], depth + 1);
            }
            return out;
          } finally {
            seen.delete(node);
          }
        }
        throw makeStateErr('invalid_state_value', 'State value must be JSON-serializable.', 400);
      }
      var cloned = walk(value, 0);
      var serialized = JSON.stringify(cloned);
      var bytes = stateUtf8Length(serialized || 'null');
      if (bytes > STATE_MAX_VALUE_BYTES) {
        throw makeStateErr(
          'state_value_too_large',
          'State value exceeds the 64 KB limit (' + bytes + ' bytes).',
          413
        );
      }
      return { value: cloned, json: serialized };
    }

    function notifyStateSubscribers(key, value, meta, sig) {
      if (sig !== undefined) {
        if (stateLastDispatchedSig.get(key) === sig) return;
        stateLastDispatchedSig.set(key, sig);
      }
      var set = stateSubscribers.get(key);
      if (!set || set.size === 0) return;
      var listeners = Array.from(set);
      for (var i = 0; i < listeners.length; i++) {
        try {
          listeners[i](value, meta);
        } catch {
          // Isolate subscriber errors so other listeners keep receiving updates.
        }
      }
    }

    function requireParentFrame() {
      return Boolean(window.parent && window.parent !== window && typeof window.parent.postMessage === 'function');
    }

    function cloneForRead(v) {
      if (v === undefined) return undefined;
      try {
        return JSON.parse(JSON.stringify(v));
      } catch {
        return v;
      }
    }

    function sendStateRequest(payload) {
      if (!requireParentFrame()) {
        return Promise.reject(makeStateErr('preview_only', STATE_PREVIEW_ONLY_MSG));
      }
      return new Promise(function (resolve, reject) {
        var requestId = 'state_' + Date.now().toString(36) + '_' + ++stateReqSeq;
        var timer = setTimeout(function () {
          statePending.delete(requestId);
          reject(makeStateErr('state_timeout', 'Timed out waiting for Studio state bridge.', 504));
        }, STATE_TIMEOUT_MS);
        statePending.set(requestId, { resolve: resolve, reject: reject, timer: timer });
        try {
          window.parent.postMessage(
            Object.assign({ channel: STATE_REQUEST_CHANNEL, requestId: requestId }, payload),
            '*'
          );
        } catch (postErr) {
          clearTimeout(timer);
          statePending.delete(requestId);
          reject(
            makeStateErr(
              'state_failed',
              postErr && postErr.message ? postErr.message : 'Failed to post state request.'
            )
          );
        }
      });
    }

    function applyConfirmedEntry(entry, notify) {
      if (!entry || typeof entry.key !== 'string') return;
      var valJson = JSON.stringify(entry.value);
      var record = {
        key: entry.key,
        value: entry.value,
        valueJson: valJson,
        version: typeof entry.version === 'number' ? entry.version : 1,
        updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : 0,
        updatedBy: entry.updatedBy === 'prototype' ? 'prototype' : 'api',
      };
      var prev = stateConfirmed.get(entry.key);
      if (prev && prev.version > record.version) return;
      stateConfirmed.set(entry.key, record);
      if (!notify) return;
      if (stateOptimisticToken.has(entry.key) && record.updatedBy === 'prototype') {
        return;
      }
      var sig = 'v:' + record.version + ':' + record.updatedBy + ':' + valJson;
      if (stateLastDispatchedSig.get(entry.key) === 'opt:' + valJson && record.updatedBy === 'prototype') {
        stateLastDispatchedSig.set(entry.key, sig);
        return;
      }
      notifyStateSubscribers(
        entry.key,
        cloneForRead(record.value),
        { version: record.version, updatedAt: record.updatedAt, updatedBy: record.updatedBy },
        sig
      );
    }

    window.addEventListener('message', function (ev) {
      if (!window.parent || window.parent === window) return;
      if (!ev || ev.source !== window.parent) return;
      var data = ev.data;
      if (!data || typeof data !== 'object') return;

      if (data.channel === STATE_RESPONSE_CHANNEL) {
        var requestId = typeof data.requestId === 'string' ? data.requestId : '';
        if (!requestId) return;
        var pending = statePending.get(requestId);
        if (!pending) return;
        statePending.delete(requestId);
        clearTimeout(pending.timer);
        if (data.ok === true) {
          pending.resolve(data.data);
          return;
        }
        var errObj = data.error && typeof data.error === 'object' ? data.error : null;
        pending.reject(
          makeStateErr(
            errObj && typeof errObj.code === 'string' ? errObj.code : 'state_failed',
            errObj && typeof errObj.message === 'string' ? errObj.message : 'Studio state operation failed.',
            errObj && typeof errObj.status === 'number' ? errObj.status : undefined,
            errObj && typeof errObj.currentVersion === 'number' ? errObj.currentVersion : undefined
          )
        );
        return;
      }

      if (data.channel === STATE_SYNC_CHANNEL) {
        if (data.kind === 'snapshot' && Array.isArray(data.entries)) {
          var seenKeys = new Set();
          for (var i = 0; i < data.entries.length; i++) {
            var item = data.entries[i];
            if (!item || typeof item.key !== 'string') continue;
            seenKeys.add(item.key);
            applyConfirmedEntry(item, true);
          }
          stateConfirmed.forEach(function (_, oldKey) {
            if (!seenKeys.has(oldKey)) {
              stateConfirmed.delete(oldKey);
              if (!stateOptimisticToken.has(oldKey)) {
                notifyStateSubscribers(
                  oldKey,
                  undefined,
                  { version: 0, updatedBy: 'api', deleted: true },
                  'deleted'
                );
              }
            }
          });
        } else if (data.kind === 'upsert' && data.entry && typeof data.entry === 'object') {
          applyConfirmedEntry(data.entry, true);
        } else if (data.kind === 'delete' && typeof data.key === 'string') {
          var hadKey = stateConfirmed.delete(data.key);
          if (hadKey || stateLastDispatchedSig.get(data.key) !== 'deleted') {
            if (!stateOptimisticToken.has(data.key)) {
              notifyStateSubscribers(
                data.key,
                undefined,
                { version: 0, updatedBy: 'api', deleted: true },
                'deleted'
              );
            }
          }
        }
      }
    });

    stateStudioNs.state = {
      get: function (key) {
        if (!requireParentFrame()) {
          return Promise.reject(makeStateErr('preview_only', STATE_PREVIEW_ONLY_MSG));
        }
        var cleanKey;
        try {
          cleanKey = assertValidGuestStateKey(key);
        } catch (err) {
          return Promise.reject(err);
        }
        return sendStateRequest({ op: 'get', key: cleanKey }).then(function (data) {
          if (data && data.exists === true && data.entry) {
            applyConfirmedEntry(data.entry, false);
            return cloneForRead(data.entry.value);
          }
          stateConfirmed.delete(cleanKey);
          return undefined;
        });
      },
      set: function (key, value, options) {
        if (!requireParentFrame()) {
          return Promise.reject(makeStateErr('preview_only', STATE_PREVIEW_ONLY_MSG));
        }
        var cleanKey;
        var cloned;
        try {
          cleanKey = assertValidGuestStateKey(key);
          cloned = cloneStateJsonValue(value);
        } catch (err) {
          return Promise.reject(err);
        }
        var ifVersion =
          options && typeof options === 'object' && options.ifVersion !== undefined
            ? options.ifVersion
            : undefined;
        if (ifVersion !== undefined && (typeof ifVersion !== 'number' || !Number.isInteger(ifVersion) || ifVersion < 0)) {
          return Promise.reject(
            makeStateErr('invalid_state_request', 'ifVersion must be a non-negative integer.', 400)
          );
        }

        var prevConfirmed = stateConfirmed.get(cleanKey);
        var optimisticVer = prevConfirmed ? prevConfirmed.version + 1 : 1;
        var token = ++stateWriteSeq;
        stateOptimisticToken.set(cleanKey, token);
        notifyStateSubscribers(
          cleanKey,
          cloneForRead(cloned.value),
          { version: optimisticVer, updatedAt: Date.now(), updatedBy: 'prototype' },
          'opt:' + cloned.json
        );

        var payload = { op: 'set', key: cleanKey, value: cloned.value };
        if (ifVersion !== undefined) payload.ifVersion = ifVersion;

        return sendStateRequest(payload).then(
          function (data) {
            var entry = data && data.entry ? data.entry : null;
            if (stateOptimisticToken.get(cleanKey) === token) {
              stateOptimisticToken.delete(cleanKey);
            }
            if (entry) {
              var prevJson = JSON.stringify(entry.value);
              var existingConfirmed = stateConfirmed.get(cleanKey);
              if (!existingConfirmed || entry.version >= existingConfirmed.version) {
                stateConfirmed.set(cleanKey, {
                  key: cleanKey,
                  value: entry.value,
                  valueJson: prevJson,
                  version: entry.version,
                  updatedAt: entry.updatedAt,
                  updatedBy: entry.updatedBy === 'prototype' ? 'prototype' : 'api',
                });
                stateLastDispatchedSig.set(
                  cleanKey,
                  'v:' + entry.version + ':' + (entry.updatedBy === 'prototype' ? 'prototype' : 'api') + ':' + prevJson
                );
              }
              return {
                version: entry.version,
                updatedAt: entry.updatedAt,
                updatedBy: entry.updatedBy === 'prototype' ? 'prototype' : 'api',
              };
            }
            return { version: optimisticVer, updatedAt: Date.now(), updatedBy: 'prototype' };
          },
          function (err) {
            if (stateOptimisticToken.get(cleanKey) === token) {
              stateOptimisticToken.delete(cleanKey);
              var rollback = stateConfirmed.get(cleanKey);
              if (rollback) {
                var rSig = 'rb:' + rollback.version + ':' + rollback.updatedBy + ':' + rollback.valueJson;
                notifyStateSubscribers(
                  cleanKey,
                  cloneForRead(rollback.value),
                  {
                    version: rollback.version,
                    updatedAt: rollback.updatedAt,
                    updatedBy: rollback.updatedBy,
                  },
                  rSig
                );
              } else {
                notifyStateSubscribers(
                  cleanKey,
                  undefined,
                  { version: 0, updatedBy: 'api', deleted: true },
                  'rb:deleted'
                );
              }
            }
            throw err;
          }
        );
      },
      delete: function (key) {
        if (!requireParentFrame()) {
          return Promise.reject(makeStateErr('preview_only', STATE_PREVIEW_ONLY_MSG));
        }
        var cleanKey;
        try {
          cleanKey = assertValidGuestStateKey(key);
        } catch (err) {
          return Promise.reject(err);
        }
        var token = ++stateWriteSeq;
        stateOptimisticToken.set(cleanKey, token);
        notifyStateSubscribers(
          cleanKey,
          undefined,
          { version: 0, updatedBy: 'prototype', deleted: true },
          'opt:deleted'
        );
        return sendStateRequest({ op: 'delete', key: cleanKey }).then(
          function () {
            if (stateOptimisticToken.get(cleanKey) === token) {
              stateOptimisticToken.delete(cleanKey);
            }
            stateConfirmed.delete(cleanKey);
            stateLastDispatchedSig.set(cleanKey, 'deleted');
          },
          function (err) {
            if (stateOptimisticToken.get(cleanKey) === token) {
              stateOptimisticToken.delete(cleanKey);
              var rollback = stateConfirmed.get(cleanKey);
              if (rollback) {
                var rSig = 'rb:' + rollback.version + ':' + rollback.updatedBy + ':' + rollback.valueJson;
                notifyStateSubscribers(
                  cleanKey,
                  cloneForRead(rollback.value),
                  {
                    version: rollback.version,
                    updatedAt: rollback.updatedAt,
                    updatedBy: rollback.updatedBy,
                  },
                  rSig
                );
              }
            }
            throw err;
          }
        );
      },
      subscribe: function (key, callback) {
        var cleanKey = assertValidGuestStateKey(key);
        if (typeof callback !== 'function') {
          throw makeStateErr('invalid_state_request', 'subscribe requires a callback function.', 400);
        }
        var set = stateSubscribers.get(cleanKey);
        if (!set) {
          set = new Set();
          stateSubscribers.set(cleanKey, set);
        }
        set.add(callback);
        return function () {
          var bucket = stateSubscribers.get(cleanKey);
          if (!bucket) return;
          bucket.delete(callback);
          if (bucket.size === 0) stateSubscribers.delete(cleanKey);
        };
      },
    };
    window.studio = stateStudioNs;

    // Ask the Studio host tab for the latest cached snapshot (covers iframe reloads).
    if (requireParentFrame()) {
      try {
        window.parent.postMessage({ channel: STATE_REQUEST_CHANNEL, op: 'ready' }, '*');
      } catch {
        // Ignore if parent frame is unreachable during unload.
      }
    }
  }
})();`;

export function buildStudioPreviewClientScript(): string {
  return buildContainerPreviewClientScript(STUDIO_PREVIEW_EXTRA_CLIENT_SCRIPT);
}
