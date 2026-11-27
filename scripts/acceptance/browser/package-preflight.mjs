import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { hashBytes } from '../artifacts.mjs';
import { readReferenceSuite } from './reference-suite.mjs';

const root = process.argv[2];
if (!root) throw Error('Usage: node scripts/acceptance/browser/package-preflight.mjs <reference-suite>');
const manifest = await readReferenceSuite(root);
const proofs = new Set(manifest.cases.flatMap(fixture =>
  [fixture.frozenProjection, fixture.shelfProof, fixture.stereoProof, fixture.legacyProjection].filter(Boolean)));
for (const file of proofs) JSON.parse((await readFile(join(root, file), 'utf8')).replace(/^\uFEFF/u, ''));
const sha = hashBytes(await readFile(join(root, 'manifest.json')));
console.log(`Browser QA checked ${manifest.cases.length} references (${sha}).`);
