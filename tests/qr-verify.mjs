// Verifies dist/qr-code.js against a reference encoder (python `qrcode`), module by module.
// Any mismatch means a phone camera would read something different, so this is the only
// acceptable proof that the hand-written encoder is correct.
//
// Usage: node tests/qr-verify.mjs
import { spawnSync } from 'node:child_process';
import { encodeQr, pickVersion } from '../app/dist/qr-code.js';

const PY = String.raw`
import json, sys
import qrcode
from qrcode.util import QRData, MODE_8BIT_BYTE

tasks = json.loads(sys.stdin.read())
out = []
for t in tasks:
    qr = qrcode.QRCode(version=t['version'], error_correction=qrcode.constants.ERROR_CORRECT_L,
                       box_size=1, border=0, mask_pattern=t['mask'])
    qr.add_data(QRData(t['text'], mode=MODE_8BIT_BYTE), optimize=0)
    qr.make(fit=False)
    out.append([[1 if cell else 0 for cell in row] for row in qr.get_matrix()])
json.dump(out, sys.stdout)
`;

// One payload per version, each sized to the byte capacity of that version at level L.
const CAPACITY = { 1: 17, 2: 32, 3: 53, 4: 76, 5: 104 };
const tasks = [];
for (const [version, capacity] of Object.entries(CAPACITY)) {
  const head = `https://relay.example.com/#c=`;
  const text = (head + 'A'.repeat(capacity)).slice(0, Number(capacity));
  if (pickVersion(text) !== Number(version)) throw new Error(`payload for v${version} does not select that version`);
  for (let mask = 0; mask < 8; mask++) tasks.push({ version: Number(version), mask, text });
}

const run = spawnSync('python', ['-c', PY], { input: JSON.stringify(tasks), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
if (run.status !== 0) {
  console.error(run.stderr || 'python failed');
  process.exit(1);
}
const reference = JSON.parse(run.stdout);

const problems = [];
tasks.forEach((task, index) => {
  const mine = encodeQr(task.text, { version: task.version, mask: task.mask });
  const theirs = reference[index];
  if (mine.size !== theirs.length) {
    problems.push(`v${task.version} mask ${task.mask}: size ${mine.size} != ${theirs.length}`);
    return;
  }
  for (let y = 0; y < mine.size; y++) {
    for (let x = 0; x < mine.size; x++) {
      if (mine.modules[y][x] !== (theirs[y][x] === 1)) {
        problems.push(`v${task.version} mask ${task.mask}: mismatch at x=${x} y=${y}`);
        return;
      }
    }
  }
});

console.log(`${tasks.length - problems.length}/${tasks.length} matrices match the reference encoder`);
for (const problem of problems.slice(0, 12)) console.log(`  ${problem}`);
if (problems.length) process.exit(1);
