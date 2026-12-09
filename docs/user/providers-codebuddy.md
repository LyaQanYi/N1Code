# CodeBuddy

Run **CodeBuddy** / **WorkBuddy** (`@tencent-ai/codebuddy-code`, `codebuddy`) in N1 Code with in-app OAuth sign-in, quota tracking, or API keys.

## Set up CodeBuddy

1. Install the CodeBuddy / WorkBuddy CLI (`npm i -g @tencent-ai/codebuddy-code`) on the host machine.
2. Open **Settings → Providers**, select the environment, enable **CodeBuddy**, and set **Binary path** if `codebuddy` isn't on `PATH`.
3. Authenticate in either of two ways:
   - **In-app OAuth**: Click **Sign in** in **Settings → Providers → CodeBuddy** to run the ACP authentication flow and complete browser login.
   - **API key / token**: Set `CODEBUDDY_API_KEY` or `CODEBUDDY_AUTH_TOKEN` in the instance's **Environment** settings.

## Optional environment variables

- `CODEBUDDY_INTERNET_ENVIRONMENT`: Select the target environment when using enterprise or custom endpoints.
- `CODEBUDDY_CONFIG_DIR`: Override CodeBuddy's config directory to isolate multiple instances.
