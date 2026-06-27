#!/usr/bin/env node
'use strict';

// CLI entry point for the published npm package.
// Starts the CapConnect server using configuration from the environment
// (and a local .env, if present).
require('../dist/server.js').runServer();
