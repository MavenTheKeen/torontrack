"""Nightly full dbt build: every model, including the nightly ones that read weeks of
history, and every data test. The 15-minute refresh builds models only."""

import subprocess
from datetime import UTC, datetime, timedelta

from airflow.sdk import DAG, task

APP = "/opt/app-venv/bin/transit"
DBT = "/opt/dbt-venv/bin/dbt"

with DAG(
    dag_id="transform_nightly",
    description="Full dbt build with tests and the nightly models",
    start_date=datetime(2026, 12, 19, tzinfo=UTC),
    schedule="37 10 * * *",  # After TTC's delay log loads (10:00), clear of the :30 refresh.
    catchup=False,
    max_active_runs=1,
    is_paused_upon_creation=True,
    default_args={
        "retries": 2,
        "retry_delay": timedelta(minutes=5),
        "execution_timeout": timedelta(minutes=20),
    },
    tags=["dbt"],
) as dag:

    @task
    def build() -> None:
        subprocess.run(
            [APP, "transform", "--dbt-executable", DBT, "--project-dir", "/app/dbt"],
            check=True,
            timeout=1200,
        )

    build()
