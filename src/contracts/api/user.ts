import { z } from 'zod';
import { EmailSchema } from './common.js';

/** Email status values returned by the server. */
export const EmailStatusEnum = z.enum([
  'ok',
  'exceeded_limit',
  'show_usage_warning',
  'email_verification_required',
  'no_email',
  'risky_email',
  'disposable_email',
]);

export type EmailStatus = z.infer<typeof EmailStatusEnum>;

// GET /api/user/email

export const GetUserResponseSchema = z.object({
  email: EmailSchema.nullable(),
  telemetryEnabled: z.boolean().optional(),
});

export type GetUserResponse = z.infer<typeof GetUserResponseSchema>;

// GET /api/user/id

export const GetUserIdResponseSchema = z.object({
  id: z.string(),
});

export type GetUserIdResponse = z.infer<typeof GetUserIdResponseSchema>;

// POST /api/user/email

export const UpdateUserRequestSchema = z.object({
  email: EmailSchema,
});

export const UpdateUserResponseSchema = z.object({
  success: z.boolean(),
  message: z.string(),
});

export type UpdateUserRequest = z.infer<typeof UpdateUserRequestSchema>;
export type UpdateUserResponse = z.infer<typeof UpdateUserResponseSchema>;

// PUT /api/user/email/clear

export const ClearUserEmailResponseSchema = UpdateUserResponseSchema;

export type ClearUserEmailResponse = z.infer<typeof ClearUserEmailResponseSchema>;

// GET /api/user/email-status

const EmailStatusValidateQueryParamSchema = z
  .unknown()
  .optional()
  .transform((value) => value === true || value === 'true');

export const GetEmailStatusQuerySchema = z.object({
  validate: EmailStatusValidateQueryParamSchema,
});

export type GetEmailStatusQuery = z.infer<typeof GetEmailStatusQuerySchema>;

export const GetEmailStatusResponseSchema = z.object({
  hasEmail: z.boolean(),
  email: EmailSchema.optional(),
  status: EmailStatusEnum,
  message: z.string().optional(),
});

export type GetEmailStatusResponse = z.infer<typeof GetEmailStatusResponseSchema>;

// POST /api/user/login

/** Request body for API key authentication. */
export const LoginRequestSchema = z.object({
  apiKey: z.string().min(1, 'API key is required').max(512, 'API key too long'),
  apiHost: z.url().optional(),
});

/** Response from successful login. */
export const LoginResponseSchema = z.object({
  success: z.literal(true),
  user: z.object({
    id: z.string(),
    name: z.string(),
    email: EmailSchema,
  }),
  organization: z.object({
    id: z.string(),
    name: z.string(),
  }),
  app: z.object({
    url: z.string(),
  }),
});

export type LoginRequest = z.infer<typeof LoginRequestSchema>;
export type LoginResponse = z.infer<typeof LoginResponseSchema>;

// POST /api/user/logout

/** Response from logout endpoint. */
export const LogoutResponseSchema = z.object({
  success: z.literal(true),
  message: z.string(),
});

export type LogoutResponse = z.infer<typeof LogoutResponseSchema>;

// GET /api/user/cloud-config

const HOSTED_CLOUD_HOSTNAMES = new Set([
  'promptfoo.app',
  'www.promptfoo.app',
  'app.promptfoo.app',
  'app.promptfoo.com',
  'api.promptfoo.app',
]);

export function isHostedCloudHost(url: string | null | undefined): boolean {
  if (!url) {
    return false;
  }
  try {
    return HOSTED_CLOUD_HOSTNAMES.has(new URL(url).hostname.toLowerCase().replace(/\.$/, ''));
  } catch {
    return false;
  }
}

/** Browser-safe Promptfoo Cloud app URL without embedded credentials. */
const HttpUrlSchema = z.url().refine(
  (url) => {
    try {
      const parsedUrl = new URL(url);
      return (
        ['http:', 'https:'].includes(parsedUrl.protocol) &&
        !parsedUrl.username &&
        !parsedUrl.password
      );
    } catch {
      return false;
    }
  },
  { message: 'URL must use HTTP or HTTPS and omit embedded credentials' },
);

/** Response from cloud config endpoint. */
export const CloudConfigResponseSchema = z.object({
  appUrl: HttpUrlSchema.nullable(),
  isEnabled: z.boolean(),
  isEnterprise: z.boolean().optional(),
});

export type CloudConfigResponse = z.infer<typeof CloudConfigResponseSchema>;

/** Grouped schemas for server-side validation. */
export const UserSchemas = {
  Get: {
    Response: GetUserResponseSchema,
  },
  GetId: {
    Response: GetUserIdResponseSchema,
  },
  Update: {
    Request: UpdateUserRequestSchema,
    Response: UpdateUserResponseSchema,
  },
  ClearEmail: {
    Response: ClearUserEmailResponseSchema,
  },
  EmailStatus: {
    Query: GetEmailStatusQuerySchema,
    Response: GetEmailStatusResponseSchema,
  },
  Login: {
    Request: LoginRequestSchema,
    Response: LoginResponseSchema,
  },
  Logout: {
    Response: LogoutResponseSchema,
  },
  CloudConfig: {
    Response: CloudConfigResponseSchema,
  },
} as const;
