#!/usr/bin/env node
// Keep the standalone entry point on the same code path as the CLI.
process.argv.splice(2, 0, 'diff');
require('./cli');
