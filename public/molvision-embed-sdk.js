/*!
 * MolVision Host Embed & Bridge SDK (v6.7-B, zero external dependencies)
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
    var sep = baseUrl.indexOf('?') !== -1 ? '&' : '?'
    return baseUrl + sep + params.toString()
  }

  /** Build ready-to-paste <iframe> HTML snippet */
  function buildEmbedIframeSnippet(url, opts) {
    opts = opts || {}
    var title = escapeAttr(opts.title || 'MolVision 3D Card')
    var width = escapeAttr(opts.width || '100%')
    var height = Math.max(180, Math.round(opts.height != null ? opts.height : 420))
    return (
      '<iframe src="' +
      escapeAttr(url) +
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
    var url = buildEmbedCardUrl(baseUrl, opts)
    var iframe = document.createElement('iframe')
    iframe.src = url
    iframe.title = opts.title || opts.caption || 'MolVision 3D Card'
    iframe.style.width = opts.width || '100%'
    iframe.style.height = String(Math.max(180, Math.round(opts.height != null ? opts.height : 420))) + 'px'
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
    var ready = false
    var readyResolvers = []

    function send(msg) {
      targetWindow.postMessage(msg, targetOrigin)
    }

    function handleMessage(ev) {
      if (targetOrigin !== '*' && ev.origin && ev.origin !== targetOrigin) return
      var data = ev.data
      if (!data || typeof data !== 'object' || data.protocol !== BRIDGE_PROTOCOL) return
      if (data.type === 'READY') {
        ready = true
        while (readyResolvers.length > 0) {
          var fn = readyResolvers.shift()
          if (fn) fn()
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
        if (ready) return Promise.resolve()
        var ms = timeoutMs != null ? timeoutMs : 12000
        return new Promise(function (resolve, reject) {
          var timer = setTimeout(function () {
            reject(new Error('MolVision Bridge READY handshake timed out'))
          }, ms)
          readyResolvers.push(function () {
            clearTimeout(timer)
            resolve()
          })
        })
      },
      loadBundle: function (bundle) {
        send({ protocol: BRIDGE_PROTOCOL, type: 'LOAD_BUNDLE', payload: bundle })
      },
      runAutoQc: function (profile) {
        send({ protocol: BRIDGE_PROTOCOL, type: 'RUN_AUTO_QC', payload: { profile: profile } })
      },
      runDiff: function (diffOpts) {
        send({ protocol: BRIDGE_PROTOCOL, type: 'RUN_DIFF', payload: diffOpts || {} })
      },
      setSwipe: function (active, split) {
        send({ protocol: BRIDGE_PROTOCOL, type: 'SET_SWIPE', payload: { active: !!active, split: split } })
      },
      setWorkspace: function (workspace) {
        send({ protocol: BRIDGE_PROTOCOL, type: 'SET_WORKSPACE', payload: { workspace: workspace } })
      },
      focusTarget: function (selection, structureName) {
        send({ protocol: BRIDGE_PROTOCOL, type: 'FOCUS_TARGET', payload: { selection: selection, structureName: structureName } })
      },
      toggleLigands: function (visibleIds) {
        send({ protocol: BRIDGE_PROTOCOL, type: 'TOGGLE_LIGANDS', payload: { visibleIds: visibleIds } })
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
