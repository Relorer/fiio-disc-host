# Включение WSL2 на этой машине (один раз, от администратора)

Симптом поломки: `wsl --install` и `wsl --version` падают с
`Class not registered / Wsl/CallMsi/Install / REGDB_E_CLASSNOTREG`,
хотя приложение Microsoft.WSL 2.7.10 уже установлено. Лечится включением
штатных компонентов Windows.

## Шаг 1. Административный терминал

Пуск → «Terminal» (или PowerShell) → правой кнопкой → **Запуск от имени
администратора**. Выполнить:

```powershell
dism /online /enable-feature /featurename:Microsoft-Windows-Subsystem-Linux /all /norestart
dism /online /enable-feature /featurename:VirtualMachinePlatform /all /norestart
```

Обе команды должны закончиться «The operation completed successfully».

## Шаг 2. Перезагрузка

Обычная перезагрузка Windows (компоненты включаются только после неё).

## Шаг 3. Продолжить сборку (уже от обычного пользователя)

После перезагрузки в PowerShell из корня репозитория:

```powershell
wsl --status                      # должен показать WSL 2 без ошибок
wsl --install -d Ubuntu-24.04 --web-download --no-launch
# дождаться установки Ubuntu, затем:
powershell -ExecutionPolicy Bypass -File scripts\wsl_build.ps1
```

Если `wsl --install` снова жалуется на магазин, alternative:
`wsl --download Ubuntu-24.04` / установка через Microsoft Store
(«Ubuntu 24.04 LTS»), либо `wsl --import` из tar-образа.

## Проверка после сборки

`scripts\wsl_build.ps1` кладёт пакет в `app\build\tfcard\apps\fiio-disc-podcasts\`.
Дальше следуйте [инструкции по установке](../README.ru.md).
## GitHub Release

GitHub Actions builds the firmware 2.73 ZIP on pushes to `main` and on version tags. To publish a version, tag the desired commit and push the tag:

```sh
git tag v1.0.1
git push origin v1.0.1
```

A successful tag build publishes `fiio-disc-podcasts.zip` on the Releases page.
