import axios, { type AxiosInstance, type AxiosRequestConfig, type AxiosResponse } from "axios";
import https from "https";
import { logger } from "../utils/logger.js";
import { AdtError, ConnectionError } from "../utils/errors.js";
import { XMLParser } from "fast-xml-parser";

export interface AdtConfig {
  host: string;
  port: number;
  client: string;
  user: string;
  password: string;
  lang: string;
  sslVerify: boolean;
}

const XML_PARSER = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  allowBooleanAttributes: true,
  parseAttributeValue: false,
  parseTagValue: false,
  trimValues: true,
  processEntities: false,
  removeNSPrefix: true,
});

export function loadConfig(): AdtConfig {
  const required = ["SAP_HOST", "SAP_USER", "SAP_PASSWORD"] as const;
  for (const key of required) {
    if (!process.env[key]) {
      throw new ConnectionError(`Missing required environment variable: ${key}`);
    }
  }
  return {
    host: process.env["SAP_HOST"]!,
    port: parseInt(process.env["SAP_PORT"] ?? "44300", 10),
    client: process.env["SAP_CLIENT"] ?? "000",
    user: process.env["SAP_USER"]!,
    password: process.env["SAP_PASSWORD"]!,
    lang: process.env["SAP_LANG"] ?? "EN",
    sslVerify: process.env["SAP_SSL_VERIFY"] !== "false",
  };
}

class AdtClient {
  private readonly http: AxiosInstance;
  private csrfToken: string | null = null;
  private readonly config: AdtConfig;
  private readonly baseUrl: string;

  constructor(config: AdtConfig) {
    this.config = config;
    this.baseUrl = `https://${config.host}:${config.port}/sap/bc/adt`;

    const agent = new https.Agent({
      rejectUnauthorized: config.sslVerify,
      keepAlive: true,
      maxSockets: 10,
    });

    const basicAuth = Buffer.from(`${config.user}:${config.password}`).toString("base64");

    this.http = axios.create({
      baseURL: this.baseUrl,
      httpsAgent: agent,
      timeout: 30_000,
      headers: {
        Authorization: `Basic ${basicAuth}`,
        "sap-client": config.client,
        "Accept-Language": config.lang,
        "Cache-Control": "no-cache",
      },
      withCredentials: true,
    });

    this.http.interceptors.response.use(
      (res) => res,
      async (err: unknown) => {
        if (axios.isAxiosError(err)) {
          const status = err.response?.status;
          if ((status === 401 || status === 403) && this.csrfToken !== null) {
            logger.warn("CSRF token expired, refreshing", { status });
            this.csrfToken = null;
            await this.fetchCsrfToken();
            const cfg = err.config;
            if (cfg) {
              cfg.headers["x-csrf-token"] = this.csrfToken;
              return this.http.request(cfg);
            }
          }
          const body = err.response?.data as string | undefined;
          const adtMsg = this.extractAdtErrorMessage(body);
          const message = `ADT HTTP ${status ?? "unknown"}: ${adtMsg ?? err.message}`;
          logger.debug("ADT error response body", { status, body: String(body ?? "").substring(0, 500) });
          throw new AdtError(message, status, adtMsg, String(body ?? "").substring(0, 1000));
        }
        throw err;
      }
    );
  }

  private extractAdtErrorMessage(body: string | undefined): string | undefined {
    if (!body) return undefined;
    try {
      const parsed = XML_PARSER.parse(body) as Record<string, unknown>;
      const exc = parsed["atom:exception"] as Record<string, unknown> | undefined;
      if (exc) {
        return String(exc["atom:message"] ?? exc["message"] ?? "");
      }
      const err = parsed["error"] as Record<string, unknown> | undefined;
      if (err) {
        const msg = err["message"] as Record<string, unknown> | string | undefined;
        if (typeof msg === "object" && msg !== null) {
          return String(msg["#text"] ?? "");
        }
        return String(msg ?? "");
      }
    } catch {
      return body.substring(0, 200);
    }
    return undefined;
  }

  async fetchCsrfToken(): Promise<void> {
    logger.debug("Fetching CSRF token");
    const res = await this.http.get<void>("/core/discovery", {
      headers: { "x-csrf-token": "Fetch" },
    });
    const token = res.headers["x-csrf-token"] as string | undefined;
    if (!token || token === "Required") {
      throw new ConnectionError("Failed to obtain CSRF token from SAP system");
    }
    this.csrfToken = token;
    logger.debug("CSRF token obtained");

    const setCookie = res.headers["set-cookie"] as string | string[] | undefined;
    if (setCookie) {
      const cookieHeader = Array.isArray(setCookie)
        ? setCookie.map((c) => c.split(";")[0]).join("; ")
        : (setCookie as string).split(";")[0];
      this.http.defaults.headers["Cookie"] = cookieHeader;
    }
  }

  async get<T = unknown>(path: string, config?: AxiosRequestConfig): Promise<T> {
    const res = await this.http.get<T>(path, config);
    return res.data;
  }

  async post<T = unknown>(
    path: string,
    data?: unknown,
    config?: AxiosRequestConfig
  ): Promise<AxiosResponse<T>> {
    if (!this.csrfToken) await this.fetchCsrfToken();
    return this.http.post<T>(path, data, {
      ...config,
      headers: {
        "x-csrf-token": this.csrfToken!,
        ...(config?.headers as Record<string, string> | undefined),
      },
    });
  }

  async put<T = unknown>(
    path: string,
    data?: unknown,
    config?: AxiosRequestConfig
  ): Promise<AxiosResponse<T>> {
    if (!this.csrfToken) await this.fetchCsrfToken();
    return this.http.put<T>(path, data, {
      ...config,
      headers: {
        "x-csrf-token": this.csrfToken!,
        ...(config?.headers as Record<string, string> | undefined),
      },
    });
  }

  async delete<T = unknown>(
    path: string,
    config?: AxiosRequestConfig
  ): Promise<AxiosResponse<T>> {
    if (!this.csrfToken) await this.fetchCsrfToken();
    return this.http.delete<T>(path, {
      ...config,
      headers: {
        "x-csrf-token": this.csrfToken!,
        ...(config?.headers as Record<string, string> | undefined),
      },
    });
  }

  getConfig(): AdtConfig {
    return this.config;
  }

  parseXml<T = unknown>(xml: string): T {
    return XML_PARSER.parse(xml) as T;
  }
}

let clientInstance: AdtClient | null = null;

export function getClient(): AdtClient {
  if (!clientInstance) {
    const config = loadConfig();
    clientInstance = new AdtClient(config);
  }
  return clientInstance;
}

export function resetClient(): void {
  clientInstance = null;
}
