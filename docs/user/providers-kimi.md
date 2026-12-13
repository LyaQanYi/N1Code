# Kimi Code

Run the **Kimi Code CLI** (`kimi`) in N1 Code with in-app Device Flow OAuth sign-in or an API key.

## Set up Kimi Code

1. Install the Kimi Code CLI on the host machine.
2. Open **Settings → Providers**, select the environment, enable **Kimi Code**, and set **Binary path** if `kimi` isn't on `PATH`.
3. Authenticate in either of two ways:
   - **In-app OAuth (Device Flow)**: Click **Sign in** in **Settings → Providers → Kimi Code**, choose **Mainland China** or **Global**, and approve the verification URL in your browser.
   - **API key**: Set `KIMI_API_KEY` in the instance's **Environment** settings instead of OAuth login.

## Multiple instances and environment variables

- **Home directory (`KIMI_CODE_HOME`)**: Override Kimi Code's data and credentials directory (default `~/.kimi-code`) via the instance's **Home directory** setting or `KIMI_CODE_HOME` in **Environment** to isolate separate accounts and sessions.
- **Host `KIMI_API_KEY` isolation**: The default Kimi Code instance (with no custom **Home directory**) inherits `KIMI_API_KEY` from the host environment by default. Additional instances and instances with a custom **Home directory** strip inherited host `KIMI_API_KEY` by default so each account can sign in and out independently with OAuth (or configure its own per-instance `KIMI_API_KEY` in **Environment**). Enable **Inherit host `KIMI_API_KEY`** on an instance if you intentionally want it to reuse the host environment's key.
