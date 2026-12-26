// Run from this directory with Sculta on PATH. Project the actual mesh into an isometric SVG.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const temp = mkdtempSync(join(tmpdir(), 'workflow-art-'));
const file = join(temp, 'workflow.obj');
let mesh;
try {
  execFileSync('sculta', ['eval','--strict','--scene','--out',file,'workflow.sculta']);
  mesh = readFileSync(file, 'utf8');
} finally {
  rmSync(temp, {recursive:true, force:true});
}
const vertices = [null], parts = {};
let current;
for (const line of mesh.trim().split('\n')) {
  const [kind, ...values] = line.split(/\s+/);
  if (kind === 'o') current = parts[values[0]] = [];
  if (kind === 'v') vertices.push(values.map(Number));
  if (kind === 'f') current.push(values.map(id => vertices[Number(id)]));
}

const out = [`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 292" role="img" aria-labelledby="title">
<title id="title">A task becomes parallel investigations, verified findings and one answer</title>
<defs>
<pattern id="dots" width="20" height="20" patternUnits="userSpaceOnUse"><circle cx="10" cy="10" r="1" fill="#263243"/></pattern>
<linearGradient id="top" x2="0.9" y2="1"><stop stop-color="#e9fff9"/><stop offset="1" stop-color="#6cdbbe"/></linearGradient>
<linearGradient id="ice" x2="0.8" y2="1"><stop stop-color="#edf4ff"/><stop offset="1" stop-color="#9bb5db"/></linearGradient>
</defs>
<rect width="1200" height="292" rx="18" fill="#0d151f"/><rect width="1200" height="198" rx="18" fill="url(#dots)"/>`];
const project = ([x,y,z]) => [+(29*(x+y)).toFixed(1), +(14*(x-y)-34*z).toFixed(1)];
function solid(name, mint) {
  for (const face of parts[name]) {
    const pts = face.map(project);
    const [a,b,c] = pts;
    if ((b[0]-a[0])*(c[1]-a[1]) >= (c[0]-a[0])*(b[1]-a[1])) continue;
    const top = face.length > 4;
    const left = a[1] < b[1];
    const fill = top ? (mint ? 'url(#top)' : 'url(#ice)') :
      mint ? (left ? '#27927e' : '#17645f') : (left ? '#6584ad' : '#344e73');
    out.push(`<polygon points="${pts.join(' ')}" fill="${fill}" stroke="${top ? '#efffff' : fill}" stroke-width=".85"/>`);
  }
}
for (const x of [300,600,900]) out.push(`<path transform="translate(${x},108)" d="M-28 0H27m-8 -7 8 7-8 7" stroke="#778b9e" stroke-width="2" fill="none"/>`);
const stages = [
  ['Plan','Split the task','plan_base plan_mid plan_top',137],
  ['Investigate','Run agents in parallel','worker_left worker_right worker_front',111],
  ['Verify','Check the evidence','verify_base verify_top',131],
  ['Synthesize','Return one answer','report',108],
];
stages.forEach(([title,caption,names,y],i) => {
  out.push(`<g transform="translate(${150+i*300},0)">`);
  out.push(`<g transform="translate(0,${y}) scale(${i === 1 ? .82 : 1})">`);
  for (const name of names.split(' ')) solid(name,i%2 || name === 'plan_top' || name === 'verify_top');
  const markings = ['M-35 -56l19 9-19 9M-5 -40l19 9','M-72 -32h0M72 -32h0M0 3h0','M-33 -47l23 13 43-25','M-48 -14l54-26M-23 -2l54-26M2 10l34-16'];
  out.push(`<path d="${markings[i]}" stroke="#15433f" fill="none" stroke-width="${i===1?13:6}" stroke-linecap="round" stroke-linejoin="round"/></g>
  <g text-anchor="middle" font-family="DejaVu Sans, sans-serif"><text y="230" fill="#eff6ff" font-size="25" font-weight="bold">${title}</text><text y="263" fill="#aec0d3" font-size="18">${caption}</text></g></g>`);
});
writeFileSync('pipeline.svg',out.join('\n')+'\n</svg>\n');
