import { Router } from 'express';
import { z } from 'zod';
import {
  getRequestDb,
  requireAuth,
  requireRole,
  type AuthenticatedRequest,
} from '../middleware/auth.js';
import { listAllUsers, updateUserRole } from '../services/authService.js';

const userIdParamSchema = z.object({
  id: z.string().trim().min(1).max(128),
});

const updateRoleBodySchema = z.object({
  role: z.enum(['user', 'admin']),
});

export const adminRouter = Router();

adminRouter.use(requireAuth, requireRole('admin'));

adminRouter.get('/users', async (req: AuthenticatedRequest, res, next) => {
  try {
    const users = await listAllUsers(getRequestDb(req));
    res.status(200).json({ ok: true, users });
  } catch (err) {
    next(err);
  }
});

adminRouter.patch('/users/:id/role', async (req: AuthenticatedRequest, res, next) => {
  try {
    const parsedParams = userIdParamSchema.safeParse(req.params);
    if (!parsedParams.success) {
      res.status(400).json({
        ok: false,
        error: 'VALIDATION_ERROR',
        message: 'Valid user id is required.',
      });
      return;
    }

    const parsedBody = updateRoleBodySchema.safeParse(req.body);
    if (!parsedBody.success) {
      res.status(400).json({
        ok: false,
        error: 'VALIDATION_ERROR',
        message: 'Role must be "user" or "admin".',
      });
      return;
    }

    const updated = await updateUserRole(
      parsedParams.data.id,
      parsedBody.data.role,
      getRequestDb(req),
    );
    if (!updated) {
      res.status(404).json({
        ok: false,
        error: 'USER_NOT_FOUND',
        message: 'User not found.',
      });
      return;
    }

    res.status(200).json({ ok: true, user: updated });
  } catch (err) {
    next(err);
  }
});
