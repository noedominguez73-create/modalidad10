// Mete los archivos de client/dist dentro de worker/pagina.generated.js para que
// el Worker sirva la página sin el paso de "subida de assets" de Cloudflare.
import { readdirSync, readFileSync, statSync, writeFileSync } from 'fs';
import { join, relative, extname, dirname } from 'path';
import { fileURLToPath } from 'url';

const raiz = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(raiz, 'client', 'dist');
const salida = join(raiz, 'worker', 'pagina.generated.js');

const TIPOS = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2'
};

function archivos(dir) {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? archivos(p) : [p];
  });
}

const entradas = archivos(dist).map((p) => {
  const ruta = '/' + relative(dist, p).split('\\').join('/');
  const tipo = TIPOS[extname(p).toLowerCase()] || 'application/octet-stream';
  return [ruta, { tipo, b64: readFileSync(p).toString('base64') }];
});

if (!entradas.some(([r]) => r === '/index.html')) {
  throw new Error('No existe client/dist/index.html: corre primero el build del cliente');
}

writeFileSync(
  salida,
  '// Archivo generado por scripts/embeber-pagina.mjs. No editar a mano.\n' +
    `export default ${JSON.stringify(Object.fromEntries(entradas))};\n`
);
console.log(`Página embebida: ${entradas.length} archivos -> worker/pagina.generated.js`);
