import { describe, it } from 'node:test';
import assert from 'node:assert';
import { deleteUser } from '../src/controllers/users.controller';
import prisma from '../src/utils/prisma';

describe('Soft Delete & Role Permissions', () => {
  it('blocks non-OWNER and non-MANAGER with 403 Insufficient role', async () => {
    let statusCode = 0;
    let jsonBody: any = null;

    const req: any = {
      params: { id: 'target_123' },
      user: {
        userId: 'cashier_1',
        role: 'CASHIER',
        organizationId: 'org_1',
      },
    };

    const res: any = {
      status(code: number) {
        statusCode = code;
        return this;
      },
      json(body: any) {
        jsonBody = body;
        return this;
      },
    };

    await deleteUser(req, res);

    assert.strictEqual(statusCode, 403);
    assert.match(jsonBody.error, /Insufficient role/i);
  });

  it('blocks when attempting to delete self with 403', async () => {
    let statusCode = 0;
    let jsonBody: any = null;

    const req: any = {
      params: { id: 'owner_1' },
      user: {
        userId: 'owner_1',
        role: 'OWNER',
        organizationId: 'org_1',
      },
    };

    const res: any = {
      status(code: number) {
        statusCode = code;
        return this;
      },
      json(body: any) {
        jsonBody = body;
        return this;
      },
    };

    await deleteUser(req, res);

    assert.strictEqual(statusCode, 403);
    assert.strictEqual(jsonBody.error, 'Nobody can delete themselves.');
  });

  it('blocks with 404 if user belongs to another organization or does not exist', async () => {
    const origFindUnique = prisma.user.findUnique;
    (prisma.user as any).findUnique = async () => ({
      id: 'target_user_2',
      fullName: 'Foreign User',
      role: 'CASHIER',
      organizationId: 'different_org',
      isActive: true,
      telegramId: null,
      telegramUserId: null,
    });

    try {
      let statusCode = 0;
      let jsonBody: any = null;

      const req: any = {
        params: { id: 'target_user_2' },
        user: {
          userId: 'owner_1',
          role: 'OWNER',
          organizationId: 'org_1',
        },
      };

      const res: any = {
        status(code: number) {
          statusCode = code;
          return this;
        },
        json(body: any) {
          jsonBody = body;
          return this;
        },
      };

      await deleteUser(req, res);

      assert.strictEqual(statusCode, 404);
      assert.strictEqual(jsonBody.error, 'User not found in your organization.');
    } finally {
      (prisma.user as any).findUnique = origFindUnique;
    }
  });

  it('blocks manager from deleting another manager (Managers can only delete CASHIERS)', async () => {
    const origFindUnique = prisma.user.findUnique;
    (prisma.user as any).findUnique = async () => ({
      id: 'target_mgr_2',
      fullName: 'Peer Manager',
      role: 'MANAGER',
      organizationId: 'org_1',
      isActive: true,
      telegramId: null,
      telegramUserId: null,
    });

    try {
      let statusCode = 0;
      let jsonBody: any = null;

      const req: any = {
        params: { id: 'target_mgr_2' },
        user: {
          userId: 'mgr_1',
          role: 'MANAGER',
          organizationId: 'org_1',
        },
      };

      const res: any = {
        status(code: number) {
          statusCode = code;
          return this;
        },
        json(body: any) {
          jsonBody = body;
          return this;
        },
      };

      await deleteUser(req, res);

      assert.strictEqual(statusCode, 403);
      assert.strictEqual(jsonBody.error, 'Managers can only delete CASHIERS.');
    } finally {
      (prisma.user as any).findUnique = origFindUnique;
    }
  });

  it('blocks deleting the last OWNER', async () => {
    const origFindUnique = prisma.user.findUnique;
    const origCount = prisma.user.count;

    (prisma.user as any).findUnique = async () => ({
      id: 'target_owner_1',
      fullName: 'Sole Owner',
      role: 'OWNER',
      organizationId: 'org_1',
      isActive: true,
      telegramId: null,
      telegramUserId: null,
    });
    (prisma.user as any).count = async () => 1; // Only 1 owner left

    try {
      let statusCode = 0;
      let jsonBody: any = null;

      const req: any = {
        params: { id: 'target_owner_1' },
        user: {
          userId: 'owner_2',
          role: 'OWNER',
          organizationId: 'org_1',
        },
      };

      const res: any = {
        status(code: number) {
          statusCode = code;
          return this;
        },
        json(body: any) {
          jsonBody = body;
          return this;
        },
      };

      await deleteUser(req, res);

      assert.strictEqual(statusCode, 403);
      assert.strictEqual(jsonBody.error, 'Nobody can delete the last OWNER.');
    } finally {
      (prisma.user as any).findUnique = origFindUnique;
      (prisma.user as any).count = origCount;
    }
  });

  it('successfully soft-deletes a cashier, clears telegramId, and keeps verifications intact', async () => {
    const origFindUnique = prisma.user.findUnique;
    const origUpdate = prisma.user.update;

    let updateArgs: any = null;

    (prisma.user as any).findUnique = async () => ({
      id: 'cashier_to_delete',
      fullName: 'Abebe Cashier',
      role: 'CASHIER',
      organizationId: 'org_1',
      isActive: true,
      telegramId: 987654321n,
      telegramUserId: 987654321n,
    });

    (prisma.user as any).update = async (args: any) => {
      updateArgs = args;
      return { id: args.where.id };
    };

    try {
      let statusCode = 0;
      let jsonBody: any = null;

      const req: any = {
        params: { id: 'cashier_to_delete' },
        user: {
          userId: 'owner_1',
          role: 'OWNER',
          organizationId: 'org_1',
        },
      };

      const res: any = {
        status(code: number) {
          statusCode = code;
          return this;
        },
        json(body: any) {
          jsonBody = body;
          return this;
        },
      };

      await deleteUser(req, res);

      assert.strictEqual(statusCode, 200);
      assert.strictEqual(jsonBody.success, true);
      assert.match(jsonBody.message, /has been deleted/);

      // Verify soft delete fields
      assert.strictEqual(updateArgs.where.id, 'cashier_to_delete');
      assert.strictEqual(updateArgs.data.isActive, false);
      assert.ok(updateArgs.data.deletedAt instanceof Date);
      assert.strictEqual(updateArgs.data.telegramId, null);
      assert.strictEqual(updateArgs.data.telegramUserId, null);
    } finally {
      (prisma.user as any).findUnique = origFindUnique;
      (prisma.user as any).update = origUpdate;
    }
  });
});
