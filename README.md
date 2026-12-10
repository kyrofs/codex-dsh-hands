# codex-dsh-hands

Половинка моста: **Codex на Windows — оркестратор, dsh на Linux — руки**.
Codex получает четыре MCP-инструмента и запускает задачи dsh через
`dsh --profile headless --json`, продолжая сессии и убивая зависшие прогоны.

```
┌──────────── Windows ────────────┐        ┌──────────────── Linux ────────────────┐
│ Codex (GUI/CLI)                 │  ssh   │ sshd                                  │
│  └─ mcp_servers.dsh-hands ──────┼───────▶│  ~/.local/bin/codex-dsh-hands         │
│                                 │ stdio  │   └─ node server.mjs                  │
│                                 │◀───────┼────── dsh --profile headless --json    │
└─────────────────────────────────┘        └───────────────────────────────────────┘
```

## Что нужно

- Linux: `dsh` на PATH, `ssh`, `node` ≥ 20, рабочий профиль `headless`
  (проверка: `dsh --profile headless --json "say OK"` — должен быть настроен
  провайдер модели, иначе придёт `MISSING_CREDENTIAL`).
- Windows: Windows 10/11, Codex (GUI или CLI) с `config.toml` в
  `%USERPROFILE%\.codex\`, клиент `ssh.exe`.

## Установка

```bash
# 1. Linux: поставить сервер и обёртку, проверить локально
./install/linux.sh
```

Скрипт напечатает путь к обёртке и команду для Windows. Дальше:

```powershell
# 2. Windows: сгенерировать ключ, авторизовать его на Linux, прописать
#    mcp_servers.dsh-hands в config.toml и проверить, что Codex его видит
.\install\windows.ps1 -LinuxHost 192.168.1.10 -LinuxUser kyro
```

`ssh` один раз спросит пароль Linux-пользователя, чтобы дописать публичный
ключ в `~/.ssh/authorized_keys`. Если пароль недоступен — `-NoKeyCopy` и
добавьте ключ вручную (скрипт его напечатает).

Перезапустите Codex. Проверка: инструменты `mcp__dsh-hands__dsh_probe`,
`dsh_task`, `dsh_job`, `dsh_cancel`; в CLI — `codex mcp list`.

## Инструменты

| инструмент | что делает |
|---|---|
| `dsh_probe` | версия dsh, `DSH_HOME`, node, платформа, каталог по умолчанию |
| `dsh_task` | `dsh --profile headless --json`; `cwd` — абсолютный POSIX-путь; возвращает `answer`, `session_id`, `job_id` |
| `dsh_job` | опрос длинной задачи по `job_id` |
| `dsh_cancel` | SIGKILL всей группе процессов задачи |

`dsh_task` блокируется на `wait_sec` (по умолчанию 25 с), дальше — `state:
"running"` + `job_id`. `session_id` из ответа продолжает ту же сессию dsh
(каталог должен совпадать: dsh сверяет `cwd` сессии).

`approval_policy: "never"` — для автономных прогонов; по умолчанию политика
профиля (`ask`), и тогда задача может встать на аппруве, которого в headless
некому дать. `permission_mode` — имя пресета из профиля.

## Проверка без Codex

```bash
node bridge/server.mjs --selftest
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}' \
  | node bridge/server.mjs
```

## Как это устроено

- `bridge/core.mjs` — MCP stdio-сервер и менеджер процессов (лимит задач,
  таймауты, `SIGKILL` группы, хвосты вывода).
- `bridge/server.mjs` — парсит NDJSON dsh: `session`, `status`, `text`,
  `tool_call`, `final`; `reason` приходит объектом (`{kind:"error",error:{...}}`),
  поэтому ошибка хода превращается в `state:"failed"` и текст `dsh error: ...`
  даже при exit code 0. Задача уходит в stdin (`dsh headless ... -`), поэтому
  пользовательский текст не попадает в argv и не ломается на кавычках Windows.
- `install/linux.sh` — копия в `~/.local/lib/codex-dsh-hands`, обёртка в
  `~/.local/bin`, selftest против локального dsh.
- `install/windows.ps1` — ключ, копия ключа на Linux, управляемый блок в
  `config.toml` с маркерами, проверка `codex mcp list`.

## Частые проблемы

- `dsh error: ... MISSING_CREDENTIAL` → в профиле `headless` не настроен
  провайдер модели. Это не мост: сначала `dsh --profile headless "say OK"`.
- `Permission denied (publickey)` → ключ не в `authorized_keys` или sshd
  запрещает pubkey (`PubkeyAuthentication yes` в `/etc/ssh/sshd_config`).
- Codex не видит сервер → GUI мог читать другой `CODEX_HOME`; проверьте
  `%USERPROFILE%\.codex\config.toml` и `codex mcp list`.
- Задача висит на аппруве → передайте `approval_policy: "never"` или настройте
  пресет без аппрувов в профиле headless.

## Удаление

```bash
./install/linux.sh --uninstall          # убирает ~/.local/lib/... и обёртку
```

На Windows удалите блок `# >>> codex-dsh-hands:managed >>>` из `config.toml`
(или восстановите `.bak`), ключ — по желанию.

## Тесты

```bash
node test/mcp.mjs    # handshake, задача, resume, error-reason, cancel
```
