'use strict';
const express = require('express');
const pool = require('../config/db');
const { rateLimit } = require('../middleware/securityMiddleware');
const { configuration, receive, persist } = require('../services/wacrmInboxEvents');
const { createNotification } = require('../services/notificationService');

module.exports = [
  (req, res, next) => configuration(process.env) ? next() : res.sendStatus(404),
  rateLimit({ windowMs: 60000, max: 120, keyPrefix: 'public:wacrm' }),
  (req, res, next) => req.is('application/json') ? next() : res.sendStatus(415),
  express.raw({ type: 'application/json', limit: '64kb', inflate: false }),
  async (req, res) => {
    try {
      const status = await receive(req.body, req.headers, {
        store: (settings, notice, env) => persist(settings, notice, env, pool, createNotification)
      });
      res.status(status).end();
    } catch { res.status(503).end(); }
  },
  // Do not forward a parser error containing customer-controlled request data to telemetry.
  (error, req, res, next) => res.status([400, 413, 415].includes(error.status) ? error.status : 503).end()
];
