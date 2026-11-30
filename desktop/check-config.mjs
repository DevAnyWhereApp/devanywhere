#!/usr/bin/env node
// desktop/check-config.mjs — 公开仓桌面配置卫生门禁。
//
// 断言 tauri 配置面的仓内副本不携带任何运营值（BOUNDARY.md §4 签名分离的执法者）：
//   1) updater.endpoints 与 updater.pubkey 为构建期注入占位形态（空数组/空串）；
//   2) 无商业签名身份（signingIdentity 不在场）；
//   3) 全 src-tauri 追踪面无清洗模式命中（生产域/桶域/签名身份/私钥块…）；
//   4) 版本列车与包名钉版（防漂移）。
//
// 各通道真实值由构建期注入：OSS 通道见 .github/workflows/oss-release.yml，
// 商业通道由私有发布链注入同一份 conf 的同名字段。缺省构建（本地裸跑）得到
// 无 updater 值的壳——这是设计内形态，不是配置事故。

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const DESKTOP = join(fileURLToPath(new URL('.', import.meta.url)), '.');
const SRC_TAURI = join(DESKTOP, 'src-tauri');

const failures = [];
const fail = (msg) => failures.push(msg);

// ---- 1+2+4: conf 结构断言 -----------------------------------------------------
const confPath = join(SRC_TAURI, 'tauri.conf.json');
let conf;
try {
  conf = JSON.parse(readFileSync(confPath, 'utf8'));
} catch (e) {
  console.error(`CHECK_CONFIG_FAIL: ${relative(DESKTOP, confPath)} unreadable: ${e.message}`);
  process.exit(1);
}

const endpoints = conf?.plugins?.updater?.endpoints;
if (!Array.isArray(endpoints) || endpoints.length !== 0) {
  fail(`plugins.updater.endpoints 必须是构建期注入占位（[]）；仓内不得携带端点值，现值 ${JSON.stringify(endpoints)}`);
}
const pubkey = conf?.plugins?.updater?.pubkey;
if (pubkey !== '') {
  fail(`plugins.updater.pubkey 必须是构建期注入占位（""）；仓内不得携带公钥值`);
}
const signingIdentity = conf?.bundle?.macOS?.signingIdentity;
if (signingIdentity !== undefined && signingIdentity !== '') {
  fail(`bundle.macOS.signingIdentity 不得在仓内携带（商业签名身份走构建期注入）；现值存在且非空`);
}
if (conf?.bundle?.createUpdaterArtifacts !== true) {
  fail('bundle.createUpdaterArtifacts 必须保持 true（updater 产物链不变量）');
}
if (!/^2\.1\.\d+$/.test(String(conf?.version ?? ''))) {
  fail(`version 必须在 2.1.x 版本列车上；现值 ${JSON.stringify(conf?.version)}`);
}

// ---- Cargo.toml 包名钉版 -------------------------------------------------------
const cargoText = readFileSync(join(SRC_TAURI, 'Cargo.toml'), 'utf8');
const nameMatch = cargoText.match(/^\s*name\s*=\s*"([^"]+)"/m);
if (!nameMatch || nameMatch[1] !== 'devanywhere-desktop') {
  fail(`Cargo.toml package name 必须为 devanywhere-desktop；现值 ${nameMatch ? nameMatch[1] : '(缺)'}`);
}

// ---- 3: src-tauri 追踪面清洗扫描 ------------------------------------------------
const SCRUB = [
  [/devanywhere\.cn/i, '生产官网域（conf 面禁带；README/docs 指针面例外，此处只扫 src-tauri）'],
  [/myqcloud\.com/i, 'COS 桶域'],
  [/cos\.ap-[a-z-]+\./i, 'COS 地域端点形态'],
  [/tanpinclub/i, '商业签名身份（品牌）'],
  [/FG45RSLQ2M/i, '商业签名 Team ID'],
  [/BEGIN [A-Z ]*PRIVATE KEY/, '私钥块'],
  [/npm\.pkg\.github\.com/i, '私有 npm registry'],
  [/ai-baymax/i, '私有 org scope'],
  [/supabase\.co/i, 'Supabase 项目实例域'],
  [/\bdva-[a-z0-9]/i, '机器别名'],
];
// IPv4 单列：回环 / 0.0.0.0 / RFC-5737 文档示例段豁免，其余字面量一律红。
const IPV4 = /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g;
const IPV4_EXEMPT = /^(?:127\.|0\.0\.0\.0$|192\.0\.2\.|198\.51\.100\.|203\.0\.113\.)/;

const TEXT_EXT = new Set(['.rs', '.toml', '.json', '.nsh', '.html', '.txt', '.js', '.sig', '.md']);
function walk(dir) {
  let out = [];
  for (const name of readdirSync(dir)) {
    if (name === 'target' || name === '.git') continue; // 本地构建产物不入追踪面
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) out = out.concat(walk(p));
    else if (TEXT_EXT.has(extname(name))) out.push(p);
  }
  return out;
}
for (const file of walk(SRC_TAURI)) {
  const text = readFileSync(file, 'utf8');
  const rel = relative(DESKTOP, file);
  for (const [re, why] of SCRUB) {
    const m = text.match(re);
    if (m) fail(`${rel}: 清洗模式命中（${why}）→ ${JSON.stringify(m[0].slice(0, 40))}`);
  }
  for (const m of text.matchAll(IPV4)) {
    if (!IPV4_EXEMPT.test(m[0])) {
      fail(`${rel}: 非豁免 IPv4 字面量（生产/机队 IP 一律参数化；文档示例请用 RFC-5737 段）→ ${m[0]}`);
      break; // 每文件报一次即可，防刷屏
    }
  }
}

// ---- verdict -------------------------------------------------------------------
if (failures.length) {
  console.error(`CHECK_CONFIG_FAIL (${failures.length}):`);
  for (const f of failures) console.error('  - ' + f);
  process.exit(1);
}
console.log('CHECK_CONFIG_OK: src-tauri 配置面为注入占位形态，零清洗模式命中，钉版不变量在位');
