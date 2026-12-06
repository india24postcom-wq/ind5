import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AuthService, hashPassword } from '../auth/service.ts';
import { PlatformSqliteStore } from '../storage/platform-db.ts';

describe('AuthService default credentials', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function createTempStore(): PlatformSqliteStore {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gbt-auth-'));
    tempDirs.push(dir);
    return new PlatformSqliteStore(path.join(dir, 'platform.sqlite'));
  }

  it('authenticates munishart@gmail.com with 12345 and removes legacy maswaeecom@gmail.com account', () => {
    const store = createTempStore();
    store.createUser({
      id: 'usr:legacy',
      email: 'maswaeecom@gmail.com',
      role: 'admin',
      passwordHash: hashPassword('Admin@12345'),
      createdAt: Date.now(),
      lastLoginAt: null,
    });

    const auth = new AuthService(store);
    expect(auth.login('maswaeecom@gmail.com', 'Admin@12345')).toBeNull();

    const session = auth.login('munishart@gmail.com', '12345');
    expect(session).not.toBeNull();
    expect(session?.user.email).toBe('munishart@gmail.com');
    expect(auth.verifySession(session?.token)?.email).toBe('munishart@gmail.com');
  });
});
