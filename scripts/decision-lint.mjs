#!/usr/bin/env node
/**
 * scripts/decision-lint.mjs — 决策记录的文件级检查（写作时用）
 *
 * 规则唯一来源在 `engine/decision-rules.mjs`；这里只负责读文件、跑规则、给退出码。
 * 同一份规则也会被体检入口复用——两处不合写第二份。
 *
 * 用法：
 *   node scripts/decision-lint.mjs <文件.md>        单文件：有问题退出码 1
 *   node scripts/decision-lint.mjs <用例目录>        用例模式：pass-* 应通过、fail-* 应被拦
 */
import fs from "node:fs";
import path from "node:path";
import { checkDecisionNote } from "../engine/decision-rules.mjs";

function lintFile(file) {
  return checkDecisionNote(fs.readFileSync(file, "utf8"));
}

function main() {
  const target = process.argv[2];
  if (!target) {
    process.stderr.write("用法：node scripts/decision-lint.mjs <文件.md | 用例目录>\n");
    process.exit(2);
  }
  const abs = path.resolve(target);
  if (!fs.existsSync(abs)) {
    process.stderr.write(`找不到：${abs}\n`);
    process.exit(2);
  }

  if (fs.statSync(abs).isDirectory()) {
    const files = fs.readdirSync(abs).filter(f => f.endsWith(".md")).sort();
    let bad = 0;
    for (const f of files) {
      const issues = lintFile(path.join(abs, f));
      const expectFail = f.startsWith("fail-");
      const ok = expectFail ? issues.length > 0 : issues.length === 0;
      if (!ok) bad += 1;
      console.log(`${ok ? "✓" : "✗"} ${f}（${issues.length} 个问题${expectFail ? "，预期被拦" : ""}）`);
      if (!ok) for (const i of issues) console.log(`    ${i.rule} ${i.message}`);
    }
    console.log(`\n用例 ${files.length} 个：符合预期 ${files.length - bad}，不符 ${bad}`);
    process.exit(bad ? 1 : 0);
  }

  const issues = lintFile(abs);
  for (const i of issues) console.log(`${i.rule} ${i.message}`);
  console.log(issues.length ? `\n${issues.length} 个问题` : "无问题");
  process.exit(issues.length ? 1 : 0);
}

const invoked = process.argv[1] && process.argv[1].replace(/\\/g, "/").endsWith("scripts/decision-lint.mjs");
if (invoked) main();
