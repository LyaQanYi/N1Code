# Qoder

Run the **Qoder CLI** (`qodercli` for Global, `qoderclicn` for China) in N1 Code with in-app OAuth sign-in or personal access tokens.

## Set up Qoder

1. Install `qodercli` (Global) or `qoderclicn` (China) on the host machine.
2. Open **Settings → Providers**, select the environment, enable **Qoder**, and choose **Edition**:
   - **Global (`qodercli`)**: defaults to `qodercli`, stores CLI sign-in credentials under `~/.qoder/.auth/user`, and reads `QODER_PERSONAL_ACCESS_TOKEN`.
   - **CN (`qoderclicn`)**: defaults to `qoderclicn`, stores CLI sign-in credentials under `~/.qoder-cn/.auth/user`, and reads `QODERCN_PERSONAL_ACCESS_TOKEN`.
3. Leave **Binary path** blank unless the matching CLI binary is outside `PATH`. Setting **Binary path** alone does **not** switch Edition or credential directories—if **Binary path** and **Edition** disagree (for example `qoderclicn` with **Edition** set to Global), N1 Code warns and blocks sign-in and sign-out until they match so credentials for the other region are never overwritten or deleted.
4. Authenticate in either of two ways:
   - **In-app OAuth**: Click **Sign in** in **Settings → Providers → Qoder** to open the browser sign-in flow and return automatically.
   - **Personal access token**: Set `QODER_PERSONAL_ACCESS_TOKEN` (Global) or `QODERCN_PERSONAL_ACCESS_TOKEN` (CN) in the instance's **Environment** settings.

## Multiple instances

Add separate Qoder instances in **Settings → Providers** if you use Global (`qodercli`) and China (`qoderclicn`) accounts side by side, and set each instance's **Edition** to match its region. To isolate multiple accounts within the same edition, also set a distinct **Config directory** (`--config-dir`, or `QODER_CONFIG_DIR` / `QODERCN_CONFIG_DIR`) per instance.
