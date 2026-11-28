// A folder reached through a link (macOS's /var is /private/var; a process that changed into a folder names it by its
// real place) is still the same folder: next steps name it as typed, and a file inside it is still among its files.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { shown } from '../lib/games.mjs';
import { publishedPath } from '../lib/publish/private-file.mjs';
import { realPath } from '../lib/util.mjs';

test(
  'a folder named through a link is the same folder as its real place',
  { skip: process.platform === 'win32' },
  async t => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'xcore-real-'));
    t.after(() => rm(tmp, { recursive: true, force: true }));
    const real = path.join(tmp, 'real');
    const link = path.join(tmp, 'link');
    await mkdir(path.join(real, 'game'), { recursive: true });
    await writeFile(path.join(real, 'game', 'index.html'), '<!doctype html><title>t</title>');
    await symlink(real, link);
    // the person typed the link; the process sees the real place
    assert.equal(shown(path.join(link, 'game'), { cwd: real }), 'game');
    assert.equal(shown(path.join(link, 'nx'), { cwd: real }), 'nx', 'a folder not there yet too');
    assert.equal(shown(path.join(real, 'game'), { cwd: link }), 'game');
    // a file among the published files is found whichever name the folder and the file go by
    assert.equal(publishedPath(path.join(link, 'game'), path.join(real, 'game', 'forest-3.json')), 'forest-3.json');
    assert.equal(publishedPath(path.join(real, 'game'), path.join(link, 'game', 'forest-3.json')), 'forest-3.json');
    assert.equal(publishedPath(path.join(real, 'game'), path.join(tmp, 'elsewhere.json')), null);
    assert.equal(realPath(path.join(link, 'no', 'such')), path.join(realPath(real), 'no', 'such'));
  },
);
