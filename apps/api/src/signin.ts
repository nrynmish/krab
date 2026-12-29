type Environment = Record<string, string | undefined>;
const names = { github: "GitHub", google: "Google" };
export type Provider = keyof typeof names;
const supported = Object.keys(names) as Provider[];

// GitHub numbers its accounts. Google promises only a short ASCII string, but it
// is never an email address.
const accounts: Record<Provider, RegExp> = {
  github: /^[1-9]\d*$/,
  google: /^[\w-]{1,255}$/,
};
/** Messages give the position of an entry. Its text may be an account ID. */
function parseFounders(list: string, problems: string[]) {
  const founders = new Set<string>();
  list.split(",").forEach((text, i) => {
    const entry = text.trim();
    if (!entry) return;
    const at = entry.indexOf(":");
    const provider = supported.find((name) => name === entry.slice(0, at));
    const id = entry.slice(at + 1);
    const where = `Entry ${i + 1} of FOUNDERS`;
    if (!provider)
      problems.push(`${where} must start with github: or google:.`);
    else if (!id)
      problems.push(`${where} has no account ID after ${provider}:.`);
    else if (!accounts[provider].test(id))
      problems.push(
        provider === "github"
          ? `${where} needs the numeric GitHub account ID, not a user name.`
          : `${where} needs the Google account ID, not an email address.`,
      );
    else founders.add(entry);
  });
  return [...founders];
}

/**
 * Read who may sign in and how. Throws one error that lists every problem by the
 * name of its variable, never with a value.
 */
export function signInSettings(env: Environment) {
  const problems: string[] = [];
  const unconfigured: Provider[] = [];
  const providers = supported.filter((provider) => {
    const variables = ["ID", "SECRET"].map(
      (part) => `AUTH_${provider.toUpperCase()}_${part}`,
    );
    const missing = variables.filter((name) => !env[name]?.trim());
    if (missing.length === 1) {
      const [present] = variables.filter((name) => name !== missing[0]);
      problems.push(
        `${names[provider]} sign-in is incomplete: ${missing[0]} is missing. Set it, or remove ${present} to leave ${names[provider]} out.`,
      );
    } else if (missing.length) unconfigured.push(provider);
    return !missing.length;
  });
  const founders = parseFounders(env.FOUNDERS ?? "", problems);
  if (env.NODE_ENV === "production") {
    if (!env.ORIGIN?.startsWith("https://"))
      problems.push("ORIGIN must be an https:// address.");
    if ((env.AUTH_SECRET ?? "").length < 32)
      problems.push("AUTH_SECRET must have at least 32 characters.");
    if (unconfigured.length === supported.length)
      problems.push(
        "No sign-in provider is configured. Set AUTH_GITHUB_ID and AUTH_GITHUB_SECRET, or AUTH_GOOGLE_ID and AUTH_GOOGLE_SECRET.",
      );
    if (!env.FOUNDERS?.replace(/[\s,]/g, ""))
      problems.push("FOUNDERS must name at least one account.");
  }
  if (problems.length)
    throw Error(["Invalid sign-in configuration", ...problems].join("\n- "));
  return {
    providers,
    unconfigured,
    founders,
    /** Founders are named here, but cannot sign in. */
    unreachable: unconfigured.filter((provider) =>
      founders.some((founder) => founder.startsWith(provider + ":")),
    ),
  };
}

/**
 * - configuration: the provider refuses this deployment. An operator must act.
 * - provider: the provider failed or could not be reached.
 * - callback: this attempt cannot be completed. Starting again may help.
 * - cancelled: the person declined at the provider.
 * - rejected: the account was verified, but may not enter.
 */
export type Category =
  | "configuration"
  | "provider"
  | "callback"
  | "cancelled"
  | "rejected"
  | "unexpected";

// Error codes of OAuth and of GitHub. Anything else in a response stays out of
// the log.
const codes: Record<string, Category> = {
  access_denied: "cancelled",
  invalid_client: "configuration",
  unauthorized_client: "configuration",
  incorrect_client_credentials: "configuration",
  redirect_uri_mismatch: "configuration",
  application_suspended: "configuration",
  invalid_request: "configuration",
  invalid_scope: "configuration",
  unsupported_grant_type: "configuration",
  unsupported_response_type: "configuration",
  invalid_grant: "callback",
  bad_verification_code: "callback",
  server_error: "provider",
  temporarily_unavailable: "provider",
};
// Auth.js names its errors by type.
const types: Record<string, Category> = {
  InvalidCheck: "callback",
  MissingCSRF: "callback",
  InvalidCallbackUrl: "callback",
  JWTSessionError: "callback",
  CallbackRouteError: "callback",
  OAuthCallbackError: "provider",
  OAuthProfileParseError: "provider",
  AccessDenied: "rejected",
  MissingSecret: "configuration",
  InvalidEndpoints: "configuration",
  UntrustedHost: "configuration",
};
type Failure = {
  type?: string;
  name?: string;
  code?: unknown;
  error?: unknown;
  status?: unknown;
  cause?: Failure & { err?: Failure; body?: { error?: unknown } };
};

/**
 * Sort a failure reported by Auth.js. `redirected` is the error parameter that
 * the provider added to the callback URL. Auth.js drops it from its own error.
 */
export function classify(
  error: unknown,
  redirected?: unknown,
): { category: Category; code?: string } {
  const failure = error as Failure;
  const source = failure.cause?.err ?? failure;
  const reported =
    failure.type === "OAuthCallbackError"
      ? redirected
      : // GitHub reports errors in a response with status 200.
        (source.error ?? source.cause?.body?.error);
  if (typeof reported === "string") {
    const category = Object.hasOwn(codes, reported) && codes[reported];
    if (category) return { category, code: reported };
    return { category: "provider", code: "unknown_error" };
  }
  const status = Number(source.status ?? source.cause?.status);
  // Only the client's own credentials are checked with this status.
  if (status === 401)
    return { category: "configuration", code: "invalid_client" };
  if (status >= 400) return { category: "provider", code: "http_" + status };
  const unreachable =
    source.name === "TimeoutError" ||
    // What fetch throws when there is no response.
    (source.name === "TypeError" && typeof source.cause?.code === "string");
  if (unreachable) return { category: "provider", code: "unreachable" };
  const { type } = failure;
  if (type && Object.hasOwn(types, type))
    return { category: types[type], code: type };
  return { category: "unexpected" };
}
