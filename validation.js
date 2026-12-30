import { z } from 'zod';

const strongPassword = z
  .string()
  .min(8, 'Password must be at least 8 characters long')
  .max(128, 'Password must be at most 128 characters')
  .regex(/[A-Za-z]/, 'Password must contain at least one letter')
  .regex(/[0-9]/, 'Password must contain at least one number');

export const registerSchema = z.object({
  name: z.string().trim().min(2, 'Name must be at least 2 characters').max(80),
  email: z.string().trim().toLowerCase().email('Please enter a valid email address').max(120),
  password: strongPassword,
});

export const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email('Please enter a valid email address'),
  password: z.string().min(1, 'Password is required'),
});

export const forgotPasswordSchema = z.object({
  email: z.string().trim().toLowerCase().email('Please enter a valid email address'),
});

export const resetPasswordSchema = z.object({
  token: z.string().min(16, 'Invalid reset token'),
  newPassword: strongPassword,
});

export const updateProfileSchema = z.object({
  name: z.string().trim().min(2).max(80).optional(),
  bio: z.string().trim().max(500).optional(),
  currentPassword: z.string().optional(),
  newPassword: strongPassword.optional(),
});

export const createProjectSchema = z.object({
  name: z.string().trim().min(1, 'Project name is required').max(100),
  description: z.string().trim().max(500).optional().default(''),
  boardId: z.string().trim().min(1, 'Board selection is required'),
  isPrivate: z.boolean().optional().default(true),
});

export const updateProjectSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  description: z.string().trim().max(500).optional(),
  boardId: z.string().trim().min(1).optional(),
  isPrivate: z.boolean().optional(),
});

export const shareProjectSchema = z.object({
  email: z.string().trim().toLowerCase().email('Valid collaborator email is required'),
  permission: z.enum(['view', 'edit']).default('view'),
});

export const saveCircuitSchema = z.object({
  name: z.string().trim().min(1).max(100).optional().default('Main Circuit'),
  boardId: z.string().trim().min(1),
  graph: z.object({
    boardId: z.string(),
    nodes: z.array(z.any()),
    edges: z.array(z.any()),
  }),
  firmwareCode: z.string().max(100000).optional().default(''),
});

export const generateCircuitSchema = z.object({
  prompt: z.string().trim().min(2).max(1000),
  boardId: z.string().trim().optional(),
});

export function validate(schema, payload) {
  const result = schema.safeParse(payload);
  if (!result.success) {
    const firstIssue = result.error.issues[0];
    return { ok: false, error: firstIssue?.message || 'Invalid input', issues: result.error.issues };
  }
  return { ok: true, data: result.data };
}
