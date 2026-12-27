/**
 * CommonJS entry for the plugin subpath (dist/cjs/plugin.cjs).
 *
 * The framework loader reads the `default` export of every plugin module.
 * Per controllers.md "Module Export Shape", a TypeScript module compiled
 * to CommonJS must use `export =` there, because `export default` would
 * surface as a double-wrapped `exports.default` object and be rejected.
 * ESM consumers get the plain `export default` from dist/esm/plugin.js;
 * this file only exists to give `require('expresto-db-connector/plugin')`
 * and CJS-path loads the documented shape.
 */

import dbConnectorPlugin from './plugin.js';

export = dbConnectorPlugin;
