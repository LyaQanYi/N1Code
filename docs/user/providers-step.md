# Step Code

Run the **Step Code CLI** (`step`) in N1 Code with in-app browser OAuth sign-in or an API key.

## Set up Step Code

1. Install the Step Code CLI on the host machine.
2. Open **Settings → Providers**, select the environment, enable **Step Code**, and set **Binary path** if `step` isn't on `PATH`.
3. Authenticate in either of two ways:
   - **In-app OAuth**: Click **Sign in** in **Settings → Providers → Step Code** and choose **Step Plan (China)** or **Step Plan (Overseas)** to complete browser login (or run `step login` on the host).
   - **API key**: Set `STEP_API_KEY` in the provider instance's **Environment** settings. Remove `STEP_API_KEY` if you want to switch back to browser OAuth sign-in.

## Optional environment variables

- `STEP_BASE_URL`: Override the API base URL.
- `STEP_CODING_AGENT_DIR`: Override Step Code's data directory for isolating multiple instances.
