import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { compareVersion } from '../lib/service.js';

// 复活门禁（2026-10-15）：Task 5 起，OS 级服务注册一律投递厂商受管服务，
// 运营者**不得**再自写 plist/unit。旧渲染器还内嵌了本轮迁移要消灭的反模式
// （launchd KeepAlive=true / systemd Restart=always——连 exit 0 终态都重启 → 无界风暴）。
// 本门禁机械拦回退，不依赖人记得。
test('复活门禁：运营者源码不得再出现 plist/unit 渲染或「连终态也重启」的形态', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const libDir = join(here, '..', 'lib');
  const files = readdirSync(libDir).filter((n) => n.endsWith('.js'));
  assert.ok(files.length > 0, `lib 目录为空？${libDir}`);
  const offenders = [];
  for (const f of files) {
    const src = readFileSync(join(libDir, f), 'utf8');
    // 去掉注释再判——历史注记里会出现这些词
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    if (/renderLaunchdPlist|renderSystemdUnit/.test(code)) offenders.push(`${f}: 渲染器复活`);
    if (/KeepAlive\s*>\s*<true|<key>KeepAlive<\/key>\s*<true\/>/.test(code)) offenders.push(`${f}: launchd KeepAlive=true 形态复活`);
    if (/Restart\s*=\s*always/.test(code)) offenders.push(`${f}: systemd Restart=always 形态复活`);
  }
  assert.deepEqual(offenders, [], `运营者不得自造 OS 注册（应投递厂商 service 动词）：\n${offenders.join('\n')}`);
});

test('compareVersion： semver 三元组比较', () => {
  assert.equal(compareVersion('0.5.3', '0.5.3'), 0);
  assert.equal(compareVersion('0.5.4', '0.5.3'), 1);
  assert.equal(compareVersion('0.5.3', '0.5.4'), -1);
  assert.equal(compareVersion('0.10.0', '0.9.9'), 1);
});
