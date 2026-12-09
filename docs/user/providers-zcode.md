# ZCode

Run the **ZCode CLI** (`zcode`) in N1 Code with in-app OAuth sign-in or API keys for BigModel (China) and Z.AI (Global).

## Set up ZCode

1. Install the ZCode CLI (or ZCode desktop app) on the host machine.
2. Open **Settings → Providers**, select the environment, enable **ZCode**, and set **Binary path** if `zcode` isn't on `PATH`.
3. Sign in directly from **Settings → Providers → ZCode** using **BigModel (China)** or **Z.AI (Global)** OAuth, or configure an API key in the instance's **Environment** settings:
   - `BIGMODEL_API_KEY`: Authenticates BigModel (China) without browser login.
   - `ZAI_API_KEY`: Authenticates Z.AI (Global) without browser login.
   - `ZCODE_BIGMODEL_USAGE_API_KEY`: Optional sensitive key used exclusively to query Coding Plan / Start Plan usage quotas while keeping OAuth sign-in active (ZCode CLI's local OAuth session does not expose plan quota endpoints).
   - `ZCODE_DATA_BASE_DIR` / `ZCODE_HOME`: Optional overrides for ZCode's data/home directory.

## Notes

- **In-app OAuth & macOS Keychain**: On macOS, N1 Code automatically prefers ZCode's bundled `ZCode Helper.app` (`LSUIElement=1`) when launching `zcode.cjs` so OS Keychain access works without spawning extra Dock icons.
- **Headless servers**: If OS credential storage is unavailable on a headless Linux host, set `ZCODE_CREDENTIAL_SECRET` (or `ZCODE_CREDENTIAL_SECRET_FILE`) or authenticate via API key.
