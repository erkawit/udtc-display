// สร้างไฟล์ public/assets/site.css (Tailwind ที่คอมไพล์ไว้ล่วงหน้า) สำหรับหน้าเว็บเผยแพร่และหน้าแรก
// แทนการโหลด Tailwind CDN ในเบราว์เซอร์ผู้เข้าชม ซึ่งทำให้หน้าเว็บแสดงช้า
// ใช้งาน: node scripts/build-site-css.mjs [path-to-tailwindcss-package]
// ต้องมีแพ็กเกจ tailwindcss v4 (npm i -D tailwindcss) — รันเมื่อแก้คลาสในเทมเพลตของ server.js
import fs from 'fs';
import path from 'path';
import { pathToFileURL, fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TW = path.resolve(process.argv[2] || path.join(ROOT, 'node_modules', 'tailwindcss'));
const { compile } = await import(pathToFileURL(path.join(TW, 'dist', 'lib.mjs')).href);

// ปรับให้ใกล้เคียง Tailwind v3 ที่เคยใช้ผ่าน CDN
const INPUT = `@import "tailwindcss";
@theme {
  --font-sans: Sarabun, system-ui, sans-serif;
  --shadow-sm: 0 1px 2px 0 rgb(0 0 0 / 0.05);
  --shadow: 0 1px 3px 0 rgb(0 0 0 / 0.1), 0 1px 2px -1px rgb(0 0 0 / 0.1);
}
@layer base {
  *, ::after, ::before, ::backdrop, ::file-selector-button { border-color: var(--color-gray-200, currentColor); }
  button:not(:disabled), [role="button"]:not(:disabled) { cursor: pointer; }
}
@utility flex-shrink-0 { flex-shrink: 0; }
@utility flex-grow { flex-grow: 1; }
@utility shadow { box-shadow: var(--shadow); }
`;
const load = async (id, base) => {
  const file = id === 'tailwindcss' ? 'index.css' : id.replace(/^tailwindcss\//, '');
  return { path: path.join(TW, file), base: TW, content: fs.readFileSync(path.join(TW, file), 'utf8') };
};
const compiler = await compile(INPUT, { base: TW, loadStylesheet: load });

// ดึงคำที่อาจเป็นคลาสจากเทมเพลต (คำที่ไม่ใช่คลาสจะถูก Tailwind ข้ามไปเอง)
const SRC = ['server.js', 'public/assets/ub-render.js'];
const cand = new Set();
for (const f of SRC) {
  const txt = fs.readFileSync(path.join(ROOT, f), 'utf8');
  for (const t of txt.split(/[\s"'`<>{}\\;]+|\$\{/)) if (t && t.length < 80 && /^[!-]?[a-z@][\w:\-\[\]\/.#%(),]*$/i.test(t)) cand.add(t.replace(/[,]+$/, ''));
}
const css = compiler.build([...cand]);
const out = path.join(ROOT, 'public', 'assets', 'site.css');
fs.writeFileSync(out, `/* สร้างจาก scripts/build-site-css.mjs — อย่าแก้ไขไฟล์นี้โดยตรง */\n${css}`);
console.log(`site.css ${(fs.statSync(out).size / 1024).toFixed(1)} KB จาก ${cand.size} คำ`);
