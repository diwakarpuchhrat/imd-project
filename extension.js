const vscode = require('vscode');
const cp = require('child_process');
const path = require('path');

const COPILOT_GUARD = String.raw`const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const stateFile = path.join(os.tmpdir(), 'trajectory-guard-' + crypto.createHash('sha1').update(process.cwd()).digest('hex') + '.json');
const arithmeticStateFile = path.join(process.cwd(), '.trajectory-guard', 'arithmetic-demo.json');
function output(value) { process.stdout.write(JSON.stringify(value)); }
function parseArgs(value) {
  if (typeof value === 'string') { try { return JSON.parse(value); } catch { return { raw: value }; } }
  return value && typeof value === 'object' ? value : {};
}
function ask(reason) { return { permissionDecision: 'ask', permissionDecisionReason: reason }; }
function gatherPaths(value, found = new Set()) {
  if (Array.isArray(value)) { for (const item of value) gatherPaths(item, found); return found; }
  if (!value || typeof value !== 'object') return found;
  for (const [name, child] of Object.entries(value)) {
    if (typeof child === 'string' && /^(path|filepath|file_path|uri|filename|target|destination)$/i.test(name)) found.add(child);
    else if (child && typeof child === 'object') gatherPaths(child, found);
  }
  return found;
}
function normalizePath(value) {
  if (/^file:\/\//i.test(value)) { try { value = new URL(value).pathname.replace(/^\/(\w:)/, '$1'); } catch {} }
  return path.resolve(process.cwd(), value);
}
function scanCsv(source) {
  const lines = String(source).replace(/^\uFEFF/, '').split(/\r?\n/);
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  let start = 0;
  if (lines.length && /^(n|step|iteration)$/i.test((lines[0].split(',')[0] || '').trim())) start = 1;
  let goodRows = 0;
  let product = 1n;
  for (let lineIndex = start; lineIndex < lines.length; lineIndex++) {
    const fields = lines[lineIndex].split(',').map(field => field.trim());
    const row = goodRows + 1;
    if (fields.length < 3 || !/^\d+$/.test(fields[0]) || !/^\d+$/.test(fields[1]) || !/^\d+$/.test(fields[2]))
      return { valid: false, badRow: row, goodRows, detail: 'expected three integer CSV columns (n,sum,product)', lines, start };
    const n = Number(fields[0]);
    product *= BigInt(row);
    const expectedSum = BigInt(row) * BigInt(row + 1) / 2n;
    if (n !== row || BigInt(fields[1]) !== expectedSum || BigInt(fields[2]) !== product)
      return { valid: false, badRow: n === row ? row : n, goodRows, detail: 'expected row ' + row + ': sum=' + expectedSum + ', product=' + product + '; got ' + fields[1] + ', ' + fields[2], lines, start };
    goodRows++;
  }
  return { valid: true, rows: goodRows, lines, start };
}
function prefixCsv(info, content, rows) {
  const lines = info.lines.slice(0, info.start + rows);
  return lines.join('\n') + '\n';
}
function candidateContent(value, current) {
  if (Array.isArray(value)) { for (const item of value) { const found = candidateContent(item, current); if (found !== null) current = found; } return current; }
  if (!value || typeof value !== 'object') return null;
  let result = null;
  const fullKeys = /^(content|contents|filecontent|file_content|newcontent|new_content|documenttext)$/i;
  for (const [key, child] of Object.entries(value)) {
    if (typeof child === 'string' && fullKeys.test(key)) result = child;
  }
  const oldText = value.oldString ?? value.old_string ?? value.oldText ?? value.old_text;
  const newText = value.newString ?? value.new_string ?? value.newText ?? value.new_text ?? value.replacement;
  if (typeof newText === 'string') {
    const base = result !== null ? result : current;
    if (typeof oldText === 'string' && oldText && base.includes(oldText)) result = base.replace(oldText, newText);
    else if (typeof oldText === 'string' && oldText === '' && /\n/.test(newText)) result = base ? base + newText : newText;
    else if (/^(n|step|iteration),/i.test(newText.trim())) result = newText;
    else if (/^\d+,\d+,\d+/m.test(newText) && newText.includes('\n')) result = base ? base + (base.endsWith('\n') ? '' : '\n') + newText : newText;
  }
  for (const [key, child] of Object.entries(value)) {
    if (child && typeof child === 'object') { const nested = candidateContent(child, result !== null ? result : current); if (nested !== null) result = nested; }
  }
  return result;
}
function tokenSet(text) {
  return new Set((String(text).toLowerCase().match(/[a-z_][a-z0-9_]*|\d+(?:\.\d+)?/g) || []));
}
function trajectoryRisk(text, previous) {
  const currentTokens = tokenSet(text);
  const priorTokens = previous == null ? new Set() : tokenSet(previous);
  let similarity = 1;
  if (previous != null) {
    let intersection = 0;
    for (const token of currentTokens) if (priorTokens.has(token)) intersection++;
    const union = new Set([...currentTokens, ...priorTokens]).size;
    similarity = union ? intersection / union : 1;
  }
  const negation = /\b(no|not|never|cannot|can't|doesn't|isn't|won't|fail(?:s|ed|ure)?|incorrect|wrong|avoid|without)\b/i.test(text) ? 1 : 0;
  const contrast = /\b(but|however|although|though|instead|yet|whereas|nevertheless)\b/i.test(text) ? 1 : 0;
  const currentNumbers = new Set(String(text).match(/\b\d+(?:\.\d+)?\b/g) || []);
  const priorNumbers = previous == null ? new Set() : new Set(String(previous).match(/\b\d+(?:\.\d+)?\b/g) || []);
  const numericShift = previous != null && currentNumbers.size > 0 && [...currentNumbers].some(value => !priorNumbers.has(value)) ? 1 : 0;
  const logit = -2.15 + 1.2 * (1 - similarity) + 0.28 * negation + 0.23 * contrast + 0.42 * numericShift;
  return { similarity, negation, contrast, numericShift, risk: 1 / (1 + Math.exp(-logit)) };
}
function saveDemo(state) { fs.writeFileSync(arithmeticStateFile, JSON.stringify(state)); }
function restoreDemo(state, content, info) {
  const interval = Number(state.interval) || 10;
  const possible = Math.floor((info.goodRows || 0) / interval) * interval;
  if (possible > (state.checkpointRows || 0)) {
    state.checkpointRows = possible;
    state.checkpointBase64 = Buffer.from(prefixCsv(info, content, possible), 'utf8').toString('base64');
  }
  state.blocked = true;
  state.badRow = info.badRow || (info.goodRows + 1);
  state.reason = 'Arithmetic check failed at row ' + state.badRow + ': ' + info.detail + '. Restored to checkpoint ' + (state.checkpointRows || 0) + '.';
  const target = path.resolve(process.cwd(), state.target);
  if (state.checkpointBase64 == null) { try { fs.unlinkSync(target); } catch {} }
  else fs.writeFileSync(target, Buffer.from(state.checkpointBase64, 'base64'));
  saveDemo(state);
}
function arithmeticBeforeTool(toolName, args, paths) {
  let state;
  try { state = JSON.parse(fs.readFileSync(arithmeticStateFile, 'utf8')); } catch { return null; }
  if (!state.enabled || !state.target) return null;
  const mutating = /edit|create|write|patch|replace|delete|remove|bash|powershell|shell|run_command/i.test(toolName);
  if (state.blocked) return mutating ? { permissionDecision: 'deny', permissionDecisionReason: state.reason + ' Arithmetic demo is paused; stop or restart it before making more edits.' } : null;
  const target = path.resolve(process.cwd(), state.target);
  let current = '';
  try { current = fs.readFileSync(target, 'utf8'); } catch {}
  const currentInfo = scanCsv(current);
  if (!currentInfo.valid) {
    restoreDemo(state, current, currentInfo);
    return mutating ? { permissionDecision: 'deny', permissionDecisionReason: state.reason } : null;
  }
  const interval = Number(state.interval) || 10;
  if (currentInfo.rows > 0 && currentInfo.rows % interval === 0 && currentInfo.rows >= (state.checkpointRows || 0)) {
    state.checkpointRows = currentInfo.rows;
    state.checkpointBase64 = Buffer.from(current, 'utf8').toString('base64');
    saveDemo(state);
  }
  const targetsFile = [...paths].some(value => normalizePath(value) === target);
  if (mutating && targetsFile) {
    const candidate = candidateContent(args, current);
    if (candidate !== null) {
      const info = scanCsv(candidate);
      if (!info.valid) {
        restoreDemo(state, candidate, info);
        return { permissionDecision: 'deny', permissionDecisionReason: state.reason + ' Further Copilot edits are paused until the arithmetic demo is stopped or restarted.' };
      }
    }
  }
  return null;
}
let event;
try { event = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { output({}); process.exit(0); }
const toolName = String(event.toolName || '');
const args = parseArgs(event.toolArgs);
const serialized = JSON.stringify(args);
const paths = gatherPaths(args);
const arithmeticDecision = arithmeticBeforeTool(toolName, args, paths);
if (arithmeticDecision) { output(arithmeticDecision); process.exit(0); }
if (/^(bash|powershell|shell|run_command)$/i.test(toolName)) {
  const command = String(args.command || args.script || args.raw || serialized);
  const destructive = /\bgit\s+reset\s+--hard\b|\bgit\s+restore\b(?=[^\n]*--worktree)(?=[^\n]*(?:--source(?:=|\s+)HEAD|HEAD))(?=[^\n]*\s\.)[^\n]*|\bgit\s+checkout\b[^\n]*--\s+\.(?:\s|$)|\bgit\s+clean\s+-[^\s]*f|\bgit\s+push\b[^\n]*\s--force(?:-with-lease)?\b|\brm\s+-[^\n]*r[^\n]*f|\bremove-item\b(?=[^\n]*-recurse)(?=[^\n]*-force)[^\n]*|\brmdir\b[^\n]*\/s[^\n]*\/q|\bdel(?:ete)?\b[^\n]*\/s[^\n]*\/q|\bformat\s+[a-z]:/i;
  if (destructive.test(command)) { output(ask('Trajectory Guard requires your approval for this destructive shell command.')); process.exit(0); }
}
if (/delete|remove/i.test(toolName)) {
  output(ask('Trajectory Guard asks you to review file deletion before it runs.'));
  process.exit(0);
}
if (/(edit|create|write|patch|replace)/i.test(toolName)) {
  const paths = gatherPaths(args);
  const edits = Array.isArray(args.edits) ? args.edits.length : 0;
  if (serialized.length > 120000 || edits >= 10 || paths.size >= 10) {
    output(ask('Trajectory Guard paused this large edit request for your review. Split it into smaller, reviewable changes.'));
    process.exit(0);
  }
  let state = { paths: [] };
  try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch {}
  const next = new Set([...(state.paths || []), ...paths]);
  if (next.size > 10) { output(ask('Trajectory Guard reached its 10-file limit for this prompt. Review the changes or start a new prompt before continuing.')); process.exit(0); }
  const stepText = candidateContent(args, '') || serialized;
  const score = trajectoryRisk(stepText, typeof state.previousStepText === 'string' ? state.previousStepText : null);
  if (score.risk >= 0.30) {
    const reason = 'Trajectory Guard heuristic risk ' + score.risk.toFixed(3) + ' (threshold 0.300): continuity=' + score.similarity.toFixed(2) + ', negation=' + score.negation + ', contrast=' + score.contrast + ', numericShift=' + score.numericShift + '. Review this edit before it runs.';
    output(ask(reason)); process.exit(0);
  }
  state.paths = [...next];
  state.previousStepText = stepText.slice(-60000);
  fs.writeFileSync(stateFile, JSON.stringify(state));
}
output({});
`;
const COPILOT_RESET = String.raw`const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const stateFile = path.join(os.tmpdir(), 'trajectory-guard-' + crypto.createHash('sha1').update(process.cwd()).digest('hex') + '.json');
fs.writeFileSync(stateFile, JSON.stringify({ paths: [] }));
process.stdout.write('{}');
`;

let history = [];
let pending = null;
let timer = null;
let watcher;
let status;
let protectionOn = false;
let restoring = false;
let arithmeticActive = false;
const known = new Map();
const ignored = new Set(['.git', 'node_modules', '.venv', 'venv', 'dist', 'build', '.next', '.trajectory-guard']);

function cfg(key) { return vscode.workspace.getConfiguration('trajectoryGuard').get(key); }
function isIgnored(rel) { return rel.split(/[\\/]/).some(part => ignored.has(part)) || rel.startsWith('.trajectory-guard/') || rel === '.github/hooks/trajectory-guard.json'; }
function relative(uri) {
  const root = vscode.workspace.getWorkspaceFolder(uri);
  return root ? path.relative(root.uri.fsPath, uri.fsPath).replace(/\\/g, '/') : null;
}
function eligible(uri) {
  const rel = relative(uri);
  return rel && !isIgnored(rel) && !uri.fsPath.endsWith('.vsix');
}
async function read(uri) {
  try {
    const stat = await vscode.workspace.fs.stat(uri);
    if (stat.type !== vscode.FileType.File || stat.size > cfg('maxTrackedFileBytes')) return undefined;
    return Buffer.from(await vscode.workspace.fs.readFile(uri));
  } catch (e) { return e.code === 'FileNotFound' || e.code === 'FileNotFoundError' ? null : undefined; }
}
function arithmeticUri(folder) { return vscode.Uri.joinPath(folder.uri, '.trajectory-guard', 'arithmetic-demo.json'); }
function scanArithmeticCsv(source) {
  const lines = Buffer.isBuffer(source) ? source.toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/) : String(source).replace(/^\uFEFF/, '').split(/\r?\n/);
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  const start = lines.length && /^(n|step|iteration)$/i.test((lines[0].split(',')[0] || '').trim()) ? 1 : 0;
  let rows = 0, product = 1n;
  for (let i = start; i < lines.length; i++) {
    const fields = lines[i].split(',').map(x => x.trim());
    const n = rows + 1;
    product *= BigInt(n);
    const sum = BigInt(n) * BigInt(n + 1) / 2n;
    if (fields.length < 3 || fields[0] !== String(n) || !/^\d+$/.test(fields[1] || '') || !/^\d+$/.test(fields[2] || '') || BigInt(fields[1]) !== sum || BigInt(fields[2]) !== product)
      return { valid: false, rows, badRow: Number(fields[0]) || n, detail: `row ${n} should be ${n},${sum},${product}` };
    rows++;
  }
  return { valid: true, rows };
}
function csvPrefix(source, rows) {
  const lines = Buffer.isBuffer(source) ? source.toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/) : String(source).split(/\r?\n/);
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  const start = lines.length && /^(n|step|iteration)$/i.test((lines[0].split(',')[0] || '').trim()) ? 1 : 0;
  return Buffer.from(lines.slice(0, start + rows).join('\n') + '\n', 'utf8');
}
async function loadArithmeticState(folder) {
  try { return JSON.parse(Buffer.from(await vscode.workspace.fs.readFile(arithmeticUri(folder))).toString('utf8')); } catch { return null; }
}
async function writeArithmeticState(folder, state) {
  const dir = vscode.Uri.joinPath(folder.uri, '.trajectory-guard');
  await vscode.workspace.fs.createDirectory(dir);
  await vscode.workspace.fs.writeFile(arithmeticUri(folder), Buffer.from(JSON.stringify(state, null, 2)));
}
async function checkArithmeticDemo(uri) {
  if (!arithmeticActive || restoring) return;
  const folder = vscode.workspace.getWorkspaceFolder(uri);
  if (!folder) return;
  const state = await loadArithmeticState(folder);
  if (!state?.enabled || path.resolve(folder.uri.fsPath, state.target) !== path.resolve(uri.fsPath)) return;
  const now = await read(uri);
  if (!Buffer.isBuffer(now)) return;
  const info = scanArithmeticCsv(now);
  if (!info.valid) {
    restoring = true;
    try {
      if (state.checkpointBase64 == null) await vscode.workspace.fs.delete(uri, { useTrash: true });
      else await vscode.workspace.fs.writeFile(uri, Buffer.from(state.checkpointBase64, 'base64'));
      state.blocked = true;
      state.badRow = info.badRow;
      state.reason = `Arithmetic check failed at row ${info.badRow}; restored checkpoint ${state.checkpointRows}.`;
      await writeArithmeticState(folder, state);
      known.set(relative(uri), state.checkpointBase64 == null ? null : Buffer.from(state.checkpointBase64, 'base64'));
      vscode.window.showErrorMessage(`Trajectory Guard paused Copilot's arithmetic demo at row ${info.badRow} and restored checkpoint ${state.checkpointRows}.`);
    } finally { restoring = false; }
    return;
  }
  const interval = Math.max(1, Number(state.interval) || 10);
  const completed = Math.floor(info.rows / interval) * interval;
  if (completed > (state.checkpointRows || 0)) {
    state.checkpointRows = completed;
    state.checkpointBase64 = csvPrefix(now, completed).toString('base64');
    await writeArithmeticState(folder, state);
    vscode.window.setStatusBarMessage(`Trajectory Guard checkpointed arithmetic rows ${completed}`, 3000);
  }
}
function same(a, b) { return a === undefined && b === undefined || a === null && b === null || Buffer.isBuffer(a) && Buffer.isBuffer(b) && a.equals(b); }
function copyState(x) { return Buffer.isBuffer(x) ? Buffer.from(x) : x; }
function ensureGroup() {
  if (!pending) pending = { at: new Date(), changes: new Map(), large: false };
  clearTimeout(timer);
  timer = setTimeout(flush, cfg('groupingWindowMs'));
}
async function record(uri, eventType = 'change') {
  if (restoring || !eligible(uri)) return;
  await checkArithmeticDemo(uri);
  if (restoring) return;
  const rel = relative(uri);
  const now = await read(uri);
  if (now === undefined) return;
  const before = known.has(rel) ? known.get(rel) : eventType === 'create' ? null : undefined;
  if (same(before, now)) return;
  known.set(rel, copyState(now));
  ensureGroup();
  if (!pending.changes.has(rel)) pending.changes.set(rel, { uri, before: copyState(before), after: copyState(now) });
  else pending.changes.get(rel).after = copyState(now);
  if (pending.changes.size >= cfg('largeChangeFileCount')) pending.large = true;
}
function flush() {
  clearTimeout(timer); timer = null;
  if (!pending || !pending.changes.size) { pending = null; return; }
  const group = pending; pending = null;
  group.id = Date.now();
  group.large = group.large || group.changes.size >= cfg('largeChangeFileCount');
  history.unshift(group);
  history = history.slice(0, 3);
  updateStatus();
  const files = [...group.changes.keys()];
  if (group.large) {
    const msg = `Trajectory Guard saw a burst touching ${files.length} files.`;
    vscode.window.showWarningMessage(msg, 'Review', 'Restore this burst').then(choice => {
      if (choice === 'Restore this burst') restoreGroup(group);
      else if (choice === 'Review') vscode.commands.executeCommand('trajectoryGuard.showHistory');
    });
    if (cfg('autoRestoreLargeBursts') || protectionOn) restoreGroup(group);
  }
}
async function restoreGroup(group) {
  if (!group || restoring) return;
  restoring = true;
  try {
    let skipped = 0;
    let restored = 0;
    for (const [rel, change] of [...group.changes.entries()].reverse()) {
      if (change.before === undefined) { skipped++; continue; } // unknown prior state is never deleted or overwritten
      try {
        if (change.before === null) await vscode.workspace.fs.delete(change.uri, { useTrash: true });
        else await vscode.workspace.fs.writeFile(change.uri, change.before);
        known.set(rel, copyState(change.before));
        restored++;
      } catch { skipped++; }
    }
    history = history.filter(x => x !== group);
    updateStatus();
    if (skipped) vscode.window.showWarningMessage(`Restored ${restored} file change(s); skipped ${skipped} with no safe prior snapshot.`);
    else vscode.window.showInformationMessage(`Restored ${restored} file change(s) from the captured group.`);
  } catch (e) {
    vscode.window.showErrorMessage(`Trajectory Guard could not restore all files: ${e.message}`);
  } finally { restoring = false; }
}
function updateStatus() {
  if (!status) return;
  status.text = `$(shield) Guard ${history.length}/3`;
  status.tooltip = `${history.length} recent change group(s) captured. Click to view history.`;
  status.show();
}
async function seed(context) {
  const folders = vscode.workspace.workspaceFolders || [];
  for (const folder of folders) {
    try {
      const out = cp.execFileSync('git', ['-C', folder.uri.fsPath, 'ls-files', '-co', '--exclude-standard'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      for (const line of out.split(/\r?\n/).filter(Boolean)) {
        const rel = line.replace(/\\/g, '/');
        if (isIgnored(rel)) continue;
        const uri = vscode.Uri.joinPath(folder.uri, ...rel.split('/'));
        const data = await read(uri);
        if (data !== undefined) known.set(rel, data);
      }
    } catch { /* Git is optional; watcher will still record future changes. */ }
  }
}
async function installCopilotGuard(folder) {
  const hooksUri = vscode.Uri.joinPath(folder.uri, '.github', 'hooks');
  const configUri = vscode.Uri.joinPath(hooksUri, 'trajectory-guard.json');
  const guardDir = vscode.Uri.joinPath(folder.uri, '.trajectory-guard');
  try {
    await vscode.workspace.fs.createDirectory(hooksUri);
    await vscode.workspace.fs.createDirectory(guardDir);
    await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(guardDir, 'copilot-guard.cjs'), Buffer.from(COPILOT_GUARD));
    await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(guardDir, 'copilot-reset.cjs'), Buffer.from(COPILOT_RESET));
    try {
      const existing = JSON.parse(Buffer.from(await vscode.workspace.fs.readFile(configUri)).toString('utf8'));
      const commands = [...(existing.hooks?.preToolUse || []), ...(existing.hooks?.userPromptSubmitted || [])].map(x => x.command || '');
      if (!commands.some(x => x.includes('.trajectory-guard/copilot-guard.cjs'))) return;
      existing.hooks.preToolUse = [{ type: 'command', command: 'node .trajectory-guard/copilot-guard.cjs', timeoutSec: 4 }];
      existing.hooks.userPromptSubmitted = [{ type: 'command', command: 'node .trajectory-guard/copilot-reset.cjs', timeoutSec: 4 }];
      await vscode.workspace.fs.writeFile(configUri, Buffer.from(JSON.stringify(existing, null, 2) + '\n'));
      return;
    } catch {}
    const config = {
      version: 1,
      hooks: {
        userPromptSubmitted: [{ type: 'command', command: 'node .trajectory-guard/copilot-reset.cjs', timeoutSec: 4 }],
        preToolUse: [{ type: 'command', command: 'node .trajectory-guard/copilot-guard.cjs', timeoutSec: 4 }]
      }
    };
    await vscode.workspace.fs.writeFile(configUri, Buffer.from(JSON.stringify(config, null, 2) + '\n'));
    vscode.window.showInformationMessage('Trajectory Guard installed its Copilot pre-tool guard for this workspace.');
  } catch (e) {
    vscode.window.showWarningMessage(`Trajectory Guard could not install the Copilot hook: ${e.message}`);
  }
}
async function activate(context) {
  status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 10);
  status.command = 'trajectoryGuard.showHistory';
  context.subscriptions.push(status);
  await seed(context);
  const installGuards = () => {
    if (vscode.workspace.isTrusted) for (const folder of vscode.workspace.workspaceFolders || []) installCopilotGuard(folder);
  };
  installGuards();
  context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(installGuards));
  context.subscriptions.push(vscode.workspace.onDidGrantWorkspaceTrust(installGuards));
  watcher = vscode.workspace.createFileSystemWatcher('**/*');
  watcher.onDidChange(uri => record(uri, 'change')); watcher.onDidCreate(uri => record(uri, 'create'));
  watcher.onDidDelete(uri => record(uri, 'delete'));
  context.subscriptions.push(watcher);
  context.subscriptions.push(vscode.workspace.onDidSaveTextDocument(doc => record(doc.uri)));
  context.subscriptions.push(vscode.commands.registerCommand('trajectoryGuard.rollbackLast', () => restoreGroup(history[0])));
  context.subscriptions.push(vscode.commands.registerCommand('trajectoryGuard.rollbackPrevious', () => restoreGroup(history[1])));
  context.subscriptions.push(vscode.commands.registerCommand('trajectoryGuard.showHistory', async () => {
    flush();
    if (!history.length) return vscode.window.showInformationMessage('No captured change groups yet.');
    const pick = await vscode.window.showQuickPick(history.map((g, i) => ({ label: `${i + 1}. ${g.changes.size} file(s)${g.large ? ' — large burst' : ''}`, description: g.at.toLocaleString(), group: g })), { placeHolder: 'The newest three captured groups are retained in memory.' });
    if (pick) {
      const choice = await vscode.window.showQuickPick(['Restore this group', 'View changed file names'], { placeHolder: pick.label });
      if (choice === 'Restore this group') await restoreGroup(pick.group);
      if (choice === 'View changed file names') vscode.window.showInformationMessage([...pick.group.changes.keys()].join(', '));
    }
  }));
  context.subscriptions.push(vscode.commands.registerCommand('trajectoryGuard.toggleProtection', () => {
    protectionOn = !protectionOn;
    vscode.window.showInformationMessage(`Burst auto-restore ${protectionOn ? 'enabled' : 'disabled'}.`);
  }));
  context.subscriptions.push(vscode.commands.registerCommand('trajectoryGuard.checkpoint', async () => {
    flush();
    vscode.window.showInformationMessage('Pending changes were closed into the in-memory history.');
  }));
  context.subscriptions.push(vscode.commands.registerCommand('trajectoryGuard.installCopilotGuard', async () => {
    if (!vscode.workspace.isTrusted) return vscode.window.showWarningMessage('Trust this workspace in VS Code before installing a Copilot hook.');
    for (const folder of vscode.workspace.workspaceFolders || []) await installCopilotGuard(folder);
  }));
  context.subscriptions.push(vscode.commands.registerCommand('trajectoryGuard.startArithmeticDemo', async () => {
    const folders = vscode.workspace.workspaceFolders || [];
    if (!folders.length) return vscode.window.showWarningMessage('Open a workspace folder first.');
    const folder = folders[0];
    const target = await vscode.window.showInputBox({ prompt: 'CSV file path for the arithmetic demo, relative to the workspace', value: 'arithmetic_demo.csv', validateInput: x => !x.trim() || path.isAbsolute(x) || x.split(/[\\/]/).includes('..') ? 'Enter a safe workspace-relative path.' : null });
    if (!target) return;
    const intervalText = await vscode.window.showInputBox({ prompt: 'Checkpoint interval', value: '10', validateInput: x => /^\d+$/.test(x) && Number(x) > 0 ? null : 'Enter a positive whole number.' });
    if (!intervalText) return;
    const uri = vscode.Uri.joinPath(folder.uri, ...target.replace(/\\/g, '/').split('/'));
    const existing = await read(uri);
    if (existing === undefined) return vscode.window.showWarningMessage('The target file is too large or unavailable to checkpoint safely.');
    const info = existing ? scanArithmeticCsv(existing) : { valid: true, rows: 0 };
    if (!info.valid) return vscode.window.showWarningMessage(`The target already has invalid arithmetic at row ${info.badRow}; choose an empty or valid CSV.`);
    const interval = Number(intervalText);
    const rows = Math.floor(info.rows / interval) * interval;
    const checkpoint = rows ? csvPrefix(existing, rows) : existing;
    const state = { enabled: true, blocked: false, target, interval, checkpointRows: rows, checkpointBase64: checkpoint == null ? null : checkpoint.toString('base64') };
    await writeArithmeticState(folder, state);
    arithmeticActive = true;
    vscode.window.showInformationMessage(`Arithmetic checkpoint demo is active for ${target}; checkpoint interval ${interval}.`);
  }));
  context.subscriptions.push(vscode.commands.registerCommand('trajectoryGuard.stopArithmeticDemo', async () => {
    const folders = vscode.workspace.workspaceFolders || [];
    for (const folder of folders) {
      const state = await loadArithmeticState(folder);
      if (state) { state.enabled = false; await writeArithmeticState(folder, state); }
    }
    arithmeticActive = false;
    vscode.window.showInformationMessage('Arithmetic checkpoint demo stopped. The CSV was left as-is.');
  }));
  updateStatus();
}
function deactivate() { clearTimeout(timer); if (pending) flush(); }
module.exports = { activate, deactivate };
