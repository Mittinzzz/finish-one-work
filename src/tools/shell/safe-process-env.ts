const SENSITIVE_ENV_PATTERN =
  /(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE|SESSION|PRIVATE|CERT)/i;

const NETWORK_ENV_PATTERN = /^(?:HTTP|HTTPS|ALL|NO)_PROXY$/i;

export function safeProcessEnv(
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const safe: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (SENSITIVE_ENV_PATTERN.test(name) || NETWORK_ENV_PATTERN.test(name)) continue;
    safe[name] = value;
  }
  safe.CI = "true";
  safe.npm_config_offline = "true";
  safe.npm_config_audit = "false";
  safe.npm_config_fund = "false";
  safe.HTTP_PROXY = "";
  safe.HTTPS_PROXY = "";
  safe.ALL_PROXY = "";
  safe.NO_PROXY = "*";
  return safe;
}
