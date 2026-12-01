import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import prisma from '../src/utils/prisma';
import {
  register,
  cashierPasswordLogin,
  logout,
  telegramPhoneLogin,
} from '../src/controllers/auth.controller';
import { miniappAuth, miniappLink } from '../src/controllers/miniapp.controller';

const BOT_TOKEN = '123456:TEST-BOT-TOKEN-AUTH-FLOW';
const JWT_SECRET = process.env.JWT_SECRET || 'fallback_secret';

function buildInitData(tgUser: { id: number; first_name: string; last_name?: string; username?: string }): string {
  const userJson = JSON.stringify(tgUser);
  const authDate = Math.floor(Date.now() / 1000).toString();
  const params = new Map<string, string>([
    ['auth_date', authDate],
    ['query_id', 'AAHdF6IQAAAAAN0XohD99999'],
    ['user', userJson],
  ]);

  const dataCheckString = Array.from(params.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');

  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const hash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');

  return `auth_date=${encodeURIComponent(authDate)}&query_id=AAHdF6IQAAAAAN0XohD99999&user=${encodeURIComponent(userJson)}&hash=${hash}`;
}

function createMockRes() {
  const res: any = {
    statusCode: 200,
    body: undefined,
    cookiesSet: [] as Array<{ name: string; value: string; options: any }>,
    cookiesCleared: [] as string[],
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: any) {
      this.body = payload;
      return this;
    },
    cookie(name: string, value: string, options: any) {
      this.cookiesSet.push({ name, value, options });
      return this;
    },
    clearCookie(name: string) {
      this.cookiesCleared.push(name);
      return this;
    },
  };
  return res;
}

describe('Admin Registration & Cashier Sign-Out -> Admin Flow', () => {
  const originals: Record<string, any> = {};

  beforeEach(() => {
    process.env.TELEGRAM_BOT_TOKEN = BOT_TOKEN;
    originals.userFindFirst = prisma.user.findFirst;
    originals.userFindMany = prisma.user.findMany;
    originals.userFindUnique = prisma.user.findUnique;
    originals.userUpdate = prisma.user.update;
    originals.userUpdateMany = prisma.user.updateMany;
    originals.tgContactUpsert = prisma.telegramContact.upsert;
    originals.tgContactFindUnique = prisma.telegramContact.findUnique;
    originals.transaction = prisma.$transaction;
  });

  afterEach(() => {
    prisma.user.findFirst = originals.userFindFirst;
    prisma.user.findMany = originals.userFindMany;
    prisma.user.findUnique = originals.userFindUnique;
    prisma.user.update = originals.userUpdate;
    prisma.user.updateMany = originals.userUpdateMany;
    prisma.telegramContact.upsert = originals.tgContactUpsert;
    prisma.telegramContact.findUnique = originals.tgContactFindUnique;
    prisma.$transaction = originals.transaction;
  });

  it('registers personal accounts with OWNER (admin) role, never USER or CASHIER', async () => {
    const initData = buildInitData({ id: 555001, first_name: 'Selam' });
    let createdUserData: any = null;
    let duplicateCheckWhere: any = null;

    prisma.telegramContact.upsert = (async () => ({})) as any;
    prisma.user.findFirst = (async (args: any) => {
      duplicateCheckWhere = args.where;
      return null;
    }) as any;

    prisma.$transaction = (async (cb: any) => {
      const tx = {
        user: {
          updateMany: async () => ({ count: 0 }),
          create: async (args: any) => {
            createdUserData = args.data;
            return { id: 'usr-personal-1', ...args.data };
          },
        },
        organization: {
          create: async (args: any) => ({ id: 'org-1', ...args.data }),
        },
        branch: {
          create: async (args: any) => ({ id: 'branch-1', ...args.data }),
        },
      };
      return cb(tx);
    }) as any;

    const req: any = {
      body: {
        initData,
        fullName: 'Selam Tadesse',
        phone: '0911223344',
        accountType: 'personal',
      },
    };
    const res = createMockRes();

    await register(req, res);

    assert.equal(res.statusCode, 201);
    assert.deepEqual(duplicateCheckWhere.role, { not: 'CASHIER' });
    assert.equal(createdUserData.role, 'OWNER');
    assert.equal(res.body.user.role, 'OWNER');
    assert.equal(res.body.user.isAdmin, true);
  });

  it('cashier password login does NOT bind telegramId to the cashier record', async () => {
    const initData = buildInitData({ id: 555002, first_name: 'DeviceOwner' });
    const passwordHash = await bcrypt.hash('secret1234', 4);
    let userUpdated = false;

    prisma.user.findMany = (async () => [
      {
        id: 'cashier-1',
        fullName: 'Counter Cashier',
        role: 'CASHIER',
        passwordHash,
        organizationId: 'org-1',
        branchId: 'branch-1',
        organization: { id: 'org-1', name: 'Test Cafe' },
        branch: { id: 'branch-1', name: 'Main Branch' },
      },
    ]) as any;

    prisma.user.update = (async () => {
      userUpdated = true;
      return {};
    }) as any;

    const req: any = {
      body: {
        password: 'secret1234',
        initData,
      },
    };
    const res = createMockRes();

    await cashierPasswordLogin(req, res);

    assert.equal(res.statusCode, 200);
    assert.equal(userUpdated, false);
    assert.equal(res.body.user.role, 'CASHIER');
    assert.equal(res.body.user.isAdmin, false);
    assert.ok(res.body.token);
  });

  it('miniappLink skips linking telegramId when the authenticated user is a CASHIER', async () => {
    const initData = buildInitData({ id: 555003, first_name: 'DeviceOwner' });
    let userUpdated = false;

    prisma.user.update = (async () => {
      userUpdated = true;
      return {};
    }) as any;

    const req: any = {
      user: { userId: 'cashier-1', role: 'CASHIER', organizationId: 'org-1', branchId: 'branch-1' },
      body: { initData },
    };
    const res = createMockRes();

    await miniappLink(req, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.skipped, true);
    assert.equal(userUpdated, false);
  });

  it('logout unlinks any legacy telegramId from a CASHIER account', async () => {
    const cashierToken = jwt.sign(
      { userId: 'cashier-legacy', role: 'CASHIER', organizationId: 'org-1', branchId: 'branch-1' },
      JWT_SECRET,
      { expiresIn: '1h' }
    );
    let updateArgs: any = null;

    prisma.user.findUnique = (async () => ({
      role: 'CASHIER',
      telegramId: BigInt(555004),
      telegramUserId: null,
    })) as any;

    prisma.user.update = (async (args: any) => {
      updateArgs = args;
      return {};
    }) as any;

    const req: any = {
      headers: { authorization: `Bearer ${cashierToken}` },
      body: {},
      query: {},
      cookies: {},
    };
    const res = createMockRes();

    await logout(req, res);

    assert.equal(res.statusCode, 200);
    assert.ok(updateArgs);
    assert.equal(updateArgs.where.id, 'cashier-legacy');
    assert.equal(updateArgs.data.telegramId, null);
    assert.equal(updateArgs.data.telegramUserId, null);
  });

  it('allows registering as Admin even if a legacy CASHIER row still had the same telegramId', async () => {
    const tgId = 555005;
    const initData = buildInitData({ id: tgId, first_name: 'NewAdmin' });
    let detachedCashierWhere: any = null;
    let createdUserData: any = null;

    prisma.telegramContact.upsert = (async () => ({})) as any;
    prisma.user.findFirst = (async (args: any) => {
      // Simulate DB filtering out CASHIER rows so legacy cashier does not block admin registration
      assert.deepEqual(args.where.role, { not: 'CASHIER' });
      return null;
    }) as any;

    prisma.$transaction = (async (cb: any) => {
      const tx = {
        user: {
          updateMany: async (args: any) => {
            detachedCashierWhere = args.where;
            return { count: 1 };
          },
          create: async (args: any) => {
            createdUserData = args.data;
            return { id: 'admin-new-1', ...args.data };
          },
        },
        organization: {
          create: async (args: any) => ({ id: 'org-new-1', ...args.data }),
        },
        branch: {
          create: async (args: any) => ({ id: 'branch-new-1', ...args.data }),
        },
      };
      return cb(tx);
    }) as any;

    const req: any = {
      body: {
        initData,
        fullName: 'Abebe Kebede',
        phone: '0922334455',
        accountType: 'business',
        businessName: 'Abebe Market',
        branchCount: 1,
      },
    };
    const res = createMockRes();

    await register(req, res);

    assert.equal(res.statusCode, 201);
    assert.equal(detachedCashierWhere.role, 'CASHIER');
    assert.equal(createdUserData.role, 'OWNER');
    assert.equal(res.body.user.role, 'OWNER');
    assert.equal(res.body.user.isAdmin, true);
  });

  it('telegramPhoneLogin and miniappAuth never log in as CASHIER, allowing Admin login or registration', async () => {
    const tgId = 555006;
    const initData = buildInitData({ id: tgId, first_name: 'Owner' });
    const queries: any[] = [];

    prisma.user.findFirst = (async (args: any) => {
      queries.push(args.where);
      return null;
    }) as any;
    prisma.telegramContact.findUnique = (async () => null) as any;

    const loginReq: any = { body: { initData } };
    const loginRes = createMockRes();
    await telegramPhoneLogin(loginReq, loginRes);

    assert.equal(loginRes.statusCode, 404);
    assert.equal(loginRes.body.needsRegistration, true);
    assert.deepEqual(queries[0].role, { not: 'CASHIER' });

    const miniReq: any = { body: { initData } };
    const miniRes = createMockRes();
    await miniappAuth(miniReq, miniRes);

    assert.equal(miniRes.statusCode, 200);
    assert.equal(miniRes.body.needsRegistration, true);
    assert.deepEqual(queries[1].role, { not: 'CASHIER' });
  });
});
