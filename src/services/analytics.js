import { invokeEdgeFunction } from './supabase';
import { getAnalyticsSummary, recordAnalyticsEvent } from './scholarships';

export { getAnalyticsSummary, recordAnalyticsEvent };

export async function subscribeToAlerts({ email, preferences, honeypot = '', turnstileToken = '' }) {
  return invokeEdgeFunction('public-intake', {
    method: 'POST',
    body: {
      action: 'subscribe',
      email,
      preferences,
      honeypot,
      turnstileToken,
    },
    requireAuth: false,
  });
}

export async function submitContactInquiry({
  name,
  email,
  subject,
  message,
  honeypot = '',
  turnstileToken = '',
}) {
  return invokeEdgeFunction('public-intake', {
    method: 'POST',
    body: {
      action: 'contact',
      name,
      email,
      subject,
      message,
      honeypot,
      turnstileToken,
    },
    requireAuth: false,
  });
}
