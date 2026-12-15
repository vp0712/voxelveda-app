'use strict';

// A stateless Streamable HTTP endpoint for The Double's remote tools.
// It has no access to customer records and never calls an RFQ write endpoint.
const express = require('express');
const { createHash, timingSafeEqual } = require('node:crypto');
const { rateLimit } = require('../middleware/securityMiddleware');
const urls = require('../config/urls');
const { services, buildFragment } = require('../public/rfqDraft');

const versions = ['2025-11-25', '2025-06-18', '2025-03-26'];
const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const tools = [
  {
    name: 'voxel_services',
    description: 'List public Voxel Veda enquiry categories and what to prepare for engineering review.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: readOnly
  },
  {
    name: 'voxel_quote_link',
    description: 'Prepare a customer review link. No RFQ is submitted. Include only the service and any confirmed quantity.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['service'],
      properties: {
        service: { type: 'string', enum: Object.keys(services) },
        quantity: { type: 'integer', minimum: 1, maximum: 1000000 }
      }
    },
    annotations: readOnly
  }
];

function authorize(req, res, next) {
  res.set('Cache-Control', 'no-store');
  const digest = process.env.VV_DOUBLE_MCP_TOKEN_SHA256 || '';
  if (process.env.VV_DOUBLE_MCP_ENABLED !== 'true' || !/^[a-f0-9]{64}$/.test(digest)) {
    return res.status(404).json({ message: 'Route not found' });
  }
  // Machine-to-machine only. Never accept browser credentials or URL tokens.
  if (req.headers.origin !== undefined || req.headers.cookie !== undefined || req.originalUrl.includes('?')) {
    return res.sendStatus(403);
  }
  const match = /^Bearer ([a-zA-Z0-9_-]{43,128})$/i.exec(req.headers.authorization || '');
  if (!match || !timingSafeEqual(createHash('sha256').update(match[1]).digest(), Buffer.from(digest, 'hex'))) {
    return res.set('WWW-Authenticate', 'Bearer realm="voxel-rfq"').sendStatus(401);
  }
  if (req.method !== 'POST') return res.set('Allow', 'POST').sendStatus(405);
  const protocol = req.headers['mcp-protocol-version'];
  if (protocol !== undefined && !versions.includes(protocol)) return res.sendStatus(400);
  if (!req.is('application/json')) return res.sendStatus(415);
  return next();
}

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function toolResult(data) {
  return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
}

function rpc(req, res) {
  const message = req.body;
  const id = message?.id;
  const validId = Number.isSafeInteger(id) || (typeof id === 'string' && id.length <= 128);
  const error = (code, description, status = 200) => res.status(status).json({
    jsonrpc: '2.0', id: validId ? id : null, error: { code, message: description }
  });
  const result = value => res.json({ jsonrpc: '2.0', id, result: value });
  if (!object(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    return error(-32600, 'Invalid request', 400);
  }
  if (id === undefined && message.method.startsWith('notifications/')) return res.status(202).end();
  if (!validId) return error(-32600, 'Invalid request', 400);
  const params = message.params === undefined ? {} : message.params;
  if (!object(params)) return error(-32602, 'Invalid parameters');

  switch (message.method) {
    case 'initialize':
      if (typeof params.protocolVersion !== 'string' || !object(params.capabilities) || !object(params.clientInfo)) {
        return error(-32602, 'Invalid initialization');
      }
      return result({
        protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'voxel-veda-rfq', version: '1.0.0' }
      });
    case 'ping': return result({});
    case 'tools/list': return result({ tools });
    case 'tools/call': {
      const args = params.arguments === undefined ? {} : params.arguments;
      if (!object(args)) return error(-32602, 'Invalid tool arguments');
      if (params.name === 'voxel_services') {
        if (Object.keys(args).length) return error(-32602, 'This tool takes no arguments');
        return result(toolResult({
          services,
          checklist: ['Project purpose', 'Quantity', 'Approximate dimensions', 'Material if known', 'Target date'],
          note: 'Engineering review is required for feasibility, pricing and delivery dates.',
          contact: 'info@voxelveda.com'
        }));
      }
      if (params.name !== 'voxel_quote_link') return error(-32602, 'Unknown tool');
      let fragment;
      try {
        fragment = buildFragment(args);
      } catch (error) {
        if (!(error instanceof TypeError || error instanceof RangeError)) throw error;
        return result({ isError: true, content: [{ type: 'text', text: 'Choose a listed service and optionally a whole quantity from 1 to 1000000. No other fields are accepted.' }] });
      }
      return result(toolResult({
        url: urls.absolute('/request-quote') + fragment,
        status: 'draft',
        next: 'Review the details, complete the form and submit it yourself. No request has been submitted.'
      }));
    }
    default: return error(-32601, 'Method not found');
  }
}

const parse = express.json({ type: 'application/json', limit: '8kb', inflate: false });
function readJson(req, res, next) {
  parse(req, res, err => {
    if (!err) return next();
    const status = [413, 415].includes(err.status) ? err.status : 400;
    return res.status(status).json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON body' } });
  });
}

module.exports = [
  rateLimit({ windowMs: 60000, max: 60, keyPrefix: 'integration:double' }),
  authorize, readJson, rpc
];
