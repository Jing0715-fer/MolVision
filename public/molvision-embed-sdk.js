/*!
 * MolVision Host Embed & Bridge SDK (v7.0-B, zero external dependencies)
 * Drop-in script for Target-Eval-Web, VS-Platform, SMART-L4, LIMS portals, or standalone HTML reports.
 * Exposes global `window.MolVisionSDK` in browsers and `module.exports` in CommonJS environments.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory()
  } else {
    root.MolVisionSDK = factory()
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict'

  var BRIDGE_PROTOCOL = 'molvision-bridge/v1'

  function escapeAttr(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
  }

  function encodeBase64Utf8(str) {
    if (typeof Buffer !== 'undefined') {
      return Buffer.from(str, 'utf8').toString('base64')
    }
    return btoa(unescape(encodeURIComponent(str)))
  }

  /** Build minimalist ?embed=card URL for single-structure or dual-revision swipe 3D cards */
  function buildEmbedCardUrl(baseUrl, opts) {
    opts = opts || {}
    var params = new URLSearchParams()
    params.set('embed', 'card')
    if (opts.pdb) params.set('pdb', opts.pdb)
    if (opts.head) params.set('head', opts.head)
    if (opts.swipe) params.set('swipe', '1')
    if (opts.spin) params.set('spin', '1')
    if (opts.caption) params.set('caption', opts.caption)
    if (opts.bg) params.set('bg', opts.bg)
    if (opts.hideHud) params.set('hidehud', '1')
    if (opts.autoqc) params.set('autoqc', opts.autoqc)
    if (typeof opts.res === 'number' && isFinite(opts.res) && opts.res > 0) params.set('res', String(opts.res))
    if (opts.regime) params.set('regime', opts.regime)
    var sep = baseUrl.indexOf('?') !== -1 ? '&' : '?'
    return baseUrl + sep + params.toString()
  }

  function sanitizeEmbedUrl(raw) {
    var s = String(raw || '').trim()
    if (/^https?:\/\//i.test(s) || /^\/(?!\/)/.test(s)) return s
    throw new Error('Unsafe embed URL scheme: only http(s) or relative / paths are allowed')
  }

  /** Build ready-to-paste <iframe> HTML snippet */
  function buildEmbedIframeSnippet(url, opts) {
    opts = opts || {}
    var safeUrl = sanitizeEmbedUrl(url)
    var title = escapeAttr(opts.title || 'MolVision 3D Card')
    var width = escapeAttr(opts.width || '100%')
    var rawH = typeof opts.height === 'number' && isFinite(opts.height) ? opts.height : 420
    var height = Math.max(180, Math.round(rawH))
    return (
      '<iframe src="' +
      escapeAttr(safeUrl) +
      '" title="' +
      title +
      '" width="' +
      width +
      '" height="' +
      height +
      '" style="border:1px solid rgba(148,163,184,0.28);border-radius:12px;overflow:hidden;" loading="lazy" allowfullscreen></iframe>'
    )
  }

  /** Build ?bundle64=... launch URL for MolVisionBundleV1 payloads */
  function buildBridgeLaunchUrl(baseUrl, bundle) {
    var json = JSON.stringify(bundle || {})
    var b64 = encodeBase64Utf8(json)
    var sep = baseUrl.indexOf('?') !== -1 ? '&' : '?'
    var ro = bundle && bundle.readOnly ? '&mode=review&readonly=1' : ''
    return baseUrl + sep + 'bundle64=' + encodeURIComponent(b64) + ro
  }

  /** Mount an interactive MolVision 3D card iframe directly into a host DOM element */
  function mountEmbedCard(container, baseUrl, opts) {
    if (!container || typeof document === 'undefined') {
      throw new Error('mountEmbedCard requires a valid DOM container in a browser environment')
    }
    opts = opts || {}
    var url = sanitizeEmbedUrl(buildEmbedCardUrl(baseUrl, opts))
    var iframe = document.createElement('iframe')
    iframe.src = url
    iframe.title = opts.title || opts.caption || 'MolVision 3D Card'
    iframe.style.width = opts.width || '100%'
    var rawH = typeof opts.height === 'number' && isFinite(opts.height) ? opts.height : 420
    iframe.style.height = String(Math.max(180, Math.round(rawH))) + 'px'
    iframe.style.border = '1px solid rgba(148,163,184,0.28)'
    iframe.style.borderRadius = '12px'
    iframe.style.overflow = 'hidden'
    iframe.loading = 'lazy'
    iframe.allowFullscreen = true
    container.innerHTML = ''
    container.appendChild(iframe)
    return {
      iframe: iframe,
      url: url,
      destroy: function () {
        if (iframe.parentNode) iframe.parentNode.removeChild(iframe)
      },
    }
  }

  /** Create bidirectional MolVision Bridge v1 host client */
  function createMolVisionBridge(targetWindow, opts) {
    opts = opts || {}
    var targetOrigin = opts.targetOrigin || '*'
    var hostWin = opts.hostWindow || (typeof window !== 'undefined' ? window : null)
    var listeners = []
    var readyListeners = []
    var ready = false
    var capabilities = []
    var readyResolvers = []

    function send(msg) {
      targetWindow.postMessage(msg, targetOrigin)
    }

    function handleMessage(ev) {
      if (targetOrigin !== '*' && ev.origin !== targetOrigin) return
      var data = ev.data
      if (!data || typeof data !== 'object' || data.protocol !== BRIDGE_PROTOCOL) return
      if (data.type === 'READY') {
        ready = true
        capabilities = Array.isArray(data.capabilities) ? data.capabilities.slice() : []
        while (readyResolvers.length > 0) {
          var fn = readyResolvers.shift()
          if (fn) fn(capabilities)
        }
        for (var j = 0; j < readyListeners.length; j++) {
          try {
            readyListeners[j](capabilities)
          } catch (_e) {
            // isolate host listener errors
          }
        }
      }
      for (var i = 0; i < listeners.length; i++) {
        try {
          listeners[i](data)
        } catch (_e) {
          // isolate host listener errors
        }
      }
    }

    if (hostWin && typeof hostWin.addEventListener === 'function') {
      hostWin.addEventListener('message', handleMessage)
    }

    return {
      waitForReady: function (timeoutMs) {
        if (ready) return Promise.resolve(capabilities)
        var ms = timeoutMs != null ? timeoutMs : 12000
        return new Promise(function (resolve, reject) {
          var timer = setTimeout(function () {
            reject(new Error('MolVision Bridge READY handshake timed out'))
          }, ms)
          readyResolvers.push(function (caps) {
            clearTimeout(timer)
            resolve(caps)
          })
        })
      },
      getCapabilities: function () {
        return capabilities.slice()
      },
      onReady: function (handler) {
        if (ready) {
          try { handler(capabilities.slice()) } catch (_e) {}
        }
        readyListeners.push(handler)
        return function () {
          var idx = readyListeners.indexOf(handler)
          if (idx !== -1) readyListeners.splice(idx, 1)
        }
      },
      loadBundle: function (bundle) {
        send({ protocol: BRIDGE_PROTOCOL, type: 'LOAD_BUNDLE', bundle: bundle })
      },
      runAutoQc: function (profile, qcOpts) {
        var msg = { protocol: BRIDGE_PROTOCOL, type: 'RUN_AUTO_QC', profile: profile }
        if (qcOpts && typeof qcOpts.resolutionA === 'number') msg.resolutionA = qcOpts.resolutionA
        if (qcOpts && qcOpts.regime) msg.regime = qcOpts.regime
        send(msg)
      },
      runDiff: function (diffOpts) {
        diffOpts = diffOpts || {}
        send({
          protocol: BRIDGE_PROTOCOL,
          type: 'RUN_DIFF',
          baseName: diffOpts.baseName,
          headName: diffOpts.headName,
          swipe: diffOpts.swipe,
        })
      },
      setSwipe: function (active, split) {
        send({ protocol: BRIDGE_PROTOCOL, type: 'SET_SWIPE', active: !!active, split: split })
      },
      setWorkspace: function (workspace) {
        send({ protocol: BRIDGE_PROTOCOL, type: 'SET_WORKSPACE', workspace: workspace })
      },
      focusTarget: function (selection, structureName) {
        send({ protocol: BRIDGE_PROTOCOL, type: 'FOCUS_TARGET', selection: selection, structureName: structureName })
      },
      toggleLigands: function (visibleIds) {
        send({ protocol: BRIDGE_PROTOCOL, type: 'TOGGLE_LIGANDS', visibleIds: visibleIds })
      },
      exportLockfile: function (lockOpts) {
        lockOpts = lockOpts || {}
        send({ protocol: BRIDGE_PROTOCOL, type: 'EXPORT_LOCKFILE', title: lockOpts.title })
      },
      exportMethodsTable: function (tblOpts) {
        tblOpts = tblOpts || {}
        send({
          protocol: BRIDGE_PROTOCOL,
          type: 'EXPORT_METHODS_TABLE',
          format: tblOpts.format || 'markdown',
          title: tblOpts.title,
        })
      },
      on: function (handler) {
        listeners.push(handler)
        return function () {
          var idx = listeners.indexOf(handler)
          if (idx !== -1) listeners.splice(idx, 1)
        }
      },
      destroy: function () {
        if (hostWin && typeof hostWin.removeEventListener === 'function') {
          hostWin.removeEventListener('message', handleMessage)
        }
        listeners.length = 0
        readyListeners.length = 0
        readyResolvers.length = 0
      },
    }
  }

  return {
    BRIDGE_PROTOCOL: BRIDGE_PROTOCOL,
    buildEmbedCardUrl: buildEmbedCardUrl,
    buildEmbedIframeSnippet: buildEmbedIframeSnippet,
    buildBridgeLaunchUrl: buildBridgeLaunchUrl,
    mountEmbedCard: mountEmbedCard,
    createMolVisionBridge: createMolVisionBridge,
  }
})
