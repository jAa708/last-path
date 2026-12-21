'use strict';

const path = require('node:path');

// Resolve the frozen inputs and the live engine relative to this file, even
// when the caller's current directory is elsewhere.
const here = (...parts) => path.join(__dirname, ...parts);
const engine = (...parts) => here('..', '..', 'src', 'engine', ...parts);
const calendars = () => here('data');

module.exports = { here, engine, calendars };
