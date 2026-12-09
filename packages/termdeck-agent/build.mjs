#!/usr/bin/env node
// Fills this package with the agent and its lifecycle scripts, ready for `npm publish`.
//
// Runs in the PUBLIC repo (github.com/xDope7137/termdeck), from its publish workflow,
// so the tarball npm stores is built from files anyone can read there, and npm's
// provenance statement ties it to that commit. Layout it reads, relative to the repo
// root (two levels up, or --root):
//
//   agent/*                    the agent, flat, as termdeck.io serves it
//   agent/update-signature.json  the signed release manifest for those files
//   install.sh, install.ps1    installers, origin already filled in
//   deploy/heal.*, deploy/uninstall.*
//
// It writes agent/ (every signed file plus manifest.json) and install/ beside this
// script, and sets the package version from the agent's: agent 0.MINOR.PATCH becomes
// 1.MINOR.PATCH, so every agent release is a newer npm version than the last and the
// two numbers stay readable side by side.
//
// It refuses to build anything the launcher would refuse to install: a signature that
// does not verify under the pinned release key, or a file that does not match it.

import { readFileSync, writeFileSync, mkdirSync, rmSync, copyFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argRoot = process.argv.indexOf('--root');
const ROOT = path.resolve(argRoot > 0 ? process.argv[argRoot + 1] : path.join(HERE, '..', '..'));

function die(msg) {
  process.stderr.write(`build: ${msg}\n`);
  process.exit(1);
}

const src = (rel) => path.join(ROOT, rel);
if (!existsSync(src('agent/update-signature.json'))) die(`${ROOT} has no agent/update-signature.json; run this in the public repo`);

const sig = createRequire(import.meta.url)(src('agent/update-signature.js'));
let release;
try {
  release = sig.verifySigned(JSON.parse(readFileSync(src('agent/update-signature.json'), 'utf8')));
} catch (e) {
  die(`agent/update-signature.json: ${e.message}`);
}
const names = Object.keys(release.files).sort();
for (const name of names) {
  const file = src(`agent/${name}`);
  if (!existsSync(file)) die(`agent/${name} is signed but missing`);
  try { sig.checkBody(release.files, name, readFileSync(file)); } catch (e) { die(e.message); }
}
const agentVersion = JSON.parse(readFileSync(src('agent/package.json'), 'utf8')).version;
if (agentVersion !== release.version) die(`agent/package.json is ${agentVersion} but the signature is for ${release.version}`);

const out = (rel) => path.join(HERE, rel);
rmSync(out('agent'), { recursive: true, force: true });
rmSync(out('install'), { recursive: true, force: true });
mkdirSync(out('agent'));
mkdirSync(out('install'));
for (const name of names) copyFileSync(src(`agent/${name}`), out(`agent/${name}`));
copyFileSync(src('agent/update-signature.json'), out('agent/update-signature.json'));
writeFileSync(out('agent/manifest.json'), JSON.stringify(names) + '\n');

const scripts = { 'install.sh': 'install.sh', 'install.ps1': 'install.ps1' };
for (const f of ['heal.sh', 'heal.ps1', 'uninstall.sh', 'uninstall.ps1']) scripts[f] = `deploy/${f}`;
for (const [name, rel] of Object.entries(scripts)) {
  const body = readFileSync(src(rel), 'utf8');
  if (body.includes('__MASTER_URL__')) die(`${rel} still has __MASTER_URL__ in it; the public repo copy has the origin filled in`);
  writeFileSync(out(`install/${name}`), body);
}

const [major, minor, patch] = release.version.split('.').map(Number);
if (major !== 0 || !Number.isInteger(minor) || !Number.isInteger(patch)) die(`unexpected agent version ${release.version}`);
const pkgFile = out('package.json');
const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'));
pkg.version = `1.${minor}.${patch}`;
writeFileSync(pkgFile, JSON.stringify(pkg, null, 2) + '\n');

console.log(`termdeck-agent ${pkg.version}: agent ${release.version}, ${names.length} signed files, ${Object.keys(scripts).length} scripts`);
