export interface ApiPayload<T = unknown> {
  success: boolean;
  data?: T;
  message?: string;
  code?: string;
}

export function jsonResponse<T = unknown>(
  status: number,
  payload: ApiPayload<T>,
  corsHeaders: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders,
    },
  });
}

export function okResponse<T = unknown>(
  data: T,
  corsHeaders: Record<string, string> = {},
  message?: string,
  status = 200
): Response {
  return jsonResponse(status, { success: true, data, ...(message ? { message } : {}) }, corsHeaders);
}

export function errorResponse(
  status: number,
  code: string,
  message: string,
  corsHeaders: Record<string, string> = {},
  data?: unknown
): Response {
  return jsonResponse(
    status,
    { success: false, code, message, ...(data !== undefined ? { data } : {}) },
    corsHeaders
  );
}
