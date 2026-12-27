// Build from the compiled packages. The Linux image only needs Node and this JS.
import { build } from 'esbuild';
import { mkdirSync, copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
const out = 'dist/knowledge';
mkdirSync(out, {recursive: true});
await build({entryPoints:['packages/cli/dist/knowledge.js'], platform:'node', bundle:true,
  target:'node24', format:'cjs', outfile:join(out,'knowledge.cjs')});
for (const file of ['Dockerfile','compose.yaml']) copyFileSync(join('scripts/knowledge',file),join(out,file));
mkdirSync(join(out,'public'),{recursive:true});
const assets = ['exchange.html','exchange.css','exchange.js','session.js','reader.css','reader.js','index.html','style.css','review.js'];
for (const name of assets) copyFileSync(join('packages/cli/knowledge-ui',name),join(out,'public',name));
const project = createRequire(resolve('packages/cli/package.json'));
copyFileSync(project.resolve('marked'), join(out,'public','marked.js'));
copyFileSync('packages/core/dist/knowledge/secrets.js', join(out,'public','screen.js'));
assets.push('marked.js','screen.js');
const hash = createHash('sha256');
for (const name of ['Dockerfile','compose.yaml','knowledge.cjs',...assets.map(n => 'public/' + n)]) hash.update(readFileSync(join(out,name)));
writeFileSync(join(out,'.env'), 'KNOWLEDGE_RELEASE=' + hash.digest('hex').slice(0,16) + '\n');
