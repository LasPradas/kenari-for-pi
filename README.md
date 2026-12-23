# kenari-for-pi

A [pi](https://pi.dev) package that connects [Kenari.id](https://kenari.id/docs) to the pi harness.

## What it adds

| Piece | What it does |
|---|---|
| Provider `kenari` | Adds the tool-capable chat models in Kenari's live catalog (`GET /v1/models`) that your active plan or coupon covers (from `GET /v1/account/quota` + `GET /api/plans`) to pi, called through `https://kenari.id/v1` (OpenAI Chat Completions). Thinking levels map to Kenari's `reasoning_effort`. |
| Tool `kenari_tools` | `kenari tools [query] --json`: lists Connect tools and their input schemas. |
| Tool `kenari_tool` | `kenari tool <name> --args <json> [--file] [--out] --json`: runs a Connect tool (web-search, ocr, transcribe and others). |
| Command `/kenari` | `whoami`, `status`, `doctor`, `tools`, `harnesses`, `plan`, `models` |

Purchases (`topup`, `plan buy`, `pack buy`) are left out on purpose: Kenari needs a TTY and a typed `yes` for them.

## Setup

```bash
# 1. Kenari CLI (needed for the tools and /kenari)
curl --proto '=https' --tlsv1.2 -LsSf https://kenari.id/install.sh | sh
kenari login

# 2. API key for the model provider (a kn-... key from the Kenari dashboard)
export KENARI_API_KEY=kn-...

# 3. Install the package
pi install git:github.com/alifannabal/kenari-for-pi   # or try once: pi -e git:github.com/alifannabal/kenari-for-pi
```

Then run `/model` and pick `kenari/<model>` (for example `kenari/glm-4-7-flash:free`), or start pi with `pi --model kenari/claude-sonnet-5-5`.

## Environment

| Variable | Purpose |
|---|---|
| `KENARI_API_KEY` | Key for the provider. The CLI tools use the CLI's own login (keychain), or this key if it is set. |
| `KENARI_BASE_URL` | Gateway override (default `https://kenari.id`) |
| `KENARI_BIN` | Path to the `kenari` binary if it is not on PATH |
| `KENARI_MODELS` | Optional comma-separated allowlist of model ids. Overrides the plan filter. |
| `KENARI_PLAN_ONLY` | Set to `0` to list the whole catalog instead of only the models your plan/coupon covers. With no key, no plan, or a restricted key, the whole catalog is listed. |
| `KENARI_IDR_PER_USD` | Optional. Converts Kenari's Rupiah prices into pi's USD cost display. When unset, pi shows cost 0; check real spend with `/kenari whoami`. |
