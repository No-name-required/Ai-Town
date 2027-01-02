// Side Hustle crew tests — Manager, Researcher, Editor, Poster (separate from the village).
//   node scripts/hustle-tests.mjs
// Pure checks + mocked HTTP only: no network, no real YouTube/Buffer calls.
import assert from 'node:assert/strict';
import * as H from '../src/hustle.js';
import * as Y from '../src/youtube.js';
import worker from '../src/worker.js';
import { stepHustle, runHustle } from '../src/hustle-loop.js';
import * as ClipJob from '../runner/clip.mjs';
import * as Host from '../src/runner-host.js';
import * as Sources from '../src/sources.js';
import * as Store from '../src/hustle-store.js';
