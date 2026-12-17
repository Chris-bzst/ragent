const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

// Desks: reusable working copies, a pool per repository (see "工位" in
// docs/design/engineer-colleague.md). A conversation owns its branch and its
// saved state (refs/ragent/conv|wip/<id>); a desk is only where that state is
// checked out while someone works on it. Between conversations a desk is
// reset to a clean, detached checkout, but files git ignores (node_modules,
// virtualenvs, build caches) stay, so installed dependencies are reused.
// Desks never move: tools that write absolute paths (virtualenvs) keep working.
//
//   <root>/<owner-repo>/desks.json   [{ name, repo, conv, lastConv, pinned, setupFingerprint }]
//   <root>/<owner-repo>/desk-<n>/    a git worktree of the repo's cache clone
//
// `conv` is the conversation holding the desk (a running turn, or a person
// who took the conversation over: `pinned`). After a crash a desk can still
// name the conversation whose turn died; that turn salvages it on its rerun.
// Single Node process: synchronous read-modify-write is safe.

function git(dir, ...args) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

class DeskPool {
  constructor(root) {
    this.root = root;
    fs.mkdirSync(root, { recursive: true });
  }

  _dir(repo) { return path.join(this.root, repo.replace('/', '-')); }
  _file(repo) { return path.join(this._dir(repo), 'desks.json'); }
  _load(repo) {
    let desks = [];
    try { desks = JSON.parse(fs.readFileSync(this._file(repo), 'utf8')) || []; } catch (_) {}
    // The path follows from the name, wherever the pool lives now (it moved
    // once, from dispatch/desks to .ragent/desks).
    for (const d of desks) d.path = path.join(this._dir(repo), d.name);
    return desks;
  }
  _save(repo, desks) {
    fs.mkdirSync(this._dir(repo), { recursive: true });
    const tmp = `${this._file(repo)}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(desks, null, 2) + '\n');
    fs.renameSync(tmp, this._file(repo));
  }

  list(repo) { return this._load(repo); }

  // The desk a conversation holds right now, if any.
  heldBy(repo, convId) {
    return this._load(repo).find((d) => d.conv === convId) || null;
  }

  // Give `convId` a desk: the one it already holds; else a free one it used
  // last (its ignored files most likely fit); else any free one; else a new
  // desk, checked out detached at `startRef`. The pool has no upper bound.
  acquire(repo, convId, cacheDir, startRef) {
    const desks = this._load(repo);
    let d = desks.find((x) => x.conv === convId) ||
      desks.find((x) => !x.conv && x.lastConv === convId) ||
      desks.find((x) => !x.conv);
    if (!d) {
      let n = 1;
      while (desks.some((x) => x.name === `desk-${n}`)) n++;
      d = { name: `desk-${n}`, path: path.join(this._dir(repo), `desk-${n}`), conv: null, lastConv: null, pinned: false };
      desks.push(d);
    }
    if (!fs.existsSync(path.join(d.path, '.git'))) {
      // New, or deleted from disk: (re)create the worktree.
      try { git(cacheDir, 'worktree', 'prune'); } catch (_) {}
      fs.rmSync(d.path, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(d.path), { recursive: true });
      git(cacheDir, 'worktree', 'add', '--detach', d.path, startRef);
      d.setupFingerprint = null; // a fresh checkout: nothing installed
      d.setupFailure = null;
    }
    d.conv = convId;
    d.lastConv = convId;
    d.repo = repo;
    this._save(repo, desks);
    return { ...d };
  }

  // Every held desk, across repos: [{ repo, name, path, conv, ... }].
  held() {
    let dirs = [];
    try { dirs = fs.readdirSync(this.root); } catch (_) { return []; }
    const out = [];
    for (const slug of dirs) {
      let desks = [];
      try { desks = JSON.parse(fs.readFileSync(path.join(this.root, slug, 'desks.json'), 'utf8')) || []; } catch (_) { continue; }
      for (const d of desks) {
        if (d.conv && d.repo) out.push({ ...d, path: path.join(this.root, slug, d.name) });
      }
    }
    return out;
  }

  // Throw a desk away and check it out afresh (it lost its ignored files).
  rebuild(repo, convId, cacheDir, startRef) {
    const desks = this._load(repo);
    const d = desks.find((x) => x.conv === convId);
    if (!d) throw new Error(`no desk held by ${convId}`);
    try { git(cacheDir, 'worktree', 'remove', '--force', '--force', d.path); } catch (_) {}
    fs.rmSync(d.path, { recursive: true, force: true });
    try { git(cacheDir, 'worktree', 'prune'); } catch (_) {}
    git(cacheDir, 'worktree', 'add', '--detach', d.path, startRef);
    d.setupFingerprint = null; // its installed dependencies went with it
    d.setupFailure = null;
    this._save(repo, desks);
    return { ...d };
  }

  // What the desk's ignored files were last set up from (see the server's
  // desk setup): the setup is skipped while this still matches.
  setFingerprint(repo, convId, fingerprint, config) {
    const desks = this._load(repo);
    const d = desks.find((x) => x.conv === convId);
    if (!d) return;
    d.setupFingerprint = fingerprint || null;
    d.setupConfig = fingerprint ? (config || d.setupConfig || null) : null;
    if (fingerprint) d.setupFailure = null;
    this._save(repo, desks);
  }

  // The last failed setup ({ fp, at, cmd, code, out }), to back off retries.
  setSetupFailure(repo, convId, failure) {
    const desks = this._load(repo);
    const d = desks.find((x) => x.conv === convId);
    if (!d) return;
    d.setupFailure = failure || null;
    this._save(repo, desks);
  }

  setPinned(repo, convId, pinned) {
    const desks = this._load(repo);
    const d = desks.find((x) => x.conv === convId);
    if (!d) return null;
    d.pinned = !!pinned;
    this._save(repo, desks);
    return { ...d };
  }

  // Back to the pool: tracked changes and untracked files go (the caller has
  // saved them), ignored files stay, HEAD is detached so the conversation's
  // branch is free to be checked out anywhere.
  release(repo, convId) {
    const desks = this._load(repo);
    const d = desks.find((x) => x.conv === convId);
    if (!d) return;
    if (fs.existsSync(path.join(d.path, '.git'))) {
      try { git(d.path, 'rebase', '--abort'); } catch (_) {}
      try { git(d.path, 'reset', '-q', '--hard'); } catch (_) {}
      try { git(d.path, 'clean', '-fdq'); } catch (_) {}
      try { git(d.path, 'checkout', '-q', '--detach'); } catch (_) {}
    }
    d.conv = null;
    d.pinned = false;
    this._save(repo, desks);
  }
}

module.exports = { DeskPool };
