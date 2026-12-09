# Kimi Code

Run the **Kimi Code CLI** (`kimi`) in N1 Code with in-app Device Flow OAuth sign-in or an API key.

## Set up Kimi Code

1. Install the Kimi Code CLI on the host machine.
2. Open **Settings → Providers**, select the environment, enable **Kimi Code**, and set **Binary path** if `kimi` isn't on `PATH`.
3. Authenticate in either of two ways:
   - **In-app OAuth (Device Flow)**: Click **Sign in** in **Settings → Providers → Kimi Code**, choose **Mainland China** or **Global**, and approve the verification URL in your browser.
   - **API key**: Set `KIMI_API_KEY` in the instance's **Environment** settings instead of OAuth login.

## Optional environment variables

- `KIMI_HOME`: Override Kimi Code's data directory (default `~/.kimi-code`) to isolate multiple instances.
