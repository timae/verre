'use strict'
// The catalogue API's signed target (docs/dev/catalog-import.md § Authentication).
// Loaded with `node --require ./lib-node/raw-target.cjs server.js` (Dockerfile CMD).
//
// A route handler sees only NextRequest's reserialized URL, but contract § 2 signs
// the request target EXACTLY as sent. This preload wraps the request listener Next
// passes to node:http.createServer (the standalone server.js → startServer →
// http.createServer(requestListener)) and runs it inside an AsyncLocalStorage
// context holding the method, the raw `req.url` and the one Host header, read
// before Next touches the request. No header carries them, so a client can't
// inject them; without this preload the context is absent and the catalogue
// routes answer 401 auth_invalid (lib/catalogApi/auth.ts).
//
// 🔒 A Next upgrade that changes how the server is built can bypass this hook: the
// built-server signing test runs on every Next upgrade (docs/dev/deployment.md).
/* eslint-disable @typescript-eslint/no-require-imports -- a CommonJS preload (node --require) */
const http = require('node:http')
const { AsyncLocalStorage } = require('node:async_hooks')
const { createHash } = require('node:crypto')

const KEY = Symbol.for('verre.catalogApi.rawTarget')

// The SHA-256 of a GET / HEAD's decoded body, hashed as it streams in (no route reads such a
// body, so it is never buffered), at most `cap` bytes. Past the cap: 'too-large', and the
// connection closes after the answer (an unread remainder must not hold it open).
async function readRawBody(req, res, cap) {
  const hash = createHash('sha256')
  let size = 0
  // destroyOnReturn false: leaving the loop early must not destroy the socket before the 413
  // is written.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > cap) {
      res.setHeader('Connection', 'close')
      return 'too-large'
    }
    hash.update(chunk)
  }
  return { sha256: hash.digest() }
}
if (!globalThis[KEY]) {
  const als = new AsyncLocalStorage()
  Object.defineProperty(globalThis, KEY, { value: als, enumerable: false, configurable: false, writable: false })
  const original = http.createServer
  const wrap = (listener) => {
    if (typeof listener !== 'function') return listener
    return function rawTargetListener(req, res) {
      // Exactly one Host: node keeps only the first of duplicates in req.headers,
      // so count them on the raw list. Zero or several → null (refused).
      let host = null
      let hosts = 0
      const raw = req.rawHeaders
      for (let i = 0; i < raw.length; i += 2) {
        if (raw[i].toLowerCase() === 'host') { hosts++; host = raw[i + 1] }
      }
      // Whether the request is framed with a body. Next hands a GET or HEAD route NO body
      // (its adapter passes null), so for those the verifier reads the body from the
      // connection itself through `readBody` (capped; called only after the signature
      // verified, lib/catalogApi/auth.ts). Other methods keep Next's body stream.
      const length = req.headers['content-length']
      const bodied = req.headers['transfer-encoding'] !== undefined || (length !== undefined && length !== '0')
      const nextDropsBody = req.method === 'GET' || req.method === 'HEAD'
      const store = Object.freeze({
        method: req.method, target: req.url, host: hosts === 1 ? host : null, bodied,
        readBody: nextDropsBody && bodied ? (cap) => readRawBody(req, res, cap) : undefined,
      })
      return als.run(store, listener, req, res)
    }
  }
  http.createServer = function createServer(a, b) {
    if (typeof a === 'function') return original.call(this, wrap(a))
    return original.call(this, a, wrap(b))
  }
}
