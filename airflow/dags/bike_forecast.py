"""Daily summary of each Bike Share dock's typical bikes by hour."""

import subprocess
from datetime import UTC, datetime, timedelta

from airflow.sdk import DAG, task

APP = "/opt/app-venv/bin/transit"

with DAG(
    dag_id="bike_forecast",
    description="Summarise each Bike Share dock's typical bikes by hour",
    start_date=datetime(2026, 12, 1, tzinfo=UTC),
    schedule="15 8 * * *",  # 03:15 Toronto time (EST), when few people ride.
    catchup=False,
    max_active_runs=1,
    is_paused_upon_creation=True,
    default_args={
        "retries": 2,
        "retry_delay": timedelta(minutes=15),
        "execution_timeout": timedelta(minutes=15),
    },
    tags=["toronto", "bikeshare"],
) as dag:

    @task
    def refresh() -> None:
        subprocess.run([APP, "bike-forecast-refresh"], check=True, timeout=840)

    refresh()
