import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { CollectionDatabase } from '../src/register/database.js';

async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'desk-migration-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('a version-1 ledger upgrades to version 2 while keeping its existing rows', async t => {
  const path = join(await tempDir(t), 'register.sqlite');
  const legacy = new CollectionDatabase(path);
  legacy.query.exec('PRAGMA user_version=1');
  legacy.query.prepare('INSERT INTO institutions(id,display_name) VALUES(?,?)').run('OWNER', '出借馆');
  legacy.close();

  const reopened = new CollectionDatabase(path);
  t.after(() => reopened.close());
  assert.equal(reopened.query.prepare('PRAGMA user_version').get()?.user_version, 2);
  const tables = reopened.query
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('reservations','objections')")
    .all()
    .map(row => String(row.name));
  assert.deepEqual(tables.sort(), ['objections', 'reservations']);
  assert.equal(
    String(reopened.query.prepare('SELECT display_name FROM institutions WHERE id=?').get('OWNER')?.display_name),
    '出借馆',
  );
  // Reopening an already-current database is a no-op rather than another upgrade.
  const again = new CollectionDatabase(path);
  t.after(() => again.close());
  assert.equal(again.query.prepare('PRAGMA user_version').get()?.user_version, 2);
});
