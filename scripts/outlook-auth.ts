import { setTimeout } from 'node:timers/promises';
import { ConfigurationError } from './import';

const scope = 'Mail.Read User.Read offline_access';
const expired = 'Microsoft sign-in expired. Run the command again for a new code.';
const failed = 'Microsoft sign-in failed. Check the app, tenant and consent, then run the command again.';

type Tokens = { access_token: string; refresh_token?: string; expires_in: number; error?: string };
type Device = { device_code: string; user_code: string; verification_uri: string; expires_in: number; interval?: number };

function milliseconds(seconds: number) {
  if (!Number.isInteger(seconds) || seconds <= 0 || seconds * 1000 > 2_147_483_647) throw new ConfigurationError(failed);
  return seconds * 1000;
}

export async function signIn() {
  const { OUTLOOK_CLIENT_ID: client, OUTLOOK_TENANT: tenant = 'common' } = process.env;
  if (!client || !/^[a-z0-9][a-z0-9.-]*$/i.test(tenant)) {
    throw new ConfigurationError('Set OUTLOOK_CLIENT_ID and check OUTLOOK_TENANT.');
  }

  const post = async <T>(endpoint: 'devicecode' | 'token', fields: Record<string, string>): Promise<T> => {
    try {
      const response = await fetch(`https://login.microsoftonline.com/${tenant}/oauth2/v2.0/${endpoint}`, {
        method: 'POST', body: new URLSearchParams({ client_id: client, ...fields }),
        redirect: 'error', signal: AbortSignal.timeout(30_000),
      });
      const data = await response.json();
      if (data && (response.ok || (endpoint === 'token' && typeof data.error === 'string'))) return data;
    } catch {
      throw new ConfigurationError('Cannot reach Microsoft sign-in. Check the connection and try again.');
    }
    throw new ConfigurationError(failed);
  };

  const start = Date.now();
  const device = await post<Device>('devicecode', { scope });
  if (typeof device.device_code !== 'string' || !device.device_code || typeof device.user_code !== 'string' ||
      !device.user_code || typeof device.verification_uri !== 'string' || !device.verification_uri.startsWith('https://')) {
    throw new ConfigurationError(failed);
  }
  const deadline = start + milliseconds(device.expires_in);
  let interval = milliseconds(device.interval === undefined ? 5 : device.interval);
  console.error(`Open ${device.verification_uri} and enter ${device.user_code}. Waiting for Microsoft sign-in.`);

  function credentials(tokens: Tokens, previous?: string) {
    const refresh = tokens.refresh_token ?? previous;
    if (typeof tokens.access_token !== 'string' || !tokens.access_token || typeof refresh !== 'string' || !refresh) {
      throw new ConfigurationError(failed);
    }
    return { access: tokens.access_token, refresh, expires: Date.now() + milliseconds(tokens.expires_in) };
  }

  let current: ReturnType<typeof credentials>;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new ConfigurationError(expired);
    await setTimeout(Math.min(interval, remaining));
    if (Date.now() >= deadline) throw new ConfigurationError(expired);
    const result = await post<Tokens>('token', {
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: device.device_code,
    });
    if (result.error === 'authorization_pending') continue;
    if (result.error === 'slow_down') {
      interval += 5000;
      continue;
    }
    if (result.error === 'authorization_declined' || result.error === 'access_denied') {
      throw new ConfigurationError('Microsoft sign-in declined. Check consent with your administrator and try again.');
    }
    if (result.error === 'expired_token') throw new ConfigurationError(expired);
    current = credentials(result);
    break;
  }

  return async (force = false) => {
    if (force || Date.now() >= current.expires - 30_000) {
      const result = await post<Tokens>('token', { grant_type: 'refresh_token', refresh_token: current.refresh, scope });
      current = credentials(result, current.refresh);
    }
    return current.access;
  };
}
