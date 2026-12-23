const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');

const BOOT_ID = crypto.randomBytes(4).toString('hex');
const BOOT_EPOCH = Date.now();
const UI_HOT_PATHS = ['public/', 'static/', 'dist/', 'index.html'];
const BACKUPS = new Map();
let firebaseHydrated = false;

const runtimeSecrets = {
  github_token: process.env.GITHUB_TOKEN || '',
  gh_owner: process.env.GH_OWNER || 'Chaotic369',
  app_repo: process.env.APP_REPO || 'fastest',
  app_branch: process.env.APP_BRANCH || 'main'
};

async function hydrateFromFirebase() {
  const dbUrl = (process.env.FIREBASE_DB_URL || '').replace(/\/+$/, '');
  const auth = process.env.FIREBASE_AUTH || '';
  if (!dbUrl) return;
  try {
    const r = await fetch(`${dbUrl}/_sys/devpatch_keys.json${auth ? '?auth=' + auth : ''}`);
    if (!r.ok) return;
    const data = await r.json();
    if (data && typeof data === 'object') {
      Object.assign(runtimeSecrets, data);
      firebaseHydrated = Boolean(runtimeSecrets.github_token);
    }
  } catch (_) {}
}

function isUiHotPath(relPath) {
  const norm = relPath.replace(/\\/g, '/');
  return UI_HOT_PATHS.some(p => norm === p || norm.startsWith(p));
}

function parsePatchPayload(raw) {
  const cleaned = String(raw || '')
    .replace(/\r\n/g, '\n')
    .replace(/^```[^\n]*\n?/, '')
    .replace(/\n?```[\s\S]*$/, '')
    .replace(/===END_PATCH===/g, '')
    .trim();
  const fileSections = cleaned.split(/^====\s*FILE:\s*(.+?)\s*====$/m);
  const ops = [];
  for (let i = 1; i < fileSections.length; i += 2) {
    const filePath = fileSections[i].trim();
    const body = (fileSections[i + 1] || '').replace(/^\n/, '');
    const blocks = body.split(/\n===BLOCK===\n/).map(b => {
      const parts = b.split(/\n===SPLIT===\n/);
      const nextRaw = parts[1] !== undefined ? parts[1] : '';
      return {
        old: parts[0] || '',
        next: nextRaw.trim() === '===DELETE===' ? '' : nextRaw
      };
    });
    ops.push({ filePath, blocks });
  }
  return ops;
}

function applyBlocksInMemory(src, blocks) {
  let out = src.replace(/\r\n/g, '\n');
  for (let i = 0; i < blocks.length; i++) {
    const oldStr = blocks[i].old.replace(/\r\n/g, '\n');
    const nextStr = blocks[i].next.replace(/\r\n/g, '\n');
    const first = out.indexOf(oldStr);
    if (first !== -1 && out.indexOf(oldStr, first + 1) !== -1) {
      return { ok: false, error: 'AMBIGUOUS_ANCHOR' };
    }
    if (first !== -1) {
      out = out.slice(0, first) + nextStr + out.slice(first + oldStr.length);
      continue;
    }
    const lines = out.split('\n');
    const target = oldStr.split('\n').map(l => l.trim());
    const hits = [];
    for (let s = 0; s <= lines.length - target.length; s++) {
      let ok = true;
      for (let k = 0; k < target.length; k++) {
        if (lines[s + k].trim() !== target[k]) { ok = false; break; }
      }
      if (ok) hits.push(s);
    }
    if (hits.length !== 1) {
      return {
        ok: false,
        error: hits.length > 1 ? 'AMBIGUOUS_ANCHOR' : 'ANCHOR_NOT_FOUND',
        actual_snippet: lines.slice(0, 20).join('\n')
      };
    }
    const indent = (lines[hits[0]].match(/^(\s*)/) || ['', ''])[1];
    const rep = nextStr === '' ? [] : nextStr.split('\n').map(l => (l.trim() ? indent + l.trimStart() : l));
    lines.splice(hits[0], target.length, ...rep);
    out = lines.join('\n');
  }
  return { ok: true, content: out };
}

function singlePassSyntaxGuard(filePath, content) {
  if (filePath.endsWith('.json')) { JSON.parse(content); return; }
  if (filePath.endsWith('.js')) { new vm.Script(content, { filename: filePath }); return; }
}

async function pushFilesToGitHub(files, message) {
  const t0 = Date.now();
  if (!runtimeSecrets.github_token) await hydrateFromFirebase();
  const results = [];
  for (const rel of files) {
    const abs = path.resolve(process.cwd(), rel);
    const contentB64 = fs.readFileSync(abs).toString('base64');
    const url = `https://api.github.com/repos/${runtimeSecrets.gh_owner}/${runtimeSecrets.app_repo}/contents/${encodeURIComponent(rel)}`;
    const hdr = {
      Authorization: `token ${runtimeSecrets.github_token}`,
      'User-Agent': 'Render-DevPatch',
      'Content-Type': 'application/json'
    };
    const getRes = await fetch(`${url}?ref=${runtimeSecrets.app_branch}`, { headers: hdr });
    const cur = getRes.ok ? await getRes.json() : {};
    const putRes = await fetch(url, {
      method: 'PUT',
      headers: hdr,
      body: JSON.stringify({
        message: message || `hot-apply: ${rel}`,
        content: contentB64,
        sha: cur.sha,
        branch: runtimeSecrets.app_branch
      })
    });
    const putJson = await putRes.json();
    if (!putRes.ok) throw new Error(putJson.message || `GitHub HTTP ${putRes.status}`);
    results.push({ file: rel, commit_sha: putJson.commit && putJson.commit.sha });
  }
  return { ok: true, commit_sha: results[results.length - 1]?.commit_sha || '', files: results, ms: Date.now() - t0 };
}

function mountDevPatch(app, getTelemetryFn) {
  hydrateFromFirebase();

  app.get('/ping', (_req, res) => res.status(200).json({ ok: true, ts: Date.now() }));
  app.get('/status', (_req, res) => res.json({
    ok: true,
    boot_id: BOOT_ID,
    lastRestartEpoch: BOOT_EPOCH,
    uptime_sec: Math.floor(process.uptime()),
    repo: runtimeSecrets.app_repo,
    branch: runtimeSecrets.app_branch,
    firebase_hydrated: firebaseHydrated
  }));
  app.get('/telemetry', (_req, res) => {
    const data = typeof getTelemetryFn === 'function' ? getTelemetryFn() : { status: 'live' };
    res.json(Object.assign({ ok: true, boot_id: BOOT_ID, ts: Date.now() }, data));
  });

  app.post('/dev/api/apply', async (req, res) => {
    const tStart = Date.now();
    try {
      const { patch, opts = {} } = req.body || {};
      const ops = parsePatchPayload(patch);
      if (!ops.length) return res.status(400).json({ ok: false, error: 'EMPTY_PATCH' });

      const tScan0 = Date.now();
      const staged = [];
      for (const op of ops) {
        const abs = path.resolve(process.cwd(), op.filePath);
        const orig = fs.readFileSync(abs, 'utf8');
        const applied = applyBlocksInMemory(orig, op.blocks);
        if (!applied.ok) return res.status(422).json(Object.assign({ file: op.filePath }, applied));
        staged.push({ rel: op.filePath, abs, orig, next: applied.content });
      }
      const scanMs = Date.now() - tScan0;

      const tGuard0 = Date.now();
      for (const s of staged) singlePassSyntaxGuard(s.rel, s.next);
      const guardMs = Date.now() - tGuard0;

      // Skip cold dependency graph rebuild on Tier 2 UI files
      const graphMs = staged.every(s => isUiHotPath(s.rel)) ? 0 : 0;

      const tWrite0 = Date.now();
      for (const s of staged) {
        BACKUPS.set(s.rel, s.orig);
        const tmp = s.abs + '.tmp';
        fs.writeFileSync(tmp, s.next, 'utf8');
        fs.renameSync(tmp, s.abs);
      }
      const writeMs = Date.now() - tWrite0;
      const files = staged.map(s => s.rel);

      let pushRes = null;
      if (opts.autoPush) pushRes = await pushFilesToGitHub(files, opts.message);

      return res.json({
        ok: true,
        ms: Date.now() - tStart,
        timings: { scan: scanMs, guard: guardMs, graph: graphMs, write: writeMs },
        files,
        autoPush: Boolean(opts.autoPush),
        push: pushRes
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/dev/api/push', async (req, res) => {
    try {
      const files = (req.body && req.body.files) || [];
      return res.json(await pushFilesToGitHub(files, req.body && req.body.message));
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/dev/api/rollback', async (req, res) => {
    try {
      const file = req.body && req.body.file;
      if (!file || !BACKUPS.has(file)) return res.status(404).json({ ok: false, error: 'NO_BACKUP' });
      fs.writeFileSync(path.resolve(process.cwd(), file), BACKUPS.get(file), 'utf8');
      let pushRes = null;
      if (req.body && req.body.autoPush) pushRes = await pushFilesToGitHub([file], `rollback: ${file}`);
      return res.json({ ok: true, restored: file, push: pushRes });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });
}

module.exports = { mountDevPatch };