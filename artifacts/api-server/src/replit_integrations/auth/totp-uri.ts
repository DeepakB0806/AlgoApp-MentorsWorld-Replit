import speakeasy from "speakeasy";

export const TOTP_ISSUER = "MentorsWorld";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function getTotpLogoUrl(baseUrl: string): string {
  const base = new URL(baseUrl);
  const isLocalDevelopment =
    base.protocol === "http:" &&
    process.env.NODE_ENV === "development" &&
    LOCAL_HOSTS.has(base.hostname);

  if (base.protocol !== "https:" && !isLocalDevelopment) {
    throw new Error("TOTP logo URL must use HTTPS outside local Development");
  }

  if (base.username || base.password || base.search || base.hash) {
    throw new Error("TOTP logo base URL must not contain credentials or query data");
  }

  return new URL("/mw-logo.png", base).toString();
}

export function generateTotpUri(
  email: string,
  secret: string,
  baseUrl: string,
  issuer: string = TOTP_ISSUER,
): string {
  const uri = new URL(
    speakeasy.otpauthURL({
      secret,
      label: email,
      issuer,
      encoding: "base32",
    }),
  );
  const logoUrl = getTotpLogoUrl(baseUrl);

  // User-authorized experiment: this non-standard field may be ignored by authenticators.
  uri.searchParams.set("image", logoUrl);

  return uri.toString();
}
