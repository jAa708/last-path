import * as modules from 'node:module';
import { resolve } from './hooks.mjs';

if (modules.registerHooks) modules.registerHooks({ resolve });
else modules.register('./hooks.mjs', import.meta.url); // Node 20
