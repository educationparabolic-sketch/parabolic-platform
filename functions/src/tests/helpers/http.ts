interface MockRequestOverrides {
  body?: unknown;
  headers?: Record<string, string>;
  method?: string;
  originalUrl?: string;
  params?: Record<string, string>;
  path?: string;
  query?: Record<string, string>;
  rawBody?: Buffer | string;
  url?: string;
}

export interface MockResponse {
  headers: Record<string, string>;
  set: (name: string, value: string) => MockResponse;
  vary: (name: string) => MockResponse;
  body: unknown;
  json: (value: unknown) => MockResponse;
  status: (statusCode: number) => MockResponse;
  statusCode: number;
}

export const createMockResponse = (): MockResponse => {
  const response: MockResponse = {
    headers: {},
    set(name, value) {
      response.headers[name.toLowerCase()] = value;
      return response;
    },
    vary(name) {
      const fields = new Set((this.headers.vary ?? "").split(",").filter(Boolean));
      fields.add(name);
      this.headers.vary = [...fields].join(", ");
      return response;
    },
    body: undefined,
    json(value: unknown) {
      response.body = value;
      return response;
    },
    status(statusCode: number) {
      response.statusCode = statusCode;
      return response;
    },
    statusCode: 200,
  };

  return response;
};

export const createMockRequest = (
  overrides: MockRequestOverrides = {},
): Record<string, unknown> => {
  const headers = Object.fromEntries(
    Object.entries(overrides.headers ?? {}).map(([key, value]) => [
      key.toLowerCase(),
      value,
    ]),
  );
  const path = overrides.path ?? "/";

  return {
    body: overrides.body ?? {},
    get(name: string) {
      return headers[name.toLowerCase()];
    },
    header(name: string) {
      return headers[name.toLowerCase()];
    },
    headers,
    ip: "127.0.0.1",
    method: overrides.method ?? "POST",
    originalUrl: overrides.originalUrl ?? path,
    params: overrides.params ?? {},
    path,
    query: overrides.query ?? {},
    rawBody:
      overrides.rawBody instanceof Buffer ?
        overrides.rawBody :
        typeof overrides.rawBody === "string" ?
          Buffer.from(overrides.rawBody, "utf8") :
          Buffer.from(JSON.stringify(overrides.body ?? {}), "utf8"),
    url: overrides.url ?? path,
  };
};
