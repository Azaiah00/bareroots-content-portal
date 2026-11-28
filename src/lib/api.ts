/** Thin fetch wrapper: JSON in/out, bearer token, friendly errors. */

const TOKEN_KEY = "br-portal-token";

export const getToken = (): string | null => {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
};
export const setToken = (t: string | null) => {
  try {
    if (t) localStorage.setItem(TOKEN_KEY, t);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* private mode */
  }
};

export class ApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, message: string, code = "error") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** The workspace the app is acting in; sent with every request so new records land in it. */
let activeBrand = "bareroots";
export const setApiBrand = (b: string) => {
  activeBrand = b;
};

type Listener = () => void;
const unauthorizedListeners = new Set<Listener>();
export const onUnauthorized = (fn: Listener) => {
  unauthorizedListeners.add(fn);
  return () => unauthorizedListeners.delete(fn);
};

export const api = async <T = any>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> => {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string>) };
  const token = getToken();
  if (token) headers.authorization = `Bearer ${token}`;
  headers["x-portal-brand"] = activeBrand;
  let body = init.body;
  if (init.json !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(init.json);
  }
  let res: Response;
  try {
    res = await fetch(path, { ...init, headers, body });
  } catch {
    throw new ApiError(0, "No connection — check your signal and try again.", "offline");
  }
  const renewed = res.headers.get("x-portal-token");
  if (renewed) setToken(renewed);
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    if (res.status === 401) {
      setToken(null);
      unauthorizedListeners.forEach((fn) => fn());
    }
    throw new ApiError(res.status, data?.error || `Request failed (${res.status})`, data?.code || "error");
  }
  return data as T;
};
