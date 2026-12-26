// Loaded only by the isolated checkout test. A byte records one transaction retry.
// The parent snapshots the counter before and after each batch, without HTTP traffic.
const { channel } = require('node:diagnostics_channel');
const { appendFileSync } = require('node:fs');
channel('altura.transaction.retry').subscribe(() => appendFileSync('retries', '.'));
