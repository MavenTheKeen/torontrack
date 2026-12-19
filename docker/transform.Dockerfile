FROM ghcr.io/astral-sh/uv:0.9.30@sha256:538e0b39736e7feae937a65983e49d2ab75e1559d35041f9878b7b7e51de91e4 AS uv

FROM mirror.gcr.io/library/python:3.12.16-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64
COPY --from=uv /uv /usr/local/bin/uv
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    UV_PYTHON_DOWNLOADS=never

WORKDIR /app
COPY pyproject.toml uv.lock ./
COPY src ./src
COPY dbt ./dbt
RUN UV_PROJECT_ENVIRONMENT=/opt/app-venv uv sync --locked --no-dev --no-editable --no-cache \
    && UV_PROJECT_ENVIRONMENT=/opt/dbt-venv uv sync --project /app/dbt --locked --no-dev --no-cache \
    && useradd --create-home --uid 10001 app

USER app
ENTRYPOINT ["/opt/app-venv/bin/transit"]
CMD ["transform", "--dbt-executable", "/opt/dbt-venv/bin/dbt", "--project-dir", "/app/dbt"]
