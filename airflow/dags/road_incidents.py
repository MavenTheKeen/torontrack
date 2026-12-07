"""Five-minute refresh of Toronto Fire Services active incidents and Ontario 511 road events."""

import subprocess
from datetime import UTC, datetime, timedelta

from airflow.sdk import DAG, task

APP = "/opt/app-venv/bin/transit"

with DAG(
    dag_id="road_incidents",
    description="Load active fire incidents and Ontario 511 road events",
    start_date=datetime(2026, 12, 7, tzinfo=UTC),
    schedule="*/5 * * * *",
    catchup=False,
    max_active_runs=1,
    is_paused_upon_creation=True,
    default_args={"retries": 0, "execution_timeout": timedelta(minutes=4)},
    tags=["toronto", "streets"],
) as dag:

    @task
    def fire() -> None:
        subprocess.run([APP, "fire-refresh"], check=True, timeout=200)

    @task
    def ontario511() -> None:
        subprocess.run([APP, "ontario511-refresh"], check=True, timeout=200)

    fire() >> ontario511()
