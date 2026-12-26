import { ulid } from 'ulid';

export const newId = () => ulid().toLowerCase();

export async function localApi(workspace: string) {
  const origin = 'http://127.0.0.1:18946';
  const session = await fetch(origin + '/__test/fixture-session', { method: 'POST', redirect: 'error' });
  if (!session.ok) throw new Error(`Local fixture session failed: ${session.status}`);
  const { cookie } = await session.json();
  return async function request<T>(path: string, body: unknown, method = 'POST'): Promise<T> {
    const response = await fetch(origin + path.replace(':ws', workspace), {
      method, redirect: 'error', body: JSON.stringify(body),
      headers: {
        'Content-Type': 'application/json', 'Miloa-Version': '2026-11-18',
        'x-miloa-collaboration-epoch': 'v3', Origin: 'http://localhost:5173',
        Cookie: `__Host-miloa_session=${cookie}`,
      },
    });
    if (!response.ok) throw new Error(`${path} ${response.status} ${await response.text()}`);
    return response.json();
  };
}
