const fs = require('node:fs');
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
  state.paths = [...next];
  fs.writeFileSync(stateFile, JSON.stringify(state));
}
output({});
