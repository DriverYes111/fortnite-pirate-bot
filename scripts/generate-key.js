'use strict';

const crypto = require('node:crypto');

// 32 random bytes, base64 encoded. Put this in MASTER_KEY.
process.stdout.write(`${crypto.randomBytes(32).toString('base64')}\n`);
