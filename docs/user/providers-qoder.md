# Qoder

Run the **Qoder CLI** (`qodercli` for Global, `qoderclicn` for China) in N1 Code with in-app OAuth sign-in or personal access tokens.

## Set up Qoder

1. Install `qodercli` (Global) or `qoderclicn` (China) on the host machine.
2. Open **Settings → Providers**, select the environment, enable **Qoder**, and set **Binary path** if the CLI isn't on `PATH` (or to select between `qodercli` and `qoderclicn`).
3. Authenticate in either of two ways:
   - **In-app OAuth**: Click **Sign in** in **Settings → Providers → Qoder** to open the browser sign-in flow and return automatically.
   - **Personal access token**: Set `QODER_PERSONAL_ACCESS_TOKEN` (for `qodercli`) or `QODERCN_PERSONAL_ACCESS_TOKEN` (for `qoderclicn`) in the instance's **Environment** settings.

## Multiple instances

Add separate Qoder instances in **Settings → Providers** if you use both Global (`qodercli`) and China (`qoderclicn`) accounts side by side.
