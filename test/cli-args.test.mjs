/**
 * cli-args.test.mjs —— 参数解析必须把「不认识的开关」交出来。
 *
 * 背景：0.6 删掉了 `--cells` / `--sheets` / `--need`，但教程和用户脚本里还留着老写法。
 * 解析器照收不误、谁都不看，于是 `--cells 9` 静默变成「参数没生效」，用户只会觉得
 * 「格子数怎么不受控」。这里钉住 `$unknown`，让 CLI 能当场喊一声。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { args } from '../bin/_args.mjs';

const DEFAULTS = { frames: 0, strategy: null, 'dry-run': false };
const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

test('args: 认识的长在 defaults 上，不进 $unknown', () => {
  const o = args(['a.mp4', '--frames', '16', '--dry-run'], DEFAULTS);
  assert.deepEqual(o._, ['a.mp4']);
  assert.equal(o.frames, '16');
  assert.equal(o['dry-run'], true);
  assert.deepEqual(o.$unknown, []);
});

test('args: 0.6 已删的 --cells 要被记下来', () => {
  const o = args(['a.mp4', '--cells', '9'], DEFAULTS);
  assert.deepEqual(o.$unknown, ['cells']);
  // 照收但不该被任何下游当真：值还在，只是没人读
  assert.equal(o.cells, '9');
});

test('args: 多个未知开关全部列出，裸参不影响判断', () => {
  const o = args(['--cells', '9', 'a.mp4', '--need', '5', '--frames', '16'], DEFAULTS);
  assert.deepEqual(o.$unknown, ['cells', 'need']);
  assert.deepEqual(o._, ['a.mp4']);
});

test('args: 带 = 的写法不在支持范围内（会当成值），至少不能崩', () => {
  const o = args(['--frames=16'], DEFAULTS);
  assert.deepEqual(o.$unknown, ['frames=16']);
});

/**
 * P1 的护栏：`hotwords` 必须写在 bin/storyboard.mjs 的默认值表里。
 * 少了这一格 → `_args.mjs:15` 把它归到 $unknown → 每条命令都多打一行
 * "[warn] 未识别的参数：--hotwords（已忽略）"，明明生效了却让人以为被丢了。
 *
 * 用真 CLI 跑（输入故意不存在，只要它走到 probe 就说明参数层通了）：
 * 断言的是"没有假警告"，不是"跑成功"。
 */
test('args: 真 CLI 认得 --hotwords（不再假警告），已删的 --cells 照旧报警', () => {
  const base = [join(REPO_ROOT, 'bin', 'storyboard.mjs'), 'missing-input.mp4', '--dry-run'];
  const ok = spawnSync(process.execPath, [...base, '--hotwords', '沧野 苍野'], { encoding: 'utf8' });
  assert.doesNotMatch(ok.stderr, /未识别的参数/, ok.stderr);

  const bad = spawnSync(process.execPath, [...base, '--cells', '9'], { encoding: 'utf8' });
  assert.match(bad.stderr, /未识别的参数：--cells/, bad.stderr);
});

/**
 * 裸写 `--hotwords`（后面没有值）会被 `_args.mjs` 解析成 `true`，`cliHotwords()` 当"没给"处理
 * → 静默回落 asr.json。用户看到的是"我明明写了热词，怎么还是听错" —— 必须当场说一句。
 */
test('args: 裸写 --hotwords 要警告，给了值就不警告', () => {
  const base = [join(REPO_ROOT, 'bin', 'storyboard.mjs'), 'missing-input.mp4', '--dry-run'];
  const bare = spawnSync(process.execPath, [...base, '--hotwords'], { encoding: 'utf8' });
  assert.match(bare.stderr, /\[warn\] --hotwords 需要一个空格分隔的词表/, bare.stderr);

  // 只给空白也算"没给有效值"
  const blank = spawnSync(process.execPath, [...base, '--hotwords', '   '], { encoding: 'utf8' });
  assert.match(blank.stderr, /\[warn\] --hotwords 需要一个空格分隔的词表/, blank.stderr);

  // 给了真值：一个字都不该警告
  const withValue = spawnSync(process.execPath, [...base, '--hotwords', '沧野 苍野'], { encoding: 'utf8' });
  assert.doesNotMatch(withValue.stderr, /\[warn\] --hotwords/, withValue.stderr);
});
