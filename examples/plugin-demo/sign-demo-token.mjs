#!/usr/bin/env node
/**
 * Signs a 15-minute HS512 demo JWT for the secured plugin diagnostics
 * route. The secret is the ephemeral one server.mjs printed on startup.
 * Usage: node examples/plugin-demo/sign-demo-token.mjs '<jwt-secret>'
 */
import { signToken } from 'expresto-server';

const secret = process.argv[2];
if (secret === undefined || secret === '') {
  console.error("usage: node examples/plugin-demo/sign-demo-token.mjs '<jwt-secret>'");
  process.exit(1);
}
console.log(await signToken({ sub: 'db-connector-demo' }, secret, 'HS512', '15m'));
