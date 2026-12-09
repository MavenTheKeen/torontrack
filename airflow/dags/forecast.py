"""Nightly subway arrival forecast: score yesterday's countdowns and the live correction,
train a candidate on the 28 days before, and promote it only if it wins on yesterday."""

import subprocess
from datetime import UTC, datetime, timedelta

from airflow.sdk import DAG, task

APP = "/opt/app-venv/bin/transit"

with DAG(
    dag_id="forecast",
    description="Score and retrain the subway arrival correction",
    start_date=datetime(2026, 12, 8, tzinfo=UTC),
    schedule="30 8 * * *",  # 03:30 Toronto time (EST), after the service day ends.
    catchup=False,
    max_active_runs=1,
    is_paused_upon_creation=True,
    default_args={
        "retries": 2,
        "retry_delay": timedelta(minutes=10),
        "execution_timeout": timedelta(minutes=20),
    },
    tags=["ttc", "forecast"],
) as dag:

    @task
    def train() -> None:
        subprocess.run([APP, "forecast-train"], check=True, timeout=1200)

    train()
