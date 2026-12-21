export const APP_KEY_SETTINGS = [
  {
    name: "RELAY_TARGET_URL",
    label: "Relay Target URL",
    description: "HTTP or HTTPS endpoint for the WebSocket relay.",
    type: "password",
  },
  {
    name: "RELAY_SECRET_KEY",
    label: "Relay Secret Key",
    description: "Authenticates the API server with the WebSocket relay.",
    type: "password",
  },
  {
    name: "RELAY_PUBLIC_IP",
    label: "Relay Public IP",
    description: "IPv4 address Kotak should see as the relay's outbound egress IP. Read from Key Settings for each IP check.",
    type: "password",
  },
  {
    name: "MAILJET_API_KEY",
    label: "Mailjet API Key",
    description: "API key used by the email delivery service.",
    type: "password",
  },
  {
    name: "MAILJET_SECRET_KEY",
    label: "Mailjet Secret Key",
    description: "Secret key paired with the Mailjet API key.",
    type: "password",
  },
] as const;

export type AppKeySettingName = (typeof APP_KEY_SETTINGS)[number]["name"];
export type AppKeySettingFormValues = Record<AppKeySettingName, string>;
export const APP_KEY_SETTING_NAMES: readonly AppKeySettingName[] = APP_KEY_SETTINGS.map(({ name }) => name);

export const EMPTY_APP_KEY_SETTINGS: AppKeySettingFormValues = {
  RELAY_SECRET_KEY: "",
  MAILJET_API_KEY: "",
  MAILJET_SECRET_KEY: "",
  RELAY_TARGET_URL: "",
  RELAY_PUBLIC_IP: "",
};
