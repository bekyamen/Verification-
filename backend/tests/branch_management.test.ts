import '../src/polyfills';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import prisma from '../src/utils/prisma';
import { register } from '../src/controllers/auth.controller';
import { createCashier } from '../src/controllers/cashiers.controller';
import {
  listUserBranches,
  createUserBranch,
  updateUserBranch,
  deleteUserBranch,
  BranchServiceError,
} from '../src/services/branch.service';

const BOT_TOKEN = '123456:TEST-BOT-TOKEN-BRANCHES';

function buildInitData(tgUser: { id: number; first_name: string }): string {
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
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: any) {
      this.body = payload;
      return this;
    },
    cookie() {
      return this;
    },
  };
  return res;
}

function createInMemoryBranchDb() {
  const state = {
    users: [
      {
        id: 'owner-1',
        organizationId: 'org-1',
        role: 'OWNER',
        branchId: null as string | null,
        branchCount: 2 as number | null,
        declaredBranchCount: 2 as number | null,
      },
      {
        id: 'owner-2',
        organizationId: 'org-2',
        role: 'OWNER',
        branchId: null as string | null,
        branchCount: 1 as number | null,
        declaredBranchCount: 1 as number | null,
      },
      {
        id: 'cashier-1',
        organizationId: 'org-1',
        role: 'CASHIER',
        branchId: null as string | null,
        branchCount: null as number | null,
        declaredBranchCount: null as number | null,
      },
    ],
    subscriptions: [
      { organizationId: 'org-1', planCode: 'FREE' },
      { organizationId: 'org-2', planCode: 'FREE' },
    ],
    branches: [] as Array<{
      id: string;
      organizationId: string;
      userId: string | null;
      name: string;
      location: string | null;
      phone: string | null;
      email: string | null;
      status: string;
      archivedAt: Date | null;
      createdAt: Date;
      updatedAt: Date;
    }>,
    verifications: [] as Array<{
      id: string;
      branchId: string | null;
      provider: string;
      txnReference: string;
    }>,
    dailyReports: [] as Array<{ branchId: string }>,
  };

  let seq = 1;

  function matchesWhere(b: any, where: any): boolean {
    if (!where) return true;
    if (where.id && typeof where.id === 'string' && b.id !== where.id) return false;
    if (where.id?.not && b.id === where.id.not) return false;
    if (where.organizationId && b.organizationId !== where.organizationId) return false;
    if (where.archivedAt === null && b.archivedAt !== null) return false;
    if (Array.isArray(where.OR)) {
      const ok = where.OR.some((cond: any) => {
        if ('userId' in cond) return b.userId === cond.userId;
        return false;
      });
      if (!ok) return false;
    }
    return true;
  }

  const tx: any = {
    user: {
      findUnique: async ({ where }: any) => state.users.find((u) => u.id === where.id) ?? null,
      update: async ({ where, data }: any) => {
        const u = state.users.find((x) => x.id === where.id);
        if (u) Object.assign(u, data);
        return u;
      },
      updateMany: async ({ where, data }: any) => {
        let count = 0;
        for (const u of state.users) {
          if (where.branchId !== undefined && u.branchId !== where.branchId) continue;
          Object.assign(u, data);
          count++;
        }
        return { count };
      },
      count: async ({ where }: any) =>
        state.users.filter((u) => {
          if (where.branchId !== undefined && u.branchId !== where.branchId) return false;
          if (where.role !== undefined && u.role !== where.role) return false;
          return true;
        }).length,
    },
    subscription: {
      findUnique: async ({ where }: any) =>
        state.subscriptions.find((s) => s.organizationId === where.organizationId) ?? null,
    },
    branch: {
      findMany: async ({ where }: any) =>
        state.branches
          .filter((b) => matchesWhere(b, where))
          .map((b) => ({
            ...b,
            _count: {
              users: state.users.filter((u) => u.branchId === b.id && u.role === 'CASHIER').length,
              verifications: state.verifications.filter((v) => v.branchId === b.id).length,
            },
          })),
      findFirst: async ({ where }: any) =>
        state.branches.find((b) => matchesWhere(b, where)) ?? null,
      count: async ({ where }: any) => state.branches.filter((b) => matchesWhere(b, where)).length,
      create: async ({ data }: any) => {
        const now = new Date();
        const created = {
          id: `br-${seq++}`,
          organizationId: data.organizationId,
          userId: data.userId ?? null,
          name: data.name,
          location: data.location ?? null,
          phone: data.phone ?? null,
          email: data.email ?? null,
          status: data.status ?? 'ACTIVE',
          archivedAt: null,
          createdAt: now,
          updatedAt: now,
        };
        state.branches.push(created);
        return { ...created, _count: { users: 0, verifications: 0 } };
      },
      update: async ({ where, data }: any) => {
        const b = state.branches.find((x) => x.id === where.id)!;
        Object.assign(b, data, { updatedAt: new Date() });
        return {
          ...b,
          _count: {
            users: state.users.filter((u) => u.branchId === b.id && u.role === 'CASHIER').length,
            verifications: state.verifications.filter((v) => v.branchId === b.id).length,
          },
        };
      },
    },
    verificationRecord: {
      count: async ({ where }: any) =>
        state.verifications.filter((v) => v.branchId === where.branchId).length,
      findMany: async ({ where }: any) =>
        state.verifications.filter((v) => v.branchId === where.branchId),
      updateMany: async ({ where, data }: any) => {
        let count = 0;
        for (const v of state.verifications) {
          if (where.id?.in && !where.id.in.includes(v.id)) continue;
          if (where.branchId !== undefined && v.branchId !== where.branchId) continue;
          Object.assign(v, data);
          count++;
        }
        return { count };
      },
    },
    dailyReport: {
      count: async ({ where }: any) =>
        state.dailyReports.filter((d) => d.branchId === where.branchId).length,
    },
  };

  tx.$transaction = async (cb: any) => cb(tx);
  return { state, db: tx };
}

describe('Branch Management & No Default Main Branch', () => {
  const originals: Record<string, any> = {};

  beforeEach(() => {
    process.env.TELEGRAM_BOT_TOKEN = BOT_TOKEN;
    originals.userFindFirst = prisma.user.findFirst;
    originals.tgContactUpsert = prisma.telegramContact.upsert;
    originals.transaction = prisma.$transaction;
  });

  afterEach(() => {
    prisma.user.findFirst = originals.userFindFirst;
    prisma.telegramContact.upsert = originals.tgContactUpsert;
    prisma.$transaction = originals.transaction;
  });

  it('registers business user with declared branchCount and NO default Main Branch', async () => {
    const initData = buildInitData({ id: 777001, first_name: 'Bereket' });
    let branchCreateCalled = false;
    let createdUserData: any = null;

    prisma.telegramContact.upsert = (async () => ({})) as any;
    prisma.user.findFirst = (async () => null) as any;
    prisma.$transaction = (async (cb: any) => {
      const tx = {
        user: {
          updateMany: async () => ({ count: 0 }),
          create: async (args: any) => {
            createdUserData = args.data;
            return { id: 'usr-biz-1', ...args.data };
          },
        },
        organization: {
          findUnique: async () => null,
          delete: async () => ({}),
          create: async (args: any) => ({ id: 'org-biz-1', ...args.data }),
        },
        branch: {
          create: async () => {
            branchCreateCalled = true;
            return { id: 'should-not-happen' };
          },
        },
      };
      return cb(tx);
    }) as any;

    const req: any = {
      body: {
        initData,
        fullName: 'Bereket Terefe',
        phone: '0912345678',
        accountType: 'business',
        businessName: 'Bereket Supermarket',
        branchCount: 2,
      },
    };
    const res = createMockRes();
    await register(req, res);

    assert.equal(res.statusCode, 201);
    assert.equal(branchCreateCalled, false);
    assert.equal(createdUserData.branchId, null);
    assert.equal(createdUserData.branchCount, 2);
    assert.equal(createdUserData.declaredBranchCount, 2);
    assert.equal(res.body.user.branchId, null);
    assert.equal(res.body.user.branchName, null);
    assert.equal(res.body.user.branchCount, 2);
    assert.equal(res.body.user.declaredBranchCount, 2);
    assert.equal(res.body.user.needsBranchSetup, true);
  });

  it('supports create, unique name validation, plan limits, and branchCount updates', async () => {
    const { state, db } = createInMemoryBranchDb();

    const first = await createUserBranch(
      {
        userId: 'owner-1',
        organizationId: 'org-1',
        name: 'Bole Branch',
        location: 'Bole Road',
        phone: '0911000001',
        email: 'bole@shop.et',
        status: 'ACTIVE',
      },
      { db }
    );
    assert.equal(first.branch.name, 'Bole Branch');
    assert.equal(first.branchCount, 1);
    assert.equal(state.users[0].branchCount, 1);

    // Case-insensitive uniqueness per user
    await assert.rejects(
      () =>
        createUserBranch(
          { userId: 'owner-1', organizationId: 'org-1', name: 'bole branch' },
          { db }
        ),
      (err: any) => err instanceof BranchServiceError && err.statusCode === 409
    );

    const second = await createUserBranch(
      {
        userId: 'owner-1',
        organizationId: 'org-1',
        name: 'Piassa Branch',
        status: 'INACTIVE',
      },
      { db }
    );
    assert.equal(second.branchCount, 2);
    assert.equal(state.users[0].branchCount, 2);

    // FREE plan maxBranches (default 2) blocks 3rd branch
    await assert.rejects(
      () =>
        createUserBranch(
          { userId: 'owner-1', organizationId: 'org-1', name: 'Kazanchis Branch' },
          { db }
        ),
      (err: any) =>
        err instanceof BranchServiceError &&
        err.statusCode === 403 &&
        err.code === 'PLAN_BRANCH_LIMIT_REACHED'
    );
  });

  it('isolates branches per user and updates details cleanly', async () => {
    const { db } = createInMemoryBranchDb();

    const b1 = await createUserBranch(
      { userId: 'owner-1', organizationId: 'org-1', name: 'Megenagna' },
      { db }
    );

    // Another user cannot view or edit owner-1's branch
    const owner2List = await listUserBranches(
      { userId: 'owner-2', organizationId: 'org-2' },
      { db }
    );
    assert.equal(owner2List.branches.length, 0);

    await assert.rejects(
      () =>
        updateUserBranch(
          {
            userId: 'owner-2',
            organizationId: 'org-2',
            branchId: b1.branch.id,
            name: 'Hijacked',
          },
          { db }
        ),
      (err: any) => err instanceof BranchServiceError && err.statusCode === 404
    );

    const updated = await updateUserBranch(
      {
        userId: 'owner-1',
        organizationId: 'org-1',
        branchId: b1.branch.id,
        location: 'Megenagna Square',
        status: 'INACTIVE',
      },
      { db }
    );
    assert.equal(updated.location, 'Megenagna Square');
    assert.equal(updated.status, 'INACTIVE');
  });

  it('warns on linked data and soft-deletes with reassignment & updated branchCount', async () => {
    const { state, db } = createInMemoryBranchDb();

    const b1 = await createUserBranch(
      { userId: 'owner-1', organizationId: 'org-1', name: 'Old Store' },
      { db }
    );
    const b2 = await createUserBranch(
      { userId: 'owner-1', organizationId: 'org-1', name: 'New Store' },
      { db }
    );

    // Link staff + verification to b1
    state.users[2].branchId = b1.branch.id; // cashier-1
    state.verifications.push({
      id: 'v-1',
      branchId: b1.branch.id,
      provider: 'TELEBIRR',
      txnReference: 'TX100',
    });

    // Without confirmArchive or reassignToBranchId -> warns 409 BRANCH_HAS_LINKED_DATA
    await assert.rejects(
      () =>
        deleteUserBranch(
          { userId: 'owner-1', organizationId: 'org-1', branchId: b1.branch.id },
          { db }
        ),
      (err: any) =>
        err instanceof BranchServiceError &&
        err.statusCode === 409 &&
        err.code === 'BRANCH_HAS_LINKED_DATA' &&
        err.details?.staffCount === 1 &&
        err.details?.verificationCount === 1
    );

    // Reassign to b2 and archive b1
    const delRes = await deleteUserBranch(
      {
        userId: 'owner-1',
        organizationId: 'org-1',
        branchId: b1.branch.id,
        reassignToBranchId: b2.branch.id,
      },
      { db }
    );

    assert.equal(delRes.branchCount, 1);
    assert.equal(state.users[0].branchCount, 1);
    assert.equal(state.users[2].branchId, b2.branch.id);
    assert.equal(state.verifications[0].branchId, b2.branch.id);
    assert.equal(state.branches[0].status, 'ARCHIVED');
    assert.ok(state.branches[0].archivedAt instanceof Date);

    // Listing omits archived branch, and same name can be reused cleanly
    const listAfter = await listUserBranches(
      { userId: 'owner-1', organizationId: 'org-1' },
      { db }
    );
    assert.equal(listAfter.branches.length, 1);
    assert.equal(listAfter.branches[0].name, 'New Store');
  });

  it('auto-assigns cashier when owner has 1 branch and requires/assigns selected branch when owner has 2+ branches', async () => {
    const origBranchFindMany = prisma.branch.findMany;
    const origUserFindMany = prisma.user.findMany;
    const origUserCreate = prisma.user.create;

    try {
      let currentBranches = [{ id: 'br-only', name: 'Bole Main' }];
      prisma.branch.findMany = (async () => currentBranches) as any;
      prisma.user.findMany = (async () => []) as any;
      prisma.user.create = (async (args: any) => ({
        id: 'cash-new',
        fullName: args.data.fullName,
        role: args.data.role,
        branchId: args.data.branchId,
        createdAt: new Date(),
        branch: currentBranches.find((b) => b.id === args.data.branchId) ?? null,
      })) as any;

      // 1 branch: omits branchId -> auto-assigned cleanly
      const reqSingle: any = {
        user: { userId: 'owner-1', role: 'OWNER', organizationId: 'org-1' },
        body: { fullName: 'Cashier One', password: 'pass1234' },
      };
      const resSingle = createMockRes();
      await createCashier(reqSingle, resSingle);
      assert.equal(resSingle.statusCode, 201);
      assert.equal(resSingle.body.cashier.branchId, 'br-only');
      assert.equal(resSingle.body.cashier.branchName, 'Bole Main');

      // 2 branches: omitting branchId -> 400 prompt to select a branch
      currentBranches = [
        { id: 'br-1', name: 'Bole' },
        { id: 'br-2', name: 'Piassa' },
      ];
      const reqMissingBranch: any = {
        user: { userId: 'owner-1', role: 'OWNER', organizationId: 'org-1' },
        body: { fullName: 'Cashier Two', password: 'pass5678' },
      };
      const resMissingBranch = createMockRes();
      await createCashier(reqMissingBranch, resMissingBranch);
      assert.equal(resMissingBranch.statusCode, 400);

      // 2 branches: supplying valid branchId -> assigns chosen branch
      const reqChosen: any = {
        user: { userId: 'owner-1', role: 'OWNER', organizationId: 'org-1' },
        body: { fullName: 'Cashier Two', password: 'pass5678', branchId: 'br-2' },
      };
      const resChosen = createMockRes();
      await createCashier(reqChosen, resChosen);
      assert.equal(resChosen.statusCode, 201);
      assert.equal(resChosen.body.cashier.branchId, 'br-2');
      assert.equal(resChosen.body.cashier.branchName, 'Piassa');

      // 2 branches: invalid branchId -> 404
      const reqInvalid: any = {
        user: { userId: 'owner-1', role: 'OWNER', organizationId: 'org-1' },
        body: { fullName: 'Cashier Three', password: 'pass9999', branchId: 'br-other-org' },
      };
      const resInvalid = createMockRes();
      await createCashier(reqInvalid, resInvalid);
      assert.equal(resInvalid.statusCode, 404);
    } finally {
      prisma.branch.findMany = origBranchFindMany;
      prisma.user.findMany = origUserFindMany;
      prisma.user.create = origUserCreate;
    }
  });
});
