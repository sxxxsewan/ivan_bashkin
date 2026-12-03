# Ivan Bashkin — библиотечные выдачи

## Назначение
Приложение предназначено для учета читателей, книг, экземпляров и выдач в библиотеке. Оно предоставляет защищенный API для регистрации возвратов и штрафов, а также веб-интерфейс для просмотра выдач и сводных показателей.

## Требования
- Python 3.11 или новее (версия, указанная в проекте; совместимость следует подтвердить запуском).
- PostgreSQL 16.
- Docker и Docker Compose.

## Установка и запуск
Выполняйте команды из терминала в родительской папке, где требуется клонировать репозиторий:
```bash
git clone https://github.com/sxxxsewan/ivan_bashkin.git
cd ivan_bashkin
python -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env
docker compose up -d
alembic upgrade head
python seed.py --type=small
uvicorn app.main:app --reload
```
Для рабочего набора вместо малого используйте `python seed.py --type=large`. Seed удаляет прежние данные и заполняет базу заново; учебная учетная запись `admin` / `admin123` создается каждым запуском.

## Переменные окружения
Файл `.env.example` содержит только демонстрационные значения. Перед развертыванием задайте собственный случайный `SECRET_KEY`; строка `changeme` для этого не подходит.

| Переменная | Пример | Назначение |
|---|---|---|
| `DATABASE_URL` | `postgresql+psycopg2://app:changeme@localhost:5432/ivan_bashkin` | Подключение SQLAlchemy к PostgreSQL; имя базы содержит `ivan_bashkin`. |
| `SECRET_KEY` | `changeme` | Ключ подписи JWT; замените длинным случайным значением. |

Compose создает PostgreSQL 16 с локальными параметрами из `docker-compose.yml`. Примерные пароль и JWT-ключ предназначены только для локального учебного запуска. В исходниках оставлен development-only fallback `development-only-secret-key-change-me`; за пределами локальной разработки обязательно задайте `SECRET_KEY`.

## Проверка работоспособности
- Веб-интерфейс: `http://localhost:8000/`. Три экрана доступны после входа: список с фильтрами и страницами, карточка выдачи, сводка.
- Учетная запись после заполнения базы: `admin` / `admin123`.
- Тесты из корня: `pytest`.
- Замеры (после запуска API и заполнения указанного набора): `python benchmark.py --dataset small --requests 30 --warmup 5`; для рабочего набора передайте `--dataset large`. Скрипт добавляет строки в `benchmark_results.csv`, прогрев в статистику не включается. Перед каждым отдельным замером повторно запустите соответствующий `seed.py`: benchmark подготавливает выдачи для POST-операций и оставляет часть новых выдач активными.
- `parameter_bytes` в таблице и CSV — байты query/form/JSON-параметров и ID в пути, без фиксированной части URL.
- Числа производительности до фактического запуска не собраны: `TODO: заполнить после запуска benchmark.py`.
- Документация API также доступна по адресу `http://localhost:8000/docs`; Swagger UI не заменяет веб-интерфейс.
- Нагрузочный сценарий k6 для смешанного и тяжёлого профилей находится в [`load/library.js`](./load/library.js); порядок испытаний и сохранения результатов описан в ноутбуке [`notebooks/dz2_run.ipynb`](./notebooks/dz2_run.ipynb). Запуск из корня: `cd notebooks && jupyter nbconvert --to notebook --execute --inplace dz2_run.ipynb`.

## Программный интерфейс
Все операции, кроме входа, требуют `Authorization: Bearer <access_token>`. Срок действия JWT — 60 минут. `422` означает некорректный формат или значение параметра, `401` — отсутствующие/неверные учетные данные либо токен.

| Метод и путь | Параметры | Успешный ответ | Возможные ошибки |
|---|---|---|---|
| `POST /api/v1/auth/login` | Форма `application/x-www-form-urlencoded`: обязательные `username`, `password`. | `200`: объект `access_token`, `token_type` (`bearer`). | `401` неверная пара логин/пароль; `422` отсутствующие поля формы. |
| `GET /api/v1/loans` | Query: `page` (по умолчанию 1, >=1), `size` (по умолчанию 20, 1..100), `status` (необязательно: `active`, `returned`, `overdue`), `reader_id` (необязательно, >0). `active` — не возвращенные, `overdue` — не возвращенные со сроком раньше текущего времени. | `200`: `{items, page, size, total}`; элементы содержат `id`, `reader_id`, `copy_id`, `issue_date`, `due_date`, `return_date`, `penalty_amount`. `total` рассчитан с теми же фильтрами, что и страница. | `401` нет токена; `422` некорректный query-параметр/статус. |
| `GET /api/v1/loans/{loan_id}` | Целочисленный ID выдачи в пути. | `200`: поля выдачи (`id`, `reader_id`, `copy_id`, даты, `penalty_amount`), `reader` (`id`, `full_name`, `ticket_number`), `copy` (`id`, `inventory_number`, `status`, `book`), `book` (`id`, `title`, `author`, `isbn`, `category`). | `401` нет токена; `404` выдача не найдена; `422` ID не является целым числом. |
| `POST /api/v1/loans` | JSON: обязательные положительные `reader_id`, `copy_id`; необязательный `due_date` (datetime, по умолчанию 14 дней от момента выдачи). | `201`: созданная выдача с полями `id`, `reader_id`, `copy_id`, `issue_date`, `due_date`, `return_date`, `penalty_amount`. | `401` нет токена; `404` читатель или экземпляр не найдены; `409` экземпляр занят или у читателя есть активная просрочка; `422` неверное тело/поля. |
| `POST /api/v1/loans/{loan_id}/return` | Целочисленный ID выдачи в пути; тело не требуется. | `200`: `{loan_id, return_date, overdue_days, penalty_amount}`. Просрочка — `max(0, floor((return_date - due_date) / 24 часа))`, штраф — `100.00` за полный день просрочки. | `401` нет токена; `404` выдача не найдена; `409` выдача уже возвращена; `422` некорректный ID. |
| `GET /api/v1/summary` | Нет параметров. | `200`: `issued_copies` (экземпляры на руках), `overdue_loans` (активные просроченные выдачи), `popular_books` (до 10 книг с `book_id`, `title`, `author`, `loan_count`). | `401` нет токена. |

## Условия испытания
Заполните фактическими сведениями после выполнения замеров; результаты не указаны заранее.

| Параметр | Фактическое значение |
|---|---|
| Машина (процессор, память) | TODO |
| Операционная система | TODO |
| Версия PostgreSQL | TODO |
| Версия Python | TODO |
| Учетная запись | TODO |
| Число повторов | TODO |
| Число прогревочных запросов | TODO |
| Клиент и сервер на одной машине? | TODO |

## Разложение времени
API добавляет в ответы заголовки `Server-Timing` (`db` — сумма времени SQL-запросов, `app` — оставшееся время обработки) и `X-DB-Query-Count`; `benchmark.py` сохраняет медианные значения времени ответа, БД, приложения и количества запросов для операций `GET /api/v1/loans` и `POST /api/v1/loans` (а также остальных операций контракта) в консоль и CSV.
Нагрузочный сценарий k6 для смешанного и тяжёлого профилей находится в [`load/library.js`](./load/library.js); порядок испытаний и сохранения результатов описан в ноутбуке [`notebooks/dz2_run.ipynb`](./notebooks/dz2_run.ipynb).

### Нагрузочное тестирование (k6)

Сценарий и веса смешанного профиля фиксированы: список 35%, карточка 25%, выдача 20%, возврат 15%, сводка 5%. Распределение операций реализовано через детерминированный взвешенный цикл в `chooseOperation()` (load/library.js).

Запуск k6 требует токен авторизации. Получите его через curl и передайте через переменную окружения:
```bash
TOKEN=$(curl -s -X POST http://localhost:8000/api/v1/auth/login \
  -H "Content-Type: application/x-www-form-urlencoded" \
  -d "username=admin&password=admin123" | jq -r .access_token)
```
Запуск смешанного профиля:
```bash
cd ivan_bashkin
k6 run -e TOKEN="$TOKEN" -e SCENARIO=mixed -e RATE=10 -e DURATION=30s -e BASE_URL=http://localhost:8000 load/library.js
```
Запуск тяжелого профиля (только GET /api/v1/summary):
```bash
k6 run -e TOKEN="$TOKEN" -e SCENARIO=heavy -e RATE=10 -e DURATION=30s -e BASE_URL=http://localhost:8000 load/library.js
```
Для PostgreSQL размер пула задаётся через `POOL_SIZE` (по умолчанию `5`) и `MAX_OVERFLOW` (по умолчанию `10`). Эти параметры не передаются в SQLAlchemy для SQLite.
Полный прогон с лестницей нагрузки и профилированием описан в ноутбуке [`notebooks/dz2_run.ipynb`](./notebooks/dz2_run.ipynb). Запуск из корня:
```bash
cd notebooks && jupyter nbconvert --to notebook --execute --inplace dz2_run.ipynb
```
