# MiniMax Code

Run the **MiniMax Code CLI** (`mcode`) in N1 Code with in-app OAuth sign-in or an API key.

## Set up MiniMax Code

1. Install the MiniMax Code CLI (`mcode`) on the host machine.
2. Open **Settings → Providers**, select the environment, enable **MiniMax Code**, and set **Binary path** if `mcode` isn't on `PATH`.
3. Authenticate in either of two ways:
   - **In-app OAuth**: Click **Sign in** in **Settings → Providers → MiniMax Code** and choose **China (`cn`)** or **Global (`global`)** to complete browser login.
   - **API key**: Set `MINIMAX_API_KEY` in the instance's **Environment** settings instead of OAuth login.

## Optional environment variables

- `MINIMAX_DATA_DIR`: Override MiniMax Code's data directory (default `~/.minimax`) to isolate multiple instances.
