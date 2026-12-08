'use strict';

const path = require('path');
const { createApp } = require('../backend/src/server');

const app = createApp({
  serverless: true,
  dataFile: path.join('/tmp', 'canetrack-db.json'),
  webDir: path.join(__dirname, '..', 'web-app'),
});

module.exports = async (req, res) => {
  await app.handleRequest(req, res);
};
