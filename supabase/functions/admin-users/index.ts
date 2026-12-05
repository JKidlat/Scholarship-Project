import {
  parseAllowedOrigins,
  buildCorsHeaders,
  isOriginForbidden,
  defaultEnvReader,
  type EnvReader,
} from '../_shared/cors.ts';
import { okResponse, errorResponse } from '../_shared/response.ts';
import {
  createSupabaseClients,
  verifyCaller,
  hasAllowedAdminRole,
  type AdminRole,
} from '../_shared/auth.ts';

export interface AdminUsersDeps {
  envReader?: EnvReader;
  createClients?: (authHeader: string | null) => Promise<{ serviceClient: any; userClient?: any }>;
}

const VALID_ADMIN_ROLES: AdminRole[] = ['super_admin', 'admin', 'editor'];

function generateTemporaryPassword(): string {
  const bytes = new Uint8Array(18);
  crypto.getRandomValues(bytes);
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%';
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += alphabet[bytes[i] % alphabet.length];
  }
  return out;
}

export async function handleRequest(req: Request, deps: AdminUsersDeps = {}): Promise<Response> {
  const envReader = deps.envReader || defaultEnvReader;
  const origin = req.headers.get('origin');
  const allowedOrigins = parseAllowedOrigins(envReader);
  const corsHeaders = buildCorsHeaders(origin, allowedOrigins);

  if (req.method === 'OPTIONS') {
    if (isOriginForbidden(origin, allowedOrigins)) {
      return errorResponse(403, 'ORIGIN_FORBIDDEN', 'Origin not permitted.', corsHeaders);
    }
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (isOriginForbidden(origin, allowedOrigins)) {
    return errorResponse(403, 'ORIGIN_FORBIDDEN', 'Origin not permitted.', corsHeaders);
  }

  try {
    const { serviceClient } = deps.createClients
      ? await deps.createClients(req.headers.get('authorization'))
      : await createSupabaseClients(req.headers.get('authorization'), envReader);

    const { user, admin, error: authErr } = await verifyCaller(req, serviceClient);
    if (!user) {
      return errorResponse(401, 'UNAUTHORIZED', authErr || 'Authentication required.', corsHeaders);
    }

    if (req.method === 'GET') {
      if (!hasAllowedAdminRole(admin, ['super_admin', 'admin'])) {
        return errorResponse(403, 'FORBIDDEN', 'Admin or Super Admin access required.', corsHeaders);
      }

      const url = new URL(req.url);
      const page = Math.max(1, Number(url.searchParams.get('page') || 1));
      const perPage = Math.min(100, Math.max(1, Number(url.searchParams.get('perPage') || 50)));
      const search = (url.searchParams.get('search') || '').trim().toLowerCase();

      const [{ data: admins, error: admErr }, { data: students, error: stuErr }] = await Promise.all([
        serviceClient
          .from('admin_users')
          .select('id, user_id, email, full_name, role, is_active, must_change_password, assigned_by, created_at, updated_at')
          .order('created_at', { ascending: false }),
        serviceClient
          .from('student_profiles')
          .select('id, user_id, email, full_name, current_level, institution, field_of_study, gender, gpa, graduation_year, avatar_url, created_at, updated_at')
          .order('created_at', { ascending: false })
          .range((page - 1) * perPage, page * perPage - 1),
      ]);

      if (admErr) return errorResponse(500, 'ADMIN_LIST_FAILED', admErr.message, corsHeaders);
      if (stuErr) return errorResponse(500, 'STUDENT_LIST_FAILED', stuErr.message, corsHeaders);

      const filteredAdmins = search
        ? (admins || []).filter(
            (a: any) =>
              String(a.email || '').toLowerCase().includes(search) ||
              String(a.full_name || '').toLowerCase().includes(search)
          )
        : admins || [];

      const filteredStudents = search
        ? (students || []).filter(
            (s: any) =>
              String(s.email || '').toLowerCase().includes(search) ||
              String(s.full_name || '').toLowerCase().includes(search) ||
              String(s.institution || '').toLowerCase().includes(search)
          )
        : students || [];

      return okResponse(
        {
          admins: filteredAdmins,
          students: filteredStudents,
          page,
          perPage,
          callerRole: admin!.role,
        },
        corsHeaders
      );
    }

    // All write operations strictly require active super_admin
    if (!hasAllowedAdminRole(admin, ['super_admin'])) {
      return errorResponse(403, 'FORBIDDEN', 'Only active Super Administrators can modify admin accounts.', corsHeaders);
    }

    const body = await req.json().catch(() => ({}));

    if (req.method === 'POST') {
      const action = body?.action || 'create_admin';
      if (action !== 'create_admin') {
        return errorResponse(400, 'INVALID_ACTION', 'Unsupported action for POST.', corsHeaders);
      }

      const email = String(body?.email || '').trim().toLowerCase();
      const fullName = String(body?.fullName || '').trim();
      const role = String(body?.role || 'editor').trim() as AdminRole;
      const suppliedPassword = body?.password ? String(body.password) : '';
      const mustChangePassword =
        body?.mustChangePassword !== undefined ? Boolean(body.mustChangePassword) : !suppliedPassword;

      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return errorResponse(400, 'VALIDATION_ERROR', 'A valid email address is required.', corsHeaders);
      }
      if (!fullName || fullName.length < 2) {
        return errorResponse(400, 'VALIDATION_ERROR', 'Full name must be at least 2 characters.', corsHeaders);
      }
      if (!VALID_ADMIN_ROLES.includes(role)) {
        return errorResponse(400, 'VALIDATION_ERROR', 'Invalid admin role.', corsHeaders);
      }
      if (suppliedPassword && suppliedPassword.length < 8) {
        return errorResponse(400, 'VALIDATION_ERROR', 'Password must be at least 8 characters.', corsHeaders);
      }

      const initialPassword = suppliedPassword || generateTemporaryPassword();

      // Step 1: Create Supabase Auth user
      const { data: createdAuth, error: createAuthErr } = await serviceClient.auth.admin.createUser({
        email,
        password: initialPassword,
        email_confirm: true,
        user_metadata: { full_name: fullName },
      });

      if (createAuthErr || !createdAuth?.user?.id) {
        const status = /already|exists/i.test(createAuthErr?.message || '') ? 409 : 400;
        return errorResponse(status, 'AUTH_CREATE_FAILED', createAuthErr?.message || 'Unable to create auth user.', corsHeaders);
      }

      const newUserId = createdAuth.user.id;

      // Step 2: Insert into admin_users with compensating deleteUser if DB insert fails
      const { data: adminRow, error: insertAdminErr } = await serviceClient
        .from('admin_users')
        .insert({
          user_id: newUserId,
          email,
          full_name: fullName,
          role,
          is_active: true,
          must_change_password: mustChangePassword,
          assigned_by: user.id,
        })
        .select('id, user_id, email, full_name, role, is_active, must_change_password, created_at')
        .single();

      if (insertAdminErr) {
        const { error: compErr } = await serviceClient.auth.admin.deleteUser(newUserId);
        if (compErr) {
          return errorResponse(
            500,
            'ADMIN_CREATE_FAILED_COMPENSATION_FAILED',
            `Admin insert failed (${insertAdminErr.message}) and auth rollback failed (${compErr.message}).`,
            corsHeaders
          );
        }
        return errorResponse(
          500,
          'ADMIN_CREATE_FAILED_COMPENSATED',
          `Admin insert failed (${insertAdminErr.message}); auth user creation was rolled back.`,
          corsHeaders
        );
      }

      return okResponse(
        {
          admin: adminRow,
          requiresPasswordReset: mustChangePassword,
        },
        corsHeaders,
        'Administrator account created successfully.',
        201
      );
    }

    if (req.method === 'PATCH') {
      const action = String(body?.action || '');
      const targetUserId = String(body?.userId || '').trim();
      if (!targetUserId) {
        return errorResponse(400, 'VALIDATION_ERROR', 'target userId is required.', corsHeaders);
      }

      if (action === 'update_role') {
        const role = String(body?.role || '') as AdminRole;
        if (!VALID_ADMIN_ROLES.includes(role)) {
          return errorResponse(400, 'VALIDATION_ERROR', 'Invalid role.', corsHeaders);
        }

        const { data: updated, error: updErr } = await serviceClient
          .from('admin_users')
          .update({ role, assigned_by: user.id })
          .eq('user_id', targetUserId)
          .select('id, user_id, email, full_name, role, is_active, updated_at')
          .single();

        if (updErr) {
          const isLastGuard = /CANNOT_REMOVE_LAST_SUPER_ADMIN/i.test(updErr.message);
          return errorResponse(isLastGuard ? 409 : 400, isLastGuard ? 'LAST_SUPER_ADMIN_PROTECTED' : 'ROLE_UPDATE_FAILED', updErr.message, corsHeaders);
        }
        return okResponse({ admin: updated }, corsHeaders, 'Administrator role updated.');
      }

      if (action === 'toggle_active') {
        const isActive = Boolean(body?.isActive);
        const { data: updated, error: updErr } = await serviceClient
          .from('admin_users')
          .update({ is_active: isActive, assigned_by: user.id })
          .eq('user_id', targetUserId)
          .select('id, user_id, email, full_name, role, is_active, updated_at')
          .single();

        if (updErr) {
          const isLastGuard = /CANNOT_REMOVE_LAST_SUPER_ADMIN/i.test(updErr.message);
          return errorResponse(isLastGuard ? 409 : 400, isLastGuard ? 'LAST_SUPER_ADMIN_PROTECTED' : 'STATUS_UPDATE_FAILED', updErr.message, corsHeaders);
        }
        return okResponse({ admin: updated }, corsHeaders, `Administrator ${isActive ? 'activated' : 'deactivated'}.`);
      }

      if (action === 'reset_password') {
        const newPassword = String(body?.newPassword || '');
        if (newPassword.length < 8) {
          return errorResponse(400, 'VALIDATION_ERROR', 'New password must be at least 8 characters.', corsHeaders);
        }
        const { error: pwErr } = await serviceClient.auth.admin.updateUserById(targetUserId, {
          password: newPassword,
        });
        if (pwErr) {
          return errorResponse(400, 'PASSWORD_RESET_FAILED', pwErr.message, corsHeaders);
        }
        await serviceClient
          .from('admin_users')
          .update({ must_change_password: true })
          .eq('user_id', targetUserId);
        return okResponse({ userId: targetUserId }, corsHeaders, 'Password updated.');
      }

      return errorResponse(400, 'INVALID_ACTION', 'Unsupported PATCH action.', corsHeaders);
    }

    if (req.method === 'DELETE') {
      const url = new URL(req.url);
      const targetUserId = String(body?.userId || url.searchParams.get('userId') || '').trim();
      if (!targetUserId) {
        return errorResponse(400, 'VALIDATION_ERROR', 'userId is required.', corsHeaders);
      }

      const { error: delErr } = await serviceClient
        .from('admin_users')
        .delete()
        .eq('user_id', targetUserId);

      if (delErr) {
        const isLastGuard = /CANNOT_REMOVE_LAST_SUPER_ADMIN/i.test(delErr.message);
        return errorResponse(isLastGuard ? 409 : 400, isLastGuard ? 'LAST_SUPER_ADMIN_PROTECTED' : 'ADMIN_DELETE_FAILED', delErr.message, corsHeaders);
      }

      return okResponse({ removedUserId: targetUserId }, corsHeaders, 'Administrator privileges revoked.');
    }

    return errorResponse(405, 'METHOD_NOT_ALLOWED', 'Method not supported.', corsHeaders);
  } catch (err: any) {
    return errorResponse(500, 'INTERNAL_ERROR', err?.message || 'Unexpected error in admin-users.', corsHeaders);
  }
}

const denoRuntime = (globalThis as { Deno?: { serve?: (h: (req: Request) => Promise<Response> | Response) => void } }).Deno;
if (denoRuntime?.serve) {
  denoRuntime.serve((req) => handleRequest(req));
}
