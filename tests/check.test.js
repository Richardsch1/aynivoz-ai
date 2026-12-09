import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, rm, rmdir, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const prefix = 'aynivoz-check-test-';
const environment = { ...process.env };
const gitRedirects = new Set(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE']);
for (const key of Object.keys(environment)) if (gitRedirects.has(key.toUpperCase())) delete environment[key];
// This synthetic marker would fail the content scan if a private fixture were read.
const privateValue = ['BEGIN', 'DATOS REALES'].join(' ') + ': TEST_ONLY_FIXTURE';

async function copyMinimalProject(root) {
  await mkdir(path.join(root, 'scripts'), { recursive: true });
  await mkdir(path.join(root, 'public'), { recursive: true });
  for (const file of ['scripts/check.js', 'public/catalog.js', '.gitignore']) {
    await copyFile(path.join(projectRoot, file), path.join(root, file));
  }
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ type: 'module' }));
  await writeFile(path.join(root, 'public/app.js'), 'export const testOnly = true;\n');
}

function git(root, args) {
  const result = spawnSync('git', args, { cwd: root, env: environment, encoding: 'utf8', windowsHide: true, timeout: 10000 });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

async function fixture(t, initializeGit = true) {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(async () => {
    const target = path.resolve(root);
    const relative = path.relative(path.resolve(os.tmpdir()), target);
    assert.ok(relative.startsWith(prefix) && !relative.includes(path.sep) && !path.isAbsolute(relative));
    await rm(target, { recursive: true, force: true });
  });
  await copyMinimalProject(root);
  if (initializeGit) {
    git(root, ['init', '--quiet']);
    git(root, ['config', 'core.ignorecase', 'false']);
  }
  return root;
}

function check(root, extraEnvironment = {}) {
  return spawnSync(process.execPath, ['scripts/check.js'], {
    cwd: root, env: { ...environment, ...extraEnvironment }, encoding: 'utf8', windowsHide: true, timeout: 15000,
  });
}

test('check permite el entorno local ignorado y las plantillas versionadas sin leer el archivo privado', async t => {
  const root = await fixture(t);
  await writeFile(path.join(root, '.env'), privateValue);
  await writeFile(path.join(root, '.env.example'), 'TEST_ONLY_TEMPLATE=placeholder\n');
  await mkdir(path.join(root, 'zona ficticia'));
  await writeFile(path.join(root, 'zona ficticia/.env.example'), 'TEST_ONLY_TEMPLATE=placeholder\n');
  git(root, ['add', '--', '.env.example', 'zona ficticia/.env.example']);
  assert.equal(git(root, ['check-ignore', '.env']).trim(), '.env');
  const result = check(root);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Verificados/u);
  assert.ok(!(result.stdout + result.stderr).includes(privateValue));
});

test('check rechaza entornos privados del índice incluso si ya no están en disco y no copia su contenido', async t => {
  const root = await fixture(t);
  for (const [file, removeFromDisk] of [['.env', false], ['zona ficticia/.env', true], ['zona ficticia/.env.production', true]]) {
    const full = path.join(root, file);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, privateValue);
    git(root, ['add', '--force', '--', file]);
    if (removeFromDisk) await unlink(full);
    const result = check(root);
    const output = result.stdout + result.stderr;
    assert.notEqual(result.status, 0, file);
    assert.match(output, /No incluyas archivos de entorno privados/u);
    assert.ok(!output.includes(privateValue));
    git(root, ['rm', '--cached', '--force', '--', file]);
  }
  const clean = await fixture(t);
  git(clean, ['add', '--', 'package.json']);
  git(root, ['add', '--force', '--', '.env']);
  await unlink(path.join(root, '.env'));
  const redirected = check(root, {
    GIT_DIR: path.join(clean, '.git'), GIT_WORK_TREE: clean,
    GIT_COMMON_DIR: path.join(clean, '.git'), GIT_INDEX_FILE: path.join(clean, '.git/index'),
  });
  assert.notEqual(redirected.status, 0, 'comprueba el índice propio aunque el entorno apunte a otro limpio');
  assert.match(redirected.stdout + redirected.stderr, /No incluyas archivos de entorno privados/u);
  assert.ok(!(redirected.stdout + redirected.stderr).includes(privateValue));
});

test('check de una copia sin metadatos propios avisa y no hereda el índice del repositorio padre', async t => {
  const parent = await fixture(t);
  const root = path.join(parent, 'copia-zip');
  await copyMinimalProject(root);
  await writeFile(path.join(root, '.env'), privateValue);
  git(parent, ['add', '--force', '--', 'copia-zip/.env']);
  assert.equal(git(parent, ['ls-files', '--', 'copia-zip/.env']).trim(), 'copia-zip/.env');
  const result = check(root);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout + result.stderr, /No se comprobó el índice de Git: esta copia no contiene metadatos propios\./u);
  assert.ok(!(result.stdout + result.stderr).includes(privateValue));
});

test('check falla con metadatos Git propios inválidos sin exponer el diagnóstico interno', async t => {
  const parent = await fixture(t);
  for (const kind of ['directory', 'gitfile']) {
    const root = path.join(parent, kind);
    await copyMinimalProject(root);
    const marker = 'TEST_ONLY_PRIVATE_GIT_DETAIL';
    if (kind === 'directory') await mkdir(path.join(root, '.git'));
    else await writeFile(path.join(root, '.git'), `gitdir: ./${marker}\n`);
    const result = check(root);
    const output = result.stdout + result.stderr;
    assert.notEqual(result.status, 0, kind);
    assert.match(output, /No se pudo comprobar el índice de Git\./u);
    assert.ok(!output.includes(marker));
    assert.ok(!output.includes('fatal:'));
  }
});

test('check usa un Gitfile válido para permitir el entorno local y rechazarlo si queda en el índice', async t => {
  const parent = await fixture(t, false);
  const root = path.join(parent, 'proyecto');
  await copyMinimalProject(root);
  git(root, ['init', '--quiet', '--separate-git-dir', path.join(parent, 'metadata')]);
  assert.equal((await stat(path.join(root, '.git'))).isFile(), true);
  await writeFile(path.join(root, '.env'), privateValue);
  assert.equal(git(root, ['check-ignore', '.env']).trim(), '.env');
  const local = check(root);
  assert.equal(local.status, 0, local.stderr);
  git(root, ['add', '--force', '--', '.env']);
  await unlink(path.join(root, '.env'));
  const tracked = check(root);
  assert.notEqual(tracked.status, 0);
  assert.match(tracked.stdout + tracked.stderr, /No incluyas archivos de entorno privados/u);
  assert.ok(!(tracked.stdout + tracked.stderr).includes(privateValue));
});

test('check permite el entorno local con mayúsculas sin leerlo y Git lo mantiene ignorado', async t => {
  const root = await fixture(t);
  for (const file of ['.ENV', '.eNv']) {
    await writeFile(path.join(root, file), privateValue);
    const result = check(root);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(git(root, ['check-ignore', '--', file]).trim(), file);
    assert.ok(!(result.stdout + result.stderr).includes(privateValue));
    await unlink(path.join(root, file));
  }
});

test('check rechaza variantes privadas con mayúsculas en el índice aunque falten en disco', async t => {
  const root = await fixture(t);
  for (const file of ['.ENV', '.eNv.Production', 'zona ficticia/.EnV', 'zona ficticia/.ENV.EXAMPLE', '.env.EXAMPLE', 'zona ficticia/.EnV/config.txt']) {
    const full = path.join(root, file);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, privateValue);
    git(root, ['add', '--force', '--', file]);
    await unlink(full);
    if (file.endsWith('/config.txt')) await rmdir(path.dirname(full));
    const result = check(root);
    const output = result.stdout + result.stderr;
    assert.notEqual(result.status, 0, file);
    assert.match(output, /No incluyas archivos de entorno privados/u);
    assert.ok(!output.includes(privateValue));
    git(root, ['rm', '--cached', '--force', '--', file]);
  }
});

test('check rechaza variantes mixtas en disco por su nombre y sigue examinando la plantilla exacta', async t => {
  const root = await fixture(t);
  for (const file of ['.eNv.Production', 'zona ficticia/.ENV.EXAMPLE', '.env.EXAMPLE']) {
    const full = path.join(root, file);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, privateValue);
    const result = check(root);
    const output = result.stdout + result.stderr;
    assert.notEqual(result.status, 0, file);
    assert.match(output, /No incluyas archivos de entorno privados/u);
    assert.ok(!output.includes(privateValue));
    await unlink(full);
  }
  for (const directory of ['.env', '.ENV', '.eNv.Production', 'zona ficticia/.ENV.EXAMPLE']) {
    const full = path.join(root, directory);
    await mkdir(full, { recursive: true });
    await writeFile(path.join(full, 'config.txt'), privateValue);
    const result = check(root);
    const output = result.stdout + result.stderr;
    assert.notEqual(result.status, 0, directory);
    assert.match(output, /No incluyas archivos de entorno privados/u);
    assert.ok(!output.includes(privateValue));
    await unlink(path.join(full, 'config.txt'));
    await rmdir(full);
  }
  await writeFile(path.join(root, '.env.example'), privateValue);
  const template = check(root);
  assert.notEqual(template.status, 0);
  assert.match(template.stdout + template.stderr, /No publicar datos ciudadanos\./u);
  assert.ok(!(template.stdout + template.stderr).includes(privateValue));
});

test('check rechaza JavaScript inválido sin reproducir líneas ni valores privados del diagnóstico', async t => {
  const root = await fixture(t);
  const file = path.join(root, 'sintaxis-ficticia.js');
  const syntheticKey = 'sk-ant-' + 'x'.repeat(24);
  for (const value of [privateValue, syntheticKey]) {
    await writeFile(file, `const testOnlyInvalid = ; // ${value}\n`);
    const result = check(root);
    const output = result.stdout + result.stderr;
    assert.notEqual(result.status, 0);
    assert.match(output, /No se pudo comprobar la sintaxis JavaScript\. Revisa el código localmente sin publicar datos privados\./u);
    assert.ok(!output.includes(value));
    assert.ok(!output.includes('const testOnlyInvalid'));
    assert.ok(!output.includes('SyntaxError'));
  }
});

test('check conserva la aceptación de JavaScript válido y el rechazo de patrones privados sin eco', async t => {
  const root = await fixture(t);
  const file = path.join(root, 'sintaxis-ficticia.js');
  await writeFile(file, "export const example = 'EJEMPLO FICTICIO: presión y saneamiento';\n");
  const valid = check(root);
  assert.equal(valid.status, 0, valid.stderr);
  for (const value of [privateValue, 'sk-ant-' + 'x'.repeat(24)]) {
    await writeFile(file, `export const testOnly = ${JSON.stringify(value)};\n`);
    const result = check(root);
    const output = result.stdout + result.stderr;
    assert.notEqual(result.status, 0);
    assert.match(output, /No publicar datos ciudadanos\.|Posible secreto/u);
    assert.ok(!output.includes(value));
  }
});

test('check rechaza enlaces a archivos externos y enlaces rotos antes de leerlos', async t => {
  const parent = await fixture(t, false);
  const root = path.join(parent, 'proyecto');
  await copyMinimalProject(root);
  const target = path.join(parent, 'destino-ficticio.txt');
  await writeFile(target, `export const testOnly = ${JSON.stringify(privateValue)};\n`);
  const firstLink = path.join(root, 'enlace-ficticio.txt');
  try { await symlink(target, firstLink, 'file'); }
  catch (error) {
    if (process.platform === 'win32' && ['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) {
      t.skip('Windows no permite crear enlaces de archivo con los permisos actuales.');
      return;
    }
    throw error;
  }
  for (const file of ['enlace-ficticio.txt', 'enlace-ficticio.js', 'enlace-roto.txt']) {
    const full = path.join(root, file);
    if (full !== firstLink) await symlink(file === 'enlace-roto.txt' ? path.join(parent, 'inexistente.txt') : target, full, 'file');
    const result = check(root);
    const output = result.stdout + result.stderr;
    assert.notEqual(result.status, 0);
    assert.match(output, /No se permiten enlaces ni archivos especiales en la comprobación\./u);
    assert.ok(!output.includes(privateValue));
    assert.ok(!output.includes('destino-ficticio.txt'));
    await unlink(full);
  }
});

test('check rechaza el directorio público enlazado antes de importar su catálogo externo', async t => {
  const parent = await fixture(t, false);
  const root = path.join(parent, 'proyecto');
  await copyMinimalProject(root);
  const external = path.join(parent, 'directorio-ficticio');
  await mkdir(external);
  const flag = path.join(external, 'test-only-imported.flag');
  await writeFile(path.join(external, 'catalog.js'), "import { writeFileSync } from 'node:fs';\nwriteFileSync(new URL('./test-only-imported.flag', import.meta.url), 'TEST_ONLY');\nexport const CHANNELS = [];\n");
  await writeFile(path.join(external, 'app.js'), 'export const testOnly = true;\n');
  for (const file of ['app.js', 'catalog.js']) await unlink(path.join(root, 'public', file));
  await rmdir(path.join(root, 'public'));
  await symlink(external, path.join(root, 'public'), process.platform === 'win32' ? 'junction' : 'dir');
  const result = check(root);
  const output = result.stdout + result.stderr;
  await assert.rejects(stat(flag), { code: 'ENOENT' });
  assert.notEqual(result.status, 0);
  assert.match(output, /No se permiten enlaces ni archivos especiales en la comprobación\./u);
  assert.ok(!output.includes('directorio-ficticio'));
});
